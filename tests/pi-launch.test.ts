import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { exitCodeFromSignal, shouldPlayStartupSplash } from "../src/pi/launch.js";

test("exitCodeFromSignal maps POSIX signals to conventional shell exit codes", () => {
	assert.equal(exitCodeFromSignal("SIGTERM"), 143);
	assert.equal(exitCodeFromSignal("SIGSEGV"), 139);
});

const TTY = { stdinIsTTY: true, stdoutIsTTY: true };

test("the startup splash only plays for interactive fullscreen TUI runs", () => {
	assert.equal(shouldPlayStartupSplash({ piArgs: [] }, true, TTY, {}), true);
	// One-shot, JSON and RPC runs never start the TUI.
	assert.equal(shouldPlayStartupSplash({ piArgs: [] }, false, TTY, {}), false);
	// Piped stdin or stdout would garble the scene and the shell.
	assert.equal(shouldPlayStartupSplash({ piArgs: [] }, true, { stdinIsTTY: true, stdoutIsTTY: false }, {}), false);
	assert.equal(shouldPlayStartupSplash({ piArgs: [] }, true, { stdoutIsTTY: true }, {}), false);
});

test("the scrollback renderer keeps the alternate screen to itself", () => {
	// Pi's regular mode draws on the main screen; an inherited alt screen hides the transcript.
	assert.equal(shouldPlayStartupSplash({ piArgs: ["--tui-mode", "regular"] }, true, TTY, {}), false);
	assert.equal(shouldPlayStartupSplash({ piArgs: ["--tui-mode", "fullscreen"] }, true, TTY, {}), true);
	assert.equal(shouldPlayStartupSplash({ piArgs: ["--other", "regular"] }, true, TTY, {}), true);
});

test("KATIP_NO_SPLASH opts out while KATIP_NO_SPLASH=0 keeps the splash", () => {
	assert.equal(shouldPlayStartupSplash({ piArgs: [] }, true, TTY, { KATIP_NO_SPLASH: "1" }), false);
	assert.equal(shouldPlayStartupSplash({ piArgs: [] }, true, TTY, { KATIP_NO_SPLASH: "yes" }), false);
	assert.equal(shouldPlayStartupSplash({ piArgs: [] }, true, TTY, { KATIP_NO_SPLASH: "0" }), true);
	assert.equal(shouldPlayStartupSplash({ piArgs: [] }, true, TTY, { KATIP_NO_SPLASH: "false" }), true);
	assert.equal(shouldPlayStartupSplash({ piArgs: [] }, true, TTY, {}), true);
});

// The `/kurulum` handoff is the only path that touches signal handling, so it is
// exercised end to end: a real launcher process spawns a stub Pi over IPC.
const STUB_PI = `
const { randomUUID } = require("node:crypto");
const id = randomUUID();
const log = (message) => process.stdout.write("STUB:" + message + "\\n");
process.on("message", (message) => {
	if (!message || message.type !== "katip.setup.handoff.ack") return;
	if (message.active) {
		log("ack");
		return;
	}
	log("end-ack");
	process.exit(0);
});
process.send({ type: "katip.setup.handoff", id, active: true });
setTimeout(() => {
	// A malformed end and a mismatched id must not drop the protection.
	process.send({ type: "katip.setup.handoff", id: "not-a-uuid", active: false });
	process.send({ type: "katip.setup.handoff", id: randomUUID(), active: false });
	process.send({ type: "other", id });
}, 250);
setTimeout(() => log("alive"), 700);
setTimeout(() => process.send({ type: "katip.setup.handoff", id, active: false }), 800);
setTimeout(() => {
	log("no-end-ack");
	process.exit(3);
}, 5000);
`;

const HARNESS = `
import { runPi } from ${JSON.stringify(new URL("../src/pi/launch.ts", import.meta.url).href)};
const before = process.listenerCount("SIGINT");
let max = before;
const timer = setInterval(() => {
	max = Math.max(max, process.listenerCount("SIGINT"));
}, 20);
// The same listener path a terminal Ctrl+C takes, without signalling the test.
setTimeout(() => process.emit("SIGINT", "SIGINT"), 450);
const code = await runPi(
	{ appRoot: process.env.STUB_APP_ROOT, workingDir: process.cwd(), sessionDir: process.cwd(), katipAgentDir: process.cwd() },
	[],
	process.env,
	"ignore",
);
clearInterval(timer);
process.stdout.write("HARNESS:before=" + before + " max=" + max + " after=" + process.listenerCount("SIGINT") + " code=" + code + "\\n");
`;

function runHandoffHarness(withStub: boolean): { status: number | null; output: string } {
	const root = mkdtempSync(join(tmpdir(), "katip-handoff-"));
	try {
		const packageRoot = join(root, "node_modules", "@earendil-works", "pi-coding-agent");
		mkdirSync(packageRoot, { recursive: true });
		writeFileSync(join(root, "package.json"), JSON.stringify({ name: "stub-app", version: "1.0.0" }), "utf8");
		writeFileSync(
			join(packageRoot, "package.json"),
			JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.0.0", bin: { pi: "cli.js" } }),
			"utf8",
		);
		writeFileSync(join(packageRoot, "cli.js"), withStub ? STUB_PI : "process.exit(0);\n", "utf8");
		const harnessPath = join(root, "harness.mjs");
		writeFileSync(harnessPath, HARNESS, "utf8");
		// tsx resolves from the working directory, so the harness runs from the repo.
		const result = spawnSync(process.execPath, ["--import", "tsx", harnessPath], {
			cwd: resolve(dirname(fileURLToPath(import.meta.url)), ".."),
			encoding: "utf8",
			env: { ...process.env, STUB_APP_ROOT: root, KATIP_NO_SPLASH: "1" },
			timeout: 30_000,
		});
		return { status: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

test("an active setup handoff ignores the terminal interrupt and never kills Pi", () => {
	const { status, output } = runHandoffHarness(true);
	assert.equal(status, 0, output);
	assert.match(output, /STUB:ack/);
	// A forwarded SIGINT would terminate the stub without running its timers.
	assert.match(output, /STUB:alive/);
	assert.match(output, /STUB:end-ack/);
	const harness = /HARNESS:before=(\d+) max=(\d+) after=(\d+) code=(\d+)/.exec(output);
	assert.ok(harness, output);
	const [, before, max, after, code] = harness;
	assert.equal(Number(max), Number(before) + 1, "the handoff installs exactly one listener");
	assert.equal(Number(after), Number(before), "the listener is removed when the handoff ends");
	assert.equal(Number(code), 0);
});

test("a run without a handoff leaves SIGINT handling untouched", () => {
	const { status, output } = runHandoffHarness(false);
	assert.equal(status, 0, output);
	const harness = /HARNESS:before=(\d+) max=(\d+) after=(\d+) code=(\d+)/.exec(output);
	assert.ok(harness, output);
	assert.equal(harness[1], harness[2]);
	assert.equal(harness[1], harness[3]);
});
