import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { EventEmitter } from "node:events";
import {
	canOverlapSplashWithPi,
	exitCodeFromSignal,
	launchPiChat,
	shouldPlayStartupSplash,
	startPiProcess,
} from "../src/pi/launch.js";
import { SPLASH_DONE_IPC_TYPE, SPLASH_READY_IPC_TYPE, waitForSplashRelease } from "../src/pi/splash-gate.js";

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

test("waitForSplashRelease is inert without KATIP_WAIT_SPLASH_IPC=1 and releases cleanly on IPC, disconnect, or timeout", async () => {
	assert.equal(await waitForSplashRelease({ env: {} }), "skipped");
	assert.equal(
		await waitForSplashRelease({
			env: { KATIP_WAIT_SPLASH_IPC: "1" },
			ipc: { connected: false, on() {}, off() {} },
		}),
		"skipped",
	);

	// Immediate release on katip.pi.ready -> katip.splash.done
	const emitter = new EventEmitter();
	const sent: unknown[] = [];
	const immediateResult = await waitForSplashRelease({
		env: { KATIP_WAIT_SPLASH_IPC: "1" },
		timeoutMs: 2000,
		ipc: {
			connected: true,
			send(msg) {
				sent.push(msg);
				emitter.emit("message", { type: SPLASH_DONE_IPC_TYPE });
			},
			on(ev, fn) { emitter.on(ev, fn); },
			off(ev, fn) { emitter.off(ev, fn); },
		},
	});
	assert.equal(immediateResult, "released");
	assert.deepEqual(sent, [{ type: SPLASH_READY_IPC_TYPE }]);
	assert.equal(emitter.listenerCount("message"), 0);
	assert.equal(emitter.listenerCount("disconnect"), 0);

	// Disconnect unblocks without hanging
	const disconnectEmitter = new EventEmitter();
	const disconnectResult = await waitForSplashRelease({
		env: { KATIP_WAIT_SPLASH_IPC: "1" },
		timeoutMs: 2000,
		ipc: {
			connected: true,
			send() {
				queueMicrotask(() => disconnectEmitter.emit("disconnect"));
			},
			on(ev, fn) { disconnectEmitter.on(ev, fn); },
			off(ev, fn) { disconnectEmitter.off(ev, fn); },
		},
	});
	assert.equal(disconnectResult, "disconnected");

	// Safety timeout unblocks without hanging
	const timeoutEmitter = new EventEmitter();
	const timeoutResult = await waitForSplashRelease({
		env: { KATIP_WAIT_SPLASH_IPC: "1" },
		timeoutMs: 30,
		ipc: {
			connected: true,
			send() {},
			on(ev, fn) { timeoutEmitter.on(ev, fn); },
			off(ev, fn) { timeoutEmitter.off(ev, fn); },
		},
	});
	assert.equal(timeoutResult, "timeout");
});

test("startPiProcess completes splash-gate IPC handshake in both ready-first and release-first orderings", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "katip-splash-ipc-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const pkgRoot = join(root, "node_modules", "@earendil-works", "pi-coding-agent");
	mkdirSync(pkgRoot, { recursive: true });
	writeFileSync(join(root, "package.json"), JSON.stringify({ name: "stub-app", version: "1.0.0" }), "utf8");
	writeFileSync(
		join(pkgRoot, "package.json"),
		JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.0.0", bin: { pi: "cli.js" } }),
		"utf8",
	);
	writeFileSync(
		join(pkgRoot, "cli.js"),
		`
		const delay = Number(process.env.STUB_READY_DELAY_MS || "0");
		const timer = setTimeout(() => process.exit(42), 5000);
		process.on("message", (m) => {
			if (m && m.type === ${JSON.stringify(SPLASH_DONE_IPC_TYPE)}) {
				clearTimeout(timer);
				process.exit(0);
			}
		});
		setTimeout(() => process.send({ type: ${JSON.stringify(SPLASH_READY_IPC_TYPE)} }), delay);
		`,
		"utf8",
	);

	const baseOptions = { appRoot: root, workingDir: root, sessionDir: root, katipAgentDir: root };

	// Ordering 1: child sends katip.pi.ready before parent releases splash
	const handle1 = startPiProcess(baseOptions, [], { ...process.env, STUB_READY_DELAY_MS: "0" }, "ignore");
	await new Promise((r) => setTimeout(r, 150));
	handle1.releaseSplashGate();
	assert.equal(await handle1.exitPromise, 0);

	// Ordering 2: parent releases splash BEFORE child sends katip.pi.ready (user skipped splash early)
	const handle2 = startPiProcess(baseOptions, [], { ...process.env, STUB_READY_DELAY_MS: "150" }, "ignore");
	handle2.releaseSplashGate();
	assert.equal(await handle2.exitPromise, 0);
});

test("canOverlapSplashWithPi falls back to sequential startup on session flags or untrusted .pi project resources", (t) => {
	const root = mkdtempSync(join(tmpdir(), "katip-overlap-check-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
	const agentDir = join(root, "agent");
	const workDir = join(root, "work");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(workDir, { recursive: true });
	const settingsPath = join(agentDir, "settings.json");
	writeFileSync(
		settingsPath,
		JSON.stringify({ packages: [join(repoRoot, "src", "pi", "splash-gate.ts")] }),
		"utf8",
	);

	const opts = { appRoot: repoRoot, workingDir: workDir, katipAgentDir: agentDir, piArgs: [] as string[] };
	assert.equal(canOverlapSplashWithPi(opts, settingsPath, true), true);
	assert.equal(canOverlapSplashWithPi(opts, settingsPath, false), false);
	assert.equal(canOverlapSplashWithPi({ ...opts, piArgs: ["--resume"] }, settingsPath, true), false);
	assert.equal(canOverlapSplashWithPi({ ...opts, piArgs: ["--no-extensions"] }, settingsPath, true), false);

	// Untrusted .pi/settings.json disables overlap until trusted in trust.json
	mkdirSync(join(workDir, ".pi"), { recursive: true });
	writeFileSync(join(workDir, ".pi", "settings.json"), "{}\n", "utf8");
	assert.equal(canOverlapSplashWithPi(opts, settingsPath, true), false);
});

test("waitForSplashRelease refreshes stdout dimensions before resolving so child Pi sees post-splash size on Windows", async () => {
	const emitter = new EventEmitter();
	let refreshed = 0;
	const result = await waitForSplashRelease({
		env: { KATIP_WAIT_SPLASH_IPC: "1" },
		timeoutMs: 2000,
		stdout: {
			_refreshSize() {
				refreshed += 1;
			},
		},
		ipc: {
			connected: true,
			send() {
				emitter.emit("message", { type: SPLASH_DONE_IPC_TYPE });
			},
			on(ev, fn) { emitter.on(ev, fn); },
			off(ev, fn) { emitter.off(ev, fn); },
		},
	});
	assert.equal(result, "released");
	assert.equal(refreshed, 1);
});

test("launchPiChat awaits maximizeTerminalWindow BEFORE starting splash and Pi in both overlapped and sequential paths", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "katip-launch-order-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
	const agentDir = join(root, "agent");
	const workDir = join(root, "work");
	const sessionDir = join(root, "sessions");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(workDir, { recursive: true });
	mkdirSync(sessionDir, { recursive: true });

	const baseOptions = {
		appRoot: repoRoot,
		workingDir: workDir,
		sessionDir,
		katipAgentDir: agentDir,
		piArgs: [] as string[],
	};

	const emptyExecutables = {
		browser: undefined,
		chrome: undefined,
		python: undefined,
		pandoc: undefined,
		mermaid: undefined,
	};

	// 1. Overlapped splash + Pi path: maximize MUST settle before BOTH startPiProcess and playStartupSplash.
	{
		const events: string[] = [];
		let resolveMaximize!: () => void;
		const maximizePromise = new Promise<void>((r) => {
			resolveMaximize = () => {
				events.push("maximize:done");
				r();
			};
		});
		let resolvePiExit!: (code: number) => void;
		const launchPromise = launchPiChat(baseOptions, {
			stdoutIsTTY: true,
			stdinIsTTY: true,
			maximizeTerminalWindow: () => {
				events.push("maximize:start");
				return maximizePromise;
			},
			resolveAllExecutables: async () => emptyExecutables as never,
			releaseCorruptSubagentMarkers: () => [],
			shouldPlayStartupSplash: () => true,
			canOverlapSplashWithPi: () => true,
			startPiProcess: () => {
				events.push("pi:start");
				return {
					exitPromise: new Promise<number>((r) => {
						resolvePiExit = r;
					}),
					isExited: () => false,
					releaseSplashGate: () => {
						events.push("pi:release-splash-gate");
						resolvePiExit(0);
					},
				};
			},
			playStartupSplash: async () => {
				events.push("splash:start");
				await new Promise((r) => setTimeout(r, 10));
				events.push("splash:done");
				return "done";
			},
			leaveSplashAltScreen: () => {
				events.push("alt-screen:leave");
			},
		});

		await new Promise((r) => setTimeout(r, 25));
		assert.deepEqual(events, ["maximize:start"], "neither splash nor Pi may start before maximize settles");

		resolveMaximize();
		await launchPromise;

		assert.deepEqual(events, [
			"maximize:start",
			"maximize:done",
			"pi:start",
			"splash:start",
			"splash:done",
			"pi:release-splash-gate",
			"alt-screen:leave",
		]);
	}

	// 2. Sequential splash path: maximize MUST settle before playStartupSplash and runPi.
	{
		const events: string[] = [];
		let resolveMaximize!: () => void;
		const maximizePromise = new Promise<void>((r) => {
			resolveMaximize = () => {
				events.push("maximize:done");
				r();
			};
		});
		const launchPromise = launchPiChat(baseOptions, {
			stdoutIsTTY: true,
			stdinIsTTY: true,
			maximizeTerminalWindow: () => {
				events.push("maximize:start");
				return maximizePromise;
			},
			resolveAllExecutables: async () => emptyExecutables as never,
			releaseCorruptSubagentMarkers: () => [],
			shouldPlayStartupSplash: () => true,
			canOverlapSplashWithPi: () => false,
			playStartupSplash: async () => {
				events.push("splash:start");
				events.push("splash:done");
				return "done";
			},
			runPi: async () => {
				events.push("pi:run");
				return 0;
			},
			leaveSplashAltScreen: () => {
				events.push("alt-screen:leave");
			},
		});

		await new Promise((r) => setTimeout(r, 25));
		assert.deepEqual(events, ["maximize:start"], "sequential splash must wait for maximize to settle");

		resolveMaximize();
		await launchPromise;

		assert.deepEqual(events, [
			"maximize:start",
			"maximize:done",
			"splash:start",
			"splash:done",
			"pi:run",
			"alt-screen:leave",
		]);
	}
});
