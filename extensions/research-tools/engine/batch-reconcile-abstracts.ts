// PubMed konu aramalarından `esummary` ile özet olmadan dönen kayıtların
// özetlerini toplu `metadata:<pmid1,pmid2,...>` (`efetch.fcgi`) çağrılarıyla doldurur,
// ayrıca DOI mevcut olup özet/dergi/PMID eksik olan kayıtları OpenAlex toplu
// `filter=doi:...` sorgusuyla zenginleştirir.
import {
	normalizeDoi,
	normalizePmcid,
	normalizePmid,
	type readChannelReceipts,
	type CanonicalRecord,
	type ChannelStat,
	type QueryLogEntry,
} from "../../../scripts/lib/research/index.mjs";
import { readEnvFallbackValue } from "../../../dist/config/env-file.js";
import type { ScienceDatabaseSearchParams } from "../databases/science-databases.js";

const PUBMED_ABSTRACT_BATCH_SIZE = 100;
export const OPENALEX_DOI_BATCH_SIZE = 50;
const OPENALEX_BATCH_CONCURRENCY = 3;
const OPENALEX_TIMEOUT_MS = 15_000;
const BIOMEDICAL_SOURCES = new Set(["pubmed", "europepmc", "biorxiv", "medrxiv", "bioc", "clinicaltrials"]);

export function isBiomedicalRecord(record: CanonicalRecord): boolean {
	if (record.pmid || record.pmcid) return true;
	return record.sources.some((source) => BIOMEDICAL_SOURCES.has(source.toLowerCase()));
}

export type StudyDesign =
	| "rct" | "meta_analysis" | "systematic_review" | "clinical_trial"
	| "observational" | "review" | "preprint" | "thesis" | "article";

export type ReconcileRecord = CanonicalRecord & {
	publicationTypes?: string[];
	studyDesign?: StudyDesign | null;
	isPreprint?: boolean;
	retracted?: boolean;
	oaStatus?: string | null;
	oaLandingUrl?: string | null;
	scidbUrl?: string | null;
	scidbSkipReason?: "circuit_breaker" | "budget_timeout" | null;
	referencedWorksCount?: number | null;
	citationAttempted?: boolean;
	abstractEnriched?: boolean;
	volume?: string | null;
	issue?: string | null;
	pages?: string | null;
};

const DESIGN_PRIORITY: Record<StudyDesign, number> = {
	article: 1, thesis: 2, preprint: 3, review: 4, observational: 5,
	clinical_trial: 6, systematic_review: 7, meta_analysis: 8, rct: 9,
};

// Tek bir çalıştırma içinde OpenAlex DOI toplu zenginleştirmesinden hemen sonra
// PubMed özet tamamlamanın bekleyen PMID'leri atlamaması için geçici izleme.
const pendingPubmedAbstractCheck = new WeakSet<CanonicalRecord>();

export type OpenAlexBatchLookupFn = (dois: string[]) => Promise<Record<string, unknown>[]>;

function asObj(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function cleanStr(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.replace(/\s+/gu, " ").trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

export function isLikelyPdfUrl(url: string): boolean {
	const lower = url.trim().toLowerCase();
	if (!lower) return false;
	return (
		/\.pdf(?:$|[?#])/u.test(lower) ||
		/\/pdf(?:\/[^/?#]+)?(?:$|[?#])/u.test(lower) ||
		/[?&](?:pdf|download|format|type)=pdf\b/u.test(lower) ||
		/[?&]pdf=render\b/u.test(lower)
	);
}

function collectPubTypes(rawTypes: unknown[]): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const entry of rawTypes) {
		const values = Array.isArray(entry) ? entry : [entry];
		for (const item of values) {
			const clean = cleanStr(item);
			if (!clean) continue;
			const key = clean.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			out.push(clean);
		}
	}
	return out;
}

export function classifyStudyDesign(
	publicationTypes: string[],
	title?: string | null,
	isPreprint?: boolean,
): StudyDesign | null {
	const combined = [...publicationTypes, title ?? ""].join(" | ").toLowerCase();
	if (/\bmeta[-\s]?analysis\b/u.test(combined)) return "meta_analysis";
	if (/\bsystematic\s+review\b/u.test(combined)) return "systematic_review";
	if (/\brandomi[sz]ed\s+controlled\s+trial\b|\brct\b/u.test(combined)) return "rct";
	if (/\bclinical\s+trial\b|\bcontrolled\s+clinical\s+trial\b/u.test(combined)) return "clinical_trial";
	if (/\bobservational\b|\bcohort\b|\bcase[-\s]?control\b|\bcross[-\s]?sectional\b/u.test(combined)) return "observational";
	if (publicationTypes.some((t) => /\breview\b/iu.test(t))) return "review";
	if (isPreprint || publicationTypes.some((t) => /\bpreprint\b|\bposted[-\s]?content\b/iu.test(t))) return "preprint";
	if (publicationTypes.some((t) => /\bdissertation\b|\bthesis\b/iu.test(t))) return "thesis";
	if (publicationTypes.some((t) => /\barticle\b/iu.test(t))) return "article";
	return null;
}

function applyStudyMetadata(
	target: ReconcileRecord,
	meta: {
		publicationTypes: string[];
		studyDesign: StudyDesign | null;
		isPreprint?: boolean;
		oaStatus?: string;
		oaLandingUrl?: string;
		referencedWorksCount?: number;
		volume?: string;
		issue?: string;
		pages?: string;
	},
): boolean {
	let touched = false;
	if (meta.publicationTypes.length > 0) {
		const existing = Array.isArray(target.publicationTypes) ? target.publicationTypes : [];
		const merged = collectPubTypes([...existing, ...meta.publicationTypes]);
		if (merged.length > existing.length) {
			target.publicationTypes = merged;
			touched = true;
		}
	}
	if (meta.isPreprint && !target.isPreprint) {
		target.isPreprint = true;
		touched = true;
	}
	if (meta.studyDesign) {
		const curPriority = target.studyDesign ? (DESIGN_PRIORITY[target.studyDesign] ?? 0) : 0;
		const nextPriority = DESIGN_PRIORITY[meta.studyDesign] ?? 0;
		if (nextPriority > curPriority) {
			target.studyDesign = meta.studyDesign;
			touched = true;
		}
	}
	if (meta.oaStatus && !target.oaStatus) {
		target.oaStatus = meta.oaStatus;
		touched = true;
	}
	if (meta.oaLandingUrl && !target.oaLandingUrl) {
		target.oaLandingUrl = meta.oaLandingUrl;
		touched = true;
	}
	if (meta.referencedWorksCount !== undefined && (target.referencedWorksCount === undefined || target.referencedWorksCount === null || meta.referencedWorksCount > target.referencedWorksCount)) {
		target.referencedWorksCount = meta.referencedWorksCount;
		touched = true;
	}
	if (meta.volume && !target.volume) {
		target.volume = meta.volume;
		touched = true;
	}
	if (meta.issue && !target.issue) {
		target.issue = meta.issue;
		touched = true;
	}
	if (meta.pages && !target.pages) {
		target.pages = meta.pages;
		touched = true;
	}
	return touched;
}

const GENERIC_VENUES = new Set(["pmc", "pubmed", "europe pmc", "europepmc", "web_search", "doi", "crossref", "openalex"]);
function isGenericVenue(value: string | null | undefined): boolean {
	return !value || GENERIC_VENUES.has(value.trim().toLowerCase());
}

export function reconstructAbstractInvertedIndex(index: unknown): string | undefined {
	if (!index || typeof index !== "object" || Array.isArray(index)) return undefined;
	const tokens: string[] = [];
	for (const [word, positions] of Object.entries(index as Record<string, unknown>)) {
		if (!Array.isArray(positions)) continue;
		for (const pos of positions) {
			if (typeof pos === "number" && Number.isInteger(pos) && pos >= 0 && pos < 20_000) {
				tokens[pos] = word;
			}
		}
	}
	const joined = tokens.filter((t) => typeof t === "string" && t.length > 0).join(" ").replace(/\s+/gu, " ").trim();
	return joined.length > 0 ? joined : undefined;
}

async function fetchOpenAlexWorksByDois(dois: string[]): Promise<Record<string, unknown>[]> {
	const url = new URL("https://api.openalex.org/works");
	url.searchParams.set("filter", `doi:${dois.map((d) => `https://doi.org/${d}`).join("|")}`);
	url.searchParams.set("per-page", String(Math.min(50, Math.max(dois.length, 10))));
	const apiKey = (readEnvFallbackValue("OPENALEX_API_KEY", process.env) ?? "").trim();
	if (apiKey) url.searchParams.set("api_key", apiKey);

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), OPENALEX_TIMEOUT_MS);
	try {
		const res = await fetch(url, {
			headers: { accept: "application/json", "user-agent": "katip-science-database-search/1.0 (https://github.com/hypsunk/katip)" },
			signal: controller.signal,
		});
		if (!res.ok) {
			const msg = `OpenAlex toplu DOI isteği başarısız: HTTP ${res.status} ${res.statusText}`;
			throw new Error(apiKey ? msg.replaceAll(apiKey, "[redacted]") : msg);
		}
		const payload = asObj(await res.json());
		return Array.isArray(payload.results) ? payload.results.map((item) => asObj(item)) : [];
	} catch (error) {
		const rawMsg = error instanceof Error ? error.message : String(error);
		throw new Error(apiKey ? rawMsg.replaceAll(apiKey, "[redacted]") : rawMsg);
	} finally {
		clearTimeout(timer);
	}
}

export async function enrichRecordsByDoiBatch(input: {
	records: CanonicalRecord[];
	newlyAddedRecords?: Set<CanonicalRecord>;
	batchOpenAlexLookupFn?: OpenAlexBatchLookupFn;
	logReceipt: AbstractReceiptLogger;
	queryLog: QueryLogEntry[];
	signal?: AbortSignal;
}): Promise<{ requested: number; enriched: number; errors: number }> {
	const byDoi = new Map<string, ReconcileRecord[]>();
	for (const record of input.records) {
		if (!record.doi) continue;
		const r = record as ReconcileRecord;
		if (r.abstractEnriched === true && !input.newlyAddedRecords?.has(record)) continue;
		const biomed = isBiomedicalRecord(r);
		const hasVenue = Boolean(r.venue && !isGenericVenue(r.venue));
		const hasOaInfo = Boolean(r.oaStatus || r.openAccessPdf);
		const hasCitations = r.citationCount !== null && r.citationCount !== undefined;
		const needsWork = biomed
			? !r.abstract || !hasVenue || !r.pmid || r.authors.length === 0 || !r.openAccessPdf || !r.studyDesign || !r.oaStatus || r.referencedWorksCount == null
			: !r.abstract || !hasOaInfo || !hasVenue || !hasCitations;
		if (!needsWork) {
			r.abstractEnriched = true;
			continue;
		}
		const key = record.doi.toLowerCase();
		const bucket = byDoi.get(key) ?? [];
		bucket.push(r);
		byDoi.set(key, bucket);
	}
	const dois = [...byDoi.keys()];
	if (dois.length === 0) return { requested: 0, enriched: 0, errors: 0 };

	const lookupFn = input.batchOpenAlexLookupFn ?? fetchOpenAlexWorksByDois;
	const chunks: string[][] = [];
	for (let offset = 0; offset < dois.length; offset += OPENALEX_DOI_BATCH_SIZE) {
		chunks.push(dois.slice(offset, offset + OPENALEX_DOI_BATCH_SIZE));
	}
	let enriched = 0;
	let errors = 0;
	let chunkCursor = 0;

	const processChunk = async (chunk: string[]) => {
		if (input.signal?.aborted) throw new Error("İşlem kullanıcı tarafından iptal edildi.");
		const queryLabel = `${chunk.length} DOI (toplu üstveri/özet)`;
		try {
			const works = await lookupFn(chunk);
			let chunkEnriched = 0;
			for (const rawWork of works) {
				const work = asObj(rawWork);
				const ids = asObj(work.ids);
				const doi = normalizeDoi(work.doi ?? ids.doi);
				if (!doi) continue;
				const targets = byDoi.get(doi.toLowerCase()) ?? [];
				if (targets.length === 0) continue;

				const abstract = cleanStr(work.abstract) ?? reconstructAbstractInvertedIndex(work.abstract_inverted_index);
				const primaryLoc = asObj(work.primary_location);
				const sourceObj = asObj(primaryLoc.source);
				const venue = cleanStr(sourceObj.display_name) ?? cleanStr(work.venue);
				const pmid = normalizePmid(ids.pmid ?? work.pmid);
				const pmcid = normalizePmcid(ids.pmcid ?? work.pmcid);
				const bestOa = asObj(work.best_oa_location);
				const openAccessObj = asObj(work.open_access);
				const openAccessCamel = asObj(work.openAccess);
				const directPdf = cleanStr(bestOa.pdf_url) ?? cleanStr(work.bestOaPdfUrl) ?? cleanStr(work.openAccessPdf);
				const oaUrl = cleanStr(openAccessObj.oa_url) ?? cleanStr(openAccessCamel.url) ?? cleanStr(work.oaLandingUrl);
				const oaPdf = directPdf ?? (oaUrl && isLikelyPdfUrl(oaUrl) ? oaUrl : undefined);
				const oaLandingUrl = cleanStr(bestOa.landing_page_url) ?? (oaUrl && !isLikelyPdfUrl(oaUrl) ? oaUrl : undefined);
				const oaStatus = cleanStr(openAccessObj.oa_status) ?? cleanStr(openAccessCamel.status) ?? cleanStr(work.oaStatus);
				const referencedWorksCount =
					typeof work.referenced_works_count === "number" && Number.isFinite(work.referenced_works_count)
						? work.referenced_works_count
						: typeof work.referencedWorksCount === "number" && Number.isFinite(work.referencedWorksCount)
							? work.referencedWorksCount
							: Array.isArray(work.referenced_works)
								? work.referenced_works.length
								: undefined;
				const biblio = asObj(work.biblio);
				const volume = cleanStr(biblio.volume) ?? cleanStr(work.volume);
				const issue = cleanStr(biblio.issue) ?? cleanStr(work.issue);
				const firstPage = cleanStr(biblio.first_page);
				const lastPage = cleanStr(biblio.last_page);
				const pages = (firstPage && lastPage ? (firstPage === lastPage ? firstPage : `${firstPage}-${lastPage}`) : firstPage) ?? cleanStr(biblio.pages) ?? cleanStr(work.pages);
				const publicationTypes = collectPubTypes([work.type, work.type_crossref, work.publicationTypes, work.publication_types]);
				const isPreprint =
					work.type === "preprint" || work.type_crossref === "posted-content" ||
					cleanStr(sourceObj.type)?.toLowerCase() === "repository" || work.isPreprint === true;
				const isRetracted = work.is_retracted === true || work.isRetracted === true;
				const studyDesign = classifyStudyDesign(publicationTypes, cleanStr(work.title) ?? targets[0]?.title, isPreprint);
				const authors = Array.isArray(work.authorships)
					? work.authorships.map((a) => cleanStr(asObj(asObj(a).author).display_name)).filter((n): n is string => Boolean(n)).slice(0, 12)
					: [];
				const citedBy = typeof work.cited_by_count === "number" && Number.isFinite(work.cited_by_count) ? work.cited_by_count : null;

				for (const target of targets) {
					let touched = false;
					if (abstract && (!target.abstract || abstract.length > target.abstract.length)) { target.abstract = abstract; touched = true; }
					if (venue && !isGenericVenue(venue) && (!target.venue || isGenericVenue(target.venue))) { target.venue = venue; touched = true; }
					if (pmid && !target.pmid) { target.pmid = pmid; touched = true; }
					if (pmcid && !target.pmcid) { target.pmcid = pmcid; touched = true; }
					if (authors.length > 0 && target.authors.length === 0) { target.authors = authors; touched = true; }
					if (oaPdf && !target.openAccessPdf) { target.openAccessPdf = oaPdf; touched = true; }
					if (citedBy !== null && (target.citationCount === null || citedBy > target.citationCount)) target.citationCount = citedBy;
					if (isRetracted) {
						target.retracted = true;
						if (target.integrity !== "retracted") { target.integrity = "retracted"; touched = true; }
						if (!Array.isArray(target.integrityNotices)) target.integrityNotices = [];
						if (!target.integrityNotices.some((n) => n.type === "retraction" && n.source === "openalex")) {
							target.integrityNotices.push({ type: "retraction", source: "openalex" });
						}
					}
					if (applyStudyMetadata(target, { publicationTypes, studyDesign, isPreprint, oaStatus, oaLandingUrl, referencedWorksCount, volume, issue, pages })) touched = true;
					if (touched) chunkEnriched += 1;
				}
			}
			for (const doi of chunk) {
				for (const target of byDoi.get(doi) ?? []) {
					target.abstractEnriched = true;
					if (target.pmid && !target.abstract) pendingPubmedAbstractCheck.add(target);
				}
			}
			enriched += chunkEnriched;
			input.logReceipt({ source: "openalex", query: queryLabel, status: works.length > 0 ? "ok" : "empty", results: works.length, channels: ["openalex"] });
			input.queryLog.push({
				stage: "kimlik", source: "openalex", query: queryLabel, status: chunkEnriched > 0 ? "ok" : "empty",
				returned: works.length, used: chunkEnriched,
				reason: chunkEnriched > 0 ? `${chunkEnriched} kaydın eksik üstveri/özet alanı OpenAlex toplu DOI ile tamamlandı` : "OpenAlex toplu sorguda ek eksik alan bulunamadı",
			});
		} catch (error) {
			errors += 1;
			const message = error instanceof Error ? error.message : String(error);
			input.logReceipt({ source: "openalex", query: queryLabel, status: "error", results: 0, channels: ["openalex"], error: message });
			input.queryLog.push({ stage: "kimlik", source: "openalex", query: queryLabel, status: "error", returned: 0, used: 0, reason: message.slice(0, 140) });
		}
	};

	const workerCount = Math.min(OPENALEX_BATCH_CONCURRENCY, chunks.length);
	await Promise.all(
		Array.from({ length: workerCount }, async () => {
			while (chunkCursor < chunks.length) {
				const chunk = chunks[chunkCursor++]!;
				await processChunk(chunk);
			}
		}),
	);

	return { requested: dois.length, enriched, errors };
}

export type AbstractSearchFn = (params: ScienceDatabaseSearchParams) => Promise<Record<string, unknown>>;

export type AbstractReceiptLogger = (entry: {
	source: string;
	query: string;
	status: "ok" | "empty" | "error";
	results: number;
	channels?: string[];
	error?: string;
}) => void;

export async function fillMissingPubmedAbstracts(input: {
	records: CanonicalRecord[];
	newlyAddedRecords?: Set<CanonicalRecord>;
	searchFn: AbstractSearchFn;
	logReceipt: AbstractReceiptLogger;
	queryLog: QueryLogEntry[];
	signal?: AbortSignal;
}): Promise<{ requested: number; filled: number; errors: number }> {
	const byPmid = new Map<string, ReconcileRecord[]>();
	for (const record of input.records) {
		if (!record.pmid || (record.abstract && record.abstract.trim().length > 0)) continue;
		const r = record as ReconcileRecord;
		if (r.abstractEnriched === true && !pendingPubmedAbstractCheck.has(record) && !input.newlyAddedRecords?.has(record)) {
			continue;
		}
		const pmid = normalizePmid(record.pmid);
		if (!pmid) continue;
		const bucket = byPmid.get(pmid) ?? [];
		bucket.push(r);
		byPmid.set(pmid, bucket);
	}
	const pmids = [...byPmid.keys()];
	if (pmids.length === 0) return { requested: 0, filled: 0, errors: 0 };

	let filled = 0;
	let errors = 0;
	for (let offset = 0; offset < pmids.length; offset += PUBMED_ABSTRACT_BATCH_SIZE) {
		if (input.signal?.aborted) throw new Error("İşlem kullanıcı tarafından iptal edildi.");
		const chunk = pmids.slice(offset, offset + PUBMED_ABSTRACT_BATCH_SIZE);
		const query = `metadata:${chunk.join(",")}`;
		try {
			const res = await input.searchFn({ source: "pubmed", query, limit: chunk.length });
			const hits = Array.isArray(res.results) ? res.results : [];
			input.logReceipt({
				source: "pubmed",
				query,
				status: hits.length > 0 ? "ok" : "empty",
				results: hits.length,
				channels: ["pubmed"],
			});
			let chunkFilled = 0;
			for (const rawHit of hits) {
				if (!rawHit || typeof rawHit !== "object") continue;
				const hit = rawHit as Record<string, unknown>;
				const pmid = normalizePmid(hit.pmid);
				const abstract = typeof hit.abstract === "string" ? hit.abstract.replace(/\s+/gu, " ").trim() : "";
				if (!pmid) continue;
				const publicationTypes = collectPubTypes([hit.articleTypes, hit.publicationTypes]);
				const citationObj = asObj(hit.citation);
				const volume = cleanStr(citationObj.volume) ?? cleanStr(hit.volume);
				const issue = cleanStr(citationObj.issue) ?? cleanStr(hit.issue);
				const pages = cleanStr(citationObj.pages) ?? cleanStr(hit.pages);
				const pmcid = normalizePmcid(hit.pmcid);
				const doi = normalizeDoi(hit.doi);
				for (const target of byPmid.get(pmid) ?? []) {
					if (abstract && (!target.abstract || abstract.length > target.abstract.length)) {
						target.abstract = abstract;
						chunkFilled += 1;
					}
					if (pmcid && !target.pmcid) target.pmcid = pmcid;
					if (doi && !target.doi) {
						target.doi = doi;
						target.doiUrl = `https://doi.org/${doi}`;
					}
					const studyDesign = classifyStudyDesign(publicationTypes, target.title, target.isPreprint);
					applyStudyMetadata(target, { publicationTypes, studyDesign, volume, issue, pages });
				}
			}
			for (const pmid of chunk) {
				for (const target of byPmid.get(pmid) ?? []) {
					target.abstractEnriched = true;
					pendingPubmedAbstractCheck.delete(target);
				}
			}
			filled += chunkFilled;
			input.queryLog.push({
				stage: "kimlik",
				source: "pubmed",
				query: `${chunk.length} PMID (${chunk[0]}…)`,
				status: chunkFilled > 0 ? "ok" : "empty",
				returned: hits.length,
				used: chunkFilled,
				reason: chunkFilled > 0 ? `${chunkFilled} kaydın özeti toplu efetch ile tamamlandı` : "efetch yanıtında özet bulunamadı",
			});
		} catch (error) {
			errors += 1;
			const message = error instanceof Error ? error.message : String(error);
			input.logReceipt({ source: "pubmed", query, status: "error", results: 0, channels: ["pubmed"], error: message });
			input.queryLog.push({
				stage: "kimlik",
				source: "pubmed",
				query: `${chunk.length} PMID`,
				status: "error",
				returned: 0,
				used: 0,
				reason: message.slice(0, 140),
			});
		}
	}
	return { requested: pmids.length, filled, errors };
}

function upsertChannelStat(stats: ChannelStat[], next: ChannelStat): void {
	const index = stats.findIndex((item) => item.channel === next.channel);
	if (index >= 0) stats[index] = next;
	else stats.push(next);
}

const STALE_NA_DETAILS = new Set(["web araması yapılmadı", "alpha_search çağrılmadı"]);

export function normalizeChannelStatCounts(stat: ChannelStat): ChannelStat {
	if (typeof stat.returned === "number" && typeof stat.totalCount === "number" && stat.totalCount < stat.returned) {
		const note = `tekil sorgu üst sınırı: ${stat.totalCount}`;
		const detail = stat.detail ? (stat.detail.includes(note) ? stat.detail : `${stat.detail}; ${note}`) : note;
		return { ...stat, totalCount: stat.returned, detail };
	}
	return stat;
}

function applyLedgerChannelStat(
	channelStats: ChannelStat[],
	receipts: ReturnType<typeof readChannelReceipts>,
	extraRecords: Array<{ source?: "web_search" | "alpha_search" }> | undefined,
	channel: "web_search" | "alpha_search",
	label: string,
	emptyDetail: string,
): void {
	const matching = receipts.filter(
		(entry) => entry.tool === channel || entry.source === channel || (Array.isArray(entry.channels) && entry.channels.includes(channel)),
	);
	const addedExtras = (extraRecords ?? []).filter((item) => item?.source === channel);
	if (matching.length > 0) {
		const hasNonError = matching.some((entry) => entry.status === "ok" || entry.status === "empty");
		const total = matching.reduce((sum, entry) => sum + (typeof entry.results === "number" ? entry.results : 0), 0);
		upsertChannelStat(channelStats, {
			channel,
			status: hasNonError ? (total > 0 ? "ok" : "empty") : "error",
			returned: total,
			detail: `${matching.length} ${label}`,
		});
	} else if (addedExtras.length > 0) {
		upsertChannelStat(channelStats, {
			channel,
			status: "ok",
			returned: addedExtras.length,
			detail: `${addedExtras.length} ek ${channel === "alpha_search" ? "alphaXiv" : "web"} kaydı eklendi`,
		});
	} else {
		const existing = channelStats.find((item) => item.channel === channel);
		if (!existing) {
			upsertChannelStat(channelStats, { channel, status: "n/a", returned: null, detail: emptyDetail });
		} else if (existing.status === "n/a" && STALE_NA_DETAILS.has(existing.detail)) {
			upsertChannelStat(channelStats, { ...existing, detail: emptyDetail });
		}
	}
}

/**
 * Tekrarlanan `katip_kimlik_uzlastir` çağrılarında kanal istatistiklerini yalnız son
 * delta yerine tüm `inventory.records` üzerindeki kalıcı durumlardan toplar.
 */
export function summarizeAccessChannelStats(
	records: CanonicalRecord[],
	options: { unpaywallEmail: string; skipSciDb: boolean; integrityErrors: number },
): {
	arxiv: { status: "ok" | "empty" | "blocked" | "error" | "n/a"; returned: number | null; detail: string; found: number; notFound: number; errors: number };
	scidb: { status: "ok" | "empty" | "blocked" | "error" | "n/a"; returned: number | null; detail: string; found: number; blocked: number };
	unpaywall: { status: "ok" | "empty" | "blocked" | "error" | "n/a"; returned: number | null; detail: string; oa: number; closed: number };
	integrity: { status: "ok" | "empty" | "blocked" | "error" | "n/a"; returned: number | null; detail: string; checked: number; retracted: number };
	totalUniqueDois: number;
} {
	const doiRecords = new Map<string, CanonicalRecord>();
	for (const rec of records) {
		if (rec.doi && !doiRecords.has(rec.doi)) doiRecords.set(rec.doi, rec);
	}
	const uniqueList = [...doiRecords.values()];
	const totalUniqueDois = uniqueList.length;

	let arxivFound = 0;
	let arxivNotFound = 0;
	let arxivErrors = 0;
	let scidbFound = 0;
	let scidbNotFound = 0;
	let scidbCircuitBlocked = 0;
	let scidbBudgetSkipped = 0;
	let scidbErrors = 0;
	let uwOa = 0;
	let uwClosed = 0;
	let uwErrors = 0;
	let uwBlocked = 0;
	let intChecked = 0;
	let intUnknownChecked = 0;
	let intRetracted = 0;

	for (const rec of uniqueList) {
		if (rec.arxivDoiStatus === "found") arxivFound += 1;
		else if (rec.arxivDoiStatus === "not_found") arxivNotFound += 1;
		else if (rec.arxivDoiStatus === "error") arxivErrors += 1;

		if (rec.scidbStatus === "found") scidbFound += 1;
		else if (rec.scidbStatus === "not_found") scidbNotFound += 1;
		else if (rec.scidbStatus === "blocked") {
			if ((rec as ReconcileRecord).scidbSkipReason === "budget_timeout") scidbBudgetSkipped += 1;
			else scidbCircuitBlocked += 1;
		} else if (rec.scidbStatus === "error") scidbErrors += 1;

		if (rec.unpaywallStatus === "oa") uwOa += 1;
		else if (rec.unpaywallStatus === "closed") uwClosed += 1;
		else if (rec.unpaywallStatus === "blocked") uwBlocked += 1;
		else if (rec.unpaywallStatus === "error") uwErrors += 1;

		if (typeof rec.integrity === "string" && rec.integrity !== "unknown") {
			intChecked += 1;
			if (rec.integrity === "retracted") intRetracted += 1;
		} else if ((rec as CanonicalRecord & { integrityChecked?: boolean }).integrityChecked === true) {
			intUnknownChecked += 1;
		}
	}

	const arxivDirectCount = records.filter((r) => !r.doi && r.arxivDoiStatus === "found").length;
	const arxivResolvedCount = records.filter((r) => r.doiResolution === "arxiv").length;
	const arxivChecked = arxivFound + arxivNotFound + arxivErrors + arxivDirectCount;
	const arxivMajorityError = arxivErrors > 0 && arxivErrors > (arxivFound + arxivNotFound + arxivDirectCount);
	const arxivStatus: "ok" | "empty" | "error" | "n/a" =
		arxivChecked === 0 && arxivResolvedCount === 0
			? "n/a"
			: arxivMajorityError
				? "error"
				: arxivFound > 0 || arxivDirectCount > 0 || arxivResolvedCount > 0
					? "ok"
					: arxivErrors > 0 && arxivNotFound === 0
						? "error"
						: "empty";

	const scidbBlocked = scidbCircuitBlocked + scidbBudgetSkipped;
	const scidbChecked = scidbFound + scidbNotFound + scidbBlocked + scidbErrors;
	const scidbStatus: "ok" | "empty" | "blocked" | "error" | "n/a" =
		scidbChecked === 0
			? "n/a"
			: scidbFound > 0
				? "ok"
				: scidbBlocked > 0 && scidbNotFound === 0
					? "blocked"
					: scidbErrors === scidbChecked
						? "error"
						: "empty";

	const uwChecked = uwOa + uwClosed + uwErrors;
	const uwStatus: "ok" | "empty" | "blocked" | "error" | "n/a" =
		totalUniqueDois === 0
			? "n/a"
			: !options.unpaywallEmail && uwChecked === 0
				? "blocked"
				: uwOa > 0
					? "ok"
					: uwErrors > 0 && uwClosed === 0
						? "error"
						: uwClosed > 0
							? "empty"
							: uwBlocked > 0
								? "blocked"
								: "n/a";

	const intTotalQueried = intChecked + intUnknownChecked;
	const intStatus: "ok" | "error" | "n/a" =
		totalUniqueDois === 0 ? "n/a" : options.integrityErrors > 0 && intTotalQueried === 0 ? "error" : "ok";

	return {
		totalUniqueDois,
		arxiv: {
			status: arxivStatus,
			returned: arxivStatus === "n/a" ? null : arxivFound + arxivDirectCount,
			detail:
				arxivStatus === "n/a"
					? "DOI veya arXiv kimliği yok"
					: `${arxivFound + arxivNotFound + arxivErrors} DOI sorgulandı (${arxivFound} eşleşti, ${arxivNotFound} not_found${arxivErrors > 0 ? `, ${arxivErrors} hata` : ""}${arxivMajorityError && (arxivFound > 0 || arxivDirectCount > 0) ? " — kısmi hata" : ""})`,
			found: arxivFound,
			notFound: arxivNotFound,
			errors: arxivErrors,
		},
		scidb: {
			status: scidbStatus,
			returned: scidbStatus === "n/a" ? null : scidbFound,
			detail:
				scidbChecked === 0
					? options.skipSciDb
						? "SciDB taraması atlandı"
						: totalUniqueDois === 0
							? "DOI yok"
							: "açık erişim/PMC/arXiv mevcut; SciDB gerekmedi"
					: `${scidbChecked} DOI (${scidbFound} çözüldü, ${scidbNotFound} bulunamadı${scidbErrors > 0 ? `, ${scidbErrors} hata` : ""}${scidbCircuitBlocked > 0 ? `, ${scidbCircuitBlocked} devre kesiciyle atlandı` : ""}${scidbBudgetSkipped > 0 ? `, ${scidbBudgetSkipped} süre bütçesiyle atlandı` : ""})`,
			found: scidbFound,
			blocked: scidbBlocked,
		},
		unpaywall: {
			status: uwStatus,
			returned: uwStatus === "n/a" || uwStatus === "blocked" ? null : uwOa,
			detail:
				totalUniqueDois === 0
					? "DOI yok"
					: uwStatus === "blocked"
						? "UNPAYWALL_EMAIL ayarlanmamış"
						: `${uwChecked} DOI (${uwOa} açık erişim, ${uwClosed} kapalı${uwErrors > 0 ? `, ${uwErrors} hata` : ""})`,
			oa: uwOa,
			closed: uwClosed,
		},
		integrity: {
			status: intStatus,
			returned: intStatus === "n/a" ? null : intTotalQueried,
			detail:
				intStatus === "n/a"
					? "DOI yok"
					: intUnknownChecked > 0
						? `${intTotalQueried} DOI denetlendi (${intRetracted} geri çekilmiş, ${intUnknownChecked} bilinmeyen)`
						: `${intChecked} DOI denetlendi (${intRetracted} geri çekilmiş)`,
			checked: intTotalQueried,
			retracted: intRetracted,
		},
	};
}

/** Tüm `inventory.records` ve defter makbuzları üzerinden `channelStats` dizisini günceller. */
export function updateReconcileChannelStats(input: {
	channelStats: ChannelStat[];
	records: CanonicalRecord[];
	receipts: ReturnType<typeof readChannelReceipts>;
	extraRecords?: Array<{ source?: "web_search" | "alpha_search" }>;
	crossrefTried: number;
	crossrefSolved: number;
	crossrefErrors: number;
	openalexFallbackSolved: number;
	unpaywallEmail: string;
	skipSciDb: boolean;
	integrityErrors: number;
	workflow?: string | null;
	mode?: string | null;
}): ReturnType<typeof summarizeAccessChannelStats> {
	const { channelStats } = input;
	const prevCrossref = channelStats.find((item) => item.channel === "crossref");
	if (input.crossrefTried === 0) {
		if (prevCrossref && prevCrossref.status !== "n/a") {
			const note = "künye uzlaştırma: tüm kayıtlarda DOI zaten mevcut";
			const detail = prevCrossref.detail ? (prevCrossref.detail.includes(note) ? prevCrossref.detail : `${prevCrossref.detail}; ${note}`) : note;
			upsertChannelStat(channelStats, { ...prevCrossref, detail });
		} else {
			upsertChannelStat(channelStats, { channel: "crossref", status: "n/a", returned: null, detail: "tüm kayıtlarda DOI zaten mevcut" });
		}
	} else {
		const reconcileStatus: ChannelStat["status"] =
			input.crossrefErrors === input.crossrefTried ? "error" : input.crossrefSolved > 0 ? "ok" : "empty";
		const reconcileDetail = `${input.crossrefTried} künye sorgusu (${input.crossrefSolved} DOI çözüldü${input.openalexFallbackSolved > 0 ? `, +${input.openalexFallbackSolved} OpenAlex` : ""})`;
		if (prevCrossref && prevCrossref.status !== "n/a") {
			const mergedStatus: ChannelStat["status"] =
				prevCrossref.status === "ok" || reconcileStatus === "ok" ? "ok" : prevCrossref.status === "empty" ? "empty" : reconcileStatus;
			const mergedReturned = prevCrossref.returned != null ? prevCrossref.returned + input.crossrefSolved : input.crossrefSolved;
			const mergedDetail = prevCrossref.detail ? `${prevCrossref.detail}; ${reconcileDetail}` : reconcileDetail;
			upsertChannelStat(channelStats, {
				channel: "crossref",
				status: mergedStatus,
				returned: mergedReturned,
				...(prevCrossref.totalCount !== undefined ? { totalCount: prevCrossref.totalCount } : {}),
				detail: mergedDetail,
			});
		} else {
			upsertChannelStat(channelStats, { channel: "crossref", status: reconcileStatus, returned: input.crossrefSolved, detail: reconcileDetail });
		}
	}

	const aggStats = summarizeAccessChannelStats(input.records, {
		unpaywallEmail: input.unpaywallEmail,
		skipSciDb: input.skipSciDb,
		integrityErrors: input.integrityErrors,
	});
	upsertChannelStat(channelStats, { channel: "arxiv", ...aggStats.arxiv });
	upsertChannelStat(channelStats, { channel: "scidb", ...aggStats.scidb });
	upsertChannelStat(channelStats, { channel: "unpaywall", ...aggStats.unpaywall });
	upsertChannelStat(channelStats, { channel: "integrity", ...aggStats.integrity });
	const isQuickMode = input.workflow === "hizli" || input.mode === "hizli";
	const citationsDetail = isQuickMode ? "hızlı taramada kullanılmaz" : "bu koşuda çalıştırılmadı";
	const prevCitations = channelStats.find((item) => item.channel === "citations");
	if (!prevCitations) {
		upsertChannelStat(channelStats, { channel: "citations", status: "n/a", returned: null, detail: citationsDetail });
	} else if (!isQuickMode && prevCitations.status === "n/a" && prevCitations.detail === "hızlı taramada kullanılmaz") {
		upsertChannelStat(channelStats, { ...prevCitations, detail: "bu koşuda çalıştırılmadı" });
	}
	if (!channelStats.some((item) => item.channel === "merge")) {
		upsertChannelStat(channelStats, { channel: "merge", status: "n/a", returned: null, detail: "envanter motoru ile tekilleştirildi" });
	}
	applyLedgerChannelStat(channelStats, input.receipts, input.extraRecords, "web_search", "web araması", "henüz çalıştırılmadı");
	applyLedgerChannelStat(channelStats, input.receipts, input.extraRecords, "alpha_search", "alphaXiv araması", "henüz çalıştırılmadı");
	for (let idx = 0; idx < channelStats.length; idx += 1) {
		channelStats[idx] = normalizeChannelStatCounts(channelStats[idx]!);
	}
	return aggStats;
}
