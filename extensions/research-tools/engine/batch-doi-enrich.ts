// Toplu DOI zenginleştirme, PMC tam metin bağları (Europe PMC XML / NCBI BioC),
// sınırlı gövdeli HTTP okuma ve .env yedek okuma yardımcıları.
// Hem `batch-scrape-matrix.ts` hem `batch-reconcile.ts` tarafından paylaşılır.
import { existsSync } from "node:fs";
import { join } from "node:path";

import {
	foldTurkish,
	normalizeArxivId,
	normalizeDoi,
	normalizePmcid,
	normalizePmid,
	normalizeTitle,
	type ScrapeRecord,
} from "../../../scripts/lib/research/index.mjs";
import {
	asObj,
	canMergeRecords,
	cleanStr,
	extractBiblioFields,
	extractOaMetadata,
	linkPreprintRelation,
} from "../../../scripts/lib/research/inventory-biblio.mjs";
import { readEnvFallbackValue } from "../../../dist/config/env-file.js";
import { buildPmcFullTextLinks, type PmcFullTextLinks } from "../databases/science-database-bioc.js";
import { parseRetryAfterMs, requestSignal, ScienceDatabaseRequestError } from "../databases/science-database-http.js";

export { buildPmcFullTextLinks, type PmcFullTextLinks };

const OPENALEX_BATCH_CHUNK = 40;
const USER_AGENT = "katip-science-database-search/1.0 (https://github.com/hypsunk/katip)";

/** Tek yanıt gövdesi için üst sınır; aşılırsa bellek şişmeden açık hata verilir. */
export const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

function asArray(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

export function chunkArray<T>(items: readonly T[], size: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
	return out;
}

export function checkAborted(signal?: AbortSignal): void {
	if (signal?.aborted) throw new Error("İşlem kullanıcı tarafından iptal edildi.");
}

/** Ortam değişkenini süreç ortamı > çalışma alanı `.env` > `~/.katip/.env` sırasıyla okur. */
export function readResearchEnvValue(key: string, workspaceRoot?: string): string | undefined {
	if (workspaceRoot) {
		const localEnv = join(workspaceRoot, ".env");
		if (existsSync(localEnv)) {
			try {
				const fromLocal = readEnvFallbackValue(key, process.env, { fallbackPath: localEnv });
				if (fromLocal !== undefined) return fromLocal;
			} catch {
				// Bozuk yerel .env genel ~/.katip/.env yedeğini engellemez.
			}
		}
	}
	try {
		return readEnvFallbackValue(key, process.env);
	} catch {
		return process.env[key];
	}
}

/** PMCID için Europe PMC fullTextXML ve NCBI BioC JSON/XML bağlantılarını güvenle çözer. */
export function resolvePmcFullTextLinks(pmcid: string | null | undefined): PmcFullTextLinks | null {
	const normalized = pmcid ? normalizePmcid(pmcid) : undefined;
	if (!normalized) return null;
	try {
		return buildPmcFullTextLinks(normalized);
	} catch {
		return null;
	}
}

/** PMCID taşıyan kayda Europe PMC fullTextXML ve NCBI BioC JSON bağlantılarını tekilleştirerek ekler. */
export function attachPmcFullTextLinks(record: { pmcid?: string | null; fullTextUrls?: string[] }): void {
	const pmcid = record.pmcid ? normalizePmcid(record.pmcid) : undefined;
	if (!pmcid) return;
	record.pmcid = pmcid;
	const links = resolvePmcFullTextLinks(pmcid);
	if (!links) return;
	const urls = (record.fullTextUrls ??= []);
	for (const url of [links.europePmcFullTextXmlUrl, links.ncbiBiocJsonUrl]) {
		if (url && !urls.includes(url)) urls.push(url);
	}
}

/** Gövdeyi `content-length` ön kontrolü ve akış sayacıyla okur; sınır aşılırsa okuma iptal edilir. */
export async function readResponseTextLimited(response: Response, host: string, maxBytes = MAX_RESPONSE_BYTES): Promise<string> {
	const tooLarge = () => new Error(`${host} yanıtı ${Math.round(maxBytes / (1024 * 1024))} MB sınırını aşıyor; okuma durduruldu.`);
	const declared = Number(response.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > maxBytes) {
		await response.body?.cancel().catch(() => undefined);
		throw tooLarge();
	}
	if (!response.body) return "";
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let received = 0;
	let text = "";
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		received += value.byteLength;
		if (received > maxBytes) {
			await reader.cancel().catch(() => undefined);
			throw tooLarge();
		}
		text += decoder.decode(value, { stream: true });
	}
	return text + decoder.decode();
}

export async function fetchTextWithTimeout(
	url: URL,
	init: RequestInit = {},
	signal?: AbortSignal,
): Promise<{ status: number; statusText: string; text: string; retryAfterMs?: number }> {
	checkAborted(signal);
	const response = await fetch(url, {
		...init,
		headers: { "user-agent": USER_AGENT, ...(init.headers as Record<string, string> | undefined) },
		signal: requestSignal(signal),
	});
	return {
		status: response.status,
		statusText: response.statusText,
		text: await readResponseTextLimited(response, url.hostname),
		retryAfterMs: parseRetryAfterMs(response.headers.get("retry-after")),
	};
}

export async function fetchJsonWithTimeout(url: URL, init: RequestInit = {}, signal?: AbortSignal): Promise<unknown> {
	const headers = { accept: "application/json", ...(init.headers as Record<string, string> | undefined) };
	const res = await fetchTextWithTimeout(url, { ...init, headers }, signal);
	if (res.status < 200 || res.status >= 300) {
		throw new ScienceDatabaseRequestError(`${url.hostname} isteği başarısız: ${res.status} ${res.statusText}`, res.status, res.retryAfterMs);
	}
	try {
		return JSON.parse(res.text);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new Error(`${url.hostname} geçersiz JSON döndürdü (${detail}); ilk 200 karakter: ${res.text.slice(0, 200)}`);
	}
}

export function reconstructOpenAlexAbstract(index: unknown): string | undefined {
	if (!index || typeof index !== "object" || Array.isArray(index)) return undefined;
	const tokens: string[] = [];
	for (const [word, positions] of Object.entries(index as Record<string, unknown>)) {
		if (!Array.isArray(positions)) continue;
		for (const pos of positions) {
			if (typeof pos === "number" && Number.isInteger(pos) && pos >= 0 && pos < 10_000) tokens[pos] = word;
		}
	}
	return tokens.filter(Boolean).join(" ").replace(/\s+/gu, " ").trim() || undefined;
}

export async function hydrateOpenAlexBatch(
	dois: string[],
	ctx: { workspaceRoot?: string; signal?: AbortSignal },
): Promise<Map<string, Record<string, unknown>>> {
	const out = new Map<string, Record<string, unknown>>();
	const apiKey = readResearchEnvValue("OPENALEX_API_KEY", ctx.workspaceRoot)?.trim();
	const mailto =
		readResearchEnvValue("OPENALEX_MAILTO", ctx.workspaceRoot)?.trim() ||
		readResearchEnvValue("UNPAYWALL_EMAIL", ctx.workspaceRoot)?.trim() ||
		readResearchEnvValue("CROSSREF_MAILTO", ctx.workspaceRoot)?.trim();

	for (const chunk of chunkArray(dois, OPENALEX_BATCH_CHUNK)) {
		checkAborted(ctx.signal);
		const url = new URL("https://api.openalex.org/works");
		url.search = new URLSearchParams({
			filter: `doi:${chunk.map((d) => `https://doi.org/${d}`).join("|")}`,
			"per-page": "50",
			...(apiKey ? { api_key: apiKey } : {}),
			...(mailto ? { mailto } : {}),
		}).toString();

		const payload = asObj(await fetchJsonWithTimeout(url, {}, ctx.signal));
		for (const rawWork of asArray(payload.results)) {
			const work = asObj(rawWork);
			const doi = normalizeDoi(work.doi);
			if (!doi) continue;
			const ids = asObj(work.ids);
			const biblio = asObj(work.biblio);
			const primary = asObj(work.primary_location);
			const bestOa = asObj(work.best_oa_location);
			const oa = asObj(work.open_access);
			const p1 = cleanStr(biblio.first_page);
			const p2 = cleanStr(biblio.last_page);
			const pages = p1 && p2 ? (p1 === p2 ? p1 : `${p1}-${p2}`) : p1;
			const authors = asArray(work.authorships)
				.map((a) => cleanStr(asObj(asObj(a).author).display_name))
				.filter((n): n is string => Boolean(n));
			out.set(doi.toLowerCase(), {
				title: cleanStr(work.title) ?? cleanStr(work.display_name), authors,
				year: typeof work.publication_year === "number" ? work.publication_year : undefined,
				venue: cleanStr(asObj(primary.source).display_name) ?? cleanStr(asObj(bestOa.source).display_name),
				volume: cleanStr(biblio.volume), issue: cleanStr(biblio.issue), pages,
				type: cleanStr(work.type), language: cleanStr(work.language),
				doi, doiUrl: `https://doi.org/${doi}`, pmid: normalizePmid(ids.pmid), pmcid: normalizePmcid(ids.pmcid),
				oaStatus: cleanStr(oa.oa_status) ?? (oa.is_oa === true ? "açık erişim" : undefined), isOpenAccess: oa.is_oa === true,
				license: cleanStr(bestOa.license) ?? cleanStr(primary.license), version: cleanStr(bestOa.version) ?? cleanStr(primary.version),
				pdfUrl: cleanStr(bestOa.pdf_url) ?? cleanStr(primary.pdf_url), fullTextUrl: cleanStr(oa.oa_url),
				url: cleanStr(primary.landing_page_url) ?? cleanStr(bestOa.landing_page_url) ?? `https://doi.org/${doi}`,
				abstract: reconstructOpenAlexAbstract(work.abstract_inverted_index),
			});
		}
	}
	return out;
}

const cleanNull = (v: unknown): string | null => cleanStr(v) ?? null;
const cleanUrl = (v: unknown): string | null => { const s = cleanNull(v); return s && /^https?:\/\//iu.test(s) ? s : null; };

function normalizeAuthorsList(value: unknown): string[] {
	if (typeof value === "string") return value.split(/[,;]/u).map(cleanNull).filter((s): s is string => Boolean(s));
	if (!Array.isArray(value)) return [];
	return value.flatMap((item) => {
		if (typeof item === "string") { const c = cleanNull(item); return c ? [c] : []; }
		const obj = asObj(item);
		const name = cleanNull(obj.name ?? obj.fullName ?? obj.author);
		if (name) return [name];
		const [given, family] = [cleanNull(obj.given ?? obj.firstName), cleanNull(obj.family ?? obj.lastName)];
		return family && given ? [`${family}, ${given}`] : (family ?? given ? [(family ?? given)!] : []);
	});
}

function normalizeYearValue(value: unknown): number | null {
	if (typeof value === "number" && Number.isInteger(value) && value >= 1800 && value <= 2100) return value;
	const m = typeof value === "string" ? /\b(1[89]\d{2}|20\d{2})\b/u.exec(value) : null;
	return m ? Number.parseInt(m[1]!, 10) : null;
}

function uniqPushUrl(list: string[], value: unknown): void {
	if (Array.isArray(value)) { for (const entry of value) uniqPushUrl(list, entry); return; }
	const url = cleanUrl(value);
	if (url && !list.includes(url)) list.push(url);
}

/** Ham adaptör satırını `inventory-biblio.mjs` yardımcılarıyla `ScrapeRecord` nesnesine dönüştürür. */
export function extractScrapeRecord(raw: unknown, source: string, queryVariant?: string): ScrapeRecord {
	const row = asObj(raw), oa = asObj(row.openAccess ?? row.open_access);
	const biblio = extractBiblioFields(row), oaMeta = extractOaMetadata(row);
	const doi = normalizeDoi(row.doi ?? row.publishedDoi ?? row.published_doi) ?? null;
	const doiUrl = cleanUrl(row.doiUrl ?? row.doi_url) ?? (doi ? `https://doi.org/${doi}` : null);
	const fullTextUrls: string[] = [], pdfUrls: string[] = [], repositoryUrls: string[] = [];
	uniqPushUrl(fullTextUrls, [row.fullTextUrl ?? row.full_text_url, row.fullTextUrls, oaMeta.oaLandingUrl]);
	uniqPushUrl(pdfUrls, [row.pdfUrl ?? row.pdf_url ?? row.openAccessPdf ?? row.bestOaPdfUrl ?? row.best_oa_pdf_url ?? row.downloadUrl, row.pdfUrls]);
	uniqPushUrl(repositoryUrls, [row.abs_url ?? row.recordUrl ?? row.sciDbUrl, row.repositoryUrls]);
	const publisherUrl = cleanUrl(row.url) ?? doiUrl;
	const preprintOfDoi = normalizeDoi(row.publishedVersionDoi ?? row.published_doi);
	const publishedVersionDoi = normalizeDoi(row.preprintDoi ?? row.preprint_doi);
	const record: ScrapeRecord = {
		title: cleanNull(row.title) ?? "(Başlıksız kayıt)", authors: normalizeAuthorsList(row.authors),
		year: normalizeYearValue(row.year ?? row.publicationYear ?? row.published_date ?? row.date),
		venue: cleanNull(row.venue ?? row.journal ?? row.containerTitle ?? row.publisher),
		volume: biblio.volume, issue: biblio.issue, pages: biblio.pages,
		type: cleanNull(row.type ?? row.publicationType ?? row.kind), doi, doiUrl,
		arxivId: normalizeArxivId(row.arxivId ?? row.arxiv_id ?? row.id_versioned) ?? null,
		pmid: normalizePmid(row.pmid) ?? null, pmcid: normalizePmcid(row.pmcid) ?? null,
		language: cleanNull(row.language ?? row.lang),
		oaStatus: cleanNull(row.oaStatus) ?? (oaMeta.oaStatus === "open" ? "açık erişim" : oaMeta.oaStatus),
		license: cleanNull(row.license ?? oa.license), version: cleanNull(row.version ?? oa.version),
		abstract: cleanNull(row.abstract ?? row.abstractText),
		url: publisherUrl, publisherUrl, fullTextUrls, pdfUrls, repositoryUrls,
		sources: [source], queryVariants: queryVariant ? [queryVariant] : [],
		preprintOfDoi: preprintOfDoi && preprintOfDoi !== doi ? preprintOfDoi : null,
		publishedVersionDoi: publishedVersionDoi && publishedVersionDoi !== doi ? publishedVersionDoi : null,
		doiResolution: doi ? "existing" : "unresolved", conflicts: [],
	};
	attachPmcFullTextLinks(record);
	return record;
}

export function mergeScrapeInto(target: ScrapeRecord, incoming: ScrapeRecord): void {
	if (target.title === "(Başlıksız kayıt)" && incoming.title !== "(Başlıksız kayıt)") target.title = incoming.title;
	if (incoming.authors.length > target.authors.length) target.authors = [...incoming.authors];
	target.year ??= incoming.year; target.venue ??= incoming.venue; target.volume ??= incoming.volume;
	target.issue ??= incoming.issue; target.pages ??= incoming.pages; target.type ??= incoming.type;
	target.language ??= incoming.language; target.oaStatus ??= incoming.oaStatus;
	target.license ??= incoming.license; target.version ??= incoming.version;
	if ((incoming.abstract?.length ?? 0) > (target.abstract?.length ?? 0)) target.abstract = incoming.abstract;
	target.doi ??= incoming.doi; target.doiUrl ??= incoming.doiUrl ?? (target.doi ? `https://doi.org/${target.doi}` : null);
	target.arxivId ??= incoming.arxivId; target.pmid ??= incoming.pmid; target.pmcid ??= incoming.pmcid;
	target.url ??= incoming.url; target.publisherUrl ??= incoming.publisherUrl;
	target.preprintOfDoi ??= incoming.preprintOfDoi; target.publishedVersionDoi ??= incoming.publishedVersionDoi;
	if (target.doi && target.doiResolution === "unresolved") target.doiResolution = incoming.doiResolution ?? "existing";
	uniqPushUrl((target.fullTextUrls ??= []), incoming.fullTextUrls);
	uniqPushUrl((target.pdfUrls ??= []), incoming.pdfUrls);
	uniqPushUrl((target.repositoryUrls ??= []), incoming.repositoryUrls);
	for (const src of incoming.sources) if (!target.sources.includes(src)) target.sources.push(src);
	for (const qv of incoming.queryVariants ?? []) {
		target.queryVariants ??= [];
		if (!target.queryVariants.includes(qv)) target.queryVariants.push(qv);
	}
	attachPmcFullTextLinks(target);
}

export function dedupeScrapeRecords(rows: ScrapeRecord[]): ScrapeRecord[] {
	const out: ScrapeRecord[] = [];
	const byDoi = new Map<string, ScrapeRecord>(), byArxiv = new Map<string, ScrapeRecord>(), byPmid = new Map<string, ScrapeRecord>(), byTitle = new Map<string, ScrapeRecord>();
	const titleKeyOf = (rec: ScrapeRecord): string | null => {
		const norm = normalizeTitle(rec.title);
		const author = rec.authors[0] ? foldTurkish(rec.authors[0]).toLowerCase().trim() : "";
		return norm && (author || rec.year) ? `${norm}::${author}::${rec.year ?? ""}` : null;
	};
	for (const row of rows) {
		const tKey = titleKeyOf(row);
		let matched = row.doi ? byDoi.get(row.doi.toLowerCase()) : undefined;
		for (const cand of [row.arxivId ? byArxiv.get(row.arxivId.toLowerCase()) : undefined, row.pmid ? byPmid.get(row.pmid) : undefined, tKey ? byTitle.get(tKey) : undefined]) {
			if (matched || !cand) continue;
			if (canMergeRecords(cand, row)) matched = cand;
			else linkPreprintRelation(cand, row);
		}
		const target = matched ?? {
			...row, authors: [...row.authors], fullTextUrls: [...(row.fullTextUrls ?? [])], pdfUrls: [...(row.pdfUrls ?? [])],
			repositoryUrls: [...(row.repositoryUrls ?? [])], sources: [...row.sources], queryVariants: [...(row.queryVariants ?? [])], conflicts: [...(row.conflicts ?? [])],
		};
		if (matched) mergeScrapeInto(target, row);
		else { attachPmcFullTextLinks(target); out.push(target); }
		if (target.doi) byDoi.set(target.doi.toLowerCase(), target);
		if (target.arxivId) byArxiv.set(target.arxivId.toLowerCase(), target);
		if (target.pmid) byPmid.set(target.pmid, target);
		if (tKey) byTitle.set(tKey, target);
	}
	return out;
}
