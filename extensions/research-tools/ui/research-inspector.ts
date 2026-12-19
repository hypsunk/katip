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
	summarizeChannelReceipts,
	type ChannelReceipt,
} from "../../../scripts/lib/research/index.mjs";
import { formatAttemptLabel, formatWebSearchLabel, labelStageTr, labelStatusTr } from "./labels-tr.js";
import { wrapSelectionIndex } from "./overlay-picker.js";

export type ResearchInspectorQuickAction = "resume" | "check" | "docx" | "status";

export interface ResearchInspectorSelection {
	kind: "run" | "thesis";
	slug: string;
	quickAction?: ResearchInspectorQuickAction;
}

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

interface LedgerIndex {
	byRunId: Map<string, ChannelReceipt[]>;
	bySlug: Map<string, Array<{ seq: number; entry: ChannelReceipt }>>;
	untagged: Array<{ seq: number; tsMs: number; entry: ChannelReceipt }>;
}

function loadChannelLedgerIndex(cwd: string): LedgerIndex {
	const index: LedgerIndex = { byRunId: new Map(), bySlug: new Map(), untagged: [] };
	const ledgerPath = join(cwd, "outputs", ".drafts", "channel-ledger.jsonl");
	if (!existsSync(ledgerPath)) return index;
	let raw: string;
	try {
		raw = readFileSync(ledgerPath, "utf8");
	} catch {
		return index;
	}
	const lines = raw.split("\n");
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i]!;
		if (!line.trim()) continue;
		let entry: ChannelReceipt;
		try {
			entry = JSON.parse(line) as ChannelReceipt;
		} catch {
			continue;
		}
		if (!entry || typeof entry !== "object") continue;
		if (typeof entry.runId === "string") {
			const bucket = index.byRunId.get(entry.runId);
			if (bucket) bucket.push(entry);
			else index.byRunId.set(entry.runId, [entry]);
		}
		if (typeof entry.run === "string") {
			const bucket = index.bySlug.get(entry.run);
			if (bucket) bucket.push({ seq: i, entry });
			else index.bySlug.set(entry.run, [{ seq: i, entry }]);
		} else if (entry.run == null) {
			const tsMs = typeof entry.ts === "string" ? Date.parse(entry.ts) : Number.NaN;
			if (Number.isFinite(tsMs)) index.untagged.push({ seq: i, tsMs, entry });
		}
	}
	return index;
}

function selectRunReceipts(index: LedgerIndex, slug: string, runId: unknown, since: unknown): ChannelReceipt[] {
	if (typeof runId === "string") return index.byRunId.get(runId) ?? [];
	const bySlug = index.bySlug.get(slug) ?? [];
	const sinceMs = typeof since === "string" ? Date.parse(since) : Number.NaN;
	if (!Number.isFinite(sinceMs) || index.untagged.length === 0) return bySlug.map((r) => r.entry);
	const matchedUntagged = index.untagged.filter((u) => u.tsMs >= sinceMs);
	if (matchedUntagged.length === 0) return bySlug.map((r) => r.entry);
	if (bySlug.length === 0) return matchedUntagged.map((u) => u.entry);
	const merged: ChannelReceipt[] = [];
	let a = 0;
	let b = 0;
	while (a < bySlug.length && b < matchedUntagged.length) {
		if (bySlug[a]!.seq <= matchedUntagged[b]!.seq) merged.push(bySlug[a++]!.entry);
		else merged.push(matchedUntagged[b++]!.entry);
	}
	while (a < bySlug.length) merged.push(bySlug[a++]!.entry);
	while (b < matchedUntagged.length) merged.push(matchedUntagged[b++]!.entry);
	return merged;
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
	const ledgerIndex = files.length > 0 ? loadChannelLedgerIndex(cwd) : null;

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
		let consistency: ResearchConsistencyReport | null = null;
		let validatedState: { slug: string; runId?: unknown; createdAt?: unknown } | null = null;
		try {
			const report = checkRun({ workspace: cwd, slug }) as {
				ok?: unknown;
				problems?: unknown;
				state?: { slug: string; runId?: unknown; createdAt?: unknown } | null;
			};
			consistency = { ok: Boolean(report.ok), problems: Array.isArray(report.problems) ? report.problems.map(String) : [] };
			validatedState = report.state ?? null;
		} catch (error) {
			consistency = { ok: false, problems: [error instanceof Error ? error.message : String(error)] };
		}

		let channelSummary: ResearchChannelSummary | null = null;
		if (validatedState) {
			try {
				const receipts = ledgerIndex
					? selectRunReceipts(ledgerIndex, validatedState.slug, validatedState.runId, validatedState.createdAt)
					: [];
				channelSummary = summarizeChannelReceipts(receipts);
			} catch {
				channelSummary = null;
			}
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

const STAGE_STRIP = ["plan", "evidence", "draft", "verify", "review", "publish"] as const;
const FILTER_MODES = ["all", "active", "completed", "problem", "thesis"] as const;
type FilterMode = (typeof FILTER_MODES)[number];
const FILTER_LABELS: Readonly<Record<FilterMode, string>> = {
	all: "Tümü",
	active: "Etkin",
	completed: "Tamamlandı",
	problem: "Sorunlu",
	thesis: "Tez",
};

function matchesInspectorFilter(item: ResearchRunInspectorItem, mode: FilterMode, query: string): boolean {
	if (mode === "thesis" && item.kind !== "thesis") return false;
	if (mode === "completed" && !(item.status === "completed" || item.status === "published" || Boolean(item.published))) return false;
	if (mode === "problem" && !(item.corrupt || item.status === "blocked" || item.status === "failed" || (item.consistency && !item.consistency.ok))) return false;
	if (mode === "active" && (item.status === "completed" || item.status === "published" || Boolean(item.published))) return false;
	const q = query.trim().toLowerCase();
	if (!q) return true;
	return `${item.slug} ${item.workflow} ${item.mode ?? ""} ${item.status} ${item.thesisTitle ?? ""}`.toLowerCase().includes(q);
}

function createResearchInspectorInternal(
	initialItems: ResearchRunInspectorItem[],
	tui: TUI,
	theme: Theme,
	keybindings: KeybindingsManager,
	done: (result: ResearchInspectorSelection | undefined) => void,
	onRefresh?: () => ResearchRunInspectorItem[],
): Component & Focusable {
	let allItems = [...initialItems];
	let filterMode: FilterMode = "all";
	let searchMode = false;
	let searchQuery = "";
	let items = allItems.slice();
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

	const applyFilters = () => {
		items = allItems.filter((it) => matchesInspectorFilter(it, filterMode, searchQuery));
		clampSelection();
		invalidate();
		tui.requestRender();
	};

	const moveSelection = (delta: number) => {
		if (items.length === 0) {
			selectedIndex = 0;
			return;
		}
		selectedIndex = wrapSelectionIndex(selectedIndex, delta, items.length);
		invalidate();
		tui.requestRender();
	};

	const refreshItems = () => {
		if (onRefresh) {
			allItems = [...onRefresh()];
			applyFilters();
			return;
		}
		invalidate();
		tui.requestRender();
	};

	const selectCurrent = (quickAction?: ResearchInspectorQuickAction) => {
		const item = items[selectedIndex];
		if (!item) {
			done(undefined);
			return;
		}
		done({ kind: item.kind === "thesis" ? "thesis" : "run", slug: item.slug, ...(quickAction ? { quickAction } : {}) });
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

	const renderStageStrip = (item: ResearchRunInspectorItem): string => {
		const doneSet = new Set(item.completed.map((c) => c.split("-")[0] ?? c));
		return STAGE_STRIP.map((st) => {
			const lbl = labelStageTr(st);
			if (item.published || doneSet.has(st)) return fg("success", `✓${lbl}`);
			if (item.stage === st || item.next === st) return fg("accent", bold(`●${lbl}`));
			return fg("dim", `○${lbl}`);
		}).join(fg("dim", " → "));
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
			lines.push(clip(`${fg("dim", "Hızlı:")} [o] /tez durum ${item.slug} · [d] /tez birlestir ${item.slug}`));
			lines.push(clip(`${fg("dim", "DOCX:")} [w] /docx ${item.slug} yok-tez`));
			return lines;
		}

		lines.push(clip(renderStageStrip(item)));
		lines.push(clip(`${fg("dim", "Durum:")} ${labelStatusTr(item.status)} · ${fg("dim", "Aşama:")} ${labelStageTr(item.stage)} · ${fg("dim", "Sıradaki:")} ${labelStageTr(item.next)}`));
		lines.push(clip(`${fg("dim", formatAttemptLabel(item.activeAttempt))} · ${fg("dim", "Revizyon:")} ${item.revision}`));
		lines.push(clip(`${fg("dim", "Tamamlanan aşamalar:")} ${item.completed.length > 0 ? item.completed.join(", ") : "yok"}`));

		if (item.channelSummary) {
			const ch = item.channelSummary;
			lines.push(clip(`${fg("dim", "Kanal Makbuzları:")} ${ch.topicChannels.length} konu, ${ch.channels.length} toplam, ${formatWebSearchLabel(ch.web)} (${ch.receipts} makbuz)`));
			if (ch.erroredChannels && ch.erroredChannels.length > 0) {
				lines.push(fg("error", clip(`  Hatalı kanallar (${ch.erroredChannels.length}): ${ch.erroredChannels.slice(0, 6).join(", ")}`)));
			}
			if (ch.blockedChannels && ch.blockedChannels.length > 0) {
				lines.push(fg("warning", clip(`  Engelli kanallar (${ch.blockedChannels.length}): ${ch.blockedChannels.slice(0, 6).join(", ")}`)));
			}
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
				if (item.consistency.problems.length > 3) {
					lines.push(fg("warning", clip(`  … +${item.consistency.problems.length - 3} sorun daha`)));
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
		lines.push(clip(`${fg("dim", "Kısayol:")} [d] devam · [k] kontrol · [w] DOCX · [o] durum`));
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
			const filterTag = filterMode !== "all" ? ` · [${FILTER_LABELS[filterMode]}]` : "";
			const countTag = thesisCount > 0 ? ` ${runCount} koşu · ${thesisCount} tez${filterTag} ` : ` ${items.length} koşu${filterTag} `;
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
			renderedRowsStart = searchMode || searchQuery ? 3 : 2;

			if (searchMode || searchQuery) {
				bodyLines.push(boxRow(`${fg("accent", "Ara:")} ${fg("text", searchQuery)}${searchMode ? fg("accent", "█") : ""}`));
			}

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

			const footerHint = fg("dim", "↑↓ Gezin · / Ara · f Süzgeç · d/k/w/o Hızlı · r Yenile · Enter · Esc");
			cachedWidth = safeW;
			cachedLines = [topBorder, sep, ...bodyLines, sep, boxRow(footerHint), bottomBorder];
			return cachedLines;
		},
		handleInput(data: string): void {
			if (searchMode) {
				if (matchesKey(data, Key.escape)) { searchMode = false; searchQuery = ""; applyFilters(); return; }
				if (matchesKey(data, Key.enter)) { searchMode = false; invalidate(); tui.requestRender(); return; }
				if (matchesKey(data, Key.backspace) || data === "\x7f" || data === "\b") { searchQuery = searchQuery.slice(0, -1); applyFilters(); return; }
				if (data.length === 1 && data >= " ") { searchQuery += data; applyFilters(); }
				return;
			}
			if (keybindings.matches(data, "tui.select.cancel") || matchesKey(data, Key.escape)) { done(undefined); return; }
			if (keybindings.matches(data, "tui.select.confirm") || matchesKey(data, Key.enter)) { selectCurrent(); return; }
			if (keybindings.matches(data, "tui.select.up") || matchesKey(data, Key.up)) { moveSelection(-1); return; }
			if (keybindings.matches(data, "tui.select.down") || matchesKey(data, Key.down)) { moveSelection(1); return; }
			if (matchesKey(data, Key.pageUp)) { moveSelection(-5); return; }
			if (matchesKey(data, Key.pageDown)) { moveSelection(5); return; }
			if (data === "/") { searchMode = true; invalidate(); tui.requestRender(); return; }
			if (data === "f" || data === "F") {
				filterMode = FILTER_MODES[(FILTER_MODES.indexOf(filterMode) + 1) % FILTER_MODES.length]!;
				applyFilters();
				return;
			}
			if (data === "d" || data === "D") { selectCurrent("resume"); return; }
			if (data === "k" || data === "K") { selectCurrent("check"); return; }
			if (data === "w" || data === "W") { selectCurrent("docx"); return; }
			if (data === "o" || data === "O") { selectCurrent("status"); return; }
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
					if (targetIndex === selectedIndex) selectCurrent();
					else { selectedIndex = targetIndex; invalidate(); tui.requestRender(); }
					return { handled: true };
				}
			}
			return undefined;
		},
	};
}

export function createResearchInspectorComponent(
	initialItems: ResearchRunInspectorItem[],
	tui: TUI,
	theme: Theme,
	keybindings: KeybindingsManager,
	done: (result: string | undefined) => void,
	onRefresh?: () => ResearchRunInspectorItem[],
): Component & Focusable {
	return createResearchInspectorInternal(initialItems, tui, theme, keybindings, (sel) => done(sel?.slug), onRefresh);
}

export async function openResearchInspectorOverlayItem(
	ctx: ExtensionContext,
	preloadedItems?: ResearchRunInspectorItem[],
): Promise<ResearchInspectorSelection | undefined> {
	const items = preloadedItems ?? collectResearchRunItems(ctx.cwd);
	return ctx.ui.custom<ResearchInspectorSelection | undefined>(
		(tui, theme, keybindings, done) =>
			createResearchInspectorInternal(items, tui, theme, keybindings, done, () => collectResearchRunItems(ctx.cwd)),
		{
			overlay: true,
			overlayOptions: { width: "90%", minWidth: 50, maxHeight: "80%", anchor: "center", margin: 1 },
		},
	);
}

export async function openResearchInspectorOverlay(ctx: ExtensionContext): Promise<string | undefined> {
	const sel = await openResearchInspectorOverlayItem(ctx);
	return sel?.slug;
}
