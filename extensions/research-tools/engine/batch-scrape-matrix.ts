// `/scrape` matris ve paralelleştirme yardımcıları:
// dil-akıllı kanal yönlendirme, 3 işçili Adım 3a eksik-DOI çözümleme,
// 6 kaynaklı toplu DOI zenginleştirme, PMCID tam metin bağları ve ~/.katip/.env yedeği.
import {
	EN_ONLY_DISCOVERY_CHANNELS,
	MULTILINGUAL_DISCOVERY_CHANNELS,
	normalizeArxivId,
	normalizeDoi,
	normalizePmcid,
	normalizePmid,
	verifyMetadataMatch,
	type ScrapeProvenanceRow,
	type ScrapeRecord,
} from "../../../scripts/lib/research/index.mjs";
import { asObj, cleanStr } from "../../../scripts/lib/research/inventory-biblio.mjs";
import { withNcbiRateLimit } from "../databases/ncbi-rate-limit.js";
import { fetchDataCiteBatch } from "../databases/science-database-datacite.js";
import {
	EUROPE_PMC_REST_BASE,
	fetchEuropePmcPostJson,
	stripXmlTagsPreservingInequalities,
} from "../databases/science-database-europepmc-http.js";
import {
	postSemanticScholar,
	ScienceDatabaseRequestError,
	SEMANTIC_SCHOLAR_BASE,
} from "../databases/science-database-http.js";
import { parsePubmedArticles } from "../databases/science-database-pubmed-parsers.js";
import { withCrossrefPacing, type ScienceDatabaseSearchParams } from "../databases/science-databases.js";
import type { ToolProgressReporter } from "../ui/tool-progress.js";
import { runWithBoundedConcurrency } from "../shared.js";
import {
	attachPmcFullTextLinks,
	buildPmcFullTextLinks,
	checkAborted,
	chunkArray,
	fetchJsonWithTimeout,
	fetchTextWithTimeout,
	hydrateOpenAlexBatch,
	MAX_RESPONSE_BYTES,
	readResearchEnvValue,
	readResponseTextLimited,
	resolvePmcFullTextLinks,
	sleepWithSignal,
	type PmcFullTextLinks,
} from "./batch-doi-enrich.js";

export {
	attachPmcFullTextLinks,
	buildPmcFullTextLinks,
	MAX_RESPONSE_BYTES,
	readResearchEnvValue,
	readResponseTextLimited,
	resolvePmcFullTextLinks,
	type PmcFullTextLinks,
};

const ABORT_MESSAGE = "İşlem kullanıcı tarafından iptal edildi.";
const isAbortError = (error: unknown): boolean =>
	Boolean(error && typeof error === "object" && ((error as { name?: unknown }).name === "AbortError" || (error instanceof Error && error.message === ABORT_MESSAGE)));

const S2_BATCH_CHUNK = 100;
const PUBMED_BATCH_CHUNK = 25;
const EUROPE_PMC_BATCH_CHUNK = 25;
const CROSSREF_BATCH_CHUNK = 20;
const S2_BATCH_FIELDS = "title,year,authors,venue,journal,externalIds,openAccessPdf,abstract,url";

const EN_ONLY_SET = new Set<string>(EN_ONLY_DISCOVERY_CHANNELS);
const MULTILINGUAL_SET = new Set<string>(MULTILINGUAL_DISCOVERY_CHANNELS);

export interface DiscoveryVariant {
	lang: string;
	text: string;
	label: string;
	enText?: string;
}

export type BatchHydratorSource = "openalex" | "semanticscholar" | "pubmed" | "europepmc" | "crossref" | "datacite";

export const BATCH_HYDRATOR_SOURCES: readonly BatchHydratorSource[] = [
	"openalex",
	"semanticscholar",
	"pubmed",
	"europepmc",
	"crossref",
	"datacite",
];

export type BatchDoiHydratorFn = (
	dois: string[],
	context: { workspaceRoot?: string; signal?: AbortSignal },
) => Promise<Map<string, Record<string, unknown>>>;

export type BatchHydrators = Partial<Record<BatchHydratorSource, BatchDoiHydratorFn>>;

export interface BatchedDoiHydrationInput {
	dois: string[];
	workspaceRoot?: string;
	batchHydrators?: BatchHydrators;
	signal?: AbortSignal;
	progress?: ToolProgressReporter;
}

export interface BatchedDoiHydrationOutput {
	recordsByDoi: Map<string, Array<{ source: BatchHydratorSource; raw: Record<string, unknown> }>>;
	provenanceRows: ScrapeProvenanceRow[];
	arxivIdsByDoi: Map<string, string>;
}

export interface ResolveMissingDoisOptions {
	records: ScrapeRecord[];
	searchFn: (params: ScienceDatabaseSearchParams) => Promise<Record<string, unknown>>;
	extractRecord: (raw: unknown, source: string) => ScrapeRecord;
	mergeInto: (target: ScrapeRecord, incoming: ScrapeRecord) => void;
	provenanceRows: ScrapeProvenanceRow[];
	attemptedArxivIds: Set<string>;
	concurrency?: number;
	progress?: ToolProgressReporter;
	signal?: AbortSignal;
}

function asArray(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

/** EN-only kanallara yalnız EN varyantlarını, çok dilli kanallara TR + EN varyantlarını yönlendirir. */
export function routeVariantsForChannel(
	channel: string,
	activeVariants: readonly DiscoveryVariant[],
): { run: DiscoveryVariant[]; skipped: DiscoveryVariant[] } {
	const key = channel.toLowerCase();
	if (EN_ONLY_SET.has(key) && !MULTILINGUAL_SET.has(key)) {
		const run: DiscoveryVariant[] = [];
		const skipped: DiscoveryVariant[] = [];
		for (const v of activeVariants) {
			if (v.lang.toUpperCase() === "EN") run.push(v);
			else if (v.enText) run.push({ ...v, lang: "EN", text: v.enText });
			else skipped.push(v);
		}
		if (run.length > 0) return { run, skipped };
	}
	return { run: [...activeVariants], skipped: [] };
}

async function hydrateSemanticScholarBatch(
	dois: string[],
	ctx: { workspaceRoot?: string; signal?: AbortSignal },
): Promise<Map<string, Record<string, unknown>>> {
	const out = new Map<string, Record<string, unknown>>();
	const url = new URL(`${SEMANTIC_SCHOLAR_BASE}/paper/batch`);
	url.searchParams.set("fields", S2_BATCH_FIELDS);

	for (const chunk of chunkArray(dois, S2_BATCH_CHUNK)) {
		checkAborted(ctx.signal);
		// `postSemanticScholar` shared quota lock + cross-process cooldown + 429 retry kullanır.
		const payload = await postSemanticScholar(url, { ids: chunk.map((d) => `DOI:${d}`) }, ctx.signal);
		checkAborted(ctx.signal);
		if (!Array.isArray(payload)) {
			// Dizi olmayan yanıt (ör. `{error: ...}`) sessiz boş sonuç değil, kanal hatasıdır.
			throw new Error(`Semantic Scholar toplu yanıtı dizi değil: ${JSON.stringify(payload ?? null).slice(0, 200)}`);
		}
		const items: unknown[] = payload;
		for (let idx = 0; idx < chunk.length; idx += 1) {
			const rawItem = items[idx];
			if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) continue;
			const item = rawItem as Record<string, unknown>;
			const ext = asObj(item.externalIds);
			const doi = normalizeDoi(ext.DOI) ?? chunk[idx]!;
			const journal = asObj(item.journal);
			const authors = asArray(item.authors)
				.map((a) => cleanStr(asObj(a).name))
				.filter((n): n is string => Boolean(n));
			out.set(chunk[idx]!.toLowerCase(), {
				title: cleanStr(item.title), authors, year: typeof item.year === "number" ? item.year : undefined,
				venue: cleanStr(item.venue) ?? cleanStr(journal.name), volume: cleanStr(journal.volume), pages: cleanStr(journal.pages),
				doi, doiUrl: `https://doi.org/${doi}`, arxivId: normalizeArxivId(ext.ArXiv),
				pmid: normalizePmid(ext.PubMed), pmcid: normalizePmcid(ext.PubMedCentral),
				abstract: cleanStr(item.abstract), openAccessPdf: cleanStr(asObj(item.openAccessPdf).url),
				url: cleanStr(item.url) ?? `https://doi.org/${doi}`,
			});
		}
	}
	return out;
}

function formatPubmedAuthors(rawAuthors: unknown): string[] {
	return asArray(rawAuthors)
		.map((entry) => {
			const a = asObj(entry);
			const collective = cleanStr(a.collectiveName);
			if (collective) return collective;
			const last = cleanStr(a.lastName);
			const fore = cleanStr(a.foreName) ?? cleanStr(a.initials);
			return last && fore ? `${last}, ${fore}` : (last ?? fore);
		})
		.filter((n): n is string => Boolean(n));
}

async function hydratePubMedBatch(
	dois: string[],
	ctx: { workspaceRoot?: string; signal?: AbortSignal },
): Promise<Map<string, Record<string, unknown>>> {
	const out = new Map<string, Record<string, unknown>>();
	const requested = new Set(dois.map((d) => d.toLowerCase()));
	const email = readResearchEnvValue("NCBI_EMAIL", ctx.workspaceRoot)?.trim();
	const apiKey = readResearchEnvValue("NCBI_API_KEY", ctx.workspaceRoot)?.trim();
	const idParams = { tool: "katip", ...(email ? { email } : {}), ...(apiKey ? { api_key: apiKey } : {}) };

	for (const chunk of chunkArray(dois, PUBMED_BATCH_CHUNK)) {
		checkAborted(ctx.signal);
		const esearchUrl = new URL("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi");
		esearchUrl.search = new URLSearchParams({
			db: "pubmed",
			retmode: "json",
			retmax: "100",
			term: chunk.map((d) => `"${d.replace(/"/g, '\\"')}"[AID]`).join(" OR "),
			...idParams,
		}).toString();
		const esearchPayload = asObj(await withNcbiRateLimit(esearchUrl, () => fetchJsonWithTimeout(esearchUrl, {}, ctx.signal)));
		const pmids = asArray(asObj(esearchPayload.esearchresult).idlist)
			.map((id) => cleanStr(String(id)))
			.filter((id): id is string => Boolean(id));
		if (pmids.length === 0) continue;

		checkAborted(ctx.signal);
		const efetchUrl = new URL("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi");
		efetchUrl.search = new URLSearchParams({ db: "pubmed", retmode: "xml", id: pmids.join(","), ...idParams }).toString();
		const efetchRes = await withNcbiRateLimit(efetchUrl, () =>
			fetchTextWithTimeout(efetchUrl, { headers: { accept: "application/xml,text/xml" } }, ctx.signal),
		);
		if (efetchRes.status < 200 || efetchRes.status >= 300) {
			throw new ScienceDatabaseRequestError(`PubMed efetch başarısız: ${efetchRes.status} ${efetchRes.statusText}`, efetchRes.status, efetchRes.retryAfterMs);
		}
		for (const article of parsePubmedArticles(efetchRes.text)) {
			const doi = normalizeDoi(article.doi);
			if (!doi || !requested.has(doi.toLowerCase())) continue;
			const journal = asObj(article.journal);
			const citation = asObj(article.citation);
			out.set(doi.toLowerCase(), {
				title: cleanStr(article.title), authors: formatPubmedAuthors(article.authors),
				year: cleanStr(asObj(article.publicationDate).year),
				venue: cleanStr(journal.title) ?? cleanStr(journal.isoAbbreviation),
				volume: cleanStr(citation.volume), issue: cleanStr(citation.issue), pages: cleanStr(citation.pages),
				doi, doiUrl: `https://doi.org/${doi}`, pmid: normalizePmid(article.pmid), pmcid: normalizePmcid(article.pmcid),
				language: cleanStr(article.language), abstract: cleanStr(article.abstract), url: cleanStr(article.url),
			});
		}
	}
	return out;
}

async function hydrateEuropePmcBatch(
	dois: string[],
	ctx: { workspaceRoot?: string; signal?: AbortSignal },
): Promise<Map<string, Record<string, unknown>>> {
	const out = new Map<string, Record<string, unknown>>();
	const requested = new Set(dois.map((d) => d.toLowerCase()));
	const postUrl = new URL(`${EUROPE_PMC_REST_BASE}/searchPOST`);

	await runWithBoundedConcurrency(chunkArray(dois, EUROPE_PMC_BATCH_CHUNK), 3, async (chunk) => {
		checkAborted(ctx.signal);
		const payload = await fetchEuropePmcPostJson(postUrl, {
			query: chunk.map((d) => `DOI:"${d.replace(/"/g, '\\"')}"`).join(" OR "),
			resultType: "core",
			pageSize: "100",
			format: "json",
		}, ctx.signal);
		for (const rawItem of asArray(asObj(payload.resultList).result)) {
			const item = asObj(rawItem);
			const doi = normalizeDoi(item.doi);
			if (!doi || !requested.has(doi.toLowerCase())) continue;
			const jInfo = asObj(item.journalInfo);
			const journal = asObj(jInfo.journal);
			const rawAbs = cleanStr(item.abstractText);
			const src = cleanStr(item.source);
			const id = cleanStr(item.id);
			const ftList = asArray(asObj(item.fullTextUrlList).fullTextUrl).map(asObj);
			const pdfEntry = ftList.find((u) => cleanStr(u.documentStyle)?.toLowerCase() === "pdf");
			const htmlEntry = ftList.find((u) => cleanStr(u.documentStyle)?.toLowerCase() === "html");
			out.set(doi.toLowerCase(), {
				title: cleanStr(item.title), authors: cleanStr(item.authorString),
				year: cleanStr(item.pubYear) ?? jInfo.yearOfPublication,
				venue: cleanStr(item.journalTitle) ?? cleanStr(journal.title) ?? cleanStr(journal.medlineAbbreviation),
				volume: cleanStr(jInfo.volume), issue: cleanStr(jInfo.issue), pages: cleanStr(item.pageInfo), type: cleanStr(item.pubType),
				doi, doiUrl: `https://doi.org/${doi}`, pmid: normalizePmid(item.pmid), pmcid: normalizePmcid(item.pmcid),
				isOpenAccess: item.isOpenAccess === "Y",
				abstract: rawAbs ? stripXmlTagsPreservingInequalities(rawAbs) || undefined : undefined,
				pdfUrl: cleanStr(pdfEntry?.url), fullTextUrl: cleanStr(htmlEntry?.url),
				url: src && id ? `https://europepmc.org/article/${encodeURIComponent(src)}/${encodeURIComponent(id)}` : `https://doi.org/${doi}`,
			});
		}
	});
	return out;
}

function crossrefYear(item: Record<string, unknown>): number | undefined {
	for (const key of ["published-print", "published-online", "issued"]) {
		const parts = asArray(asObj(item[key])["date-parts"])[0];
		if (Array.isArray(parts) && typeof parts[0] === "number" && Number.isInteger(parts[0])) return parts[0];
	}
	return undefined;
}

const CROSSREF_RETRY_STATUSES = new Set([429, 502, 503, 504]);

function mapCrossrefItem(item: Record<string, unknown>, requested: Set<string>, out: Map<string, Record<string, unknown>>): void {
	const doi = normalizeDoi(item.DOI);
	if (!doi || !requested.has(doi.toLowerCase())) return;
	const authors = asArray(item.author)
		.map((a) => {
			const obj = asObj(a);
			return [cleanStr(obj.given), cleanStr(obj.family)].filter(Boolean).join(" ") || cleanStr(obj.name);
		})
		.filter((n): n is string => Boolean(n));
	const rawAbs = cleanStr(item.abstract);
	out.set(doi.toLowerCase(), {
		title: cleanStr(asArray(item.title)[0]), authors, year: crossrefYear(item),
		venue: cleanStr(asArray(item["container-title"])[0]),
		volume: cleanStr(item.volume), issue: cleanStr(item.issue), pages: cleanStr(item.page), type: cleanStr(item.type),
		doi, doiUrl: `https://doi.org/${doi}`, url: cleanStr(item.URL) ?? `https://doi.org/${doi}`,
		license: cleanStr(asObj(asArray(item.license)[0]).URL),
		abstract: rawAbs ? stripXmlTagsPreservingInequalities(rawAbs) || undefined : undefined,
	});
}

async function fetchCrossrefSingleFallback(
	doi: string,
	mailto: string | undefined,
	requested: Set<string>,
	out: Map<string, Record<string, unknown>>,
	signal?: AbortSignal,
): Promise<void> {
	const url = new URL(`https://api.crossref.org/works/${doi.split("/").map(encodeURIComponent).join("/")}`);
	if (mailto) url.searchParams.set("mailto", mailto);
	try {
		const payload = asObj(await withCrossrefPacing(Boolean(mailto), () => fetchJsonWithTimeout(url, {}, signal)));
		const message = asObj(payload.message);
		if (Object.keys(message).length > 0) mapCrossrefItem(message, requested, out);
	} catch (err) {
		if (err instanceof ScienceDatabaseRequestError && err.status === 404) return;
		throw err;
	}
}

async function hydrateCrossrefBatch(
	dois: string[],
	ctx: { workspaceRoot?: string; signal?: AbortSignal },
): Promise<Map<string, Record<string, unknown>>> {
	const out = new Map<string, Record<string, unknown>>();
	const requested = new Set(dois.map((d) => d.toLowerCase()));
	const mailto =
		readResearchEnvValue("CROSSREF_MAILTO", ctx.workspaceRoot)?.trim() ||
		readResearchEnvValue("NCBI_EMAIL", ctx.workspaceRoot)?.trim();

	const batchDois: string[] = [];
	for (const d of dois) {
		if (d.includes(",")) {
			checkAborted(ctx.signal);
			await fetchCrossrefSingleFallback(d, mailto, requested, out, ctx.signal).catch((err) => {
				if (ctx.signal?.aborted) throw err;
			});
		} else {
			batchDois.push(d);
		}
	}

	for (const chunk of chunkArray(batchDois, CROSSREF_BATCH_CHUNK)) {
		checkAborted(ctx.signal);
		const url = new URL("https://api.crossref.org/works");
		url.search = new URLSearchParams({
			filter: chunk.map((d) => `doi:${d}`).join(","),
			rows: "50",
			...(mailto ? { mailto } : {}),
		}).toString();

		let payload: Record<string, unknown> | undefined;
		let lastError: unknown;
		for (let attempt = 1; attempt <= 3; attempt += 1) {
			try {
				payload = asObj(await withCrossrefPacing(Boolean(mailto), () => fetchJsonWithTimeout(url, {}, ctx.signal)));
				lastError = undefined;
				break;
			} catch (err) {
				lastError = err;
				const status = err instanceof ScienceDatabaseRequestError ? err.status : undefined;
				if (!status || !CROSSREF_RETRY_STATUSES.has(status) || attempt >= 3) break;
				const waitMs = err instanceof ScienceDatabaseRequestError && typeof err.retryAfterMs === "number"
					? Math.min(8_000, Math.max(0, err.retryAfterMs))
					: Math.min(8_000, 800 * (2 ** (attempt - 1)));
				await sleepWithSignal(waitMs, ctx.signal);
			}
		}
		if (lastError) {
			if (lastError instanceof ScienceDatabaseRequestError && lastError.status === 400) {
				for (const d of chunk) {
					checkAborted(ctx.signal);
					await fetchCrossrefSingleFallback(d, mailto, requested, out, ctx.signal).catch((err) => {
						if (ctx.signal?.aborted) throw err;
					});
				}
				continue;
			}
			throw lastError;
		}
		for (const rawItem of asArray(asObj(payload?.message).items)) {
			mapCrossrefItem(asObj(rawItem), requested, out);
		}
	}
	return out;
}

async function hydrateDataCiteBatch(
	dois: string[],
	ctx: { workspaceRoot?: string; signal?: AbortSignal },
): Promise<Map<string, Record<string, unknown>>> {
	checkAborted(ctx.signal);
	return (await fetchDataCiteBatch(dois, { signal: ctx.signal })).byDoi;
}

const DEFAULT_BATCH_HYDRATORS: Record<BatchHydratorSource, BatchDoiHydratorFn> = {
	openalex: hydrateOpenAlexBatch,
	semanticscholar: hydrateSemanticScholarBatch,
	pubmed: hydratePubMedBatch,
	europepmc: hydrateEuropePmcBatch,
	crossref: hydrateCrossrefBatch,
	datacite: hydrateDataCiteBatch,
};

/** 6 kaynaktan toplu (batch) DOI zenginleştirmesi yapar; bir kanalın hatası diğerlerini durdurmaz. */
export async function runBatchedDoiHydration(input: BatchedDoiHydrationInput): Promise<BatchedDoiHydrationOutput> {
	const normalizedDois: string[] = [];
	const seen = new Set<string>();
	for (const raw of input.dois) {
		const doi = normalizeDoi(raw);
		if (doi && !seen.has(doi.toLowerCase())) {
			seen.add(doi.toLowerCase());
			normalizedDois.push(doi);
		}
	}
	const recordsByDoi = new Map<string, Array<{ source: BatchHydratorSource; raw: Record<string, unknown> }>>();
	const provenanceRows: ScrapeProvenanceRow[] = [];
	const arxivIdsByDoi = new Map<string, string>();
	if (normalizedDois.length === 0) return { recordsByDoi, provenanceRows, arxivIdsByDoi };

	const ctx = { workspaceRoot: input.workspaceRoot, signal: input.signal };
	await Promise.all(
		BATCH_HYDRATOR_SOURCES.map(async (source) => {
			const fn = input.batchHydrators?.[source] ?? DEFAULT_BATCH_HYDRATORS[source];
			try {
				const map = await fn(normalizedDois, ctx);
				checkAborted(input.signal);
				let matched = 0;
				for (const [rawKey, rawRecord] of map.entries()) {
					const key = (normalizeDoi(rawKey) ?? rawKey).toLowerCase();
					if (!seen.has(key)) continue;
					matched += 1;
					const bucket = recordsByDoi.get(key) ?? [];
					bucket.push({ source, raw: rawRecord });
					recordsByDoi.set(key, bucket);
					const arxivId = normalizeArxivId(rawRecord.arxivId ?? rawRecord.arxiv_id ?? asObj(rawRecord.externalIds).ArXiv);
					if (arxivId && !arxivIdsByDoi.has(key)) arxivIdsByDoi.set(key, arxivId);
				}
				provenanceRows.push({
					stage: "DOI takibi", source, effectiveSource: source, language: "—", query: `batch:${normalizedDois.length} DOI`,
					status: matched > 0 ? "ok" : "empty", returned: matched, linked: matched > 0 ? `${matched} eşleşme` : "0",
					reason: matched > 0 ? "toplu DOI zenginleştirmesi tamamlandı" : "eşleşen kayıt yok",
				});
			} catch (error) {
				if (input.signal?.aborted || isAbortError(error)) throw error;
				const msg = error instanceof Error ? error.message : String(error);
				provenanceRows.push({ stage: "DOI takibi", source, language: "—", query: `batch:${normalizedDois.length} DOI`, status: "error", returned: null, reason: msg.slice(0, 160) });
			}
		}),
	);
	return { recordsByDoi, provenanceRows, arxivIdsByDoi };
}

const MAX_MISSING_DOI_TARGETS = 40;

/** Adım 3a: DOI'si eksik kayıtları en fazla 3 eşzamanlı işçiyle (`arXiv -> OpenAlex -> Crossref`) çözümler. */
export async function resolveMissingDoisParallel(options: ResolveMissingDoisOptions): Promise<void> {
	const { records, searchFn, extractRecord, mergeInto, provenanceRows, attemptedArxivIds, progress, signal } = options;
	const candidates = records.filter((r) => !r.doi && (Boolean(r.arxivId) || r.title !== "(Başlıksız kayıt)"));
	const prioritized = [
		...candidates.filter((r) => Boolean(r.arxivId)),
		...candidates.filter((r) => !r.arxivId && r.authors.length > 0),
		...candidates.filter((r) => !r.arxivId && r.authors.length === 0),
	];
	const targets = prioritized.slice(0, MAX_MISSING_DOI_TARGETS);
	if (prioritized.length > MAX_MISSING_DOI_TARGETS) {
		provenanceRows.push({
			stage: "kimlik",
			source: "citation_doi",
			language: "—",
			query: `limit=${MAX_MISSING_DOI_TARGETS}`,
			status: "empty",
			returned: 0,
			reason: `Eksik DOI çözüm sınırı (${MAX_MISSING_DOI_TARGETS}) aşıldığı için ${prioritized.length - MAX_MISSING_DOI_TARGETS} kayıt atlandı`,
		});
	}
	const total = targets.length;
	progress?.setStage("citation_doi", { status: total > 0 ? "running" : "skipped", completed: 0, total });
	if (total === 0) return;

	progress?.update({ phase: "Eksik DOI'ler çözümleniyor", completed: 0, total, detail: `${total} kayıt 3 işçiyle kontrol ediliyor` }, { force: true });
	let cursor = 0;
	let completed = 0;
	const rawConcurrency = options.concurrency;
	const safeConcurrency = typeof rawConcurrency === "number" && Number.isFinite(rawConcurrency) ? Math.floor(rawConcurrency) : 3;
	const workerCount = Math.max(1, Math.min(safeConcurrency, total));

	const worker = async (): Promise<void> => {
		while (true) {
			checkAborted(signal);
			const idx = cursor;
			if (idx >= total) return;
			cursor += 1;
			const rec = targets[idx]!;
			if (rec.doi) {
				completed += 1;
				continue;
			}
			if (rec.arxivId && !attemptedArxivIds.has(rec.arxivId)) {
				attemptedArxivIds.add(rec.arxivId);
				try {
					const res = await searchFn({ source: "arxiv", query: rec.arxivId, limit: 1, signal });
					checkAborted(signal);
					const hits = asArray(res.results);
					const firstHit = asObj(hits[0]);
					const resolvedDoi = normalizeDoi(firstHit.doi ?? firstHit.publishedDoi ?? firstHit.published_doi);
					if (hits.length > 0) {
						mergeInto(rec, extractRecord(hits[0], "arxiv"));
						attachPmcFullTextLinks(rec);
					}
					if (resolvedDoi) {
						rec.doi = resolvedDoi;
						rec.doiUrl = `https://doi.org/${resolvedDoi}`;
						rec.doiResolution = "arxiv";
					}
					provenanceRows.push({
						stage: "kimlik", source: "arxiv", language: "—", query: rec.arxivId,
						status: hits.length > 0 ? "ok" : "empty", returned: hits.length, linked: resolvedDoi ?? "0",
						reason: resolvedDoi ? "arXiv kimliğinden resmî DOI çözüldü" : "arXiv kaydı döndü; yayıncı DOI yok",
					});
				} catch (error) {
					if (signal?.aborted || isAbortError(error)) throw new Error(ABORT_MESSAGE);
					const msg = error instanceof Error ? error.message : String(error);
					provenanceRows.push({ stage: "kimlik", source: "arxiv", language: "—", query: rec.arxivId, status: "error", returned: null, reason: msg.slice(0, 140) });
				}
			}
			if (!rec.doi && rec.title !== "(Başlıksız kayıt)") {
				const citationQuery = [rec.title, rec.authors[0]?.replace(/\([^)]*\)/gu, "").trim(), rec.year ?? ""].filter(Boolean).join(" ");
				for (const source of ["openalex", "crossref"] as const) {
					if (rec.doi) break;
					checkAborted(signal);
					try {
						const res = await searchFn({ source, query: citationQuery, limit: 3, signal });
						checkAborted(signal);
						const hits = asArray(res.results);
						let solved: { doi: string; hit: Record<string, unknown>; reason: string } | null = null;
						for (const rawHit of hits) {
							const cand = asObj(rawHit);
							const candDoi = normalizeDoi(cand.doi);
							if (!candDoi) continue;
							const match = verifyMetadataMatch(cand, rec);
							if (match.matched) {
								solved = { doi: candDoi, hit: cand, reason: match.reason };
								break;
							}
						}
						if (solved) {
							rec.doi = solved.doi;
							rec.doiUrl = `https://doi.org/${solved.doi}`;
							rec.doiResolution = source;
							mergeInto(rec, extractRecord(solved.hit, source));
							attachPmcFullTextLinks(rec);
						}
						provenanceRows.push({
							stage: "kimlik", source, language: "—", query: citationQuery,
							status: solved ? "ok" : "empty", returned: hits.length, linked: solved?.doi ?? "0",
							reason: solved ? `DOI çözüldü (${solved.reason})` : "DOI çözülemedi (tam başlık/yazar/yıl eşleşmedi)",
						});
					} catch (error) {
						if (signal?.aborted || isAbortError(error)) throw new Error(ABORT_MESSAGE);
						const msg = error instanceof Error ? error.message : String(error);
						provenanceRows.push({ stage: "kimlik", source, language: "—", query: citationQuery, status: "error", returned: null, reason: msg.slice(0, 140) });
					}
				}
			}
			completed += 1;
			progress?.setStage("citation_doi", { status: "running", completed, total });
			progress?.update({ completed, total, detail: rec.title.slice(0, 56) });
		}
	};

	await Promise.all(Array.from({ length: workerCount }, () => worker()));
	progress?.setStage("citation_doi", { status: "done", completed: total, total }, { force: true });
}
