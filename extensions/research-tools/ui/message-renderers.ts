// KATIP özel mesaj tipleri (`katip-rapor`, `katip-arama`, `katip-kaynak`) için
// sol kenar şeritli bento kart renderer'ı ve kalıcı rapor gönderici yardımcısı.
import type {
	ExtensionAPI,
	ExtensionContext,
	MessageRenderOptions,
	Theme,
} from "@earendil-works/pi-coding-agent";
import { type Component, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import { reapplyBgAfterResets } from "./assistant-card.js";

export type KatipMessageType = "katip-rapor" | "katip-arama" | "katip-kaynak";
export type KatipReportSeverity = "info" | "success" | "warning" | "error";

export interface KatipMessageDetails {
	title?: string;
	badge?: string;
	count?: number;
	severity?: KatipReportSeverity;
	warningBanner?: string;
	collapsedLineLimit?: number;
	[key: string]: unknown;
}

export interface SendKatipReportOptions {
	title: string;
	lines?: readonly string[];
	content?: string;
	badge?: string;
	count?: number;
	severity?: KatipReportSeverity;
	warningBanner?: string;
	customType?: KatipMessageType;
	collapsedLineLimit?: number;
	forceCard?: boolean;
	extraDetails?: Record<string, unknown>;
}

const DEFAULT_COLLAPSED_LINES = 10;

const DEFAULT_TITLES: Readonly<Record<KatipMessageType, string>> = {
	"katip-rapor": "KATIP Raporu",
	"katip-arama": "Akademik Arama Sonuçları",
	"katip-kaynak": "Kaynak Kütüphanesi",
};

function extractTextContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((block) => {
				if (typeof block === "string") return block;
				if (block && typeof block === "object" && "text" in block && typeof (block as { text?: unknown }).text === "string") {
					return (block as { text: string }).text;
				}
				return "";
			})
			.filter(Boolean)
			.join("\n");
	}
	return "";
}

function railColorForSeverity(severity: KatipReportSeverity | undefined): "accent" | "success" | "warning" | "error" {
	switch (severity) {
		case "success":
			return "success";
		case "warning":
			return "warning";
		case "error":
			return "error";
		default:
			return "accent";
	}
}

function bgTokenForSeverity(severity: KatipReportSeverity | undefined): "customMessageBg" | "toolSuccessBg" | "toolErrorBg" {
	switch (severity) {
		case "success":
			return "toolSuccessBg";
		case "error":
			return "toolErrorBg";
		default:
			return "customMessageBg";
	}
}

function wrapPlainLine(line: string, maxWidth: number): string[] {
	const safeW = Math.max(8, maxWidth);
	if (!line) return [""];
	if (visibleWidth(line) <= safeW) return [line];
	const words = line.split(" ");
	const out: string[] = [];
	let current = "";
	for (const word of words) {
		const candidate = current ? `${current} ${word}` : word;
		if (visibleWidth(candidate) <= safeW) {
			current = candidate;
			continue;
		}
		if (current) {
			out.push(current);
			current = "";
		}
		if (visibleWidth(word) <= safeW) {
			current = word;
		} else {
			out.push(truncateToWidth(word, safeW, "…"));
		}
	}
	if (current) out.push(current);
	return out.length > 0 ? out : [truncateToWidth(line, safeW, "…")];
}

function renderBentoRow(
	theme: Theme,
	width: number,
	content: string,
	railColor: "accent" | "success" | "warning" | "error",
	bgToken: "customMessageBg" | "toolSuccessBg" | "toolErrorBg",
): string {
	const safeW = Math.max(12, Math.floor(width));
	const innerW = Math.max(1, safeW - 3);
	const rail = theme.fg(railColor, "▌");
	const fitted = visibleWidth(content) > innerW ? truncateToWidth(content, innerW, innerW <= 1 ? "" : "…") : content;
	const rightPad = " ".repeat(Math.max(0, innerW - visibleWidth(fitted)));
	const bgAnsi = typeof theme.getBgAnsi === "function" ? theme.getBgAnsi(bgToken) : "";
	const body = reapplyBgAfterResets(`${rail} ${fitted}${rightPad} `, bgAnsi);
	const line = typeof theme.bg === "function" ? theme.bg(bgToken, body) : body;
	return visibleWidth(line) > safeW ? truncateToWidth(line, safeW, "") : line;
}

export function renderKatipMessageCardLines(
	input: {
		customType: string;
		content: unknown;
		details?: KatipMessageDetails;
	},
	options: Pick<MessageRenderOptions, "expanded">,
	theme: Theme,
	width: number,
): string[] {
	const safeW = Math.max(16, Math.floor(width));
	const innerW = Math.max(4, safeW - 3);
	const details = (input.details && typeof input.details === "object" ? input.details : {}) as KatipMessageDetails;
	const customType = (input.customType in DEFAULT_TITLES ? input.customType : "katip-rapor") as KatipMessageType;
	const inferredTitle =
		customType === "katip-arama" && typeof details.source === "string"
			? `${details.source}${typeof details.query === "string" && details.query ? ` · "${details.query.slice(0, 48)}"` : ""}${typeof details.read === "number" ? ` · #${details.read}` : ""}`
			: undefined;
	const title = typeof details.title === "string" && details.title.trim() ? details.title.trim() : (inferredTitle ?? DEFAULT_TITLES[customType]);
	const severity = details.severity ?? "info";
	const railColor = railColorForSeverity(severity);
	const bgToken = bgTokenForSeverity(severity);

	const effectiveBadge = typeof details.badge === "string" && details.badge.trim()
		? details.badge.trim()
		: (customType === "katip-arama" && typeof details.source === "string" ? details.source : undefined);
	const effectiveCount = typeof details.count === "number" && Number.isFinite(details.count)
		? details.count
		: (typeof details.returned === "number" && Number.isFinite(details.returned) ? details.returned : undefined);
	const badgePart = effectiveBadge ? ` ${theme.fg("dim", `[${effectiveBadge}]`)}` : "";
	const countPart = effectiveCount !== undefined ? ` ${theme.fg("muted", `(${effectiveCount})`)}` : "";
	const rawText = extractTextContent(input.content).replace(/\r\n?/gu, "\n").trimEnd();
	const rawLines = rawText ? rawText.split("\n") : [];

	const limit = Math.max(3, Math.trunc(details.collapsedLineLimit ?? DEFAULT_COLLAPSED_LINES));
	const isTruncated = !options.expanded && rawLines.length > limit;
	const visibleRawLines = isTruncated ? rawLines.slice(0, limit) : rawLines;

	const headerLeft = `${theme.fg(railColor, theme.bold(`◆ ${title}`))}${badgePart}${countPart}`;
	const expandHint = rawLines.length > limit
		? theme.fg("dim", options.expanded ? "Ctrl+O: daralt" : "Ctrl+O: genişlet")
		: "";
	let headerContent = headerLeft;
	if (expandHint && visibleWidth(headerLeft) + visibleWidth(expandHint) + 2 <= innerW) {
		const gap = " ".repeat(innerW - visibleWidth(headerLeft) - visibleWidth(expandHint));
		headerContent = `${headerLeft}${gap}${expandHint}`;
	}

	const out: string[] = [renderBentoRow(theme, safeW, headerContent, railColor, bgToken)];

	if (typeof details.warningBanner === "string" && details.warningBanner.trim()) {
		const warnLines = wrapPlainLine(`⚠ ${details.warningBanner.trim()}`, innerW);
		for (const wl of warnLines) {
			out.push(renderBentoRow(theme, safeW, theme.fg("warning", theme.bold(wl)), railColor, bgToken));
		}
	}

	for (const rawLine of visibleRawLines) {
		for (const wrapped of wrapPlainLine(rawLine, innerW)) {
			const styled = wrapped.startsWith("⚠")
				? theme.fg("warning", wrapped)
				: wrapped.startsWith("✗")
					? theme.fg("error", wrapped)
					: wrapped.startsWith("✓")
						? theme.fg("success", wrapped)
						: theme.fg("text", wrapped);
			out.push(renderBentoRow(theme, safeW, styled, railColor, bgToken));
		}
	}

	if (isTruncated) {
		const remaining = rawLines.length - limit;
		out.push(renderBentoRow(theme, safeW, theme.fg("dim", `… (+${remaining} satır daha · tümünü görmek için Ctrl+O)`), railColor, bgToken));
	}

	return out;
}

export function createKatipMessageRenderer(customType: KatipMessageType) {
	return (
		message: { content: unknown; details?: KatipMessageDetails; customType?: string },
		options: MessageRenderOptions,
		theme: Theme,
	): Component => {
		let cachedW: number | undefined;
		let cachedLines: string[] | undefined;
		const payload = {
			customType: message.customType ?? customType,
			content: message.content,
			details: message.details,
		};
		return {
			invalidate() {
				cachedW = undefined;
				cachedLines = undefined;
			},
			render(width: number) {
				if (cachedLines && cachedW === width) return cachedLines;
				cachedW = width;
				cachedLines = renderKatipMessageCardLines(payload, options, theme, width);
				return cachedLines;
			},
		};
	};
}

export function registerKatipMessageRenderers(pi: ExtensionAPI): void {
	if (typeof pi.registerMessageRenderer !== "function") return;
	pi.registerMessageRenderer<KatipMessageDetails>("katip-rapor", createKatipMessageRenderer("katip-rapor"));
	pi.registerMessageRenderer<KatipMessageDetails>("katip-arama", createKatipMessageRenderer("katip-arama"));
	pi.registerMessageRenderer<KatipMessageDetails>("katip-kaynak", createKatipMessageRenderer("katip-kaynak"));
}

/**
 * 3+ satırlık yapılandırılmış çıktıları geçici `notify()` yerine sohbet akışına
 * kalıcı, kaydırılabilir `katip-rapor` bento kartı olarak yazar.
 * 1–2 satırlık kısa teyitlerde `notify()` kullanılır.
 */
export function sendKatipReport(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	options: SendKatipReportOptions,
): "message" | "notify" {
	const text = (options.content ?? (options.lines ?? []).join("\n")).trimEnd();
	const lineCount = text ? text.split(/\r?\n/u).length : 0;
	const notifyLevel: "info" | "warning" | "error" =
		options.severity === "error" ? "error" : options.severity === "warning" ? "warning" : "info";

	if ((!options.forceCard && lineCount < 3) || typeof pi.sendMessage !== "function") {
		ctx.ui.notify(text || options.title, notifyLevel);
		return "notify";
	}

	pi.sendMessage<KatipMessageDetails>(
		{
			customType: options.customType ?? "katip-rapor",
			content: text,
			display: true,
			details: {
				title: options.title,
				...(options.badge ? { badge: options.badge } : {}),
				...(typeof options.count === "number" ? { count: options.count } : {}),
				...(options.severity ? { severity: options.severity } : {}),
				...(options.warningBanner ? { warningBanner: options.warningBanner } : {}),
				...(typeof options.collapsedLineLimit === "number" ? { collapsedLineLimit: options.collapsedLineLimit } : {}),
				...(options.extraDetails ?? {}),
			},
		},
		{ triggerTurn: false },
	);
	return "message";
}
