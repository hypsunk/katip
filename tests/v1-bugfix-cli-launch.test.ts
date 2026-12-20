import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { readEnvFallbackValue, syncGlobalEnvKeys } from "../src/config/env-file.js";
import { getModelRecordsPair } from "../src/model/catalog.js";
import { upsertProviderBaseUrl } from "../src/model/models-json.js";
import { createStderrRingBuffer, launchPiChat, startPiProcess, STDERR_TRUNCATION_NOTICE } from "../src/pi/launch.js";
import { canSkipModelRuntimeValidationFast, reconcileKatipPackages } from "../src/pi/settings-fast.js";
import { releaseCorruptAllNullSubagentMarkers, resolveSubagentsAsyncRunsDir } from "../src/pi/subagents-cleanup.js";
import { readKatipUiSettings, updateKatipUiSettings } from "../src/pi/ui-settings.js";
import { pruneStaleWindowHelpers } from "../src/pi/window.js";
import { runDoctor } from "../src/setup/doctor.js";
import { resolveAllExecutables, resolveWindowsExecutableOnPath } from "../src/system/executables.js";
import { renderSplashFrame } from "../src/ui/splash.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

type ParallelBuildFn = (
	tscTask?: () => Promise<void>,
	extTask?: () => Promise<{ fileCount: number; totalBytes: number }>,
) => Promise<{ fileCount: number; totalBytes: number }>;

async function loadRunParallelBuild(): Promise<ParallelBuildFn> {
	const mod = (await import(pathToFileURL(join(REPO_ROOT, "scripts", "build-extensions.mjs")).href)) as {
		runParallelBuild: ParallelBuildFn;
	};
	return mod.runParallelBuild;
}

function makeStubPiApp(root: string, cliSource: string): void {
	const pkgRoot = join(root, "node_modules", "@earendil-works", "pi-coding-agent");
	mkdirSync(pkgRoot, { recursive: true });
	writeFileSync(join(root, "package.json"), JSON.stringify({ name: "stub-app", version: "1.0.0" }), "utf8");
	writeFileSync(
		join(pkgRoot, "package.json"),
		JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.0.0", bin: { pi: "cli.js" } }),
		"utf8",
	);
	writeFileSync(join(pkgRoot, "cli.js"), cliSource, "utf8");
}

function makeTempDir(t: test.TestContext, prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
	return dir;
}

const EMPTY_EXECUTABLES = { pandoc: undefined, mermaid: undefined, browser: undefined };

// ---------------------------------------------------------------------------
// BUG-CLI-1: TUI stderr ring buffer, capture, handoff live-forward & replay
// ---------------------------------------------------------------------------

test("BUG-CLI-1: createStderrRingBuffer caps tail bytes without splitting UTF-8 codepoints", () => {
	const exact = createStderrRingBuffer(10);
	exact.push("0123456789");
	assert.equal(exact.isTruncated(), false);
	assert.equal(exact.toString(), "0123456789");

	// Multi-byte Turkish chars (2 bytes each) + 3-byte box glyph ('─' = E2 94 80) + 4-byte emoji
	const ring = createStderrRingBuffer(15);
	ring.push("prefix-ğüşıöçİ─🚀son");
	assert.equal(ring.isTruncated(), true);
	const output = ring.toString();
	assert.ok(output.startsWith(STDERR_TRUNCATION_NOTICE));
	assert.ok(output.endsWith("son"));
	assert.equal(output.includes("\uFFFD"), false, `unexpected UTF-8 replacement char in ${JSON.stringify(output)}`);

	// Incremental eviction across multiple small chunks landing mid-codepoint
	const multi = createStderrRingBuffer(7);
	multi.push(Buffer.from("ab", "utf8"));
	multi.push(Buffer.from("────", "utf8")); // 12 bytes
	const text = multi.toString();
	assert.ok(text.startsWith(STDERR_TRUNCATION_NOTICE));
	assert.equal(text.includes("\uFFFD"), false);
});

test("BUG-CLI-1: startPiProcess drains >128KB stderr without deadlock, persists log, and live-forwards during handoff", async (t) => {
	const root = makeTempDir(t, "katip-stderr-pipe-");
	const agentDir = join(root, "home", "agent");
	mkdirSync(agentDir, { recursive: true });
	makeStubPiApp(
		root,
		`
		const { randomUUID } = require("node:crypto");
		const id = randomUUID();
		const chunk = "ğ".repeat(1024) + "\\n"; // 2049 bytes per write
		for (let i = 0; i < 80; i++) process.stderr.write(chunk); // >160 KB
		process.on("message", (msg) => {
			if (!msg || msg.type !== "katip.setup.handoff.ack") return;
			if (msg.active) {
				process.stderr.write("LIVE_HANDOFF_MSG\\n", () => {
					setTimeout(() => process.send({ type: "katip.setup.handoff", id, active: false }), 100);
				});
			} else {
				process.stderr.write("FINAL_TAIL_MARKER\\n");
				process.exit(0);
			}
		});
		process.send({ type: "katip.setup.handoff", id, active: true });
		`,
	);

	const liveForwarded: string[] = [];
	const handle = startPiProcess(
		{ appRoot: root, workingDir: root, sessionDir: root, katipAgentDir: agentDir },
		[],
		{ ...process.env },
		"ignore",
		{
			captureStderr: true,
			stderrMaxBytes: 4096,
			stderrWriter: (chunk) => liveForwarded.push(typeof chunk === "string" ? chunk : chunk.toString("utf8")),
		},
	);
	assert.equal(await handle.exitPromise, 0);

	assert.match(liveForwarded.join(""), /LIVE_HANDOFF_MSG/);
	const captured = handle.getCapturedStderr?.() ?? "";
	assert.ok(captured.startsWith(STDERR_TRUNCATION_NOTICE));
	assert.match(captured, /FINAL_TAIL_MARKER/);
	assert.equal(captured.includes("LIVE_HANDOFF_MSG"), false, "live handoff stderr must not duplicate in buffer");
	assert.equal(captured.includes("\uFFFD"), false);

	const logPath = join(root, "home", ".state", "pi-stderr.log");
	assert.equal(existsSync(logPath), true);
	assert.match(readFileSync(logPath, "utf8"), /FINAL_TAIL_MARKER/);
});

test("BUG-CLI-1: launchPiChat suppresses stderr on TUI exit 0, replays after leaveSplashAltScreen on failure, and keeps inherit for non-TUI/passthrough", async (t) => {
	const root = makeTempDir(t, "katip-launch-stderr-");
	const agentDir = join(root, "agent");
	const workDir = join(root, "work");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(workDir, { recursive: true });
	const baseOpts = { appRoot: REPO_ROOT, workingDir: workDir, sessionDir: root, katipAgentDir: agentDir };
	const prevExitCode = process.exitCode;
	t.after(() => {
		process.exitCode = prevExitCode;
	});

	const sharedDeps = {
		stdoutIsTTY: true,
		stdinIsTTY: true,
		maximizeTerminalWindow: async () => {},
		resolveAllExecutables: async () => EMPTY_EXECUTABLES,
		releaseCorruptSubagentMarkers: () => [],
	};

	// 1-3. Overlapped exit 0 suppressed; overlapped & sequential non-zero replayed AFTER leaveSplashAltScreen
	{
		const replayed: string[] = [];
		let sawCapture: boolean | undefined;
		await launchPiChat(baseOpts, {
			...sharedDeps, shouldPlayStartupSplash: () => true, canOverlapSplashWithPi: () => true,
			playStartupSplash: async () => "done", leaveSplashAltScreen: () => {}, writeStderr: (text) => replayed.push(text),
			startPiProcess: (_o, _a, _e, _s, h) => { sawCapture = h?.captureStderr; return { exitPromise: Promise.resolve(0), isExited: () => true, releaseSplashGate: () => {}, getCapturedStderr: () => "[pi-subagents] benign\n" }; },
		});
		assert.equal(sawCapture, true);
		assert.deepEqual(replayed, []);
	}
	{
		const order: string[] = [];
		await launchPiChat(baseOpts, {
			...sharedDeps, shouldPlayStartupSplash: () => true, canOverlapSplashWithPi: () => true,
			playStartupSplash: async () => "done", leaveSplashAltScreen: () => order.push("leave-alt"), writeStderr: (text) => order.push(`stderr:${text.trim()}`),
			startPiProcess: () => ({ exitPromise: Promise.resolve(2), isExited: () => true, releaseSplashGate: () => {}, getCapturedStderr: () => "fatal crash trace" }),
		});
		assert.deepEqual(order, ["leave-alt", "stderr:fatal crash trace"]);
		assert.equal(process.exitCode, 2);
	}
	{
		const order: string[] = [];
		await launchPiChat(baseOpts, {
			...sharedDeps, shouldPlayStartupSplash: () => true, canOverlapSplashWithPi: () => false,
			playStartupSplash: async () => "done", leaveSplashAltScreen: () => order.push("leave-alt"), writeStderr: (text) => order.push(`stderr:${text.trim()}`),
			runPi: async (_o, _a, _e, _s, h) => { assert.equal(h?.captureStderr, true); h?.onCapturedStderr?.("seq crash\n"); return 1; },
		});
		assert.deepEqual(order, ["leave-alt", "stderr:seq crash"]);
	}
	// 4. Non-TUI modes (-p, json, rpc) and KATIP_STDERR_PASSTHROUGH=1 never enable stderr capture
	for (const extra of [{ oneShotPrompt: "hi" }, { mode: "json" as const }, { mode: "rpc" as const }]) {
		let receivedHooks: unknown = "unset";
		await launchPiChat({ ...baseOpts, ...extra }, {
			...sharedDeps, shouldPlayStartupSplash: () => false,
			runPi: async (_o, _a, _e, _s, hooks) => { receivedHooks = hooks; return 0; },
		});
		assert.equal(receivedHooks, undefined);
	}

	const oldPass = process.env.KATIP_STDERR_PASSTHROUGH;
	const passKeys = process.platform === "win32" ? ["KATIP_STDERR_PASSTHROUGH", "katip_stderr_passthrough"] : ["KATIP_STDERR_PASSTHROUGH"];
	try {
		for (const key of passKeys) {
			delete process.env.KATIP_STDERR_PASSTHROUGH;
			process.env[key] = "1";
			let got: unknown = "unset";
			await launchPiChat(baseOpts, { ...sharedDeps, shouldPlayStartupSplash: () => false, runPi: async (_o, _a, _e, _s, h) => { got = h; return 0; } });
			assert.equal(got, undefined, `expected passthrough for ${key}`);
		}
	} finally {
		delete process.env.KATIP_STDERR_PASSTHROUGH;
		if (oldPass !== undefined) process.env.KATIP_STDERR_PASSTHROUGH = oldPass;
	}
	// 5. Handoff stderr forwarding decodes split multi-byte UTF-8 without U+FFFD
	const forwarded: string[] = [];
	const glyph = Buffer.from("ğ─", "utf8");
	await launchPiChat(baseOpts, {
		...sharedDeps, shouldPlayStartupSplash: () => false, writeStderr: (text) => forwarded.push(text),
		runPi: async (_o, _a, _e, _s, h) => { h?.stderrWriter?.(glyph.subarray(0, 3)); h?.stderrWriter?.(glyph.subarray(3)); return 0; },
	});
	assert.equal(forwarded.join(""), "ğ─");
});

test("BUG-CLI-1: releaseCorruptAllNullSubagentMarkers releases only dead empty/all-NUL markers and preserves artifacts", (t) => {
	const root = makeTempDir(t, "katip-subagents-clean-");
	const asyncDir = join(root, "async-subagent-runs");
	const activeDir = join(asyncDir, ".active-runs");
	const aliasDir = join(activeDir, "tool-calls", "tc-1");
	mkdirSync(aliasDir, { recursive: true });

	const nowMs = Date.now();
	const oldTime = new Date(nowMs - 120_000);
	const midTime = new Date(nowMs - 30_000);
	const freshTime = new Date(nowMs - 1_000);

	const seedRun = (
		id: string,
		statusBuf: Buffer,
		mtime: Date,
		extra: { events?: string; terminal?: string; alias?: boolean } = {},
	) => {
		const dir = join(asyncDir, id);
		mkdirSync(dir, { recursive: true });
		const sp = join(dir, "status.json");
		writeFileSync(sp, statusBuf);
		utimesSync(sp, mtime, mtime);
		writeFileSync(join(dir, "output-0.log"), "keep-me", "utf8");
		if (extra.events !== undefined) writeFileSync(join(dir, "events.jsonl"), extra.events, "utf8");
		if (extra.terminal !== undefined) writeFileSync(join(dir, "process-terminal.json"), extra.terminal, "utf8");
		const mp = join(activeDir, id);
		writeFileSync(mp, "");
		utimesSync(mp, mtime, mtime);
		if (extra.alias) writeFileSync(join(aliasDir, id), "");
	};

	seedRun("dead-nul", Buffer.alloc(16384, 0), midTime, {
		events: JSON.stringify({ type: "subagent.run.started", pid: 44444 }) + "\n",
		alias: true,
	});
	seedRun("dead-empty", Buffer.alloc(0), midTime, {
		terminal: JSON.stringify({ version: 1, state: "observed" }),
	});
	seedRun("old-unknown-pid-nul", Buffer.alloc(2048, 0), oldTime, {
		terminal: Buffer.alloc(160, 0).toString("latin1"),
	});
	seedRun("young-unknown-pid-nul", Buffer.alloc(512, 0), midTime); // < 60s unknown-PID window
	seedRun("fresh-dead-nul", Buffer.alloc(512, 0), freshTime, {
		events: JSON.stringify({ type: "subagent.run.started", pid: 44444 }) + "\n",
	});
	seedRun("alive-nul", Buffer.alloc(512, 0), oldTime, {
		events: JSON.stringify({ type: "subagent.run.started", pid: 55555 }) + "\n",
	});
	seedRun("valid-json", Buffer.from('{"state":"running"}', "utf8"), oldTime, {
		events: JSON.stringify({ type: "subagent.run.started", pid: 44444 }) + "\n",
	});
	seedRun("non-nul-corrupt", Buffer.from("{broken", "utf8"), oldTime, {
		events: JSON.stringify({ type: "subagent.run.started", pid: 44444 }) + "\n",
	});

	const released = releaseCorruptAllNullSubagentMarkers({
		asyncRunsDir: asyncDir,
		now: () => nowMs,
		isPidAlive: (pid) => pid === 55555,
	}).sort();

	assert.deepEqual(released, ["dead-empty", "dead-nul", "old-unknown-pid-nul"]);
	assert.equal(existsSync(join(activeDir, "dead-nul")), false);
	assert.equal(existsSync(join(aliasDir, "dead-nul")), false);
	// Run directories and artifacts are NEVER deleted
	assert.equal(readFileSync(join(asyncDir, "dead-nul", "output-0.log"), "utf8"), "keep-me");
	assert.equal(existsSync(join(asyncDir, "dead-nul", "status.json")), true);
	// Retained markers
	for (const keep of ["young-unknown-pid-nul", "fresh-dead-nul", "alive-nul", "valid-json", "non-nul-corrupt"]) {
		assert.equal(existsSync(join(activeDir, keep)), true, `marker ${keep} must be preserved`);
	}

	// Honors PI_SUBAGENTS_TEMP_ROOT override and missing dirs fail-soft
	assert.equal(
		resolveSubagentsAsyncRunsDir({ env: { PI_SUBAGENTS_TEMP_ROOT: root } }),
		join(resolve(root), "async-subagent-runs"),
	);
	assert.deepEqual(releaseCorruptAllNullSubagentMarkers({ asyncRunsDir: join(root, "missing") }), []);

	const linkType = process.platform === "win32" ? "junction" : "dir";
	const outside = join(root, "outside");
	const victimDir = join(outside, "victim-dir");
	const victimFile = join(victimDir, "run-j");
	mkdirSync(victimDir, { recursive: true });
	writeFileSync(victimFile, "do-not-delete", "utf8");
	const seedCorrupt = (dir: string, mkActive: boolean) => {
		mkdirSync(join(dir, "run-j"), { recursive: true });
		writeFileSync(join(dir, "run-j", "status.json"), Buffer.alloc(64, 0));
		utimesSync(join(dir, "run-j", "status.json"), oldTime, oldTime);
		if (mkActive) { mkdirSync(join(dir, ".active-runs"), { recursive: true }); writeFileSync(join(dir, ".active-runs", "run-j"), ""); utimesSync(join(dir, ".active-runs", "run-j"), oldTime, oldTime); }
	};
	const jRoot = join(root, "j-async");
	seedCorrupt(jRoot, true);
	symlinkSync(outside, join(jRoot, ".active-runs", "tool-calls"), linkType);
	symlinkSync(jRoot, join(root, "j-async-link"), linkType);
	assert.deepEqual(releaseCorruptAllNullSubagentMarkers({ asyncRunsDir: join(root, "j-async-link"), now: () => nowMs }), []);
	assert.deepEqual(releaseCorruptAllNullSubagentMarkers({ asyncRunsDir: jRoot, now: () => nowMs }), ["run-j"]);
	assert.equal(existsSync(victimFile) && existsSync(victimDir), true, "tool-calls junction target must survive");
	const j2Root = join(root, "j2-async");
	const j2ActiveReal = join(root, "j2-active-real");
	seedCorrupt(j2Root, false);
	mkdirSync(j2ActiveReal, { recursive: true });
	writeFileSync(join(j2ActiveReal, "run-j"), "");
	utimesSync(join(j2ActiveReal, "run-j"), oldTime, oldTime);
	symlinkSync(j2ActiveReal, join(j2Root, ".active-runs"), linkType);
	assert.deepEqual(releaseCorruptAllNullSubagentMarkers({ asyncRunsDir: j2Root, now: () => nowMs }), []);
	unlinkSync(join(j2Root, ".active-runs"));
	seedCorrupt(j2Root, true);
	mkdirSync(join(j2Root, ".active-runs", "tool-calls", "link-alias"), { recursive: true });
	symlinkSync(victimDir, join(j2Root, ".active-runs", "tool-calls", "linked-dir"), linkType);
	symlinkSync(victimDir, join(j2Root, ".active-runs", "tool-calls", "link-alias", "run-j"), linkType);
	assert.deepEqual(releaseCorruptAllNullSubagentMarkers({ asyncRunsDir: j2Root, now: () => nowMs }), ["run-j"]);
	assert.equal(existsSync(victimFile) && existsSync(join(j2Root, ".active-runs", "tool-calls", "link-alias", "run-j")), true);
});

test("releaseCorruptAllNullSubagentMarkers aborts on mid-check status revival, PID revival, or marker swap", (t) => {
	const root = makeTempDir(t, "katip-subagents-toctou-"), nowMs = Date.now(), oldTime = new Date(nowMs - 120_000);
	const setup = (name: string) => {
		const asyncDir = join(root, name), activeDir = join(asyncDir, ".active-runs"), runDir = join(asyncDir, "run-1");
		mkdirSync(activeDir, { recursive: true }); mkdirSync(runDir, { recursive: true });
		const statusPath = join(runDir, "status.json"), markerPath = join(activeDir, "run-1");
		writeFileSync(statusPath, Buffer.alloc(64, 0)); utimesSync(statusPath, oldTime, oldTime);
		writeFileSync(join(runDir, "events.jsonl"), JSON.stringify({ type: "subagent.run.started", pid: 44444 }) + "\n", "utf8");
		writeFileSync(markerPath, ""); utimesSync(markerPath, oldTime, oldTime);
		return { asyncDir, statusPath, markerPath };
	};
	const s1 = setup("status-revived"); let c1 = 0;
	assert.deepEqual(releaseCorruptAllNullSubagentMarkers({ asyncRunsDir: s1.asyncDir, now: () => nowMs, isPidAlive: () => { if (++c1 === 1) writeFileSync(s1.statusPath, '{"state":"running"}'); return false; } }), []);
	assert.equal(existsSync(s1.markerPath), true);
	const s2 = setup("pid-revived"); let c2 = 0;
	assert.deepEqual(releaseCorruptAllNullSubagentMarkers({ asyncRunsDir: s2.asyncDir, now: () => nowMs, isPidAlive: () => ++c2 >= 2 }), []);
	assert.equal(existsSync(s2.markerPath), true);
	const s3 = setup("post-quarantine-revived"); let c3 = 0;
	assert.deepEqual(releaseCorruptAllNullSubagentMarkers({ asyncRunsDir: s3.asyncDir, now: () => nowMs, isPidAlive: () => { if (++c3 === 3) { writeFileSync(s3.statusPath, '{"state":"running"}'); return true; } return false; } }), []);
	assert.equal(existsSync(s3.markerPath), true);
});

// ---------------------------------------------------------------------------
// BUG-CLI-2 / BUG-E2E-2: check-pi-rpc.mjs isolates TEMP & PI_SUBAGENTS_TEMP_ROOT
// ---------------------------------------------------------------------------

test("BUG-CLI-2 / BUG-E2E-2: check-pi-rpc.mjs passes cleanly even with corrupt all-NUL status.json in caller TEMP", (t) => {
	const dirtyTemp = makeTempDir(t, "katip-dirty-temp-");
	const dirtySubRoot = join(dirtyTemp, "pi-subagents-override");
	const runId = "99999999-9999-4999-8999-999999999999";
	const markerPath = join(dirtySubRoot, "async-subagent-runs", ".active-runs", runId);
	const statusPath = join(dirtySubRoot, "async-subagent-runs", runId, "status.json");
	mkdirSync(dirname(markerPath), { recursive: true });
	mkdirSync(dirname(statusPath), { recursive: true });
	writeFileSync(markerPath, "");
	writeFileSync(statusPath, Buffer.alloc(1024, 0));

	const res = spawnSync(process.execPath, [join(REPO_ROOT, "scripts", "check-pi-rpc.mjs")], {
		cwd: REPO_ROOT,
		encoding: "utf8",
		timeout: 60_000,
		env: {
			...process.env,
			TEMP: dirtyTemp,
			TMP: dirtyTemp,
			TMPDIR: dirtyTemp,
			PI_SUBAGENTS_TEMP_ROOT: dirtySubRoot,
		},
	});
	assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
	assert.match(res.stdout, /stderr boş/);
	// Caller's dirty temp marker must remain untouched because check-pi-rpc isolates itself
	assert.equal(existsSync(markerPath), true);
});

// ---------------------------------------------------------------------------
// BUG-CLI-3: fail-closed fast-path for $ENV templates and !command keys
// ---------------------------------------------------------------------------

test("BUG-CLI-3: canSkipModelRuntimeValidationFast falls back on unset $ENV templates and !command in auth.json & models.json", (t) => {
	const home = makeTempDir(t, "katip-auth-fast-");
	const agentDir = join(home, "agent");
	const stateDir = join(home, ".state");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(stateDir, { recursive: true });
	writeFileSync(join(stateDir, "setup.json"), JSON.stringify({ completed: true }), "utf8");
	const authPath = join(agentDir, "auth.json");
	const modelsPath = join(agentDir, "models.json");

	for (const badKey of ["$UNSET_KEY", "${UNSET_KEY}", "Bearer $UNSET_KEY", "$SET_KEY:$UNSET_KEY", "!exit 1", "  !secret-cmd"]) {
		writeFileSync(authPath, JSON.stringify({ openai: { type: "api_key", key: badKey } }), "utf8");
		assert.equal(
			canSkipModelRuntimeValidationFast("openai/gpt-5.4", authPath, { SET_KEY: "abc" }),
			false,
			`auth.json key ${JSON.stringify(badKey)} must not skip validation`,
		);
	}

	for (const goodKey of ["$SET_KEY", "${SET_KEY}", "Bearer $SET_KEY", "$$literal", "$!not-a-cmd", "sk-plain"]) {
		writeFileSync(authPath, JSON.stringify({ openai: { type: "api_key", key: goodKey } }), "utf8");
		assert.equal(
			canSkipModelRuntimeValidationFast("openai/gpt-5.4", authPath, { SET_KEY: "abc" }),
			true,
			`auth.json key ${JSON.stringify(goodKey)} should allow fast skip`,
		);
	}

	// Same rules for models.json inline apiKey
	writeFileSync(authPath, "{}", "utf8");
	for (const badInline of ["!exit 1", "Bearer $UNSET_KEY", "${UNSET_KEY}"]) {
		writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					customx: { baseUrl: "https://example.com/v1", apiKey: badInline, models: [{ id: "m1" }] },
				},
			}),
			"utf8",
		);
		assert.equal(canSkipModelRuntimeValidationFast("customx/m1", authPath, { SET_KEY: "abc" }), false);
	}
	writeFileSync(
		modelsPath,
		JSON.stringify({
			providers: {
				customx: { baseUrl: "https://example.com/v1", apiKey: "Bearer ${SET_KEY}", models: [{ id: "m1" }] },
			},
		}),
		"utf8",
	);
	assert.equal(canSkipModelRuntimeValidationFast("customx/m1", authPath, { SET_KEY: "abc" }), true);
});

test("BUG-CLI-3: non-interactive katip -p fails closed when auth.json key references an unset $ENV var", (t) => {
	const root = makeTempDir(t, "katip-cli-unset-");
	const home = join(root, "home");
	const agentDir = join(home, ".katip", "agent");
	const stateDir = join(home, ".katip", ".state");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(stateDir, { recursive: true });
	writeFileSync(join(stateDir, "setup.json"), JSON.stringify({ completed: true }), "utf8");
	writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "$KATIP_UNSET_REPRO_KEY" } }), "utf8");
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "openai", defaultModel: "gpt-5.4" }), "utf8");

	const env: NodeJS.ProcessEnv = {
		...process.env,
		KATIP_HOME: home,
		HOME: home,
		USERPROFILE: home,
		PI_OFFLINE: "1",
		PI_SUBAGENTS_TEMP_ROOT: join(root, "sub"),
	};
	delete env.KATIP_UNSET_REPRO_KEY;
	delete env.OPENAI_API_KEY;
	delete env.ANTHROPIC_API_KEY;
	delete env.GEMINI_API_KEY;
	delete env.MAGPIE_API_KEY;
	delete env.MAGPIE_BASE_URL;

	const res = spawnSync(process.execPath, [join(REPO_ROOT, "bin", "katip.js"), "-p", "hi"], {
		cwd: root,
		env,
		encoding: "utf8",
		timeout: 20_000,
	});
	assert.equal(res.status, 1, `expected fail-closed exit 1, got stdout=${res.stdout}\nstderr=${res.stderr}`);
	assert.match(res.stderr, /Henüz bir model ayarlanmadığı için KATIP yanıt veremez/);
});

// ---------------------------------------------------------------------------
// BUG-CLI-4: UTF-8 BOM tolerance + JSON array rejection in models-json.ts
// ---------------------------------------------------------------------------

test("BUG-CLI-4: UTF-8 BOM in auth.json, models.json, and settings.json works across catalog, settings-fast, ui-settings, and models-json", async (t) => {
	const home = makeTempDir(t, "katip-bom-");
	const agentDir = join(home, "agent");
	const stateDir = join(home, ".state");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(stateDir, { recursive: true });
	writeFileSync(join(stateDir, "setup.json"), "\uFEFF" + JSON.stringify({ completed: true }), "utf8");

	const authPath = join(agentDir, "auth.json");
	writeFileSync(authPath, "\uFEFF" + JSON.stringify({ magpie: { type: "api_key", key: "mp-valid" } }), "utf8");

	assert.equal(canSkipModelRuntimeValidationFast("magpie/mistral/deepseek-v4-1-flash-1017", authPath, {}), true);
	const pair = await getModelRecordsPair(authPath);
	assert.ok(pair.authenticated.some((m) => m.provider === "magpie"), "BOM auth.json must keep Magpie authenticated");

	const settingsPath = join(agentDir, "settings.json");
	writeFileSync(settingsPath, "\uFEFF" + JSON.stringify({ katipUi: { splash: false, animations: false, compactHeader: "always" } }), "utf8");
	assert.deepEqual(readKatipUiSettings(settingsPath), { splash: false, animations: false, compactHeader: "always" });
	const updated = updateKatipUiSettings(settingsPath, { splash: true });
	assert.deepEqual(updated, { splash: true, animations: false, compactHeader: "always" });

	// JSON array in models.json must be rejected cleanly
	const modelsPath = join(agentDir, "models.json");
	writeFileSync(modelsPath, "\uFEFF[]", "utf8");
	const arrRes = upsertProviderBaseUrl(modelsPath, "custom", "https://example.com/v1");
	assert.equal(arrRes.ok, false);
});

// ---------------------------------------------------------------------------
// BUG-CLI-5: runDoctor attaches early rejection handlers to background probes
// ---------------------------------------------------------------------------

test("BUG-CLI-5: runDoctor emits no unhandledRejection when throwing before awaiting eager probes", async (t) => {
	const root = makeTempDir(t, "katip-doctor-rej-");
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	const authPath = join(agentDir, "auth.json");
	writeFileSync(authPath, "{broken-json", "utf8");

	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => unhandled.push(reason);
	process.on("unhandledRejection", onUnhandled);
	t.after(() => process.off("unhandledRejection", onUnhandled));

	await assert.rejects(
		() =>
			runDoctor({
				settingsPath: join(agentDir, "settings.json"),
				authPath,
				sessionDir: join(root, "sessions"),
				workingDir: root,
				appRoot: REPO_ROOT,
				projectEnv: { path: join(root, ".env"), source: "", values: {}, inheritedKeys: new Set() },
			}),
	);
	await new Promise((r) => setTimeout(r, 80));
	assert.deepEqual(unhandled, []);
});

// ---------------------------------------------------------------------------
// BUG-CLI-6: executables.ts EACCES/EPERM fallback + case-insensitive custom env
// ---------------------------------------------------------------------------

test("BUG-CLI-6: resolveWindowsExecutableOnPath falls back on EACCES/EPERM, caches ENOENT, and reads lowercase path/pathext", async () => {
	const readCalls = new Map<string, number>();
	const dirIndex = new Map();
	const fakeReadDir = (dir: string): string[] => {
		readCalls.set(dir, (readCalls.get(dir) ?? 0) + 1);
		if (dir === "C:\\missing") {
			const err = Object.assign(new Error("ENOENT"), { code: "ENOENT" });
			throw err;
		}
		if (dir === "C:\\restricted") {
			const err = Object.assign(new Error("EACCES"), { code: "EACCES" });
			throw err;
		}
		return ["other.exe"];
	};

	const found = resolveWindowsExecutableOnPath("mytool", {
		env: { path: "C:\\missing;C:\\restricted", pathext: ".cmd;.exe" },
		dirIndex,
		readDir: fakeReadDir,
		fileExists: (p) => p.toLowerCase() === "c:\\restricted\\mytool.cmd",
	});
	assert.equal(found?.toLowerCase(), "c:\\restricted\\mytool.cmd");

	// Second lookup reuses cached ENOENT (null) and EACCES ("fallback") without re-calling readDir
	resolveWindowsExecutableOnPath("another", {
		env: { path: "C:\\missing;C:\\restricted", pathext: ".exe" },
		dirIndex,
		readDir: fakeReadDir,
		fileExists: () => false,
	});
	assert.equal(readCalls.get("C:\\missing"), 1);
	assert.equal(readCalls.get("C:\\restricted"), 1);

	if (process.platform === "win32") {
		const resolved = await resolveAllExecutables({
			skipFromEnv: true,
			env: {
				pandoc_path: "C:\\custom\\pandoc.exe",
				mermaid_cli_path: "C:\\custom\\mmdc.cmd",
				puppeteer_executable_path: "C:\\custom\\chrome.exe",
			},
		});
		assert.deepEqual(resolved, {
			pandoc: "C:\\custom\\pandoc.exe",
			mermaid: "C:\\custom\\mmdc.cmd",
			browser: "C:\\custom\\chrome.exe",
		});
	}
});

// ---------------------------------------------------------------------------
// BUG-CLI-7: exitPromise attached before await doPlaySplash in overlap mode
// ---------------------------------------------------------------------------

test("BUG-CLI-7: launchPiChat overlap mode avoids unhandledRejection when exitPromise rejects before splash settles", async (t) => {
	const root = makeTempDir(t, "katip-overlap-rej-");
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });

	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => unhandled.push(reason);
	process.on("unhandledRejection", onUnhandled);
	t.after(() => process.off("unhandledRejection", onUnhandled));

	let leftAltScreen = false;
	const boom = new Error("spawn ENOENT");
	await assert.rejects(
		() =>
			launchPiChat(
				{ appRoot: REPO_ROOT, workingDir: root, sessionDir: root, katipAgentDir: agentDir },
				{
					stdoutIsTTY: true,
					stdinIsTTY: true,
					maximizeTerminalWindow: async () => {},
					resolveAllExecutables: async () => EMPTY_EXECUTABLES,
					releaseCorruptSubagentMarkers: () => [],
					shouldPlayStartupSplash: () => true,
					canOverlapSplashWithPi: () => true,
					startPiProcess: () => ({
						exitPromise: Promise.reject(boom),
						isExited: () => true,
						releaseSplashGate: () => {},
					}),
					playStartupSplash: async () => {
						// Intentionally ignore abort signal across a timer turn so an unattached rejection would fire.
						await new Promise((r) => setTimeout(r, 40));
						return "done";
					},
					leaveSplashAltScreen: () => {
						leftAltScreen = true;
					},
				},
			),
		(err) => err === boom,
	);
	assert.equal(leftAltScreen, true);
	assert.deepEqual(unhandled, []);
});

// ---------------------------------------------------------------------------
// BUG-CLI-8: build-extensions.mjs --with-tsc waits for sibling via allSettled
// ---------------------------------------------------------------------------

test("BUG-CLI-8: runParallelBuild waits for sibling task to settle before rejecting", async () => {
	const runParallelBuild = await loadRunParallelBuild();
	let tscSettled = false;
	const fastErr = Object.assign(new Error("esbuild failed"), { exitCode: 2 });
	await assert.rejects(
		() =>
			runParallelBuild(
				async () => {
					await new Promise((r) => setTimeout(r, 50));
					tscSettled = true;
				},
				async () => {
					throw fastErr;
				},
			),
		(err: unknown) => err === fastErr && (err as { exitCode?: number }).exitCode === 2,
	);
	assert.equal(tscSettled, true, "tsc task must settle before runParallelBuild rejects");

	let extSettled = false;
	const tscErr = Object.assign(new Error("tsc failed"), { exitCode: 1 });
	await assert.rejects(
		() =>
			runParallelBuild(
				async () => {
					throw tscErr;
				},
				async () => {
					await new Promise((r) => setTimeout(r, 50));
					extSettled = true;
					return { fileCount: 1, totalBytes: 10 };
				},
			),
		(err: unknown) => err === tscErr,
	);
	assert.equal(extSettled, true, "extensions task must settle before runParallelBuild rejects");
});

// ---------------------------------------------------------------------------
// BUG-CLI-9: splash sinLut index masking guards float64 rounding to 2048
// ---------------------------------------------------------------------------

test("BUG-CLI-9: splash sinLut bitmask keeps tiny negative phase in bounds and renders valid scene frames", () => {
	const SIN_SIZE = 2048;
	const raw = -1e-17 * SIN_SIZE + SIN_SIZE;
	assert.equal(raw | 0, 2048);
	assert.equal((raw | 0) & (SIN_SIZE - 1), 0);

	const splashSrc = readFileSync(join(REPO_ROOT, "src", "ui", "splash.ts"), "utf8");
	assert.match(splashSrc, /sinLut\[\(i1 \| 0\) & SIN_MASK\]/);
	assert.match(splashSrc, /sinLut\[\(i2 \| 0\) & SIN_MASK\]/);
	assert.match(splashSrc, /sinLut\[\(i3 \| 0\) & SIN_MASK\]/);

	const lines = renderSplashFrame(120, 36, 1200);
	assert.equal(lines.length, 36);
	for (const line of lines) {
		assert.equal(line.includes("undefined"), false);
		assert.equal(line.includes("NaN"), false);
	}
});

// ---------------------------------------------------------------------------
// BUG-CLI-10: window tmp pruning, manifestCache racy guard, env-file key casing, MAGPIE_API_KEY
// ---------------------------------------------------------------------------

test("BUG-CLI-10: pruneStaleWindowHelpers removes old caches and stale .tmp.exe while keeping active & fresh files", (t) => {
	const dir = makeTempDir(t, "katip-win-prune-");
	const nowMs = Date.now();
	const keep = "katip-window-current12345.exe";
	const oldExe = "katip-window-stale0000000.exe";
	const staleTmp = ".katip-window-current12345.1234.1.tmp.exe";
	const freshTmp = ".katip-window-current12345.1234.2.tmp.exe";
	const unrelated = "setup.json";

	for (const name of [keep, oldExe, staleTmp, freshTmp, unrelated]) {
		writeFileSync(join(dir, name), "x", "utf8");
	}
	const oldDate = new Date(nowMs - 120_000);
	const freshDate = new Date(nowMs - 5_000);
	utimesSync(join(dir, staleTmp), oldDate, oldDate);
	utimesSync(join(dir, freshTmp), freshDate, freshDate);

	pruneStaleWindowHelpers(dir, keep, nowMs);

	assert.equal(existsSync(join(dir, keep)), true);
	assert.equal(existsSync(join(dir, freshTmp)), true);
	assert.equal(existsSync(join(dir, unrelated)), true);
	assert.equal(existsSync(join(dir, oldExe)), false);
	assert.equal(existsSync(join(dir, staleTmp)), false);
});

test("BUG-CLI-10: readManifestCached detects same-size racy package.json rewrite and BOM, env-file invalidates across case, MAGPIE_API_KEY skips warm check", (t) => {
	const root = makeTempDir(t, "katip-cache-misc-");

	// Manifest racy-mtime same-size rewrite (custom-a -> retired pi-btw)
	const pkgDir = join(root, "fake-pkg");
	mkdirSync(pkgDir, { recursive: true });
	const manifestPath = join(pkgDir, "package.json");
	const a = '\uFEFF{"name":"custom-a"}';
	const b = '\uFEFF{"name":"pi-btw"}  ';
	assert.equal(Buffer.byteLength(a), Buffer.byteLength(b));
	writeFileSync(manifestPath, a, "utf8");
	assert.equal(reconcileKatipPackages([pkgDir], REPO_ROOT).includes(pkgDir), true);
	writeFileSync(manifestPath, b, "utf8");
	assert.equal(reconcileKatipPackages([pkgDir], REPO_ROOT).includes(pkgDir), false);

	// env-file case-insensitive cache invalidation on win32
	if (process.platform === "win32") {
		const envPath = join(root, ".env");
		writeFileSync(envPath, "FOO=one\n", "utf8");
		const past = new Date(Date.now() - 5_000);
		utimesSync(envPath, past, past);
		assert.equal(readEnvFallbackValue("FOO", {}, { fallbackPath: envPath.toLowerCase() }), "one");
		syncGlobalEnvKeys({ FOO: "two" }, { globalPath: envPath.toUpperCase(), keys: ["FOO"] });
		assert.equal(readEnvFallbackValue("FOO", {}, { fallbackPath: envPath.toLowerCase() }), "two");
	}

	// MAGPIE_API_KEY env-only warm skip
	const agentDir = join(root, "agent");
	const stateDir = join(root, ".state");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(stateDir, { recursive: true });
	writeFileSync(join(stateDir, "setup.json"), JSON.stringify({ completed: true }), "utf8");
	writeFileSync(join(agentDir, "auth.json"), "{}", "utf8");
	assert.equal(
		canSkipModelRuntimeValidationFast("magpie/mistral/deepseek-v4-1-flash-1017", join(agentDir, "auth.json"), {
			MAGPIE_API_KEY: "mp-env-token",
		}),
		true,
	);
});

// ---------------------------------------------------------------------------
// BUG-E2E-3: package.json files includes scripts/scidb-cookie.mjs
// ---------------------------------------------------------------------------

test("BUG-E2E-3: package.json files array includes scripts/scidb-cookie.mjs and file exists", () => {
	const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
		version: string;
		files: string[];
	};
	assert.match(pkg.version, /^\d+\.\d+\.\d+$/, "package.json version must be stable SemVer (no prerelease suffix)");
	assert.ok(pkg.files.includes("scripts/scidb-cookie.mjs"));
	assert.equal(existsSync(join(REPO_ROOT, "scripts", "scidb-cookie.mjs")), true);
});
