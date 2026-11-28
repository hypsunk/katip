import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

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

import {
	checkRun,
	readChannelReceipts,
	readRun,
	summarizeChannelReceipts,
} from "../../../scripts/lib/research/index.mjs";

export interface ResearchChannelSummary {
	channels: string[];
	topicChannels: string[];
	web: boolean;
	erroredChannels?: string[];
	blockedChannels?: string[];
	receipts: number;
}

export interface ResearchConsistencyReport {
	ok: boolean;
	problems: string[];
}

export interface ResearchPublishedInfo {
	digest: string;
	files: string[];
}

export interface ResearchRunInspectorItem {
	slug: string;
	file: string;
	kind?: "run" | "thesis";
	workflow: string;
	mode: string | null;
	status: string;
	stage: string;
	next: string;
	activeAttempt: number;
	revision: number;
	completed: string[];
	published: ResearchPublishedInfo | null;
	pendingPublication: boolean;
	statePath: string;
	channelSummary: ResearchChannelSummary | null;
	consistency: ResearchConsistencyReport | null;
	thesisTitle?: string;
	thesisChapterCount?: number;
	thesisAssembled?: boolean;
	thesisStyle?: string | null;
	corrupt?: boolean;
	error?: string;
}

interface RawStateFile {
	slug?: unknown;
	runId?: unknown;
	createdAt?: unknown;
	workflow?: unknown;
	mode?: unknown;
	status?: unknown;
	stage?: unknown;
	next?: unknown;
	activeAttempt?: unknown;
	revision?: unknown;
	completed?: unknown;
	published?: unknown;
	pendingPublication?: unknown;
}

function padLine(content: string, innerWidth: number): string {
	const clipped = visibleWidth(content) > innerWidth ? truncateToWidth(content, innerWidth, "…") : content;
	const gap = Math.max(0, innerWidth - visibleWidth(clipped));
	return `${clipped}${" ".repeat(gap)}`;
}

function asString(value: unknown, fallback: string): string {
	return typeof value === "string" && value.length > 0 ? value : fallback;
}

function asNumber(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asStringArray(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function asPublishedInfo(value: unknown): ResearchPublishedInfo | null {
	if (!value || typeof value !== "object") return null;
	const raw = value as { digest?: unknown; files?: unknown };
	if (typeof raw.digest !== "string") return null;
	return { digest: raw.digest, files: asStringArray(raw.files) };
}

function collectThesisWorkspaceItems(cwd: string): ResearchRunInspectorItem[] {
	const tezRoot = join(cwd, "outputs", ".tez");
	if (!existsSync(tezRoot)) return [];
	let dirs: string[];
	try {
		dirs = readdirSync(tezRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
	} catch {
		return [];
	}
	const out: ResearchRunInspectorItem[] = [];
	for (const dir of dirs) {
		const manifestAbs = join(tezRoot, dir, "tez.json");
		if (!existsSync(manifestAbs)) continue;
		const statePath = `outputs/.tez/${dir}/tez.json`;
		try {
			const data = JSON.parse(readFileSync(manifestAbs, "utf8")) as Record<string, unknown>;
			const slug = asString(data.slug, dir);
			const chapters = Array.isArray(data.chapters) ? data.chapters : [];
			const assembled = existsSync(join(cwd, "outputs", `${slug}-tez.md`)) || existsSync(join(cwd, "outputs", `${slug}.md`));
			out.push({
				slug, file: "tez.json", kind: "thesis", workflow: "tez",
				mode: typeof data.profile === "string" && data.profile ? data.profile : null,
				status: assembled ? "completed" : "active",
				stage: assembled ? "birleştirildi" : "taslak",
				next: assembled ? "docx" : "birlestir",
				activeAttempt: 1, revision: 1, completed: [], published: null, pendingPublication: false,
				statePath, channelSummary: null, consistency: { ok: true, problems: [] },
				thesisTitle: asString(data.title, slug),
				thesisChapterCount: chapters.length,
				thesisAssembled: assembled,
				thesisStyle: typeof data.citationStyle === "string" ? data.citationStyle : null,
			});
		} catch (error) {
			out.push({
				slug: dir, file: "tez.json", kind: "thesis", workflow: "tez", mode: null, status: "corrupt",
				stage: "?", next: "?", activeAttempt: 1, revision: 0, completed: [], published: null,
				pendingPublication: false, statePath, channelSummary: null, consistency: null,
				corrupt: true, error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	return out;
}

export function collectResearchRunItems(cwd: string): ResearchRunInspectorItem[] {
	const items: ResearchRunInspectorItem[] = [];
	const plansDir = join(cwd, "outputs", ".plans");
	let files: string[] = [];
	if (existsSync(plansDir)) {
		try {
			files = readdirSync(plansDir).filter((name) => name.endsWith(".state.json")).sort();
		} catch {
			files = [];
		}
	}

	for (const file of files) {
		const fallbackSlug = file.replace(/\.state\.json$/u, "");
		const statePath = `outputs/.plans/${file}`;
		let parsed: RawStateFile;
		try {
			const rawText = readFileSync(join(plansDir, file), "utf8");
			const data = JSON.parse(rawText);
			if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Geçersiz durum nesnesi");
			parsed = data as RawStateFile;
		} catch (error) {
			items.push({
				slug: fallbackSlug, file, kind: "run", workflow: "?", mode: null, status: "corrupt",
				stage: "?", next: "?", activeAttempt: 1, revision: 0, completed: [], published: null,
				pendingPublication: false, statePath, channelSummary: null, consistency: null,
				corrupt: true, error: error instanceof Error ? error.message : String(error),
			});
			continue;
		}

		const slug = asString(parsed.slug, fallbackSlug);
		let channelSummary: ResearchChannelSummary | null = null;
		try {
			const state = readRun(cwd, slug);
			const receipts = readChannelReceipts({ workspace: cwd, slug: state.slug, runId: state.runId, since: state.createdAt });
			channelSummary = summarizeChannelReceipts(receipts);
		} catch {
			channelSummary = null;
		}

		let consistency: ResearchConsistencyReport | null = null;
		try {
			const report = checkRun({ workspace: cwd, slug });
			consistency = { ok: Boolean(report.ok), problems: Array.isArray(report.problems) ? report.problems.map(String) : [] };
		} catch (error) {
			consistency = { ok: false, problems: [error instanceof Error ? error.message : String(error)] };
		}

		items.push({
			slug, file, kind: "run",
			workflow: asString(parsed.workflow, "?"),
			mode: typeof parsed.mode === "string" && parsed.mode.length > 0 ? parsed.mode : null,
			status: asString(parsed.status, "?"),
			stage: asString(parsed.stage, "?"),
			next: asString(parsed.next, "?"),
			activeAttempt: asNumber(parsed.activeAttempt, 1),
			revision: asNumber(parsed.revision, 0),
			completed: asStringArray(parsed.completed),
			published: asPublishedInfo(parsed.published),
			pendingPublication: Boolean(parsed.pendingPublication),
			statePath, channelSummary, consistency,
		});
	}

	items.push(...collectThesisWorkspaceItems(cwd));
	return items;
}

export function createResearchInspectorComponent(
	initialItems: ResearchRunInspectorItem[],
	tui: TUI,
	theme: Theme,
	keybindings: KeybindingsManager,
	done: (result: string | undefined) => void,
	onRefresh?: () => ResearchRunInspectorItem[],
): Component & Focusable {
	let items = [...initialItems];
	let focusedValue = false;
	let selectedIndex = 0;
	let scrollTop = 0;
	let cachedWidth: number | undefined;
	let cachedLines: string[] | undefined;
	let renderedRowsStart = 2;
	let renderedVisibleIndices: number[] = [];

	const fg = (color: string, text: string): string =>
		typeof theme?.fg === "function" ? theme.fg(color as any, text) : text;
	const bg = (color: string, text: string): string =>
		typeof theme?.bg === "function" ? theme.bg(color as any, text) : text;
	const bold = (text: string): string =>
		typeof theme?.bold === "function" ? theme.bold(text) : text;

	const invalidate = () => {
		cachedWidth = undefined;
		cachedLines = undefined;
	};

	const clampSelection = () => {
		if (items.length === 0) {
			selectedIndex = 0;
			scrollTop = 0;
			return;
		}
		if (selectedIndex >= items.length) selectedIndex = items.length - 1;
		if (selectedIndex < 0) selectedIndex = 0;
	};

	const moveSelection = (delta: number) => {
		if (items.length === 0) return;
		selectedIndex = (selectedIndex + delta + items.length) % items.length;
		invalidate();
		tui.requestRender();
	};

	const refreshItems = () => {
		if (onRefresh) {
			items = [...onRefresh()];
			clampSelection();
		}
		invalidate();
		tui.requestRender();
	};

	const statusBadge = (item: ResearchRunInspectorItem): { raw: string; styled: string } => {
		if (item.corrupt || item.status === "failed" || (item.consistency && !item.consistency.ok)) {
			return { raw: "[!]", styled: fg("error", "[!]") };
		}
		if (item.status === "blocked") return { raw: "[!]", styled: fg("warning", "[!]") };
		if (item.status === "completed" || item.status === "published" || Boolean(item.published)) {
			return { raw: "[✓]", styled: fg("success", "[✓]") };
		}
		return { raw: "[●]", styled: fg("accent", "[●]") };
	};

	const buildDetailLines = (item: ResearchRunInspectorItem | undefined, detailW: number): string[] => {
		if (!item) return [fg("dim", "Kayıtlı araştırma koşusu veya tez çalışma alanı yok.")];

		const clip = (text: string) => truncateToWidth(text, Math.max(4, detailW), "…");
		const lines: string[] = [];
		const title = `${item.slug} · ${item.workflow}${item.mode ? ` (${item.mode})` : ""}`;
		lines.push(fg("accent", bold(clip(title))));

		if (item.corrupt) {
			lines.push(fg("error", clip(`Durum: bozuk JSON (${item.error ?? "okunamadı"})`)));
			lines.push(fg("dim", clip(`Durum dosyası: ${item.statePath}`)));
			return lines;
		}

		if (item.kind === "thesis") {
			if (item.thesisTitle) lines.push(clip(`${fg("dim", "Başlık:")} ${item.thesisTitle}`));
			lines.push(clip(`${fg("dim", "Durum:")} ${item.thesisAssembled ? "birleştirildi" : "taslak"} · ${fg("dim", "Bölüm:")} ${item.thesisChapterCount ?? 0}${item.thesisStyle ? ` · ${fg("dim", "Stil:")} ${item.thesisStyle}` : ""}`));
			lines.push(clip(`${fg("dim", "Manifest:")} ${item.statePath}`));
			lines.push(clip(`${fg("dim", "Hızlı aksiyon:")} /tez · /docx ${item.slug} yok-tez`));
			return lines;
		}

		lines.push(clip(`${fg("dim", "Durum:")} ${item.status} · ${fg("dim", "Aşama:")} ${item.stage} · ${fg("dim", "Sıradaki:")} ${item.next}`));
		lines.push(clip(`${fg("dim", "Attempt:")} ${item.activeAttempt} · ${fg("dim", "Revizyon:")} ${item.revision}`));
		lines.push(clip(`${fg("dim", "Commit edilen aşamalar:")} ${item.completed.length > 0 ? item.completed.join(", ") : "yok"}`));

		if (item.channelSummary) {
			const ch = item.channelSummary;
			lines.push(clip(`${fg("dim", "Kanal Makbuzları:")} ${ch.topicChannels.length} konu kanalı, ${ch.channels.length} toplam kanal, web_search=${ch.web ? "var" : "yok"} (${ch.receipts} makbuz)`));
		} else {
			lines.push(clip(`${fg("dim", "Kanal Makbuzları:")} okunamadı`));
		}

		if (item.consistency) {
			if (item.consistency.ok) {
				lines.push(`${fg("dim", "Tutarlılık (kontrol):")} ${fg("success", "✓ Tüm manifest tutarlı")}`);
			} else {
				lines.push(`${fg("dim", "Tutarlılık (kontrol):")} ${fg("error", `✗ ${item.consistency.problems.length} sorun`)}`);
				for (const problem of item.consistency.problems.slice(0, 3)) {
					lines.push(fg("error", clip(`  - ${problem}`)));
				}
			}
		} else {
			lines.push(clip(`${fg("dim", "Tutarlılık (kontrol):")} kontrol edilemedi`));
		}

		const pubText = item.published
			? `${item.published.digest.slice(0, 19)}… (${item.published.files.length} dosya)`
			: item.pendingPublication
				? "tamamlanmamış yayın niyeti var"
				: "yok";
		lines.push(clip(`${fg("dim", "Yayın:")} ${pubText}`));
		lines.push(clip(`${fg("dim", "Durum dosyası:")} ${item.statePath}`));
		lines.push(clip(`${fg("dim", "Hızlı aksiyon:")} /arastirma kontrol ${item.slug} · /docx ${item.slug}`));
		return lines;
	};

	const renderListRow = (index: number, colWidth: number): string => {
		const item = items[index]!;
		const isSelected = index === selectedIndex;
		const badge = statusBadge(item);
		const prefix = isSelected ? fg("accent", "❯ ") : "  ";
		const labelBudget = Math.max(4, colWidth - 2 - visibleWidth(badge.raw) - 1);
		const labelText = item.kind === "thesis" ? `tez:${item.slug}` : item.slug;
		const clippedSlug = truncateToWidth(labelText, labelBudget, "…");
		const styledSlug = isSelected ? fg("accent", bold(clippedSlug)) : fg("text", clippedSlug);
		const content = `${prefix}${badge.styled} ${styledSlug}`;
		return isSelected ? bg("selectedBg", padLine(content, colWidth)) : padLine(content, colWidth);
	};

	const ensureVisible = (windowSize: number) => {
		if (selectedIndex < scrollTop) scrollTop = Math.max(0, selectedIndex);
		else if (selectedIndex >= scrollTop + windowSize) scrollTop = Math.max(0, selectedIndex - windowSize + 1);
	};

	return {
		get focused(): boolean { return focusedValue; },
		set focused(value: boolean) { focusedValue = value; },
		invalidate,
		render(width: number): string[] {
			const safeW = Math.max(12, Math.floor(width));
			if (cachedLines && cachedWidth === safeW) return cachedLines;

			const innerW = Math.max(4, safeW - 4);
			const border = (s: string) => fg("borderAccent", s);
			const boxRow = (content: string): string => {
				const line = `${border("│")} ${padLine(content, innerW)} ${border("│")}`;
				return visibleWidth(line) > safeW ? truncateToWidth(line, safeW, "") : line;
			};

			const thesisCount = items.filter((item) => item.kind === "thesis").length;
			const runCount = items.length - thesisCount;
			const countTag = thesisCount > 0 ? ` ${runCount} koşu · ${thesisCount} tez ` : ` ${items.length} koşu `;
			const titleText = " ◆ Araştırma Denetçisi ";
			const topFill = Math.max(0, safeW - 2 - visibleWidth(titleText) - visibleWidth(countTag));
			const topBorder = truncateToWidth(
				`${border("╭")}${fg("accent", bold(titleText))}${border("─".repeat(topFill))}${fg("dim", countTag)}${border("╮")}`,
				safeW,
				"",
			);
			const sep = truncateToWidth(`${border("├")}${border("─".repeat(Math.max(0, safeW - 2)))}${border("┤")}`, safeW, "");
			const bottomBorder = truncateToWidth(`${border("╰")}${border("─".repeat(Math.max(0, safeW - 2)))}${border("╯")}`, safeW, "");

			const termRows = tui.terminal?.rows ?? 24;
			const selectedItem = items[selectedIndex];
			const bodyLines: string[] = [];
			renderedVisibleIndices = [];
			renderedRowsStart = 2;

			if (safeW >= 76) {
				const leftW = Math.max(20, Math.floor(innerW * 0.36));
				const rightW = Math.max(20, innerW - leftW - 3);
				const detailLines = buildDetailLines(selectedItem, rightW);
				const maxRows = Math.max(8, Math.min(18, Math.floor(termRows * 0.6)), detailLines.length);
				const listWindow = Math.max(1, maxRows);
				ensureVisible(listWindow);
				const sliceEnd = Math.min(items.length, scrollTop + listWindow);
				const visibleCount = Math.max(sliceEnd - scrollTop, detailLines.length, 1);

				for (let row = 0; row < visibleCount; row++) {
					const itemIdx = scrollTop + row;
					let leftCell: string;
					if (items.length === 0 && row === 0) {
						leftCell = padLine(fg("dim", "Koşu yok"), leftW);
					} else if (itemIdx < sliceEnd) {
						renderedVisibleIndices.push(itemIdx);
						leftCell = renderListRow(itemIdx, leftW);
					} else {
						leftCell = " ".repeat(leftW);
					}
					const rightCell = padLine(detailLines[row] ?? "", rightW);
					bodyLines.push(boxRow(`${leftCell} ${border("│")} ${rightCell}`));
				}
			} else {
				const listWindow = Math.max(3, Math.min(6, items.length || 1));
				ensureVisible(listWindow);
				const sliceEnd = Math.min(items.length, scrollTop + listWindow);

				if (items.length === 0) {
					bodyLines.push(boxRow(fg("dim", "Kayıtlı araştırma koşusu yok.")));
				} else {
					for (let itemIdx = scrollTop; itemIdx < sliceEnd; itemIdx++) {
						renderedVisibleIndices.push(itemIdx);
						bodyLines.push(boxRow(renderListRow(itemIdx, innerW)));
					}
				}
				bodyLines.push(sep);
				const detailLines = buildDetailLines(selectedItem, innerW);
				for (const dLine of detailLines) bodyLines.push(boxRow(dLine));
			}

			const footerHint = fg("dim", "↑↓ Gezin · r Yenile · Enter Seç · Esc Kapat");
			cachedWidth = safeW;
			cachedLines = [topBorder, sep, ...bodyLines, sep, boxRow(footerHint), bottomBorder];
			return cachedLines;
		},
		handleInput(data: string): void {
			if (keybindings.matches(data, "tui.select.cancel") || matchesKey(data, Key.escape)) { done(undefined); return; }
			if (keybindings.matches(data, "tui.select.confirm") || matchesKey(data, Key.enter)) { done(items[selectedIndex]?.slug); return; }
			if (keybindings.matches(data, "tui.select.up") || matchesKey(data, Key.up)) { moveSelection(-1); return; }
			if (keybindings.matches(data, "tui.select.down") || matchesKey(data, Key.down)) { moveSelection(1); return; }
			if (matchesKey(data, Key.pageUp)) { moveSelection(-5); return; }
			if (matchesKey(data, Key.pageDown)) { moveSelection(5); return; }
			if (data === "r" || data === "R") refreshItems();
		},
		handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
			if (event.type === "wheel" && typeof event.wheelDelta === "number") {
				moveSelection(event.wheelDelta > 0 ? 1 : -1);
				return { handled: true };
			}
			if (event.type === "click" && event.button === "left") {
				const listOffset = event.y - renderedRowsStart;
				const targetIndex = listOffset >= 0 ? renderedVisibleIndices[listOffset] : undefined;
				if (targetIndex !== undefined && items[targetIndex]) {
					if (targetIndex === selectedIndex) done(items[targetIndex].slug);
					else { selectedIndex = targetIndex; invalidate(); tui.requestRender(); }
					return { handled: true };
				}
			}
			return undefined;
		},
	};
}

export async function openResearchInspectorOverlay(ctx: ExtensionContext): Promise<string | undefined> {
	const items = collectResearchRunItems(ctx.cwd);
	return ctx.ui.custom<string | undefined>(
		(tui, theme, keybindings, done) =>
			createResearchInspectorComponent(items, tui, theme, keybindings, done, () => collectResearchRunItems(ctx.cwd)),
		{
			overlay: true,
			overlayOptions: { width: "90%", minWidth: 50, maxHeight: "80%", anchor: "center", margin: 1 },
		},
	);
}
