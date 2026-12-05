// DOI'siz referans doğrulama (halüsinasyon tespiti) ve DOI–üstveri eşleşme denetimi.
// Hem Pi uzantısı hem derlenen CLI doğrudan kullanabilir; src/ veya extensions/ bağımlılığı yoktur.
import { foldTurkish, normalizeArxivId, normalizeDoi } from "./identity.mjs";

export const HALLUCINATION_CROSSREF_BASE = "https://api.crossref.org";
export const HALLUCINATION_DATACITE_BASE = "https://api.datacite.org";
export const HALLUCINATION_OPENALEX_BASE = "https://api.openalex.org";
export const HALLUCINATION_USER_AGENT = "katip/1.0";
export const HALLUCINATION_DEFAULT_TIMEOUT_MS = 20_000;
export const DOI_METADATA_TITLE_THRESHOLD = 0.55;
export const FUZZY_VERIFIED_TITLE_THRESHOLD = 0.80;
export const FUZZY_CONFLICT_TITLE_THRESHOLD = 0.65;

const TITLE_STOPWORDS = new Set([
	"a", "an", "the", "of", "on", "in", "for", "and", "or", "to", "with", "from", "by", "at", "as", "into",
	"bir", "ve", "ile", "icin", "uzerine", "uzerinde", "de", "da", "bu", "birlikte",
]);
const AUTHOR_SUFFIXES = new Set(["jr", "sr", "ii", "iii", "iv", "phd", "md", "dr", "prof"]);
const PLACEHOLDER_TITLES = new Set(["(başlıksız kayıt)", "untitled", "no title"]);
const LOCAL_INSTITUTIONAL_HOSTS = new Set([
	"search.trdizin.gov.tr", "trdizin.gov.tr", "dergipark.org.tr", "tez.yok.gov.tr",
	"acikbilim.yok.gov.tr", "yok.gov.tr", "harman.ulakbim.gov.tr", "hdl.handle.net",
	"unesdoc.unesco.org", "education.ec.europa.eu", "eur-lex.europa.eu", "oecd.org", "who.int", "worldbank.org",
]);
const LOCAL_INSTITUTIONAL_HOST_SUFFIXES = [".gov.tr", ".edu.tr", ".europa.eu", ".trdizin.gov.tr", ".dergipark.org.tr", ".yok.gov.tr"];
const LOCAL_INSTITUTIONAL_VENUE_RE = /\b(?:tr\s*dizin|dergipark|y[oö]k\s*tez|ulakb[iİı]m\s*harman|resm[iî]\s*gazete|t[uü][iİı]k|[uü]niversite(?:si)?|enstit[uü](?:s[uü])?|bakanl[ıi][gğ][ıi]|meb|t\.c\.\s*mill[iî]\s*e[gğ]itim|tbmm|t[uü]b[iİı]tak)\b/iu;
const THESIS_TYPE_RE = /\b(?:thesis|dissertation|phdthesis|mastersthesis|tez|y[uü]ksek\s*lisans|doktora)\b/iu;

function isLocalOrInstitutionalReference(entry) {
	const rec = recordValue(entry);
	const rawType = stringValue(rec.type) ?? stringValue(rec.genre);
	if (rawType && THESIS_TYPE_RE.test(rawType)) return true;
	for (const rawUrl of [stringValue(rec.url), stringValue(rec.publisherUrl)]) {
		if (!rawUrl) continue;
		try {
			const host = new URL(rawUrl).hostname.toLowerCase();
			if (LOCAL_INSTITUTIONAL_HOSTS.has(host) || LOCAL_INSTITUTIONAL_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
				return true;
			}
		} catch {
			// Geçersiz URL yoksayılır.
		}
	}
	for (const text of [stringValue(rec.venue), stringValue(rec.journal), stringValue(rec.publisher)]) {
		if (text && LOCAL_INSTITUTIONAL_VENUE_RE.test(text)) return true;
	}
	const authors = Array.isArray(rec.authors) ? rec.authors : [];
	return authors.some((a) => typeof a === "string" && /\b(?:t\.c\.|bakanl[ıi][gğ][ıi]|meb|y[oö]k|t[uü][iİı]k|kurumu|ba[sş]kanl[ıi][gğ][ıi]|m[uü]d[uü]rl[uü][gğ][uü])\b/iu.test(a));
}

const recordValue = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
const arrayValue = (v) => (Array.isArray(v) ? v : []);
const stringValue = (v) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const runPaced = (pacer, minGapMs, fn) => (pacer ? pacer(minGapMs, fn) : fn());
const errMsg = (err) => (err instanceof Error ? err.message : String(err));

function resolveMailto(explicitMailto) {
	return stringValue(explicitMailto)
		?? stringValue(process.env.CROSSREF_MAILTO)
		?? stringValue(process.env.OPENALEX_MAILTO)
		?? stringValue(process.env.NCBI_EMAIL)
		?? stringValue(process.env.UNPAYWALL_EMAIL);
}

function buildUserAgent(mailto) {
	return mailto ? `${HALLUCINATION_USER_AGENT} (mailto:${mailto})` : HALLUCINATION_USER_AGENT;
}

function stripTags(text) {
	return String(text ?? "").replace(/<[^>]+>/g, " ");
}

function normalizeTitleText(value) {
	const raw = stringValue(value);
	if (!raw) return "";
	return foldTurkish(stripTags(raw))
		.replace(/[^\p{L}\p{N}\s]/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function titleContentTokens(normalized) {
	if (!normalized) return [];
	const all = normalized.split(" ").filter(Boolean);
	const content = all.filter((tok) => !TITLE_STOPWORDS.has(tok));
	return content.length > 0 ? content : all;
}

function charBigrams(text) {
	const compact = text.replace(/\s+/g, " ").trim();
	const counts = new Map();
	if (compact.length < 2) {
		if (compact.length === 1) counts.set(compact, 1);
		return { counts, total: compact.length === 1 ? 1 : 0 };
	}
	let total = 0;
	for (let i = 0; i < compact.length - 1; i += 1) {
		const bg = compact.slice(i, i + 2);
		counts.set(bg, (counts.get(bg) ?? 0) + 1);
		total += 1;
	}
	return { counts, total };
}

function diceBigramSimilarity(a, b) {
	const ba = charBigrams(a);
	const bb = charBigrams(b);
	if (ba.total === 0 || bb.total === 0) return 0;
	let intersection = 0;
	for (const [bg, countA] of ba.counts.entries()) {
		const countB = bb.counts.get(bg);
		if (countB) intersection += Math.min(countA, countB);
	}
	return (2 * intersection) / (ba.total + bb.total);
}

/**
 * Türkçe-duyarlı başlık benzerliği (0..1): belirteç Jaccard + karakter ikili (Dice) birleşimi.
 */
export function computeTitleSimilarity(a, b) {
	const normA = normalizeTitleText(a);
	const normB = normalizeTitleText(b);
	if (!normA || !normB) return 0;
	if (normA === normB) return 1;

	const tokA = new Set(titleContentTokens(normA));
	const tokB = new Set(titleContentTokens(normB));
	let intersection = 0;
	for (const tok of tokA) {
		if (tokB.has(tok)) intersection += 1;
	}
	const union = tokA.size + tokB.size - intersection;
	const jaccard = union > 0 ? intersection / union : 0;
	const dice = diceBigramSimilarity(normA, normB);
	return Number((0.55 * jaccard + 0.45 * dice).toFixed(4));
}

function extractSingleAuthorSurname(author) {
	if (!author) return undefined;
	if (typeof author === "object" && !Array.isArray(author)) {
		const rec = recordValue(author);
		const nestedAuthor = recordValue(rec.author);
		const family = stringValue(rec.family) ?? stringValue(rec.surname) ?? stringValue(rec.last);
		if (family) return normalizeSurnameToken(family);
		const display = stringValue(rec.name) ?? stringValue(rec.literal) ?? stringValue(nestedAuthor.display_name) ?? stringValue(rec.display_name);
		return display ? extractSingleAuthorSurname(display) : undefined;
	}
	if (typeof author !== "string") return undefined;
	const cleaned = author
		.replace(/\s*\([^)]*\)\s*/gu, " ")
		.replace(/\b(?:et\s+al\.?|vd\.?|ve\s+ark\.?)\b/giu, "")
		.replace(/\s+/g, " ")
		.trim();
	if (!cleaned) return undefined;
	if (cleaned.includes(",")) {
		const beforeComma = cleaned.split(",")[0]?.trim();
		return normalizeSurnameToken(beforeComma);
	}
	const parts = cleaned
		.split(/\s+/)
		.map((part) => part.replace(/[.,;:()]+$/g, "").trim())
		.filter(Boolean);
	while (parts.length > 1 && AUTHOR_SUFFIXES.has(foldTurkish(parts[parts.length - 1]).replace(/[^a-z]/g, ""))) {
		parts.pop();
	}
	return normalizeSurnameToken(parts[parts.length - 1]);
}

function normalizeSurnameToken(raw) {
	const str = stringValue(raw);
	if (!str) return undefined;
	const folded = foldTurkish(str)
		.replace(/[^\p{L}\p{N}-]/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!folded) return undefined;
	const pieces = folded.split(" ").filter(Boolean);
	return pieces[pieces.length - 1] || undefined;
}

/** Yazar listelerinden normalize edilmiş Türkçe-duyarlı soyadı kümesini çıkarır. */
export function extractAuthorSurnames(authors) {
	const list = Array.isArray(authors) ? authors : typeof authors === "string" ? [authors] : [];
	const out = [];
	const seen = new Set();
	for (const item of list) {
		const surname = extractSingleAuthorSurname(item);
		if (!surname || surname.length < 2 || seen.has(surname)) continue;
		seen.add(surname);
		out.push(surname);
	}
	return out;
}

function surnamesMatch(a, b) {
	if (a === b) return true;
	const partsA = a.split("-").filter((p) => p.length >= 2);
	const partsB = b.split("-").filter((p) => p.length >= 2);
	return partsA.some((pa) => partsB.includes(pa));
}

/** İki yazar listesi arasındaki soyadı örtüşmesini ayrıntılı olarak karşılaştırır. */
export function compareAuthorLists(claimedAuthors, candidateAuthors) {
	const claimedSurnames = extractAuthorSurnames(claimedAuthors);
	const candidateSurnames = extractAuthorSurnames(candidateAuthors);
	if (!claimedSurnames.length || !candidateSurnames.length) {
		return {
			compatible: true,
			hasBoth: false,
			overlapCount: 0,
			overlapRatio: 1,
			claimedSurnames,
			candidateSurnames,
		};
	}
	let overlapCount = 0;
	for (const c of claimedSurnames) {
		if (candidateSurnames.some((cand) => surnamesMatch(c, cand))) overlapCount += 1;
	}
	const denom = Math.min(claimedSurnames.length, candidateSurnames.length);
	return {
		compatible: overlapCount > 0,
		hasBoth: true,
		overlapCount,
		overlapRatio: denom > 0 ? Number((overlapCount / denom).toFixed(4)) : 0,
		claimedSurnames,
		candidateSurnames,
	};
}

/**
 * İddia edilen yazar listesi ile aday kaydın yazarlarının soyadı düzeyinde uyumlu olup olmadığını döndürür.
 */
export function authorsCompatible(claimedAuthors, candidateAuthors) {
	return compareAuthorLists(claimedAuthors, candidateAuthors).compatible;
}

function parseYear(value) {
	if (typeof value === "number" && Number.isInteger(value) && value >= 1400 && value <= 3000) return value;
	if (typeof value === "string") {
		const m = value.match(/\b(\d{4})\b/);
		if (m) {
			const y = Number.parseInt(m[1], 10);
			if (y >= 1400 && y <= 3000) return y;
		}
	}
	return undefined;
}

function extractCrossrefYear(message) {
	const rec = recordValue(message);
	for (const key of ["issued", "published-print", "published-online", "published", "created"]) {
		const parts = arrayValue(recordValue(rec[key])["date-parts"])[0];
		if (Array.isArray(parts) && parts.length > 0) {
			const y = parseYear(parts[0]);
			if (y !== undefined) return y;
		}
	}
	return undefined;
}

function formatCrossrefAuthors(rawAuthors) {
	const out = [];
	for (const item of arrayValue(rawAuthors)) {
		const rec = recordValue(item);
		const full = [stringValue(rec.given), stringValue(rec.family)].filter(Boolean).join(" ")
			|| stringValue(rec.name)
			|| stringValue(rec.literal);
		if (full) out.push(full);
	}
	return out;
}

function formatOpenAlexAuthors(rawAuthorships) {
	const out = [];
	for (const item of arrayValue(rawAuthorships)) {
		const rec = recordValue(item);
		const name = stringValue(recordValue(rec.author).display_name) ?? stringValue(rec.raw_author_name);
		if (name) out.push(name);
	}
	return out;
}

/** Yıl toleransı değerlendirmesi: ±1 yıl cezasız, ±2 yıl küçük ceza, >=3 yıl uyuşmazlık cezası. */
export function evaluateYearCompatibility(claimedYear, candidateYear) {
	const a = parseYear(claimedYear);
	const b = parseYear(candidateYear);
	if (a === undefined || b === undefined) {
		return { diff: null, compatible: true, strongConflict: false, penalty: 0 };
	}
	const diff = Math.abs(a - b);
	if (diff <= 1) return { diff, compatible: true, strongConflict: false, penalty: 0 };
	if (diff === 2) return { diff, compatible: true, strongConflict: false, penalty: 0.05 };
	return { diff, compatible: false, strongConflict: true, penalty: 0.25 };
}

function isUsableTitle(title) {
	const str = stringValue(title);
	if (!str) return false;
	return !PLACEHOLDER_TITLES.has(str.toLowerCase());
}

const TURKISH_TITLE_HINT_RE = /[ğüşöçıİĞÜŞÖÇ]|\b(?:ve|ile|için|üzerine|arasındaki|ilişki|etkisi|rolü|çalışması|analizi|incelenmesi|değerlendirilmesi|yaklaşım|yöntem|türkçe|türkiye)\b/iu;
const ENGLISH_TITLE_HINT_RE = /\b(?:the|of|and|for|with|in|on|to|by|as|an|among|between|from|into|through|across|via|during|within|without|against|about|using|based|towards|study|analysis|effect|effects|role|relationship|review|survey|model|models|evaluation|assessment|learning|clinical|patients|students|skills|making|nursing|medical|health|care|education|research|system|systems|method|methods|approach|management|development|application|implementation|comparison|treatment|quality|risk|factors|outcomes|performance|impact|prediction|design|data|network|networks|machine|deep|neural|language|policy|digital|social|public)\b/iu;

function isLikelyBilingualTitlePair(a, b) {
	const aTr = TURKISH_TITLE_HINT_RE.test(a);
	const bTr = TURKISH_TITLE_HINT_RE.test(b);
	if (aTr === bTr) return false;
	const enSide = aTr ? b : a;
	return ENGLISH_TITLE_HINT_RE.test(enSide);
}

function collectCandidateTitles(msg) {
	const titles = [];
	const push = (t) => {
		const s = stringValue(t);
		if (s && !titles.includes(s)) titles.push(s);
	};
	for (const t of arrayValue(msg.title)) push(t);
	for (const t of arrayValue(msg["original-title"])) push(t);
	const mainTitle = stringValue(arrayValue(msg.title)[0]);
	const sub = stringValue(arrayValue(msg.subtitle)[0]);
	if (mainTitle && sub) push(`${mainTitle}: ${sub}`);
	return titles;
}

/**
 * DOI taşıyan bir referansın başlık ve yazarlarının Crossref/DataCite/OpenAlex kaydıyla eşleşip eşleşmediğini doğrular.
 */
export function verifyDoiMetadataMatch(entry, crossrefMessage, options = {}) {
	const rec = recordValue(entry);
	const msg = recordValue(crossrefMessage);
	const claimedTitle = stringValue(rec.title);
	const candidateTitles = collectCandidateTitles(msg);
	const primaryTitle = candidateTitles[0];

	if (!isUsableTitle(claimedTitle) || !isUsableTitle(primaryTitle)) {
		return {
			matched: true,
			skipped: true,
			titleSimilarity: null,
			authorsCompatible: true,
			yearDiff: null,
			...(claimedTitle ? { claimedTitle } : {}),
			...(primaryTitle ? { crossrefTitle: primaryTitle } : {}),
		};
	}

	let crossrefTitle = primaryTitle;
	let titleSimilarity = computeTitleSimilarity(claimedTitle, primaryTitle);
	for (const alt of candidateTitles.slice(1)) {
		const sim = computeTitleSimilarity(claimedTitle, alt);
		if (sim > titleSimilarity) {
			titleSimilarity = sim;
			crossrefTitle = alt;
		}
	}
	const claimedAuthors = Array.isArray(rec.authors) ? rec.authors : Array.isArray(rec.author) ? rec.author : [];
	const crossrefAuthors = formatCrossrefAuthors(msg.author);
	const authorCheck = compareAuthorLists(claimedAuthors, crossrefAuthors);
	const claimedYear = parseYear(rec.year ?? rec.publicationYear);
	const crossrefYear = extractCrossrefYear(msg);
	const yearCheck = evaluateYearCompatibility(claimedYear, crossrefYear);

	const bilingualMatched =
		titleSimilarity < DOI_METADATA_TITLE_THRESHOLD
		&& authorCheck.hasBoth
		&& authorCheck.compatible
		&& authorCheck.overlapRatio >= 0.5
		&& yearCheck.compatible
		&& !yearCheck.strongConflict
		&& candidateTitles.some((cand) => isLikelyBilingualTitlePair(claimedTitle, cand));

	const titleTooLow = titleSimilarity < DOI_METADATA_TITLE_THRESHOLD && !bilingualMatched;
	const partialWithAuthorConflict = titleSimilarity < FUZZY_VERIFIED_TITLE_THRESHOLD
		&& authorCheck.hasBoth
		&& !authorCheck.compatible;

	if (titleTooLow || partialWithAuthorConflict) {
		const pct = Math.round(titleSimilarity * 100);
		const authorNote = authorCheck.hasBoth && !authorCheck.compatible ? " ve yazar soyadları örtüşmüyor" : "";
		const yearNote = yearCheck.strongConflict ? ` (yıl farkı: ${yearCheck.diff})` : "";
		const registryLabel = options.registry === "datacite" ? "DataCite" : options.registry === "openalex" ? "OpenAlex" : "Crossref";
		return {
			matched: false,
			skipped: false,
			status: "metadata_mismatch",
			titleSimilarity,
			authorsCompatible: authorCheck.compatible,
			yearDiff: yearCheck.diff,
			claimedTitle,
			crossrefTitle,
			...(crossrefAuthors.length ? { crossrefAuthors } : {}),
			...(crossrefYear !== undefined ? { crossrefYear } : {}),
			reason: `DOI başka bir yayına işaret ediyor olabilir: beklenen başlık "${claimedTitle}" ile ${registryLabel} kaydı "${crossrefTitle}" uyuşmuyor (başlık benzerliği: %${pct}${authorNote}${yearNote}).`,
		};
	}

	return {
		matched: true,
		skipped: false,
		...(bilingualMatched ? { bilingualMatch: true } : {}),
		titleSimilarity,
		authorsCompatible: authorCheck.compatible,
		yearDiff: yearCheck.diff,
		claimedTitle,
		crossrefTitle,
		...(crossrefAuthors.length ? { crossrefAuthors } : {}),
		...(crossrefYear !== undefined ? { crossrefYear } : {}),
	};
}

async function fetchLookupJson(url, options = {}) {
	const fetchFn = options.fetchFn ?? globalThis.fetch;
	const timeoutMs = options.timeoutMs ?? HALLUCINATION_DEFAULT_TIMEOUT_MS;
	const controller = new AbortController();
	const externalSignal = options.signal;
	const onExternalAbort = () => controller.abort(externalSignal?.reason ?? new Error("İstek iptal edildi"));
	if (externalSignal) {
		if (externalSignal.aborted) onExternalAbort();
		else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
	}
	const timer = Number.isFinite(timeoutMs) && timeoutMs > 0
		? setTimeout(() => controller.abort(new Error(`İstek zaman aşımına uğradı (${timeoutMs} ms)`)), timeoutMs)
		: undefined;
	try {
		const response = await fetchFn(url, {
			method: "GET",
			headers: { accept: "application/json", ...(options.headers ?? {}) },
			signal: controller.signal,
		});
		if (!response.ok) {
			const error = new Error(`${url.hostname} isteği başarısız: HTTP ${response.status}`);
			error.status = response.status;
			throw error;
		}
		return await response.json();
	} finally {
		if (timer !== undefined) clearTimeout(timer);
		if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
	}
}

function scoreCandidate(claimed, candidate) {
	const titleSimilarity = computeTitleSimilarity(claimed.title, candidate.title);
	const authorCheck = compareAuthorLists(claimed.authors, candidate.authors);
	const yearCheck = evaluateYearCompatibility(claimed.year, candidate.year);

	const authorOk = !authorCheck.hasBoth || authorCheck.compatible;
	const isHighConfidence = titleSimilarity >= FUZZY_VERIFIED_TITLE_THRESHOLD && authorOk && yearCheck.compatible;
	const hasConflict = (authorCheck.hasBoth && !authorCheck.compatible) || yearCheck.strongConflict;
	const isPartialConflict = !isHighConfidence && titleSimilarity >= FUZZY_CONFLICT_TITLE_THRESHOLD && hasConflict;

	let rawScore = titleSimilarity - yearCheck.penalty;
	if (authorCheck.hasBoth) {
		rawScore += authorCheck.compatible ? 0.05 : -0.25;
	}
	const confidence = Number(Math.max(0, Math.min(1, rawScore)).toFixed(4));

	return {
		...candidate,
		titleSimilarity,
		authorCheck,
		yearCheck,
		isHighConfidence,
		isPartialConflict,
		confidence,
	};
}

function pickBetterCandidate(currentBest, next) {
	if (!currentBest) return next;
	if (next.isHighConfidence !== currentBest.isHighConfidence) {
		return next.isHighConfidence ? next : currentBest;
	}
	if (next.isPartialConflict !== currentBest.isPartialConflict && !currentBest.isHighConfidence) {
		return next.isPartialConflict ? next : currentBest;
	}
	if (next.confidence !== currentBest.confidence) {
		return next.confidence > currentBest.confidence ? next : currentBest;
	}
	return next.titleSimilarity > currentBest.titleSimilarity ? next : currentBest;
}

/**
 * DOI'si olmayan bir referansı Crossref ve OpenAlex üzerinden bulanık başlık/yazar/yıl eşleşmesiyle doğrular.
 */
export async function verifyDoiLessReference(entry, options = {}) {
	const rec = recordValue(entry);
	const claimedTitle = stringValue(rec.title);
	const claimedAuthors = Array.isArray(rec.authors) ? rec.authors : Array.isArray(rec.author) ? rec.author : [];
	const claimedYear = parseYear(rec.year ?? rec.publicationYear);

	if (!isUsableTitle(claimedTitle)) {
		return {
			status: "unverified",
			suspectedHallucination: false,
			sourcesChecked: [],
			reason: "DOI ve başlık eksik; çevrimiçi doğrulama yapılamadı.",
		};
	}

	const mailto = resolveMailto(options.mailto);
	const claimedSurnames = extractAuthorSurnames(claimedAuthors);
	const claimed = { title: claimedTitle, authors: claimedAuthors, year: claimedYear };
	const sourcesChecked = [];
	const errors = [];
	let best = null;

	// 0) arXiv URL/kimliği varsa DataCite `10.48550/arxiv.<id>` doğrudan doğrulaması
	const arxivId =
		normalizeArxivId(rec.arxivId ?? rec.arxiv_id) ??
		normalizeArxivId(rec.url) ??
		normalizeArxivId(rec.publisherUrl) ??
		normalizeArxivId(rec.openAccessPdf);
	if (arxivId) {
		const arxivDoi = `10.48550/arxiv.${arxivId}`;
		const dcUrl = new URL(`${HALLUCINATION_DATACITE_BASE}/dois/${arxivDoi.split("/").map(encodeURIComponent).join("/")}`);
		try {
			const payload = await runPaced(options.pacer, 150, () =>
				fetchLookupJson(dcUrl, {
					fetchFn: options.fetchFn,
					timeoutMs: options.timeoutMs,
					signal: options.signal,
					headers: { "user-agent": buildUserAgent(mailto) },
				}),
			);
			sourcesChecked.push("datacite");
			const attrs = recordValue(recordValue(payload).data?.attributes);
			const dcTitle = stringValue(recordValue(arrayValue(attrs.titles)[0]).title);
			if (dcTitle) {
				const dcAuthors = arrayValue(attrs.creators).map((c) => {
					const cr = recordValue(c);
					const fam = stringValue(cr.familyName), giv = stringValue(cr.givenName);
					return fam ? (giv ? `${giv} ${fam}` : fam) : stringValue(cr.name);
				}).filter(Boolean);
				const scored = scoreCandidate(claimed, {
					source: "datacite",
					resolvedDoi: arxivDoi,
					matchedTitle: dcTitle,
					title: dcTitle,
					authors: dcAuthors,
					year: parseYear(attrs.publicationYear),
					venue: stringValue(recordValue(attrs.container).title) ?? stringValue(attrs.publisher) ?? "arXiv",
				});
				if (scored.isHighConfidence || (scored.titleSimilarity >= DOI_METADATA_TITLE_THRESHOLD && (!scored.authorCheck.hasBoth || scored.authorCheck.compatible))) {
					return {
						status: "verified",
						matchMethod: "arxiv_datacite",
						suspectedHallucination: false,
						confidence: Math.max(scored.confidence, scored.titleSimilarity),
						titleSimilarity: scored.titleSimilarity,
						resolvedDoi: arxivDoi,
						matchedTitle: scored.matchedTitle,
						matchedAuthors: scored.authors,
						...(scored.year !== undefined ? { matchedYear: scored.year } : {}),
						...(scored.venue ? { matchedVenue: scored.venue } : {}),
						matchedSource: "datacite",
						sourcesChecked,
					};
				}
				best = pickBetterCandidate(best, scored);
			}
		} catch (error) {
			if (error && typeof error === "object" && "status" in error && error.status === 404) {
				sourcesChecked.push("datacite");
			} else {
				errors.push(`DataCite: ${errMsg(error)}`);
			}
		}
	}

	// 1) Crossref bibliyografik sorgu
	const crQuery = [claimedTitle, claimedSurnames[0], claimedYear ? String(claimedYear) : undefined].filter(Boolean).join(" ");
	const crUrl = new URL(`${HALLUCINATION_CROSSREF_BASE}/works`);
	crUrl.searchParams.set("query.bibliographic", crQuery);
	crUrl.searchParams.set("rows", "5");
	crUrl.searchParams.set("select", "DOI,title,author,issued,container-title,ISSN");
	if (mailto) crUrl.searchParams.set("mailto", mailto);

	try {
		const payload = await runPaced(options.pacer, mailto ? 350 : 1000, () =>
			fetchLookupJson(crUrl, {
				fetchFn: options.fetchFn,
				timeoutMs: options.timeoutMs,
				signal: options.signal,
				headers: { "user-agent": buildUserAgent(mailto) },
			}),
		);
		sourcesChecked.push("crossref");
		const items = arrayValue(recordValue(recordValue(payload).message).items);
		for (const raw of items) {
			const item = recordValue(raw);
			const candTitle = stringValue(arrayValue(item.title)[0]);
			if (!candTitle) continue;
			const scored = scoreCandidate(claimed, {
				source: "crossref",
				resolvedDoi: normalizeDoi(item.DOI),
				matchedTitle: candTitle,
				title: candTitle,
				authors: formatCrossrefAuthors(item.author),
				year: extractCrossrefYear(item),
				venue: stringValue(arrayValue(item["container-title"])[0]),
			});
			best = pickBetterCandidate(best, scored);
		}
	} catch (error) {
		errors.push(`Crossref: ${errMsg(error)}`);
	}

	// 2) Crossref yüksek güvenli eşleşme bulamadıysa OpenAlex'te ara
	if (!best?.isHighConfidence) {
		const oaUrl = new URL(`${HALLUCINATION_OPENALEX_BASE}/works`);
		oaUrl.searchParams.set("search", claimedTitle);
		oaUrl.searchParams.set("per-page", "5");
		if (mailto) oaUrl.searchParams.set("mailto", mailto);

		try {
			const payload = await runPaced(options.pacer, 150, () =>
				fetchLookupJson(oaUrl, {
					fetchFn: options.fetchFn,
					timeoutMs: options.timeoutMs,
					signal: options.signal,
					headers: { "user-agent": buildUserAgent(mailto) },
				}),
			);
			sourcesChecked.push("openalex");
			const results = arrayValue(recordValue(payload).results);
			for (const raw of results) {
				const work = recordValue(raw);
				const candTitle = stringValue(work.title) ?? stringValue(work.display_name);
				if (!candTitle) continue;
				const primarySource = recordValue(recordValue(work.primary_location).source);
				const scored = scoreCandidate(claimed, {
					source: "openalex",
					resolvedDoi: normalizeDoi(work.doi),
					matchedTitle: candTitle,
					title: candTitle,
					authors: formatOpenAlexAuthors(work.authorships),
					year: parseYear(work.publication_year),
					venue: stringValue(primarySource.display_name),
				});
				best = pickBetterCandidate(best, scored);
			}
		} catch (error) {
			errors.push(`OpenAlex: ${errMsg(error)}`);
		}
	}

	if (best?.isHighConfidence) {
		return {
			status: "verified",
			matchMethod: "fuzzy_metadata",
			suspectedHallucination: false,
			confidence: best.confidence,
			titleSimilarity: best.titleSimilarity,
			...(best.resolvedDoi ? { resolvedDoi: best.resolvedDoi } : {}),
			matchedTitle: best.matchedTitle,
			matchedAuthors: best.authors,
			...(best.year !== undefined ? { matchedYear: best.year } : {}),
			...(best.venue ? { matchedVenue: best.venue } : {}),
			matchedSource: best.source,
			sourcesChecked,
		};
	}

	if (isLocalOrInstitutionalReference(entry)) {
		return {
			status: "unverified",
			suspectedHallucination: false,
			sourcesChecked,
			reason: "Yerel/kurumsal dizin, tez veya resmî kurum kaynağı Crossref/OpenAlex kayıtlarında doğrulanamadı; manuel doğrulama önerilir.",
			...(errors.length ? { error: errors.join("; ") } : {}),
		};
	}

	if (best?.isPartialConflict) {
		const conflictParts = [];
		if (best.authorCheck.hasBoth && !best.authorCheck.compatible) conflictParts.push("yazar soyadları uyuşmuyor");
		if (best.yearCheck.strongConflict) conflictParts.push(`yayın yılı ${best.yearCheck.diff} yıl farklı`);
		return {
			status: "metadata_mismatch",
			matchMethod: "fuzzy_metadata",
			suspectedHallucination: false,
			confidence: best.confidence,
			titleSimilarity: best.titleSimilarity,
			...(best.resolvedDoi ? { resolvedDoi: best.resolvedDoi } : {}),
			matchedTitle: best.matchedTitle,
			matchedAuthors: best.authors,
			...(best.year !== undefined ? { matchedYear: best.year } : {}),
			...(best.venue ? { matchedVenue: best.venue } : {}),
			matchedSource: best.source,
			sourcesChecked,
			reason: `Başlık "${best.matchedTitle}" kaydına benziyor ancak ${conflictParts.join(" ve ")}.`,
		};
	}

	if (sourcesChecked.length > 0 && errors.length === 0) {
		return {
			status: "not_found",
			suspectedHallucination: true,
			sourcesChecked,
			reason: "DOI yok ve başlık/yazar eşleşmesi Crossref/OpenAlex kayıtlarında bulunamadı (olası uydurma referans).",
		};
	}

	return {
		status: "unverified",
		suspectedHallucination: false,
		sourcesChecked,
		reason: "DOI'siz kaynak çevrimiçi dizinlerde tam doğrulanamadı (Crossref/OpenAlex/DataCite erişim hatası veya hız sınırı).",
		...(errors.length ? { error: errors.join("; ") } : {}),
	};
}

const REPORT_STATUS_LABELS = {
	verified: "Doğrulandı (temiz)",
	retracted: "GERİ ÇEKİLMİŞ",
	concern: "Endişe bildirimi",
	corrected: "Düzeltme / Erratum",
	not_found: "BULUNAMADI (olası uydurma referans/DOI)",
	metadata_mismatch: "ÜSTVERİ UYUŞMAZLIĞI (yanlış DOI veya çelişen kayıt)",
	unverified: "Doğrulanamadı",
};

/** `verifyReferencesIntegrity` çıktısından CLI/rapor için temiz Türkçe Markdown özeti üretir. */
export function formatIntegrityReportMarkdown(report) {
	const s = report?.summary ?? {
		total: 0, verified: 0, retracted: 0, concern: 0, corrected: 0,
		notFound: 0, unverified: 0, metadataMismatch: 0, journalWarnings: 0,
	};
	const lines = [
		"## Kaynak Bütünlük ve DOI Doğrulama Raporu", "",
		`- Toplam kaynak: ${s.total}`,
		`- Doğrulandı (temiz): ${s.verified}`,
		`- Geri çekilmiş (retracted): ${s.retracted}`,
		`- Endişe bildirimi (concern): ${s.concern}`,
		`- Düzeltme (corrected): ${s.corrected}`,
		`- Bulunamadı / olası uydurma (not_found): ${s.notFound}`,
		`- Üstveri uyuşmazlığı (metadata_mismatch): ${s.metadataMismatch ?? 0}`,
		`- Doğrulanamadı (unverified): ${s.unverified}`,
		`- Dergi / ISSN uyarıları: ${s.journalWarnings ?? 0}`,
		`- Retraction Watch önbelleği: ${report?.retractionWatchLoaded ? `yüklü (${report.retractionWatchCount} kayıt)` : "yüklü değil"}`,
	];
	const labelOf = (item) => (item.citekey ? `@${item.citekey}` : (item.doi ?? item.title ?? "(isimsiz)"));
	const rows = arrayValue(report?.results);
	const flagged = rows.filter((r) => ["retracted", "concern", "not_found", "metadata_mismatch", "corrected"].includes(r.status));
	if (flagged.length) {
		lines.push("", "### Kritik Bulgular");
		for (const item of flagged) {
			const detail = item.retractionWatch?.reason ?? item.reason ?? item.notices?.[0]?.label;
			const tag = item.suspectedHallucination
				? "BULUNAMADI (olası uydurma referans)"
				: (REPORT_STATUS_LABELS[item.status] ?? item.status);
			lines.push(`- **${tag}** — ${labelOf(item)}${item.doi ? ` [${item.doi}]` : ""}${detail ? `: ${detail}` : ""}`);
		}
	}
	const fuzzyVerified = rows.filter((r) => r.status === "verified" && r.matchMethod === "fuzzy_metadata");
	if (fuzzyVerified.length) {
		lines.push("", "### Bulanık Eşleşmeyle Doğrulanan DOI'siz Kaynaklar");
		for (const item of fuzzyVerified) {
			const pct = typeof item.confidence === "number" ? ` (güven: %${Math.round(item.confidence * 100)})` : "";
			const doiHint = item.resolvedDoi ? ` → önerilen DOI: ${item.resolvedDoi}` : "";
			lines.push(`- ${labelOf(item)}${doiHint}${pct}`);
		}
	}
	const journalFlagged = rows.filter((r) => arrayValue(r.journalCheck?.issues).length > 0);
	if (journalFlagged.length) {
		lines.push("", "### Dergi ve ISSN Uyarıları");
		for (const item of journalFlagged) {
			for (const issue of item.journalCheck.issues) {
				lines.push(`- ${labelOf(item)} [${issue.code}]: ${issue.message}`);
			}
		}
	}
	const unverifiedItems = rows.filter((r) => r.status === "unverified");
	if (unverifiedItems.length) {
		lines.push("", "### Doğrulanamayan Kaynaklar");
		for (const item of unverifiedItems) lines.push(`- ${labelOf(item)}${item.reason ? `: ${item.reason}` : ""}`);
	}
	const reportNotes = arrayValue(report?.notes);
	if (reportNotes.length) {
		lines.push("", "### Notlar");
		for (const note of reportNotes) lines.push(`- ${note}`);
	}
	return lines.join("\n");
}
