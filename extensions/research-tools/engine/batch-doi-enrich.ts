// Toplu DOI zenginleştirme, PMC tam metin bağları (Europe PMC XML / NCBI BioC),
// sınırlı gövdeli HTTP okuma ve .env yedek okuma yardımcıları.
// Hem `batch-scrape-matrix.ts` hem `batch-reconcile.ts` tarafından paylaşılır.
import { statSync } from "node:fs";
import { join } from "node:path";

import {
	foldTurkish,
	normalizeArxivId,
	normalizeDoi,
	normalizePmcid,
	normalizePmid,
	normalizeTitle,
	parseAuthorName,
	type ScrapeRecord,
} from "../../../scripts/lib/research/index.mjs";
import {
	asObj,
	canMergeRecords,
	cleanStr,
	extractBiblioFields,
	extractOaMetadata,
	isGenericVenue,
	linkPreprintRelation,
	preferOaStatus,
} from "../../../scripts/lib/research/inventory-biblio.mjs";
import { readEnvFallbackValue, resolveGlobalEnvPath } from "../../../dist/config/env-file.js";
import { runWithBoundedConcurrency } from "../shared.js";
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

export function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
	checkAborted(signal);
	if (ms <= 0) return Promise.resolve();
	return new Promise((resolve, reject) => {
		const onAbort = () => { clearTimeout(timer); reject(new Error("İşlem kullanıcı tarafından iptal edildi.")); };
		const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
		(timer as { unref?: () => void }).unref?.();
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

const EMPTY_ENV: NodeJS.ProcessEnv = Object.freeze({});
const ENV_FILE_CACHE = new Map<string, { mtimeMs: number; size: number; ino: number; values: Map<string, string | undefined>; invalid: boolean }>();
const ENV_FILE_CACHE_MAX = 24;

function getLiveProcessEnv(key: string): string | undefined {
	// Node's `process.env` getter is already case-insensitive on Windows (libuv).
	const val = process.env[key];
	return val !== undefined ? val : undefined;
}

function readCachedEnvFileKey(filePath: string, key: string): string | undefined {
	let mtimeMs: number;
	let size: number;
	let ino: number;
	try {
		const st = statSync(filePath);
		mtimeMs = st.mtimeMs;
		size = st.size;
		ino = st.ino;
	} catch {
		ENV_FILE_CACHE.delete(filePath);
		return undefined;
	}
	let entry = ENV_FILE_CACHE.get(filePath);
	if (!entry || entry.mtimeMs !== mtimeMs || entry.size !== size || entry.ino !== ino) {
		if (ENV_FILE_CACHE.size >= ENV_FILE_CACHE_MAX && !entry) {
			const oldest = ENV_FILE_CACHE.keys().next().value;
			if (oldest !== undefined) ENV_FILE_CACHE.delete(oldest);
		}
		entry = { mtimeMs, size, ino, values: new Map(), invalid: false };
		ENV_FILE_CACHE.set(filePath, entry);
	}
	if (entry.invalid) return undefined;
	const lookupKey = process.platform === "win32" ? key.toUpperCase() : key;
	if (entry.values.has(lookupKey)) return entry.values.get(lookupKey);
	try {
		const val = readEnvFallbackValue(key, EMPTY_ENV, { fallbackPath: filePath });
		entry.values.set(lookupKey, val);
		return val;
	} catch {
		entry.invalid = true;
		return undefined;
	}
}

/** Ortam değişkenini süreç ortamı > çalışma alanı `.env` > `~/.katip/.env` sırasıyla okur. */
export function readResearchEnvValue(key: string, workspaceRoot?: string): string | undefined {
	const live = getLiveProcessEnv(key);
	if (live !== undefined) return live;
	if (workspaceRoot) {
		const fromLocal = readCachedEnvFileKey(join(workspaceRoot, ".env"), key);
		if (fromLocal !== undefined) return fromLocal;
	}
	try {
		return readCachedEnvFileKey(resolveGlobalEnvPath(process.env), key);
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
	const rec = index as Record<string, unknown>;
	let maxPos = -1;
	for (const word in rec) {
		if (!Object.hasOwn(rec, word)) continue;
		const positions = rec[word];
		if (!Array.isArray(positions)) continue;
		for (let i = 0; i < positions.length; i += 1) {
			const pos = positions[i];
			if (typeof pos === "number" && Number.isInteger(pos) && pos >= 0 && pos < 10_000 && pos > maxPos) {
				maxPos = pos;
			}
		}
	}
	if (maxPos < 0) return undefined;
	const tokens = new Array<string>(maxPos + 1).fill("");
	for (const word in rec) {
		if (!Object.hasOwn(rec, word) || !word) continue;
		const positions = rec[word];
		if (!Array.isArray(positions)) continue;
		for (let i = 0; i < positions.length; i += 1) {
			const pos = positions[i];
			if (typeof pos === "number" && Number.isInteger(pos) && pos >= 0 && pos <= maxPos) {
				tokens[pos] = word;
			}
		}
	}
	let count = 0;
	for (let i = 0; i <= maxPos; i += 1) {
		const tok = tokens[i]!;
		if (tok.length > 0) tokens[count++] = tok;
	}
	if (count === 0) return undefined;
	tokens.length = count;
	const joined = tokens.join(" ");
	const normalized = joined.includes("  ") || /[\t\r\n\u00a0]/.test(joined) ? joined.replace(/\s+/gu, " ").trim() : joined.trim();
	return normalized || undefined;
}

const RETRYABLE_HTTP = new Set([429, 502, 503, 504]);

async function fetchJsonWithRetry(url: URL, init: RequestInit = {}, signal?: AbortSignal, maxAttempts = 3): Promise<unknown> {
	let lastError: unknown;
	for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
		try {
			return await fetchJsonWithTimeout(url, init, signal);
		} catch (error) {
			lastError = error;
			const status = error instanceof ScienceDatabaseRequestError ? error.status : undefined;
			if (!status || !RETRYABLE_HTTP.has(status) || attempt >= maxAttempts) break;
			const retryAfter = error instanceof ScienceDatabaseRequestError ? error.retryAfterMs : undefined;
			const waitMs = typeof retryAfter === "number" ? Math.min(8_000, Math.max(0, retryAfter)) : Math.min(8_000, 600 * (2 ** (attempt - 1)));
			await sleepWithSignal(waitMs, signal);
		}
	}
	throw lastError;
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

	const safeDois: string[] = [];
	const specialDois: string[] = [];
	for (const d of dois) {
		if (d.includes("|") || d.includes(",")) specialDois.push(d);
		else safeDois.push(d);
	}

	const mapWork = (work: Record<string, unknown>) => {
		const doi = normalizeDoi(work.doi);
		if (!doi) return;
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
	};

	const chunks = chunkArray(safeDois, OPENALEX_BATCH_CHUNK);
	const oaConcurrency = apiKey || mailto ? 3 : 2;
	await runWithBoundedConcurrency(chunks, oaConcurrency, async (chunk) => {
		checkAborted(ctx.signal);
		const url = new URL("https://api.openalex.org/works");
		url.search = new URLSearchParams({
			filter: `doi:${chunk.map((d) => `https://doi.org/${d}`).join("|")}`,
			"per-page": "50",
			...(apiKey ? { api_key: apiKey } : {}),
			...(mailto ? { mailto } : {}),
		}).toString();

		const payload = asObj(await fetchJsonWithRetry(url, {}, ctx.signal));
		for (const rawWork of asArray(payload.results)) mapWork(asObj(rawWork));
	});

	await runWithBoundedConcurrency(specialDois, oaConcurrency, async (doi) => {
		checkAborted(ctx.signal);
		try {
			const url = new URL(`https://api.openalex.org/works/https://doi.org/${encodeURIComponent(doi)}`);
			if (apiKey) url.searchParams.set("api_key", apiKey);
			if (mailto) url.searchParams.set("mailto", mailto);
			mapWork(asObj(await fetchJsonWithRetry(url, {}, ctx.signal)));
		} catch (error) {
			if (ctx.signal?.aborted) throw error;
			// Özel karakterli tekil DOI başarısızlığı diğerlerini etkilemez.
		}
	});
	return out;
}

const cleanNull = (v: unknown): string | null => cleanStr(v) ?? null;
const cleanUrl = (v: unknown): string | null => { const s = cleanNull(v); return s && /^https?:\/\//iu.test(s) ? s : null; };

function normalizeAuthorsList(value: unknown): string[] {
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (!trimmed) return [];
		if (trimmed.includes(";")) {
			return trimmed.split(";").map(cleanNull).filter((s): s is string => Boolean(s));
		}
		// "Soyad, A." veya "Soyad, Ad" biçimindeki tek yazarı virgülden ikiye bölme.
		if (
			/^[^,]+,\s*(?:[\p{L}]\.?\s*){1,3}$/u.test(trimmed)
			|| /^[\p{L}'’\-]+,\s*[\p{L}'’\-]+(?:\s+[\p{L}'’\-]+\.?){0,2}$/u.test(trimmed)
		) return [trimmed];
		return trimmed.split(",").map(cleanNull).filter((s): s is string => Boolean(s));
	}
	if (!Array.isArray(value)) return [];
	return value.flatMap((item) => {
		if (typeof item === "string") { const c = cleanNull(item); return c ? [c] : []; }
		const obj = asObj(item);
		const name = cleanNull(obj.name ?? obj.fullName ?? obj.author ?? obj.display_name);
		if (name) return [name];
		const [given, family] = [cleanNull(obj.given ?? obj.firstName), cleanNull(obj.family ?? obj.lastName)];
		return family && given ? [`${family}, ${given}`] : (family ?? given ? [(family ?? given)!] : []);
	});
}

function normalizeYearValue(value: unknown): number | null {
	if (typeof value === "number" && Number.isInteger(value) && value >= 1800 && value <= 2100) return value;
	if (value && typeof value === "object" && !Array.isArray(value)) {
		const obj = value as Record<string, unknown>;
		return normalizeYearValue(obj.year ?? obj.date ?? obj.iso);
	}
	const m = typeof value === "string" ? /\b(1[89]\d{2}|20\d{2})\b/u.exec(value) : null;
	return m ? Number.parseInt(m[1]!, 10) : null;
}

function uniqPushUrl(list: string[], value: unknown): void {
	if (Array.isArray(value)) { for (const entry of value) uniqPushUrl(list, entry); return; }
	const url = cleanUrl(value);
	if (url && !list.includes(url)) list.push(url);
}

function extractVenueString(row: Record<string, unknown>): string | null {
	const journalObj = row.journal && typeof row.journal === "object" && !Array.isArray(row.journal) ? asObj(row.journal) : undefined;
	const journalStr = typeof row.journal === "string" ? row.journal : undefined;
	return cleanNull(
		row.venue
		?? row.container
		?? row.journalTitle
		?? journalObj?.title
		?? journalObj?.name
		?? journalStr
		?? row.containerTitle
		?? row.institution
		?? row.university
		?? row.repository
		?? row.publisher
		?? row.nctId,
	);
}

function extractTypeString(row: Record<string, unknown>): string | null {
	const pubTypes = Array.isArray(row.publicationTypes) ? row.publicationTypes.find((x) => typeof x === "string" && x.trim()) : undefined;
	return cleanNull(row.type ?? row.documentType ?? row.publicationType ?? pubTypes ?? row.studyType ?? row.kind);
}

/** Ham adaptör satırını `inventory-biblio.mjs` yardımcılarıyla `ScrapeRecord` nesnesine dönüştürür. */
export function extractScrapeRecord(raw: unknown, source: string, queryVariant?: string): ScrapeRecord {
	const row = asObj(raw), oa = asObj(row.openAccess ?? row.open_access);
	const biblio = extractBiblioFields(row), oaMeta = extractOaMetadata(row);
	const doi = normalizeDoi(row.doi ?? row.publishedDoi ?? row.published_doi) ?? null;
	const doiUrl = cleanUrl(row.doiUrl ?? row.doi_url) ?? (doi ? `https://doi.org/${doi}` : null);
	const fullTextUrls: string[] = [], pdfUrls: string[] = [], repositoryUrls: string[] = [];
	uniqPushUrl(fullTextUrls, [row.fullTextUrl, row.full_text_url, row.fullTextUrls, oaMeta.oaLandingUrl]);
	uniqPushUrl(pdfUrls, [
		row.pdfUrl, row.pdf_url,
		typeof row.openAccessPdf === "string" ? row.openAccessPdf : asObj(row.openAccessPdf).url,
		row.bestOaPdfUrl, row.best_oa_pdf_url, row.downloadUrl, row.pdfUrls,
	]);
	uniqPushUrl(repositoryUrls, [row.abs_url, row.recordUrl, row.sciDbUrl, row.repositoryUrls]);
	const publisherUrl = cleanUrl(row.url) ?? doiUrl;
	// Kanonik semantik (`linkPreprintRelation` ile aynı):
	// ön baskı kaydında `publishedVersionDoi` yayınlanmış DOI'yi, yayın kaydında `preprintOfDoi` ön baskı DOI'sini taşır.
	const preprintOfDoi = normalizeDoi(row.preprintOfDoi ?? row.preprintDoi ?? row.preprint_doi);
	const publishedVersionDoi = normalizeDoi(row.publishedVersionDoi ?? row.publishedDoi ?? row.published_doi ?? row.published);
	const record: ScrapeRecord & { isRetracted?: boolean; issn?: string | null; integrity?: string | null } = {
		title: cleanNull(row.title) ?? "(Başlıksız kayıt)", authors: normalizeAuthorsList(row.authors),
		year: normalizeYearValue(row.year ?? row.publicationYear ?? row.publicationDate ?? row.publishedDate ?? row.published_date ?? row.date),
		venue: extractVenueString(row),
		volume: biblio.volume, issue: biblio.issue, pages: biblio.pages,
		type: extractTypeString(row), doi, doiUrl,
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
		...(row.isRetracted === true || row.retracted === true ? { isRetracted: true, integrity: "retracted" } : {}),
		...(cleanNull(row.issn ?? row.ISSN) ? { issn: cleanNull(row.issn ?? row.ISSN) } : {}),
	};
	attachPmcFullTextLinks(record);
	return record;
}

function recordConflict(target: ScrapeRecord, note: string): void {
	target.conflicts ??= [];
	if (!target.conflicts.includes(note)) target.conflicts.push(note);
}

export function mergeScrapeInto(
	target: ScrapeRecord,
	incoming: ScrapeRecord,
	precomputedNorms?: { targetNormTitle?: string; incomingNormTitle?: string },
): void {
	if (target.title === "(Başlıksız kayıt)" && incoming.title !== "(Başlıksız kayıt)") {
		target.title = incoming.title;
	} else if (incoming.title !== "(Başlıksız kayıt)" && target.title !== "(Başlıksız kayıt)" && target.title !== incoming.title) {
		const normTargetTitle = precomputedNorms?.targetNormTitle ?? normalizeTitle(target.title);
		const normIncomingTitle = precomputedNorms?.incomingNormTitle ?? normalizeTitle(incoming.title);
		if (normTargetTitle && normIncomingTitle && normTargetTitle !== normIncomingTitle) {
			if (incoming.title.length > target.title.length + 12 && normIncomingTitle.startsWith(normTargetTitle)) {
				target.title = incoming.title;
			} else {
				recordConflict(target, `başlık: "${target.title}" ≠ "${incoming.title}" (${incoming.sources[0] ?? "kaynak"})`);
			}
		}
	}
	if (incoming.authors.length > target.authors.length) target.authors = [...incoming.authors];
	if (target.year !== null && incoming.year !== null && target.year !== incoming.year) {
		recordConflict(target, `yıl: ${target.year} ≠ ${incoming.year} (${incoming.sources[0] ?? "kaynak"})`);
	}
	target.year ??= incoming.year;
	if (!target.venue || (isGenericVenue(target.venue) && incoming.venue && !isGenericVenue(incoming.venue))) {
		target.venue = incoming.venue ?? target.venue;
	} else if (incoming.venue && !isGenericVenue(incoming.venue) && foldTurkish(target.venue).toLowerCase() !== foldTurkish(incoming.venue).toLowerCase()) {
		recordConflict(target, `dergi: "${target.venue}" ≠ "${incoming.venue}" (${incoming.sources[0] ?? "kaynak"})`);
	}
	target.volume ??= incoming.volume; target.issue ??= incoming.issue; target.pages ??= incoming.pages; target.type ??= incoming.type;
	target.language ??= incoming.language;
	const prevOa = target.oaStatus;
	const nextOa = preferOaStatus(target.oaStatus, incoming.oaStatus);
	if (prevOa && incoming.oaStatus && ((prevOa === "closed") !== (incoming.oaStatus === "closed"))) {
		recordConflict(target, `OA: ${prevOa} ≠ ${incoming.oaStatus} (${incoming.sources[0] ?? "kaynak"})`);
	}
	target.oaStatus = nextOa;
	target.license ??= incoming.license; target.version ??= incoming.version;
	if ((incoming.abstract?.length ?? 0) > (target.abstract?.length ?? 0)) target.abstract = incoming.abstract;
	target.doi ??= incoming.doi; target.doiUrl ??= incoming.doiUrl ?? (target.doi ? `https://doi.org/${target.doi}` : null);
	target.arxivId ??= incoming.arxivId; target.pmid ??= incoming.pmid; target.pmcid ??= incoming.pmcid;
	target.url ??= incoming.url; target.publisherUrl ??= incoming.publisherUrl;
	target.preprintOfDoi ??= incoming.preprintOfDoi; target.publishedVersionDoi ??= incoming.publishedVersionDoi;
	const targetExt = target as ScrapeRecord & { isRetracted?: boolean; integrity?: string | null; issn?: string | null };
	const incomingExt = incoming as ScrapeRecord & { isRetracted?: boolean; integrity?: string | null; issn?: string | null };
	if (incomingExt.isRetracted) { targetExt.isRetracted = true; targetExt.integrity = "retracted"; }
	targetExt.issn ??= incomingExt.issn;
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

function stripAuthorAffiliationSuffix(raw: string): string {
	return raw.replace(/\s*\([^)]*\)\s*$/gu, "").trim();
}

export function dedupeScrapeRecords(rows: ScrapeRecord[]): ScrapeRecord[] {
	const out: ScrapeRecord[] = [];
	const byDoi = new Map<string, ScrapeRecord>();
	const byArxiv = new Map<string, ScrapeRecord>();
	const byPmid = new Map<string, ScrapeRecord>();
	const byPmcid = new Map<string, ScrapeRecord>();
	const byTitle = new Map<string, ScrapeRecord>();
	const byNormTitle = new Map<string, ScrapeRecord[]>();
	const surnameMemo = new Map<string, string>();
	const targetMeta = new Map<ScrapeRecord, { title: string; normTitle: string | undefined; firstAuthor: string | undefined; surname: string }>();
	const getSurname = (rawFirst: string | undefined): string => {
		if (!rawFirst) return "";
		let cached = surnameMemo.get(rawFirst);
		if (cached === undefined) {
			const cleaned = stripAuthorAffiliationSuffix(rawFirst) || rawFirst;
			const parsed = parseAuthorName(cleaned);
			cached = parsed?.family
				? foldTurkish(parsed.family).toLowerCase().trim()
				: foldTurkish(cleaned).toLowerCase().trim();
			surnameMemo.set(rawFirst, cached);
		}
		return cached;
	};
	const makeTitleKey = (norm: string | undefined, surname: string, year: number | null): string | null =>
		norm && (surname || year) ? `${norm}::${surname}::${year ?? ""}` : null;
	const tryCandidate = (cand: ScrapeRecord | undefined, row: ScrapeRecord): ScrapeRecord | undefined => {
		if (!cand) return undefined;
		if (canMergeRecords(cand, row)) return cand;
		linkPreprintRelation(cand, row);
		return undefined;
	};
	for (let i = 0; i < rows.length; i += 1) {
		const row = rows[i]!;
		const normTitle = normalizeTitle(row.title);
		const rowFirstAuthor = row.authors[0];
		const rowSurname = getSurname(rowFirstAuthor);
		const tKey = makeTitleKey(normTitle, rowSurname, row.year);
		let matched = row.doi ? byDoi.get(row.doi.toLowerCase()) : undefined;
		if (!matched && row.arxivId) matched = tryCandidate(byArxiv.get(row.arxivId.toLowerCase()), row);
		if (!matched && row.pmid) matched = tryCandidate(byPmid.get(row.pmid), row);
		if (!matched && row.pmcid) matched = tryCandidate(byPmcid.get(row.pmcid.toUpperCase()), row);
		if (!matched && tKey) matched = tryCandidate(byTitle.get(tKey), row);
		if (!matched && normTitle) {
			const bucket = byNormTitle.get(normTitle);
			if (bucket) {
				for (let j = 0; j < bucket.length; j += 1) {
					const cand = bucket[j]!;
					if (cand.year !== null && row.year !== null && cand.year !== row.year) continue;
					const candMeta = targetMeta.get(cand);
					const candSurname = candMeta && candMeta.firstAuthor === cand.authors[0] ? candMeta.surname : getSurname(cand.authors[0]);
					if (candSurname && rowSurname && candSurname !== rowSurname) continue;
					if (canMergeRecords(cand, row)) { matched = cand; break; }
					linkPreprintRelation(cand, row);
				}
			}
		}
		const target = matched ?? {
			...row, authors: [...row.authors], fullTextUrls: [...(row.fullTextUrls ?? [])], pdfUrls: [...(row.pdfUrls ?? [])],
			repositoryUrls: [...(row.repositoryUrls ?? [])], sources: [...row.sources], queryVariants: [...(row.queryVariants ?? [])], conflicts: [...(row.conflicts ?? [])],
		};
		if (matched) {
			const prevMeta = targetMeta.get(target);
			const prevTitle = target.title;
			const prevFirst = target.authors[0];
			const prevYear = target.year;
			mergeScrapeInto(target, row, { targetNormTitle: prevMeta?.title === prevTitle ? prevMeta.normTitle : undefined, incomingNormTitle: normTitle });
			const tNorm = target.title === prevTitle && prevMeta ? prevMeta.normTitle : (target.title === row.title ? normTitle : normalizeTitle(target.title));
			const tFirst = target.authors[0];
			const tSurname = tFirst === prevFirst && prevMeta ? prevMeta.surname : (tFirst === rowFirstAuthor ? rowSurname : getSurname(tFirst));
			targetMeta.set(target, { title: target.title, normTitle: tNorm, firstAuthor: tFirst, surname: tSurname });
			if (target.title !== prevTitle || tFirst !== prevFirst || target.year !== prevYear) {
				const targetTKey = makeTitleKey(tNorm, tSurname, target.year);
				if (targetTKey) byTitle.set(targetTKey, target);
			}
		} else {
			attachPmcFullTextLinks(target);
			out.push(target);
			targetMeta.set(target, { title: target.title, normTitle, firstAuthor: target.authors[0], surname: rowSurname });
		}
		if (target.doi) byDoi.set(target.doi.toLowerCase(), target);
		if (target.arxivId) byArxiv.set(target.arxivId.toLowerCase(), target);
		if (target.pmid) byPmid.set(target.pmid, target);
		if (target.pmcid) byPmcid.set(target.pmcid.toUpperCase(), target);
		if (tKey) byTitle.set(tKey, target);
		if (normTitle) {
			const bucket = byNormTitle.get(normTitle);
			if (bucket) {
				if (!bucket.includes(target)) bucket.push(target);
			} else {
				byNormTitle.set(normTitle, [target]);
			}
		}
	}
	return out;
}
