// `/arastir` hızlı tarama (`hizli_yayinla`) doğrulama, tam metin makbuz eşleme,
// deterministik rapor/provenance yazımı ve isteğe bağlı kütüphane/dışa aktarım modülü.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
	QUICK_SCAN_RELEVANCE_THRESHOLD,
	ResearchError,
	foldSlugText,
	foldTurkish,
	readChannelReceipts,
	readJsonFile,
	renderQuickScanReport,
	resolveWorkspacePath,
	serializeScrapeBibtex,
	serializeScrapeCslJson,
	validateQuickScanJudgment,
	writeFileAtomicSync,
	type CanonicalRecord,
	type ChannelStat,
	type QuickScanJudgment,
	type ResearchInventory,
	type ScrapeRecord,
} from "../../../scripts/lib/research/index.mjs";
import { upsertRecordsToLibrary } from "../../../scripts/lib/research/reference-library.mjs";
import type { Artifact, CapturedReceipt } from "./research-bundle-tool.js";
import { clearPendingPayload, savePendingPayload } from "./research-engine-helpers.js";
import { appendSchemaHint } from "./research-engine-schemas.js";

const MAX_READ_FULL_TEXT_IDS = 100;

export type QuickScanExportFormat = "bib" | "json";
export interface WebCoverageInput { status: "ok" | "empty" | "blocked" | "error" | "n/a"; returned?: number | null; detail?: string; }
export interface QuickScanPublishOutcome { ok: boolean; text: string; details: Record<string, unknown>; }

const MATCH_STOPWORDS = new Set([
	"study", "paper", "article", "articles", "papers", "review", "trial", "trials", "analysis", "research",
	"report", "results", "methods", "abstract", "introduction", "fulltext", "full", "text", "only", "claimed",
	"verified", "local", "parse", "parsed", "downloads", "file", "document", "bioc", "europepmc", "pubmed",
	"scidb", "arxiv", "alphaxiv", "overview", "with", "from", "that", "this", "into", "over", "between",
	"using", "based", "effect", "effects", "open", "access", "free", "online", "journal", "version",
	"preprint", "http", "https", "www", "org", "com", "edu", "gov", "net", "pmc", "ncbi", "nih", "doi",
	"pdf", "xml", "json", "txt", "html", "calisma", "arastirma", "inceleme", "makale", "etkisi", "uzerine",
]);

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
	typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const stringField = (rec: Record<string, unknown> | undefined, key: string): string | undefined =>
	typeof rec?.[key] === "string" && (rec[key] as string).length > 0 ? (rec[key] as string) : undefined;
const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

function normalizeUrlForMatch(raw: string): string {
	return raw.trim().toLowerCase().replace(/^https?:\/\/(?:www\.)?/u, "").replace(/#.*$/u, "").replace(/\/+$/u, "");
}

function urlsMatch(left: string, right: string): boolean {
	if (!left || !right) return false;
	if (left === right) return true;
	const hasPath = (u: string) => { const s = u.indexOf("/"); return s > 0 && s < u.length - 1; };
	return (hasPath(right) && (left.startsWith(`${right}/`) || left.startsWith(`${right}?`))) ||
		(hasPath(left) && (right.startsWith(`${left}/`) || right.startsWith(`${left}?`)));
}

function normalizeMatchText(raw: string): string {
	return foldTurkish(raw).normalize("NFD").replace(/[\u0300-\u036f]/gu, "").toLowerCase().replace(/[^a-z0-9]+/gu, " ").trim();
}

function meaningfulTokens(normText: string): string[] {
	return [...new Set(normText.split(/\s+/u).filter((tok) => tok.length >= 4 && !MATCH_STOPWORDS.has(tok)))];
}

function extractArtifactHeadText(artifact: Artifact): string {
	if (artifact.kind === "text") return artifact.text.slice(0, 4000);
	if (artifact.kind === "pages") return artifact.pages.slice(0, 3).map((p) => p.text).join("\n").slice(0, 6000);
	return artifact.sections.slice(0, 3).map((s) => `${s.section}\n${s.text}`).join("\n").slice(0, 4000);
}

function extractSlugOrLabel(raw: string): string {
	const cleaned = raw.trim().replace(/[?#].*$/u, "").replace(/\/+$/u, "");
	const last = cleaned.split(/[\\/]/u).pop() ?? "";
	return last.replace(/\.(?:pdf|html?|txt|json|md)$/iu, "");
}

const SIDEBAR_OR_REF_CUTOFF_RE =
	/(?:^|\n)\s*(?:#{1,6}\s*)?(?:similar\s+content\s+being\s+viewed\s+by\s+others|related\s+(?:articles|content|papers|research)|recommended\s+articles|references|bibliography|cited\s+by|kaynakça|benzer\s+içerikler)\b/iu;

function stripSidebarAndReferences(text: string): string {
	if (!text) return "";
	const match = SIDEBAR_OR_REF_CUTOFF_RE.exec(text);
	if (match && match.index > 80) {
		return text.slice(0, match.index);
	}
	return text;
}

function stripPublisherTitleSuffix(raw: string): string {
	return raw.replace(/\s*(?:\||—|–|::)\s*(?:springer\w*|nature|sciencedirect|elsevier|pubmed|pmc|europe\s*pmc|wiley|tandfonline|ieee|acm|arxiv|alphaxiv|mdpi|frontiers|plos|oxford\s+academic|sage|taylor\s*&\s*francis|bmj|lancet|jama)[^|]*$/iu, "").trim();
}

function isOpaqueReceiptTitle(rawTitle: string | null | undefined, localLabel: string | null | undefined): boolean {
	const cleaned = (rawTitle ?? "").trim();
	if (!cleaned) return true;
	if (/^(?:untitled|document|article|paper|pdf|full\s*text|download|r\d+|pmc\d+|pmid\s*\d+)$/iu.test(cleaned)) return true;
	if (/\.(?:pdf|html?|txt|json|md)$/iu.test(cleaned)) return true;
	if (localLabel && extractSlugOrLabel(localLabel).toLowerCase() === extractSlugOrLabel(cleaned).toLowerCase() && meaningfulTokens(normalizeMatchText(cleaned)).length <= 2) {
		return true;
	}
	return false;
}

function scoreReceiptMatch(rec: CanonicalRecord, r: CapturedReceipt): number {
	const raw = asRecord(r.raw);
	const rawUrl = stringField(raw, "url") ?? "";
	const rawArxiv = (stringField(raw, "arxivId") ?? stringField(raw, "paperId"))?.toLowerCase();
	const recExtra = rec as CanonicalRecord & { oaLandingUrl?: string | null; fullTextUrl?: string | null; scidbUrl?: string | null };
	const recUrls = [rec.url, rec.doiUrl, rec.openAccessPdf, rec.scidbPdf, recExtra.oaLandingUrl, recExtra.fullTextUrl, recExtra.scidbUrl]
		.filter((u): u is string => typeof u === "string" && u.length > 0).map(normalizeUrlForMatch).filter(Boolean);
	const receiptUrls = [typeof r.url === "string" ? r.url : "", rawUrl].map(normalizeUrlForMatch).filter(Boolean);
	if (receiptUrls.some((ru) => recUrls.some((recUrl) => urlsMatch(ru, recUrl)))) return 100;

	const pmcid = rec.pmcid?.trim().toLowerCase();
	const pmid = rec.pmid?.trim().toLowerCase();
	const doi = rec.doi?.trim().toLowerCase();
	const arxivId = rec.arxivId?.trim().toLowerCase();
	const arxivBase = arxivId ? arxivId.replace(/v\d+$/iu, "") : undefined;

	if (
		(pmcid && stringField(raw, "pmcid")?.toLowerCase() === pmcid)
		|| (pmid && stringField(raw, "pmid")?.toLowerCase() === pmid)
		|| (doi && stringField(raw, "doi")?.toLowerCase() === doi)
		|| (arxivBase && rawArxiv && rawArxiv.replace(/v\d+$/iu, "") === arxivBase)
	) {
		return 95;
	}

	const metaTexts = [r.url, r.title, r.localLabel, rawUrl, rawArxiv].filter((v): v is string => typeof v === "string" && v.length > 0);
	const hasId = (texts: string[], re: RegExp) => texts.some((t) => re.test(t));

	if (pmcid && hasId(metaTexts, new RegExp(`(?<![a-z0-9])${escapeRegExp(pmcid)}(?!\\d)`, "iu"))) return 90;
	if (pmid && hasId(metaTexts, new RegExp(`(?<![a-z0-9.])${escapeRegExp(pmid)}(?!\\d)`, "iu"))) return 90;
	if (doi && hasId(metaTexts, new RegExp(`(?<![a-z0-9])${escapeRegExp(doi)}(?!\\d)`, "iu"))) return 90;
	if (arxivBase && hasId(metaTexts, new RegExp(`(?<![a-z0-9])${escapeRegExp(arxivBase)}(?:v\\d+)?(?!\\d)`, "iu"))) return 90;

	const rawArtifactHead = extractArtifactHeadText(r.artifact);
	const primaryBody = stripSidebarAndReferences(rawArtifactHead);
	const headerWindow = primaryBody.slice(0, 1200);
	if (headerWindow) {
		if (pmcid && new RegExp(`(?<![a-z0-9])${escapeRegExp(pmcid)}(?!\\d)`, "iu").test(headerWindow)) return 85;
		if (pmid && new RegExp(`\\bpmid\\s*[:#]?\\s*${escapeRegExp(pmid)}(?!\\d)`, "iu").test(headerWindow)) return 85;
		if (doi && new RegExp(`(?<![a-z0-9])${escapeRegExp(doi)}(?!\\d)`, "iu").test(headerWindow)) return 85;
		if (arxivBase && new RegExp(`(?<![a-z0-9])${escapeRegExp(arxivBase)}(?:v\\d+)?(?!\\d)`, "iu").test(headerWindow)) return 85;
	}

	const normTitle = normalizeMatchText(rec.title);
	if (!normTitle) return 0;
	const titleTokens = meaningfulTokens(normTitle);
	const normReceiptTitle = typeof r.title === "string" ? normalizeMatchText(stripPublisherTitleSuffix(r.title)) : "";
	if (normReceiptTitle && titleTokens.length >= 2) {
		if (normReceiptTitle === normTitle) return 80;
		if (titleTokens.length >= 4 && normTitle.length >= 28 && normReceiptTitle.startsWith(normTitle)) return 78;
	}

	// Gövde içi kısa/jenerik başlık alt-dizisi eşleşmelerini (ör. "Muscular Strength And Endurance") engelle:
	// yalnızca belgenin ilk başlık satırlarında (≤600 karakter, kenar çubuğu/kaynakça hariç) tam satır eşleşmesine izin ver.
	if (headerWindow && titleTokens.length >= 4 && normTitle.length >= 28) {
		const openingLines = headerWindow
			.slice(0, 600)
			.split(/\r?\n/u)
			.map((line) => line.replace(/^#{1,6}\s+/u, "").trim())
			.filter(Boolean)
			.slice(0, 5);
		const opaqueTitle = isOpaqueReceiptTitle(r.title, r.localLabel);
		const receiptTitleTokens = normReceiptTitle ? new Set(meaningfulTokens(normReceiptTitle)) : new Set<string>();
		const titleConsistentWithReceipt =
			opaqueTitle
			|| receiptTitleTokens.size < 3
			|| titleTokens.filter((tok) => receiptTitleTokens.has(tok)).length / titleTokens.length >= 0.5;
		if (titleConsistentWithReceipt) {
			for (const line of openingLines) {
				const normLine = normalizeMatchText(line);
				if (normLine === normTitle) return 72;
				if (opaqueTitle && normLine.startsWith(normTitle) && normLine.length <= normTitle.length + 24) return 70;
			}
		}
	}

	const slugParts = [r.title, r.localLabel ? extractSlugOrLabel(r.localLabel) : "", r.url ? extractSlugOrLabel(r.url) : "", rawArxiv ?? ""].filter(Boolean);
	const slugTokens = new Set(meaningfulTokens(normalizeMatchText(slugParts.join(" "))).filter((t) => !/^\d+$/u.test(t)));
	if (titleTokens.length >= 2 && slugTokens.size >= 2) {
		const matched = titleTokens.filter((tok) => slugTokens.has(tok));
		const titleCoverage = matched.length / titleTokens.length;
		const slugCoverage = matched.length / slugTokens.size;
		if (
			(matched.length >= 4 && titleCoverage >= 0.7 && slugCoverage >= 0.65) ||
			(titleTokens.length >= 2 &&
				titleTokens.length <= 4 &&
				matched.length >= 2 &&
				matched.some((t) => t.length >= 6) &&
				titleCoverage >= 0.75 &&
				slugCoverage >= 0.75)
		) {
			return 60;
		}
	}
	return 0;
}

/** Oturum makbuzlarıyla tam metin okunduğu doğrulanan envanter kayıt kimliklerini saptar (makbuz başına en çok 1 en iyi eşleşme). */
export function detectFullTextRecordIds(inventory: ResearchInventory, receipts: CapturedReceipt[] | undefined): string[] {
	if (!Array.isArray(receipts) || receipts.length === 0 || !Array.isArray(inventory.records)) return [];
	const relevant = receipts.filter((r) => {
		if (r.scope === "full_text") return true;
		if (r.toolName === "katip_science_database_search" && r.scope === "selected_passages") {
			const raw = asRecord(r.raw);
			if (raw?.source === "bioc") return raw.fullTextAvailable !== false;
			return r.artifact.kind === "sections" && r.artifact.sections.length > 0;
		}
		return false;
	});
	if (relevant.length === 0) return [];
	const matchedIds = new Set<string>();
	for (const receipt of relevant) {
		let bestScore = 0;
		let bestRecords: CanonicalRecord[] = [];
		for (const rec of inventory.records) {
			const score = scoreReceiptMatch(rec, receipt);
			if (score <= 0) continue;
			if (score > bestScore) {
				bestScore = score;
				bestRecords = [rec];
			} else if (score === bestScore) {
				bestRecords.push(rec);
			}
		}
		if (bestRecords.length === 1) {
			matchedIds.add(bestRecords[0]!.recordId);
		} else if (bestRecords.length > 1 && bestScore >= 85) {
			matchedIds.add(bestRecords[0]!.recordId);
		}
	}
	return inventory.records.filter((rec) => matchedIds.has(rec.recordId)).map((rec) => rec.recordId);
}

function toExportRecord(rec: CanonicalRecord): ScrapeRecord {
	const extra = rec as CanonicalRecord & { volume?: string | null; issue?: string | null; pages?: string | null; type?: string | null; oaStatus?: string | null; oaLandingUrl?: string | null };
	const url = rec.url ?? rec.doiUrl ?? extra.oaLandingUrl ??
		(rec.pmid ? `https://pubmed.ncbi.nlm.nih.gov/${rec.pmid}/` : rec.arxivId ? `https://arxiv.org/abs/${rec.arxivId}` : null);
	const doiResolution =
		rec.doiResolution === "existing" || rec.doiResolution === "arxiv" || rec.doiResolution === "crossref" || rec.doiResolution === "openalex" || rec.doiResolution === "unresolved"
			? rec.doiResolution
			: undefined;
	return {
		title: rec.title, authors: rec.authors, year: rec.year, venue: rec.venue,
		volume: extra.volume ?? null, issue: extra.issue ?? null, pages: extra.pages ?? null,
		type: extra.type ?? (rec.preprintOfDoi ? "preprint" : null),
		doi: rec.doi, doiUrl: rec.doiUrl, arxivId: rec.arxivId, pmid: rec.pmid, pmcid: rec.pmcid,
		oaStatus: extra.oaStatus ?? null, abstract: rec.abstract, url, sources: rec.sources,
		preprintOfDoi: rec.preprintOfDoi, publishedVersionDoi: rec.publishedVersionDoi,
		...(doiResolution ? { doiResolution } : {}),
	};
}

function capReadFullTextIds(ids: readonly string[], judgment: QuickScanJudgment): string[] {
	const unique = [...new Set(ids)];
	if (unique.length <= MAX_READ_FULL_TEXT_IDS) return unique;
	const allowed = new Set(unique);
	const seen = new Set<string>();
	const prioritized: string[] = [];
	const pushIfAllowed = (id: string) => {
		if (!seen.has(id) && allowed.has(id) && prioritized.length < MAX_READ_FULL_TEXT_IDS) {
			seen.add(id);
			prioritized.push(id);
		}
	};
	for (const item of judgment.summaries) pushIfAllowed(item.recordId);
	for (const id of judgment.readFullTextIds ?? []) pushIfAllowed(id);
	for (const id of unique) pushIfAllowed(id);
	return prioritized;
}

export function reconcileQuickScanFullTextClaims(
	judgment: QuickScanJudgment,
	inventory: ResearchInventory,
	receipts: CapturedReceipt[] | undefined,
	strictReceipts: boolean,
): { judgment: QuickScanJudgment; verifiedFullTextIds: string[]; downgradedIds: string[]; warning?: string } {
	const byId = new Map((inventory.records ?? []).map((rec) => [rec.recordId, rec]));
	const explicitAbstractOnlyIds = new Set(
		judgment.summaries.filter((s) => s.readingDepth === "abstract_only").map((s) => s.recordId),
	);
	const verifiedIds = detectFullTextRecordIds(inventory, receipts).filter(
		(id) => byId.get(id)?.integrity !== "retracted" && !explicitAbstractOnlyIds.has(id),
	);
	if (!strictReceipts && (!Array.isArray(receipts) || receipts.length === 0)) {
		const merged = capReadFullTextIds(
			[...(judgment.readFullTextIds ?? []), ...verifiedIds].filter((id) => !explicitAbstractOnlyIds.has(id)),
			judgment,
		);
		return { judgment: merged.length > 0 ? { ...judgment, readFullTextIds: merged } : judgment, verifiedFullTextIds: merged, downgradedIds: [] };
	}
	const detectedSet = new Set(verifiedIds);
	const cappedVerifiedIds = capReadFullTextIds(verifiedIds, judgment);
	const claimed = new Set([
		...(judgment.readFullTextIds ?? []).filter((id) => !explicitAbstractOnlyIds.has(id)),
		...judgment.summaries.filter((s) => s.readingDepth === "full_text").map((s) => s.recordId),
	]);
	const downgradedIds = [...claimed].filter((id) => !detectedSet.has(id));
	const summaries = judgment.summaries.map((s) =>
		s.readingDepth === "full_text" && !detectedSet.has(s.recordId) ? { ...s, readingDepth: "abstract_only" as const } : s,
	);
	const warning = downgradedIds.length > 0 ? `Doğrulanamayan tam metin beyanları özet düzeyine (abstract_only) düşürüldü: ${downgradedIds.join(", ")}.` : undefined;
	return { judgment: { ...judgment, summaries, readFullTextIds: cappedVerifiedIds }, verifiedFullTextIds: cappedVerifiedIds, downgradedIds, warning };
}

function allocateQuickScanTargets(workspaceRoot: string, slug: string, overwrite: boolean, wantBib: boolean, wantJson: boolean) {
	const resolveSet = (suffix: string) => ({
		finalTarget: resolveWorkspacePath({ workspaceRoot, target: join("outputs", `${slug}-hizli${suffix}.md`), label: "hızlı tarama raporu" }),
		provenanceTarget: resolveWorkspacePath({ workspaceRoot, target: join("outputs", `${slug}-hizli${suffix}.provenance.md`), label: "hızlı tarama kaynak kökeni" }),
		bibTarget: wantBib ? resolveWorkspacePath({ workspaceRoot, target: join("outputs", `${slug}-hizli${suffix}.bib`), label: "hızlı tarama BibTeX" }) : undefined,
		jsonTarget: wantJson ? resolveWorkspacePath({ workspaceRoot, target: join("outputs", `${slug}-hizli${suffix}.json`), label: "hızlı tarama CSL-JSON" }) : undefined,
	});
	const anyExists = (t: ReturnType<typeof resolveSet>) =>
		existsSync(t.finalTarget.absolute) || existsSync(t.provenanceTarget.absolute) ||
		(t.bibTarget ? existsSync(t.bibTarget.absolute) : false) || (t.jsonTarget ? existsSync(t.jsonTarget.absolute) : false);
	const base = resolveSet("");
	if (overwrite || !anyExists(base)) return base;
	for (let suffix = 2; suffix < 1000; suffix += 1) {
		const cand = resolveSet(`-${suffix}`);
		if (!anyExists(cand)) return cand;
	}
	return base;
}

/** `/arastir` karar paketini doğrular, deterministik rapor/provenance ve isteğe bağlı ek çıktıları yazar. */
export function handleQuickScanPublish(input: {
	workspaceRoot: string; workspace: string; slug: string; judgment: unknown; fromPath?: boolean;
	webCoverage?: WebCoverageInput; overwrite?: boolean; date?: string; receipts?: CapturedReceipt[];
	strictReceipts?: boolean; saveToLibrary?: boolean; exportFormats?: readonly QuickScanExportFormat[];
}): QuickScanPublishOutcome {
	const slug = foldSlugText(input.slug).split("-").filter(Boolean).slice(0, 8).join("-");
	if (!slug || !/^[a-z0-9][a-z0-9-]{0,79}$/u.test(slug)) {
		return { ok: false, text: `Geçersiz slug: "${input.slug}".`, details: { error: "E_SLUG_INVALID" } };
	}

	let inventoryPath;
	try {
		inventoryPath = resolveWorkspacePath({ workspaceRoot: input.workspaceRoot, target: join("outputs", ".drafts", `${slug}-inventory.json`), label: "envanter dosyası", mustExist: true });
	} catch (error) {
		const message = error instanceof ResearchError ? `${error.code}: ${error.message}` : String(error);
		return { ok: false, text: `${message} Önce \`katip_kesif_yurut\` ve \`katip_kimlik_uzlastir\` çalıştırın.`, details: { error: message } };
	}

	const inventory = readJsonFile(inventoryPath.absolute, { label: "envanter dosyası" }) as ResearchInventory;
	const channelStats: ChannelStat[] = Array.isArray(inventory.channelStats) ? [...inventory.channelStats] : [];
	const updateStat = (next: ChannelStat) => {
		const idx = channelStats.findIndex((item) => item.channel === next.channel);
		if (idx >= 0) channelStats[idx] = next; else channelStats.push(next);
	};

	if (input.webCoverage) {
		updateStat({ channel: "web_search", status: input.webCoverage.status, returned: input.webCoverage.returned ?? null, detail: input.webCoverage.detail ?? "" });
	} else {
		const rawWeb = inventory.runId
			? readChannelReceipts({ workspace: input.workspace, slug, runId: inventory.runId })
			: readChannelReceipts({ workspace: input.workspace, slug, since: inventory.createdAt });
		const webReceipts = rawWeb.filter((e) => (e.tool === "web_search" || e.source === "web_search") && (e.run === slug || e.run === null));
		if (webReceipts.length > 0) {
			const webOk = webReceipts.some((e) => e.status === "ok" || e.status === "empty");
			const webTotal = webReceipts.reduce((sum, e) => sum + (typeof e.results === "number" ? e.results : 0), 0);
			updateStat({ channel: "web_search", status: webOk ? (webTotal > 0 ? "ok" : "empty") : "error", returned: webTotal, detail: `${webReceipts.length} web araması` });
		}
	}

	const enrichedInventory: ResearchInventory = { ...inventory, channelStats };
	const validated = validateQuickScanJudgment(input.judgment, enrichedInventory);
	if (!validated.ok || !validated.value) {
		const saved = input.fromPath
			? null
			: savePendingPayload({
					workspaceRoot: input.workspaceRoot,
					slug,
					islem: "hizli_yayinla",
					payload: input.judgment,
					paramName: "judgmentPath",
				});
		const baseText = appendSchemaHint(validated.feedback, "hizli_yayinla");
		return {
			ok: false,
			text: saved ? `${baseText}\n\n${saved.hint}` : baseText,
			details: {
				error: "E_QUICK_SCAN_INVALID",
				validationErrors: validated.errors,
				...(saved ? { pendingPayloadPath: saved.path } : {}),
			},
		};
	}

	try {
		const strictReceipts = input.strictReceipts === true || Boolean(validated.value.directAnswerBlocks?.length);
		const reconciled = reconcileQuickScanFullTextClaims(validated.value, enrichedInventory, input.receipts, strictReceipts);
		const rendered = renderQuickScanReport({ inventory: enrichedInventory, judgment: reconciled.judgment, date: input.date });
		const formatSet = new Set((input.exportFormats ?? []).map((f) => String(f).trim().toLowerCase()).filter((f): f is QuickScanExportFormat => f === "bib" || f === "json"));
		const targets = allocateQuickScanTargets(input.workspaceRoot, slug, input.overwrite === true, formatSet.has("bib"), formatSet.has("json"));
		writeFileAtomicSync(targets.finalTarget.absolute, rendered.final);
		writeFileAtomicSync(targets.provenanceTarget.absolute, rendered.provenance);

		const scoreById = new Map(reconciled.judgment.scores.map((item) => [item.recordId, item.relevance]));
		const passingInventoryRecords = (enrichedInventory.records ?? [])
			.filter((rec) => (scoreById.get(rec.recordId) ?? 0) >= QUICK_SCAN_RELEVANCE_THRESHOLD && rec.integrity !== "retracted")
			.sort((a, b) => (scoreById.get(b.recordId) ?? 0) - (scoreById.get(a.recordId) ?? 0));
		const exportRecords = passingInventoryRecords.map(toExportRecord);

		let bibPath: string | undefined;
		let jsonPath: string | undefined;
		if (targets.bibTarget) { writeFileAtomicSync(targets.bibTarget.absolute, serializeScrapeBibtex(exportRecords)); bibPath = targets.bibTarget.relative; }
		if (targets.jsonTarget) { writeFileAtomicSync(targets.jsonTarget.absolute, serializeScrapeCslJson(exportRecords)); jsonPath = targets.jsonTarget.relative; }

		let librarySavedCount: number | undefined;
		let libraryPath: string | undefined;
		const extraWarnings: string[] = reconciled.warning ? [reconciled.warning] : [];
		if (input.saveToLibrary !== false) {
			try {
				if (exportRecords.length > 0) {
					const libraryRecords = exportRecords.map((exp, idx) => ({
						...exp,
						integrity: passingInventoryRecords[idx]?.integrity,
					}));
					const libResult = upsertRecordsToLibrary({ workspace: input.workspace, records: libraryRecords });
					librarySavedCount = libResult.added + libResult.updated;
					libraryPath = libResult.libraryPath;
				} else {
					librarySavedCount = 0;
				}
			} catch (error) {
				extraWarnings.push(`Kaynak kütüphanesine kayıt başarısız oldu: ${error instanceof Error ? error.message : String(error)}`);
			}
		}

		const finalUri = pathToFileURL(targets.finalTarget.absolute).href;
		const provenanceUri = pathToFileURL(targets.provenanceTarget.absolute).href;
		const lines = [
			`Hızlı tarama yayınlandı (${rendered.verificationStatus}):`,
			`- Rapor: ${targets.finalTarget.relative} (${finalUri})`,
			`- Kaynak kökeni: ${targets.provenanceTarget.relative} (${provenanceUri})`,
			`- Ham kayıt: ${rendered.stats.rawCount} · Tekil çalışma: ${rendered.stats.uniqueCount} · Eşik üstü (≥85): ${rendered.stats.passingCount} · Listelenen: ${rendered.stats.displayedCount} · Tam metin okunan: ${rendered.stats.fullTextCount ?? reconciled.verifiedFullTextIds.length}`,
			`Son yanıtında kullanıcıya yalnızca başlık listesi vermek yerine sorusunu doğrudan, anlaşılır ve akıcı Türkçeyle açıkla; okunan çalışmalardan elde edilen somut bulguları, koşulları ve sınırlılıkları özetle. Sona "/docx ...", "/derinarastir ..." veya "/literatur ..." gibi sonraki adım komut listesi ekleme; KATIP arayüzü bunları otomatik gösterir.`,
		];
		if (reconciled.warning) lines.push(`- Tam metin doğrulama uyarısı: ${reconciled.warning}`);
		if (bibPath) lines.push(`- BibTeX: ${bibPath}`);
		if (jsonPath) lines.push(`- CSL-JSON: ${jsonPath}`);
		if (librarySavedCount !== undefined) lines.push(`- Kaynak kütüphanesi: ${librarySavedCount} kayıt güncellendi/eklendi${libraryPath ? ` (${libraryPath})` : ""}`);
		if (rendered.lint.warnings.length > 0) lines.push(`- Linter notları (${rendered.lint.warnings.length}): ${rendered.lint.warnings.map((w) => w.message).join("; ")}`);

		clearPendingPayload({ workspaceRoot: input.workspaceRoot, slug, islem: "hizli_yayinla" });
		return {
			ok: true,
			text: lines.join("\n"),
			details: {
				slug, finalPath: targets.finalTarget.relative, provenancePath: targets.provenanceTarget.relative,
				finalUri, provenanceUri, digest: rendered.digest, verificationStatus: rendered.verificationStatus,
				stats: rendered.stats, lint: rendered.lint, verifiedFullTextIds: reconciled.verifiedFullTextIds,
				...(reconciled.downgradedIds.length > 0 ? { downgradedFullTextIds: reconciled.downgradedIds } : {}),
				...(extraWarnings.length > 0 ? { warnings: extraWarnings } : {}),
				...(bibPath ? { bibPath } : {}), ...(jsonPath ? { jsonPath } : {}),
				...(librarySavedCount !== undefined ? { librarySavedCount, ...(libraryPath ? { libraryPath } : {}) } : {}),
			},
		};
	} catch (error) {
		const rawMessage = error instanceof ResearchError ? `${error.code}: ${error.message}` : String(error);
		const isInternalQuickScan =
			(error instanceof ResearchError && error.code === "E_QUICK_SCAN_INVALID") ||
			rawMessage.includes("E_QUICK_SCAN_INVALID");
		const message = isInternalQuickScan ? `[motor iç adımı: hizli_yayinla] ${rawMessage}` : rawMessage;
		return { ok: false, text: message, details: { error: message } };
	}
}
