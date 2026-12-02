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

function containsBgReset(params: string): boolean {
	if (params === "") return true;
	const codes = params.split(";");
	for (let i = 0; i < codes.length; i += 1) {
		const code = codes[i]!;
		if (code === "38" || code === "48") {
			const mode = codes[i + 1];
			if (mode === "2") {
				i += 4;
				continue;
			}
			if (mode === "5") {
				i += 2;
				continue;
			}
		}
		if (code === "" || code === "0" || code === "49") {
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
	return text.replace(/\x1b\[([0-9;]*)m/g, (match, params: string) => {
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
	return {
		invalidate(): void {
			markdown.invalidate();
		},
		render(width: number): string[] {
			const safeW = Math.max(8, Math.floor(width));
			const padCount = Math.min(Math.max(0, options.outputPad ?? 1), Math.floor((safeW - 6) / 2));
			const outerPad = " ".repeat(padCount);
			const cardW = Math.max(6, safeW - padCount * 2);
			const innerW = Math.max(1, cardW - 3);

			const mdLines = markdown.render(innerW).slice();
			while (mdLines.length > 0 && visibleWidth(mdLines[mdLines.length - 1]!) === 0) {
				mdLines.pop();
			}
			if (mdLines.length === 0) {
				return [];
			}

			const theme = options.getTheme();
			const bgToken = options.bgToken ?? "customMessageBg";
			const railColor = options.railColor ?? "accent";
			const rail = theme.fg(railColor, "▌");
			const bgAnsi = typeof theme.getBgAnsi === "function" ? theme.getBgAnsi(bgToken) : "";

			const wrapCardLine = (content: string): string => {
				if (isTerminalImageLine(content)) {
					return content;
				}
				const fitted = visibleWidth(content) > innerW ? truncateToWidth(content, innerW, "") : content;
				const padRight = " ".repeat(Math.max(0, innerW - visibleWidth(fitted)));
				const body = reapplyBgAfterResets(`${rail} ${fitted}${padRight} `, bgAnsi);
				const line = `${outerPad}${theme.bg(bgToken, body)}${outerPad}`;
				return visibleWidth(line) > safeW ? truncateToWidth(line, safeW, "") : line;
			};

			const header = formatCardHeader(theme, railColor, innerW, Boolean(options.isStreaming));
			return [wrapCardLine(header), wrapCardLine(""), ...mdLines.map(wrapCardLine)];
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
