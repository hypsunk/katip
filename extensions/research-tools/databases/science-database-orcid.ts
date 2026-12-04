import { normalizeDoi, normalizePmid } from "../../../scripts/lib/research/identity.mjs";
import { createRequestPacer } from "./request-pacer.js";
import { stripXmlTagsPreservingInequalities } from "./science-database-europepmc-http.js";
import {
	parseRetryAfterMs,
	REQUEST_TIMEOUT_MS,
	requestSignal,
	ScienceDatabaseRequestError,
} from "./science-database-http.js";

// ORCID Public API v3.0: anahtarsız araştırmacı kimliği (ORCID ID) doğrulama,
// profil/kurum/yayın çözümleme ve yazar arama bağdaştırıcısı.

export type OrcidScienceDatabaseSource = "orcid";

export type OrcidSearchParams = {
	abstractChars?: number;
	limit?: number;
	offset?: number;
	query: string;
	signal?: AbortSignal;
	sort?: "pub_date" | "relevance";
};

export const ORCID_API_BASE = "https://pub.orcid.org/v3.0";
export const ORCID_DOCS = "https://info.orcid.org/documentation/api-tutorials/api-tutorial-read-data-on-a-record/";
export const ORCID_MIN_GAP_MS = 200;

const USER_AGENT = "katip-science-database-search/1.0 (https://github.com/hypsunk/katip)";
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 100;
const DEFAULT_ABSTRACT_CHARS = 1_500;
const DEFAULT_RETRY_DELAY_MS = 1_000;
const MAX_SERVER_RETRY_MS = 10_000;
const MAX_ATTEMPTS = 2;
const RETRY_STATUSES = new Set([429, 503]);

const ORCID_URL_PREFIX_RE = /^https?:\/\/(?:www\.|sandbox\.)?orcid\.org\//i;
const ORCID_SCHEME_PREFIX_RE = /^orcid\s*:\s*/i;
const ORCID_SHAPE_RE = /^(\d{4})-?(\d{4})-?(\d{4})-?(\d{3}[\dXx])$/;

const orcidPacer = createRequestPacer();

let timeoutMs = REQUEST_TIMEOUT_MS;
let retryDelayMs = DEFAULT_RETRY_DELAY_MS;

export function setOrcidTransportForTests(options: { retryDelayMs?: number; timeoutMs?: number } = {}): void {
	timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
	retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
}

export function isOrcidScienceDatabaseSource(source: string): source is OrcidScienceDatabaseSource {
	return source === "orcid";
}

/** ISO/IEC 7064 MOD 11-2 sağlama toplamı doğrulaması. */
export function isValidOrcidChecksum(orcid: string): boolean {
	const compact = orcid.replace(/-/g, "").toUpperCase();
	if (!/^\d{15}[\dX]$/.test(compact)) return false;
	let total = 0;
	for (let i = 0; i < 15; i += 1) {
		total = (total + Number.parseInt(compact[i]!, 10)) * 2;
	}
	const remainder = total % 11;
	const result = (12 - remainder) % 11;
	const expected = result === 10 ? "X" : String(result);
	return compact[15] === expected;
}

/** ORCID kimliğini `0000-0002-1825-0097` biçimine çevirir ve sağlama toplamını doğrular. */
export function normalizeOrcidId(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const cleaned = value
		.trim()
		.replace(ORCID_URL_PREFIX_RE, "")
		.replace(ORCID_SCHEME_PREFIX_RE, "")
		.replace(/\/+$/, "")
		.trim();
	const match = cleaned.match(ORCID_SHAPE_RE);
	if (!match) return undefined;
	const formatted = `${match[1]}-${match[2]}-${match[3]}-${match[4]!.toUpperCase()}`;
	return isValidOrcidChecksum(formatted) ? formatted : undefined;
}

function looksLikeExplicitOrcidAttempt(raw: string): boolean {
	const trimmed = raw.trim();
	if (ORCID_URL_PREFIX_RE.test(trimmed)) return true;
	if (ORCID_SCHEME_PREFIX_RE.test(trimmed)) {
		const rest = trimmed.replace(ORCID_SCHEME_PREFIX_RE, "").trim();
		return !/\s/.test(rest) && rest.length > 0;
	}
	return ORCID_SHAPE_RE.test(trimmed);
}

function recordValue(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function arrayValue(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function stringValue(value: unknown): string | undefined {
	if (typeof value === "string" && value.trim()) return value.trim();
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	return undefined;
}

function numberValue(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
	return undefined;
}

function safeLimit(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value)) return DEFAULT_LIMIT;
	return Math.max(1, Math.min(Math.floor(value), MAX_LIMIT));
}

function safeOffset(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value)) return 0;
	return Math.max(0, Math.floor(value));
}

function safeAbstractChars(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value)) return DEFAULT_ABSTRACT_CHARS;
	return Math.max(0, Math.min(Math.floor(value), 20_000));
}

function cleanText(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	const stripped = stripXmlTagsPreservingInequalities(raw).replace(/\s+/g, " ").trim();
	return stripped || undefined;
}

function truncateText(text: string | undefined, maxChars: number): string | undefined {
	if (!text) return undefined;
	if (maxChars <= 0) return "";
	if (text.length <= maxChars) return text;
	const cut = text.slice(0, maxChars);
	const space = cut.lastIndexOf(" ");
	return `${(space > maxChars * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

function httpUrl(value: unknown): string | undefined {
	const raw = stringValue(value);
	if (!raw) return undefined;
	try {
		const parsed = new URL(raw);
		return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.toString() : undefined;
	} catch {
		return undefined;
	}
}

function addUnique(target: string[], value: string | undefined): void {
	if (value && !target.includes(value)) target.push(value);
}

function abortError(signal: AbortSignal): Error {
	if (signal.reason instanceof Error) return signal.reason;
	return Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
}

function isAbortError(error: unknown): boolean {
	return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.reject(abortError(signal));
	if (ms <= 0) return Promise.resolve();
	const pending = Promise.withResolvers<void>();
	const onAbort = () => {
		clearTimeout(timer);
		pending.reject(abortError(signal!));
	};
	const timer = setTimeout(() => {
		signal?.removeEventListener("abort", onAbort);
		pending.resolve();
	}, ms);
	signal?.addEventListener("abort", onAbort, { once: true });
	return pending.promise;
}

function orcidValueField(container: unknown): string | undefined {
	return stringValue(recordValue(container).value);
}

function parseOrcidDate(container: unknown): { date?: string; year?: number } {
	const rec = recordValue(container);
	const yearStr = orcidValueField(rec.year);
	if (!yearStr || !/^\d{4}$/.test(yearStr)) return {};
	const year = Number.parseInt(yearStr, 10);
	const monthStr = orcidValueField(rec.month);
	const dayStr = orcidValueField(rec.day);
	const parts = [yearStr];
	if (monthStr && /^\d{1,2}$/.test(monthStr)) {
		parts.push(monthStr.padStart(2, "0"));
		if (dayStr && /^\d{1,2}$/.test(dayStr)) {
			parts.push(dayStr.padStart(2, "0"));
		}
	}
	return { year, date: parts.join("-") };
}

type OrcidAffiliation = {
	city?: string;
	country?: string;
	current: boolean;
	department?: string;
	endYear?: number;
	organization: string;
	role?: string;
	startYear?: number;
};

function extractAffiliations(activities: Record<string, unknown>): OrcidAffiliation[] {
	const employments = recordValue(activities.employments);
	const rawSummaries: Record<string, unknown>[] = [];
	for (const group of arrayValue(employments["affiliation-group"])) {
		for (const item of arrayValue(recordValue(group).summaries)) {
			const summary = recordValue(recordValue(item)["employment-summary"]);
			if (Object.keys(summary).length) rawSummaries.push(summary);
		}
	}
	for (const direct of arrayValue(employments["employment-summary"])) {
		const summary = recordValue(direct);
		if (Object.keys(summary).length) rawSummaries.push(summary);
	}

	const affiliations: OrcidAffiliation[] = [];
	const seen = new Set<string>();
	for (const summary of rawSummaries) {
		const org = recordValue(summary.organization);
		const organization = stringValue(org.name);
		if (!organization) continue;
		const role = stringValue(summary["role-title"]);
		const department = stringValue(summary["department-name"]);
		const address = recordValue(org.address);
		const city = stringValue(address.city);
		const country = stringValue(address.country);
		const start = parseOrcidDate(summary["start-date"]);
		const end = parseOrcidDate(summary["end-date"]);
		const current = end.year === undefined;
		const dedupeKey = `${organization.toLowerCase()}|${(role ?? "").toLowerCase()}|${start.year ?? ""}|${end.year ?? ""}`;
		if (seen.has(dedupeKey)) continue;
		seen.add(dedupeKey);
		affiliations.push({
			organization,
			...(role ? { role } : {}),
			...(department ? { department } : {}),
			...(city ? { city } : {}),
			...(country ? { country } : {}),
			...(start.year !== undefined ? { startYear: start.year } : {}),
			...(end.year !== undefined ? { endYear: end.year } : {}),
			current,
		});
	}

	affiliations.sort((a, b) => {
		if (a.current !== b.current) return a.current ? -1 : 1;
		return (b.startYear ?? 0) - (a.startYear ?? 0);
	});
	return affiliations;
}

type OrcidWork = {
	doi?: string;
	doiUrl?: string;
	pmid?: string;
	publicationDate?: string;
	putCode?: number;
	title?: string;
	type?: string;
	url?: string;
	venue?: string;
	year?: number;
};

function extractWorkExternalIds(group: Record<string, unknown>, summary: Record<string, unknown>): { doi?: string; pmid?: string } {
	const entries = [
		...arrayValue(recordValue(group["external-ids"])["external-id"]),
		...arrayValue(recordValue(summary["external-ids"])["external-id"]),
	];
	let doi: string | undefined;
	let pmid: string | undefined;
	for (const entry of entries) {
		const rec = recordValue(entry);
		const type = stringValue(rec["external-id-type"])?.toLowerCase();
		const value = stringValue(rec["external-id-value"]) ?? orcidValueField(rec["external-id-url"]);
		if (!value) continue;
		if (!doi && type === "doi") doi = normalizeDoi(value);
		else if (!pmid && type === "pmid") pmid = normalizePmid(value);
	}
	return { ...(doi ? { doi } : {}), ...(pmid ? { pmid } : {}) };
}

function extractWorks(activities: Record<string, unknown>): OrcidWork[] {
	const groups = arrayValue(recordValue(activities.works).group);
	const works: OrcidWork[] = [];
	for (const rawGroup of groups) {
		const group = recordValue(rawGroup);
		const summary = recordValue(arrayValue(group["work-summary"])[0]);
		const title = cleanText(orcidValueField(recordValue(summary.title).title));
		const ext = extractWorkExternalIds(group, summary);
		if (!title && !ext.doi) continue;
		const pubDate = parseOrcidDate(summary["publication-date"]);
		const venue = cleanText(orcidValueField(summary["journal-title"]));
		const type = stringValue(summary.type);
		const doiUrl = ext.doi ? `https://doi.org/${ext.doi}` : undefined;
		const url = httpUrl(orcidValueField(summary.url)) ?? doiUrl;
		const putCode = numberValue(summary["put-code"]);
		works.push({
			...(title ? { title } : {}),
			...(pubDate.year !== undefined ? { year: pubDate.year } : {}),
			...(pubDate.date ? { publicationDate: pubDate.date } : {}),
			...(venue ? { venue } : {}),
			...(type ? { type } : {}),
			...(ext.doi ? { doi: ext.doi, doiUrl } : {}),
			...(ext.pmid ? { pmid: ext.pmid } : {}),
			...(url ? { url } : {}),
			...(putCode !== undefined ? { putCode } : {}),
		});
	}
	works.sort((a, b) => {
		const dateCompare = (b.publicationDate ?? "").localeCompare(a.publicationDate ?? "");
		if (dateCompare !== 0) return dateCompare;
		return (b.year ?? 0) - (a.year ?? 0);
	});
	return works;
}

function normalizeOrcidProfile(
	orcid: string,
	payload: Record<string, unknown>,
	limit: number,
	offset: number,
	abstractChars: number,
): Record<string, unknown> {
	const person = recordValue(payload.person);
	const nameBlock = recordValue(person.name);
	const givenName = stringValue(orcidValueField(nameBlock["given-names"]));
	const familyName = stringValue(orcidValueField(nameBlock["family-name"]));
	const creditName = stringValue(orcidValueField(nameBlock["credit-name"]));
	const fullName = [givenName, familyName].filter(Boolean).join(" ").trim() || undefined;
	const canonicalName = creditName ?? fullName;

	const otherNames: string[] = [];
	if (creditName && fullName && fullName !== creditName) addUnique(otherNames, fullName);
	for (const entry of arrayValue(recordValue(person["other-names"])["other-name"])) {
		const alias = stringValue(recordValue(entry).content);
		if (alias && alias !== canonicalName) addUnique(otherNames, alias);
	}

	const keywords: string[] = [];
	for (const entry of arrayValue(recordValue(person.keywords).keyword)) {
		addUnique(keywords, stringValue(recordValue(entry).content));
	}

	const biography = truncateText(cleanText(stringValue(recordValue(person.biography).content)), abstractChars);
	const activities = recordValue(payload["activities-summary"]);
	const affiliations = extractAffiliations(activities);
	const currentAffiliations = affiliations.filter((aff) => aff.current);
	const institutions: string[] = [];
	for (const aff of affiliations) addUnique(institutions, aff.organization);

	const allWorks = extractWorks(activities);
	const recentWorks = allWorks.slice(offset, offset + limit);

	return {
		id: `orcid:${orcid}`,
		orcid,
		url: `https://orcid.org/${orcid}`,
		...(canonicalName ? { canonicalName } : {}),
		...(givenName ? { givenName } : {}),
		...(familyName ? { familyName } : {}),
		...(creditName ? { creditName } : {}),
		otherNames,
		affiliations,
		currentAffiliations,
		institutions,
		...(biography ? { biography } : {}),
		...(keywords.length ? { keywords } : {}),
		worksCount: allWorks.length,
		recentWorks,
	};
}

function normalizeExpandedResultItem(item: unknown): Record<string, unknown> | undefined {
	const rec = recordValue(item);
	const orcid = normalizeOrcidId(stringValue(rec["orcid-id"]));
	if (!orcid) return undefined;
	const givenName = stringValue(rec["given-names"]);
	const familyName = stringValue(rec["family-names"]);
	const creditName = stringValue(rec["credit-name"]);
	const fullName = [givenName, familyName].filter(Boolean).join(" ").trim() || undefined;
	const canonicalName = creditName ?? fullName;

	const otherNames: string[] = [];
	if (creditName && fullName && fullName !== creditName) addUnique(otherNames, fullName);
	for (const alias of arrayValue(rec["other-name"])) {
		const cleaned = stringValue(alias);
		if (cleaned && cleaned !== canonicalName) addUnique(otherNames, cleaned);
	}

	const institutions: string[] = [];
	for (const inst of arrayValue(rec["institution-name"])) {
		addUnique(institutions, stringValue(inst));
	}

	return {
		id: `orcid:${orcid}`,
		orcid,
		...(canonicalName ? { canonicalName } : {}),
		...(givenName ? { givenName } : {}),
		...(familyName ? { familyName } : {}),
		otherNames,
		institutions,
		url: `https://orcid.org/${orcid}`,
	};
}

function quoteSolrTerm(value: string): string {
	const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
	return /[\s"\\:+!(){}[\]^~*?/-]/.test(value) ? `"${escaped}"` : escaped;
}

function buildOrcidExpandedQuery(raw: string): string {
	const clauses: string[] = [];
	const fieldMap: Record<string, string> = {
		family: "family-name",
		given: "given-names",
		affiliation: "affiliation-org-name",
		keyword: "keyword",
	};

	const remainder = raw
		.replace(/(?:^|\s)(family|given|affiliation|keyword):(?:"([^"]*)"|([^\s]+))/gi, (_match, rawField: string, quoted: string | undefined, bare: string | undefined) => {
			const solrField = fieldMap[rawField.toLowerCase()];
			const value = (quoted ?? bare ?? "").trim();
			if (solrField && value) {
				clauses.push(`${solrField}:${quoteSolrTerm(value)}`);
			}
			return " ";
		})
		.replace(/\s+/g, " ")
		.trim();

	if (remainder) {
		clauses.push(clauses.length ? `(${remainder})` : remainder);
	}
	return clauses.join(" AND ");
}

async function fetchOrcidJson(
	url: URL,
	options: { allowNotFound?: boolean; signal?: AbortSignal } = {},
): Promise<{ notFound: boolean; payload: Record<string, unknown> }> {
	for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
		const outcome = await orcidPacer(ORCID_MIN_GAP_MS, async () => {
			if (options.signal?.aborted) throw abortError(options.signal);
			try {
				const response = await fetch(url, {
					headers: {
						accept: "application/json",
						"user-agent": USER_AGENT,
					},
					signal: requestSignal(options.signal, timeoutMs),
				});
				if (options.allowNotFound && response.status === 404) {
					await response.body?.cancel();
					return { kind: "not_found" as const };
				}
				if (!response.ok) {
					const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
					await response.body?.cancel();
					if (RETRY_STATUSES.has(response.status) && attempt + 1 < MAX_ATTEMPTS) {
						const waitMs = retryAfterMs ?? retryDelayMs * (attempt + 1);
						if (waitMs <= MAX_SERVER_RETRY_MS) {
							return { kind: "retry" as const, waitMs };
						}
						throw new ScienceDatabaseRequestError(
							`ORCID hız sınırı aşıldı (HTTP ${response.status}); yaklaşık ${Math.ceil(waitMs / 1000)} saniye sonra yeniden deneyin.`,
							response.status,
							waitMs,
						);
					}
					if (response.status === 429) {
						throw new ScienceDatabaseRequestError(
							"ORCID hız sınırı aşıldı (HTTP 429); kısa bir süre sonra yeniden deneyin.",
							429,
							retryAfterMs,
						);
					}
					throw new ScienceDatabaseRequestError(
						`ORCID isteği başarısız: ${response.status}${response.statusText ? ` ${response.statusText}` : ""}`,
						response.status,
						retryAfterMs,
					);
				}
				const text = await response.text();
				const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
				if (contentType.includes("html") || text.trimStart().startsWith("<")) {
					throw new ScienceDatabaseRequestError(
						`ORCID JSON yerine HTML/XML yanıtı döndürdü (HTTP ${response.status}).`,
						response.status,
					);
				}
				let parsed: unknown;
				try {
					parsed = JSON.parse(text);
				} catch {
					throw new ScienceDatabaseRequestError("ORCID geçerli JSON döndürmedi.", response.status);
				}
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
					throw new ScienceDatabaseRequestError("ORCID beklenmeyen JSON kök yapısı döndürdü.", response.status);
				}
				return { kind: "ok" as const, payload: parsed as Record<string, unknown> };
			} catch (error) {
				if (options.signal?.aborted) throw error;
				if (error instanceof ScienceDatabaseRequestError) throw error;
				if (isAbortError(error)) {
					throw new ScienceDatabaseRequestError(
						`ORCID isteği ${Math.round(timeoutMs / 1000)} saniye içinde zaman aşımına uğradı.`,
						408,
					);
				}
				throw error;
			}
		});

		if (outcome.kind === "not_found") return { notFound: true, payload: {} };
		if (outcome.kind === "ok") return { notFound: false, payload: outcome.payload };
		await sleepAbortable(outcome.waitMs, options.signal);
	}
	throw new ScienceDatabaseRequestError("ORCID servisi yeniden denemelere rağmen yanıt vermedi.", 503);
}

export async function searchOrcid(params: OrcidSearchParams): Promise<Record<string, unknown>> {
	const raw = params.query.trim();
	if (!raw) throw new Error("ORCID araması için boş olmayan bir ORCID kimliği veya araştırmacı sorgusu gerekir.");

	const limit = safeLimit(params.limit);
	const offset = safeOffset(params.offset);
	const abstractChars = safeAbstractChars(params.abstractChars);

	const normalizedOrcid = normalizeOrcidId(raw);
	if (normalizedOrcid) {
		const url = new URL(`${ORCID_API_BASE}/${encodeURIComponent(normalizedOrcid)}/record`);
		const fetched = await fetchOrcidJson(url, { allowNotFound: true, signal: params.signal });
		if (fetched.notFound) {
			return {
				schema: "katip.scienceDatabaseSearch.v1",
				source: "orcid",
				mode: "profile",
				query: normalizedOrcid,
				totalCount: 0,
				returned: 0,
				results: [],
				not_found: [normalizedOrcid],
				note: "Bu ORCID kimliği ORCID kamu kayıtlarında bulunamadı.",
				provenance: { docs: ORCID_DOCS, endpoints: [url.toString()] },
			};
		}
		const profile = normalizeOrcidProfile(normalizedOrcid, fetched.payload, limit, offset, abstractChars);
		return {
			schema: "katip.scienceDatabaseSearch.v1",
			source: "orcid",
			mode: "profile",
			query: normalizedOrcid,
			totalCount: 1,
			returned: 1,
			results: [profile],
			provenance: { docs: ORCID_DOCS, endpoints: [url.toString()] },
		};
	}

	if (looksLikeExplicitOrcidAttempt(raw)) {
		throw new Error(
			`Geçersiz ORCID kimliği veya sağlama toplamı (ISO 7064 MOD 11-2): "${raw}". Beklenen biçim: 0000-0002-1825-0097.`,
		);
	}

	const solrQuery = buildOrcidExpandedQuery(raw);
	if (!solrQuery) {
		throw new Error("ORCID araması için geçerli bir yazar adı, kurum veya alan sorgusu (family:, given:, affiliation:) girin.");
	}

	const url = new URL(`${ORCID_API_BASE}/expanded-search/`);
	url.searchParams.set("q", solrQuery);
	url.searchParams.set("rows", String(limit));
	if (offset > 0) url.searchParams.set("start", String(offset));

	const fetched = await fetchOrcidJson(url, { signal: params.signal });
	const rawResults = arrayValue(fetched.payload["expanded-result"]);
	const results = rawResults
		.map(normalizeExpandedResultItem)
		.filter((row): row is Record<string, unknown> => row !== undefined)
		.slice(0, limit);
	const totalCount = numberValue(fetched.payload["num-found"]) ?? results.length;

	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "orcid",
		mode: "search",
		query: raw,
		orcidQuery: solrQuery,
		totalCount,
		returned: results.length,
		results,
		...(results.length ? {} : { not_found: [raw], note: "ORCID bu sorgu için eşleşen araştırmacı döndürmedi." }),
		provenance: { docs: ORCID_DOCS, endpoints: [url.toString()] },
	};
}
