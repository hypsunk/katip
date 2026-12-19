import type { Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { type Component, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import { reapplyBgAfterResets } from "./assistant-card.js";
import { labelBuiltinToolTr } from "./labels-tr.js";

type RenderArgs = Record<string, unknown>;
type RenderDetails = Record<string, unknown>;

export type CardBgToken = "toolSuccessBg" | "toolErrorBg" | "toolPendingBg";
export type CardRailColor = "success" | "error" | "warning" | "accent";

export interface CardRow {
	left: string;
	right?: string;
}

export interface FilledCardOptions {
	theme: Theme;
	bgToken: CardBgToken;
	railColor: CardRailColor;
	outputPad?: number;
}

export const BUILTIN_TOOL_NAMES = new Set([
	"bash",
	"powershell",
	"grep",
	"find",
	"ls",
	"read",
	"edit",
	"write",
]);

const BUILTIN_LABELS: Record<string, string> = {
	bash: "$",
	powershell: "PS>",
	grep: labelBuiltinToolTr("grep"),
	find: labelBuiltinToolTr("find"),
	ls: labelBuiltinToolTr("ls"),
	read: labelBuiltinToolTr("read"),
	edit: labelBuiltinToolTr("edit"),
	write: labelBuiltinToolTr("write"),
};

export function resolveCardStyle(
	context: { isPartial?: boolean; isError?: boolean },
	resultIsError?: boolean,
): { bgToken: CardBgToken; railColor: CardRailColor } {
	if (context.isPartial) return { bgToken: "toolPendingBg", railColor: "warning" };
	if (context.isError || resultIsError) return { bgToken: "toolErrorBg", railColor: "error" };
	return { bgToken: "toolSuccessBg", railColor: "success" };
}

export function createFilledCardComponent(rows: CardRow[], options: FilledCardOptions): Component {
	let cachedSafeW = -1;
	let cachedLines: string[] | undefined;
	return {
		invalidate() {
			cachedSafeW = -1;
			cachedLines = undefined;
		},
		render(width: number): string[] {
			const safeW = Math.max(4, Math.floor(width));
			if (cachedLines && cachedSafeW === safeW) return cachedLines;
			const padCount = Math.min(Math.max(0, options.outputPad ?? 1), Math.floor((safeW - 4) / 2));
			const outerPad = " ".repeat(padCount);
			const cardW = Math.max(4, safeW - padCount * 2);
			const innerW = Math.max(1, cardW - 3);
			const rail = options.theme.fg(options.railColor, "▌");
			const bgAnsi = typeof options.theme.getBgAnsi === "function" ? options.theme.getBgAnsi(options.bgToken) : "";

			const lines = rows.map((row) => {
				const rawRight = row.right ?? "";
				const rightText = rawRight
					? truncateToWidth(rawRight, Math.max(0, Math.floor(innerW * 0.45)), "")
					: "";
				const rightW = rightText ? visibleWidth(rightText) : 0;
				const leftBudget = rightW > 0 ? Math.max(1, innerW - rightW - 2) : innerW;
				const rawLeftW = visibleWidth(row.left);
				const leftText = rawLeftW > leftBudget ? truncateToWidth(row.left, leftBudget, "…") : row.left;
				const leftW = rawLeftW > leftBudget ? visibleWidth(leftText) : rawLeftW;
				const gap = " ".repeat(Math.max(0, innerW - leftW - rightW));
				const body = reapplyBgAfterResets(`${rail} ${leftText}${gap}${rightText} `, bgAnsi);
				const line = `${outerPad}${options.theme.bg(options.bgToken, body)}${outerPad}`;
				return visibleWidth(line) > safeW ? truncateToWidth(line, safeW, "") : line;
			});
			cachedSafeW = safeW;
			cachedLines = lines;
			return lines;
		},
	};
}

function clip(value: unknown, max = 90): string {
	const raw = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
	if (!raw) return "";
	return raw.length > max ? `${raw.slice(0, max - 1)}…` : raw;
}

export function formatDuration(durationMs: number | undefined): string {
	if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) return "";
	if (durationMs < 1000) return `${Math.round(durationMs)} ms`;
	if (durationMs < 60_000) return `${(durationMs / 1000).toFixed(1)} sn`;
	const totalSecs = Math.round(durationMs / 1000);
	const mins = Math.floor(totalSecs / 60);
	const secs = totalSecs % 60;
	return secs > 0 ? `${mins} dk ${secs} sn` : `${mins} dk`;
}

function extractText(result: { content?: { type?: string; text?: string }[] }): string {
	const block = result.content?.find((item) => item?.type === "text" && typeof item.text === "string");
	return block?.text ?? "";
}

function asRecord(value: unknown): RenderDetails | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as RenderDetails) : undefined;
}

function buildFilledResultCard(
	head: string,
	detailLines: string[],
	expanded: boolean,
	durationMs: number | undefined,
	theme: Theme,
	style: { bgToken: CardBgToken; railColor: CardRailColor },
	outputPad: number,
	previewLines?: string[],
): Component {
	const dur = formatDuration(durationMs);
	const hint = !expanded && detailLines.length > 0 ? "Ctrl+O" : "";
	const rightText = [dur, hint].filter(Boolean).join(" · ");
	const rows: CardRow[] = [
		{
			left: head,
			right: rightText ? theme.fg("dim", rightText) : undefined,
		},
	];
	if (expanded) {
		for (const line of detailLines) {
			rows.push({ left: `  ${line}` });
		}
	} else {
		const shownPreview = previewLines ? previewLines.slice(0, 4) : [];
		for (const line of shownPreview) {
			rows.push({ left: line });
		}
		const remaining = detailLines.length - shownPreview.length;
		if (remaining > 0) {
			rows.push({ left: theme.fg("muted", `  … +${remaining} satır daha (Ctrl+O)`) });
		}
	}
	return createFilledCardComponent(rows, {
		theme,
		bgToken: style.bgToken,
		railColor: style.railColor,
		outputPad,
	});
}

function summarizeTextLines(text: string, theme: Theme, maxLines = 20): string[] {
	const raw = text.split("\n").map((l) => l.trimEnd()).filter(Boolean);
	const out = raw.slice(0, maxLines).map((l) => theme.fg("dim", clip(l, 120)));
	if (raw.length > maxLines) {
		out.push(theme.fg("muted", `... +${raw.length - maxLines} satır`));
	}
	return out;
}

function formatBuiltinCallHeader(toolName: string, args: RenderArgs, theme: Theme): string {
	const label = BUILTIN_LABELS[toolName] ?? toolName;
	if (toolName === "bash" || toolName === "powershell") {
		const cmd = clip(args.command, 88);
		return `${theme.fg("toolTitle", theme.bold(label))} ${theme.fg("accent", cmd)}`;
	}
	if (toolName === "grep") {
		const pat = clip(args.pattern, 48);
		const target = clip(args.path, 36);
		const desc = target ? `"${pat}" (${target})` : `"${pat}"`;
		return `${theme.fg("toolTitle", theme.bold(label))} ${theme.fg("accent", desc)}`;
	}
	if (toolName === "read") {
		const path = clip(args.path, 68);
		const hasOffset = typeof args.offset === "number" && Number.isFinite(args.offset) && args.offset >= 1;
		const hasLimit = typeof args.limit === "number" && Number.isFinite(args.limit) && args.limit >= 1;
		const start = hasOffset ? Math.floor(args.offset as number) : 1;
		const end = hasLimit ? start + Math.floor(args.limit as number) - 1 : "son";
		const range = hasOffset || hasLimit ? theme.fg("dim", ` (${start}..${end})`) : "";
		return `${theme.fg("toolTitle", theme.bold(label))} ${theme.fg("accent", path)}${range}`;
	}
	if (toolName === "write") {
		const path = clip(args.path, 64);
		const lineCount = typeof args.content === "string" ? args.content.split("\n").length : 0;
		return `${theme.fg("toolTitle", theme.bold(label))} ${theme.fg("accent", path)} ${theme.fg("dim", `(${lineCount} satır)`)}`;
	}
	const primary = clip(args.path ?? args.pattern ?? ".", 72);
	return `${theme.fg("toolTitle", theme.bold(label))} ${theme.fg("accent", primary)}`;
}

export function createBuiltinToolRenderer(toolName: string): ToolRenderers {
	const label = BUILTIN_LABELS[toolName] ?? toolName;
	return {
		renderShell: "self",
		renderCall(args, theme, context) {
			const style = resolveCardStyle(context);
			const right = context.isPartial ? theme.fg("warning", "◔ çalışıyor...") : undefined;
			return createFilledCardComponent(
				[{ left: formatBuiltinCallHeader(toolName, asRecord(args) ?? {}, theme), right }],
				{ theme, bgToken: style.bgToken, railColor: style.railColor, outputPad: context.outputPad },
			);
		},
		renderResult(result, { expanded, isPartial }, theme, context) {
			const pad = context.outputPad;
			const style = resolveCardStyle({ isPartial, isError: context.isError }, result.isError);
			if (isPartial) {
				return createFilledCardComponent(
					[{ left: theme.fg("warning", `◔ ${label} çalışıyor...`) }],
					{ theme, bgToken: style.bgToken, railColor: style.railColor, outputPad: pad },
				);
			}
			const text = extractText(result);
			const details = asRecord(result.details);

			if (context.isError || result.isError) {
				const rawErrLines = (text || "Komut başarısız oldu").split("\n").map((l) => l.trimEnd()).filter((l) => l.trim().length > 0);
				const lines = summarizeTextLines(text || "Komut başarısız oldu", theme, 12);
				const first = clip(rawErrLines[0] ?? "Hata", 96);
				const previewLines = rawErrLines.slice(1, 3).map((l) => theme.fg("dim", `  │ ${clip(l, 100)}`));
				return buildFilledResultCard(
					theme.fg("error", `✗ ${first}`),
					lines.slice(1),
					expanded,
					context.durationMs,
					theme,
					style,
					pad,
					previewLines,
				);
			}

			if (toolName === "bash" || toolName === "powershell") {
				const rawLines = text.split("\n").map((l) => l.trimEnd()).filter((l) => l.trim().length > 0);
				const lastLine = rawLines[rawLines.length - 1]?.trim() ?? "";
				const exitMatch = /^exit code:\s*(\d+)\s*$/i.exec(lastLine);
				const exitCode = exitMatch ? Number.parseInt(exitMatch[1]!, 10) : 0;
				const nonEmpty = rawLines.length;
				const badge = exitCode === 0 ? theme.fg("success", "✓ tamam") : theme.fg("error", `✗ çıkış ${exitCode}`);
				const head = `${badge} ${theme.fg("dim", `(${nonEmpty} satır)`)}`;
				const exitStyle = exitCode === 0 ? style : { bgToken: "toolErrorBg" as const, railColor: "error" as const };
				const meaningful = rawLines.filter((l, idx) => !(idx === rawLines.length - 1 && /^exit code:\s*0$/i.test(l.trim())));
				const previewLines = meaningful.length === 0
					? [theme.fg("muted", "  · (çıktı üretilmedi)")]
					: meaningful.slice(0, 3).map((l) => theme.fg("dim", `  │ ${clip(l, 100)}`));
				return buildFilledResultCard(
					head,
					summarizeTextLines(text, theme, 20),
					expanded,
					context.durationMs,
					theme,
					exitStyle,
					pad,
					previewLines,
				);
			}

			if (toolName === "grep") {
				const lines = text.split("\n").filter((l) => l.trim());
				const files = new Set(
					lines.map((l) => /^(?:[A-Za-z]:[\\/][^:]*|[^:]+)/.exec(l)?.[0]).filter(Boolean),
				);
				const head = lines.length === 0
					? theme.fg("dim", "Eşleşme yok")
					: theme.fg("success", `✓ ${lines.length} eşleşme`) + theme.fg("dim", ` (${files.size} dosya)`);
				const previewLines = lines.length === 0
					? [theme.fg("muted", "  · Eşleşen satır bulunamadı")]
					: lines.slice(0, 3).map((l) => theme.fg("dim", `  ▸ ${clip(l, 100)}`));
				return buildFilledResultCard(
					head,
					summarizeTextLines(text, theme, 20),
					expanded,
					context.durationMs,
					theme,
					style,
					pad,
					previewLines,
				);
			}

			if (toolName === "find" || toolName === "ls") {
				const items = text.split("\n").map((l) => l.trim()).filter(Boolean);
				const previewLines = items.slice(0, 3).map((item) => theme.fg("dim", `  ▸ ${clip(item, 100)}`));
				return buildFilledResultCard(
					theme.fg("success", `✓ ${items.length} öğe`),
					summarizeTextLines(text, theme, 20),
					expanded,
					context.durationMs,
					theme,
					style,
					pad,
					previewLines,
				);
			}

			if (toolName === "read") {
				const firstContent = result.content?.[0] as { type?: string } | undefined;
				if (firstContent?.type === "image") {
					return buildFilledResultCard(theme.fg("success", "✓ Görsel yüklendi"), [], false, context.durationMs, theme, style, pad);
				}
				const lineCount = text ? text.split("\n").length : 0;
				const trunc = asRecord(details?.truncation);
				const truncTag = trunc?.truncated ? ` ${theme.fg("warning", "(kırpıldı)")}` : "";
				const nonEmptyLines = text.split("\n").map((l) => l.trimEnd()).filter((l) => l.trim().length > 0);
				const previewLines = nonEmptyLines.slice(0, 3).map((l) => theme.fg("dim", `  │ ${clip(l, 100)}`));
				return buildFilledResultCard(
					`${theme.fg("success", `✓ ${lineCount} satır`)}${truncTag}`,
					summarizeTextLines(text, theme, 20),
					expanded,
					context.durationMs,
					theme,
					style,
					pad,
					previewLines,
				);
			}

			if (toolName === "edit") {
				const diff = typeof details?.diff === "string" ? details.diff : "";
				if (!diff) {
					return buildFilledResultCard(theme.fg("success", "✓ Düzenlendi"), [], false, context.durationMs, theme, style, pad);
				}
				const diffLines = diff.split("\n");
				let added = 0;
				let removed = 0;
				const styledDiff: string[] = [];
				const previewLines: string[] = [];
				for (const line of diffLines) {
					const isAdded = line.startsWith("+") && !line.startsWith("+++");
					const isRemoved = line.startsWith("-") && !line.startsWith("---");
					if (isAdded) added += 1;
					else if (isRemoved) removed += 1;
					const color = isAdded ? "success" : isRemoved ? "error" : "dim";
					if (styledDiff.length < 30) {
						styledDiff.push(theme.fg(color, clip(line, 120)));
					}
					if ((isAdded || isRemoved) && previewLines.length < 3) {
						previewLines.push(`  ${theme.fg(color, clip(line, 100))}`);
					}
				}
				if (diffLines.length > 30) styledDiff.push(theme.fg("muted", `... +${diffLines.length - 30} satır`));
				const head = `${theme.fg("success", `+${added}`)} ${theme.fg("dim", "/")} ${theme.fg("error", `-${removed}`)}`;
				return buildFilledResultCard(head, styledDiff, expanded, context.durationMs, theme, style, pad, previewLines);
			}

			const args = asRecord(context.args) ?? {};
			const content = typeof args.content === "string" ? args.content : "";
			const path = typeof args.path === "string" ? clip(args.path, 80) : "";
			const lineCount = content ? content.split("\n").length : 0;
			const writeHead = content
				? `${theme.fg("success", "✓ Yazıldı")} ${theme.fg("dim", `(${lineCount} satır)`)}`
				: theme.fg("success", "✓ Yazıldı");
			const writePreview: string[] = [];
			if (path) {
				writePreview.push(theme.fg("dim", `  ▸ ${path}`));
			}
			if (content) {
				const contentLines = content.split("\n").map((l) => l.trimEnd()).filter((l) => l.trim().length > 0);
				for (const line of contentLines.slice(0, 2)) {
					writePreview.push(theme.fg("dim", `  │ ${clip(line, 100)}`));
				}
			}
			const writeDetails = content ? summarizeTextLines(content, theme, 20) : [];
			return buildFilledResultCard(writeHead, writeDetails, expanded, context.durationMs, theme, style, pad, writePreview);
		},
	};
}
