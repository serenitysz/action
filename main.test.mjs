import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, test } from "node:test";

import { install, isOn, latestVersion, newSince, projectVersion, splitArgs } from "./main.mjs";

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

test("the issues are new since the right commit, in the clone of actions/checkout", async (t) => {
	const [origin, clone] = [path.join(root, "origin"), path.join(root, "clone")];
	const variables = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1" };

	/** @param {string} cwd @param {string[]} args @param {string} [input] */
	const git = (cwd, args, input = "") =>
		execFileSync("git", args, { cwd, input, env: variables, encoding: "utf8", stdio: "pipe" }).trim();

	/** @param {string} name of a branch that gets commits, after those of another and perhaps of a second one */
	const commit = (name, count = 1, from = "", second = "") => {
		const parents = (from && `from ${from}\n`) + (second && `merge ${second}\n`);
		const text = `commit refs/heads/${name}\ncommitter a <a> 0 +0000\ndata ${name.length}\n${name}\n`;
		git(origin, ["fast-import", "--quiet"], text + parents + "\n" + `${text}\n`.repeat(count - 1));
	};

	fs.mkdirSync(origin);
	git(origin, ["init", "-q", "--bare"]);
	commit("first");
	commit("start", 60, "first");
	commit("main", 3, "start");
	commit("develop", 3, "start");
	commit("feature", 3, "start");
	commit("merge", 1, "main", "feature");
	commit("rewritten", 1, "start");
	commit("lost", 1, "start");

	// What joined the busy branch is a short way to a commit before start, which is far from there.
	commit("old", 1, "start~5");
	commit("busy", 1100, "start");
	commit("busy", 1, "busy^0", "old");

	const sha = (/** @type {string} */ name) => git(origin, ["rev-parse", name]);
	const pull_request = { base: { sha: sha("start") }, head: { sha: sha("feature") } };
	const isNew = { before: "0".repeat(40) };

	/**
	 * The commit to check, the event and the branch of it, the commit that the issues are new since, and the newest
	 * one that has no use, which should not come.
	 * @type {Record<string, { head: string, event: object, ref?: string, isProtected?: boolean, base?: string, depth?: number, want?: string, lacks?: string }>}
	 */
	const cases = {
		"a pull request": { head: "merge", event: { pull_request }, want: "main", lacks: "start" },
		"a pull request, all there": { head: "merge", event: { pull_request }, depth: 5000, want: "main" },
		"a pull request without the merge": { head: "feature", event: { pull_request }, want: "start", lacks: "first" },
		"a merge queue": { head: "merge", event: { merge_group: { base_sha: sha("main") } }, want: "main", lacks: "start" },
		"a push": { head: "main", event: { before: sha("main~3") }, ref: "main", want: "start", lacks: "first" },
		"a push that rewrites": { head: "rewritten", event: { before: sha("lost") }, ref: "main", want: "start", lacks: "first" },
		"the same, with 10 commits": { head: "rewritten", event: { before: sha("lost") }, ref: "main", depth: 10, want: "start", lacks: "first" },
		"the same, all there": { head: "rewritten", event: { before: sha("lost") }, ref: "main", depth: 5000, want: "start" },
		"a push to develop": { head: "develop", event: { before: sha("develop~1") }, ref: "develop", base: "origin/develop", want: "develop~1", lacks: "start" },
		"a push to a protected branch": { head: "develop", event: { before: sha("develop~1") }, ref: "develop", isProtected: true, want: "develop~1", lacks: "start" },
		"a protected branch that is new": { head: "develop", event: isNew, ref: "develop", isProtected: true, want: "start", lacks: "first" },
		"a push to another branch": { head: "feature", event: { before: sha("feature~1") }, ref: "feature", want: "start", lacks: "first" },
		"a push to a branch of develop": { head: "develop", event: isNew, ref: "feature", base: "origin/develop", want: "develop", lacks: "start" },
		"a push to a branch that is far behind": { head: "feature", event: isNew, ref: "feature", base: "origin/busy", want: "start" },
		"a tag": { head: "main", event: isNew, ref: "v1.0.0", want: "main", lacks: "start" },
		"another event": { head: "main", event: { schedule: "0 0 * * *" }, lacks: "main~1" },
	};

	for (const [name, { head, event, ref = "", isProtected = false, base, depth = 1, want, lacks }] of Object.entries(cases)) {
		await t.test(name, () => {
			fs.rmSync(clone, { recursive: true, force: true });
			fs.mkdirSync(clone);
			git(clone, ["init", "-q"]);
			git(clone, ["remote", "add", "origin", `file://${origin}`]);
			git(clone, ["fetch", "-q", "--no-tags", `--depth=${depth}`, "origin", `+${sha(head)}:refs/remotes/a`]);
			git(clone, ["checkout", "-q", "refs/remotes/a"]);

			write({ "event.json": JSON.stringify({ repository: { default_branch: "main" }, ...event }) });
			process.env.GITHUB_EVENT_PATH = path.join(root, "event.json");
			process.env.GITHUB_REF_NAME = ref;
			process.env.GITHUB_REF_PROTECTED = `${isProtected}`;

			const count = () => Number(git(clone, ["rev-list", "--count", "HEAD"]));
			const had = count();
			const since = newSince(clone, variables, base);

			assert.equal(since && git(clone, ["merge-base", since, "HEAD"]), want && sha(want));
			assert.ok(count() >= had, "other steps lost a part of the history");

			if (lacks) {
				assert.ok(!git(clone, ["cat-file", "--batch-check", "--batch-all-objects"]).includes(sha(lacks)), `it got ${lacks}`);
			}
		});
	}

	git(clone, ["remote", "set-url", "origin", path.join(root, "nowhere")]);
	write({ "event.json": JSON.stringify({ pull_request }) });
	assert.throws(() => newSince(clone, variables), /set fetch-depth: 0 in actions\/checkout\n.*nowhere/s);
	assert.throws(() => newSince(root, variables), /only-new needs git and the repository: fatal: not a git repository/);
	assert.throws(() => newSince(clone, { PATH: "" }), /only-new needs git and the repository: .*ENOENT/);
});
