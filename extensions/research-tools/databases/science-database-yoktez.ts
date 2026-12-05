import { combineAdapterSignal, runWithAdapterSignal } from "./adapter-signal.js";
import { mapWithConcurrency } from "./database-utils.js";
import { createRequestPacer } from "./request-pacer.js";
import { stripXmlTagsPreservingInequalities } from "./science-database-europepmc-http.js";

// YÖK Ulusal Tez Merkezi holds Turkish theses, which no international index
// covers. It has no API: a search is a form POST that sets server-side state and
// redirects to a result page, and each record's abstract is a JSON fragment.
//
// Node's fetch used to be answered with HTTP 418 here, which is why this module
// shelled out to curl. That no longer holds: on 2026-10-30 the full flow (form,
// POST, result page, abstracts) ran on plain fetch with a single JSESSIONID in a
// jar. The cookie is the whole difference — it carries no bot signature, and curl
// is only a fallback for a network that blocks Node's TLS client.
export type YokTezScienceDatabaseSource = "yoktez";

type YokTezSearchParams = {
	limit?: number;
	offset?: number;
	query: string;
	signal?: AbortSignal;
	withAbstracts?: boolean;
};

const YOKTEZ_BASE = "https://tez.yok.gov.tr/UlusalTezMerkezi";
const YOKTEZ_SEARCH_FORM = `${YOKTEZ_BASE}/tarama.jsp`;
const YOKTEZ_SEARCH_POST = `${YOKTEZ_BASE}/SearchTez`;
const YOKTEZ_RESULTS = `${YOKTEZ_BASE}/tezSorguSonucYeni.jsp`;
const YOKTEZ_DETAIL = `${YOKTEZ_BASE}/tezBilgiDetay.jsp`;
// Geniş bir sorgunun sonuç sayfası sunucuda ~15 s üretiliyor ve sıkıştırmasız
// 5 MB iniyor; 30 s bu isteği yavaş bağlantıda kesiyordu.
const REQUEST_TIMEOUT_MS = 45_000;
const DEFAULT_LIMIT = 5;
// Dispatcher sayfalama penceresi en fazla 100 satır ister, dilimlemeyi kendisi yapar; bu yalnızca güvenlik tavanıdır.
const MAX_LIMIT = 100;
const ABSTRACT_CHARS = 900;

const USER_AGENT =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

// Bir arama tek form GET'i, tek POST ve her özet için bir GET ister: POST kendi
// sonuç sayfasını döndürüyor, ayrıca sonuç sayfası istemek aynı 5 MB'ı ikinci kez
// ürettiriyordu. İstekler arası boşluk, sitenin kendi hızına göre ölçüldü.
const yokTezPacer = createRequestPacer();
const YOKTEZ_MIN_GAP_MS = 400;

const YOKTEZ_FIELD_ALL = "7";
const YOKTEZ_MATCH_SUBSTRING = "2";

export class YokTezBlockedError extends Error {}

// The session cookie is the only state the site keeps between the form and the
// results, so a jar of name → value covers the whole flow.
class CookieJar {
	private readonly cookies = new Map<string, string>();

	absorb(headers: Headers): void {
		const values = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [headers.get("set-cookie") ?? ""].filter(Boolean);
		for (const value of values) {
			const pair = value.split(";")[0] ?? "";
			const index = pair.indexOf("=");
			if (index <= 0) continue;
			const name = pair.slice(0, index).trim();
			const cookieValue = pair.slice(index + 1).trim();
			if (name && cookieValue) this.cookies.set(name, cookieValue);
		}
	}

	header(): string | undefined {
		return this.cookies.size ? [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ") : undefined;
	}
}

type FetchedPage = { body: string; status: number; url: string };

async function fetchYokTezPage(jar: CookieJar, url: string, body?: string): Promise<FetchedPage> {
	return yokTezPacer(YOKTEZ_MIN_GAP_MS, async () => {
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
		try {
			const cookie = jar.header();
			const response = await fetch(url, {
				...(body === undefined ? {} : { body, method: "POST" }),
				headers: {
					accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
					referer: YOKTEZ_SEARCH_FORM,
					"user-agent": USER_AGENT,
					...(body === undefined ? {} : { "content-type": "application/x-www-form-urlencoded", origin: "https://tez.yok.gov.tr" }),
					...(cookie ? { cookie } : {}),
				},
				redirect: "follow",
				signal: combineAdapterSignal(controller.signal),
			});
			jar.absorb(response.headers);
			return { body: await response.text(), status: response.status, url: response.url || url };
		} finally {
			clearTimeout(timeout);
		}
	});
}

const YOKTEZ_WAF_MARKERS = [/challenges\.cloudflare\.com/i, /\bcf-turnstile\b/i, /cf-chl/i, /<title>\s*just a moment/i, /checking your browser/i];

// Detail fragments arrive as JSON whose values still carry HTML tags and the
// table's own "|" separators. stripXmlTagsPreservingInequalities decodes named
// and numeric entities in a single pass without double-decoding `&amp;#60;`.
function cleanFragment(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const text = stripXmlTagsPreservingInequalities(value).replace(/[|]+/g, " ").replace(/\s+/g, " ").trim();
	return text || undefined;
}

function truncate(text: string | undefined, max: number): string | undefined {
	if (!text) return text;
	if (!Number.isFinite(max)) return text;
	if (max <= 0) return "";
	if (text.length <= max) return text;
	const cut = text.slice(0, max);
	const space = cut.lastIndexOf(" ");
	return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

function htmlText(html: string): string {
	return stripXmlTagsPreservingInequalities(html).replace(/\s+/g, " ").trim();
}

function safeLimit(value: number | undefined): number {
	if (!Number.isFinite(value) || value === undefined) return DEFAULT_LIMIT;
	return Math.max(1, Math.min(Math.floor(value), MAX_LIMIT));
}

export type YokTezCard = {
	kayitNo: string;
	tezNoKey: string;
	tezNo?: string;
	title?: string;
	titleTr?: string;
	author?: string;
	year?: number;
	type?: string;
	subject?: string;
	language?: string;
	institution?: string;
};

// referenceData is the page's own metadata object; the cards carry the ids and the
// public thesis number.
export function parseReferenceData(html: string): Record<string, Record<string, unknown>> {
	// The name appears in filter code before its own declaration, so anchor on the
	// assignment rather than the first mention.
	const start = html.search(/(?:const|let|var)\s+referenceData\s*=|referenceData\s*=\s*\{/);
	if (start < 0) return {};
	const open = html.indexOf("{", html.indexOf("=", start));
	if (open < 0) return {};
	// A plain brace counter stops early when a thesis title or abstract contains a
	// brace inside a string, so track string state as well.
	let depth = 0;
	let end = -1;
	let inString = false;
	let escaped = false;
	for (let index = open; index < html.length; index += 1) {
		const char = html[index];
		if (inString) {
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === "\"") inString = false;
			continue;
		}
		if (char === "\"") { inString = true; continue; }
		if (char === "{") depth += 1;
		else if (char === "}") {
			depth -= 1;
			if (depth === 0) { end = index + 1; break; }
		}
	}
	if (end < 0) return {};
	try {
		const parsed = JSON.parse(stripTrailingCommas(html.slice(open, end))) as Record<string, Record<string, unknown>>;
		const records: Record<string, Record<string, unknown>> = {};
		for (const [index, entry] of Object.entries(parsed)) {
			const meta = entry && typeof entry === "object" ? (entry as Record<string, unknown>).meta : undefined;
			records[index] = meta && typeof meta === "object" ? meta as Record<string, unknown> : {};
		}
		return records;
	} catch {
		return {};
	}
}

// The page writes its object with a comma after the last entry, which strict JSON
// rejects. Only commas outside strings followed by a closing bracket are dropped.
function stripTrailingCommas(json: string): string {
	let parts: string[] | undefined;
	let last = 0;
	let inString = false;
	let escaped = false;
	const len = json.length;
	for (let index = 0; index < len; index += 1) {
		const code = json.charCodeAt(index);
		if (inString) {
			if (escaped) escaped = false;
			else if (code === 92) escaped = true; // '\'
			else if (code === 34) inString = false; // '"'
			continue;
		}
		if (code === 34) { inString = true; continue; }
		if (code === 44) { // ','
			let next = index + 1;
			while (next < len) {
				const nc = json.charCodeAt(next);
				if (nc === 32 || nc === 9 || nc === 10 || nc === 13 || nc === 160 || nc === 0xfeff) next += 1;
				else break;
			}
			const endCode = next < len ? json.charCodeAt(next) : 0;
			if (endCode === 125 || endCode === 93) { // '}' or ']'
				if (!parts) parts = [];
				parts.push(json.slice(last, index));
				last = index + 1;
			}
		}
	}
	if (!parts) return json;
	parts.push(json.slice(last));
	return parts.join("");
}

const CARD_BOUNDARY_TOKEN_RE = /<!--[\s\S]*?-->|<(\/?)(div|script)(?=[\s/>])(?:"[^"]*"|'[^']*'|[^>"'])*?(\/?)>|<[a-zA-Z](?:"[^"]*"|'[^']*'|[^>"'])*>/gi;
const CARD_CLOSE_SCRIPT_RE = /<\/script\s*>/gi;

function trimLastCardSegment(segment: string): string {
	// Skip past the opening `<div ...>` tag's quoted attributes so `<script` inside an attribute never truncates the card.
	let quote = 0;
	let openEnd = -1;
	for (let i = 0; i < segment.length; i += 1) {
		const code = segment.charCodeAt(i);
		if (quote !== 0) {
			if (code === quote) quote = 0;
		} else if (code === 34 || code === 39) {
			quote = code;
		} else if (code === 62) {
			openEnd = i + 1;
			break;
		}
	}
	if (openEnd < 0) return segment;
	CARD_BOUNDARY_TOKEN_RE.lastIndex = openEnd;
	let depth = 1;
	let firstScriptIdx = -1;
	let match: RegExpExecArray | null;
	while ((match = CARD_BOUNDARY_TOKEN_RE.exec(segment)) !== null) {
		const tag = match[2];
		if (!tag) continue;
		const isClose = match[1] === "/";
		if (tag.length === 3) { // "div"
			if (match[3] === "/") continue;
			if (!isClose) depth += 1;
			else {
				depth -= 1;
				if (depth === 0) return segment.slice(0, match.index + match[0].length);
			}
		} else if (!isClose) {
			if (firstScriptIdx < 0) firstScriptIdx = match.index;
			if (match[3] !== "/") {
				CARD_CLOSE_SCRIPT_RE.lastIndex = CARD_BOUNDARY_TOKEN_RE.lastIndex;
				if (!CARD_CLOSE_SCRIPT_RE.exec(segment)) break;
				CARD_BOUNDARY_TOKEN_RE.lastIndex = CARD_CLOSE_SCRIPT_RE.lastIndex;
			}
		}
	}
	return firstScriptIdx >= 0 ? segment.slice(0, firstScriptIdx) : segment;
}

export function parseCards(html: string): YokTezCard[] {
	const meta = parseReferenceData(html);
	const cards: YokTezCard[] = [];
	const segments = html.split(/<div\b(?=[^>]*\bclass=["'][^"']*\bresult-card\b[^"']*["'])/i).slice(1);
	for (let si = 0; si < segments.length; si += 1) {
		let segment = segments[si]!;
		if (si === segments.length - 1) {
			segment = trimLastCardSegment(segment);
		}
		const index = segment.match(/\bdata-index=["'](\d+)["']/i)?.[1];
		const kayitNo = segment.match(/\bdata-kayitno=["']([^"']+)["']/i)?.[1];
		const tezNoKey = segment.match(/\bdata-tezno=["']([^"']+)["']/i)?.[1];
		if (!index || !kayitNo || !tezNoKey) continue;
		const tezNo = segment.match(/Tez No:<\/strong>\s*([0-9]+)/i)?.[1];
		const title = htmlText(segment.match(/\bclass=["'][^"']*\bcard-title\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i)?.[1] ?? "");
		let titleTr = "";
		for (const infoMatch of segment.matchAll(/\bclass=["'][^"']*\bcard-info\b[^"']*["']([^>]*)>([\s\S]*?)<\/div>/gi)) {
			const rawInner = infoMatch[2] ?? "";
			if (/<strong>/i.test(rawInner)) continue;
			const candidate = htmlText(rawInner);
			if (candidate && !/^Tez\s+No\s*:/i.test(candidate)) { titleTr = candidate; break; }
		}
		const entry = meta[index] ?? {};
		const rawYear = typeof entry.year === "number" && Number.isFinite(entry.year) ? entry.year : Number(cleanFragment(entry.year));
		const author = cleanFragment(entry.author);
		const type = cleanFragment(entry.type);
		const subject = cleanFragment(entry.subject);
		const language = cleanFragment(entry.lang);
		const institution = cleanFragment(entry.yer)?.replace(/\s*\/\s*$/u, "").trim();
		cards.push({
			kayitNo,
			tezNoKey,
			...(tezNo ? { tezNo } : {}),
			...(title ? { title } : {}),
			...(titleTr && titleTr !== title ? { titleTr } : {}),
			...(author ? { author } : {}),
			...(Number.isFinite(rawYear) && rawYear > 0 ? { year: rawYear } : {}),
			...(type ? { type } : {}),
			...(subject ? { subject } : {}),
			...(language ? { language } : {}),
			...(institution ? { institution } : {}),
		});
	}
	return cards;
}

export function parseTotal(html: string): number | undefined {
	const match = html.match(/Arama sonucunda\s+([\d.]+)\s+kay[ıI]t bulundu/i);
	return match?.[1] ? Number(match[1].replace(/\./g, "")) : undefined;
}

export function parseDetail(body: string): Record<string, unknown> {
	const trimmed = body.trim();
	if (!trimmed.startsWith("{")) return {};
	try {
		const parsed = JSON.parse(trimmed) as Record<string, unknown>;
		const advisor = cleanFragment(parsed.danisman);
		const place = cleanFragment(parsed.yer);
		const trAbstract = cleanFragment(parsed.trOzet);
		const enAbstract = cleanFragment(parsed.enOzet);
		return {
			...(advisor ? { advisor: advisor.replace(/^Dan[ıI]şman:\s*/i, "") } : {}),
			...(place ? { institutionDetail: place } : {}),
			...(trAbstract ? { abstractTr: truncate(trAbstract, ABSTRACT_CHARS) } : {}),
			...(enAbstract ? { abstractEn: truncate(enAbstract, ABSTRACT_CHARS) } : {}),
		};
	} catch {
		return {};
	}
}

export function isYokTezScienceDatabaseSource(source: string): source is YokTezScienceDatabaseSource {
	return source === "yoktez";
}

// YÖK has no relevance order and no server-side sort: the result page ships two
// thousand cards in whatever order the query matched and sorts them in the
// browser by author, year, title, type or subject only. Searching "makine
// öğrenmesi" therefore put a breast-cancer thesis first. Scoring the cards here
// is the only way the top of the list answers the question.
//
// Turkish is agglutinative, so a word is matched by prefix ("öğrenme" finds
// "öğrenmesi"); `toLocaleLowerCase("tr")` keeps İ and I apart, which plain
// toLowerCase does not.
const SCORE_TITLE = 3;
const SCORE_SUBJECT = 1;
const MIN_PREFIX = 4;

const WORD_SPLIT_RE = /[^\p{L}\p{N}]+/u;

export function rankYokTezCards(cards: YokTezCard[], query: string): YokTezCard[] {
	const terms = query.normalize("NFC").toLocaleLowerCase("tr").split(/\s+/).map((term) => term.replace(/[^\p{L}\p{N}]/gu, "")).filter((term) => term.length > 1);
	if (!terms.length || cards.length <= 1) return cards;
	const score = (text: string | undefined, weight: number): number => {
		if (!text) return 0;
		const words = text.normalize("NFC").toLocaleLowerCase("tr").split(WORD_SPLIT_RE);
		let total = 0;
		for (let ti = 0; ti < terms.length; ti += 1) {
			const term = terms[ti]!;
			const termLong = term.length >= MIN_PREFIX;
			for (let wi = 0; wi < words.length; wi += 1) {
				const word = words[wi]!;
				if (!word) continue;
				if (word.startsWith(term) || (termLong && word.length >= MIN_PREFIX && term.startsWith(word))) {
					total += weight;
					break;
				}
			}
		}
		return total;
	};
	// Schwartzian transform: precompute each card's score once and preserve site tie order.
	const count = cards.length;
	const scores = new Float64Array(count);
	const indices = new Array<number>(count);
	for (let i = 0; i < count; i += 1) {
		const card = cards[i]!;
		scores[i] = score(card.title, SCORE_TITLE) + score(card.titleTr, SCORE_TITLE) + score(card.subject, SCORE_SUBJECT);
		indices[i] = i;
	}
	indices.sort((a, b) => (scores[b]! - scores[a]!) || (a - b));
	const ranked = new Array<YokTezCard>(count);
	for (let i = 0; i < count; i += 1) ranked[i] = cards[indices[i]!]!;
	return ranked;
}

const YOKTEZ_STOPWORDS = new Set([
	"ve", "ile", "için", "veya", "ya", "da", "de", "bir", "olarak", "üzerine", "hakkında",
	"the", "and", "or", "of", "in", "for", "with", "on", "to", "a", "an",
]);

function parseYokTezQuery(raw: string): { query: string; yearFrom?: number; yearTo?: number } {
	let query = raw.trim();
	let yearFrom: number | undefined;
	let yearTo: number | undefined;
	query = query.replace(/\byear_(from|to)=(\d{4})\b/gi, (_match, kind: string, year: string) => {
		const parsed = Number.parseInt(year, 10);
		if (kind.toLowerCase() === "from") yearFrom = parsed;
		else yearTo = parsed;
		return " ";
	});
	query = query.replace(/\bopen_access_only=(true|false)\b/gi, " ");
	return {
		query: query.replace(/\s+/g, " ").trim(),
		...(yearFrom !== undefined ? { yearFrom } : {}),
		...(yearTo !== undefined ? { yearTo } : {}),
	};
}

// YÖK Tez's `tip=2` (substring) matches `keyword` as one contiguous phrase, so
// "somon yağı" misses "somon balığı yağı". Splitting across the three form
// fields (`keyword`, `keyword1`, `keyword2` with AND) matches all terms anywhere.
export function splitYokTezKeywords(query: string): [string, string, string] {
	const rawTokens = query.trim().split(/\s+/).map((token) => token.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")).filter(Boolean);
	if (rawTokens.length <= 1) return [rawTokens[0] ?? "", "", ""];
	const content = rawTokens.filter((token) => !YOKTEZ_STOPWORDS.has(token.normalize("NFC").toLocaleLowerCase("tr")));
	const tokens = content.length >= 1 ? content : rawTokens;
	if (tokens.length <= 3) return [tokens[0] ?? "", tokens[1] ?? "", tokens[2] ?? ""];
	const top3Indices = tokens
		.map((token, index) => ({ index, len: token.length }))
		.sort((a, b) => b.len - a.len || a.index - b.index)
		.slice(0, 3)
		.map((entry) => entry.index)
		.sort((a, b) => a - b);
	return [tokens[top3Indices[0]!] ?? "", tokens[top3Indices[1]!] ?? "", tokens[top3Indices[2]!] ?? ""];
}

export async function searchYokTez(params: YokTezSearchParams): Promise<Record<string, unknown>> {
	return runWithAdapterSignal(params.signal, async () => {
	const raw = params.query.trim();
	if (!raw) throw new Error("YÖK Tez araması için boş olmayan bir konu, başlık veya yazar adı gerekir.");
	const parsed = parseYokTezQuery(raw);
	const query = parsed.query;
	if (!query) throw new Error("YÖK Tez için aranacak bir konu, başlık veya yazar adı girin.");
	const limit = safeLimit(params.limit);
	const jar = new CookieJar();
	const endpoints: string[] = [];
	const form = await fetchYokTezPage(jar, YOKTEZ_SEARCH_FORM);
	endpoints.push(YOKTEZ_SEARCH_FORM);
	if (form.status >= 400) throw new YokTezBlockedError(`YÖK Tez arama sayfası açılamadı: HTTP ${form.status}.`);

	const [keyword, keyword1, keyword2] = splitYokTezKeywords(query);
	const body = new URLSearchParams({
		keyword,
		keyword1,
		keyword2,
		ops_field: "and",
		ops_field1: "and",
		nevi: YOKTEZ_FIELD_ALL,
		tip: YOKTEZ_MATCH_SUBSTRING,
		islem: "4",
	}).toString();
	const submitted = await fetchYokTezPage(jar, YOKTEZ_SEARCH_POST, body);
	endpoints.push(YOKTEZ_SEARCH_POST);
	if (submitted.status === 418) {
		throw new YokTezBlockedError("YÖK Tez bu isteği bot korumasıyla reddetti (HTTP 418). Birkaç dakika sonra yeniden deneyin.");
	}
	if (submitted.status >= 400) {
		throw new YokTezBlockedError(`YÖK Tez araması reddedildi: HTTP ${submitted.status}. Sorguyu sadeleştirip yeniden deneyin.`);
	}

	// SearchTez yönlendirmeyi izleyip sonuç sayfasının kendisini döndürüyor. Onu
	// yeniden istemek sunucuya aynı 2000 kartı bir kez daha ürettiriyordu (ölçüldü:
	// iki kez ~13-16 s ve iki kez 5 MB). Yönlendirme gelmezse sayfa ayrıca istenir.
	let resultsBody = submitted.body;
	if (YOKTEZ_WAF_MARKERS.some((marker) => marker.test(resultsBody))) {
		throw new YokTezBlockedError("YÖK Tez yanıtı bot/WAF doğrulama sayfası döndürdü. Birkaç dakika sonra yeniden deneyin.");
	}
	if (!/(?:result-card|Arama sonucunda|Kay[ıI]t bulunamad[ıI]|Geçers[iİ]z sorgulama|Hata Oluştu)/i.test(resultsBody)) {
		const results = await fetchYokTezPage(jar, YOKTEZ_RESULTS);
		endpoints.push(YOKTEZ_RESULTS);
		if (results.status === 418) {
			throw new YokTezBlockedError("YÖK Tez sonuç sayfasını bot korumasıyla reddetti (HTTP 418). Birkaç dakika sonra yeniden deneyin.");
		}
		if (results.status >= 400) {
			throw new YokTezBlockedError(`YÖK Tez sonuç sayfası alınamadı: HTTP ${results.status}.`);
		}
		resultsBody = results.body;
		if (YOKTEZ_WAF_MARKERS.some((marker) => marker.test(resultsBody))) {
			throw new YokTezBlockedError("YÖK Tez sonuç sayfası bot/WAF doğrulama sayfası döndürdü. Birkaç dakika sonra yeniden deneyin.");
		}
	}
	if (/Geçers[iİ]z sorgulama/i.test(resultsBody)) {
		throw new Error("YÖK Tez bu sorguyu geçersiz saydı. Tek bir konu sözcüğü veya kısa bir başlıkla yeniden deneyin.");
	}
	if (/Hata Oluştu/i.test(resultsBody)) {
		throw new Error("YÖK Tez arama sırasında hata döndürdü. Birkaç dakika sonra yeniden deneyin veya tez.yok.gov.tr adresinde elle arayın.");
	}

	let parsedCards = parseCards(resultsBody);
	const hasYearFilter = parsed.yearFrom !== undefined || parsed.yearTo !== undefined;
	if (hasYearFilter) {
		parsedCards = parsedCards.filter((card) => {
			if (card.year === undefined) return false;
			if (parsed.yearFrom !== undefined && card.year < parsed.yearFrom) return false;
			if (parsed.yearTo !== undefined && card.year > parsed.yearTo) return false;
			return true;
		});
	}
	const cards = rankYokTezCards(parsedCards, query).slice(0, limit);
	const total = parseTotal(resultsBody);
	const totalCount = hasYearFilter ? parsedCards.length : (total ?? cards.length);
	const withAbstracts = params.withAbstracts !== false;
	// Özet isteği pahalı: yalnızca okuyucunun göreceği sayfayı (offset'ten sonrası) zenginleştir.
	const offset = Math.max(0, Math.floor(params.offset ?? 0) || 0);
	const fetchedDetails = await mapWithConcurrency(cards, 3, async (card, index) => {
		let detail: Record<string, unknown> = {};
		let endpoint: string | undefined;
		if (withAbstracts && index >= offset) {
			const detailUrl = new URL(YOKTEZ_DETAIL);
			detailUrl.searchParams.set("kayitNo", card.kayitNo);
			detailUrl.searchParams.set("tezNo", card.tezNoKey);
			endpoint = detailUrl.toString();
			try {
				detail = parseDetail((await fetchYokTezPage(jar, endpoint)).body);
			} catch (error) {
				if (params.signal?.aborted) throw error;
			}
		}
		return {
			endpoint,
			row: {
				...card,
				...(detail.advisor ? { advisor: detail.advisor } : {}),
				...(detail.institutionDetail ? { institutionDetail: detail.institutionDetail } : {}),
				...(detail.abstractTr ? { abstractTr: detail.abstractTr } : {}),
				...(detail.abstractEn ? { abstractEn: detail.abstractEn } : {}),
			} as Record<string, unknown>,
		};
	});
	const rows = fetchedDetails.map((item) => {
		if (item.endpoint) endpoints.push(item.endpoint);
		return item.row;
	});

	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "yoktez",
		mode: "search",
		query,
		totalCount,
		returned: rows.length,
		results: rows,
		...(rows.length ? {} : { not_found: [query], note: "YÖK Tez bu sorgu için kayıt döndürmedi; tek sözcüklü veya daha genel bir sorgu deneyin." }),
		provenance: {
			docs: "https://tez.yok.gov.tr/UlusalTezMerkezi/tarama.jsp",
			endpoints,
			note: "YÖK Ulusal Tez Merkezi'nin herkese açık arama formu kullanıldı; tezlerin tam metni çoğu zaman kurum içinden veya yazar izniyle erişilebilir. Site tez başına kalıcı bir adres vermediği için kayıtlar `tezNo` ile bulunur.",
		},
	};
	});
}
