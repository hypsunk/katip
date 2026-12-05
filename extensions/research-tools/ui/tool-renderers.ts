import type { ExtensionAPI, Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";

import {
	BUILTIN_TOOL_NAMES,
	type CardRow,
	createBuiltinToolRenderer,
	createFilledCardComponent,
	formatDuration,
	resolveCardStyle,
} from "./builtin-tool-renderers.js";
import {
	createWebDocToolRenderer,
	WEB_DOC_TOOL_NAMES,
	wrapUpstreamToolRenderer,
} from "./web-doc-tool-renderers.js";
import { createSubagentToolRenderer, SUBAGENT_TOOL_NAME } from "./subagent-renderer.js";
import { labelVerdictTr } from "./labels-tr.js";
import { buildProgressCardRows, extractToolProgress } from "./tool-progress.js";

type RenderArgs = Record<string, unknown>;
type RenderDetails = Record<string, unknown>;

const TOOL_LABELS: Record<string, string> = {
	katip_kesif_yurut: "Toplu Keşif",
	katip_kimlik_uzlastir: "Kimlik Uzlaştırma",
	katip_kaynak_tara: "Kaynak Tarama",
	katip_science_database_search: "Bilim Veritabanı",
	katip_arastirma: "Araştırma Motoru",
	katip_docx_kaeu: "KAEÜ Tez DOCX",
	katip_docx_yok_tez: "YÖK Tez DOCX",
	katip_docx_dergipark: "DergiPark DOCX",
	katip_kaynak: "Kaynak Kütüphanesi",
	katip_tez: "Tez Çalışma Alanı",
	alpha_search: "alphaXiv Arama",
	alpha_get_paper: "alphaXiv Makale",
	alpha_ask_paper: "alphaXiv Soru",
	alpha_annotate_paper: "alphaXiv Not",
	alpha_list_annotations: "alphaXiv Notlar",
	alpha_read_code: "alphaXiv Kod",
	hf_dataset_info: "HF Veri Kümesi",
	hf_repo_files: "HF Depo Dosyaları",
	hf_repo_read_file: "HF Dosya Okuma",
};

function clip(value: unknown, max = 96): string {
	const raw = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
	if (!raw) return "";
	return raw.length > max ? `${raw.slice(0, max - 1)}…` : raw;
}

function asRecord(value: unknown): RenderDetails | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as RenderDetails) : undefined;
}

function extractResultText(result: { content?: { type?: string; text?: string }[] }): string {
	const block = result.content?.find((item) => item?.type === "text" && typeof item.text === "string");
	return block?.text ?? "";
}

function renderPartialOrError(
	label: string,
	result: { content?: { type?: string; text?: string }[]; details?: unknown; isError?: boolean },
	options: { expanded: boolean; isPartial: boolean },
	theme: Theme,
	context: { isError?: boolean; outputPad?: number; durationMs?: number; state?: Record<string, unknown> },
): Component | undefined {
	const pad = context.outputPad ?? 0;
	const style = resolveCardStyle({ isPartial: options.isPartial, isError: context.isError }, result.isError);
	if (options.isPartial) {
		const progress = extractToolProgress(result.details);
		if (progress) {
			if (context.state && typeof context.state === "object") {
				context.state.hasLiveProgress = true;
			}
			return createFilledCardComponent(
				buildProgressCardRows(progress, theme, { expanded: options.expanded }),
				{ theme, bgToken: style.bgToken, railColor: style.railColor, outputPad: pad },
			);
		}
		const firstLine = clip(extractResultText(result).split("\n").find((l) => l.trim()), 96);
		return createFilledCardComponent(
			[{ left: theme.fg("warning", firstLine ? `◔ ${firstLine}` : `◔ ${label} çalışıyor...`) }],
			{ theme, bgToken: style.bgToken, railColor: style.railColor, outputPad: pad },
		);
	}
	if (context.isError || result.isError) {
		const raw = extractResultText(result) || "Bilinmeyen hata";
		const lines = raw.split("\n").map((line) => line.trimEnd()).filter(Boolean);
		const dur = formatDuration(context.durationMs);
		const hint = !options.expanded && lines.length > 1 ? "Ctrl+O" : "";
		const right = [dur, hint].filter(Boolean).join(" · ");
		const rows: CardRow[] = [
			{
				left: theme.fg("error", `✗ ${clip(lines[0] ?? "Hata", 110)}`),
				right: right ? theme.fg("dim", right) : undefined,
			},
		];
		if (lines.length > 1) {
			const diagnosticLines = options.expanded ? lines.slice(1, 13) : lines.slice(1, 3);
			for (const line of diagnosticLines) {
				rows.push({ left: `  ${theme.fg("dim", clip(line, 120))}` });
			}
		}
		return createFilledCardComponent(rows, {
			theme,
			bgToken: style.bgToken,
			railColor: style.railColor,
			outputPad: pad,
		});
	}
	return undefined;
}

function pickPrimaryArg(toolName: string, args: RenderArgs): string {
	if (toolName === "katip_kesif_yurut") return clip(args.englishQuery ?? args.topic ?? args.slug, 72);
	if (toolName === "katip_kimlik_uzlastir") return clip(args.slug, 64);
	if (toolName === "katip_kaynak_tara") return clip(args.slug ?? args.englishDirect ?? args.turkishDirect, 72);
	if (toolName === "katip_science_database_search") {
		const src = clip(args.source, 24);
		const q = clip(args.query, 64);
		return src && q ? `${src} · ${q}` : src || q;
	}
	if (toolName === "katip_arastirma" || toolName === "katip_kaynak" || toolName === "katip_tez") {
		const op = clip(args.islem ?? args.action, 28);
		const target = clip(args.slug ?? args.documentPath ?? args.inputPath ?? args.sourcePath ?? args.ledgerPath ?? args.style, 48);
		return op && target ? `${op} · ${target}` : op || target;
	}
	if (toolName === "katip_docx_kaeu" || toolName === "katip_docx_yok_tez" || toolName === "katip_docx_dergipark") {
		return clip(args.slug ?? args.profile ?? args.outputPath, 72);
	}
	return clip(args.query ?? args.paper ?? args.dataset ?? args.repo ?? args.claim ?? args.url ?? args.path, 76);
}

function buildCompactResultText(
	summary: string,
	previewLines: string[],
	detailLines: string[],
	expanded: boolean,
	durationMs: number | undefined,
	theme: Theme,
	outputPad = 0,
): Component {
	const dur = formatDuration(durationMs);
	const hint = !expanded && detailLines.length > 0 ? "Ctrl+O" : "";
	const right = [dur, hint].filter(Boolean).join(" · ");
	const rows: CardRow[] = [
		{
			left: summary,
			right: right ? theme.fg("dim", right) : undefined,
		},
	];
	const visibleLines = expanded ? detailLines : previewLines;
	for (const line of visibleLines) {
		if (line) rows.push({ left: `  ${line}` });
	}
	return createFilledCardComponent(rows, {
		theme,
		bgToken: "toolSuccessBg",
		railColor: "success",
		outputPad,
	});
}

function summarizeLines(text: string, theme: Theme, maxLines = 15, skipFirst = false): string[] {
	const raw = text.split("\n").map((line) => line.trimEnd()).filter(Boolean);
	const lines = skipFirst ? raw.slice(1) : raw;
	if (lines.length === 0) return [];
	const out = lines.slice(0, maxLines).map((line) => theme.fg("dim", clip(line, 120)));
	if (lines.length > maxLines) {
		out.push(theme.fg("muted", `... +${lines.length - maxLines} satır`));
	}
	return out;
}

interface NormalizedChannelStat {
	channel: string;
	status: string;
	returned?: number;
	totalCount?: number;
	detail: string;
}

function normalizeChannelStats(channelStats: unknown): NormalizedChannelStat[] {
	if (Array.isArray(channelStats)) {
		return channelStats
			.map((item) => asRecord(item))
			.filter((item): item is RenderDetails => Boolean(item && typeof item.channel === "string"))
			.map((item) => {
				const returned = typeof item.returned === "number" ? item.returned : undefined;
				const totalCount = typeof item.totalCount === "number" ? item.totalCount : undefined;
				const status = typeof item.status === "string"
					? item.status
					: returned !== undefined
						? (returned > 0 ? "ok" : "empty")
						: "n/a";
				const detail = typeof item.detail === "string" ? item.detail.trim() : "";
				return {
					channel: String(item.channel),
					status,
					returned,
					totalCount,
					detail,
				};
			});
	}
	const stats = asRecord(channelStats);
	if (!stats) return [];
	return Object.entries(stats).map(([channel, value]) => {
		if (typeof value === "number") {
			return {
				channel,
				status: value > 0 ? "ok" : "empty",
				returned: value,
				detail: "",
			};
		}
		return {
			channel,
			status: "n/a",
			detail: typeof value === "string" ? value : JSON.stringify(value),
		};
	});
}

export function formatChannelFeedbackRows(
	channelStats: unknown,
	theme: Theme,
): { preview: string[]; expanded: string[] } {
	const items = normalizeChannelStats(channelStats);
	if (items.length === 0) return { preview: [], expanded: [] };

	const okItems = items.filter((item) => item.status === "ok");
	const emptyItems = items.filter((item) => item.status === "empty");
	const blockedItems = items.filter((item) => item.status === "blocked");
	const errorItems = items.filter((item) => item.status === "error");

	const preview: string[] = [];
	if (okItems.length > 0) {
		const chips = okItems
			.slice(0, 6)
			.map((item) => theme.fg("success", `✓ ${item.channel}(${item.returned ?? 0})`));
		if (okItems.length > 6) {
			chips.push(theme.fg("muted", `+${okItems.length - 6} kaynak`));
		}
		preview.push(chips.join("  "));
	}
	if (emptyItems.length > 0) {
		const names = emptyItems.slice(0, 5).map((item) => item.channel).join(", ");
		const extra = emptyItems.length > 5 ? ` +${emptyItems.length - 5}` : "";
		preview.push(theme.fg("muted", `· sonuç dönmedi: ${names}${extra}`));
	}
	if (blockedItems.length > 0) {
		const entries = blockedItems
			.slice(0, 2)
			.map((item) => `${item.channel} (${clip(item.detail, 48) || "erişim engeli"})`)
			.join(", ");
		const extra = blockedItems.length > 2 ? ` +${blockedItems.length - 2}` : "";
		preview.push(theme.fg("warning", `⚠ erişim engeli: ${entries}${extra}`));
	}
	if (errorItems.length > 0) {
		const entries = errorItems
			.slice(0, 2)
			.map((item) => `${item.channel} (${clip(item.detail, 48) || "servis hatası"})`)
			.join(", ");
		const extra = errorItems.length > 2 ? ` +${errorItems.length - 2}` : "";
		preview.push(theme.fg("error", `✗ kaynak hatası: ${entries}${extra}`));
	}

	const expanded: string[] = items.map((item) => {
		const icon = item.status === "ok"
			? theme.fg("success", "✓")
			: item.status === "empty"
				? theme.fg("muted", "·")
				: item.status === "blocked"
					? theme.fg("warning", "⚠")
					: item.status === "error"
						? theme.fg("error", "✗")
						: theme.fg("dim", "○");
		const countPart = item.returned !== undefined
			? item.totalCount !== undefined
				? `${item.returned}/${item.totalCount} kayıt`
				: `${item.returned} kayıt`
			: item.status;
		const detailPart = item.detail ? theme.fg("muted", ` — ${item.detail}`) : "";
		return `${icon} ${theme.fg("dim", `${item.channel}: ${countPart}`)}${detailPart}`;
	});

	return { preview, expanded };
}

function renderDiscoveryResult(details: RenderDetails | undefined, text: string, expanded: boolean, durationMs: number | undefined, theme: Theme, outputPad = 0): Component {
	const unique = typeof details?.uniqueCount === "number" ? details.uniqueCount : undefined;
	const duplicates = typeof details?.duplicates === "number" ? details.duplicates : 0;
	const rawCount = typeof details?.rawCount === "number" ? details.rawCount : undefined;
	const metaParts: string[] = [];
	if (duplicates > 0) metaParts.push(`${duplicates} tekrar elendi`);
	if (rawCount !== undefined) metaParts.push(`${rawCount} ham`);
	const summary = unique !== undefined
		? theme.fg("success", `✓ ${unique} tekil kayıt`) + (metaParts.length > 0 ? theme.fg("dim", ` (${metaParts.join(" · ")})`) : "")
		: theme.fg("success", "✓ Keşif tamamlandı");

	const channelFeedback = formatChannelFeedbackRows(details?.channelStats, theme);
	const inventoryLine = typeof details?.inventoryPath === "string"
		? theme.fg("muted", `▸ Envanter: ${details.inventoryPath}`)
		: undefined;

	const previewLines: string[] = [...channelFeedback.preview];
	if (inventoryLine) previewLines.push(inventoryLine);
	if (previewLines.length === 0) previewLines.push(...summarizeLines(text, theme, 3));

	const detailLines: string[] = [];
	if (inventoryLine) detailLines.push(inventoryLine);
	detailLines.push(...channelFeedback.expanded);
	detailLines.push(...summarizeLines(text, theme, 12));

	return buildCompactResultText(summary, previewLines, detailLines, expanded, durationMs, theme, outputPad);
}

function renderReconcileResult(details: RenderDetails | undefined, text: string, expanded: boolean, durationMs: number | undefined, theme: Theme, outputPad = 0): Component {
	const unique = typeof details?.uniqueCount === "number" ? details.uniqueCount : undefined;
	const records = Array.isArray(details?.records) ? details.records : [];
	let fullTextReady = 0;
	let retractedCount = 0;
	const designCounts = new Map<string, number>();
	for (const rec of records) {
		const r = asRecord(rec);
		if (!r) continue;
		if (typeof r.fullTextUrl === "string" && r.fullTextUrl) fullTextReady += 1;
		if (r.integrity === "retracted") retractedCount += 1;
		if (typeof r.studyDesign === "string" && r.studyDesign) {
			designCounts.set(r.studyDesign, (designCounts.get(r.studyDesign) ?? 0) + 1);
		}
	}
	let summary = unique !== undefined
		? theme.fg("success", `✓ ${unique} kayıt uzlaştırıldı`)
		: theme.fg("success", "✓ Uzlaştırma tamamlandı");
	if (records.length > 0) summary += theme.fg("dim", ` · tam metin ${fullTextReady}/${records.length}`);
	if (retractedCount > 0) summary += ` ${theme.fg("error", `[${retractedCount} geri çekilmiş]`)}`;

	const designSummary = designCounts.size > 0
		? theme.fg("dim", `Tasarım dağılımı: ${[...designCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, v]) => `${k}(${v})`).join(", ")}`)
		: undefined;

	const relevant = new Set(["crossref", "arxiv", "scidb", "unpaywall", "integrity"]);
	const enrichmentStats = Array.isArray(details?.channelStats)
		? (details.channelStats as unknown[]).filter((item) => {
			const rec = asRecord(item);
			return Boolean(rec && typeof rec.channel === "string" && relevant.has(String(rec.channel)));
		})
		: details?.channelStats;
	const useEnrichment = Array.isArray(enrichmentStats) && enrichmentStats.length > 0;
	const fullFeedback = formatChannelFeedbackRows(details?.channelStats, theme);
	const previewFeedback = useEnrichment ? formatChannelFeedbackRows(enrichmentStats, theme) : fullFeedback;

	const formatRecordLine = (rec: unknown): string | undefined => {
		const r = asRecord(rec);
		if (!r) return undefined;
		const title = clip(r.title, 72) || "(başlıksız)";
		const id = clip(r.doi ?? r.arxivId ?? r.id, 32);
		const tag = r.integrity === "retracted" ? ` ${theme.fg("error", "[GERİ ÇEKİLMİŞ]")}` : "";
		return `${theme.fg("dim", id ? `• ${title} (${id})` : `• ${title}`)}${tag}`;
	};

	const previewLines: string[] = [...previewFeedback.preview];
	if (designSummary) previewLines.push(designSummary);
	for (const rec of records.slice(0, 2)) {
		const line = formatRecordLine(rec);
		if (line) previewLines.push(line);
	}
	if (records.length > 2) {
		previewLines.push(theme.fg("muted", `… +${records.length - 2} kayıt daha`));
	}
	if (previewLines.length === 0) previewLines.push(...summarizeLines(text, theme, 3));

	const detailLines: string[] = [];
	if (typeof details?.inventoryPath === "string") {
		detailLines.push(theme.fg("muted", `▸ Envanter: ${details.inventoryPath}`));
	}
	if (designSummary) detailLines.push(designSummary);
	detailLines.push(...fullFeedback.expanded);
	for (const rec of records.slice(0, 12)) {
		const line = formatRecordLine(rec);
		if (line) detailLines.push(line);
	}
	if (records.length > 12) {
		detailLines.push(theme.fg("muted", `… +${records.length - 12} kayıt daha`));
	}
	if (detailLines.length === 0) detailLines.push(...summarizeLines(text, theme, 10));

	return buildCompactResultText(summary, previewLines, detailLines, expanded, durationMs, theme, outputPad);
}

function renderScrapeResult(details: RenderDetails | undefined, text: string, expanded: boolean, durationMs: number | undefined, theme: Theme, outputPad = 0): Component {
	const count = typeof details?.recordCount === "number" ? details.recordCount : undefined;
	const report = typeof details?.reportPath === "string" ? details.reportPath : "";
	const doiStats = asRecord(details?.doiStats);
	const resolvedDois = typeof doiStats?.resolved === "number" ? doiStats.resolved : undefined;
	const unresolvedDois = typeof doiStats?.unresolved === "number" ? doiStats.unresolved : undefined;
	const integritySum = asRecord(details?.integritySummary);
	const retracted = typeof integritySum?.retracted === "number" ? integritySum.retracted : 0;
	let summary = theme.fg("success", `✓ ${count ?? "?"} kayıt`) + (report ? theme.fg("dim", ` · ${report}`) : "");
	if (retracted > 0) summary += ` ${theme.fg("error", `[${retracted} geri çekilmiş]`)}`;

	const artifactBadges: string[] = [];
	if (typeof details?.reportPath === "string") artifactBadges.push("rapor");
	if (typeof details?.provenancePath === "string") artifactBadges.push("kaynak kökeni");
	if (typeof details?.bibPath === "string") artifactBadges.push(".bib");
	if (typeof details?.jsonPath === "string") artifactBadges.push(".json");
	if (typeof details?.csvPath === "string") artifactBadges.push(".csv");
	if (resolvedDois !== undefined) {
		artifactBadges.push(`DOI ${resolvedDois}${unresolvedDois ? `/${resolvedDois + unresolvedDois}` : ""}`);
	}
	if (typeof details?.librarySaved === "number" && details.librarySaved > 0) {
		artifactBadges.push(`kütüphane +${details.librarySaved}`);
	}

	const channelFeedback = formatChannelFeedbackRows(details?.channelStats, theme);
	const previewLines: string[] = [];
	if (artifactBadges.length > 0) {
		previewLines.push(artifactBadges.map((b) => theme.fg("accent", `[${b}]`)).join(" "));
	}
	previewLines.push(...channelFeedback.preview);
	if (typeof details?.provenancePath === "string") {
		previewLines.push(theme.fg("muted", `▸ Kaynak kökeni: ${details.provenancePath}`));
	}
	if (previewLines.length < 2) {
		const topTextLines = text.split("\n").map((line) => line.trimEnd()).filter(Boolean).slice(0, 2);
		for (const line of topTextLines) previewLines.push(theme.fg("dim", clip(line, 110)));
	}

	const detailLines: string[] = [];
	const pathEntries: Array<[string, unknown]> = [
		["Rapor", details?.reportPath],
		["Kaynak kökeni", details?.provenancePath],
		["BibTeX", details?.bibPath],
		["CSL-JSON", details?.jsonPath],
		["CSV", details?.csvPath],
	];
	for (const [k, v] of pathEntries) {
		if (typeof v === "string") detailLines.push(theme.fg("muted", `▸ ${k}: ${v}`));
	}
	detailLines.push(...channelFeedback.expanded);
	detailLines.push(...summarizeLines(text, theme, 12));

	return buildCompactResultText(summary, previewLines, detailLines, expanded, durationMs, theme, outputPad);
}

function renderScienceDbResult(
	args: RenderArgs,
	details: RenderDetails | undefined,
	text: string,
	expanded: boolean,
	durationMs: number | undefined,
	theme: Theme,
	outputPad = 0,
): Component {
	const parsed = asRecord(details) ?? (() => {
		try { return asRecord(JSON.parse(text)); } catch { return undefined; }
	})();
	const source = clip(parsed?.source ?? args.source, 24) || "veritabanı";
	const results = Array.isArray(parsed?.results) ? parsed.results : [];
	const returned = typeof parsed?.returned === "number" ? parsed.returned : results.length;
	const totalCount = typeof parsed?.totalCount === "number" ? parsed.totalCount : undefined;
	const retractedCount = results.filter((item) => {
		const r = asRecord(item);
		return r?.isRetracted === true || r?.status === "retracted";
	}).length;

	const isBlocked = parsed?.blocked === true || parsed?.status === "blocked";
	let summary = isBlocked
		? theme.fg("warning", `⚠ ${source} · erişim engeli`)
		: theme.fg("success", `✓ ${source} · ${returned} sonuç`);
	if (!isBlocked && totalCount !== undefined) summary += theme.fg("dim", ` (${totalCount} toplam)`);
	if (retractedCount > 0) summary += ` ${theme.fg("error", `[${retractedCount} geri çekilmiş]`)}`;

	const formatPaperLine = (item: unknown): string | undefined => {
		const r = asRecord(item);
		if (!r) return undefined;
		const title = clip(r.title ?? r.name, 74) || "(kayıt)";
		const year = r.year ? ` (${r.year})` : "";
		const retracted = r.isRetracted === true || r.status === "retracted" ? ` ${theme.fg("error", "[GERİ ÇEKİLMİŞ]")}` : "";
		return `${theme.fg("dim", `• ${title}${year}`)}${retracted}`;
	};

	const emptyNotes: string[] = [];
	if (results.length === 0) {
		if (isBlocked) {
			const reason =
				typeof parsed?.error === "string" && parsed.error.trim()
					? parsed.error
					: typeof parsed?.reason === "string" && parsed.reason.trim()
						? parsed.reason
						: undefined;
			emptyNotes.push(
				theme.fg("warning", `· ${source} erişim engeli nedeniyle yanıt vermedi${reason ? `: ${clip(reason, 90)}` : ""}`),
			);
		} else {
			emptyNotes.push(theme.fg("muted", `· ${source} bu sorgu için eşleşen kayıt döndürmedi`));
		}
		for (const key of ["warning", "note", "detail"] as const) {
			const val = parsed?.[key];
			if (typeof val === "string" && val.trim()) {
				const color = key === "warning" ? "warning" : "dim";
				emptyNotes.push(theme.fg(color, clip(val, 110)));
			}
		}
	}

	const previewLines: string[] = [];
	if (results.length > 0) {
		for (const item of results.slice(0, 3)) {
			const line = formatPaperLine(item);
			if (line) previewLines.push(line);
		}
		if (results.length > 3) {
			previewLines.push(theme.fg("muted", `… +${results.length - 3} sonuç daha`));
		}
	} else {
		previewLines.push(...emptyNotes.slice(0, 3));
	}

	const detailLines: string[] = [];
	if (results.length > 0) {
		for (const item of results.slice(0, 12)) {
			const line = formatPaperLine(item);
			if (line) detailLines.push(line);
		}
		if (results.length > 12) {
			detailLines.push(theme.fg("muted", `… +${results.length - 12} sonuç daha`));
		}
	} else {
		detailLines.push(...emptyNotes);
		if (!text.trim().startsWith("{")) {
			detailLines.push(...summarizeLines(text, theme, 8));
		}
	}

	return buildCompactResultText(summary, previewLines, detailLines, expanded, durationMs, theme, outputPad);
}

function renderEngineResult(
	args: RenderArgs,
	details: RenderDetails | undefined,
	text: string,
	expanded: boolean,
	durationMs: number | undefined,
	theme: Theme,
	outputPad = 0,
): Component {
	const op = clip(args.islem ?? details?.action, 28) || "işlem";
	const verdict = typeof details?.verdict === "string" ? details.verdict : undefined;
	const verificationStatus = typeof details?.verificationStatus === "string" ? details.verificationStatus : undefined;
	const finalPath = typeof details?.finalPath === "string" ? details.finalPath : undefined;
	const provenancePath = typeof details?.provenancePath === "string" ? details.provenancePath : undefined;
	const stats = asRecord(details?.stats);
	const isQuickScan =
		details?.action === "hizli_yayinla" ||
		args.islem === "hizli_yayinla" ||
		Boolean(verificationStatus || finalPath || stats);

	let summary = theme.fg("success", `✓ ${op}`);
	if (verdict) {
		const color = verdict === "PASS" ? "success" : verdict === "FAIL" ? "error" : "warning";
		summary = `${theme.fg(color, `◆ ${labelVerdictTr(verdict)}`)} ${theme.fg("dim", `(${op})`)}`;
	} else if (isQuickScan && verificationStatus) {
		const color = verificationStatus === "PASS" ? "success" : verificationStatus === "BLOCKED" ? "error" : "warning";
		summary = `${theme.fg(color, `◆ ${verificationStatus}`)} ${theme.fg("dim", `(${op})`)}`;
	} else if (typeof details?.runId === "string") {
		summary = theme.fg("success", `✓ ${op} · ${details.runId}`);
	} else if (Array.isArray(details?.snapshots)) {
		summary = theme.fg("success", `✓ ${op} · ${details.snapshots.length} anlık görüntü`);
	}

	const statParts: string[] = [];
	if (typeof stats?.uniqueCount === "number") statParts.push(`${stats.uniqueCount} tekil`);
	if (typeof stats?.passingCount === "number") statParts.push(`${stats.passingCount} eşik üstü`);
	if (typeof stats?.fullTextCount === "number") statParts.push(`${stats.fullTextCount} tam metin`);
	if (typeof details?.librarySavedCount === "number" && details.librarySavedCount > 0) {
		statParts.push(`${details.librarySavedCount} kütüphane`);
	}
	const statLine = statParts.length > 0 ? theme.fg("dim", statParts.join(" · ")) : undefined;

	const writtenLines: string[] = [];
	if (finalPath) writtenLines.push(theme.fg("muted", `▸ Rapor: ${finalPath}`));
	if (provenancePath) writtenLines.push(theme.fg("muted", `▸ Kaynak kökeni: ${provenancePath}`));
	if (typeof details?.bibPath === "string") writtenLines.push(theme.fg("muted", `▸ BibTeX: ${details.bibPath}`));
	if (typeof details?.jsonPath === "string") writtenLines.push(theme.fg("muted", `▸ CSL-JSON: ${details.jsonPath}`));
	const written = asRecord(details?.written);
	if (written) {
		for (const [k, v] of Object.entries(written)) {
			if (typeof v === "string") writtenLines.push(theme.fg("muted", `▸ ${k}: ${v}`));
		}
	}

	const previewLines: string[] = [];
	if (statLine) previewLines.push(statLine);
	previewLines.push(...writtenLines.slice(0, statLine ? 2 : 3));
	if (previewLines.length === 0) previewLines.push(...summarizeLines(text, theme, 3));

	const detailLines: string[] = [
		...(statLine ? [statLine] : []),
		...writtenLines,
		...summarizeLines(text, theme, 12),
	];

	return buildCompactResultText(summary, previewLines, detailLines, expanded, durationMs, theme, outputPad);
}

function renderDocxToolResult(
	toolName: string,
	details: RenderDetails | undefined,
	text: string,
	expanded: boolean,
	durationMs: number | undefined,
	theme: Theme,
	outputPad = 0,
): Component {
	const label = toolName === "katip_docx_kaeu" ? "KAEÜ Tez DOCX" : toolName === "katip_docx_yok_tez" ? "YÖK Tez DOCX" : "DergiPark DOCX";
	const outPath = typeof details?.outputPath === "string" ? details.outputPath : typeof details?.path === "string" ? details.path : "";
	const warnings = Array.isArray(details?.warnings) ? details.warnings : [];
	const badges: string[] = [];
	if (typeof details?.profile === "string" && details.profile) badges.push(`profil: ${details.profile}`);
	if (typeof details?.citationStyle === "string" && details.citationStyle) badges.push(`stil: ${details.citationStyle}`);
	if (details?.blindReview === true) badges.push("kör hakem");
	if (warnings.length > 0) badges.push(`${warnings.length} uyarı`);
	const summary = theme.fg("success", `✓ ${label}`) + (outPath ? theme.fg("dim", ` · ${clip(outPath, 64)}`) : "");
	const previewLines: string[] = [];
	if (badges.length > 0) previewLines.push(badges.map((b) => theme.fg("accent", `[${b}]`)).join(" "));
	if (outPath) previewLines.push(theme.fg("muted", `▸ Çıktı: ${outPath}`));
	if (previewLines.length === 0) previewLines.push(...summarizeLines(text, theme, 2));
	const detailLines = [
		...(outPath ? [theme.fg("muted", `▸ Çıktı: ${outPath}`)] : []),
		...warnings.slice(0, 6).map((w) => theme.fg("warning", `⚠ ${clip(String(w), 110)}`)),
		...summarizeLines(text, theme, 10),
	];
	return buildCompactResultText(summary, previewLines, detailLines, expanded, durationMs, theme, outputPad);
}

function renderLibraryOrThesisResult(
	toolName: string,
	args: RenderArgs,
	details: RenderDetails | undefined,
	text: string,
	expanded: boolean,
	durationMs: number | undefined,
	theme: Theme,
	outputPad = 0,
): Component {
	const op = clip(args.islem ?? args.action ?? details?.action, 28) || (toolName === "katip_tez" ? "tez" : "kaynak");
	const stats: string[] = [];
	if (typeof details?.total === "number") stats.push(`${details.total} kayıt`);
	if (typeof details?.added === "number" && details.added > 0) stats.push(`+${details.added} yeni`);
	if (typeof details?.chapterCount === "number") stats.push(`${details.chapterCount} bölüm`);
	if (typeof details?.totalWords === "number") stats.push(`${details.totalWords} sözcük`);
	const summary = theme.fg("success", `✓ ${op}`) + (stats.length ? theme.fg("dim", ` · ${stats.join(" · ")}`) : "");
	const pathLine = typeof details?.outputPath === "string"
		? theme.fg("muted", `▸ Çıktı: ${details.outputPath}`)
		: typeof details?.libraryPath === "string"
			? theme.fg("muted", `▸ Kütüphane: ${details.libraryPath}`)
			: typeof details?.manifestPath === "string"
				? theme.fg("muted", `▸ Manifest: ${details.manifestPath}`)
				: undefined;
	const previewLines = [...(pathLine ? [pathLine] : []), ...summarizeLines(text, theme, pathLine ? 2 : 3)];
	const detailLines = [...(pathLine ? [pathLine] : []), ...summarizeLines(text, theme, 12)];
	return buildCompactResultText(summary, previewLines, detailLines, expanded, durationMs, theme, outputPad);
}

function createRendererFor(toolName: string): ToolRenderers {
	const label = TOOL_LABELS[toolName] ?? toolName;
	return {
		renderShell: "self",
		renderCall(args, theme, context) {
			const style = resolveCardStyle(context);
			const primary = pickPrimaryArg(toolName, asRecord(args) ?? {});
			const head = theme.fg("toolTitle", theme.bold(label));
			const left = primary ? `${head} ${theme.fg("accent", primary)}` : head;
			const hasLiveProgress = Boolean((context.state as Record<string, unknown> | undefined)?.hasLiveProgress);
			const right = context.isPartial
				? hasLiveProgress
					? (!context.expanded ? theme.fg("dim", "Ctrl+O") : undefined)
					: theme.fg("warning", "◔ çalışıyor...")
				: undefined;
			return createFilledCardComponent([{ left, right }], {
				theme,
				bgToken: style.bgToken,
				railColor: style.railColor,
				outputPad: context.outputPad,
			});
		},
		renderResult(result, options, theme, context) {
			const early = renderPartialOrError(label, result, options, theme, context);
			if (early) return early;
			const details = asRecord(result.details);
			const text = extractResultText(result);
			const args = asRecord(context.args) ?? {};
			const pad = context.outputPad ?? 0;

			if (toolName === "katip_kesif_yurut") return renderDiscoveryResult(details, text, options.expanded, context.durationMs, theme, pad);
			if (toolName === "katip_kimlik_uzlastir") return renderReconcileResult(details, text, options.expanded, context.durationMs, theme, pad);
			if (toolName === "katip_kaynak_tara") return renderScrapeResult(details, text, options.expanded, context.durationMs, theme, pad);
			if (toolName === "katip_science_database_search") return renderScienceDbResult(args, details, text, options.expanded, context.durationMs, theme, pad);
			if (toolName === "katip_arastirma") return renderEngineResult(args, details, text, options.expanded, context.durationMs, theme, pad);
			if (toolName === "katip_docx_kaeu" || toolName === "katip_docx_yok_tez" || toolName === "katip_docx_dergipark") return renderDocxToolResult(toolName, details, text, options.expanded, context.durationMs, theme, pad);
			if (toolName === "katip_kaynak" || toolName === "katip_tez") return renderLibraryOrThesisResult(toolName, args, details, text, options.expanded, context.durationMs, theme, pad);

			const firstLine = clip(text.split("\n").find((l) => l.trim()) ?? "Tamamlandı", 84);
			const previewLines = summarizeLines(text, theme, 2, true);
			const detailLines = summarizeLines(text, theme, 15);
			return buildCompactResultText(theme.fg("success", `✓ ${firstLine}`), previewLines, detailLines, options.expanded, context.durationMs, theme, pad);
		},
	};
}

const RENDERER_CACHE = new Map<string, ToolRenderers>();

export function resolveKatipToolRenderer(toolName: string): ToolRenderers | undefined {
	const cached = RENDERER_CACHE.get(toolName);
	if (cached) return cached;
	let created: ToolRenderers | undefined;
	if (toolName === SUBAGENT_TOOL_NAME) created = createSubagentToolRenderer();
	else if (BUILTIN_TOOL_NAMES.has(toolName)) created = createBuiltinToolRenderer(toolName);
	else if (WEB_DOC_TOOL_NAMES.has(toolName)) created = createWebDocToolRenderer(toolName);
	else if (Object.hasOwn(TOOL_LABELS, toolName)) created = createRendererFor(toolName);
	if (created) RENDERER_CACHE.set(toolName, created);
	return created;
}

export function registerKatipToolRenderers(pi: ExtensionAPI): void {
	if (typeof pi.registerToolRenderer !== "function") return;
	pi.registerToolRenderer((toolName, next) => {
		const known = resolveKatipToolRenderer(toolName);
		if (known) return known;
		return wrapUpstreamToolRenderer(toolName, next());
	});
}
