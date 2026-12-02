import { spawn } from "node:child_process";
import { constants } from "node:os";
import { resolve } from "node:path";

import {
	buildPiArgs,
	buildPiEnv,
	ensureKatipCommandShim,
	ensureKatipWorkspaceScaffold,
	type PiRuntimeOptions,
	resolvePiCliPath,
} from "./runtime.js";
import { ensureKatipWebSearchConfig } from "./web-access.js";
import { readKatipUiSettings } from "./ui-settings.js";
import { maximizeTerminalWindow } from "./window.js";
import { resolveAllExecutables } from "../system/executables.js";

import { leaveSplashAltScreen, playStartupSplash } from "../ui/splash.js";

export function exitCodeFromSignal(signal: NodeJS.Signals): number {
	const signalNumber = constants.signals[signal];
	return typeof signalNumber === "number" ? 128 + signalNumber : 1;
}

export async function runPi(
	options: PiRuntimeOptions,
	args: string[],
	env: NodeJS.ProcessEnv,
	stdin: "inherit" | "ignore" = "inherit",
): Promise<number> {
	const piCliPath = resolvePiCliPath(options.appRoot);
	if (!piCliPath) {
		throw new Error("Pi komut satırı bulunamadı. KATIP deposunda npm install && npm run build && npm link komutlarını çalıştırın.");
	}
	// The fourth channel carries only the `/kurulum` terminal handoff, never the
	// chat protocol on stdin/stdout.
	const child = spawn(process.execPath, [piCliPath, ...args], {
		cwd: options.workingDir,
		stdio: [stdin, "inherit", "inherit", "ipc"],
		env,
	});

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
	const onHandoffMessage = (message: unknown): void => {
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
	child.on("message", onHandoffMessage);

	return await new Promise<number>((resolvePromise, reject) => {
		const finish = (): void => {
			clearHandoff();
			child.off("message", onHandoffMessage);
		};
		child.on("disconnect", finish);
		child.on("error", (error) => {
			finish();
			reject(error);
		});
		child.on("exit", (code, signal) => {
			finish();
			if (signal) {
				console.error(`Pi alt süreci ${signal} sinyaliyle kapandığı için KATIP sonlandırıldı.`);
				resolvePromise(exitCodeFromSignal(signal));
				return;
			}
			resolvePromise(code ?? 0);
		});
	});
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

export function shouldAutoMaximizeTerminal(
	katipUi: { autoMaximize?: boolean } | undefined,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	if (env.KATIP_NO_MAXIMIZE === "1") return false;
	return katipUi?.autoMaximize !== false;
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

export async function launchPiChat(options: PiRuntimeOptions): Promise<void> {
	const executables = await resolveAllExecutables();
	ensureKatipCommandShim(options.appRoot, options.katipAgentDir);
	ensureKatipWorkspaceScaffold(options.workingDir);
	ensureLaunchWebSearchConfig(options.katipAgentDir);
	const explicitPrompt = Boolean(options.oneShotPrompt || options.initialPrompt);
	const stdin = explicitPrompt && options.mode !== "rpc" && !process.stdin.isTTY ? "ignore" : "inherit";
	const notice = options.preLaunchNotice ?? "";
	const tui = options.mode !== "rpc" && options.mode !== "json" && !options.oneShotPrompt;
	const katipUi = readKatipUiSettings(resolve(options.katipAgentDir, "settings.json"));
	if (tui && process.stdout.isTTY && shouldAutoMaximizeTerminal(katipUi)) await maximizeTerminalWindow();
	if (notice && !tui) process.stderr.write(`${notice}\n`);
	const env = buildPiEnv(options, executables);
	env.KATIP_LAUNCH_NOTICE = notice && tui ? notice : undefined;
	if (!katipUi.animations) env.KATIP_NO_ANIM = "1";
	const withSplash = shouldPlayStartupSplash({ ...options, katipUi }, tui);
	if (withSplash) await playStartupSplash();
	try {
		process.exitCode = await runPi(options, buildPiArgs(options), env, stdin);
	} finally {
		if (withSplash) leaveSplashAltScreen();
	}
}
