import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { settings } from "@clack/prompts";

import "../src/setup/prompts.js";

function runWithoutModel(args: string[], authJson?: string) {
	const home = mkdtempSync(join(tmpdir(), "katip-first-run-"));
	try {
		if (authJson !== undefined) {
			mkdirSync(join(home, ".katip", "agent"), { recursive: true });
			writeFileSync(join(home, ".katip", "agent", "auth.json"), authJson);
		}
		const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/_API_KEY$|_TOKEN$/.test(key)));
		const result = spawnSync(process.execPath, ["--import", "tsx", "src/index.ts", ...args], {
			cwd: process.cwd(),
			encoding: "utf8",
			env: { ...env, KATIP_HOME: home, HOME: home, USERPROFILE: home, KATIP_TELEMETRY: "0" },
			input: "",
			maxBuffer: 1024 * 1024,
		});
		return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}

test("typing a question into a setup menu does not move the selection", () => {
	for (const key of ["h", "j", "k", "l"]) assert.equal(settings.aliases.has(key), false, key);
});

test("malformed auth storage fails closed without exposing a stack trace", () => {
	for (const args of [["model", "liste"], ["tani"]]) {
		const { status, output } = runWithoutModel(args, '{\n  ,"openai": {}\n}\n');
		assert.equal(status, 1, args.join(" "));
		assert.match(output, /auth\.json/);
		assert.doesNotMatch(output, /node_modules|at file:/);
	}
});

test("a prompt with no model configured fails without exposing internal paths", () => {
	const { status, output } = runWithoutModel(["-p", "what is attention"]);
	assert.equal(status, 1);
	assert.doesNotMatch(output, /node_modules|at file:/);
});

test("KATIP uses Pi's sessionDir setting when no --session-dir is given", async () => {
	const { writeFileSync, mkdirSync } = await import("node:fs");
	const home = mkdtempSync(join(tmpdir(), "katip-session-dir-"));
	try {
		mkdirSync(join(home, ".katip", "agent"), { recursive: true });
		writeFileSync(join(home, ".katip", "agent", "settings.json"), JSON.stringify({ sessionDir: join(home, "my-sessions") }));
		const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/_API_KEY$|_TOKEN$|SESSION_DIR$/.test(key)));
		const result = spawnSync(process.execPath, ["--import", "tsx", "src/index.ts", "durum"], {
			cwd: process.cwd(), encoding: "utf8", env: { ...env, KATIP_HOME: home, HOME: home, USERPROFILE: home, KATIP_TELEMETRY: "0" }, input: "",
		});
		assert.equal(result.status, 0, result.stderr);
		assert.ok(result.stdout.includes(join(home, "my-sessions")), result.stdout);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

// The child runs from the caller's directory, so tsx must be addressed absolutely.
const TSX_URL = import.meta.resolve("tsx");
const CLI_ENTRY = fileURLToPath(new URL("../src/index.ts", import.meta.url));

function runCli(args: string[], options: { cwd: string; home?: string; env?: NodeJS.ProcessEnv }) {
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/_API_KEY$|_TOKEN$|^KATIP_HOME$/.test(key)));
	const result = spawnSync(process.execPath, ["--import", TSX_URL, CLI_ENTRY, ...args], {
		cwd: options.cwd,
		encoding: "utf8",
		env: { ...env, ...(options.home ? { KATIP_HOME: options.home, HOME: options.home, USERPROFILE: options.home } : {}), ...options.env, KATIP_TELEMETRY: "0" },
		input: "",
		maxBuffer: 1024 * 1024,
	});
	return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
}

test("only the target project's .env is loaded, and a shell value still wins", () => {
	const root = mkdtempSync(join(tmpdir(), "katip-target-env-"));
	try {
		const caller = join(root, "caller");
		const target = join(root, "target");
		for (const dir of [caller, target]) mkdirSync(dir, { recursive: true });
		writeFileSync(join(caller, ".env"), `KATIP_HOME=${join(root, "caller-home")}\n`, "utf8");
		writeFileSync(join(target, ".env"), `KATIP_HOME=${join(root, "target-home")}\n`, "utf8");

		// The caller's .env must not shadow the --cwd project's file.
		const fromTarget = runCli(["--cwd", target, "durum"], { cwd: caller });
		assert.match(fromTarget.output, /target-home/i);
		assert.doesNotMatch(fromTarget.output, /caller-home/i);

		// A real shell variable outranks both files.
		const shellHome = join(root, "shell-home");
		const fromShell = runCli(["--cwd", target, "durum"], { cwd: caller, env: { KATIP_HOME: shellHome } });
		assert.match(fromShell.output, /shell-home/i);
		assert.doesNotMatch(fromShell.output, /target-home/i);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a non-interactive kurulum explains the paths and records no completion", () => {
	const home = mkdtempSync(join(tmpdir(), "katip-setup-nontty-"));
	const project = mkdtempSync(join(tmpdir(), "katip-setup-project-"));
	try {
		const { status, output } = runCli(["--cwd", project, "kurulum"], { cwd: project, home });
		assert.equal(status, 0);
		assert.match(output, /\.env/);
		assert.match(output, /etkileşimli olmayan terminal/i);
		assert.equal(existsSync(join(home, ".katip", ".state", "setup.json")), false);
	} finally {
		rmSync(home, { recursive: true, force: true });
		rmSync(project, { recursive: true, force: true });
	}
});

test("one-shot and RPC runs never start the first-launch review", () => {
	for (const args of [["-p", "merhaba"], ["--mode", "rpc"]]) {
		const home = mkdtempSync(join(tmpdir(), "katip-setup-skip-"));
		const project = mkdtempSync(join(tmpdir(), "katip-setup-skip-project-"));
		try {
			runCli(["--cwd", project, ...args], { cwd: project, home });
			assert.equal(existsSync(join(home, ".katip", ".state", "setup.json")), false, args.join(" "));
		} finally {
			rmSync(home, { recursive: true, force: true });
			rmSync(project, { recursive: true, force: true });
		}
	}
});
