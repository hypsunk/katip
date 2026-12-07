import type { Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	getCapabilities,
	getImageDimensions,
	Image,
	imageFallback,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";

import { reapplyBgAfterResets } from "./assistant-card.js";
import {
	type CardBgToken,
	type CardRailColor,
	type CardRow,
	createFilledCardComponent,
	formatDuration,
	resolveCardStyle,
} from "./builtin-tool-renderers.js";

type RenderArgs = Record<string, unknown>;
type RenderDetails = Record<string, unknown>;

export const WEB_DOC_TOOL_NAMES = new Set([
	"web_search",
	"fetch_content",
	"get_search_content",
	"source_check",
	"web_enable",
	"document_parse",
	"document_search",
	"document_screenshot",
]);

function clip(value: unknown, max = 88): string {
	const raw = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
	if (!raw) return "";
	return raw.length > max ? `${raw.slice(0, max - 1)}…` : raw;
}

function asRecord(value: unknown): RenderDetails | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as RenderDetails) : undefined;
}

function extractText(result: { content?: { type?: string; text?: string }[] }): string {
	const block = result.content?.find((item) => item?.type === "text" && typeof item.text === "string");
	return block?.text ?? "";
}

type UrlFetchFailure = { url: string; error: string };

function resolveUrlFetchFailures(details: RenderDetails | undefined, text: string): UrlFetchFailure[] {
	const urls = Array.isArray(details?.urls)
		? details.urls.map((u) => (typeof u === "string" ? u.trim() : ""))
		: [];
	const failures: UrlFetchFailure[] = [];
	const push = (url: unknown, error: unknown): void => {
		const reason = typeof error === "string" ? error.trim() : "";
		if (!reason) return;
		failures.push({ url: typeof url === "string" ? url.trim() : "", error: reason });
	};
	const raw = details?.urlErrors;
	if (Array.isArray(raw)) {
		raw.forEach((entry, index) => {
			if (entry === null || entry === undefined) return;
			if (typeof entry === "string") {
				push(urls[index] ?? "", entry);
				return;
			}
			const rec = asRecord(entry);
			if (rec) push(rec.url ?? urls[index] ?? "", rec.error ?? rec.message ?? rec.reason);
		});
	} else if (raw && typeof raw === "object") {
		for (const [url, error] of Object.entries(raw)) push(url, error);
	}
	if (failures.length > 0 || !text.includes(": Error - ")) return failures;
	let inFetchedHeader = false;
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed === "---") break;
		if (/^##\s+Fetched URLs$/i.test(trimmed)) {
			inFetchedHeader = true;
			continue;
		}
		if (inFetchedHeader && /^##\s+/.test(trimmed)) break;
		if (!trimmed.startsWith("- ")) continue;
		const marker = ": Error - ";
		const at = trimmed.indexOf(marker, 2);
		if (at <= 2) continue;
		const url = trimmed.slice(2, at).trim();
		const error = trimmed.slice(at + marker.length).trim();
		if (url && error) failures.push({ url, error });
	}
	return failures;
}

function firstNonEmptyLine(text: string): string | undefined {
	let start = 0;
	while (start <= text.length) {
		const nl = text.indexOf("\n", start);
		const line = nl === -1 ? text.slice(start) : text.slice(start, nl);
		if (line.trim()) return line;
		if (nl === -1) break;
		start = nl + 1;
	}
	return undefined;
}

function isNoisyPreviewLine(line: string, skipProvider = false): boolean {
	const trimmed = line.trim();
	if (!trimmed) return true;
	if (/^(`{3,}|~{3,})/.test(trimmed)) return true;
	if (/^[-=*_]{3,}$/.test(trimmed)) return true;
	if (skipProvider && /^Provider:\s*/i.test(trimmed)) return true;
	return false;
}

function extractCleanPreviewLines(
	text: string,
	maxLines = 3,
	maxChars = 96,
	skipProvider = false,
): string[] {
	const out: string[] = [];
	let start = 0;
	while (start <= text.length && out.length < maxLines) {
		const nl = text.indexOf("\n", start);
		const raw = nl === -1 ? text.slice(start) : text.slice(start, nl);
		if (!isNoisyPreviewLine(raw, skipProvider)) {
			const clipped = clip(raw, maxChars);
			if (clipped) out.push(clipped);
		}
		if (nl === -1) break;
		start = nl + 1;
	}
	return out;
}

function formatPhaseLabel(phase: string): string {
	const normalized = phase.trim().toLowerCase();
	if (normalized === "search" || normalized === "searching") return "Web kaynakları taranıyor...";
	if (normalized === "fetch" || normalized === "fetching") return "Sayfa içeriği getiriliyor...";
	if (normalized === "extract" || normalized === "extracting") return "İçerik ayıklanıyor...";
	return phase;
}

function summarizeLines(text: string, theme: Theme, maxLines = 16): string[] {
	const raw = text.split("\n").map((l) => l.trimEnd()).filter(Boolean);
	const out = raw.slice(0, maxLines).map((l) => theme.fg("dim", clip(l, 120)));
	if (raw.length > maxLines) {
		out.push(theme.fg("muted", `... +${raw.length - maxLines} satır`));
	}
	return out;
}

function countSummarizedLines(text: string, maxLines = 16): number {
	let count = 0;
	let start = 0;
	while (start <= text.length) {
		const nl = text.indexOf("\n", start);
		const line = nl === -1 ? text.slice(start) : text.slice(start, nl);
		if (line.trimEnd()) {
			count += 1;
			if (count > maxLines) return maxLines + 1;
		}
		if (nl === -1) break;
		start = nl + 1;
	}
	return count;
}

function progressBar(progress: number): string {
	const clamped = Math.max(0, Math.min(1, progress));
	const filled = Math.floor(clamped * 10);
	return `[${"█".repeat(filled)}${"░".repeat(10 - filled)}]`;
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
	totalDetailCount?: number,
): Component {
	const nonEmptyDetails = detailLines.filter(Boolean);
	const nonEmptyPreview = (previewLines ?? []).filter(Boolean);
	const detailCount = totalDetailCount ?? nonEmptyDetails.length;
	const dur = formatDuration(durationMs);
	const hint = !expanded && detailCount > 0 ? "Ctrl+O" : "";
	const rightText = [dur, hint].filter(Boolean).join(" · ");
	const rows: CardRow[] = [
		{
			left: head,
			right: rightText ? theme.fg("dim", rightText) : undefined,
		},
	];
	if (expanded) {
		for (const line of nonEmptyDetails) {
			rows.push({ left: `  ${line}` });
		}
	} else if (nonEmptyPreview.length > 0) {
		for (const line of nonEmptyPreview) {
			rows.push({ left: `  ${line}` });
		}
		const hiddenCount = detailCount - nonEmptyPreview.length;
		if (hiddenCount > 0) {
			rows.push({ left: theme.fg("dim", `  … +${hiddenCount} satır daha`) });
		}
	}
	return createFilledCardComponent(rows, {
		theme,
		bgToken: style.bgToken,
		railColor: style.railColor,
		outputPad,
	});
}

function extractQueryList(args: RenderArgs): string[] {
	if (Array.isArray(args.queries)) {
		return args.queries.filter((q): q is string => typeof q === "string" && q.trim().length > 0).map((q) => q.trim());
	}
	if (typeof args.query === "string" && args.query.trim()) {
		return [args.query.trim()];
	}
	return [];
}

function extractUrlList(args: RenderArgs): string[] {
	if (Array.isArray(args.urls)) {
		return args.urls.filter((u): u is string => typeof u === "string" && u.trim().length > 0).map((u) => u.trim());
	}
	if (typeof args.url === "string" && args.url.trim()) {
		return [args.url.trim()];
	}
	return [];
}

function hostnameOf(rawUrl: string): string {
	try {
		return new URL(rawUrl).hostname;
	} catch {
		return clip(rawUrl, 36);
	}
}

function formatShortUrl(rawUrl: string, maxLen = 68): string {
	try {
		const parsed = new URL(rawUrl);
		const path = parsed.pathname === "/" ? "" : parsed.pathname;
		return clip(`${parsed.hostname}${path}`, maxLen);
	} catch {
		return clip(rawUrl, maxLen);
	}
}

function formatCallLeft(toolName: string, args: RenderArgs, theme: Theme): string {
	if (toolName === "web_search") {
		const queries = extractQueryList(args);
		const title = theme.fg("toolTitle", theme.bold("Web Arama"));
		const prov = typeof args.provider === "string" && args.provider.trim() ? theme.fg("dim", ` (${args.provider.trim()})`) : "";
		if (queries.length === 0) return `${title} ${theme.fg("dim", "(sorgu yok)")}${prov}`;
		if (queries.length === 1) return `${title} ${theme.fg("accent", `"${clip(queries[0], 72)}"`)}${prov}`;
		return `${title} ${theme.fg("accent", `${queries.length} sorgu · "${clip(queries[0], 52)}"`)}${prov}`;
	}

	if (toolName === "fetch_content") {
		const urls = extractUrlList(args);
		const title = theme.fg("toolTitle", theme.bold("Web Getir"));
		const mode = typeof args.mode === "string" && args.mode !== "readable" ? theme.fg("dim", ` (${args.mode})`) : "";
		if (urls.length === 0) return `${title} ${theme.fg("dim", "(URL yok)")}${mode}`;
		if (urls.length === 1) return `${title} ${theme.fg("accent", clip(urls[0], 76))}${mode}`;
		const host = hostnameOf(urls[0]!);
		return `${title} ${theme.fg("accent", `${urls.length} URL · ${host}`)}${mode}`;
	}

	if (toolName === "get_search_content") {
		const title = theme.fg("toolTitle", theme.bold("Arama İçeriği"));
		const parts: string[] = [];
		if (typeof args.query === "string" && args.query) parts.push(`"${clip(args.query, 44)}"`);
		else if (args.queryIndex !== undefined) parts.push(`sorgu #${args.queryIndex}`);
		else if (typeof args.url === "string" && args.url) parts.push(clip(args.url, 48));
		else if (args.urlIndex !== undefined) parts.push(`url #${args.urlIndex}`);
		if (args.findText !== undefined) {
			const count = Array.isArray(args.findText) ? args.findText.length : 1;
			parts.push(`ara(${count})`);
		}
		if (args.offset !== undefined) parts.push(`@${args.offset}`);
		const target = parts.join(" · ") || clip(args.responseId, 16);
		return target ? `${title} ${theme.fg("accent", target)}` : title;
	}

	if (toolName === "source_check") {
		const claim = clip(args.claim, 72);
		return `${theme.fg("toolTitle", theme.bold("Kaynak Kontrolü"))} ${claim ? theme.fg("accent", `"${claim}"`) : ""}`.trim();
	}

	if (toolName === "web_enable") {
		return theme.fg("toolTitle", theme.bold("Web Erişimi"));
	}

	if (toolName === "document_parse") {
		return `${theme.fg("toolTitle", theme.bold("Belge Ayrıştır"))} ${theme.fg("accent", clip(args.path, 72))}`;
	}

	if (toolName === "document_search") {
		const phrase = clip(args.phrase, 44);
		const path = clip(args.path, 32);
		const suffix = path ? ` (${path})` : "";
		return `${theme.fg("toolTitle", theme.bold("Belge Arama"))} ${theme.fg("accent", `"${phrase}"${suffix}`)}`;
	}

	if (toolName === "document_screenshot") {
		return `${theme.fg("toolTitle", theme.bold("Belge Görüntüsü"))} ${theme.fg("accent", clip(args.path, 72))}`;
	}

	return theme.fg("toolTitle", theme.bold(toolName));
}

function collectWebSearchIssues(
	curatedQueries: unknown[],
	queryProviders: unknown,
): { issues: string[]; fallbackProvider?: string } {
	const issues: string[] = [];
	const seen = new Set<string>();
	let fallbackProvider: string | undefined;

	const pushIssue = (queryRaw: unknown, errRaw: unknown) => {
		const qLabel = typeof queryRaw === "string" && queryRaw.trim() ? queryRaw.trim() : "sorgu";
		const key = qLabel.toLowerCase();
		if (seen.has(key)) return;
		seen.add(key);
		const errText = typeof errRaw === "string" && errRaw.trim() ? errRaw.trim() : "sonuç dönmedi";
		issues.push(`⚠ "${clip(qLabel, 40)}" — ${clip(errText, 48)}`);
	};

	for (const item of curatedQueries) {
		const cq = asRecord(item);
		if (!cq) continue;
		if (!fallbackProvider && typeof cq.provider === "string" && cq.provider.trim()) {
			fallbackProvider = cq.provider.trim();
		}
		const sources = Array.isArray(cq.sources) ? cq.sources : undefined;
		const count = typeof cq.resultCount === "number" ? cq.resultCount : sources?.length;
		if ((typeof cq.error === "string" && cq.error.trim()) || count === 0) {
			pushIssue(cq.query, cq.error);
		}
	}

	if (Array.isArray(queryProviders)) {
		for (const item of queryProviders) {
			const qp = asRecord(item);
			if (!qp) continue;
			if (!fallbackProvider && typeof qp.provider === "string" && qp.provider.trim()) {
				fallbackProvider = qp.provider.trim();
			}
			const count = typeof qp.resultCount === "number"
				? qp.resultCount
				: typeof qp.count === "number"
					? qp.count
					: undefined;
			if ((typeof qp.error === "string" && qp.error.trim()) || qp.ok === false || count === 0) {
				pushIssue(qp.query ?? qp.provider, qp.error);
			}
		}
	} else {
		const qpMap = asRecord(queryProviders);
		if (qpMap) {
			for (const [qKey, val] of Object.entries(qpMap)) {
				if (typeof val === "string" && !fallbackProvider && val.trim()) {
					fallbackProvider = val.trim();
					continue;
				}
				const rec = asRecord(val);
				if (!rec) continue;
				if (!fallbackProvider && typeof rec.provider === "string" && rec.provider.trim()) {
					fallbackProvider = rec.provider.trim();
				}
				const count = typeof rec.resultCount === "number"
					? rec.resultCount
					: typeof rec.count === "number"
						? rec.count
						: undefined;
				if ((typeof rec.error === "string" && rec.error.trim()) || rec.ok === false || count === 0) {
					pushIssue(qKey, rec.error);
				}
			}
		}
	}

	return { issues, fallbackProvider };
}

function renderWebSearchPartial(details: RenderDetails | undefined, theme: Theme, outputPad: number): Component {
	const phase = typeof details?.phase === "string" ? details.phase : "";
	const curatorUrl = typeof details?.curatorUrl === "string" ? details.curatorUrl : "";
	if (phase === "curator-fallback" || phase === "curating" || phase === "waiting-for-approval" || phase === "generating-summary") {
		const rows: CardRow[] = [
			{
				left: theme.fg(
					"warning",
					phase === "generating-summary"
						? "◔ Özet taslağı hazırlanıyor..."
						: phase === "waiting-for-approval"
							? "◔ Tarayıcıda özet onayı bekleniyor..."
							: "◔ Arama küratörünü tarayıcıda açın",
				),
			},
		];
		if (curatorUrl) rows.push({ left: `  ${theme.fg("accent", curatorUrl)}` });
		return createFilledCardComponent(rows, {
			theme,
			bgToken: "toolPendingBg",
			railColor: "warning",
			outputPad,
		});
	}

	const bar = typeof details?.progress === "number" ? `${progressBar(details.progress)} ` : "";
	const rawQuery = typeof details?.currentQuery === "string" ? details.currentQuery.trim() : "";
	const phaseLabel = phase ? formatPhaseLabel(phase) : "";
	const label = rawQuery
		? (phaseLabel ? `${phaseLabel} "${clip(rawQuery, 44)}"` : clip(rawQuery, 68))
		: clip(phaseLabel, 68) || "Web kaynakları taranıyor...";
	return createFilledCardComponent(
		[{ left: theme.fg("warning", `◔ ${bar}${label}`) }],
		{ theme, bgToken: "toolPendingBg", railColor: "warning", outputPad },
	);
}

function renderWebSearchResult(
	result: { content?: { type?: string; text?: string }[]; isError?: boolean },
	expanded: boolean,
	theme: Theme,
	context: { isError?: boolean; outputPad?: number; durationMs?: number },
): Component {
	const pad = context.outputPad ?? 1;
	const details = asRecord((result as { details?: unknown }).details);
	const text = extractText(result);
	const hasError = Boolean(context.isError || result.isError || details?.error);

	if (hasError) {
		const msg = typeof details?.error === "string" ? details.error : text.split("\n").find((l) => l.trim()) ?? "Arama başarısız oldu";
		const previewLines = extractCleanPreviewLines(text, 2, 96).map((l) => theme.fg("dim", l));
		return buildFilledResultCard(
			theme.fg("error", `✗ ${clip(msg, 96)}`),
			summarizeLines(text, theme, 12),
			expanded,
			context.durationMs,
			theme,
			{ bgToken: "toolErrorBg", railColor: "error" },
			pad,
			previewLines,
		);
	}

	const totalResults = typeof details?.totalResults === "number" ? details.totalResults : 0;
	const queryCount = typeof details?.queryCount === "number" ? details.queryCount : 1;
	const successfulQueries = typeof details?.successfulQueries === "number" ? details.successfulQueries : queryCount;
	const curatedQueries = Array.isArray(details?.curatedQueries) ? details.curatedQueries : [];
	const { issues, fallbackProvider } = collectWebSearchIssues(curatedQueries, details?.queryProviders);
	const providerMatch = fallbackProvider ?? /^Provider:\s*(.+)$/im.exec(text)?.[1]?.trim();

	const qPrefix = queryCount > 1 ? `${successfulQueries}/${queryCount} sorgu · ` : "";
	let summary = theme.fg("success", `✓ ${qPrefix}${totalResults} kaynak`);
	if (providerMatch) summary += theme.fg("dim", ` · ${clip(providerMatch, 24)}`);
	if (details?.fetchId) summary += theme.fg("dim", " (içerik hazır)");

	const detailLines: string[] = [];
	const previewSourceLines: string[] = [];
	if (curatedQueries.length > 0) {
		for (const item of curatedQueries.slice(0, 6)) {
			const cq = asRecord(item);
			if (!cq) continue;
			const dq = clip(cq.query, 56);
			const sources = Array.isArray(cq.sources) ? cq.sources : [];
			detailLines.push(theme.fg("accent", `"${dq}"`) + theme.fg("dim", ` · ${sources.length} kaynak`));
			for (const src of sources.slice(0, 3)) {
				const s = asRecord(src);
				if (!s) continue;
				const dom = typeof s.url === "string" ? hostnameOf(s.url) : "";
				const sourceLine = theme.fg("muted", `▸ ${clip(s.title ?? s.url ?? "Kaynak", 54)}`) + (dom ? theme.fg("dim", ` · ${dom}`) : "");
				detailLines.push(`  ${sourceLine}`);
				if (previewSourceLines.length < 3) {
					previewSourceLines.push(sourceLine);
				}
			}
		}
	}
	const summaryBlock = asRecord(details?.summary);
	if (typeof summaryBlock?.text === "string" && summaryBlock.text.trim()) {
		detailLines.push(...summarizeLines(summaryBlock.text, theme, 10));
	}
	if (detailLines.length === 0) {
		detailLines.push(...summarizeLines(text, theme, 16));
	}

	const previewLines: string[] = issues.slice(0, 2).map((issue) => theme.fg("warning", issue));
	if (totalResults === 0) {
		previewLines.push(
			theme.fg("dim", `· ${providerMatch ? `${clip(providerMatch, 24)} sağlayıcısı` : "Arama motoru"} bu sorguda eşleşen kaynak döndürmedi.`),
		);
	} else if (previewSourceLines.length > 0) {
		previewLines.push(...previewSourceLines);
	} else if (typeof summaryBlock?.text === "string" && summaryBlock.text.trim()) {
		previewLines.push(...extractCleanPreviewLines(summaryBlock.text, 2, 92, true).map((l) => theme.fg("dim", l)));
	} else {
		previewLines.push(...extractCleanPreviewLines(text, 3, 92, true).map((l) => theme.fg("dim", l)));
	}

	if (Array.isArray(details?.fetchUrls) && details.fetchUrls.length > 0) {
		previewLines.push(theme.fg("warning", `◔ ${details.fetchUrls.length} bağlantı arka planda hazırlanıyor`));
	}

	return buildFilledResultCard(
		summary,
		detailLines,
		expanded,
		context.durationMs,
		theme,
		{ bgToken: "toolSuccessBg", railColor: "success" },
		pad,
		previewLines,
	);
}

function renderFetchContentResult(
	result: { content?: { type?: string; text?: string }[]; isError?: boolean },
	expanded: boolean,
	theme: Theme,
	context: { args?: RenderArgs; isError?: boolean; outputPad?: number; durationMs?: number },
): Component {
	const pad = context.outputPad ?? 1;
	const details = asRecord((result as { details?: unknown }).details);
	const text = extractText(result);
	const hasError = Boolean(context.isError || result.isError || details?.error);
	const urlFailures = resolveUrlFetchFailures(details, text);
	const firstUrlFailure = urlFailures[0];
	const failureByUrl = new Map<string, string>();
	for (const failure of urlFailures) {
		if (failure.url && !failureByUrl.has(failure.url)) failureByUrl.set(failure.url, failure.error);
	}

	if (hasError) {
		const detailsError = typeof details?.error === "string" ? details.error.trim() : "";
		const msg =
			detailsError ||
			firstUrlFailure?.error ||
			text.split("\n").map((l) => l.trim()).find(Boolean) ||
			"İçerik alınamadı";
		const urls = Array.isArray(details?.urls)
			? details.urls.filter((u): u is string => typeof u === "string" && u.trim().length > 0)
			: extractUrlList(context.args ?? {});
		const lines: string[] = [];
		const shownUrls = new Set<string>();
		for (const u of urls.slice(0, 6)) {
			shownUrls.add(u.trim());
			const reason = failureByUrl.get(u.trim());
			lines.push(theme.fg("dim", `▸ ${clip(u, 96)}${reason ? ` — ${clip(reason, 72)}` : ""}`));
		}
		for (const failure of urlFailures) {
			if (failure.url && shownUrls.has(failure.url)) continue;
			if (failure.url) shownUrls.add(failure.url);
			lines.push(
				theme.fg(
					"dim",
					failure.url ? `▸ ${clip(failure.url, 72)} — ${clip(failure.error, 96)}` : `▸ ${clip(failure.error, 120)}`,
				),
			);
		}
		lines.push(...summarizeLines(text, theme, 10));
		const diagLines = extractCleanPreviewLines(text, 2, 92).map((l) => theme.fg("dim", l));
		const previewLines: string[] = [];
		const previewUrl = firstUrlFailure?.url || urls[0];
		if (previewUrl) {
			previewLines.push(theme.fg("dim", `▸ ${formatShortUrl(previewUrl, 72)}`));
		}
		const previewReason =
			firstUrlFailure?.error ??
			text.split("\n").map((l) => clip(l, 92)).find((l) => l && !/^#+\s/.test(l));
		if (previewReason) {
			previewLines.push(theme.fg("dim", clip(previewReason, 92)));
		}
		for (const d of diagLines) {
			if (previewLines.length >= 2) break;
			if (previewReason && d.includes(clip(previewReason, 92))) continue;
			previewLines.push(d);
		}
		return buildFilledResultCard(
			theme.fg("error", `✗ ${clip(msg, 96)}`),
			lines,
			expanded,
			context.durationMs,
			theme,
			{ bgToken: "toolErrorBg", railColor: "error" },
			pad,
			previewLines,
		);
	}

	if (details?.urlCount === 1) {
		const title = clip(details.title ?? "İçerik alındı", 62);
		const totalChars = typeof details.totalChars === "number" ? details.totalChars : text.length;
		const imgCount = typeof details.imageCount === "number" ? details.imageCount : details.hasImage ? 1 : 0;
		let head = theme.fg("success", `✓ ${title}`) + theme.fg("dim", ` (${totalChars} karakter)`);
		if (details.truncated) head += ` ${theme.fg("warning", "[kırpıldı]")}`;
		if (imgCount > 0) head += ` ${theme.fg("accent", `[${imgCount} görsel]`)}`;

		const sourceUrl = typeof details.url === "string" && details.url.trim()
			? details.url.trim()
			: extractUrlList(context.args ?? {})[0];
		const previewLines: string[] = [];
		if (sourceUrl) {
			previewLines.push(theme.fg("muted", `▸ Kaynak: ${formatShortUrl(sourceUrl, 72)}`));
		}
		previewLines.push(...extractCleanPreviewLines(text, 3, 96).map((l) => theme.fg("dim", l)));

		return buildFilledResultCard(
			head,
			summarizeLines(text, theme, 16),
			expanded,
			context.durationMs,
			theme,
			{ bgToken: "toolSuccessBg", railColor: "success" },
			pad,
			previewLines,
		);
	}

	if (typeof details?.urlCount === "number") {
		const ok = typeof details.successful === "number" ? details.successful : 0;
		const urlCount = details.urlCount;
		const failed = Math.max(0, urlCount - ok);
		const isFail = ok === 0;
		const style = isFail
			? { bgToken: "toolErrorBg" as const, railColor: "error" as const }
			: { bgToken: "toolSuccessBg" as const, railColor: "success" as const };
		const head = isFail
			? theme.fg("error", `✗ 0/${urlCount} URL`)
			: theme.fg("success", `✓ ${ok}/${urlCount} URL`) + theme.fg("dim", " (içerik saklandı)");
		const urls = Array.isArray(details?.urls)
			? details.urls.filter((u): u is string => typeof u === "string" && u.trim().length > 0)
			: extractUrlList(context.args ?? {});
		const previewLines: string[] = urls.slice(0, 3).map((u) => theme.fg("dim", `▸ ${formatShortUrl(u, 72)}`));
		if (isFail) {
			previewLines.push(theme.fg("error", "✗ Hiçbir bağlantıdan içerik okunamadı — Ctrl+O ile hata ayrıntıları"));
		} else if (ok < urlCount) {
			previewLines.push(
				theme.fg("warning", `⚠ ${failed}/${urlCount} bağlantıdan içerik alınamadı (erişim engeli veya zaman aşımı olabilir)`),
			);
		}
		if (failed > 0 && firstUrlFailure) {
			const reasonPrefix = firstUrlFailure.url ? `${formatShortUrl(firstUrlFailure.url, 56)}: ` : "";
			previewLines.push(theme.fg("dim", `⤷ ${reasonPrefix}${clip(firstUrlFailure.error, 64)}`));
		}
		const detailLines: string[] = [];
		const shownUrls = new Set<string>();
		for (const u of urls.slice(0, 8)) {
			shownUrls.add(u.trim());
			const reason = failed > 0 ? failureByUrl.get(u.trim()) : undefined;
			detailLines.push(theme.fg("dim", `▸ ${clip(u, 96)}${reason ? ` — ${clip(reason, 72)}` : ""}`));
		}
		if (failed > 0) {
			for (const failure of urlFailures) {
				if (failure.url && shownUrls.has(failure.url)) continue;
				if (failure.url) shownUrls.add(failure.url);
				detailLines.push(
					theme.fg(
						"dim",
						failure.url ? `▸ ${clip(failure.url, 72)} — ${clip(failure.error, 96)}` : `▸ ${clip(failure.error, 120)}`,
					),
				);
			}
		}
		detailLines.push(...summarizeLines(text, theme, 10));
		return buildFilledResultCard(head, detailLines, expanded, context.durationMs, theme, style, pad, previewLines);
	}

	const firstLine = clip(text.split("\n").find((l) => l.trim()) ?? "İçerik alındı", 80);
	const previewLines = extractCleanPreviewLines(text, 2, 96).map((l) => theme.fg("dim", l));
	return buildFilledResultCard(
		theme.fg("success", `✓ ${firstLine}`),
		summarizeLines(text, theme, 16),
		expanded,
		context.durationMs,
		theme,
		{ bgToken: "toolSuccessBg", railColor: "success" },
		pad,
		previewLines,
	);
}

type ScreenshotImageBlock = { data: string; mimeType: string };

function extractShotPath(shot: unknown): string {
	const rec = asRecord(shot);
	if (typeof rec?.outputPath === "string" && rec.outputPath.trim()) return rec.outputPath.trim();
	if (typeof rec?.path === "string" && rec.path.trim()) return rec.path.trim();
	if (typeof shot === "string" && shot.trim()) return shot.trim();
	return "";
}

function formatShotBytes(bytes: unknown): string {
	if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatScreenshotLine(shot: unknown, theme: Theme): string {
	const rec = asRecord(shot);
	const pathText = extractShotPath(shot) || (typeof shot === "string" ? shot : JSON.stringify(shot));
	const pageText = typeof rec?.pageNum === "number" && Number.isFinite(rec.pageNum) ? `Sayfa ${rec.pageNum}` : "";
	const sizeText = formatShotBytes(rec?.bytes);
	const meta = [pageText, sizeText].filter(Boolean).join(" · ");
	const suffix = meta ? ` (${meta})` : "";
	return theme.fg("dim", `▸ ${clip(pathText, 68)}${suffix}`);
}

function extractImageBlocks(result: { content?: unknown[] }): ScreenshotImageBlock[] {
	if (!Array.isArray(result.content)) return [];
	const blocks: ScreenshotImageBlock[] = [];
	for (const item of result.content) {
		const rec = asRecord(item);
		if (
			rec?.type === "image" &&
			typeof rec.data === "string" &&
			rec.data.length > 0 &&
			typeof rec.mimeType === "string" &&
			rec.mimeType.length > 0
		) {
			blocks.push({ data: rec.data, mimeType: rec.mimeType });
		}
	}
	return blocks;
}

function renderDocumentScreenshotResult(
	result: { content?: unknown[] },
	details: RenderDetails | undefined,
	text: string,
	expanded: boolean,
	theme: Theme,
	context: { durationMs?: number; outputPad: number; showImages?: boolean },
): Component {
	const pad = context.outputPad;
	const shots = Array.isArray(details?.screenshots) ? details.screenshots : [];
	const warnings = Array.isArray(details?.warnings)
		? details.warnings.filter((w): w is string => typeof w === "string" && w.trim().length > 0)
		: [];
	const imageBlocks = extractImageBlocks(result);
	const canInlineImage =
		context.showImages !== false && process.env.TERM !== "dumb" && Boolean(getCapabilities().images);

	const fallbackLines =
		!canInlineImage && imageBlocks.length > 0
			? imageBlocks.map((img, idx) => {
					const matchedFilename = extractShotPath(shots[idx]) || undefined;
					const dims = getImageDimensions(img.data, img.mimeType) ?? undefined;
					return theme.fg("muted", imageFallback(img.mimeType, dims, matchedFilename));
				})
			: [];

	const detailLines = [
		...shots.slice(0, 8).map((s) => formatScreenshotLine(s, theme)),
		...fallbackLines.slice(0, 4),
		...warnings.map((w) => theme.fg("warning", `⚠ ${clip(w, 92)}`)),
	];
	if (detailLines.length === 0) detailLines.push(...summarizeLines(text, theme, 10));

	const previewLines = [
		...shots.slice(0, 3).map((s) => formatScreenshotLine(s, theme)),
		...fallbackLines.slice(0, 2),
		...warnings.slice(0, 2).map((w) => theme.fg("warning", `⚠ ${clip(w, 92)}`)),
	];
	if (previewLines.length === 0) {
		previewLines.push(...extractCleanPreviewLines(text, 2, 96).map((l) => theme.fg("dim", l)));
	}

	const count = shots.length > 0 ? shots.length : imageBlocks.length;
	const card = buildFilledResultCard(
		theme.fg("success", `✓ ${count} sayfa görüntüsü`),
		detailLines,
		expanded,
		context.durationMs,
		theme,
		{ bgToken: "toolSuccessBg", railColor: "success" },
		pad,
		previewLines,
	);

	if (!canInlineImage || imageBlocks.length === 0) {
		return card;
	}

	const maxImages = expanded ? 4 : 1;
	const maxHeightCells = expanded ? 20 : 14;
	const visibleImages = imageBlocks.slice(0, maxImages);
	const imageTheme = { fallbackColor: (str: string) => theme.fg("muted", str) };
	let cachedWidth: number | undefined;
	let cachedLines: string[] | undefined;

	return {
		invalidate() {
			cachedWidth = undefined;
			cachedLines = undefined;
			card.invalidate();
		},
		render(width: number): string[] {
			if (cachedLines !== undefined && cachedWidth === width) {
				return cachedLines;
			}
			const safeW = Math.max(1, width);
			const maxWidthCells = expanded
				? Math.min(64, Math.max(16, safeW - pad * 2 - 4))
				: Math.min(48, Math.max(16, safeW - pad * 2 - 4));
			const lines = [...card.render(width)];
			for (let i = 0; i < visibleImages.length; i += 1) {
				const img = visibleImages[i]!;
				const matchedFilename = extractShotPath(shots[i]) || undefined;
				const dims = getImageDimensions(img.data, img.mimeType) ?? undefined;
				const imageComp = new Image(
					img.data,
					img.mimeType,
					imageTheme,
					{
						maxWidthCells,
						maxHeightCells,
						filename: matchedFilename,
					},
					dims,
				);
				// Image.render() çıktısı doğrudan ham olarak eklenir; bg/truncate uygulanmaz.
				lines.push(...imageComp.render(safeW));
			}
			cachedWidth = width;
			cachedLines = lines;
			return lines;
		},
	};
}

export function createWebDocToolRenderer(toolName: string): ToolRenderers {
	return {
		renderShell: "self",
		renderCall(args, theme, context) {
			const style = resolveCardStyle(context);
			const right = context.isPartial ? theme.fg("warning", "◔ çalışıyor...") : undefined;
			return createFilledCardComponent(
				[{ left: formatCallLeft(toolName, asRecord(args) ?? {}, theme), right }],
				{ theme, bgToken: style.bgToken, railColor: style.railColor, outputPad: context.outputPad },
			);
		},
		renderResult(result, { expanded, isPartial }, theme, context) {
			const pad = context.outputPad ?? 1;
			const details = asRecord((result as { details?: unknown }).details);
			const text = extractText(result);

			if (isPartial) {
				if (toolName === "web_search") return renderWebSearchPartial(details, theme, pad);
				const bar = typeof details?.progress === "number" ? `${progressBar(details.progress)} ` : "";
				const rawPhase = typeof details?.phase === "string" && details.phase.trim()
					? formatPhaseLabel(details.phase)
					: text.split("\n").find((l) => l.trim());
				const phase = clip(rawPhase, 68) || "çalışıyor...";
				return createFilledCardComponent(
					[{ left: theme.fg("warning", `◔ ${bar}${phase}`) }],
					{ theme, bgToken: "toolPendingBg", railColor: "warning", outputPad: pad },
				);
			}

			if (toolName === "web_search") {
				return renderWebSearchResult(result, expanded, theme, {
					isError: context.isError,
					outputPad: pad,
					durationMs: context.durationMs,
				});
			}

			if (toolName === "fetch_content") {
				return renderFetchContentResult(result, expanded, theme, {
					args: asRecord(context.args),
					isError: context.isError,
					outputPad: pad,
					durationMs: context.durationMs,
				});
			}

			if (context.isError || result.isError || details?.error) {
				const errMsg = typeof details?.error === "string"
					? details.error
					: firstNonEmptyLine(text) ?? "İşlem başarısız oldu";
				const previewLines = expanded ? [] : extractCleanPreviewLines(text, 2, 96).map((l) => theme.fg("dim", l));
				return buildFilledResultCard(
					theme.fg("error", `✗ ${clip(errMsg, 96)}`),
					expanded ? summarizeLines(text, theme, 12) : [],
					expanded,
					context.durationMs,
					theme,
					{ bgToken: "toolErrorBg", railColor: "error" },
					pad,
					previewLines,
					expanded ? undefined : countSummarizedLines(text, 12),
				);
			}

			if (toolName === "get_search_content") {
				let head: string;
				if (typeof details?.matchCount === "number") {
					head = theme.fg("success", `✓ ${clip(details.title ?? details.query ?? "İçerik", 54)}`)
						+ theme.fg("dim", ` (${details.matchCount} eşleşme, ${details.returnedMatches ?? 0} gösterildi)`);
				} else if (typeof details?.query === "string" && details.query) {
					head = theme.fg("success", `✓ "${clip(details.query, 48)}"`)
						+ theme.fg("dim", ` (${details.resultCount ?? 0} sonuç)`);
				} else {
					head = theme.fg("success", `✓ ${clip(details?.title ?? "İçerik", 54)}`)
						+ theme.fg("dim", ` (${details?.contentLength ?? text.length} karakter)`);
				}
				const previewLines = expanded ? [] : extractCleanPreviewLines(text, 3, 96).map((l) => theme.fg("dim", l));
				return buildFilledResultCard(head, expanded ? summarizeLines(text, theme, 16) : [], expanded, context.durationMs, theme, {
					bgToken: "toolSuccessBg",
					railColor: "success",
				}, pad, previewLines, expanded ? undefined : countSummarizedLines(text, 16));
			}

			if (toolName === "document_parse") {
				const pages = typeof details?.pageCount === "number" ? `${details.pageCount} sayfa` : "Belge ayrıştırıldı";
				const shots = typeof details?.screenshotCount === "number" && details.screenshotCount > 0
					? ` · ${details.screenshotCount} görsel`
					: "";
				const fmt = typeof details?.outputFormat === "string" ? ` (${details.outputFormat})` : "";
				const detailLines: string[] = [];
				const previewLines: string[] = [];
				if (typeof details?.outputPath === "string" && details.outputPath.trim()) {
					const outLine = theme.fg("muted", `▸ Çıktı: ${clip(details.outputPath.trim(), 84)}`);
					detailLines.push(outLine);
					previewLines.push(outLine);
				}
				if (expanded) detailLines.push(...summarizeLines(text, theme, 14));
				else previewLines.push(...extractCleanPreviewLines(text, 2, 96).map((l) => theme.fg("dim", l)));
				return buildFilledResultCard(
					theme.fg("success", `✓ ${pages}`) + theme.fg("dim", `${shots}${fmt}`),
					detailLines,
					expanded,
					context.durationMs,
					theme,
					{ bgToken: "toolSuccessBg", railColor: "success" },
					pad,
					previewLines,
					expanded ? undefined : detailLines.length + countSummarizedLines(text, 14),
				);
			}

			if (toolName === "document_search") {
				const hits = Array.isArray(details?.hits) ? details.hits : [];
				const head = hits.length === 0
					? theme.fg("dim", "Eşleşme yok")
					: theme.fg("success", `✓ ${hits.length} eşleşme`);
				const formatHit = (h: unknown): string => {
					const rec = asRecord(h);
					const page = rec?.page !== undefined ? `s.${rec.page} · ` : "";
					return theme.fg("dim", `• ${page}${clip(rec?.snippet ?? rec?.text, 88)}`);
				};
				const detailLines = hits.length > 0
					? hits.slice(0, 10).map(formatHit)
					: summarizeLines(text, theme, 12);
				const previewLines = hits.length > 0
					? hits.slice(0, 3).map(formatHit)
					: [theme.fg("dim", "· Belgede bu ifade için eşleşme bulunamadı")];
				return buildFilledResultCard(head, detailLines, expanded, context.durationMs, theme, {
					bgToken: "toolSuccessBg",
					railColor: "success",
				}, pad, previewLines);
			}

			if (toolName === "document_screenshot") {
				return renderDocumentScreenshotResult(result, details, text, expanded, theme, {
					durationMs: context.durationMs,
					outputPad: pad,
					showImages: context.showImages,
				});
			}

			const defaultLabel = toolName === "web_enable" ? "Web araçları etkinleştirildi" : "Kaynak kontrolü tamamlandı";
			const firstLine = clip(firstNonEmptyLine(text) ?? defaultLabel, 82);
			const previewCount = toolName === "web_enable" ? 2 : 3;
			const previewLines = expanded ? [] : extractCleanPreviewLines(text, previewCount, 96).map((l) => theme.fg("dim", l));
			return buildFilledResultCard(
				theme.fg("success", `✓ ${firstLine}`),
				expanded ? summarizeLines(text, theme, 16) : [],
				expanded,
				context.durationMs,
				theme,
				{ bgToken: "toolSuccessBg", railColor: "success" },
				pad,
				previewLines,
				expanded ? undefined : countSummarizedLines(text, 16),
			);
		},
	};
}

function wrapInnerComponent(
	inner: Component,
	theme: Theme,
	style: { bgToken: CardBgToken; railColor: CardRailColor },
	outputPad: number,
	rightOnFirstRow?: string,
): Component {
	let cachedSafeW = -1;
	let cachedInnerRef: readonly string[] | undefined;
	let cachedInnerSnap: string[] | undefined;
	let cachedLines: string[] | undefined;
	return {
		invalidate() {
			cachedLines = undefined;
			cachedInnerRef = undefined;
			cachedInnerSnap = undefined;
			inner.invalidate?.();
		},
		render(width: number): string[] {
			const safeW = Math.max(6, Math.floor(width));
			const padCount = Math.min(Math.max(0, outputPad), Math.floor((safeW - 4) / 2));
			const outerPad = " ".repeat(padCount);
			const cardW = Math.max(4, safeW - padCount * 2);
			const innerW = Math.max(1, cardW - 3);

			const rawRendered = inner.render(innerW);
			if (cachedLines && cachedSafeW === safeW && cachedInnerRef === rawRendered && cachedInnerSnap && cachedInnerSnap.length === rawRendered.length) {
				let same = true;
				for (let i = 0; i < rawRendered.length; i += 1) {
					if (cachedInnerSnap[i] !== rawRendered[i]) { same = false; break; }
				}
				if (same) return cachedLines;
			}
			let start = 0;
			let end = rawRendered.length;
			while (start < end && visibleWidth(rawRendered[start]!) === 0) start += 1;
			while (end > start && visibleWidth(rawRendered[end - 1]!) === 0) end -= 1;
			if (start >= end) {
				cachedSafeW = safeW; cachedInnerRef = rawRendered; cachedInnerSnap = rawRendered.slice(); cachedLines = [];
				return cachedLines;
			}

			const rail = theme.fg(style.railColor, "▌");
			const bgAnsi = typeof theme.getBgAnsi === "function" ? theme.getBgAnsi(style.bgToken) : "";
			const out = new Array<string>(end - start);
			for (let idx = 0; idx < out.length; idx += 1) {
				const rawLine = rawRendered[start + idx]!;
				if (rawLine.includes("\x1b_G") || rawLine.includes("\x1b]1337;File=")) {
					out[idx] = rawLine;
					continue;
				}
				const rw0 = visibleWidth(rawLine);
				const fittedLeft = rw0 > innerW ? truncateToWidth(rawLine, innerW, "…") : rawLine;
				let content = fittedLeft;
				let contentW = rw0 > innerW ? visibleWidth(fittedLeft) : rw0;
				if (idx === 0 && rightOnFirstRow) {
					const trimmedLeft = fittedLeft.replace(/ +$/, "");
					const rw = visibleWidth(rightOnFirstRow);
					const lw = visibleWidth(trimmedLeft);
					if (lw + rw + 2 <= innerW) {
						content = `${trimmedLeft}${" ".repeat(innerW - lw - rw)}${rightOnFirstRow}`;
						contentW = innerW;
					}
				}
				const padRight = " ".repeat(Math.max(0, innerW - contentW));
				const body = reapplyBgAfterResets(`${rail} ${content}${padRight} `, bgAnsi);
				const line = `${outerPad}${theme.bg(style.bgToken, body)}${outerPad}`;
				out[idx] = visibleWidth(line) > safeW ? truncateToWidth(line, safeW, "") : line;
			}
			cachedSafeW = safeW; cachedInnerRef = rawRendered; cachedInnerSnap = rawRendered.slice(); cachedLines = out;
			return out;
		},
	};
}

export function wrapUpstreamToolRenderer(toolName: string, upstream: ToolRenderers | undefined): ToolRenderers {
	if (upstream?.renderShell === "self") {
		return upstream;
	}
	return {
		renderShell: "self",
		renderCall(args, theme, context) {
			const style = resolveCardStyle(context);
			if (upstream?.renderCall) {
				const inner = upstream.renderCall(args, theme, context);
				const right = context.isPartial ? theme.fg("warning", "◔ çalışıyor...") : undefined;
				return wrapInnerComponent(inner, theme, style, context.outputPad ?? 1, right);
			}
			const rec = asRecord(args) ?? {};
			const primary = clip(rec.query ?? rec.path ?? rec.url ?? rec.command ?? rec.agent ?? rec.task ?? rec.action, 76);
			const head = theme.fg("toolTitle", theme.bold(toolName));
			const left = primary ? `${head} ${theme.fg("accent", primary)}` : head;
			const right = context.isPartial ? theme.fg("warning", "◔ çalışıyor...") : undefined;
			return createFilledCardComponent([{ left, right }], {
				theme,
				bgToken: style.bgToken,
				railColor: style.railColor,
				outputPad: context.outputPad,
			});
		},
		renderResult(result, options, theme, context) {
			const pad = context.outputPad ?? 1;
			const style = resolveCardStyle({ isPartial: options.isPartial, isError: context.isError }, result.isError);
			const dur = !options.isPartial ? formatDuration(context.durationMs) : "";
			const right = dur ? theme.fg("dim", dur) : undefined;
			if (upstream?.renderResult) {
				const inner = upstream.renderResult(result, options, theme, context);
				return wrapInnerComponent(inner, theme, style, pad, right);
			}
			if (options.isPartial) {
				return createFilledCardComponent(
					[{ left: theme.fg("warning", `◔ ${toolName} çalışıyor...`) }],
					{ theme, bgToken: style.bgToken, railColor: style.railColor, outputPad: pad },
				);
			}
			const text = extractText(result);
			const first = clip(firstNonEmptyLine(text) ?? "Tamamlandı", 84);
			const head = context.isError || result.isError ? theme.fg("error", `✗ ${first}`) : theme.fg("success", `✓ ${first}`);
			const previewLines = options.expanded ? [] : extractCleanPreviewLines(text, 2, 96).map((l) => theme.fg("dim", l));
			return buildFilledResultCard(head, options.expanded ? summarizeLines(text, theme, 15) : [], options.expanded, context.durationMs, theme, style, pad, previewLines, options.expanded ? undefined : countSummarizedLines(text, 15));
		},
	};
}
