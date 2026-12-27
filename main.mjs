// The GitHub Action of Serenity: installs a release and runs it. This file is all that runs, since it
// has no dependencies and no build.

import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { gunzipSync, gzipSync } from "node:zlib";

const releases = "https://github.com/serenitysz/serenity/releases";
const isWindows = process.platform === "win32";

/** The names that Go gives to the systems and the processors of the runners. */
const goNames = /** @type {Record<string, string>} */ ({ win32: "windows", x64: "amd64" });
const os = goNames[process.platform] ?? process.platform;
const arch = goNames[process.arch] ?? process.arch;

/** @param {string} name */
const env = (name) => process.env[name] ?? "";

/** @param {string} name */
const input = (name) => env(`INPUT_${name.toUpperCase()}`).trim();

/**
 * A command that GitHub reads from the log.
 * @param {"warning" | "error"} level
 * @param {string} message
 */
function annotate(level, message) {
	const data = message.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
	console.log(`::${level} title=Serenity Lint::${data}`);
}

/** @param {string} name */
export function isOn(name) {
	const value = input(name).toLowerCase();
	if (!["", "true", "false"].includes(value)) {
		throw new Error(`${name} must be true or false, not "${value}"`);
	}

	return value === "true";
}

/**
 * Splits arguments on spaces, except inside quotes. No shell reads them.
 * @param {string} line
 */
export function splitArgs(line) {
	const words = line.match(/(?:[^\s"']|"[^"]*"|'[^']*')+/g) ?? [];
	return words.map((word) => word.replace(/"([^"]*)"|'([^']*)'/g, "$1$2"));
}

/**
 * Finds the version that a project uses, in the files from a folder of it up to its root.
 * @param {string} folder
 * @param {string} root
 */
export function projectVersion(folder, root) {
	const sources = [
		{ names: ["go.mod"], version: /^\s*(?:require\s+)?github\.com\/serenitysz\/serenity\s+v(\S+)/m },
		{ names: ["serenity.json", "serenity.jsonc"], version: /"\$schema"\s*:\s*"[^"]*\/v([^"/]+)\/schema\.json"/ },
	];

	for (const { names, version } of sources) {
		for (let dir = folder; ; dir = path.dirname(dir)) {
			for (const name of names) {
				const file = path.join(dir, name);
				const found = fs.existsSync(file) && fs.readFileSync(file, "utf8").match(version)?.[1];

				// The go command names a commit without a release by its time and hash.
				if (found && !/\d{14}-[0-9a-f]{12}$/.test(found)) {
					return { version: found, source: path.relative(root, file) };
				}
			}

			if (dir === root || dir === path.dirname(dir)) {
				break;
			}
		}
	}
}

/**
 * Downloads a file, and tries again if the network or the server fails.
 * @param {string} url
 * @param {number} [attempt]
 * @returns {Promise<{ url: string, body: Buffer } | undefined>} nothing if it does not exist
 */
async function download(url, attempt = 1) {
	try {
		const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
		if (response.status === 404) {
			return;
		}

		if (!response.ok) {
			throw new Error(`the server answered ${response.status}`);
		}

		return { url: response.url, body: Buffer.from(await response.arrayBuffer()) };
	} catch (error) {
		if (attempt === 3) {
			throw new Error(`could not download ${url.split("?")[0]}: ${reason(error)}`);
		}

		await setTimeout(attempt * 1000);

		return download(url, attempt + 1);
	}
}

/**
 * What went wrong. fetch only says that it failed, and has the rest in the cause.
 * @param {unknown} error
 */
function reason(error) {
	const { message, cause } = /** @type {Error} */ (error);
	return cause instanceof Error ? `${message} (${cause.message})` : message;
}

/** The latest release, or the latest pre-release while there is nothing else. */
export async function latestVersion() {
	// This page is a link to the latest release. The API would need a token, or have few requests.
	const page = await download(`${releases}/latest`);
	const latest = page?.url.split("/releases/tag/v")[1];
	if (latest) {
		return latest;
	}

	// The feed also has tags, such as the one of a release that is not ready.
	const feed = await download(`${releases}.atom`);
	for (const [, version] of feed?.body.toString().matchAll(/\/releases\/tag\/v([^"<]+)/g) ?? []) {
		if (version && (await download(`${releases}/download/v${version}/checksums.txt`))) {
			return version;
		}
	}

	throw new Error(`there is no release of Serenity in ${releases}`);
}

/**
 * Installs a version, unless the runner already has it, and returns the path of its binary.
 * @param {string} version
 */
export async function install(version) {
	const folder = path.join(env("RUNNER_TOOL_CACHE"), "serenity", version, arch);
	const name = isWindows ? "serenity.exe" : "serenity";
	const binary = path.join(folder, name);

	if (fs.existsSync(binary)) {
		return binary;
	}

	const archive = `serenity_${os}_${arch}.${isWindows ? "zip" : "tar.gz"}`;
	const [file, checksums] = await Promise.all(
		[archive, "checksums.txt"].map((name) => download(`${releases}/download/v${version}/${name}`)),
	);

	if (!checksums) {
		throw new Error(`there is no Serenity ${version}: the versions are in ${releases}`);
	}

	if (!file) {
		throw new Error(`Serenity ${version} has no build for ${os}/${arch}`);
	}

	const sum = createHash("sha256").update(file.body).digest("hex");
	if (!checksums.body.toString().split("\n").includes(`${sum}  ${archive}`)) {
		throw new Error(`${archive} does not have the checksum that Serenity ${version} publishes`);
	}

	// It has another name until it is complete, since other jobs can be installing it too.
	const partial = `${folder}-${randomUUID()}`;
	fs.mkdirSync(partial, { recursive: true });
	fs.writeFileSync(path.join(partial, archive), file.body);

	// The tar of Git, which comes first in Windows, does not read zip files.
	const tar = isWindows ? path.join(env("SystemRoot"), "System32", "tar.exe") : "tar";
	const { status, error, stderr } = spawnSync(tar, [isWindows ? "-xf" : "-xzf", archive, name], { cwd: partial });
	if (status !== 0) {
		throw new Error(`could not extract ${archive}: ${error?.message ?? stderr}`);
	}

	fs.rmSync(path.join(partial, archive));

	try {
		fs.renameSync(partial, folder);
	} catch (error) {
		fs.rmSync(partial, { recursive: true });

		if (!fs.existsSync(binary)) {
			throw error;
		}
	}

	return binary;
}

/**
 * Finds what the issues of a run are new since, and gets the history up to there, which actions/checkout
 * leaves out. It returns nothing for an event that brings no code, such as schedule.
 * @param {string} folder
 * @param {NodeJS.ProcessEnv} variables
 * @param {string} [base] the branch that others start from, when it is not the default one
 * @returns {string | undefined} a commit or a branch
 */
export function newSince(folder, variables, base) {
	const settings = { ...variables, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };

	/** @param {string[]} args */
	const run = (...args) => spawnSync("git", args, { cwd: folder, env: settings, encoding: "utf8" });

	/** @param {string[]} args */
	const git = (...args) => {
		const { status, error, stdout, stderr } = run(...args);
		if (status !== 0) {
			throw new Error(`only-new needs git and the repository: ${error?.message ?? stderr.trim()}`);
		}

		return stdout.trim();
	};

	const event = JSON.parse(fs.readFileSync(env("GITHUB_EVENT_PATH"), "utf8"));
	const head = git("rev-parse", "HEAD");
	let since = "";

	if (event.pull_request) {
		// GitHub tests a merge of its own. Its first parent is the branch that the code goes into.
		const [, into, merged] = git("cat-file", "commit", head).match(/^parent (.*)\nparent (.*)$/m) ?? [];
		since = merged === event.pull_request.head.sha ? (into ?? "") : event.pull_request.base.sha;
	} else if (event.merge_group) {
		since = event.merge_group.base_sha;
	} else if (event.before) {
		base ??= `origin/${event.repository.default_branch}`;

		// In a branch that others start from, only the push is new. A new branch has zeros before it.
		const shared = base === `origin/${env("GITHUB_REF_NAME")}` || env("GITHUB_REF_PROTECTED") === "true";
		since = shared && /[^0]/.test(event.before) ? event.before : base;
	} else {
		return;
	}

	// Git also cuts what there is at the depth that it gets, so it only grows. The last one is for no limit.
	const now = Number(git("rev-list", "--count", "--first-parent", "--max-count=1000", head));

	for (const depth of [2, 50, 1000, 2 ** 31 - 1].filter((depth) => depth > now)) {
		// When the history is cut on the way, what the two have in common can be older than it really is.
		const { status: unknown, stdout: between } = run("log", "--format=%D", `${since}...${head}`);
		const isWhole = !unknown && !between.includes("grafted");
		if (isWhole || run("merge-base", "--is-ancestor", since, head).status === 0) {
			break;
		}

		const wanted = [head, since.replace(/^origin\//, "")];
		const { status, stderr } = run("fetch", "--quiet", "--no-tags", "--no-filter", `--depth=${depth}`, "origin", ...wanted);
		if (status !== 0) {
			throw new Error(`only-new could not get the history: set fetch-depth: 0 in actions/checkout\n${stderr.trim()}`);
		}
	}

	return since;
}

/**
 * Calls the cache of GitHub, as actions/cache does.
 * @param {string} method
 * @param {object} body
 * @returns {Promise<{ signed_download_url?: string, matched_key?: string, signed_upload_url?: string }>}
 */
async function callCache(method, body) {
	const url = new URL(`twirp/github.actions.results.api.v1.CacheService/${method}`, env("ACTIONS_RESULTS_URL"));
	const response = await fetch(url, {
		method: "POST",
		headers: { Authorization: `Bearer ${env("ACTIONS_RUNTIME_TOKEN")}`, "Content-Type": "application/json" },
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(10_000),
	});

	if (!response.ok) {
		throw new Error(`${method} answered ${response.status}: ${await response.text()}`);
	}

	return /** @type {any} */ (await response.json());
}

/**
 * Runs something with the results of the last run in a folder, and keeps the ones that it leaves there.
 * A cache that fails only takes longer.
 * @param {string} folder
 * @param {string} version what the results depend on
 * @param {() => void} run
 */
async function withCache(folder, version, run) {
	const prefix = `serenity-${os}-${arch}-`;
	const entry = { key: prefix + env("GITHUB_SHA"), version: createHash("sha256").update(version).digest("hex") };

	fs.mkdirSync(folder, { recursive: true });

	/** @param {() => Promise<void>} step */
	const attempt = async (step) => {
		try {
			await step();
		} catch (error) {
			annotate("warning", `the cache failed: ${reason(error)}`);
		}
	};

	let last = "";

	await attempt(async () => {
		const found = await callCache("GetCacheEntryDownloadURL", { ...entry, restore_keys: [prefix] });
		const file = found.signed_download_url && (await download(found.signed_download_url));

		if (file) {
			for (const [name, data] of Object.entries(JSON.parse(gunzipSync(file.body).toString()))) {
				fs.writeFileSync(path.join(folder, path.basename(name)), data, "base64");
			}

			last = found.matched_key ?? "";
		}
	});

	run();

	if (last === entry.key) {
		return;
	}

	await attempt(async () => {
		const files = fs.readdirSync(folder).map((name) => [name, fs.readFileSync(path.join(folder, name), "base64")]);
		const body = gzipSync(JSON.stringify(Object.fromEntries(files)));
		const { signed_upload_url = "" } = await callCache("CreateCacheEntry", entry);
		const upload = await fetch(signed_upload_url, { method: "PUT", headers: { "x-ms-blob-type": "BlockBlob" }, body });
		if (!upload.ok) {
			throw new Error(`the upload answered ${upload.status}`);
		}

		await callCache("FinalizeCacheEntryUpload", { ...entry, size_bytes: `${body.length}` });
	});
}

async function main() {
	http.setGlobalProxyFromEnv?.();

	const [installOnly, onlyNew, cached] = [isOn("install-only"), isOn("only-new"), isOn("cache")];
	const root = path.resolve(env("GITHUB_WORKSPACE"));
	const folder = path.resolve(root, input("working-directory"));
	if (!fs.existsSync(folder)) {
		throw new Error(`working-directory does not exist: ${input("working-directory")}`);
	}

	const asked = input("version").replace(/^v/, "");
	let { version, source } = asked ? { version: asked, source: "version input" } : (projectVersion(folder, root) ?? {});

	if (!version || version === "latest") {
		version = await latestVersion();
		source = "latest";

		if (!asked) {
			annotate("warning", `This is the latest Serenity, and a new one can find new issues. To pin it, set version: ${version}`);
		}
	}

	if (!/^\d+\.\d+\.\d+(-[\w.-]+)?$/.test(version)) {
		throw new Error(`"${version}" is not a version such as 0.1.0 (${source})`);
	}

	const binary = await install(version);
	fs.appendFileSync(env("GITHUB_PATH"), `${path.dirname(binary)}\n`);
	fs.appendFileSync(env("GITHUB_OUTPUT"), `version=${version}\n`);
	console.log(`Serenity ${version} (${source})`);

	if (installOnly) {
		return;
	}

	const args = splitArgs(input("args"));
	const cache = path.join(env("RUNNER_TEMP"), "serenity-cache");
	const dependsOn = [version, folder, ...args].join("\n");
	const variables = { ...process.env };

	if (!env("NO_COLOR")) {
		variables.FORCE_COLOR ??= "1";
	}

	if (onlyNew) {
		// In a container the files are of another user, whom git does not trust.
		const n = Number(env("GIT_CONFIG_COUNT"));
		variables.GIT_CONFIG_COUNT = `${n + 1}`;
		variables[`GIT_CONFIG_KEY_${n}`] = "safe.directory";
		variables[`GIT_CONFIG_VALUE_${n}`] = "*";

		const { stdout } = spawnSync(binary, ["config", "-f", "json"], { cwd: folder, encoding: "utf8" });
		const since = newSince(folder, variables, JSON.parse(stdout || "{}").git?.base);

		if (since) {
			args.push(`--since=${since}`);
		} else {
			console.log(`A ${env("GITHUB_EVENT_NAME")} event brings no code, so this is about all the issues`);
		}
	}

	const run = () => {
		console.log(`$ serenity ${args.join(" ")}\n`);

		const { status, error } = spawnSync(binary, args, { cwd: folder, env: variables, stdio: "inherit" });
		if (error) {
			throw error;
		}

		process.exitCode = status ?? 1;
	};

	if (!cached) {
		return run();
	}

	variables.SERENITY_CACHE_DIR = cache;
	await withCache(cache, dependsOn, run);
}

if (import.meta.main) {
	main().catch((error) => {
		annotate("error", reason(error));
		process.exitCode = 1;
	});
}
