/**
 * Lightweight Pi extension gate for splash-to-Pi concurrent startup overlap.
 *
 * Registered at the end of `~/.katip/agent/settings.json` `extensions` so Pi
 * loads all package extensions (`research-tools`, `docx-export`, `pi-subagents`,
 * `pi-web-access`, `pi-docparser`) while the KATIP splash animation plays, then
 * pauses here right before `InteractiveMode.init()` / `ui.start()` until the
 * launcher signals `katip.splash.done` over the existing fd 3 IPC channel.
 *
 * Completely inert (<0.1ms no-op, registers zero tools/commands/handlers) when
 * `KATIP_WAIT_SPLASH_IPC !== "1"` or when no IPC channel is present.
 */

export const SPLASH_READY_IPC_TYPE = "katip.pi.ready";
export const SPLASH_DONE_IPC_TYPE = "katip.splash.done";
export const DEFAULT_SPLASH_GATE_TIMEOUT_MS = 8_000;

type SplashGateMessage = { type?: unknown };

type RefreshableStdout = {
	_refreshSize?: () => void;
};

export type SplashGateOptions = {
	env?: NodeJS.ProcessEnv;
	timeoutMs?: number;
	stdout?: RefreshableStdout;
	ipc?: {
		connected?: boolean;
		send?: (message: unknown) => boolean | void;
		on: (event: "message" | "disconnect", listener: (...args: unknown[]) => void) => void;
		off: (event: "message" | "disconnect", listener: (...args: unknown[]) => void) => void;
	};
};

/**
 * Refreshes Node's cached `process.stdout.columns`/`rows` right before Pi starts
 * its TUI. On Windows, parent KATIP owns stdin during the splash and consumes
 * any `WINDOW_BUFFER_SIZE_EVENT` (e.g. if the user manually resized the window
 * mid-splash), while pi-tui's `refreshTerminalDimensions()` is a no-op on win32.
 */
export function refreshTerminalSizeAfterSplash(
	stdout: RefreshableStdout = process.stdout as RefreshableStdout,
): void {
	try {
		stdout._refreshSize?.();
	} catch {
		// Ignore when stdout is not a TTY or has already closed.
	}
}

function parseTimeoutMs(env: NodeJS.ProcessEnv, explicit?: number): number {
	if (typeof explicit === "number" && Number.isFinite(explicit) && explicit > 0) {
		return explicit;
	}
	const raw = env.KATIP_SPLASH_GATE_TIMEOUT_MS;
	if (raw) {
		const parsed = Number.parseInt(raw, 10);
		if (Number.isFinite(parsed) && parsed > 0) return parsed;
	}
	return DEFAULT_SPLASH_GATE_TIMEOUT_MS;
}

export async function waitForSplashRelease(options: SplashGateOptions = {}): Promise<"released" | "skipped" | "disconnected" | "timeout"> {
	const env = options.env ?? process.env;
	if (env.KATIP_WAIT_SPLASH_IPC !== "1") {
		return "skipped";
	}
	const ipc = options.ipc ?? process;
	const send = ipc.send;
	if (typeof send !== "function" || ipc.connected === false) {
		return "skipped";
	}

	const timeoutMs = parseTimeoutMs(env, options.timeoutMs);

	return new Promise<"released" | "skipped" | "disconnected" | "timeout">((resolve) => {
		let settled = false;
		const finish = (outcome: "released" | "disconnected" | "timeout"): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			ipc.off("message", onMessage);
			ipc.off("disconnect", onDisconnect);
			refreshTerminalSizeAfterSplash(options.stdout);
			resolve(outcome);
		};

		const onMessage = (message: unknown): void => {
			if (typeof message === "object" && message !== null && (message as SplashGateMessage).type === SPLASH_DONE_IPC_TYPE) {
				finish("released");
			}
		};

		const onDisconnect = (): void => {
			finish("disconnected");
		};

		const timer = setTimeout(() => finish("timeout"), timeoutMs);
		timer.unref?.();

		// Attach listeners BEFORE sending `katip.pi.ready` so an immediate reply
		// (e.g. when the user already skipped the splash) can never be missed.
		ipc.on("message", onMessage);
		ipc.on("disconnect", onDisconnect);

		try {
			send.call(ipc, { type: SPLASH_READY_IPC_TYPE });
		} catch {
			finish("disconnected");
		}
	});
}

export default async function katipSplashGate(): Promise<void> {
	await waitForSplashRelease();
}
