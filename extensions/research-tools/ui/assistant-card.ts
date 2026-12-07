import {
	AssistantMessageComponent,
	type ExtensionContext,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { type Component, Markdown, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export interface FilledMarkdownCardOptions {
	getTheme: () => Theme;
	bgToken?: "customMessageBg";
	railColor?: "accent";
	outputPad?: number;
	isStreaming?: boolean;
}

const PATCH_SYM = Symbol.for("katip.assistantCardPatched");

let activeThemeGetter: (() => Theme) | undefined;

const SGR_RE = /\x1b\[([0-9;]*)m/g;

function readSgrToken(params: string, start: number): { val: number; next: number } {
	let end = start;
	let val = -1;
	while (end < params.length) {
		const ch = params.charCodeAt(end);
		if (ch === 59 /* ';' */) break;
		val = val < 0 ? ch - 48 : val * 10 + (ch - 48);
		end += 1;
	}
	return { val, next: end + 1 };
}

function containsBgReset(params: string): boolean {
	const len = params.length;
	if (len === 0) return true;
	let pos = 0;
	while (pos <= len) {
		const tok = readSgrToken(params, pos);
		pos = tok.next;
		if (tok.val === 38 || tok.val === 48) {
			if (pos <= len) {
				const mode = readSgrToken(params, pos);
				if (mode.val === 2 || mode.val === 5) {
					let skip = mode.val === 2 ? 3 : 1;
					pos = mode.next;
					while (skip > 0 && pos <= len) {
						const semi = params.indexOf(";", pos);
						pos = semi === -1 ? len + 1 : semi + 1;
						skip -= 1;
					}
					continue;
				}
			}
			continue;
		}
		if (tok.val === -1 || tok.val === 0 || tok.val === 49) {
			return true;
		}
	}
	return false;
}

/**
 * Re-applies the card background ANSI sequence after inline SGR resets (`\x1b[0m`, `\x1b[49m`)
 * without misinterpreting `0` inside extended RGB/256-color sequences like `\x1b[38;2;0;128;255m`.
 */
export function reapplyBgAfterResets(text: string, bgAnsi: string): string {
	if (!bgAnsi || !text.includes("\x1b[")) return text;
	return text.replace(SGR_RE, (match, params: string) => {
		return containsBgReset(params) ? `${match}${bgAnsi}` : match;
	});
}

function isTerminalImageLine(line: string): boolean {
	return line.includes("\x1b_G") || line.includes("\x1b]1337;File=");
}

function formatCardHeader(theme: Theme, railColor: "accent", innerW: number, isStreaming: boolean): string {
	const left = theme.fg(railColor, theme.bold("◆ KATIP"));
	if (!isStreaming || innerW < 24) {
		return visibleWidth(left) > innerW ? truncateToWidth(left, innerW, "") : left;
	}
	const right = theme.fg("dim", "yazılıyor…");
	const rightW = visibleWidth(right);
	const leftBudget = Math.max(1, innerW - rightW - 2);
	const fittedLeft = visibleWidth(left) > leftBudget ? truncateToWidth(left, leftBudget, "") : left;
	const gap = " ".repeat(Math.max(1, innerW - visibleWidth(fittedLeft) - rightW));
	return `${fittedLeft}${gap}${right}`;
}

export function createFilledMarkdownCardComponent(
	markdown: Markdown,
	options: FilledMarkdownCardOptions,
): Component {
	let cachedSafeW = -1;
	let cachedTheme: Theme | undefined;
	let cachedMdRef: readonly string[] | undefined;
	let cachedMdLen = -1;
	let cachedStreaming: boolean | undefined;
	let cachedOutput: string[] | undefined;

	return {
		invalidate(): void {
			cachedOutput = undefined;
			cachedMdRef = undefined;
			markdown.invalidate();
		},
		render(width: number): string[] {
			const safeW = Math.max(8, Math.floor(width));
			const padCount = Math.min(Math.max(0, options.outputPad ?? 1), Math.floor((safeW - 6) / 2));
			const outerPad = " ".repeat(padCount);
			const cardW = Math.max(6, safeW - padCount * 2);
			const innerW = Math.max(1, cardW - 3);
			const theme = options.getTheme();
			const isStreaming = Boolean(options.isStreaming);
			const rawMdLines = markdown.render(innerW);

			if (
				cachedOutput &&
				cachedSafeW === safeW &&
				cachedTheme === theme &&
				cachedMdRef === rawMdLines &&
				cachedMdLen === rawMdLines.length &&
				cachedStreaming === isStreaming
			) {
				return cachedOutput;
			}

			let end = rawMdLines.length;
			while (end > 0 && visibleWidth(rawMdLines[end - 1]!) === 0) end -= 1;
			if (end === 0) {
				cachedSafeW = safeW;
				cachedTheme = theme;
				cachedMdRef = rawMdLines;
				cachedMdLen = rawMdLines.length;
				cachedStreaming = isStreaming;
				cachedOutput = [];
				return cachedOutput;
			}

			const bgToken = options.bgToken ?? "customMessageBg";
			const railColor = options.railColor ?? "accent";
			const rail = theme.fg(railColor, "▌");
			const bgAnsi = typeof theme.getBgAnsi === "function" ? theme.getBgAnsi(bgToken) : "";

			const wrapCardLine = (content: string): string => {
				if (isTerminalImageLine(content)) {
					return content;
				}
				const cw = visibleWidth(content);
				const fitted = cw > innerW ? truncateToWidth(content, innerW, "") : content;
				const fw = cw > innerW ? visibleWidth(fitted) : cw;
				const padRight = " ".repeat(Math.max(0, innerW - fw));
				const body = reapplyBgAfterResets(`${rail} ${fitted}${padRight} `, bgAnsi);
				const line = `${outerPad}${theme.bg(bgToken, body)}${outerPad}`;
				return visibleWidth(line) > safeW ? truncateToWidth(line, safeW, "") : line;
			};

			const header = formatCardHeader(theme, railColor, innerW, isStreaming);
			const out = new Array<string>(end + 2);
			out[0] = wrapCardLine(header);
			out[1] = wrapCardLine("");
			for (let i = 0; i < end; i += 1) out[i + 2] = wrapCardLine(rawMdLines[i]!);

			cachedSafeW = safeW;
			cachedTheme = theme;
			cachedMdRef = rawMdLines;
			cachedMdLen = rawMdLines.length;
			cachedStreaming = isStreaming;
			cachedOutput = out;
			return out;
		},
	};
}

export function uninstallKatipAssistantCard(): void {
	activeThemeGetter = undefined;
}

export function installKatipAssistantCard(ctx: ExtensionContext): boolean {
	if (!ctx.hasUI || ctx.mode !== "tui") return false;
	activeThemeGetter = () => ctx.ui.theme;

	const proto = AssistantMessageComponent.prototype as AssistantMessageComponent & {
		[PATCH_SYM]?: boolean;
	};
	if (!proto[PATCH_SYM]) {
		proto[PATCH_SYM] = true;
		const originalUpdateContent = proto.updateContent;
		if (typeof originalUpdateContent !== "function") return false;
		proto.updateContent = function (this: AssistantMessageComponent, message, isStreaming) {
			originalUpdateContent.call(this, message, isStreaming);
			const themeGetter = activeThemeGetter;
			if (!themeGetter) return;
			try {
				const internal = this as unknown as {
					contentContainer?: { children?: unknown[] };
					outputPad?: number;
					isStreaming?: boolean;
				};
				const children = internal.contentContainer?.children;
				if (!Array.isArray(children)) return;

				const outputPad = typeof internal.outputPad === "number" ? internal.outputPad : 1;
				const streaming = Boolean(internal.isStreaming);

				for (let i = 0; i < children.length; i += 1) {
					const child = children[i];
					if (child instanceof Markdown) {
						const markdownInternal = child as unknown as { paddingX: number; paddingY: number };
						markdownInternal.paddingX = 0;
						markdownInternal.paddingY = 0;
						children[i] = createFilledMarkdownCardComponent(child, {
							getTheme: themeGetter,
							outputPad,
							isStreaming: streaming,
						});
					}
				}
			} catch {
				// Pi iç düzeni değişirse varsayılan Markdown görünümüne zarifçe düş.
			}
		};
	}

	return true;
}
