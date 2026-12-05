// `fetch_content` akademik kimlik çıkarma ve resmî üstveri/özet API katmanı.
// OpenAlex -> Crossref -> Unpaywall -> Europe PMC -> (tek deneme, 429'da hızlı kesilen)
// Semantic Scholar sırasıyla çalışır; WAF/CAPTCHA atlatılmaz.

import { KATIP_VERSION } from "../shared.js";
import { readDatabaseEnv } from "./database-env.js";
import { reconstructInvertedAbstract } from "./database-utils.js";
import {
	deriveAcademicHtmlFallbackUrl,
	safeDecodeURIComponent,
	safeFromCodePoint,
	titleOverlapRatio,
	validateUrlHostnameSync,
} from "./fetch-content-helpers.js";
import { fetchSemanticScholar, SEMANTIC_SCHOLAR_MIN_GAP_MS } from "./science-database-http.js";

export const API_TIMEOUT_MS = 15_000;
const ABSTRACT_HEADING = "Akademik API kaydı — özet ve üstveri; tam metin değil";
const MAX_IDENTIFIER_URL_LENGTH = 2_048;
const OUP_ARTICLE_PDF_RE = /^\/([a-z0-9-]{2,32})\/(?:advance-)?article-pdf\/(?:([^/]{1,20})\/([^/]{1,20})\/([^/]{1,32})\/)?(\d{4,16})\/([a-z0-9._-]{4,48})\.pdf$/i;
const NATURE_ARTICLE_SLUG_RE = /^\/articles\/([sdn][a-z0-9-]{5,40})(?:\.pdf)?\/?$/i;

export const ACADEMIC_HOSTS = new Set([
	"papers.ssrn.com", "ssrn.com", "ieeexplore.ieee.org", "dl.acm.org",
	"www.sciencedirect.com", "sciencedirect.com", "onlinelibrary.wiley.com",
	"link.springer.com", "www.mdpi.com", "mdpi.com", "www.semanticscholar.org",
	"semanticscholar.org", "academic.oup.com", "www.tandfonline.com",
	"journals.sagepub.com", "www.nature.com", "nature.com", "www.cambridge.org", "doi.org", "dx.doi.org",
	"chemrxiv.org", "eartharxiv.org", "osf.io", "zenodo.org", "www.zenodo.org",
	"figshare.com", "ndownloader.figshare.com", "hal.science", "api.lens.org", "www.lens.org",
	"metrics-api.dimensions.ai", "app.dimensions.ai", "pub.orcid.org", "orcid.org",
	"clinicaltrials.gov", "www.clinicaltrials.gov",
]);

export type AcademicIdentifier =
	| { kind: "doi"; doi: string }
	| { kind: "ssrn"; id: string; inferredDoi: string }
	| { kind: "ieee"; id: string }
	| { kind: "pii"; id: string }
	| { kind: "clinicaltrials"; id: string }
	| { kind: "oup"; url: string; journal: string; articleCode: string; volume?: string; issue?: string; page?: string; assetId?: string }
	| { kind: "url"; url: string }
	| { kind: "title"; title: string };

export type AcademicMetadataRecord = {
	title: string;
	authors: string[];
	venue?: string;
	year?: number;
	doi?: string;
	abstract?: string;
	oaPdfUrl?: string;
	oaUrl?: string;
	endpoints: string[];
};

export function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export function stringField(record: Record<string, unknown> | undefined, key: string): string | undefined {
	const value = record?.[key];
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function numberField(record: Record<string, unknown> | undefined, key: string): number | undefined {
	const value = record?.[key];
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
	return undefined;
}

const NAMED_HTML_ENTITIES: Record<string, string> = {
	amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", ndash: "-", mdash: "—", copy: "©",
	rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", hellip: "…", times: "×", plusmn: "±",
	le: "≤", ge: "≥", minus: "−", deg: "°",
	uuml: "ü", ouml: "ö", ccedil: "ç", Uuml: "Ü", Ouml: "Ö", Ccedil: "Ç",
};

export function decodeHtmlEntities(text: string): string {
	if (!text.includes("&")) return text;
	return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (full, entity: string) => {
		if (Object.hasOwn(NAMED_HTML_ENTITIES, entity)) return NAMED_HTML_ENTITIES[entity]!;
		const lower = entity.toLowerCase();
		if (Object.hasOwn(NAMED_HTML_ENTITIES, lower)) return NAMED_HTML_ENTITIES[lower]!;
		if (lower.startsWith("#x")) return safeFromCodePoint(Number.parseInt(lower.slice(2), 16), full);
		if (lower.startsWith("#")) return safeFromCodePoint(Number.parseInt(lower.slice(1), 10), full);
		return full;
	});
}

export function stripHtmlTagsOnly(html: string): string {
	return html
		.replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
		.replace(/<[^>]+>/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

export function stripHtmlToText(html: string): string {
	return decodeHtmlEntities(stripHtmlTagsOnly(html));
}

function stripUnbalancedClosers(value: string): string {
	let out = value;
	while (out.endsWith(")") || out.endsWith("]")) {
		const close = out.slice(-1);
		const open = close === ")" ? "(" : "[";
		let depth = 0;
		for (const ch of out) {
			if (ch === open) depth += 1;
			else if (ch === close) depth -= 1;
		}
		if (depth >= 0) break;
		out = out.slice(0, -1);
	}
	return out;
}

function cleanDoi(raw: string): string {
	const decoded = safeDecodeURIComponent(raw)
		.replace(/\/(full|abstract|pdf|epdf|references|metrics|html)\/?$/i, "")
		.replace(/(?:\.full)?\.(?:pdf|html?)$/i, "")
		.replace(/[.,;]+$/, "")
		.trim();
	return stripUnbalancedClosers(decoded).replace(/[.,;]+$/, "").trim();
}

const buildCrossrefUserAgent = (mailto?: string): string =>
	mailto ? `KATIP/${KATIP_VERSION} (mailto:${mailto})` : `KATIP/${KATIP_VERSION} (https://github.com/hypsunk/katip)`;

function dedupeAuthors(raw: Iterable<string | undefined>, limit = 12): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		const clean = item?.replace(/\s+/g, " ").trim();
		const key = clean?.toLowerCase();
		if (!clean || !key || seen.has(key)) continue;
		seen.add(key);
		out.push(clean);
		if (out.length >= limit) break;
	}
	return out;
}

const parseHttpUrl = (rawUrl: string): URL | undefined => {
	try { const u = new URL(rawUrl); return u.protocol === "http:" || u.protocol === "https:" ? u : undefined; } catch { return undefined; }
};

const isDoiLandingUrl = (rawUrl: string): boolean => {
	const host = parseHttpUrl(rawUrl)?.hostname.toLowerCase();
	return host === "doi.org" || host === "dx.doi.org";
};

function isLikelyPdfUrl(rawUrl: string): boolean {
	const parsed = parseHttpUrl(rawUrl);
	if (!parsed) return false;
	const host = parsed.hostname.toLowerCase();
	if (host === "doi.org" || host === "dx.doi.org") return false;
	const p = parsed.pathname.toLowerCase();
	return /\.pdf(?:\/|$)/.test(p) || /\/(?:pdf|epdf|pdfdirect|article-pdf|download-pdf|pdfdownload)(?:\/|$)/.test(p)
		|| /[?&](?:format|type|download)=pdf\b/i.test(parsed.search) || parsed.searchParams.get("pdf") === "true";
}

function classifyOaLinks(pdfCandidates: Array<string | undefined>, landingCandidates: Array<string | undefined>): { oaPdfUrl?: string; oaUrl?: string } {
	let oaPdfUrl: string | undefined;
	let oaUrl: string | undefined;
	for (const c of pdfCandidates) { if (c && parseHttpUrl(c)) { if (!isDoiLandingUrl(c)) oaPdfUrl ??= c; else oaUrl ??= c; } }
	for (const c of landingCandidates) { if (c && parseHttpUrl(c)) { if (isLikelyPdfUrl(c)) oaPdfUrl ??= c; else oaUrl ??= c; } }
	return { oaPdfUrl, oaUrl };
}

/** Akademik URL'den DOI, SSRN, IEEE, ScienceDirect PII, OUP PDF veya akademik URL kimliği çıkarır. */
export function extractAcademicIdentifier(rawUrl: string): AcademicIdentifier | undefined {
	if (!rawUrl || rawUrl.length > MAX_IDENTIFIER_URL_LENGTH) return undefined;
	const checked = validateUrlHostnameSync(rawUrl);
	if (!checked.ok) return undefined;
	const parsed = checked.url;
	const host = checked.hostname;
	const path = parsed.pathname;

	if (host === "papers.ssrn.com" || host === "ssrn.com" || host.endsWith(".ssrn.com")) {
		const id = parsed.searchParams.get("abstract_id") ?? /abstract=(\d+)/i.exec(rawUrl)?.[1];
		if (id && /^\d+$/.test(id)) return { kind: "ssrn", id, inferredDoi: `10.2139/ssrn.${id}` };
	}
	if (host === "ieeexplore.ieee.org") {
		const id = /\/(?:abstract\/)?document\/(\d+)/i.exec(path)?.[1];
		if (id) return { kind: "ieee", id };
	}
	if (host === "sciencedirect.com" || host.endsWith(".sciencedirect.com")) {
		const pii = /\/pii\/([A-Z0-9]+)/i.exec(path)?.[1];
		if (pii) return { kind: "pii", id: pii.toUpperCase() };
	}
	if (host === "clinicaltrials.gov" || host === "www.clinicaltrials.gov") {
		const nct = /\b(NCT\d{8})\b/i.exec(rawUrl)?.[1];
		if (nct) return { kind: "clinicaltrials", id: nct.toUpperCase() };
	}
	const doiMatch = /(?:^|\/)(?:doi\/(?:abs\/|full\/|pdf\/|epdf\/)?|article\/|chapter\/|book\/)?(10\.\d{4,9}(?:\/|%2f)[^\s?#]+)/i.exec(path);
	if (doiMatch?.[1]) {
		const doi = cleanDoi(doiMatch[1]);
		if (/^10\.\d{4,9}\/\S+$/.test(doi)) return { kind: "doi", doi };
	}
	if (host === "academic.oup.com") {
		const oup = OUP_ARTICLE_PDF_RE.exec(path);
		if (oup?.[1] && oup[6]) {
			return {
				kind: "oup", url: `${parsed.origin}${path}`, journal: oup[1].toLowerCase(), articleCode: oup[6],
				...(oup[2] ? { volume: oup[2] } : {}), ...(oup[3] ? { issue: oup[3] } : {}),
				...(oup[4] ? { page: oup[4] } : {}), ...(oup[5] ? { assetId: oup[5] } : {}),
			};
		}
	}
	return ACADEMIC_HOSTS.has(host) ? { kind: "url", url: `${parsed.origin}${parsed.pathname}${parsed.search}` } : undefined;
}

async function fetchJsonWithTimeout(url: string, fetchApi: typeof fetch, headers: Record<string, string> = {}, signal?: AbortSignal): Promise<Record<string, unknown> | undefined> {
	if (signal?.aborted) return undefined;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
	(timer as { unref?: () => void }).unref?.();
	const onAbort = () => controller.abort();
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		const resp = await fetchApi(url, { headers: { accept: "application/json", ...headers }, signal: controller.signal });
		if (!resp.ok) {
			await resp.body?.cancel().catch(() => {});
			return undefined;
		}
		return asRecord(await resp.json());
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	}
}

function scrubEndpoint(rawUrl: string): string {
	try {
		const parsed = new URL(rawUrl);
		if (parsed.searchParams.has("api_key")) parsed.searchParams.set("api_key", "[redacted]");
		parsed.searchParams.delete("email");
		return parsed.toString();
	} catch { return rawUrl; }
}

function parseCrossrefItem(item: Record<string, unknown>, fallbackDoi?: string): Omit<AcademicMetadataRecord, "endpoints" | "title"> & { title?: string } {
	const titles = Array.isArray(item.title) ? item.title : [];
	const title = typeof titles[0] === "string" && titles[0].trim() ? titles[0].trim() : undefined;
	const authors = dedupeAuthors(
		(Array.isArray(item.author) ? item.author : []).map((a) => {
			const rec = asRecord(a);
			return stringField(rec, "name") ?? [stringField(rec, "given"), stringField(rec, "family")].filter(Boolean).join(" ").trim();
		}),
	);
	const rawAbs = stringField(item, "abstract");
	const container = Array.isArray(item["container-title"]) ? item["container-title"] : [];
	const venue = typeof container[0] === "string" && container[0].trim() ? container[0].trim() : undefined;
	const dateParts = Array.isArray(asRecord(item.issued)?.["date-parts"]) ? (asRecord(item.issued)!["date-parts"] as unknown[])[0] : undefined;
	const year = Array.isArray(dateParts) && typeof dateParts[0] === "number" ? dateParts[0] : undefined;
	return { title, authors, venue, year, doi: stringField(item, "DOI") ?? fallbackDoi, abstract: rawAbs ? stripHtmlToText(rawAbs) : undefined };
}

function parseEuropePmcItem(item: Record<string, unknown>, fallbackDoi?: string): Omit<AcademicMetadataRecord, "endpoints" | "title"> & { title?: string } {
	const rawAbs = stringField(item, "abstractText");
	const ftEntries = (Array.isArray(asRecord(item.fullTextUrlList)?.fullTextUrl) ? (asRecord(item.fullTextUrlList)!.fullTextUrl as unknown[]) : []).map(asRecord);
	const rawPdf = stringField(ftEntries.find((i) => stringField(i, "documentStyle")?.toLowerCase() === "pdf"), "url");
	const rawOaHtml = stringField(ftEntries.find((i) => stringField(i, "availabilityCode")?.toUpperCase() === "OA" && stringField(i, "documentStyle")?.toLowerCase() !== "pdf"), "url");
	const { oaPdfUrl, oaUrl } = classifyOaLinks([rawPdf], [rawOaHtml]);
	const venue = stringField(item, "journalTitle") ?? stringField(asRecord(asRecord(item.journalInfo)?.journal), "title");
	return {
		title: stringField(item, "title"), authors: dedupeAuthors(stringField(item, "authorString")?.split(/,\s*/) ?? []),
		venue, year: numberField(item, "pubYear"), doi: stringField(item, "doi") ?? fallbackDoi,
		abstract: rawAbs ? stripHtmlToText(rawAbs) : undefined, oaPdfUrl, oaUrl,
	};
}

function matchesOupEuropePmcItem(item: Record<string, unknown>, id: Extract<AcademicIdentifier, { kind: "oup" }>): boolean {
	const code = id.articleCode.toLowerCase();
	const isAlnumCode = /[a-z]/.test(code) && code.length >= 5;
	const ftEntries = Array.isArray(asRecord(item.fullTextUrlList)?.fullTextUrl) ? (asRecord(item.fullTextUrlList)!.fullTextUrl as unknown[]) : [];
	if (ftEntries.some((raw) => { const u = parseHttpUrl(stringField(asRecord(raw), "url") ?? ""); return u?.hostname.toLowerCase() === "academic.oup.com" && u.pathname.toLowerCase().includes(`/${code}.pdf`); })) return true;
	const doi = stringField(item, "doi")?.toLowerCase();
	if (!doi?.endsWith(`/${code}`)) return false;
	const ji = asRecord(item.journalInfo);
	const vol = stringField(ji, "volume") ?? stringField(item, "journalVolume");
	const iss = stringField(ji, "issue") ?? stringField(item, "issue");
	const pg = stringField(item, "pageInfo");
	if (isAlnumCode) return !id.volume || !vol || vol === id.volume;
	return Boolean(id.volume && id.page && vol === id.volume && (!id.issue || !iss || iss === id.issue) && (pg === id.page || pg?.startsWith(`${id.page}-`)));
}

function matchesOupCrossrefItem(item: Record<string, unknown>, id: Extract<AcademicIdentifier, { kind: "oup" }>): boolean {
	const code = id.articleCode.toLowerCase();
	const isAlnumCode = /[a-z]/.test(code) && code.length >= 5;
	const doi = stringField(item, "DOI")?.toLowerCase();
	const links = Array.isArray(item.link) ? item.link : [];
	const linkUrls = links.map((l) => parseHttpUrl(stringField(asRecord(l), "URL") ?? "")).filter((u): u is URL => Boolean(u));
	const primaryUrl = parseHttpUrl(stringField(asRecord(asRecord(item.resource)?.primary), "URL") ?? "");
	const oupUrls = [...(primaryUrl ? [primaryUrl] : []), ...linkUrls].filter((u) => u.hostname.toLowerCase() === "academic.oup.com");
	if (oupUrls.some((u) => u.pathname.toLowerCase().includes(`/${code}.pdf`))) return true;
	const isOupHosted = oupUrls.length > 0 || Boolean(doi?.startsWith("10.1093/"));
	if (!isOupHosted) return false;
	const vol = stringField(item, "volume");
	const pg = stringField(item, "page");
	const sameJournal = Boolean(doi?.includes(`/${id.journal}/`) || oupUrls.some((u) => u.pathname.toLowerCase().startsWith(`/${id.journal}/`)));
	const volPageOk = Boolean(id.volume && id.issue && id.page && vol === id.volume && stringField(item, "issue") === id.issue && (pg === id.page || pg?.startsWith(`${id.page}-`) || stringField(item, "article-number") === id.page));
	if (doi?.endsWith(`/${code}`)) return isAlnumCode ? (!id.volume || !vol || vol === id.volume) : (sameJournal && volPageOk);
	return sameJournal && volPageOk;
}

function parseOpenAlexWork(work: Record<string, unknown>, endpoint: string): AcademicMetadataRecord | undefined {
	const title = stringField(work, "display_name") ?? stringField(work, "title");
	if (!title) return undefined;
	const authors = dedupeAuthors(
		(Array.isArray(work.authorships) ? work.authorships : []).map((item) => stringField(asRecord(asRecord(item)?.author), "display_name")),
	);
	const primary = asRecord(work.primary_location);
	const bestOa = asRecord(work.best_oa_location);
	const openAccess = asRecord(work.open_access);
	const oaLanding = openAccess?.is_oa === false ? undefined : stringField(openAccess, "oa_url");
	const { oaPdfUrl, oaUrl } = classifyOaLinks([stringField(bestOa, "pdf_url"), stringField(primary, "pdf_url")], [oaLanding]);
	const rawDoi = stringField(work, "doi");
	return {
		title, authors, venue: stringField(asRecord(primary?.source), "display_name"), year: numberField(work, "publication_year"),
		doi: rawDoi ? rawDoi.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "") : undefined,
		abstract: reconstructInvertedAbstract(work.abstract_inverted_index), oaPdfUrl, oaUrl, endpoints: [scrubEndpoint(endpoint)],
	};
}

/** Katman 2: OpenAlex -> Crossref -> Unpaywall -> Europe PMC üzerinden dürüst üstveri/özet getirir. */
export async function fetchAcademicApiMetadata(
	identifier: AcademicIdentifier,
	options: { fetchApi?: typeof fetch; readEnv?: (key: string) => string | undefined; signal?: AbortSignal } = {},
): Promise<AcademicMetadataRecord | undefined> {
	const fetchApi = options.fetchApi ?? globalThis.fetch;
	const readEnv = options.readEnv ?? readDatabaseEnv;
	const openAlexKey = readEnv("OPENALEX_API_KEY");
	const withKey = (u: string) => (openAlexKey ? `${u}${u.includes("?") ? "&" : "?"}api_key=${encodeURIComponent(openAlexKey)}` : u);

	let merged: AcademicMetadataRecord | undefined;
	const endpoints: string[] = [];
	const addEndpoint = (ep: string): void => {
		const clean = scrubEndpoint(ep);
		if (!endpoints.includes(clean)) endpoints.push(clean);
	};
	const tryOpenAlex = async (url: string): Promise<void> => {
		const payload = await fetchJsonWithTimeout(withKey(url), fetchApi, {}, options.signal);
		const work = payload ? (Array.isArray(payload.results) ? asRecord(payload.results[0]) : payload) : undefined;
		const parsed = work ? parseOpenAlexWork(work, url) : undefined;
		if (!parsed) return;
		merged = parsed;
		for (const ep of parsed.endpoints) addEndpoint(ep);
	};

	if (identifier.kind === "clinicaltrials") {
		const ctUrl = `https://clinicaltrials.gov/api/v2/studies/${encodeURIComponent(identifier.id)}`;
		const study = await fetchJsonWithTimeout(ctUrl, fetchApi, {}, options.signal);
		const ps = asRecord(study?.protocolSection);
		const ident = asRecord(ps?.identificationModule);
		const statusMod = asRecord(ps?.statusModule);
		const designMod = asRecord(ps?.designModule);
		const descMod = asRecord(ps?.descriptionModule);
		const sponsorMod = asRecord(ps?.sponsorCollaboratorsModule);
		const armsMod = asRecord(ps?.armsInterventionsModule);
		const outcomesMod = asRecord(ps?.outcomesModule);
		const title = stringField(ident, "officialTitle") ?? stringField(ident, "briefTitle");
		if (title) {
			addEndpoint(ctUrl);
			const leadSponsor = stringField(asRecord(sponsorMod?.leadSponsor), "name");
			const status = stringField(statusMod, "overallStatus");
			const startDate = stringField(asRecord(statusMod?.startDateStruct), "date");
			const yearMatch = startDate ? /\b(19|20)\d{2}\b/.exec(startDate) : null;
			const enrollment = asRecord(designMod?.enrollmentInfo);
			const enrollCount = numberField(enrollment, "count");
			const enrollType = stringField(enrollment, "type");
			const phases = Array.isArray(designMod?.phases) ? designMod.phases.filter((p): p is string => typeof p === "string") : [];
			const interventions = Array.isArray(armsMod?.interventions)
				? armsMod.interventions.map((i) => stringField(asRecord(i), "name")).filter((v): v is string => Boolean(v)).slice(0, 6)
				: [];
			const primaryOutcomes = Array.isArray(outcomesMod?.primaryOutcomes)
				? outcomesMod.primaryOutcomes.map((o) => stringField(asRecord(o), "measure")).filter((v): v is string => Boolean(v)).slice(0, 4)
				: [];
			const parts = [
				`NCT: ${identifier.id}${status ? ` · Durum: ${status}` : ""}${phases.length ? ` · Faz: ${phases.join(", ")}` : ""}${enrollCount !== undefined ? ` · Örneklem: ${enrollCount}${enrollType ? ` (${enrollType})` : ""}` : ""}`,
				interventions.length ? `Müdahaleler: ${interventions.join("; ")}` : "",
				primaryOutcomes.length ? `Birincil Sonlanımlar: ${primaryOutcomes.join("; ")}` : "",
				stringField(descMod, "briefSummary") ?? "",
				stringField(descMod, "detailedDescription") ?? "",
				study?.hasResults === true ? "Not: ClinicalTrials.gov kaydında çalışma sonuçları paylaşılmış." : "Not: ClinicalTrials.gov kaydında sonuç verisi paylaşılmamış.",
			].filter(Boolean);
			return {
				title,
				authors: leadSponsor ? [leadSponsor] : [],
				venue: "ClinicalTrials.gov",
				year: yearMatch ? Number(yearMatch[0]) : undefined,
				abstract: parts.join("\n\n"),
				endpoints,
			};
		}
		return undefined;
	}

	const initialDoi = identifier.kind === "doi" ? identifier.doi : identifier.kind === "ssrn" ? identifier.inferredDoi : undefined;
	if (initialDoi) await tryOpenAlex(`https://api.openalex.org/works/https://doi.org/${encodeURIComponent(initialDoi)}`);
	if (!merged && identifier.kind === "ssrn") {
		await tryOpenAlex(`https://api.openalex.org/works?filter=locations.landing_page_url:${encodeURIComponent(`https://papers.ssrn.com/sol3/papers.cfm?abstract_id=${identifier.id}`)}&per-page=1`);
	} else if (!merged && identifier.kind === "ieee") {
		await tryOpenAlex(`https://api.openalex.org/works?filter=locations.landing_page_url:${encodeURIComponent(`https://ieeexplore.ieee.org/document/${identifier.id}`)}&per-page=1`);
	} else if (!merged && identifier.kind === "pii") {
		await tryOpenAlex(`https://api.openalex.org/works?filter=ids.pii:${encodeURIComponent(identifier.id)}&per-page=1`);
		if (!merged) {
			const ua = buildCrossrefUserAgent(readEnv("CROSSREF_MAILTO") ?? readEnv("UNPAYWALL_EMAIL"));
			const crAltUrl = `https://api.crossref.org/works?filter=alternative-id:${encodeURIComponent(identifier.id)}&rows=1`;
			const crPayload = await fetchJsonWithTimeout(crAltUrl, fetchApi, { "user-agent": ua }, options.signal);
			const crItem = asRecord(Array.isArray(asRecord(crPayload?.message)?.items) ? (asRecord(crPayload?.message)!.items as unknown[])[0] : undefined);
			if (crItem && stringField(crItem, "DOI")) {
				addEndpoint(crAltUrl);
				const parsed = parseCrossrefItem(crItem);
				if (parsed.title) merged = { ...parsed, title: parsed.title, endpoints };
			}
		}
		if (!merged) await tryOpenAlex(`https://api.openalex.org/works?search=${encodeURIComponent(identifier.id)}&per-page=1`);
	} else if (!merged && identifier.kind === "oup") {
		const epmcOupUrl = `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${encodeURIComponent(identifier.articleCode)}&format=json&resultType=core&pageSize=5`;
		const epmcList = asRecord((await fetchJsonWithTimeout(epmcOupUrl, fetchApi, {}, options.signal))?.resultList);
		const epmcHit = (Array.isArray(epmcList?.result) ? epmcList.result : []).map(asRecord).find((it): it is Record<string, unknown> => Boolean(it && matchesOupEuropePmcItem(it, identifier)));
		if (epmcHit) {
			addEndpoint(epmcOupUrl);
			const parsed = parseEuropePmcItem(epmcHit);
			if (parsed.title) merged = { ...parsed, title: parsed.title, endpoints };
		}
		if (!merged) {
			const ua = buildCrossrefUserAgent(readEnv("CROSSREF_MAILTO") ?? readEnv("UNPAYWALL_EMAIL"));
			const crOupUrl = `https://api.crossref.org/works?query.bibliographic=${encodeURIComponent(identifier.articleCode)}&rows=5`;
			const crPayload = await fetchJsonWithTimeout(crOupUrl, fetchApi, { "user-agent": ua }, options.signal);
			const items = Array.isArray(asRecord(crPayload?.message)?.items) ? (asRecord(crPayload?.message)!.items as unknown[]) : [];
			const match = items.map(asRecord).find((it): it is Record<string, unknown> => Boolean(it && matchesOupCrossrefItem(it, identifier)));
			if (match) {
				addEndpoint(crOupUrl);
				const parsed = parseCrossrefItem(match);
				if (parsed.title) merged = { ...parsed, title: parsed.title, endpoints };
			}
		}
	} else if (!merged && identifier.kind === "url") {
		if (isLikelyPdfUrl(identifier.url)) {
			const htmlAlt = deriveAcademicHtmlFallbackUrl(identifier.url);
			if (htmlAlt) await tryOpenAlex(`https://api.openalex.org/works?filter=locations.landing_page_url:${encodeURIComponent(htmlAlt)}&per-page=1`);
			if (!merged) {
				const u = parseHttpUrl(identifier.url.split("?")[0]!);
				const slug = u && (u.hostname === "nature.com" || u.hostname === "www.nature.com") ? NATURE_ARTICLE_SLUG_RE.exec(u.pathname)?.[1] : undefined;
				if (slug) await tryOpenAlex(`https://api.openalex.org/works/https://doi.org/${encodeURIComponent(`10.1038/${slug}`)}`);
			}
		}
		if (!merged) await tryOpenAlex(`https://api.openalex.org/works?filter=locations.landing_page_url:${encodeURIComponent(identifier.url)}&per-page=1`);
	} else if (!merged && identifier.kind === "title") {
		const url = `https://api.openalex.org/works?search=${encodeURIComponent(identifier.title)}&per-page=3`;
		const payload = await fetchJsonWithTimeout(withKey(url), fetchApi, {}, options.signal);
		const results = Array.isArray(payload?.results) ? payload.results : [];
		for (const item of results) {
			const parsed = parseOpenAlexWork(asRecord(item) ?? {}, url);
			if (parsed && titleOverlapRatio(identifier.title, parsed.title) >= 0.7) {
				merged = parsed;
				for (const ep of parsed.endpoints) addEndpoint(ep);
				break;
			}
		}
	}

	const activeDoi = merged?.doi ?? initialDoi;
	const unpaywallEmail = activeDoi ? readEnv("UNPAYWALL_EMAIL") : undefined;
	const crUrl = activeDoi && (!merged || !merged.abstract) ? `https://api.crossref.org/works/${encodeURIComponent(activeDoi)}` : undefined;
	const upUrl = activeDoi && unpaywallEmail && (!merged || !merged.oaPdfUrl) ? `https://api.unpaywall.org/v2/${encodeURIComponent(activeDoi)}?email=${encodeURIComponent(unpaywallEmail)}` : undefined;
	const crUa = buildCrossrefUserAgent(crUrl ? (readEnv("CROSSREF_MAILTO") ?? unpaywallEmail) : undefined);
	const [crPayload, up] = await Promise.all([
		crUrl ? fetchJsonWithTimeout(crUrl, fetchApi, { "user-agent": crUa }, options.signal) : Promise.resolve(undefined),
		upUrl ? fetchJsonWithTimeout(upUrl, fetchApi, {}, options.signal) : Promise.resolve(undefined),
	]);
	const msg = asRecord(crPayload?.message);
	if (msg && crUrl && activeDoi) {
		addEndpoint(crUrl);
		const parsed = parseCrossrefItem(msg, activeDoi);
		if (merged) merged = { ...merged, abstract: merged.abstract ?? parsed.abstract, venue: merged.venue ?? parsed.venue, year: merged.year ?? parsed.year, authors: merged.authors.length ? merged.authors : parsed.authors, endpoints };
		else if (parsed.title) merged = { ...parsed, title: parsed.title, doi: activeDoi, endpoints };
	}
	if (up && upUrl && activeDoi) {
		addEndpoint(upUrl);
		const bestOa = asRecord(up.best_oa_location);
		const { oaPdfUrl, oaUrl } = classifyOaLinks([stringField(bestOa, "url_for_pdf")], [stringField(bestOa, "url_for_landing_page")]);
		if (merged) merged = { ...merged, oaPdfUrl: merged.oaPdfUrl ?? oaPdfUrl, oaUrl: merged.oaUrl ?? oaUrl, endpoints };
		else if (stringField(up, "title")) merged = { title: stringField(up, "title")!, authors: [], venue: stringField(up, "journal_name"), year: numberField(up, "year"), doi: activeDoi, oaPdfUrl, oaUrl, endpoints };
	}

	if (activeDoi && (!merged || !merged.abstract)) {
		const epmcUrl = `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${encodeURIComponent(`DOI:"${activeDoi.replace(/"/g, '\\"')}"`)}&format=json&resultType=core&pageSize=1`;
		const list = asRecord((await fetchJsonWithTimeout(epmcUrl, fetchApi, {}, options.signal))?.resultList);
		const first = Array.isArray(list?.result) ? asRecord(list.result[0]) : undefined;
		if (first) {
			addEndpoint(epmcUrl);
			const parsed = parseEuropePmcItem(first, activeDoi);
			if (merged) merged = { ...merged, abstract: merged.abstract ?? parsed.abstract, oaPdfUrl: merged.oaPdfUrl ?? parsed.oaPdfUrl, oaUrl: merged.oaUrl ?? parsed.oaUrl, endpoints };
			else if (parsed.title) merged = { ...parsed, title: parsed.title, doi: activeDoi, endpoints };
		}
	}

	// Semantic Scholar: tek deneme, HTTP 429 veya soğuma penceresinde beklemeden vazgeç.
	if (activeDoi && (!merged || !merged.abstract)) {
		const s2Url = `https://api.semanticscholar.org/graph/v1/paper/DOI:${encodeURIComponent(activeDoi)}?fields=title,abstract,year,venue,authors,openAccessPdf`;
		const useSharedS2 = !options.fetchApi || options.fetchApi === globalThis.fetch;
		const s2Key = useSharedS2 ? undefined : readEnv("SEMANTIC_SCHOLAR_API_KEY");
		const s2 = useSharedS2
			? await fetchSemanticScholar(new URL(s2Url), options.signal, { maxAttempts: 1, maxRetryWaitMs: SEMANTIC_SCHOLAR_MIN_GAP_MS }).then(asRecord).catch(() => undefined)
			: await fetchJsonWithTimeout(s2Url, fetchApi, s2Key ? { "x-api-key": s2Key } : {}, options.signal);
		if (s2 && (stringField(s2, "title") || stringField(s2, "abstract"))) {
			addEndpoint(s2Url);
			const s2Abs = stringField(s2, "abstract");
			const { oaPdfUrl, oaUrl } = classifyOaLinks([], [stringField(asRecord(s2.openAccessPdf), "url")]);
			const s2Authors = dedupeAuthors((Array.isArray(s2.authors) ? s2.authors : []).map((a) => stringField(asRecord(a), "name")));
			if (merged) {
				merged = {
					...merged, abstract: merged.abstract ?? s2Abs, oaPdfUrl: merged.oaPdfUrl ?? oaPdfUrl, oaUrl: merged.oaUrl ?? oaUrl,
					venue: merged.venue ?? stringField(s2, "venue"), year: merged.year ?? numberField(s2, "year"),
					authors: merged.authors.length ? merged.authors : s2Authors, endpoints,
				};
			} else if (stringField(s2, "title")) {
				merged = { title: stringField(s2, "title")!, authors: s2Authors, venue: stringField(s2, "venue"), year: numberField(s2, "year"), doi: activeDoi, abstract: s2Abs, oaPdfUrl, oaUrl, endpoints };
			}
		}
	}

	return merged ? { ...merged, endpoints } : undefined;
}

export function formatAcademicRecord(record: AcademicMetadataRecord, gateReason?: string): string {
	const gateDetail = gateReason ? ` (${gateReason})` : "";
	const authors = dedupeAuthors(record.authors);
	const lines = [
		ABSTRACT_HEADING, "",
		`> Not: Yayıncı sayfası doğrudan açılamadı${gateDetail}; CAPTCHA/WAF atlanmadı. Üstveri ve özet resmî akademik API'lerden alındı.`, "",
		`Başlık: ${record.title}`,
		`Yazarlar: ${authors.length ? authors.join(", ") : "sağlanmadı"}`,
		`Dergi/Yer: ${record.venue ?? "sağlanmadı"}`,
		`Yıl: ${record.year ?? "sağlanmadı"}`,
		`DOI: ${record.doi ?? "sağlanmadı"}`,
	];
	if (record.oaPdfUrl && !isDoiLandingUrl(record.oaPdfUrl)) lines.push(`Açık Erişim PDF: ${record.oaPdfUrl}`);
	else if (record.oaUrl ?? record.oaPdfUrl) lines.push(`Açık Erişim Bağlantısı: ${record.oaUrl ?? record.oaPdfUrl}`);
	lines.push("", record.abstract ? `Özet:\n${record.abstract}` : "Özet: sağlanmadı (resmî akademik API kaydında özet metni yok).");
	return lines.join("\n");
}
