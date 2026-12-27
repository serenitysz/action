import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, test } from "node:test";

import { install, isOn, latestVersion, projectVersion, splitArgs } from "./main.mjs";

let root = "";

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "action-"));
	process.env.RUNNER_TOOL_CACHE = path.join(root, "tools");
});

/** @param {Record<string, string>} files */
function write(files) {
	for (const [name, text] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
		fs.writeFileSync(path.join(root, name), text);
	}
}

/**
 * Answers the requests of the action with the files of a server. One that starts with > is a redirect.
 * @param {import("node:test").TestContext} t
 * @param {Record<string, string>} files
 */
function serve(t, files) {
	return t.mock.method(globalThis, "fetch", async (/** @type {string} */ url) => {
		const name = url.replace("https://github.com/serenitysz/serenity/", "");
		const target = files[name]?.startsWith(">") ? files[name].slice(1) : name;
		const response = new Response(files[target] ?? "", { status: target in files ? 200 : 404 });

		Object.defineProperty(response, "url", { value: `https://github.com/serenitysz/serenity/${target}` });

		return response;
	});
}

test("arguments are split on spaces, except in quotes", () => {
	assert.deepEqual(splitArgs("check ./..."), ["check", "./..."]);
	assert.deepEqual(splitArgs(`  check\n  -c "a b.json" --x='c d'e "" `), ["check", "-c", "a b.json", "--x=c de", ""]);
	assert.deepEqual(splitArgs(""), []);
});

test("an input is true or false", () => {
	process.env.INPUT_CACHE = "True";
	assert.equal(isOn("cache"), true);
	process.env.INPUT_CACHE = "";
	assert.equal(isOn("cache"), false);
	process.env.INPUT_CACHE = "yes";
	assert.throws(() => isOn("cache"), /cache must be true or false, not "yes"/);
});

test("the version is the one of the project", () => {
	const folder = path.join(root, "services", "api");
	const schema = (/** @type {string} */ version) => `{\n\t// c\n\t"$schema": "https://e.com/${version}schema.json"\n}`;

	fs.mkdirSync(folder, { recursive: true });
	assert.equal(projectVersion(folder, root), undefined);

	write({ "serenity.json": schema("") });
	assert.equal(projectVersion(folder, root), undefined);

	write({ "services/serenity.jsonc": schema("v0.1.0-alpha.1/") });
	assert.deepEqual(projectVersion(folder, root), {
		version: "0.1.0-alpha.1",
		source: path.join("services", "serenity.jsonc"),
	});

	// A commit without a release has no binaries.
	write({ "go.mod": "module x\n\nrequire github.com/serenitysz/serenity v0.2.1-0.20260102150405-abcdef123456\n" });
	assert.equal(projectVersion(folder, root)?.version, "0.1.0-alpha.1");

	write({
		"go.mod": "module x\r\n\r\ntool github.com/serenitysz/serenity\r\n\r\nrequire (\r\n\tgithub.com/a/b v1.0.0\r\n\tgithub.com/serenitysz/serenity v0.2.0 // indirect\r\n)\r\n",
		"services/api/go.mod": "module github.com/serenitysz/serenity\n\nreplace github.com/serenitysz/serenity v9.9.9 => ../x\n",
	});
	assert.deepEqual(projectVersion(folder, root), { version: "0.2.0", source: "go.mod" });
});

test("the latest version is a release, or a pre-release when there is no other", async (t) => {
	const feed = ["bench", "v0.1.0-alpha.3", "v0.1.0-alpha.2", "v0.1.0-alpha.1"]
		.map((tag) => `<link href="https://github.com/serenitysz/serenity/releases/tag/${tag}"/>`)
		.join("\n");

	const files = {
		"releases/latest": ">releases",
		releases: "",
		"releases.atom": feed,
		// The release of the last tag is not ready.
		"releases/download/v0.1.0-alpha.2/checksums.txt": "",
		"releases/download/v0.1.0-alpha.1/checksums.txt": "",
	};

	serve(t, files);
	assert.equal(await latestVersion(), "0.1.0-alpha.2");

	serve(t, { ...files, "releases/latest": ">releases/tag/v0.1.0", "releases/tag/v0.1.0": "" });
	assert.equal(await latestVersion(), "0.1.0");

	serve(t, { "releases/latest": ">releases", releases: "" });
	await assert.rejects(latestVersion(), /there is no release of Serenity/);
});

test("only an archive with the right checksum is installed", async (t) => {
	serve(t, { "releases/download/v0.1.0/checksums.txt": "" });
	await assert.rejects(install("0.1.0"), /has no build for/);
	await assert.rejects(install("0.2.0"), /there is no Serenity 0\.2\.0/);

	const files = Object.fromEntries(
		["linux", "darwin", "windows"].flatMap((os) =>
			["amd64", "arm64"].flatMap((arch) =>
				["zip", "tar.gz"].map((type) => [`releases/download/v0.1.0/serenity_${os}_${arch}.${type}`, "damaged"]),
			),
		),
	);

	const requests = serve(t, { ...files, "releases/download/v0.1.0/checksums.txt": `${"0".repeat(64)}  serenity_linux_amd64.tar.gz\n` });
	await assert.rejects(install("0.1.0"), /does not have the checksum that Serenity 0\.1\.0 publishes/);
	assert.equal(requests.mock.callCount(), 2);
	assert.equal(fs.existsSync(path.join(root, "tools")), false);
});
