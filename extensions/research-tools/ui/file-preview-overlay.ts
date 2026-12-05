import { closeSync, openSync, readSync } from "node:fs";

import { canUseTuiOverlay } from "./tui-guard.js";

import type { ExtensionContext, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type Focusable,
	Key,
	matchesKey,
	truncateToWidth,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	visibleWidth,
} from "@earendil-works/pi-tui";

const MAX_PREVIEW_BYTES = 256 * 1024;
const PREVIEWABLE_EXTS = new Set([".md", ".txt", ".bib", ".json", ".jsonl", ".csv", ".log", ".tex", ".py", ".html", ".yml", ".yaml"]);

export function isPreviewableFile(path: string): boolean {
	const dot = path.lastIndexOf(".");
	return dot >= 0 && PREVIEWABLE_EXTS.has(path.slice(dot).toLowerCase());
}

export interface FilePreviewOptions {
	title: string;
	filePath: string;
	content: string;
	onCopyPath?: (filePath: string) => void;
}

export function createFilePreviewComponent(
	options: FilePreviewOptions,
	tui: TUI,
	theme: Theme,
	keybindings: KeybindingsManager,
	done: () => void,
): Component & Focusable {
	const rawLines = options.content.replace(/\r\n?/gu, "\n").split("\n");
	let focusedValue = false;
	let scrollTop = 0;
	let searchMode = false;
	let searchQuery = "";
	let matchLines: number[] = [];
	let matchCursor = 0;
	let statusHint = "";
	let cachedWidth: number | undefined;
	let cachedLines: string[] | undefined;

	const fg = (color: string, text: string): string =>
		typeof theme?.fg === "function" ? theme.fg(color as any, text) : text;
	const bold = (text: string): string =>
		typeof theme?.bold === "function" ? theme.bold(text) : text;

	const invalidate = () => {
		cachedWidth = undefined;
		cachedLines = undefined;
	};

	const recomputeMatches = () => {
		matchLines = [];
		matchCursor = 0;
		const needle = searchQuery.trim().toLowerCase();
		if (!needle) return;
		for (let i = 0; i < rawLines.length; i += 1) {
			if (rawLines[i]!.toLowerCase().includes(needle)) matchLines.push(i);
		}
		if (matchLines.length > 0) scrollTop = Math.max(0, matchLines[0]! - 2);
	};

	const pageHeight = () => Math.max(6, Math.min(28, (tui.terminal?.rows ?? 28) - 8));
	const clampScroll = () => {
		const maxTop = Math.max(0, rawLines.length - pageHeight());
		if (scrollTop < 0) scrollTop = 0;
		if (scrollTop > maxTop) scrollTop = maxTop;
	};

	const scrollBy = (delta: number) => {
		scrollTop += delta;
		clampScroll();
		invalidate();
		tui.requestRender();
	};

	return {
		get focused() { return focusedValue; },
		set focused(v: boolean) { focusedValue = v; },
		invalidate,
		render(width: number): string[] {
			const safeW = Math.max(20, Math.floor(width));
			if (cachedLines && cachedWidth === safeW) return cachedLines;

			const innerW = Math.max(8, safeW - 4);
			const border = (s: string) => fg("borderAccent", s);
			const padLine = (content: string): string => {
				const clipped = visibleWidth(content) > innerW ? truncateToWidth(content, innerW, "…") : content;
				return `${clipped}${" ".repeat(Math.max(0, innerW - visibleWidth(clipped)))}`;
			};
			const boxRow = (content: string): string => {
				const line = `${border("│")} ${padLine(content)} ${border("│")}`;
				return visibleWidth(line) > safeW ? truncateToWidth(line, safeW, "") : line;
			};

			const winH = pageHeight();
			clampScroll();
			const slice = rawLines.slice(scrollTop, scrollTop + winH);
			const pct = rawLines.length <= winH ? 100 : Math.round(((scrollTop + winH) / rawLines.length) * 100);
			const titleText = ` ◆ ${truncateToWidth(options.title, Math.max(12, innerW - 22), "…")} `;
			const rightTag = ` ${scrollTop + 1}-${Math.min(rawLines.length, scrollTop + slice.length)}/${rawLines.length} (${pct}%) `;
			const fill = Math.max(0, safeW - 2 - visibleWidth(titleText) - visibleWidth(rightTag));
			const topBorder = truncateToWidth(`${border("╭")}${fg("accent", bold(titleText))}${border("─".repeat(fill))}${fg("dim", rightTag)}${border("╮")}`, safeW, "");
			const sep = truncateToWidth(`${border("├")}${border("─".repeat(Math.max(0, safeW - 2)))}${border("┤")}`, safeW, "");
			const bottomBorder = truncateToWidth(`${border("╰")}${border("─".repeat(Math.max(0, safeW - 2)))}${border("╯")}`, safeW, "");

			const numW = String(rawLines.length).length;
			const matchSet = new Set(matchLines);
			const body: string[] = [];
			for (let i = 0; i < slice.length; i += 1) {
				const lineIdx = scrollTop + i;
				const num = fg(matchSet.has(lineIdx) ? "accent" : "dim", String(lineIdx + 1).padStart(numW, " "));
				const raw = slice[i]!.replace(/\t/g, "  ");
				const textColor = matchSet.has(lineIdx) ? "accent" : raw.startsWith("#") ? "accent" : "text";
				body.push(boxRow(`${num} ${fg("dim", "│")} ${fg(textColor, raw)}`));
			}
			while (body.length < Math.min(winH, 6)) body.push(boxRow(""));

			const searchBar = searchMode
				? `${fg("accent", "/")} ${fg("text", searchQuery)}${fg("accent", "█")}${matchLines.length > 0 ? fg("dim", `  (${matchCursor + 1}/${matchLines.length})`) : searchQuery ? fg("warning", "  (eşleşme yok)") : ""}`
				: statusHint
					? fg("success", statusHint)
					: fg("dim", "↑↓/PgUp/PgDn Kaydır · / Ara · n/N Sonraki · c Yolu Kopyala · Esc Kapat");

			cachedWidth = safeW;
			cachedLines = [topBorder, sep, ...body, sep, boxRow(searchBar), bottomBorder];
			return cachedLines;
		},
		handleInput(data: string): void {
			statusHint = "";
			if (searchMode) {
				if (matchesKey(data, Key.escape)) {
					searchMode = false;
					invalidate();
					tui.requestRender();
					return;
				}
				if (matchesKey(data, Key.enter)) {
					searchMode = false;
					recomputeMatches();
					invalidate();
					tui.requestRender();
					return;
				}
				if (matchesKey(data, Key.backspace) || data === "\x7f" || data === "\b") {
					searchQuery = searchQuery.slice(0, -1);
					recomputeMatches();
					invalidate();
					tui.requestRender();
					return;
				}
				if (data.length === 1 && data >= " ") {
					searchQuery += data;
					recomputeMatches();
					invalidate();
					tui.requestRender();
				}
				return;
			}
			if (keybindings.matches(data, "tui.select.cancel") || matchesKey(data, Key.escape) || data === "q") { done(); return; }
			if (keybindings.matches(data, "tui.select.up") || matchesKey(data, Key.up) || data === "k") { scrollBy(-1); return; }
			if (keybindings.matches(data, "tui.select.down") || matchesKey(data, Key.down) || data === "j") { scrollBy(1); return; }
			if (matchesKey(data, Key.pageUp) || data === "b") { scrollBy(-Math.max(4, pageHeight() - 2)); return; }
			if (matchesKey(data, Key.pageDown) || data === " ") { scrollBy(Math.max(4, pageHeight() - 2)); return; }
			if (matchesKey(data, Key.home) || data === "g") { scrollTop = 0; invalidate(); tui.requestRender(); return; }
			if (matchesKey(data, Key.end) || data === "G") { scrollTop = rawLines.length; clampScroll(); invalidate(); tui.requestRender(); return; }
			if (data === "/") { searchMode = true; invalidate(); tui.requestRender(); return; }
			if (data === "n" && matchLines.length > 0) {
				matchCursor = (matchCursor + 1) % matchLines.length;
				scrollTop = Math.max(0, matchLines[matchCursor]! - 2);
				clampScroll();
				invalidate();
				tui.requestRender();
				return;
			}
			if (data === "N" && matchLines.length > 0) {
				matchCursor = (matchCursor - 1 + matchLines.length) % matchLines.length;
				scrollTop = Math.max(0, matchLines[matchCursor]! - 2);
				clampScroll();
				invalidate();
				tui.requestRender();
				return;
			}
			if (data === "c" || data === "C") {
				options.onCopyPath?.(options.filePath);
				statusHint = `Yol kopyalandı: ${options.filePath}`;
				invalidate();
				tui.requestRender();
			}
		},
		handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
			if (event.type === "wheel" && typeof event.wheelDelta === "number") {
				scrollBy(event.wheelDelta > 0 ? 3 : -3);
				return { handled: true };
			}
			return undefined;
		},
	};
}

export async function openFilePreviewOverlay(
	ctx: ExtensionContext,
	filePath: string,
	displayLabel?: string,
): Promise<boolean> {
	if (!canUseTuiOverlay(ctx)) return false;
	let content: string;
	let fd: number | undefined;
	try {
		fd = openSync(filePath, "r");
		const buf = Buffer.allocUnsafe(MAX_PREVIEW_BYTES + 1);
		let totalRead = 0;
		while (totalRead < buf.length) {
			const n = readSync(fd, buf, totalRead, buf.length - totalRead, totalRead);
			if (n <= 0) break;
			totalRead += n;
		}
		const truncatedByBytes = totalRead > MAX_PREVIEW_BYTES;
		let decodeEnd = truncatedByBytes ? MAX_PREVIEW_BYTES : totalRead;
		if (truncatedByBytes && decodeEnd > 0) {
			let i = decodeEnd - 1;
			while (i >= 0 && i >= decodeEnd - 3 && (buf[i]! & 0xc0) === 0x80) i -= 1;
			if (i >= 0) {
				const lead = buf[i]!;
				const expected = (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 0;
				if (expected > 0 && decodeEnd - i < expected) decodeEnd = i;
			}
		}
		const raw = buf.toString("utf8", 0, decodeEnd);
		content = truncatedByBytes || raw.length > MAX_PREVIEW_BYTES
			? `${raw.slice(0, MAX_PREVIEW_BYTES)}\n\n... [Önizleme ${Math.round(MAX_PREVIEW_BYTES / 1024)} KB sınırında kesildi]`
			: raw;
	} catch (error) {
		ctx.ui.notify(`Dosya okunamadı: ${error instanceof Error ? error.message : String(error)}`, "error");
		return false;
	} finally {
		if (fd !== undefined) {
			try { closeSync(fd); } catch {}
		}
	}
	await ctx.ui.custom<void>(
		(tui, theme, keybindings, done) =>
			createFilePreviewComponent(
				{
					title: displayLabel ?? filePath,
					filePath,
					content,
					onCopyPath: (p) => ctx.ui.setEditorText?.(p),
				},
				tui,
				theme,
				keybindings,
				() => done(undefined),
			),
		{
			overlay: true,
			overlayOptions: { width: "92%", minWidth: 50, maxHeight: "86%", anchor: "center", margin: 1 },
		},
	);
	return true;
}
