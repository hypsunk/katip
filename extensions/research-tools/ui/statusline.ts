import { basename } from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

/**
 * KATIP durum çubuğu.
 *
 * Pi'nin varsayılan alt satırı ham `provider/model-id` ve İngilizce düşünme
 * etiketleri basar. Bu modül aynı veriyi KATIP temasıyla, tek satırda ve
 * terminal genişliğine göre kademeli kısaltarak gösterir:
 *
 *   ▌ katip  ⎇ main  │  ↑12.3k ↓4.1k  38%/200k  $0.014   Deepseek v4.1 Flash  ✦ düşünme: yüksek
 */

type StatusTheme = {
	fg(color: string, text: string): string;
};

type FooterDataSource = {
	getGitBranch(): string | null;
	getExtensionStatuses(): ReadonlyMap<string, string>;
	getAvailableProviderCount(): number;
	onBranchChange(callback: () => void): () => void;
};

type StatusModel = { id: string; provider: string; reasoning?: boolean };

type UsageTotals = { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number };

export interface StatusLineData {
	width: number;
	theme: StatusTheme;
	cwd: string;
	model?: StatusModel;
	thinkingLevel?: string;
	branch?: string | null;
	providerCount?: number;
	statuses?: ReadonlyMap<string, string>;
	usage?: UsageTotals;
	context?: { percent: number | null; contextWindow: number };
	embedded?: boolean;
}

// Model kimliklerinde büyük harf kullanılan kısaltmalar.
const MODEL_ACRONYMS: Record<string, string> = {
	gpt: "GPT",
	glm: "GLM",
	llm: "LLM",
	ocr: "OCR",
	tts: "TTS",
	ui: "UI",
	vl: "VL",
	vlm: "VLM",
};
const MODEL_ACRONYM_VALUES = new Set(Object.values(MODEL_ACRONYMS));

const VERSION_TOKEN = /^(?:[vo]\d+(?:\.\d+)*[a-z]?|\d+(?:\.\d+)*[a-z]?)$/;
const SIZE_TOKEN = /^\d+x\d+[a-z]?$/;
const DATE_TOKEN = /^(?:19|20)\d{6}$/;
const BRAND_VERSION_TOKEN = /^[a-z]+\d+$/;

const THINKING_LABELS: Record<string, string> = {
	off: "kapalı",
	minimal: "çok az",
	low: "düşük",
	medium: "orta",
	high: "yüksek",
	xhigh: "çok yüksek",
	max: "maksimum",
};

function sanitize(text: string): string {
	return text.replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim();
}

function capitalize(token: string): string {
	const lower = token.toLowerCase();
	const mapped = MODEL_ACRONYMS[lower];
	if (mapped) return mapped;
	// Zaten karışık yazılmış kimlikleri (`vLLM`) bozma.
	if (token !== lower && token !== token.toUpperCase()) return token;
	return `${lower.charAt(0).toUpperCase()}${lower.slice(1)}`;
}

/**
 * `deepseek-v4.1-flash` → `Deepseek v4.1 Flash`
 * `claude-sonnet-4-5-20250929` → `Claude Sonnet 4.5`
 * `qwen2-5-72b` → `Qwen2.5 72b`
 */
export function formatModelLabel(id: string | undefined): string {
	if (!id) return "";
	const withoutProvider = id.includes("/") ? id.slice(id.lastIndexOf("/") + 1) : id;
	const tokens = withoutProvider.replace(/_/g, "-").split("-").filter(Boolean);
	// Sürüm kimliğinin sonundaki tarih damgası durum çubuğunda gürültü.
	while (tokens.length > 1 && DATE_TOKEN.test(tokens[tokens.length - 1]!)) tokens.pop();
	if (tokens.length >= 3) {
		const last = tokens[tokens.length - 1]!;
		const month = tokens[tokens.length - 2]!;
		const year = tokens[tokens.length - 3]!;
		if (/^(?:19|20)\d{2}$/.test(year) && /^\d{2}$/.test(month) && /^\d{2}$/.test(last)) {
			tokens.splice(tokens.length - 3, 3);
		}
	}

	const words: string[] = [];
	for (const token of tokens) {
		const lower = token.toLowerCase();
		if (VERSION_TOKEN.test(lower) || SIZE_TOKEN.test(lower)) {
			words.push(lower);
			continue;
		}
		words.push(capitalize(token));
	}

	// `4`, `5` → `4.5`; `Qwen2`, `5` → `Qwen2.5`; `GPT`, `5.1` → `GPT-5.1`.
	const acronymValues = MODEL_ACRONYM_VALUES;
	const merged: string[] = [];
	for (const word of words) {
		const previous = merged[merged.length - 1];
		if (previous && acronymValues.has(previous) && /^\d/.test(word)) {
			merged[merged.length - 1] = `${previous}-${word}`;
			continue;
		}
		const continuesVersion =
			previous !== undefined &&
			/^\d$/.test(word) &&
			(/^\d$/.test(previous) || BRAND_VERSION_TOKEN.test(previous.toLowerCase()));
		if (continuesVersion) {
			merged[merged.length - 1] = `${previous}.${word}`;
			continue;
		}
		merged.push(word);
	}
	return sanitize(merged.join(" "));
}

function formatTokens(count: number): string {
	if (!Number.isFinite(count) || count <= 0) return "";
	if (count < 1000) return `${Math.round(count)}`;
	if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
	if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
	return `${Math.round(count / 1_000_000)}M`;
}

function thinkingPresentation(theme: StatusTheme, model: StatusModel | undefined, level: string | undefined) {
	if (!model) return undefined;
	const off = theme.fg("dim", "✧");
	if (!model.reasoning) {
		return {
			full: `${off} ${theme.fg("dim", "düşünme: yok")}`,
			short: `${off} ${theme.fg("dim", "yok")}`,
			icon: off,
		};
	}
	const key = level ?? "off";
	const label = THINKING_LABELS[key] ?? key;
	const on = key !== "off";
	const icon = on ? "✦" : "✧";
	const color = on ? "accent" : "dim";
	return {
		full: `${theme.fg(color, icon)} ${theme.fg(color, `düşünme: ${label}`)}`,
		short: `${theme.fg(color, icon)} ${theme.fg(color, label)}`,
		icon: theme.fg(color, icon),
	};
}

function statsSegments(data: StatusLineData, theme: StatusTheme) {
	const dim = (text: string) => theme.fg("dim", text);
	const usage = data.usage;
	const segments: { text: string; priority: number }[] = [];

	const input = formatTokens(usage?.input ?? 0);
	const output = formatTokens(usage?.output ?? 0);
	const tokens = [input ? `↑${input}` : "", output ? `↓${output}` : ""].filter(Boolean).join(" ");
	if (tokens) segments.push({ text: dim(tokens), priority: 3 });

	const context = data.context;
	if (context && context.contextWindow > 0) {
		const percent = context.percent;
		const shown = percent === null ? "?" : `${percent.toFixed(0)}%`;
		const text = `${shown}/${formatTokens(context.contextWindow)}`;
		const color = percent !== null && percent > 90 ? "error" : percent !== null && percent > 70 ? "warning" : "muted";
		segments.push({ text: theme.fg(color, text), priority: 1 });
	}

	const cost = usage?.cost ?? 0;
	if (cost > 0) segments.push({ text: dim(`$${cost.toFixed(3)}`), priority: 4 });

	const statuses = [...(data.statuses?.values() ?? [])].map(sanitize).filter(Boolean);
	if (statuses.length > 0) segments.push({ text: dim(statuses.join(" · ")), priority: 5 });

	return segments;
}

function joinWithin(segments: { text: string; priority: number }[], budget: number): string {
	if (segments.length === 0 || budget <= 0) return "";
	const included = new Set<number>();
	let used = 0;
	for (const segment of [...segments].sort((a, b) => a.priority - b.priority)) {
		const extra = visibleWidth(segment.text) + (included.size > 0 ? 2 : 0);
		if (used + extra > budget) continue;
		included.add(segments.indexOf(segment));
		used += extra;
	}
	return segments
		.filter((_segment, index) => included.has(index))
		.map((segment) => segment.text)
		.join("  ");
}

export function renderStatusParts(data: StatusLineData): { left: string; right: string } {
	const width = Math.max(1, data.width);
	const theme = data.theme;
	const dim = (text: string) => theme.fg("dim", text);

	const projectName = sanitize(basename(data.cwd || "") || data.cwd || "proje");
	const railPrefix = data.embedded ? "" : `${theme.fg("accent", "▌")} `;

	const modelLabel = formatModelLabel(data.model?.id) || dim("model yok");
	const provider =
		data.providerCount && data.providerCount > 1 && data.model ? `${dim(`(${data.model.provider})`)} ` : "";
	const modelText = `${provider}${theme.fg("text", modelLabel)}`;

	const thinking = thinkingPresentation(theme, data.model, data.thinkingLevel);
	const rightVariants = [
		thinking ? `${modelText}  ${thinking.full}` : modelText,
		thinking ? `${modelText}  ${thinking.short}` : "",
		thinking ? `${modelText}  ${thinking.icon}` : "",
		modelText,
	].filter(Boolean);

	const branchText = data.branch ? `  ${dim(`⎇ ${sanitize(data.branch)}`)}` : "";
	const gap = "  ";
	const separator = `  ${dim("│")}  `;
	const segments = statsSegments(data, theme);

	const fullLeft = `${railPrefix}${theme.fg("accent", projectName)}${branchText}`;
	let left = fullLeft;
	let right = rightVariants[rightVariants.length - 1]!;
	let fits = false;

	for (const variant of rightVariants) {
		const budget = width - visibleWidth(fullLeft) - visibleWidth(gap) - visibleWidth(variant);
		if (budget < 0) continue;
		const stats = joinWithin(segments, budget - visibleWidth(separator));
		left = stats ? `${fullLeft}${separator}${stats}` : fullLeft;
		right = variant;
		fits = true;
		break;
	}

	// Çok dar terminallerde dal/istatistik düşer, proje adı kısalır; model adı korunur.
	if (!fits) {
		const nameBudget = Math.max(4, width - visibleWidth(right) - visibleWidth(gap) - 4);
		left = `${railPrefix}${theme.fg("accent", truncateToWidth(projectName, nameBudget, "…"))}`;
	}

	return { left, right };
}

export function renderStatusLine(data: StatusLineData): string {
	const width = Math.max(1, data.width);
	const { left, right } = renderStatusParts(data);
	const pad = Math.max(2, width - visibleWidth(left) - visibleWidth(right));
	return truncateToWidth(`${left}${" ".repeat(pad)}${right}`, width);
}

type FooterState = {
	requestRender?: () => void;
	model?: StatusModel;
	thinkingLevel?: string;
	footerData?: FooterDataSource;
	embeddedInEditor?: boolean;
	usageReader?: () => UsageTotals;
};

const footerState: FooterState = {};
const subscribedApps = new WeakSet<object>();

export function readStatusPartsForWidth(
	ctx: ExtensionContext,
	theme: StatusTheme,
	width: number,
): { left: string; right: string } {
	const usage = footerState.usageReader ? footerState.usageReader() : undefined;
	const context = typeof ctx.getContextUsage === "function" ? ctx.getContextUsage() : undefined;
	return renderStatusParts({
		width,
		theme,
		cwd: ctx.cwd,
		model: footerState.model ?? toStatusModel(ctx.model),
		thinkingLevel: footerState.thinkingLevel,
		branch: footerState.footerData?.getGitBranch() ?? null,
		providerCount: footerState.footerData?.getAvailableProviderCount(),
		statuses: footerState.footerData?.getExtensionStatuses(),
		usage,
		context,
		embedded: true,
	});
}

export function readStatusLineForWidth(ctx: ExtensionContext, theme: StatusTheme, width: number): string {
	const usage = footerState.usageReader ? footerState.usageReader() : undefined;
	const context = typeof ctx.getContextUsage === "function" ? ctx.getContextUsage() : undefined;
	return renderStatusLine({
		width,
		theme,
		cwd: ctx.cwd,
		model: footerState.model ?? toStatusModel(ctx.model),
		thinkingLevel: footerState.thinkingLevel,
		branch: footerState.footerData?.getGitBranch() ?? null,
		providerCount: footerState.footerData?.getAvailableProviderCount(),
		statuses: footerState.footerData?.getExtensionStatuses(),
		usage,
		context,
	});
}

function toStatusModel(model: ExtensionContext["model"]): StatusModel | undefined {
	return model ? { id: model.id, provider: model.provider, reasoning: model.reasoning } : undefined;
}

function addUsage(totals: UsageTotals, usage: unknown): void {
	if (!usage || typeof usage !== "object") return;
	const record = usage as {
		input?: number;
		output?: number;
		cacheRead?: number;
		cacheWrite?: number;
		cost?: { total?: number };
	};
	totals.input += record.input ?? 0;
	totals.output += record.output ?? 0;
	totals.cacheRead += record.cacheRead ?? 0;
	totals.cacheWrite += record.cacheWrite ?? 0;
	totals.cost += record.cost?.total ?? 0;
}

function installStatusEvents(pi: ExtensionAPI): void {
	if (subscribedApps.has(pi)) return;
	subscribedApps.add(pi);
	pi.on("model_select", (event) => {
		footerState.model = toStatusModel(event.model);
		footerState.thinkingLevel = pi.getThinkingLevel();
		footerState.requestRender?.();
	});
	pi.on("thinking_level_select", (event) => {
		footerState.thinkingLevel = event.level;
		footerState.requestRender?.();
	});
	pi.on("session_info_changed", () => footerState.requestRender?.());
}

export function installKatipStatusLine(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	options?: { embeddedInEditor?: boolean },
): void {
	if (!ctx.hasUI || ctx.mode !== "tui") return;
	if (typeof ctx.ui.setFooter !== "function") return;

	footerState.model = toStatusModel(ctx.model);
	footerState.thinkingLevel = ctx.thinkingLevel ?? pi.getThinkingLevel();
	footerState.embeddedInEditor = Boolean(options?.embeddedInEditor);
	installStatusEvents(pi);

	ctx.ui.setFooter((tui, theme, footerData: FooterDataSource) => {
		const requestRender = () => tui.requestRender();
		footerState.requestRender = requestRender;
		footerState.footerData = footerData;

		type EntryUsageSnap = { ref: unknown; input: number; output: number; cacheRead: number; cacheWrite: number; cost: number };
		const extractEntryUsage = (entry: unknown): unknown => {
			if (!entry || typeof entry !== "object") return undefined;
			const record = entry as { type?: string; usage?: unknown; message?: { usage?: unknown } };
			if (record.type === "usage") return record.usage;
			if (record.type === "message") return record.message?.usage;
			if (record.type === "branch_summary" || record.type === "compaction") return record.usage;
			return undefined;
		};
		const snapshotEntryUsage = (entry: unknown): EntryUsageSnap => {
			const ref = extractEntryUsage(entry);
			const snap: EntryUsageSnap = { ref, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
			addUsage(snap, ref);
			return snap;
		};
		const sameUsageSnap = (entry: unknown, snap: EntryUsageSnap | undefined): boolean => {
			if (!snap) return entry === undefined;
			const cur = snapshotEntryUsage(entry);
			return (
				cur.ref === snap.ref &&
				Object.is(cur.input, snap.input) &&
				Object.is(cur.output, snap.output) &&
				Object.is(cur.cacheRead, snap.cacheRead) &&
				Object.is(cur.cacheWrite, snap.cacheWrite) &&
				Object.is(cur.cost, snap.cost)
			);
		};

		const cache = {
			entryCount: 0,
			firstRef: undefined as unknown,
			lastRef: undefined as unknown,
			lastUsage: undefined as EntryUsageSnap | undefined,
			refs: [] as unknown[],
			leafId: null as string | null,
			totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 } as UsageTotals,
		};

		const accumulateEntry = (totals: UsageTotals, entry: unknown): void => {
			const usage = extractEntryUsage(entry);
			if (usage) addUsage(totals, usage);
		};

		const isPrefixIntact = (entries: readonly unknown[], count: number): boolean => {
			for (let i = 1; i < count - 1; i += 1) {
				if (entries[i] !== cache.refs[i]) return false;
			}
			return true;
		};

		const readUsage = (): UsageTotals => {
			const entries = ctx.sessionManager.getEntries();
			const entryCount = entries.length;
			const leafId = ctx.sessionManager.getLeafId();
			const firstRef = entryCount > 0 ? entries[0] : undefined;
			const lastRef = entryCount > 0 ? entries[entryCount - 1] : undefined;
			if (
				cache.entryCount === entryCount &&
				cache.leafId === leafId &&
				cache.firstRef === firstRef &&
				cache.lastRef === lastRef &&
				sameUsageSnap(lastRef, cache.lastUsage) &&
				isPrefixIntact(entries, entryCount)
			) {
				return { ...cache.totals };
			}
			// Append-only fast path: O(Δ) accumulation after verifying prefix ref identity & unchanged prior tail usage.
			if (
				cache.entryCount > 0 &&
				entryCount > cache.entryCount &&
				firstRef === cache.firstRef &&
				entries[cache.entryCount - 1] === cache.lastRef &&
				sameUsageSnap(entries[cache.entryCount - 1], cache.lastUsage) &&
				isPrefixIntact(entries, cache.entryCount)
			) {
				for (let i = cache.entryCount; i < entryCount; i += 1) {
					accumulateEntry(cache.totals, entries[i]);
					cache.refs.push(entries[i]);
				}
				cache.entryCount = entryCount;
				cache.lastRef = lastRef;
				cache.lastUsage = snapshotEntryUsage(lastRef);
				cache.leafId = leafId;
				return { ...cache.totals };
			}
			const totals: UsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
			const refs = new Array<unknown>(entryCount);
			for (let i = 0; i < entryCount; i += 1) {
				const entry = entries[i];
				refs[i] = entry;
				accumulateEntry(totals, entry);
			}
			cache.entryCount = entryCount;
			cache.firstRef = firstRef;
			cache.lastRef = lastRef;
			cache.lastUsage = entryCount > 0 ? snapshotEntryUsage(lastRef) : undefined;
			cache.refs = refs;
			cache.leafId = leafId;
			cache.totals = totals;
			return { ...totals };
		};
		footerState.usageReader = readUsage;

		const unsubscribeBranch = footerData.onBranchChange(() => tui.requestRender());

		return {
			invalidate() {},
			dispose() {
				unsubscribeBranch();
				if (footerState.requestRender === requestRender) footerState.requestRender = undefined;
				if (footerState.footerData === footerData) footerState.footerData = undefined;
				if (footerState.usageReader === readUsage) footerState.usageReader = undefined;
			},
			render(width: number): string[] {
				if (footerState.embeddedInEditor) return [];
				return [readStatusLineForWidth(ctx, theme, width)];
			},
		};
	});
}
