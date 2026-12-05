import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";

import { getKatipStateDir } from "../config/paths.js";
import {
	buildPiArgs,
	buildPiEnv,
	ensureKatipCommandShim,
	ensureKatipWorkspaceScaffold,
	type PiRuntimeOptions,
	resolvePiCliPath,
	resolveSplashGateExtensionPath,
} from "./runtime.js";
import { hasUntrustedProjectResources, isSplashGateConfiguredInSettings } from "./settings-fast.js";
import { SPLASH_DONE_IPC_TYPE, SPLASH_READY_IPC_TYPE } from "./splash-gate.js";
import { releaseCorruptAllNullSubagentMarkers } from "./subagents-cleanup.js";
import { ensureKatipWebSearchConfig } from "./web-access.js";
import { DEFAULT_KATIP_UI_SETTINGS, readKatipUiSettings, type KatipUiSettings } from "./ui-settings.js";
import { maximizeTerminalWindow } from "./window.js";
import { resolveAllExecutables } from "../system/executables.js";

import type { leaveSplashAltScreen, playStartupSplash } from "../ui/splash.js";

export const DEFAULT_STDERR_CAPTURE_MAX_BYTES = 64 * 1024;
export const STDERR_TRUNCATION_NOTICE = "[katip] (stderr kırpıldı; son 64 KB gösteriliyor)\n";
const DEFAULT_STDERR_DRAIN_TIMEOUT_MS = 50;

export type StderrRingBuffer = {
	push: (chunk: Buffer | string) => void;
	hasData: () => boolean;
	isTruncated: () => boolean;
	toString: () => string;
};

/**
 * Bounded tail ring buffer for child `stderr` captured during interactive TUI
 * mode. Drops oldest bytes beyond `maxBytes` and skips any orphaned leading
 * UTF-8 continuation bytes (`0x80..0xbf`) so output never begins mid-codepoint.
 */
export function createStderrRingBuffer(maxBytes: number = DEFAULT_STDERR_CAPTURE_MAX_BYTES): StderrRingBuffer {
	const limit = Math.max(1, Math.floor(maxBytes));
	let chunks: Buffer[] = [];
	let totalBytes = 0;
	let truncated = false;

	return {
		push(chunk: Buffer | string): void {
			const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
			if (buf.length === 0) return;
			if (buf.length >= limit) {
				if (totalBytes > 0 || buf.length > limit) truncated = true;
				chunks = [buf.subarray(buf.length - limit)];
				totalBytes = limit;
				return;
			}
			chunks.push(buf);
			totalBytes += buf.length;
			while (totalBytes > limit && chunks.length > 0) {
				truncated = true;
				const excess = totalBytes - limit;
				const head = chunks[0]!;
				if (head.length <= excess) {
					chunks.shift();
					totalBytes -= head.length;
				} else {
					chunks[0] = head.subarray(excess);
					totalBytes -= excess;
				}
			}
		},
		hasData: () => totalBytes > 0,
		isTruncated: () => truncated,
		toString(): string {
			if (totalBytes === 0) return "";
			let combined = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes);
			if (truncated) {
				let start = 0;
				while (start < combined.length && start < 3 && (combined[start]! & 0xc0) === 0x80) {
					start += 1;
				}
				if (start > 0) combined = combined.subarray(start);
				return `${STDERR_TRUNCATION_NOTICE}${combined.toString("utf8")}`;
			}
			return combined.toString("utf8");
		},
	};
}

function persistCapturedStderrBestEffort(katipAgentDir: string, text: string): void {
	if (!text) return;
	try {
		const stateDir = getKatipStateDir(resolve(katipAgentDir, ".."));
		mkdirSync(stateDir, { recursive: true });
		writeFileSync(join(stateDir, "pi-stderr.log"), text, "utf8");
	} catch {
		// Fail-soft: log persistence must never mask exit status or crash launch.
	}
}

function parseKatipUiFromObject(raw: Record<string, unknown> | undefined): KatipUiSettings {
	const ui = raw?.katipUi && typeof raw.katipUi === "object" && !Array.isArray(raw.katipUi)
		? (raw.katipUi as Record<string, unknown>)
		: undefined;
	const compact = ui?.compactHeader;
	return {
		splash: typeof ui?.splash === "boolean" ? ui.splash : DEFAULT_KATIP_UI_SETTINGS.splash,
		animations: typeof ui?.animations === "boolean" ? ui.animations : DEFAULT_KATIP_UI_SETTINGS.animations,
		compactHeader: compact === "always" || compact === "never" ? compact : "auto",
	};
}

export function exitCodeFromSignal(signal: NodeJS.Signals): number {
	const signalNumber = constants.signals[signal];
	return typeof signalNumber === "number" ? 128 + signalNumber : 1;
}

type PiProcessHandle = {
	exitPromise: Promise<number>;
	isExited: () => boolean;
	releaseSplashGate: () => void;
	getCapturedStderr?: () => string;
};

export type StartPiHooks = {
	onEarlyExit?: () => void;
	captureStderr?: boolean;
	stderrWriter?: (chunk: string | Buffer) => void;
	stderrMaxBytes?: number;
	stderrDrainTimeoutMs?: number;
};

export type RunPiHooks = StartPiHooks & {
	onCapturedStderr?: (text: string) => void;
};

export function startPiProcess(
	options: PiRuntimeOptions,
	args: string[],
	env: NodeJS.ProcessEnv,
	stdin: "inherit" | "ignore" = "inherit",
	hooks: StartPiHooks = {},
): PiProcessHandle {
	const piCliPath = resolvePiCliPath(options.appRoot);
	if (!piCliPath) {
		throw new Error("Pi komut satırı bulunamadı. KATIP deposunda npm install && npm run build && npm link komutlarını çalıştırın.");
	}
	const captureStderr = hooks.captureStderr === true;
	const stderrWriter = hooks.stderrWriter ?? ((chunk: string | Buffer) => {
		process.stderr.write(chunk);
	});
	const stderrRing = captureStderr ? createStderrRingBuffer(hooks.stderrMaxBytes) : undefined;
	const stderrDrainTimeoutMs = hooks.stderrDrainTimeoutMs ?? DEFAULT_STDERR_DRAIN_TIMEOUT_MS;

	// The fourth channel carries the `/kurulum` terminal handoff and splash-gate
	// synchronization, never the chat protocol on stdin/stdout. In TUI mode,
	// pipe stderr so stray extension `console.error` writes cannot paint over
	// the active alt-screen editor box and desync pi-tui's cursor tracking.
	const child = spawn(process.execPath, [piCliPath, ...args], {
		cwd: options.workingDir,
		stdio: [stdin, "inherit", captureStderr ? "pipe" : "inherit", "ipc"],
		env,
	});

	let piReadyForSplash = false;
	let splashCompleted = false;
	let splashReleased = false;
	let exited = false;

	const sendSplashDone = (): void => {
		if (splashReleased || !piReadyForSplash || !splashCompleted || !child.connected) return;
		splashReleased = true;
		try {
			child.send({ type: SPLASH_DONE_IPC_TYPE });
		} catch {
			// Channel already closed; child's disconnect handler will unblock it.
		}
	};

	const releaseSplashGate = (): void => {
		splashCompleted = true;
		sendSplashDone();
	};

	// While `/kurulum` owns the terminal, the terminal's Ctrl+C must reach the
	// setup child, not this process. Forwarding it would be worse: on Windows
	// `kill("SIGINT")` terminates without running handlers.
	let handoffId: string | undefined;
	const ignoreSigint = (): void => {};
	const clearHandoff = (): void => {
		if (!handoffId) return;
		handoffId = undefined;
		process.off("SIGINT", ignoreSigint);
	};

	let stderrEnded = !stderrRing || !child.stderr;
	let onStderrSettled: (() => void) | undefined;
	if (stderrRing && child.stderr) {
		const markStderrEnded = (): void => {
			if (stderrEnded) return;
			stderrEnded = true;
			const callback = onStderrSettled;
			onStderrSettled = undefined;
			callback?.();
		};
		child.stderr.on("data", (chunk: Buffer | string) => {
			if (handoffId) {
				stderrWriter(chunk);
				return;
			}
			stderrRing.push(chunk);
		});
		child.stderr.on("end", markStderrEnded);
		child.stderr.on("close", markStderrEnded);
		child.stderr.on("error", markStderrEnded);
	}

	const waitForStderrDrain = (done: () => void): void => {
		if (stderrEnded || !child.stderr) {
			done();
			return;
		}
		let finished = false;
		const settle = (): void => {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			onStderrSettled = undefined;
			done();
		};
		onStderrSettled = settle;
		const timer = setTimeout(() => {
			try {
				child.stderr?.destroy();
			} catch {
				// Ignore if stream already closed.
			}
			settle();
		}, stderrDrainTimeoutMs);
		timer.unref?.();
	};

	let capturedSnapshot: string | undefined;
	const finalizeCapturedStderr = (): string => {
		if (capturedSnapshot === undefined) {
			capturedSnapshot = stderrRing ? stderrRing.toString() : "";
			if (capturedSnapshot) {
				persistCapturedStderrBestEffort(options.katipAgentDir, capturedSnapshot);
			}
		}
		return capturedSnapshot;
	};

	const onChildMessage = (message: unknown): void => {
		if (
			typeof message === "object" &&
			message !== null &&
			"type" in message &&
			(message as { type?: unknown }).type === SPLASH_READY_IPC_TYPE
		) {
			piReadyForSplash = true;
			sendSplashDone();
			return;
		}
		if (!isSetupHandoffMessage(message)) return;
		if (message.active) {
			if (handoffId) return;
			handoffId = message.id;
			process.on("SIGINT", ignoreSigint);
		} else {
			if (handoffId !== message.id) return;
			clearHandoff();
		}
		if (!child.connected) return;
		try {
			child.send({ type: SETUP_HANDOFF_ACK_TYPE, id: message.id, active: message.active });
		} catch {
			// A channel that closed mid-handshake leaves the protection to the
			// disconnect cleanup below.
		}
	};
	child.on("message", onChildMessage);

	const exitPromise = new Promise<number>((resolvePromise, reject) => {
		const finish = (): void => {
			clearHandoff();
			child.off("message", onChildMessage);
		};
		child.on("disconnect", finish);
		child.on("error", (error) => {
			exited = true;
			finish();
			finalizeCapturedStderr();
			if (!splashCompleted) hooks.onEarlyExit?.();
			reject(error);
		});
		child.on("exit", (code, signal) => {
			exited = true;
			finish();
			if (!splashCompleted) hooks.onEarlyExit?.();
			waitForStderrDrain(() => {
				finalizeCapturedStderr();
				if (signal) {
					console.error(`Pi alt süreci ${signal} sinyaliyle kapandığı için KATIP sonlandırıldı.`);
					resolvePromise(exitCodeFromSignal(signal));
					return;
				}
				resolvePromise(code ?? 0);
			});
		});
	});

	return {
		exitPromise,
		isExited: () => exited,
		releaseSplashGate,
		getCapturedStderr: () => (capturedSnapshot !== undefined ? capturedSnapshot : (stderrRing?.toString() ?? "")),
	};
}

export async function runPi(
	options: PiRuntimeOptions,
	args: string[],
	env: NodeJS.ProcessEnv,
	stdin: "inherit" | "ignore" = "inherit",
	hooks: RunPiHooks = {},
): Promise<number> {
	const handle = startPiProcess(options, args, env, stdin, hooks);
	try {
		return await handle.exitPromise;
	} finally {
		hooks.onCapturedStderr?.(handle.getCapturedStderr?.() ?? "");
	}
}

const SETUP_HANDOFF_TYPE = "katip.setup.handoff";
const SETUP_HANDOFF_ACK_TYPE = "katip.setup.handoff.ack";
const SETUP_HANDOFF_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type SetupHandoffMessage = { type: typeof SETUP_HANDOFF_TYPE; id: string; active: boolean };

function isSetupHandoffMessage(value: unknown): value is SetupHandoffMessage {
	if (typeof value !== "object" || value === null) return false;
	if (!("type" in value) || value.type !== SETUP_HANDOFF_TYPE) return false;
	if (!("id" in value) || typeof value.id !== "string" || !SETUP_HANDOFF_ID.test(value.id)) return false;
	return "active" in value && typeof value.active === "boolean";
}

// Any value disables the splash except these, so a shared .env can turn it back on.
const SPLASH_KEEP_VALUES: Record<string, true> = { "0": true, "false": true, "no": true, off: true };

// The splash owns the alternate screen and hands it to Pi. Pi's scrollback mode
// ("regular") draws on the main screen, so an inherited alt screen would swallow
// the transcript and leave it behind on exit.
export function shouldPlayStartupSplash(
	options: Pick<PiRuntimeOptions, "piArgs"> & { katipUi?: { splash?: boolean; animations?: boolean } },
	tui: boolean,
	io: { stdinIsTTY?: boolean; stdoutIsTTY?: boolean } = {
		stdinIsTTY: process.stdin.isTTY,
		stdoutIsTTY: process.stdout.isTTY,
	},
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	if (!tui || !io.stdinIsTTY || !io.stdoutIsTTY) return false;
	if (env.NO_COLOR !== undefined) return false;
	if ((env.TERM ?? "").toLowerCase() === "dumb") return false;
	if (env.KATIP_NO_ANIM === "1") return false;
	if (options.katipUi?.splash === false || options.katipUi?.animations === false) return false;
	const noSplash = env.KATIP_NO_SPLASH?.trim().toLowerCase();
	if (noSplash && !SPLASH_KEEP_VALUES[noSplash]) return false;
	const args = options.piArgs ?? [];
	const modeIndex = args.indexOf("--tui-mode");
	return !(modeIndex >= 0 && args[modeIndex + 1] === "regular");
}

export function ensureLaunchWebSearchConfig(
	katipAgentDir: string,
): { created: boolean; configPath: string } | undefined {
	try {
		return ensureKatipWebSearchConfig(resolve(katipAgentDir, "web-search.json"));
	} catch {
		return undefined;
	}
}

const OVERLAP_DISQUALIFYING_PI_FLAGS = new Set([
	"--no-extensions",
	"-ne",
	"--resume",
	"-r",
	"--session",
	"--fork",
	"--continue",
	"-c",
]);

/**
 * Returns true when Pi can safely boot in the background while the splash
 * animation plays and pause at `splash-gate` right before `InteractiveMode.init()`.
 * Any path where Pi might prompt on stdin/stdout before extension loading
 * (session pickers, untrusted project `.pi` resources) falls back to sequential
 * splash → Pi startup.
 */
export function canOverlapSplashWithPi(
	options: Pick<PiRuntimeOptions, "appRoot" | "workingDir" | "katipAgentDir" | "piArgs">,
	settingsPath: string,
	withSplash: boolean,
	preloadedSettings?: Record<string, unknown>,
): boolean {
	if (!withSplash) return false;
	for (const arg of options.piArgs ?? []) {
		if (OVERLAP_DISQUALIFYING_PI_FLAGS.has(arg)) return false;
	}
	if (!resolveSplashGateExtensionPath(options.appRoot)) return false;
	if (!isSplashGateConfiguredInSettings(settingsPath, preloadedSettings)) return false;
	if (hasUntrustedProjectResources(options.workingDir, options.katipAgentDir)) return false;
	return true;
}

export type LaunchPiChatDeps = {
	maximizeTerminalWindow?: typeof maximizeTerminalWindow;
	resolveAllExecutables?: typeof resolveAllExecutables;
	shouldPlayStartupSplash?: typeof shouldPlayStartupSplash;
	canOverlapSplashWithPi?: typeof canOverlapSplashWithPi;
	startPiProcess?: typeof startPiProcess;
	runPi?: typeof runPi;
	playStartupSplash?: typeof playStartupSplash;
	leaveSplashAltScreen?: typeof leaveSplashAltScreen;
	stdoutIsTTY?: boolean;
	stdinIsTTY?: boolean;
	cachedSettings?: Record<string, unknown>;
	windowsBash?: { path: string; addDir?: string } | null;
	releaseCorruptSubagentMarkers?: typeof releaseCorruptAllNullSubagentMarkers;
	writeStderr?: (text: string) => void;
};

function readLaunchEnv(env: NodeJS.ProcessEnv, key: string): string | undefined {
	if (Object.hasOwn(env, key) && env[key] !== undefined) return env[key];
	if (process.platform !== "win32") return undefined;
	const lower = key.toLowerCase();
	for (const entryKey of Object.keys(env)) {
		if (entryKey.toLowerCase() === lower && env[entryKey] !== undefined) return env[entryKey];
	}
	return undefined;
}

export async function launchPiChat(options: PiRuntimeOptions, deps: LaunchPiChatDeps = {}): Promise<void> {
	const doMaximize = deps.maximizeTerminalWindow ?? maximizeTerminalWindow;
	const doResolveExecutables = deps.resolveAllExecutables ?? (() => resolveAllExecutables({ skipFromEnv: true }));
	const checkSplash = deps.shouldPlayStartupSplash ?? shouldPlayStartupSplash;
	const checkOverlap = deps.canOverlapSplashWithPi ?? canOverlapSplashWithPi;
	const doStartPi = deps.startPiProcess ?? startPiProcess;
	const doRunPi = deps.runPi ?? runPi;
	const doReleaseCorruptMarkers = deps.releaseCorruptSubagentMarkers ?? releaseCorruptAllNullSubagentMarkers;
	const writeStderr = deps.writeStderr ?? ((text: string) => {
		process.stderr.write(text);
	});
	const stdoutIsTTY = deps.stdoutIsTTY ?? Boolean(process.stdout.isTTY);
	const stdinIsTTY = deps.stdinIsTTY ?? Boolean(process.stdin.isTTY);

	const tui = options.mode !== "rpc" && options.mode !== "json" && !options.oneShotPrompt;
	const maximizePromise = tui && stdoutIsTTY ? doMaximize() : undefined;
	const executables = await doResolveExecutables();
	ensureKatipCommandShim(options.appRoot, options.katipAgentDir);
	ensureKatipWorkspaceScaffold(options.workingDir);
	ensureLaunchWebSearchConfig(options.katipAgentDir);
	const explicitPrompt = Boolean(options.oneShotPrompt || options.initialPrompt);
	const stdin = explicitPrompt && options.mode !== "rpc" && !stdinIsTTY ? "ignore" : "inherit";
	const notice = options.preLaunchNotice ?? "";
	const settingsPath = resolve(options.katipAgentDir, "settings.json");
	const katipUi = deps.cachedSettings ? parseKatipUiFromObject(deps.cachedSettings) : readKatipUiSettings(settingsPath);
	if (notice && !tui) process.stderr.write(`${notice}\n`);
	const env = buildPiEnv(options, executables, deps.windowsBash);
	env.KATIP_LAUNCH_NOTICE = notice && tui ? notice : undefined;
	if (!katipUi.animations) env.KATIP_NO_ANIM = "1";
	try {
		doReleaseCorruptMarkers({ env });
	} catch {
		// Fail-soft: never interrupt launch on temp cleanup errors.
	}
	const captureStderr = tui && readLaunchEnv(env, "KATIP_STDERR_PASSTHROUGH") !== "1";
	const handoffStderrDecoder = new StringDecoder("utf8");
	const forwardStderrChunk = (chunk: string | Buffer): void => {
		const text = typeof chunk === "string" ? chunk : handoffStderrDecoder.write(chunk);
		if (text) writeStderr(text);
	};
	const replayStderrIfFailed = (captured: string, exitCode: number | undefined, threw: boolean): void => {
		const trailing = handoffStderrDecoder.end();
		if (trailing) writeStderr(trailing);
		if (!captureStderr || !captured) return;
		if (threw || (exitCode !== undefined && exitCode !== 0)) {
			writeStderr(captured.endsWith("\n") ? captured : `${captured}\n`);
		}
	};
	const withSplash = checkSplash({ ...options, katipUi }, tui);
	const piArgs = buildPiArgs(options);

	// Lazy-load splash module only when splash will actually play, overlapping with maximize.
	const splashModPromise =
		withSplash && (!deps.playStartupSplash || !deps.leaveSplashAltScreen)
			? import("../ui/splash.js")
			: undefined;

	// Wait for standalone terminal maximization BEFORE entering the splash
	// alt-screen (\x1b[?1049h) or spawning Pi:
	//  1. Prevents the half-screen → mid-splash maximize jump.
	//  2. Prevents Windows ConPTY from locking the alt-screen viewport to the
	//     pre-maximize size when resized while \x1b[?1049h is already active.
	//  3. Guarantees both splash and Pi inherit final maximized dimensions from t=0.
	// In IDE terminals, maximizeTerminalWindow() is a <0.1ms no-op.
	if (maximizePromise) await maximizePromise;

	if (withSplash) {
		const splashMod = splashModPromise ? await splashModPromise : undefined;
		const doPlaySplash = deps.playStartupSplash ?? splashMod!.playStartupSplash;
		const doLeaveAltScreen = deps.leaveSplashAltScreen ?? splashMod!.leaveSplashAltScreen;
		if (checkOverlap(options, settingsPath, withSplash, deps.cachedSettings)) {
			const splashAbort = new AbortController();
			const piEnv: NodeJS.ProcessEnv = { ...env, KATIP_WAIT_SPLASH_IPC: "1" };
			const piHandle = doStartPi(options, piArgs, piEnv, stdin, {
				onEarlyExit: () => splashAbort.abort(),
				captureStderr,
				stderrWriter: forwardStderrChunk,
			});
			// Prevent unhandledRejection if child emits "error" while splash is still settling.
			piHandle.exitPromise.catch(() => {});
			let exitCode: number | undefined;
			let threw = false;
			try {
				await doPlaySplash({ signal: splashAbort.signal });
				if (!piHandle.isExited()) {
					piHandle.releaseSplashGate();
				}
				exitCode = await piHandle.exitPromise;
				process.exitCode = exitCode;
			} catch (error) {
				threw = true;
				throw error;
			} finally {
				doLeaveAltScreen();
				replayStderrIfFailed(piHandle.getCapturedStderr?.() ?? "", exitCode, threw);
			}
			return;
		}

		await doPlaySplash();
		let capturedStderr = "";
		let exitCode: number | undefined;
		let threw = false;
		try {
			exitCode = await doRunPi(
				options,
				piArgs,
				env,
				stdin,
				captureStderr
					? { captureStderr: true, stderrWriter: forwardStderrChunk, onCapturedStderr: (text) => { capturedStderr = text; } }
					: undefined,
			);
			process.exitCode = exitCode;
		} catch (error) {
			threw = true;
			throw error;
		} finally {
			doLeaveAltScreen();
			replayStderrIfFailed(capturedStderr, exitCode, threw);
		}
		return;
	}

	if (captureStderr) {
		let capturedStderr = "";
		let exitCode: number | undefined;
		let threw = false;
		try {
			exitCode = await doRunPi(options, piArgs, env, stdin, {
				captureStderr: true,
				stderrWriter: forwardStderrChunk,
				onCapturedStderr: (text) => {
					capturedStderr = text;
				},
			});
			process.exitCode = exitCode;
		} catch (error) {
			threw = true;
			throw error;
		} finally {
			replayStderrIfFailed(capturedStderr, exitCode, threw);
		}
		return;
	}

	process.exitCode = await doRunPi(options, piArgs, env, stdin);
}
