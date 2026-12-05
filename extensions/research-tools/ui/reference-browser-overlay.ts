import type { ExtensionContext, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { canUseTuiOverlay } from "./tui-guard.js";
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

import {
	formatReferenceEntry,
	readReferenceLibrary,
	type ReferenceLibraryEntry,
} from "../../../scripts/lib/research/reference-library.mjs";
import { labelStatusTr } from "./labels-tr.js";

const STYLES = ["apa", "vancouver", "isnad", "ieee", "numeric"] as const;
const INTEGRITY_FILTERS = ["all", "clean", "issues", "missing_doi"] as const;
type IntegrityFilter = (typeof INTEGRITY_FILTERS)[number];

const FILTER_NAMES: Readonly<Record<IntegrityFilter, string>> = {
	all: "Tümü",
	clean: "Temiz",
	issues: "Sorunlu",
	missing_doi: "DOI Yok",
};

export interface ReferenceBrowserSelection {
	entry: ReferenceLibraryEntry;
	action: "cite" | "verify" | "inspect";
}

function integrityBadgeOf(entry: ReferenceLibraryEntry): { raw: string; color: string } {
	const val = (entry.integrity ?? "").toLowerCase();
	if (val === "retracted" || val === "not_found" || val === "metadata_mismatch") return { raw: "[!]", color: "error" };
	if (val === "concern" || val === "corrected") return { raw: "[~]", color: "warning" };
	if (val === "verified" || val === "clean") return { raw: "[✓]", color: "success" };
	return { raw: "[·]", color: "dim" };
}

const ISSUE_INTEGRITIES = new Set(["retracted", "not_found", "metadata_mismatch", "concern"]);

interface IndexedRefEntry {
	entry: ReferenceLibraryEntry;
	integrity: string;
	hasDoi: boolean;
	haystack: string;
}

function indexRefEntry(entry: ReferenceLibraryEntry): IndexedRefEntry {
	return {
		entry,
		integrity: (entry.integrity ?? "").toLowerCase(),
		hasDoi: Boolean(entry.doi?.trim()),
		haystack: `${entry.citekey} ${entry.title ?? ""} ${(entry.authors ?? []).join(" ")} ${entry.venue ?? ""} ${entry.year ?? ""} ${entry.doi ?? ""}`.toLowerCase(),
	};
}

function matchesIndexedFilter(item: IndexedRefEntry, filter: IntegrityFilter, q: string): boolean {
	if (filter === "clean" && item.integrity !== "verified" && item.integrity !== "clean") return false;
	if (filter === "issues" && !ISSUE_INTEGRITIES.has(item.integrity)) return false;
	if (filter === "missing_doi" && item.hasDoi) return false;
	return !q || item.haystack.includes(q);
}

export function createReferenceBrowserComponent(
	entries: readonly ReferenceLibraryEntry[],
	tui: TUI,
	theme: Theme,
	keybindings: KeybindingsManager,
	done: (result: ReferenceBrowserSelection | undefined) => void,
): Component & Focusable {
	const indexedEntries = entries.map(indexRefEntry);
	const formattedCache = new WeakMap<ReferenceLibraryEntry, Map<string, string>>();
	let filter: IntegrityFilter = "all";
	let styleIdx = 0;
	let searchMode = false;
	let query = "";
	let filtered = [...entries];
	let selectedIndex = 0;
	let scrollTop = 0;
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
	const recompute = () => {
		const q = query.trim().toLowerCase();
		filtered = indexedEntries.filter((it) => matchesIndexedFilter(it, filter, q)).map((it) => it.entry);
		selectedIndex = Math.max(0, Math.min(selectedIndex, Math.max(0, filtered.length - 1)));
		scrollTop = Math.min(scrollTop, selectedIndex);
		invalidate();
		tui.requestRender();
	};
	const move = (delta: number) => {
		if (filtered.length === 0) return;
		selectedIndex = (selectedIndex + delta + filtered.length) % filtered.length;
		invalidate();
		tui.requestRender();
	};

	return {
		get focused() { return focusedValue; },
		set focused(v: boolean) { focusedValue = v; },
		invalidate,
		render(width: number): string[] {
			const safeW = Math.max(24, Math.floor(width));
			if (cachedLines && cachedWidth === safeW) return cachedLines;

			const innerW = Math.max(10, safeW - 4);
			const border = (s: string) => fg("borderAccent", s);
			const padLine = (content: string, w = innerW): string => {
				const clipped = visibleWidth(content) > w ? truncateToWidth(content, w, "…") : content;
				return `${clipped}${" ".repeat(Math.max(0, w - visibleWidth(clipped)))}`;
			};
			const boxRow = (content: string): string => {
				const line = `${border("│")} ${padLine(content, innerW)} ${border("│")}`;
				return visibleWidth(line) > safeW ? truncateToWidth(line, safeW, "") : line;
			};

			const style = STYLES[styleIdx]!;
			const titleText = " ◆ Kaynak Kütüphanesi Tarayıcısı ";
			const rightTag = ` ${filtered.length}/${entries.length} · [${FILTER_NAMES[filter]}] · ${style.toUpperCase()} `;
			const fill = Math.max(0, safeW - 2 - visibleWidth(titleText) - visibleWidth(rightTag));
			const topBorder = truncateToWidth(`${border("╭")}${fg("accent", bold(titleText))}${border("─".repeat(fill))}${fg("dim", rightTag)}${border("╮")}`, safeW, "");
			const sep = truncateToWidth(`${border("├")}${border("─".repeat(Math.max(0, safeW - 2)))}${border("┤")}`, safeW, "");
			const bottomBorder = truncateToWidth(`${border("╰")}${border("─".repeat(Math.max(0, safeW - 2)))}${border("╯")}`, safeW, "");

			const winH = Math.max(5, Math.min(14, (tui.terminal?.rows ?? 26) - 12));
			if (selectedIndex < scrollTop) scrollTop = selectedIndex;
			else if (selectedIndex >= scrollTop + winH) scrollTop = selectedIndex - winH + 1;

			const body: string[] = [];
			if (searchMode || query) {
				body.push(boxRow(`${fg("accent", "Ara:")} ${fg("text", query)}${searchMode ? fg("accent", "█") : ""}`));
			}
			if (filtered.length === 0) {
				body.push(boxRow(fg("dim", "Eşleşen kaynak bulunamadı.")));
			} else {
				const slice = filtered.slice(scrollTop, scrollTop + winH);
				for (let i = 0; i < slice.length; i += 1) {
					const idx = scrollTop + i;
					const entry = slice[i]!;
					const isSel = idx === selectedIndex;
					const badge = integrityBadgeOf(entry);
					const prefix = isSel ? fg("accent", "❯ ") : "  ";
					const yearTag = entry.year ? ` (${entry.year})` : "";
					const rowText = `${prefix}${fg(badge.color, badge.raw)} ${fg(isSel ? "accent" : "text", `[@${entry.citekey}]`)} ${fg("dim", `${entry.title ?? "(başlıksız)"}${yearTag}`)}`;
					body.push(boxRow(isSel ? bg("selectedBg", padLine(rowText, innerW)) : rowText));
				}
			}

			const current = filtered[selectedIndex];
			const detail: string[] = [];
			if (current) {
				let byStyle = formattedCache.get(current);
				let formatted = byStyle?.get(style);
				if (formatted === undefined) {
					formatted = formatReferenceEntry(current, { style, locale: "tr-TR" });
					if (!byStyle) {
						byStyle = new Map();
						formattedCache.set(current, byStyle);
					}
					byStyle.set(style, formatted);
				}
				detail.push(boxRow(`${fg("dim", "Atıf:")} ${fg("accent", `[@${current.citekey}]`)} · ${fg("dim", "Bütünlük:")} ${labelStatusTr(current.integrity ?? "unverified")}${current.doi ? ` · DOI: ${current.doi}` : ""}`));
				detail.push(boxRow(`${fg("dim", `${style.toUpperCase()}:`)} ${fg("text", formatted)}`));
			}

			const hint = fg("dim", "↑↓ Gezin · / Ara · f Süzgeç · s Stil · Enter [@citekey] · v Doğrula · Esc");
			cachedWidth = safeW;
			cachedLines = [topBorder, sep, ...body, ...(detail.length ? [sep, ...detail] : []), sep, boxRow(hint), bottomBorder];
			return cachedLines;
		},
		handleInput(data: string): void {
			if (searchMode) {
				if (matchesKey(data, Key.escape)) { searchMode = false; query = ""; recompute(); return; }
				if (matchesKey(data, Key.enter)) { searchMode = false; invalidate(); tui.requestRender(); return; }
				if (matchesKey(data, Key.backspace) || data === "\x7f" || data === "\b") { query = query.slice(0, -1); recompute(); return; }
				if (data.length === 1 && data >= " ") { query += data; recompute(); }
				return;
			}
			if (keybindings.matches(data, "tui.select.cancel") || matchesKey(data, Key.escape)) { done(undefined); return; }
			if (keybindings.matches(data, "tui.select.up") || matchesKey(data, Key.up)) { move(-1); return; }
			if (keybindings.matches(data, "tui.select.down") || matchesKey(data, Key.down)) { move(1); return; }
			if (data === "/") { searchMode = true; invalidate(); tui.requestRender(); return; }
			if (data === "f" || data === "F") { filter = INTEGRITY_FILTERS[(INTEGRITY_FILTERS.indexOf(filter) + 1) % INTEGRITY_FILTERS.length]!; recompute(); return; }
			if (data === "s" || data === "S") { styleIdx = (styleIdx + 1) % STYLES.length; invalidate(); tui.requestRender(); return; }
			const entry = filtered[selectedIndex];
			if (!entry) return;
			if (keybindings.matches(data, "tui.select.confirm") || matchesKey(data, Key.enter)) { done({ entry, action: "cite" }); return; }
			if (data === "v" || data === "V") { done({ entry, action: "verify" }); return; }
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

export async function openReferenceBrowserOverlay(
	ctx: ExtensionContext,
	workspace: string,
	libraryPath?: string,
): Promise<ReferenceBrowserSelection | undefined> {
	if (!canUseTuiOverlay(ctx)) return undefined;
	const library = readReferenceLibrary(workspace, libraryPath);
	if (library.entries.length === 0) {
		ctx.ui.notify("Kaynak kütüphanesi boş. /kaynak ice-aktar veya /scrape ile kaynak ekleyin.", "info");
		return undefined;
	}
	return ctx.ui.custom<ReferenceBrowserSelection | undefined>(
		(tui, theme, keybindings, done) => createReferenceBrowserComponent(library.entries, tui, theme, keybindings, done),
		{
			overlay: true,
			overlayOptions: { width: "92%", minWidth: 54, maxHeight: "84%", anchor: "center", margin: 1 },
		},
	);
}
