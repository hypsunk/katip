import { readDatabaseEnv } from "./database-env.js";
import { createRequestPacer } from "./request-pacer.js";
import { requestSignal } from "./science-database-http.js";
import { normalizeDoi } from "../../../scripts/lib/research/identity.mjs";

// Unpaywall DOI'yi açık erişim konumlarına (PDF, iniş sayfası, lisans, sürüm)
// çözer. Konu araması yoktur: her istek tek bir DOI içindir ve API e-posta
// parametresi ister. https://unpaywall.org/products/api
export type UnpaywallSearchParams = { limit?: number; query: string; signal?: AbortSignal };

export const UNPAYWALL_DOCS = "https://unpaywall.org/products/api";
export const UNPAYWALL_EMAIL_ENV = "UNPAYWALL_EMAIL";
export const UNPAYWALL_MIN_GAP_MS = 150;

const UNPAYWALL_API_BASE = "https://api.unpaywall.org/v2";
const REQUEST_TIMEOUT_MS = 25_000;
const MAX_AUTHORS = 8;
const DOI_EXAMPLE = "10.1186/s12937-016-0130-8";

const unpaywallPacer = createRequestPacer();

export class UnpaywallRequestError extends Error {
	constructor(message: string, readonly status: number) {
		super(message);
	}
}

function recordValue(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function arrayValue(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function stringValue(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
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

function numberValue(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
	return undefined;
}

// Unpaywall bot korumasına takılmamak için hesabın sahibine ait bir e-posta
// gerekir; uydurma veya başkasına ait bir adres göndermek yerine çağrı hiç yapılmaz.
function unpaywallEmail(): string {
	const email = readDatabaseEnv(UNPAYWALL_EMAIL_ENV)?.trim();
	if (!email) {
		throw new Error(`Unpaywall için UNPAYWALL_EMAIL ayarlanmalı (${UNPAYWALL_DOCS}).`);
	}
	return email;
}

// E-posta isteğin parçasıdır, köken kaydının değil: adres hata mesajlarına,
// sonuçlara veya provenance.endpoints içine yazılmamalıdır.
function publicEndpoint(url: URL): string {
	const clean = new URL(url.toString());
	clean.searchParams.delete("email");
	return clean.toString();
}

function unpaywallAuthor(value: unknown): string | undefined {
	const author = recordValue(value);
	const raw = stringValue(author.raw_author_name);
	if (raw) return raw;
	const given = stringValue(author.given);
	const family = stringValue(author.family);
	const joined = [given, family].filter(Boolean).join(" ");
	return joined || undefined;
}

// Kapalı erişim kaydı da geçerli bir üstveri kaydıdır: PDF adresi yoksa
// `pdfUrl` alanı hiç üretilmez, böylece "PDF var" izlenimi doğmaz.
function unpaywallRecord(payload: Record<string, unknown>, doi: string): Record<string, unknown> {
	const bestOa = recordValue(payload.best_oa_location);
	const doiUrl = `https://doi.org/${doi}`;
	const pdfUrl = httpUrl(bestOa.url_for_pdf);
	const landingUrl = httpUrl(bestOa.url_for_landing_page) ?? httpUrl(bestOa.url);
	const isOpenAccess = payload.is_oa === true;
	const authors = arrayValue(payload.z_authors)
		.map(unpaywallAuthor)
		.filter((author): author is string => author !== undefined)
		.slice(0, MAX_AUTHORS);
	const license = stringValue(bestOa.license);
	const version = stringValue(bestOa.version);
	const hostType = stringValue(bestOa.host_type);
	const accessNote = isOpenAccess
		? pdfUrl ? undefined : "Unpaywall açık erişim konumu bildiriyor ancak doğrudan PDF adresi vermiyor."
		: "Unpaywall bu DOI için açık erişim konumu bildirmiyor; tam metin erişimi kısıtlı olabilir.";
	return {
		id: `doi:${doi}`,
		title: stringValue(payload.title),
		doi,
		doiUrl,
		year: numberValue(payload.year),
		journal: stringValue(payload.journal_name),
		authors,
		isOpenAccess,
		oaStatus: stringValue(payload.oa_status),
		url: landingUrl ?? pdfUrl ?? doiUrl,
		...(pdfUrl ? { pdfUrl } : {}),
		...(license ? { license } : {}),
		...(version ? { version } : {}),
		...(hostType ? { hostType } : {}),
		...(accessNote ? { note: accessNote } : {}),
	};
}

async function fetchUnpaywallRecord(url: URL, externalSignal?: AbortSignal): Promise<{ status: number; payload: unknown }> {
	const response = await unpaywallPacer(UNPAYWALL_MIN_GAP_MS, () => fetch(url, {
		headers: { accept: "application/json" },
		signal: requestSignal(externalSignal),
	}));
	if (response.status === 404) {
		await response.body?.cancel().catch(() => {});
		return { status: 404, payload: undefined };
	}
	if (!response.ok) {
		await response.body?.cancel().catch(() => {});
		throw new UnpaywallRequestError(
			`Unpaywall isteği başarısız: ${response.status} ${response.statusText}. DOI'yi ve ağ erişimini kontrol edip yeniden deneyin.`,
			response.status,
		);
	}
	const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
	const text = await response.text();
	const trimmed = text.trimStart();
	if (contentType.includes("html") || trimmed.startsWith("<")) {
		throw new UnpaywallRequestError("Unpaywall JSON yerine HTML yanıtı döndürdü.", response.status);
	}
	try {
		return { status: response.status, payload: JSON.parse(trimmed) };
	} catch {
		throw new UnpaywallRequestError("Unpaywall geçerli JSON döndürmedi.", response.status);
	}
}

export async function searchUnpaywall(params: UnpaywallSearchParams): Promise<Record<string, unknown>> {
	const query = params.query.trim();
	// Konu girdisi sessizce aranmaz: Unpaywall'da konu uç noktası yoktur.
	const doi = normalizeDoi(query);
	if (!doi) {
		throw new Error(`Unpaywall yalnızca DOI ile sorgulanır. Örnek: ${DOI_EXAMPLE}`);
	}
	const email = unpaywallEmail();
	const requestUrl = new URL(`${UNPAYWALL_API_BASE}/${encodeURIComponent(doi)}`);
	requestUrl.searchParams.set("email", email);
	const endpoint = publicEndpoint(requestUrl);
	const fetched = await fetchUnpaywallRecord(requestUrl, params.signal);
	if (fetched.status === 404) {
		return {
			schema: "katip.scienceDatabaseSearch.v1",
			source: "unpaywall",
			query,
			doi,
			returned: 0,
			results: [],
			not_found: [doi],
			note: "Unpaywall bu DOI için kayıt döndürmedi.",
			provenance: { docs: UNPAYWALL_DOCS, endpoints: [endpoint] },
		};
	}
	const payload = recordValue(fetched.payload);
	if (!Object.keys(payload).length) {
		throw new Error("Unpaywall yanıtı beklenen JSON nesnesi değil.");
	}
	// Farklı bir DOI'nin kaydını istenen makale sanmak, kimlik çözümünden daha
	// kötüdür; çelişki sessizce kabul edilmez.
	const reportedDoi = normalizeDoi(payload.doi);
	if (reportedDoi && reportedDoi !== doi) {
		throw new Error(`Unpaywall yanıtındaki DOI istenen DOI ile çelişiyor (istenen: ${doi}, dönen: ${reportedDoi}).`);
	}
	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "unpaywall",
		query,
		doi,
		returned: 1,
		results: [unpaywallRecord(payload, doi)],
		provenance: { docs: UNPAYWALL_DOCS, endpoints: [endpoint] },
	};
}
