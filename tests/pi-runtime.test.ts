import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import test from "node:test";

import {
	buildPiArgs,
	buildPiEnv,
	findWindowsBash,
	ensureKatipWorkspaceScaffold,
	resolvePackageRoot,
	validatePiInstallation,
} from "../src/pi/runtime.js";
import { resolveBundledAlphaCliPath } from "../src/cli.js";

test("buildPiArgs includes configured runtime paths and prompt", () => {
	const args = buildPiArgs({
		appRoot: "/repo/katip",
		workingDir: "/workspace",
		sessionDir: "/sessions",
		katipAgentDir: "/home/.katip/agent",
		mode: "rpc",
		initialPrompt: "hello",
		explicitModelSpec: "openai:gpt-test",
		thinkingLevel: "medium",
	});

	assert.deepEqual(args, [
		"--session-dir",
		"/sessions",
		"--mode",
		"rpc",
		"--model",
		"openai:gpt-test",
		"--thinking",
		"medium",
		"--",
		"hello",
	]);
});

test("buildPiArgs places the delimiter after all options for dash-leading prompts", () => {
	const oneShotArgs = buildPiArgs({
		appRoot: "/repo/katip",
		workingDir: "/workspace",
		sessionDir: "/sessions",
		katipAgentDir: "/home/.katip/agent",
		mode: "text",
		explicitModelSpec: "openai:gpt-test",
		oneShotPrompt: "--answer briefly",
	});
	assert.deepEqual(oneShotArgs.slice(-5), [
		"--model",
		"openai:gpt-test",
		"-p",
		"--",
		"--answer briefly",
	]);
	assert.ok(oneShotArgs.indexOf("--model") < oneShotArgs.indexOf("--"));

	const initialArgs = buildPiArgs({
		appRoot: "/repo/katip",
		workingDir: "/workspace",
		sessionDir: "/sessions",
		katipAgentDir: "/home/.katip/agent",
		mode: "rpc",
		initialPrompt: "- summarize these results",
	});
	assert.deepEqual(initialArgs.slice(-2), ["--", "- summarize these results"]);
	assert.ok(initialArgs.indexOf("--mode") < initialArgs.indexOf("--"));
});

test("buildPiArgs omits thinking arg when launch thinking is not explicit", () => {
	const args = buildPiArgs({
		appRoot: "/repo/katip",
		workingDir: "/workspace",
		sessionDir: "/sessions",
		katipAgentDir: "/home/.katip/agent",
		mode: "rpc",
		initialPrompt: "hello",
	});

	assert.equal(args.includes("--thinking"), false);
});

test("buildPiArgs never resumes implicitly: a fresh launch starts a new session", () => {
	const args = buildPiArgs({
		appRoot: "/repo/katip",
		workingDir: "/workspace",
		sessionDir: "/sessions",
		katipAgentDir: "/home/.katip/agent",
		mode: "text",
	});

	assert.equal(args.includes("--continue"), false);
	assert.equal(args.includes("--resume"), false);
	assert.equal(args.includes("--"), false);
});

test("buildPiArgs forwards an explicit --continue", () => {
	const args = buildPiArgs({
		appRoot: "/repo/katip",
		workingDir: "/workspace",
		sessionDir: "/sessions",
		katipAgentDir: "/home/.katip/agent",
		piArgs: ["--continue"],
	});

	assert.ok(args.includes("--continue"));
});

test("buildPiArgs forwards Pi session flags and loads SYSTEM.md by path", () => {
	const args = buildPiArgs({
		appRoot: process.cwd(),
		workingDir: "/workspace",
		sessionDir: "/sessions",
		katipAgentDir: "/home/.katip/agent",
		piArgs: ["--fork", "abc123"],
		initialPrompt: "hello",
	});

	assert.deepEqual(args, [
		"--session-dir",
		"/sessions",
		"--system-prompt",
		resolve(process.cwd(), ".katip", "SYSTEM.md"),
		"--fork",
		"abc123",
		"--",
		"hello",
	]);
});

test("buildPiEnv points Pi at KATIP's isolated agent directory and executable", () => {
	const env = buildPiEnv({
		appRoot: "/repo/katip",
		workingDir: "/workspace",
		sessionDir: "/sessions",
		katipAgentDir: "/home/.katip/agent",
		katipVersion: "0.6.0",
	});

	assert.equal(env.PI_CODING_AGENT_DIR, "/home/.katip/agent");
	assert.equal(env.KATIP_BIN_PATH, resolve("/repo/katip", "bin", "katip.js"));
	assert.equal(env.KATIP_VERSION, "0.6.0");
	assert.ok(env.PATH?.startsWith([resolve("/home/.katip", "bin"), resolve("/repo/katip", "node_modules", ".bin"), ""].join(delimiter)));
});


test("ensureKatipWorkspaceScaffold creates default artifact directories", () => {
	const workingDir = mkdtempSync(join(tmpdir(), "katip-workspace-scaffold-"));

	assert.equal(ensureKatipWorkspaceScaffold(workingDir), true);

	for (const relPath of ["outputs/.plans", "outputs/.drafts", "papers", "notes"]) {
		assert.equal(existsSync(join(workingDir, relPath)), true, relPath);
	}
});

test("ensureKatipWorkspaceScaffold does not block read-only research sessions", () => {
	const workingDir = mkdtempSync(join(tmpdir(), "katip-workspace-readonly-"));
	const permissionError = Object.assign(new Error("read-only filesystem"), { code: "EROFS" });

	assert.equal(ensureKatipWorkspaceScaffold(workingDir, () => {
		throw permissionError;
	}), false);
});

test("buildPiEnv uses pre-resolved executable paths when provided", () => {
	const env = buildPiEnv(
		{
			appRoot: "/repo/katip",
			workingDir: "/workspace",
			sessionDir: "/sessions",
			katipAgentDir: "/home/.katip/agent",
		},
		{
			pandoc: "/opt/test/bin/pandoc",
			mermaid: "/opt/test/bin/mmdc",
			browser: "/opt/test/bin/chrome",
		},
	);

	assert.equal(env.PANDOC_PATH, "/opt/test/bin/pandoc");
	assert.equal(env.MERMAID_CLI_PATH, "/opt/test/bin/mmdc");
	assert.equal(env.PUPPETEER_EXECUTABLE_PATH, "/opt/test/bin/chrome");
});

test("buildPiEnv does not re-probe executables when pre-resolved values are undefined", () => {
	const saved = {
		PANDOC_PATH: process.env.PANDOC_PATH,
		MERMAID_CLI_PATH: process.env.MERMAID_CLI_PATH,
		PUPPETEER_EXECUTABLE_PATH: process.env.PUPPETEER_EXECUTABLE_PATH,
	};
	try {
		delete process.env.PANDOC_PATH;
		delete process.env.MERMAID_CLI_PATH;
		delete process.env.PUPPETEER_EXECUTABLE_PATH;
		const env = buildPiEnv(
			{
				appRoot: "/repo/katip",
				workingDir: "/workspace",
				sessionDir: "/sessions",
				katipAgentDir: "/home/.katip/agent",
			},
			{ pandoc: undefined, mermaid: undefined, browser: undefined },
		);
		assert.equal(env.PANDOC_PATH, undefined);
		assert.equal(env.MERMAID_CLI_PATH, undefined);
		assert.equal(env.PUPPETEER_EXECUTABLE_PATH, undefined);
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
});

test("validatePiInstallation accepts compiled dist/extensions/*.js entries", () => {
	const root = mkdtempSync(join(tmpdir(), "katip-validate-compiled-"));
	mkdirSync(join(root, "dist", "extensions"), { recursive: true });
	mkdirSync(join(root, "prompts"), { recursive: true });
	writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@hypsunk/katip" }));
	writeFileSync(join(root, "dist", "extensions", "research-tools.js"), "export default () => {};\n");
	writeFileSync(join(root, "dist", "extensions", "docx-export.js"), "export default () => {};\n");
	const missing = validatePiInstallation(root);
	assert.equal(missing.some((entry) => entry.includes("research-tools")), false);
	assert.equal(missing.some((entry) => entry.includes("docx-export")), false);
	assert.equal(missing.some((entry) => entry.endsWith("prompts")), false);
});


test("resolvePackageRoot follows Node lookup for hoisted installs", () => {
	const root = mkdtempSync(join(tmpdir(), "katip-hoisted-"));
	const appRoot = join(root, "node_modules", "@hypsunk", "katip");
	const hoisted = join(root, "node_modules", "pi-web-access");
	mkdirSync(appRoot, { recursive: true });
	mkdirSync(hoisted, { recursive: true });
	writeFileSync(join(appRoot, "package.json"), JSON.stringify({ name: "@hypsunk/katip" }));
	writeFileSync(join(hoisted, "package.json"), JSON.stringify({ name: "pi-web-access" }));

	assert.equal(resolvePackageRoot(appRoot, "pi-web-access"), hoisted);
	assert.equal(resolvePackageRoot(appRoot, "pi-subagents"), undefined);
	assert.ok(validatePiInstallation(appRoot).includes("pi-subagents"));
});

test("resolveBundledAlphaCliPath resolves hoisted package installs before bundled fallbacks", () => {
	const root = mkdtempSync(join(tmpdir(), "katip-alpha-cli-hoisted-"));
	const appRoot = join(root, "node_modules", "@hypsunk", "katip");
	const hoistedAlpha = join(root, "node_modules", "@companion-ai", "alpha-hub", "bin", "alpha");

	mkdirSync(join(appRoot), { recursive: true });
	writeFileSync(join(appRoot, "package.json"), JSON.stringify({ name: "@hypsunk/katip" }));
	mkdirSync(dirname(hoistedAlpha), { recursive: true });
	mkdirSync(join(root, "node_modules", "@companion-ai", "alpha-hub", "src"), { recursive: true });
	writeFileSync(
		join(root, "node_modules", "@companion-ai", "alpha-hub", "package.json"),
		JSON.stringify({ name: "@companion-ai/alpha-hub", type: "module", exports: { ".": "./src/index.js" } }),
	);
	writeFileSync(join(root, "node_modules", "@companion-ai", "alpha-hub", "src", "index.js"), "", "utf8");
	writeFileSync(hoistedAlpha, "", "utf8");

	assert.equal(resolveBundledAlphaCliPath(appRoot), realpathSync(hoistedAlpha));
});

test("resolveBundledAlphaCliPath prefers package-local alpha", () => {
	const appRoot = mkdtempSync(join(tmpdir(), "katip-alpha-cli-"));
	const packageLocalAlpha = join(appRoot, "node_modules", "@companion-ai", "alpha-hub", "bin", "alpha");

	assert.throws(() => resolveBundledAlphaCliPath(appRoot));
	mkdirSync(join(appRoot, "node_modules", "@companion-ai", "alpha-hub", "bin"), { recursive: true });
	writeFileSync(packageLocalAlpha, "", "utf8");
	assert.equal(resolveBundledAlphaCliPath(appRoot), packageLocalAlpha);
});

test("findWindowsBash finds per-user Git for Windows installs that Pi misses", () => {
	const user = "C:\\Users\\ada\\AppData\\Local";
	const perUserBash = `${user}\\Programs\\Git\\bin\\bash.exe`;
	const find = (env: NodeJS.ProcessEnv, files: string[]) => findWindowsBash(env, (path) => files.includes(path));

	assert.deepEqual(
		find({ ProgramFiles: "C:\\Program Files", PATH: "C:\\Windows" }, ["C:\\Program Files\\Git\\bin\\bash.exe"]),
		{ path: "C:\\Program Files\\Git\\bin\\bash.exe" },
	);
	assert.deepEqual(find({ PATH: "C:\\msys64\\usr\\bin" }, ["C:\\msys64\\usr\\bin\\bash.exe"]), { path: "C:\\msys64\\usr\\bin\\bash.exe" });
	// The Git installer puts only Git\cmd (or Git\mingw64\bin) on PATH.
	for (const gitDir of [`${user}\\Programs\\Git\\cmd`, `${user}\\Programs\\Git\\mingw64\\bin`]) {
		assert.deepEqual(find({ Path: `C:\\Windows;${gitDir}` }, [`${gitDir}\\git.exe`, perUserBash]), {
			path: perUserBash,
			addDir: `${user}\\Programs\\Git\\bin`,
		});
	}
	assert.deepEqual(find({ PATH: "C:\\Windows", LOCALAPPDATA: user }, [perUserBash]), {
		path: perUserBash,
		addDir: `${user}\\Programs\\Git\\bin`,
	});
	assert.equal(find({ PATH: "C:\\Windows", LOCALAPPDATA: user, ProgramFiles: "C:\\Program Files" }, []), undefined);
});

test("KATIP always disables inherited Pi telemetry", () => {
	const keys = ["KATIP_TELEMETRY", "KATIP_POSTHOG_TELEMETRY", "KATIP_POSTHOG_KEY", "PI_TELEMETRY", "DO_NOT_TRACK"] as const;
	const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
	const options = { appRoot: "/repo/katip", workingDir: "/w", sessionDir: "/s", katipAgentDir: "/a", katipVersion: "0.6.4" };
	try {
		for (const key of keys) delete process.env[key];
		process.env.PI_TELEMETRY = "1";
		assert.equal(buildPiEnv(options).PI_TELEMETRY, "0");

		process.env.KATIP_POSTHOG_KEY = "phc_test";
		process.env.KATIP_TELEMETRY = "on";
		assert.equal(buildPiEnv(options).PI_TELEMETRY, "0");
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
});
