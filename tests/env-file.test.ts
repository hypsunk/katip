import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseEnv } from "node:util";

import {
	GLOBAL_RESEARCH_ENV_KEYS,
	loadCliEnv,
	loadGlobalFallbackEnv,
	loadProjectEnv,
	readEnvFallbackValue,
	resolveGlobalEnvPath,
	saveProjectEnv,
	syncGlobalEnvKeys,
	updateEnvText,
} from "../src/config/env-file.js";

function tempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

// The file is the contract: a real child must read what the writer promised.
function readInChild(envPath: string, keys: string[]): Record<string, string | undefined> {
	const script = `process.loadEnvFile(${JSON.stringify(envPath)});process.stdout.write(JSON.stringify(Object.fromEntries(${JSON.stringify(keys)}.map((key) => [key, process.env[key]]))));`;
	// A clean environment, so the loader's own result is what the child reports.
	const result = spawnSync(process.execPath, ["--eval", script], {
		encoding: "utf8",
		env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
	});
	assert.equal(result.status, 0, result.stderr);
	return JSON.parse(result.stdout) as Record<string, string | undefined>;
}

test("only the target assignment changes and every other byte survives", () => {
	const dir = tempDir("katip-env-");
	try {
		const envPath = join(dir, ".env");
		const original = [
			"\uFEFF# comment: OPENALEX_API_KEY=not-an-assignment",
			"export OPENALEX_API_KEY=old-value",
			'MULTI="line one',
			"OPENALEX_API_KEY=inside-the-quoted-value",
			'line three"',
			"UNTOUCHED=keep # inline comment",
			"OPENALEX_API_KEY=duplicate",
			"",
		].join("\r\n");
		writeFileSync(envPath, original, "utf8");

		const context = loadProjectEnv(dir, {}, { fallbackPath: null });
		assert.equal(context.values.OPENALEX_API_KEY, "duplicate");
		assert.equal(context.values.MULTI, "line one\nOPENALEX_API_KEY=inside-the-quoted-value\nline three");

		assert.deepEqual(saveProjectEnv(context, { OPENALEX_API_KEY: "new-value" }, {}), ["OPENALEX_API_KEY"]);
		const written = readFileSync(envPath, "utf8");
		assert.ok(written.startsWith("\uFEFF"), "the byte-order mark is preserved");
		assert.equal(written.includes("\r\n"), true, "CRLF line endings are preserved");
		assert.equal(
			written,
			[
				"\uFEFF# comment: OPENALEX_API_KEY=not-an-assignment",
				"OPENALEX_API_KEY=new-value",
				'MULTI="line one',
				"OPENALEX_API_KEY=inside-the-quoted-value",
				'line three"',
				"UNTOUCHED=keep # inline comment",
				"",
			].join("\r\n"),
		);
		// The duplicate active assignment is gone, and a real loader agrees.
		assert.equal(parseEnv(written.replace(/^\uFEFF/, "")).OPENALEX_API_KEY, "new-value");
		assert.deepEqual(readInChild(envPath, ["OPENALEX_API_KEY", "MULTI", "UNTOUCHED"]), {
			OPENALEX_API_KEY: "new-value",
			MULTI: "line one\nOPENALEX_API_KEY=inside-the-quoted-value\nline three",
			UNTOUCHED: "keep",
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("values with #, =, backslashes and quotes round-trip through the writer", () => {
	const values = ["a#b", "key=value", "back\\slash", 'has "double" quotes', "has 'single' quotes", "a`b", "  padded  ", "has\\nliteral"];
	for (const value of values) {
		const text = updateEnvText("", { SAMPLE: value });
		assert.equal(parseEnv(text).SAMPLE, value, `round-trip failed for ${JSON.stringify(value)}`);
	}
});

test("a value that cannot be represented never touches the file", () => {
	const source = "KEEP=1\n";
	for (const value of ["line\nbreak", "carriage\rreturn", "nul\0byte"]) {
		assert.throws(() => updateEnvText(source, { BAD: value }), /kaydedilemedi/);
		assert.equal(updateEnvText(source, {}), source);
	}
});

test("an unrepresentable value is reported instead of guessed", () => {
	// Every quoting style is closed by one of these characters, so no form holds it.
	assert.throws(() => updateEnvText("", { BAD: `a"b'c\`d#e` }), /kaydedilemedi/);
});

test("an unclosed quote or trailing junk fails closed", () => {
	assert.throws(() => updateEnvText('A="unclosed\nB=2\n', { B: "3" }), /tırnak yapısı/);
	assert.throws(() => updateEnvText('A="a" trailing junk\n', { A: "b" }), /tırnak yapısı/);
});

test("a missing .env is created, and an empty update creates nothing", () => {
	const dir = tempDir("katip-env-new-");
	try {
		const context = loadProjectEnv(dir, {}, { fallbackPath: null });
		assert.deepEqual(saveProjectEnv(context, {}, {}), []);
		assert.equal(existsSync(join(dir, ".env")), false, "an empty update must not create a file");

		assert.deepEqual(saveProjectEnv(context, { OPENALEX_API_KEY: "synthetic" }, {}), ["OPENALEX_API_KEY"]);
		assert.equal(readFileSync(join(dir, ".env"), "utf8"), "OPENALEX_API_KEY=synthetic\n");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("shell values win, including empty ones, while file values refresh in-process", () => {
	const dir = tempDir("katip-env-shell-");
	try {
		writeFileSync(join(dir, ".env"), "FROM_FILE=old\nFROM_SHELL=file\nFROM_EMPTY_SHELL=file\n", "utf8");
		const env: NodeJS.ProcessEnv = { FROM_SHELL: "shell", FROM_EMPTY_SHELL: "" };
		const context = loadProjectEnv(dir, env, { fallbackPath: null });
		assert.equal(env.FROM_FILE, "old");
		assert.equal(env.FROM_SHELL, "shell");
		assert.equal(env.FROM_EMPTY_SHELL, "");

		saveProjectEnv(context, { FROM_FILE: "new", FROM_SHELL: "overwritten", FROM_EMPTY_SHELL: "written" }, env);
		assert.equal(env.FROM_FILE, "new", "the value this run loaded from the file is refreshed");
		assert.equal(env.FROM_SHELL, "shell", "a real shell variable is never overwritten");
		assert.equal(env.FROM_EMPTY_SHELL, "", "an empty shell variable still wins");
		assert.equal(readFileSync(join(dir, ".env"), "utf8"), "FROM_FILE=new\nFROM_SHELL=overwritten\nFROM_EMPTY_SHELL=written\n");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a file changed during the wizard is never overwritten", () => {
	const dir = tempDir("katip-env-conflict-");
	try {
		const envPath = join(dir, ".env");
		writeFileSync(envPath, "A=1\n", "utf8");
		const context = loadProjectEnv(dir, {}, { fallbackPath: null });
		writeFileSync(envPath, "A=1\nB=2\n", "utf8");
		assert.throws(() => saveProjectEnv(context, { A: "9" }, {}), /değişti/);
		assert.equal(readFileSync(envPath, "utf8"), "A=1\nB=2\n");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("an untracked .env is kept out of git, and a tracked one is refused", () => {
	const dir = tempDir("katip-env-git-");
	try {
		spawnSync("git", ["init", "-q"], { cwd: dir });
		const envPath = join(dir, ".env");
		writeFileSync(envPath, "A=1\n", "utf8");
		const context = loadProjectEnv(dir, {}, { fallbackPath: null });
		assert.deepEqual(saveProjectEnv(context, { A: "2" }, {}), ["A"]);
		assert.equal(readFileSync(envPath, "utf8"), "A=2\n");
		const ignored = spawnSync("git", ["check-ignore", ".env"], { cwd: dir, encoding: "utf8" });
		assert.equal(ignored.status, 0, "the writer must add .env to .gitignore");

		const trackedDir = tempDir("katip-env-git-tracked-");
		try {
			spawnSync("git", ["init", "-q"], { cwd: trackedDir });
			const trackedPath = join(trackedDir, ".env");
			writeFileSync(trackedPath, "A=1\n", "utf8");
			spawnSync("git", ["add", "-f", ".env"], { cwd: trackedDir });
			const trackedContext = loadProjectEnv(trackedDir, {}, { fallbackPath: null });
			assert.throws(() => saveProjectEnv(trackedContext, { A: "2" }, {}), /Git tarafından izleniyor/);
			assert.equal(readFileSync(trackedPath, "utf8"), "A=1\n");
		} finally {
			rmSync(trackedDir, { recursive: true, force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("loadCliEnv loads global fallback when cwd/.env is absent and keeps cwd values isolated", () => {
	const root = tempDir("katip-env-fallback-");
	try {
		const cwd = join(root, "project");
		const katipHome = join(root, "home");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(join(katipHome, ".katip"), { recursive: true });
		const globalPath = join(katipHome, ".katip", ".env");
		writeFileSync(
			globalPath,
			[
				"# Global fallback keys",
				"UNPAYWALL_EMAIL=synth@example.test",
				"export OPENALEX_API_KEY='oa-synth'",
				'SEMANTIC_SCHOLAR_API_KEY="s2-synth"',
				"CORE_API_KEY=`core-synth`",
				"",
			].join("\n"),
			"utf8",
		);

		const env: NodeJS.ProcessEnv = { KATIP_HOME: katipHome };
		const context = loadCliEnv(cwd, env);
		assert.equal(env.UNPAYWALL_EMAIL, "synth@example.test");
		assert.equal(env.OPENALEX_API_KEY, "oa-synth");
		assert.equal(env.SEMANTIC_SCHOLAR_API_KEY, "s2-synth");
		assert.equal(env.CORE_API_KEY, "core-synth");
		assert.equal(context.fallbackPath, globalPath);
		assert.deepEqual(context.values, {});
		assert.equal(context.source, "");
		assert.equal(context.fallbackValues?.OPENALEX_API_KEY, "oa-synth");
		assert.equal(context.fallbackKeys?.has("OPENALEX_API_KEY"), true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("precedence is shell (including empty) > cwd/.env (including empty) > global .env", () => {
	const root = tempDir("katip-env-precedence-");
	try {
		const cwd = join(root, "project");
		const katipHome = join(root, "home");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(join(katipHome, ".katip"), { recursive: true });
		writeFileSync(
			join(katipHome, ".katip", ".env"),
			[
				"UNPAYWALL_EMAIL=global@example.test",
				"OPENALEX_API_KEY=oa-global",
				"SEMANTIC_SCHOLAR_API_KEY=s2-global",
				"CORE_API_KEY=core-global",
				"BLOCKED_BY_CWD=global-should-not-win",
				"BLOCKED_BY_SHELL=global-should-not-win",
				"",
			].join("\n"),
			"utf8",
		);
		writeFileSync(
			join(cwd, ".env"),
			[
				"OPENALEX_API_KEY=oa-project",
				"BLOCKED_BY_CWD=",
				"SEMANTIC_SCHOLAR_API_KEY=s2-project",
				"",
			].join("\n"),
			"utf8",
		);

		const env: NodeJS.ProcessEnv = {
			KATIP_HOME: katipHome,
			SEMANTIC_SCHOLAR_API_KEY: "s2-shell",
			BLOCKED_BY_SHELL: "",
		};
		const context = loadCliEnv(cwd, env);
		assert.equal(env.UNPAYWALL_EMAIL, "global@example.test");
		assert.equal(env.OPENALEX_API_KEY, "oa-project");
		assert.equal(env.SEMANTIC_SCHOLAR_API_KEY, "s2-shell");
		assert.equal(env.CORE_API_KEY, "core-global");
		assert.equal(env.BLOCKED_BY_CWD, "", "empty assignment in cwd/.env must block fallback");
		assert.equal(env.BLOCKED_BY_SHELL, "", "empty shell env must outrank both files");
		assert.equal(context.fallbackKeys?.has("OPENALEX_API_KEY"), false);
		assert.equal(context.fallbackKeys?.has("BLOCKED_BY_CWD"), false);
		assert.equal(context.fallbackKeys?.has("SEMANTIC_SCHOLAR_API_KEY"), false);
		assert.equal(context.fallbackKeys?.has("UNPAYWALL_EMAIL"), true);
		assert.equal(context.fallbackKeys?.has("CORE_API_KEY"), true);

		// Writing a fallback key to cwd/.env clears it from fallbackValues/fallbackKeys.
		assert.deepEqual(saveProjectEnv(context, { CORE_API_KEY: "core-project" }, env), ["CORE_API_KEY"]);
		assert.equal(env.CORE_API_KEY, "core-project");
		assert.equal(context.values.CORE_API_KEY, "core-project");
		assert.equal(context.fallbackValues?.CORE_API_KEY, undefined);
		assert.equal(context.fallbackKeys?.has("CORE_API_KEY"), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("cwd/.env setting KATIP_HOME redirects global fallback lookup and expands ~", () => {
	const root = tempDir("katip-env-redirect-");
	try {
		const cwd = join(root, "project");
		const userHome = join(root, "user-home");
		const altHome = join(userHome, "alt-home");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(join(userHome, ".katip"), { recursive: true });
		mkdirSync(join(altHome, ".katip"), { recursive: true });
		writeFileSync(join(userHome, ".katip", ".env"), "CORE_API_KEY=wrong-home\n", "utf8");
		writeFileSync(join(altHome, ".katip", ".env"), "CORE_API_KEY=redirected-home\n", "utf8");
		writeFileSync(join(cwd, ".env"), "KATIP_HOME=~/alt-home\n", "utf8");

		const env: NodeJS.ProcessEnv = process.platform === "win32" ? { USERPROFILE: userHome } : { HOME: userHome };
		const context = loadCliEnv(cwd, env);
		assert.equal(env.KATIP_HOME, "~/alt-home");
		assert.equal(env.CORE_API_KEY, "redirected-home");
		assert.equal(context.fallbackPath, join(altHome, ".katip", ".env"));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("missing fallback is silent, while malformed or unreadable fallback fails clearly", () => {
	const root = tempDir("katip-env-errors-");
	try {
		const cwd = join(root, "project");
		const missingHome = join(root, "missing-home");
		mkdirSync(cwd, { recursive: true });

		const cleanEnv: NodeJS.ProcessEnv = { KATIP_HOME: missingHome };
		const ok = loadCliEnv(cwd, cleanEnv);
		assert.equal(ok.fallbackPath, join(missingHome, ".katip", ".env"));
		assert.deepEqual(ok.fallbackValues, {});

		for (const badBody of ['OPENALEX_API_KEY="unclosed\nCORE_API_KEY=1\n', 'OPENALEX_API_KEY="ok" trailing\n', "NOT AN ASSIGNMENT\n"]) {
			const badHome = tempDir("katip-env-bad-");
			try {
				mkdirSync(join(badHome, ".katip"), { recursive: true });
				const badPath = join(badHome, ".katip", ".env");
				writeFileSync(badPath, badBody, "utf8");
				assert.throws(
					() => loadCliEnv(cwd, { KATIP_HOME: badHome }),
					(error: unknown) => error instanceof Error && error.message.includes(badPath),
				);
			} finally {
				rmSync(badHome, { recursive: true, force: true });
			}
		}

		// Directory at fallback path is unreadable and must throw mentioning fallbackPath.
		const dirHome = join(root, "dir-home");
		const dirAsEnv = join(dirHome, ".katip", ".env");
		mkdirSync(dirAsEnv, { recursive: true });
		assert.throws(
			() => loadCliEnv(cwd, { KATIP_HOME: dirHome }),
			(error: unknown) => error instanceof Error && error.message.includes(dirAsEnv),
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("readEnvFallbackValue and loadGlobalFallbackEnv respect existing env and read fallback", () => {
	const root = tempDir("katip-env-standalone-");
	try {
		const katipHome = join(root, "home");
		mkdirSync(join(katipHome, ".katip"), { recursive: true });
		writeFileSync(
			join(katipHome, ".katip", ".env"),
			"UNPAYWALL_EMAIL=global@example.test\nOPENALEX_API_KEY=oa-global\n",
			"utf8",
		);

		const env: NodeJS.ProcessEnv = { KATIP_HOME: katipHome, OPENALEX_API_KEY: "" };
		assert.equal(resolveGlobalEnvPath(env), join(katipHome, ".katip", ".env"));
		assert.equal(readEnvFallbackValue("OPENALEX_API_KEY", env), "");
		assert.equal(readEnvFallbackValue("UNPAYWALL_EMAIL", env), "global@example.test");
		assert.equal(readEnvFallbackValue("CORE_API_KEY", env), undefined);

		const loaded = loadGlobalFallbackEnv(env);
		assert.deepEqual(loaded.appliedKeys, ["UNPAYWALL_EMAIL"]);
		assert.equal(env.UNPAYWALL_EMAIL, "global@example.test");
		assert.equal(env.OPENALEX_API_KEY, "", "existing empty value must not be overwritten");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("syncGlobalEnvKeys writes atomically, preserves existing entries, and skips .gitignore outside git", () => {
	const root = tempDir("katip-env-sync-");
	try {
		const katipDir = join(root, "home", ".katip");
		const globalPath = join(katipDir, ".env");
		mkdirSync(katipDir, { recursive: true });
		writeFileSync(globalPath, "# existing note\nCUSTOM_KEEP=yes\nOPENALEX_API_KEY=old\n", "utf8");

		const changed = syncGlobalEnvKeys(
			{
				UNPAYWALL_EMAIL: "synth@example.test",
				OPENALEX_API_KEY: "oa-new",
				SEMANTIC_SCHOLAR_API_KEY: "s2-new",
				CORE_API_KEY: "core-new",
				ANNAS_ARCHIVE_COOKIE: "should-be-filtered",
				EMPTY_IGNORED: "",
			},
			{ globalPath, keys: GLOBAL_RESEARCH_ENV_KEYS },
		);

		assert.deepEqual(changed, ["UNPAYWALL_EMAIL", "OPENALEX_API_KEY", "SEMANTIC_SCHOLAR_API_KEY", "CORE_API_KEY"]);
		assert.equal(existsSync(join(katipDir, ".gitignore")), false, "must not create .gitignore outside git");
		const written = readFileSync(globalPath, "utf8");
		assert.match(written, /^# existing note/m);
		const parsed = parseEnv(written);
		assert.equal(parsed.CUSTOM_KEEP, "yes");
		assert.equal(parsed.UNPAYWALL_EMAIL, "synth@example.test");
		assert.equal(parsed.OPENALEX_API_KEY, "oa-new");
		assert.equal(parsed.SEMANTIC_SCHOLAR_API_KEY, "s2-new");
		assert.equal(parsed.CORE_API_KEY, "core-new");
		assert.equal(parsed.ANNAS_ARCHIVE_COOKIE, undefined);

		if (process.platform !== "win32") {
			assert.equal(statSync(globalPath).mode & 0o777, 0o600);
		}

		// Idempotent re-run returns [] without modifying the file.
		assert.deepEqual(
			syncGlobalEnvKeys(
				{ UNPAYWALL_EMAIL: "synth@example.test", OPENALEX_API_KEY: "oa-new" },
				{ globalPath, keys: GLOBAL_RESEARCH_ENV_KEYS },
			),
			[],
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

const TSX_URL = import.meta.resolve("tsx");
const ENV_FILE_URL = pathToFileURL(join(import.meta.dirname, "../src/config/env-file.ts")).href;

function runEnvChild(script: string): Promise<{ code: number | null; stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ["--import", TSX_URL, "--input-type=module", "--eval", script], {
			stdio: ["ignore", "ignore", "pipe"],
		});
		let stderr = "";
		child.stderr.on("data", (chunk) => { stderr += String(chunk); });
		child.once("error", reject);
		child.once("exit", (code) => resolve({ code, stderr }));
	});
}

test("syncGlobalEnvKeys serializes concurrent cross-process updates without losing keys", async () => {
	const root = tempDir("katip-env-sync-race-");
	try {
		const globalPath = join(root, ".env");
		writeFileSync(globalPath, "BASE=keep\n", "utf8");
		const keys = ["KEY_A", "KEY_B", "KEY_C", "KEY_D", "KEY_E", "KEY_F"];
		const results = await Promise.all(
			keys.map((key) =>
				runEnvChild(
					`import { syncGlobalEnvKeys } from ${JSON.stringify(ENV_FILE_URL)};
					 syncGlobalEnvKeys({ ${key}: ${JSON.stringify(`val-${key}`)} }, { globalPath: ${JSON.stringify(globalPath)} });`,
				),
			),
		);
		for (const res of results) assert.equal(res.code, 0, res.stderr);
		const parsed = parseEnv(readFileSync(globalPath, "utf8"));
		assert.equal(parsed.BASE, "keep");
		for (const key of keys) assert.equal(parsed[key], `val-${key}`);
		assert.equal(readdirSync(root).some((name) => name.endsWith(".tmp") || name.endsWith(".lock")), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("settled fallback cache detects same-size same-mtime overwrites and keeps source aligned with values", () => {
	const root = tempDir("katip-env-cache-settled-");
	try {
		const envPath = join(root, ".env");
		const past = new Date(Date.now() - 5_000);
		writeFileSync(envPath, "OPENALEX_API_KEY=alpha1\n", "utf8");
		utimesSync(envPath, past, past);

		assert.equal(readEnvFallbackValue("OPENALEX_API_KEY", {}, { fallbackPath: envPath }), "alpha1");
		const first = loadGlobalFallbackEnv({}, { fallbackPath: envPath });
		assert.equal(first.source, "OPENALEX_API_KEY=alpha1\n");
		assert.equal(first.values.OPENALEX_API_KEY, "alpha1");

		// Overwrite with identical byte length and restore the exact prior mtime.
		writeFileSync(envPath, "OPENALEX_API_KEY=omega9\n", "utf8");
		utimesSync(envPath, past, past);
		assert.equal(readEnvFallbackValue("OPENALEX_API_KEY", {}, { fallbackPath: envPath }), "omega9");
		const second = loadGlobalFallbackEnv({}, { fallbackPath: envPath });
		assert.equal(second.source, "OPENALEX_API_KEY=omega9\n");
		assert.equal(second.values.OPENALEX_API_KEY, "omega9");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("saveProjectEnv re-checks CAS under cross-process lock so only one stale writer commits", async () => {
	const root = tempDir("katip-env-project-race-");
	try {
		const envPath = join(root, ".env");
		writeFileSync(envPath, "BASE=1\n", "utf8");
		const writers = ["W1", "W2", "W3", "W4"];
		const results = await Promise.all(
			writers.map((key) =>
				runEnvChild(
					`import { saveProjectEnv } from ${JSON.stringify(ENV_FILE_URL)};
					 const ctx = { path: ${JSON.stringify(envPath)}, source: "BASE=1\\n", values: { BASE: "1" }, inheritedKeys: new Set() };
					 saveProjectEnv(ctx, { ${key}: "yes" }, {});`,
				),
			),
		);
		const succeeded = results.filter((res) => res.code === 0);
		const conflicted = results.filter((res) => res.code !== 0);
		assert.equal(succeeded.length, 1, `expected strictly 1 winning writer, got ${succeeded.length}`);
		for (const res of conflicted) assert.match(res.stderr, /değişti/);

		const parsed = parseEnv(readFileSync(envPath, "utf8"));
		assert.equal(parsed.BASE, "1");
		const committedWriters = writers.filter((key) => parsed[key] === "yes");
		assert.equal(committedWriters.length, 1);
		assert.equal(existsSync(`${envPath}.lock`), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
