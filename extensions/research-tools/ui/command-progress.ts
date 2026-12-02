// Model çağırmayan yavaş komutlar (/kaynak dogrula, /tez birlestir, /docx) için
// canlı ilerleme sayacı, süre göstergesi ve Esc ile iptal desteği.
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { CancellableLoader, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import { reapplyBgAfterResets } from "./assistant-card.js";

export const COMMAND_PROGRESS_WIDGET_KEY = "katip-cmd-progress";

export class CommandCancelledError extends Error {
	constructor(message = "İşlem kullanıcı tarafından iptal edildi.") {
		super(message);
		this.name = "CommandCancelledError";
	}
}

export interface CommandProgressState {
	completed?: number;
	total?: number;
	detail?: string;
}

export interface CommandSpinnerOptions {
	title: string;
	detail?: string;
	cancellable?: boolean;
}

export interface CommandSpinnerControls {
	signal: AbortSignal;
	update: (next: CommandProgressState) => void;
}

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

export function formatElapsedTurkish(elapsedMs: number): string {
	const sec = Math.max(0, Math.floor(elapsedMs / 1000));
	if (sec < 60) return `${sec} sn`;
	const min = Math.floor(sec / 60);
	const rem = sec % 60;
	return `${min} dk ${String(rem).padStart(2, "0")} sn`;
}

export function formatCommandProgressText(input: {
	title: string;
	completed?: number;
	total?: number;
	detail?: string;
	elapsedMs: number;
	cancellable?: boolean;
}): string {
	const parts: string[] = [input.title];
	if (typeof input.completed === "number" && typeof input.total === "number" && input.total > 0) {
		parts.push(`${Math.min(input.completed, input.total)}/${input.total}`);
	}
	if (input.detail?.trim()) {
		parts.push(input.detail.trim());
	}
	parts.push(formatElapsedTurkish(input.elapsedMs));
	if (input.cancellable) {
		parts.push("Esc ile iptal");
	}
	return parts.join(" · ");
}

function renderProgressWidgetLine(theme: Theme, width: number, frame: string, text: string): string {
	const safeW = Math.max(12, Math.floor(width));
	const innerW = Math.max(1, safeW - 3);
	const rail = theme.fg("accent", "▌");
	const content = `${theme.fg("accent", frame)} ${theme.fg("text", text)}`;
	const clipped = visibleWidth(content) > innerW ? truncateToWidth(content, innerW, "…") : content;
	const pad = " ".repeat(Math.max(0, innerW - visibleWidth(clipped)));
	const bgAnsi = typeof theme.getBgAnsi === "function" ? theme.getBgAnsi("customMessageBg") : "";
	const body = reapplyBgAfterResets(`${rail} ${clipped}${pad} `, bgAnsi);
	const line = typeof theme.bg === "function" ? theme.bg("customMessageBg", body) : body;
	return visibleWidth(line) > safeW ? truncateToWidth(line, safeW, "") : line;
}

/**
 * Uzun süren model-dışı komutları TUI'da canlı ilerleme göstergesi ve Esc iptaliyle çalıştırır.
 * Non-TUI/RPC kiplerinde doğrudan görevi yürütür.
 */
export async function withCommandSpinner<T>(
	ctx: ExtensionContext,
	options: CommandSpinnerOptions,
	task: (controls: CommandSpinnerControls) => Promise<T>,
): Promise<T> {
	const startedAt = Date.now();
	const cancellable = options.cancellable !== false;
	const state: CommandProgressState = { detail: options.detail };

	const formatNow = () =>
		formatCommandProgressText({
			title: options.title,
			completed: state.completed,
			total: state.total,
			detail: state.detail,
			elapsedMs: Date.now() - startedAt,
			cancellable,
		});

	if (ctx.mode === "tui" && ctx.hasUI && typeof ctx.ui.custom === "function" && cancellable) {
		type Outcome = { ok: true; value: T } | { ok: false; error: unknown };
		const outcome = await ctx.ui.custom<Outcome>(
			(tui, theme, _keybindings, done) => {
				const loader = new CancellableLoader(
					tui,
					(s) => theme.fg("accent", s),
					(s) => theme.fg("text", s),
					formatNow(),
				);
				let finished = false;
				const settle = (result: Outcome) => {
					if (finished) return;
					finished = true;
					clearInterval(timer);
					loader.dispose();
					done(result);
				};
				const refresh = () => {
					if (finished) return;
					loader.setMessage(formatNow());
				};
				const timer = setInterval(refresh, 500);
				loader.onAbort = () => settle({ ok: false, error: new CommandCancelledError() });
				const controls: CommandSpinnerControls = {
					signal: loader.signal,
					update(next) {
						if (next.completed !== undefined) state.completed = next.completed;
						if (next.total !== undefined) state.total = next.total;
						if (next.detail !== undefined) state.detail = next.detail;
						refresh();
					},
				};
				Promise.resolve()
					.then(() => task(controls))
					.then(
						(value) => settle({ ok: true, value }),
						(error) => settle({ ok: false, error }),
					);
				return loader;
			},
			{
				overlay: true,
				overlayOptions: {
					width: "74%",
					minWidth: 42,
					anchor: "center",
					margin: 1,
				},
			},
		);
		if (!outcome) throw new CommandCancelledError();
		if (outcome.ok) return outcome.value;
		throw outcome.error;
	}

	const controller = new AbortController();
	const canWidget = ctx.hasUI && typeof ctx.ui?.setWidget === "function";
	if (!canWidget) {
		return task({
			signal: controller.signal,
			update(next) {
				if (next.completed !== undefined) state.completed = next.completed;
				if (next.total !== undefined) state.total = next.total;
				if (next.detail !== undefined) state.detail = next.detail;
			},
		});
	}

	let frameIdx = 0;
	let requestRender: (() => void) | undefined;
	ctx.ui.setWidget(
		COMMAND_PROGRESS_WIDGET_KEY,
		(tui, theme) => {
			requestRender = () => tui.requestRender();
			return {
				invalidate() {},
				render: (width: number) => [
					renderProgressWidgetLine(theme, width, SPINNER_FRAMES[frameIdx % SPINNER_FRAMES.length]!, formatNow()),
				],
			};
		},
		{ placement: "aboveEditor" },
	);
	const timer = setInterval(() => {
		frameIdx += 1;
		requestRender?.();
	}, 120);
	try {
		return await task({
			signal: controller.signal,
			update(next) {
				if (next.completed !== undefined) state.completed = next.completed;
				if (next.total !== undefined) state.total = next.total;
				if (next.detail !== undefined) state.detail = next.detail;
				requestRender?.();
			},
		});
	} finally {
		clearInterval(timer);
		ctx.ui.setWidget(COMMAND_PROGRESS_WIDGET_KEY, undefined);
	}
}
