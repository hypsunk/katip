import { resolve } from "node:path";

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

import { thesisStatus } from "../../../scripts/lib/research/thesis-assembler.mjs";
import { openFilePreviewOverlay } from "./file-preview-overlay.js";
import { labelStatusTr } from "./labels-tr.js";

export type ThesisStatusData = ReturnType<typeof thesisStatus>;

export interface ThesisPanelSelection {
	action: "preview" | "assemble" | "docx" | "verify";
	chapterFile?: string;
}

function renderProgressBar(words: number, targetWords: number, width = 12): string {
	const ratio = Math.max(0, Math.min(1, targetWords > 0 ? words / targetWords : words > 0 ? 1 : 0));
	const filled = Math.round(ratio * width);
	return `${"█".repeat(filled)}${"░".repeat(Math.max(0, width - filled))}`;
}

export function createThesisPanelComponent(
	status: ThesisStatusData,
	tui: TUI,
	theme: Theme,
	keybindings: KeybindingsManager,
	done: (result: ThesisPanelSelection | undefined) => void,
): Component & Focusable {
	let selectedIndex = 0;
	let focusedValue = false;
	let cachedWidth: number | undefined;
	let cachedLines: string[] | undefined;

	const fg = (color: string, text: string): string =>
		typeof theme?.fg === "function" ? theme.fg(color as any, text) : text;
	const bg = (color: string, text: string): string =>
		typeof theme?.bg === "function" ? theme.bg(color as any, text) : text;
	const bold = (text: string): string =>
		typeof theme?.bold === "function" ? theme.bold(text) : text;

	const invalidate = () => { cachedWidth = undefined; cachedLines = undefined; };
	const move = (delta: number) => {
		if (status.chapters.length === 0) return;
		selectedIndex = (selectedIndex + delta + status.chapters.length) % status.chapters.length;
		invalidate();
		tui.requestRender();
	};

	return {
		get focused() { return focusedValue; },
		set focused(v: boolean) { focusedValue = v; },
		invalidate,
		render(width: number): string[] {
			const safeW = Math.max(28, Math.floor(width));
			if (cachedLines && cachedWidth === safeW) return cachedLines;

			const innerW = Math.max(12, safeW - 4);
			const border = (s: string) => fg("borderAccent", s);
			const padLine = (content: string): string => {
				const clipped = visibleWidth(content) > innerW ? truncateToWidth(content, innerW, "…") : content;
				return `${clipped}${" ".repeat(Math.max(0, innerW - visibleWidth(clipped)))}`;
			};
			const boxRow = (content: string): string => {
				const line = `${border("│")} ${padLine(content)} ${border("│")}`;
				return visibleWidth(line) > safeW ? truncateToWidth(line, safeW, "") : line;
			};

			const titleText = ` ◆ Tez Paneli: ${status.slug} `;
			const rightTag = ` ${status.chapters.length} bölüm · ${status.totalWords} sözcük `;
			const fill = Math.max(0, safeW - 2 - visibleWidth(titleText) - visibleWidth(rightTag));
			const topBorder = truncateToWidth(`${border("╭")}${fg("accent", bold(titleText))}${border("─".repeat(fill))}${fg("dim", rightTag)}${border("╮")}`, safeW, "");
			const sep = truncateToWidth(`${border("├")}${border("─".repeat(Math.max(0, safeW - 2)))}${border("┤")}`, safeW, "");
			const bottomBorder = truncateToWidth(`${border("╰")}${border("─".repeat(Math.max(0, safeW - 2)))}${border("╯")}`, safeW, "");

			const headerLines = [
				boxRow(`${fg("dim", "Başlık:")} ${fg("text", status.title)}`),
				boxRow(`${fg("dim", "Birleşik çıktı:")} ${status.assembled ? fg("success", `✓ ${status.outputPath}`) : fg("warning", "henüz birleştirilmedi")}`),
			];

			const rows: string[] = [];
			for (let i = 0; i < status.chapters.length; i += 1) {
				const ch = status.chapters[i]!;
				const isSel = i === selectedIndex;
				const prefix = isSel ? fg("accent", "❯ ") : "  ";
				const barColor = ch.wordCount >= 500 ? "success" : ch.wordCount > 0 ? "accent" : "dim";
				const bar = fg(barColor, renderProgressBar(ch.wordCount, 1500, 10));
				const stLabel = fg(ch.exists ? "dim" : "error", ch.exists ? labelStatusTr(ch.status) : "dosya yok");
				const rowText = `${prefix}${bar} ${fg(isSel ? "accent" : "text", ch.file)} ${fg("dim", `(${ch.title})`)} · ${ch.wordCount} sözcük · ${stLabel}`;
				rows.push(boxRow(isSel ? bg("selectedBg", padLine(rowText)) : rowText));
			}

			const footer = fg("dim", "↑↓ Bölüm · Enter Önizle · b Birleştir · w DOCX (--tez) · d Doğrula · Esc");
			cachedWidth = safeW;
			cachedLines = [topBorder, sep, ...headerLines, sep, ...rows, sep, boxRow(footer), bottomBorder];
			return cachedLines;
		},
		handleInput(data: string): void {
			if (keybindings.matches(data, "tui.select.cancel") || matchesKey(data, Key.escape)) { done(undefined); return; }
			if (keybindings.matches(data, "tui.select.up") || matchesKey(data, Key.up)) { move(-1); return; }
			if (keybindings.matches(data, "tui.select.down") || matchesKey(data, Key.down)) { move(1); return; }
			if (keybindings.matches(data, "tui.select.confirm") || matchesKey(data, Key.enter)) {
				const ch = status.chapters[selectedIndex];
				if (ch) done({ action: "preview", chapterFile: ch.file });
				return;
			}
			if (data === "b" || data === "B") { done({ action: "assemble" }); return; }
			if (data === "w" || data === "W") { done({ action: "docx" }); return; }
			if (data === "d" || data === "D") { done({ action: "verify" }); return; }
		},
		handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
			if (event.type === "wheel" && typeof event.wheelDelta === "number") {
				move(event.wheelDelta > 0 ? 1 : -1);
				return { handled: true };
			}
			return undefined;
		},
	};
}

export async function openThesisPanelOverlay(
	ctx: ExtensionContext,
	workspace: string,
	slug: string,
): Promise<void> {
	if (!canUseTuiOverlay(ctx)) return;
	const status = thesisStatus({ workspace, slug });
	const picked = await ctx.ui.custom<ThesisPanelSelection | undefined>(
		(tui, theme, keybindings, done) => createThesisPanelComponent(status, tui, theme, keybindings, done),
		{
			overlay: true,
			overlayOptions: { width: "90%", minWidth: 52, maxHeight: "82%", anchor: "center", margin: 1 },
		},
	);
	if (!picked) return;
	if (picked.action === "preview" && picked.chapterFile) {
		await openFilePreviewOverlay(ctx, resolve(workspace, status.dir, picked.chapterFile), `${slug}/${picked.chapterFile}`);
		return;
	}
	if (picked.action === "assemble") ctx.ui.setEditorText?.(`/tez birlestir ${slug}`);
	else if (picked.action === "docx") ctx.ui.setEditorText?.(`/docx ${slug} --tez`);
	else if (picked.action === "verify") ctx.ui.setEditorText?.(`/tez birlestir ${slug} --dogrula`);
}
