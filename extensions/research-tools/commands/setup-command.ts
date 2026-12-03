import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

import { getKatipAgentDir, getKatipHome } from "../../../dist/config/paths.js";
import { getExtensionCommandSpec } from "../../../metadata/commands.mjs";
import { APP_ROOT } from "../shared.js";

// `/kurulum` hands the terminal to the real `katip kurulum` wizard in a child
// process. The wizard uses Clack, which can call `process.exit` on some cancels,
// so it must never run inside Pi's own process.

const HANDSHAKE_TIMEOUT_MS = 2000;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

const NON_INTERACTIVE_MESSAGE = "Kurulum için etkileşimli terminal gerekir; terminalde katip kurulum çalıştırın.";
const UNVERIFIED_SUSPEND_MESSAGE = "Oturum kurulum için güvenle askıya alınamadı; terminalde katip kurulum çalıştırın.";
const IDENTITY_MISMATCH_MESSAGE =
	"Bu oturum farklı bir Pi kimlik dizini kullanıyor; kurulum aynı KATIP başlatıcısından açılmalı.";
const INHERITED_ENV_NOTE = "Mevcut oturumun ortam değerleri kurulumda öncelikli kalabilir.";

const COMPLETED_MESSAGE =
	"Kurulum tamamlandı. Yeni .env, model ve paket ayarlarını kullanmak için KATIP'i yeniden başlatın.";
const CANCELLED_MESSAGE = "Kurulum iptal edildi; bu sohbet korunuyor.";
const UNCONFIRMED_MESSAGE = "Kurulum ekranı kapatıldı; tamamlandığı doğrulanmadı.";
const FAILED_MESSAGE = "Kurulum tamamlanamadı; bu sohbet korunuyor.";

// One wizard at a time; a second `/kurulum` must not fight for the terminal.
let running = false;

type SpawnLike = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

// Test seam: the real command uses `spawn` and the launcher handshake.
export type SetupCommandDeps = {
	spawn?: SpawnLike;
	handshake?: (id: string, active: boolean) => Promise<boolean>;
};

type HandoffAck = { type: "katip.setup.handoff.ack"; id: string; active: boolean };
type SetupResult = { type: "katip.setup.result"; completed: boolean };
type SetupOutcome = { exitCode: number | null; sawResult: boolean; completed?: boolean };

function isHandoffAck(value: unknown, id: string, active: boolean): value is HandoffAck {
	if (typeof value !== "object" || value === null) return false;
	if (!("type" in value) || value.type !== "katip.setup.handoff.ack") return false;
	if (!("id" in value) || value.id !== id) return false;
	return "active" in value && value.active === active;
}

function isSetupResult(value: unknown): value is SetupResult {
	if (typeof value !== "object" || value === null) return false;
	if (!("type" in value) || value.type !== "katip.setup.result") return false;
	return "completed" in value && typeof value.completed === "boolean";
}

// The launcher owns the terminal's Ctrl+C during the handoff; it answers only
// after it has installed the protection.
async function requestHandoff(id: string, active: boolean): Promise<boolean> {
	if (typeof process.send !== "function" || !process.connected) return false;
	return await new Promise<boolean>((resolvePromise) => {
		let settled = false;
		const finish = (ok: boolean): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			process.off("message", onMessage);
			resolvePromise(ok);
		};
		const onMessage = (message: unknown): void => {
			if (isHandoffAck(message, id, active)) finish(true);
		};
		const timer = setTimeout(() => finish(false), HANDSHAKE_TIMEOUT_MS);
		process.on("message", onMessage);
		try {
			process.send?.({ type: "katip.setup.handoff", id, active }, (error) => {
				if (error) finish(false);
			});
		} catch {
			finish(false);
		}
	});
}

function parseProjectEnvKeys(value: string | undefined): string[] | undefined {
	if (!value) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch {
		return undefined;
	}
	if (!Array.isArray(parsed)) return undefined;
	const keys = parsed.filter((entry): entry is string => typeof entry === "string" && ENV_KEY_PATTERN.test(entry));
	return keys.length === parsed.length ? keys : undefined;
}

// The child loads the project `.env` itself. Keys this session loaded from that
// same file are dropped so they cannot masquerade as shell variables; real
// shell values stay.
export function buildSetupChildEnv(cwd: string): { env: NodeJS.ProcessEnv; note?: string } {
	const env: NodeJS.ProcessEnv = { ...process.env };
	const keys = parseProjectEnvKeys(env.KATIP_PROJECT_ENV_KEYS);
	const sourcePath = env.KATIP_PROJECT_ENV_PATH;
	delete env.KATIP_PROJECT_ENV_KEYS;
	delete env.KATIP_PROJECT_ENV_PATH;
	let note: string | undefined;
	if (keys && sourcePath && resolve(sourcePath) === resolve(cwd, ".env")) {
		if (process.platform === "win32") {
			const dropSet = new Set(keys.map((key) => key.toUpperCase()));
			for (const existing of Object.keys(env)) {
				if (dropSet.has(existing.toUpperCase())) delete env[existing];
			}
		} else {
			for (const key of keys) delete env[key];
		}
	} else {
		note = INHERITED_ENV_NOTE;
	}
	// Pin the identity store to this session's KATIP home, whatever the target
	// project's `.env` says.
	env.KATIP_HOME = dirname(getKatipHome());
	return { env, note };
}

export function identityDirMismatch(): boolean {
	const actual = process.env.PI_CODING_AGENT_DIR;
	if (!actual) return false;
	const normalize = (value: string): string =>
		process.platform === "win32" ? resolve(value).toLowerCase() : resolve(value);
	return normalize(actual) !== normalize(getKatipAgentDir(getKatipHome()));
}

function describeOutcome(exitCode: number | null, sawResult: boolean, completed: boolean | undefined): string {
	if (exitCode === null || exitCode !== 0) return FAILED_MESSAGE;
	if (!sawResult) return UNCONFIRMED_MESSAGE;
	return completed ? COMPLETED_MESSAGE : CANCELLED_MESSAGE;
}

async function runSetupHandoff(ctx: ExtensionCommandContext, deps: Required<SetupCommandDeps>): Promise<string | undefined> {
	if (identityDirMismatch()) return IDENTITY_MISMATCH_MESSAGE;
	if (!ctx.isIdle()) {
		ctx.ui.notify("Ajanın tamamlanması bekleniyor.", "info");
		// A running research turn is never cancelled for setup.
		await ctx.waitForIdle();
	}

	const { env, note } = buildSetupChildEnv(ctx.cwd);
	if (note) ctx.ui.notify(note, "warning");

	const id = randomUUID();
	if (!(await deps.handshake(id, true))) {
		// The launcher may have installed the protection before the ack was lost.
		try {
			process.disconnect?.();
		} catch {
			// Already disconnected.
		}
		return UNVERIFIED_SUSPEND_MESSAGE;
	}

	const nodePath = process.env.KATIP_NODE_EXECUTABLE ?? process.execPath;
	const binPath = process.env.KATIP_BIN_PATH ?? resolve(APP_ROOT, "bin", "katip.js");
	const ignoreSigint = (): void => {};

	let outcome: SetupOutcome = { exitCode: null, sawResult: false };
	try {
		outcome = await ctx.ui.custom<SetupOutcome>(async (tui, _theme, _keybindings, done) => {
			// The terminal's Ctrl+C belongs to the wizard from here on.
			process.on("SIGINT", ignoreSigint);
			let child: ChildProcess | undefined;
			let sawResult = false;
			let completed: boolean | undefined;
			let exitCode: number | null = null;
			const killChild = (): void => {
				if (child && child.exitCode === null) child.kill();
			};
			try {
				tui.stop();
				process.stdout.write("\x1b[2J\x1b[H");
				child = deps.spawn(nodePath, [binPath, "--cwd", ctx.cwd, "kurulum"], {
					cwd: ctx.cwd,
					env,
					stdio: ["inherit", "inherit", "inherit", "ipc"],
					shell: false,
				});
				process.once("exit", killChild);
				child.on("message", (message: unknown) => {
					if (!isSetupResult(message)) return;
					sawResult = true;
					completed = message.completed;
				});
				exitCode = await new Promise<number | null>((resolvePromise) => {
					let settled = false;
					const finish = (code: number | null): void => {
						if (settled) return;
						settled = true;
						resolvePromise(code);
					};
					child?.on("error", () => finish(null));
					child?.on("close", (code) => finish(code));
				});
			} catch {
				// A synchronous spawn failure is a failed handoff, not a chat crash.
				exitCode = null;
			} finally {
				process.off("exit", killChild);
				child?.removeAllListeners();
				// Restoring the chat comes first: the wizard's result never leaves the
				// user on a blank screen.
				tui.start();
				tui.requestRender(true);
				if (!(await deps.handshake(id, false))) {
					try {
						process.disconnect?.();
					} catch {
						// Already disconnected; the launcher's own cleanup drops the protection.
					}
				}
				process.off("SIGINT", ignoreSigint);
				done({ exitCode, sawResult, completed });
			}
			return { render: () => [], invalidate: () => {} };
		});
	} finally {
		process.off("SIGINT", ignoreSigint);
	}

	return describeOutcome(outcome.exitCode, outcome.sawResult, outcome.completed);
}

export function registerSetupCommand(pi: ExtensionAPI, overrides: SetupCommandDeps = {}): void {
	const deps: Required<SetupCommandDeps> = {
		spawn: overrides.spawn ?? spawn,
		handshake: overrides.handshake ?? requestHandoff,
	};
	pi.registerCommand("kurulum", {
		description:
			getExtensionCommandSpec("kurulum")?.description ??
			"Model sağlayıcılarını, araştırma erişimini ve isteğe bağlı bileşenleri yapılandırır.",
		handler: async (args, ctx) => {
			if (args.trim()) {
				ctx.ui.notify(
					"Kullanım: /kurulum — alt argüman desteklenmez. DOCX ayarları için /docx-ayar, terminalde yeniden yapılandırma veya tanı için `katip kurulum`, `katip kurulum onizleme` ya da `katip tani` çalıştırın.",
					"info",
				);
				return;
			}
			if (ctx.mode !== "tui" || !process.stdin.isTTY || !process.stdout.isTTY) {
				ctx.ui.notify(NON_INTERACTIVE_MESSAGE, "warning");
				return;
			}
			if (running) {
				ctx.ui.notify("Kurulum zaten açık.", "info");
				return;
			}
			running = true;
			try {
				const message = await runSetupHandoff(ctx, deps);
				if (message) {
					ctx.ui.notify(message, message === COMPLETED_MESSAGE ? "info" : "warning");
					if (message === COMPLETED_MESSAGE && typeof (ctx as { reload?: () => Promise<void> }).reload === "function") {
						const shouldReload = typeof ctx.ui?.confirm === "function"
							? await ctx.ui.confirm("Yeni ayarları hemen yüklemek için oturum yenilensin mi?", "Mevcut sohbet korunur")
							: false;
						if (shouldReload) {
							await (ctx as { reload: () => Promise<void> }).reload();
						}
					}
				}
			} finally {
				running = false;
			}
		},
	});
}
