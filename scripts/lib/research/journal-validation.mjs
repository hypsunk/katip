// ISSN doğrulama, dergi durumu (ad değişikliği / yayın durdurma) ve DOI–dergi uyuşmazlığı denetimi.
// Hem Pi uzantısı hem derlenen CLI doğrudan kullanabilir; src/ veya extensions/ bağımlılığı yoktur.
import { foldTurkish } from "./identity.mjs";

export const JOURNAL_CROSSREF_BASE = "https://api.crossref.org";
export const JOURNAL_OPENALEX_BASE = "https://api.openalex.org";
export const JOURNAL_USER_AGENT = "katip/1.0";
export const JOURNAL_DEFAULT_TIMEOUT_MS = 20_000;
export const JOURNAL_INACTIVE_YEAR_GAP = 5;

const ISSN_HYPHEN_RE = /^\d{4}-\d{3}[\dX]$/;
const ISSN_PLAIN_RE = /^\d{7}[\dX]$/;
const JOURNAL_STOPWORDS = new Set([
	"a", "an", "the", "of", "on", "in", "for", "and", "or", "to", "with", "from", "by", "at",
	"ve", "ile", "icin", "uzerine", "de", "da", "bir",
]);
const JOURNAL_GENERIC_WORDS = new Set(["journal", "dergisi", "dergi", "review", "international", "intl", "j"]);
const CEASED_STATUS_RE = /\b(?:ceased|discontinued|inactive|closed|defunct|suspended|retired)\b/i;
const CEASED_TITLE_TAG_RE = /[[(]\s*(?:ceased|discontinued|inactive|closed|defunct|suspended|retired)\b[^\])]*[\])]/i;

const recordValue = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
const arrayValue = (v) => (Array.isArray(v) ? v : []);
const stringValue = (v) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const numberValue = (v) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const runPaced = (pacer, minGapMs, fn) => (pacer ? pacer(minGapMs, fn) : fn());
const errMsg = (err) => (err instanceof Error ? err.message : String(err));

function resolveMailto(explicitMailto) {
	return stringValue(explicitMailto)
		?? stringValue(process.env.CROSSREF_MAILTO)
		?? stringValue(process.env.OPENALEX_MAILTO)
		?? stringValue(process.env.NCBI_EMAIL)
		?? stringValue(process.env.UNPAYWALL_EMAIL);
}

function sanitizeEndpointUrl(url) {
	const clean = new URL(url.toString());
	clean.searchParams.delete("mailto");
	clean.searchParams.delete("api_key");
	return clean.toString();
}

function buildUserAgent(mailto) {
	return mailto ? `${JOURNAL_USER_AGENT} (mailto:${mailto})` : JOURNAL_USER_AGENT;
}

/**
 * ISSN değerini `XXXX-XXX[0-9X]` biçimine normalize eder; geçersiz biçimde undefined döner.
 */
export function normalizeIssn(value) {
	const raw = stringValue(value);
	if (!raw) return undefined;
	const cleaned = raw
		.replace(/^https?:\/\/portal\.issn\.org\/resource\/issn\//i, "")
		.replace(/^(?:e-?issn|p-?issn|issn-?l|issn)\s*[:=]?\s*/i, "")
		.replace(/\s+/g, "")
		.toUpperCase();
	if (ISSN_HYPHEN_RE.test(cleaned)) return cleaned;
	if (ISSN_PLAIN_RE.test(cleaned)) return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
	return undefined;
}

/**
 * `XXXX-XXX[0-9X]` biçimini ve ISO 3297 mod-11 kontrol basamağını doğrular.
 */
export function validateIssnChecksum(issn) {
	const raw = stringValue(issn);
	if (!raw) return false;
	const stripped = raw
		.replace(/^(?:e-?issn|p-?issn|issn-?l|issn)\s*[:=]?\s*/i, "")
		.trim()
		.toUpperCase();
	if (!ISSN_HYPHEN_RE.test(stripped)) return false;
	const compact = stripped.replace("-", "");
	let sum = 0;
	for (let i = 0; i < 7; i += 1) {
		sum += Number(compact[i]) * (8 - i);
	}
	const checkChar = compact[7];
	const checkVal = checkChar === "X" ? 10 : Number(checkChar);
	return (sum + checkVal) % 11 === 0;
}

function tokenizeJournalName(name, dropGeneric = false) {
	const raw = stringValue(name);
	if (!raw) return [];
	const folded = foldTurkish(raw)
		.replace(/&/g, " ")
		.replace(/[^\p{L}\p{N}\s]/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!folded) return [];
	const allTokens = folded.split(" ").filter(Boolean);
	const withoutStop = allTokens.filter((tok) => !JOURNAL_STOPWORDS.has(tok));
	const base = withoutStop.length > 0 ? withoutStop : allTokens;
	if (!dropGeneric) return base;
	const specific = base.filter((tok) => !JOURNAL_GENERIC_WORDS.has(tok));
	return specific.length > 0 ? specific : base;
}

function normalizeJournalString(name) {
	return tokenizeJournalName(name, false).join(" ");
}

const CONF_NOISE_TOKENS = new Set([
	"proceedings", "proc", "annual", "international", "intl", "meeting", "conference",
	"symposium", "workshop", "demo", "demonstrations", "demonstration", "findings",
	"volume", "vol", "long", "short", "papers", "paper", "track", "system", "main",
	"poster", "posters", "tutorial", "companion", "extended", "abstracts", "joint",
	"acm", "ieee", "sig",
]);
const YEAR_OR_ORDINAL_RE = /^(?:(?:19|20)\d{2}|\d+(?:st|nd|rd|th))$/u;

function stripAcronymNoise(tokens) {
	return tokens.filter((t) => !JOURNAL_STOPWORDS.has(t) && !YEAR_OR_ORDINAL_RE.test(t) && !CONF_NOISE_TOKENS.has(t));
}

function singleAcronymMatchesTokens(acronym, longTokens) {
	if (acronym.length < 2) return false;
	if (longTokens.includes(acronym)) return true;
	const initials = longTokens.map((t) => t[0]).join("");
	if (initials === acronym || initials.includes(acronym)) return true;
	const core = stripAcronymNoise(longTokens);
	if (core.length === 0) return false;
	if (core.includes(acronym)) return true;
	const coreInitials = core.map((t) => t[0]).join("");
	if (coreInitials === acronym || coreInitials.includes(acronym)) return true;
	// Alt-dizi baş harf eşleşmesi (ör. EACL ← European Chapter Association Computational Linguistics)
	let pos = 0;
	for (const ch of acronym) {
		const hit = coreInitials.indexOf(ch, pos);
		if (hit === -1) return false;
		pos = hit + 1;
	}
	return acronym.length >= 3 && core.length <= acronym.length * 4;
}

function isAcronymMatch(shortTokens, longTokens) {
	if (longTokens.length < 2) return false;
	const cleanShort = stripAcronymNoise(shortTokens);
	const targets = cleanShort.length > 0 ? cleanShort : shortTokens.filter((t) => !YEAR_OR_ORDINAL_RE.test(t));
	if (targets.length === 0 || targets.length > 3) return false;
	if (targets.length === 1) {
		const cand = targets[0];
		if (cand.length < 2 || cand.length > longTokens.length) return false;
		return singleAcronymMatchesTokens(cand, longTokens);
	}
	// Çok parçalı kısaltmalar: NAACL-HLT, SIGIR-AP 2024 vb.
	const allAcronymLike = targets.every((t) => t.length >= 2 && t.length <= 8);
	if (!allAcronymLike || longTokens.length < targets.length * 2) return false;
	return targets.every((t) => singleAcronymMatchesTokens(t, longTokens));
}

const TURKISH_VENUE_HINT_RE = /[ğşıİĞŞ]|\b(?:türk|dergisi|dergi|bilim|bilimler|bilimleri|eğitim|tıp|hukuk|sağlık|hemşirelik|mühendislik|araştırma|araştırmaları|çalışmaları|ve|fakültesi|enstitüsü|üniversitesi)\b/iu;
const ENGLISH_VENUE_HINT_RE = /\b(?:journal|science|sciences|education|medicine|medical|law|legal|health|nursing|engineering|research|studies|and|review|archives|bulletin|annals|transactions)\b/iu;

function isLikelyBilingualJournalPair(a, b) {
	const aTr = TURKISH_VENUE_HINT_RE.test(a);
	const bTr = TURKISH_VENUE_HINT_RE.test(b);
	if (aTr === bTr) return false;
	const enSide = aTr ? b : a;
	return ENGLISH_VENUE_HINT_RE.test(enSide);
}

function isAbbreviationPrefixMatch(shortTokens, longTokens) {
	if (shortTokens.length < 2 || shortTokens.length > longTokens.length) return false;
	let longIdx = 0;
	let matched = 0;
	let multiCharMatches = 0;
	for (const st of shortTokens) {
		while (longIdx < longTokens.length) {
			const lt = longTokens[longIdx];
			longIdx += 1;
			if (lt === st || lt.startsWith(st) || (lt.length >= 2 && st.startsWith(lt))) {
				matched += 1;
				if (st.length >= 2 || lt === st) multiCharMatches += 1;
				break;
			}
		}
	}
	return matched === shortTokens.length && multiCharMatches >= 1;
}

function computeSingleJournalSimilarity(claimed, candidate) {
	const normA = normalizeJournalString(claimed);
	const normB = normalizeJournalString(candidate);
	if (!normA || !normB) return 0;
	if (normA === normB) return 1;

	const mainA = normalizeJournalString(String(claimed).split(/\s+-\s+|\s*[:—–]\s*/u)[0]);
	const mainB = normalizeJournalString(String(candidate).split(/\s+-\s+|\s*[:—–]\s*/u)[0]);
	if (mainA && mainB && mainA === mainB) return 0.92;

	const tokA = tokenizeJournalName(claimed, false);
	const tokB = tokenizeJournalName(candidate, false);
	if (isAcronymMatch(tokA, tokB) || isAcronymMatch(tokB, tokA)) return 0.88;
	if (isAbbreviationPrefixMatch(tokA, tokB) || isAbbreviationPrefixMatch(tokB, tokA)) return 0.86;

	const specA = tokenizeJournalName(claimed, true);
	const specB = tokenizeJournalName(candidate, true);
	const setA = new Set(specA);
	const setB = new Set(specB);
	let overlap = 0;
	for (const tok of setA) {
		if (setB.has(tok)) overlap += 1;
	}
	const union = setA.size + setB.size - overlap;
	const jaccard = union > 0 ? overlap / union : 0;
	const minSize = Math.min(setA.size, setB.size);
	const containment = minSize > 0 ? overlap / minSize : 0;

	if (containment === 1 && minSize >= 1) {
		const shorter = tokA.length <= tokB.length ? normA : normB;
		const longer = tokA.length <= tokB.length ? normB : normA;
		if (longer.startsWith(`${shorter} `) || longer.endsWith(` ${shorter}`)) return 0.85;
	}

	return Number((0.65 * jaccard + 0.35 * containment).toFixed(4));
}

/**
 * İddia edilen dergi adını bir veya daha fazla kanonik dergi adıyla Türkçe-duyarlı karşılaştırır.
 */
export function compareJournalNames(claimed, canonicalTitles) {
	const candidates = (Array.isArray(canonicalTitles) ? canonicalTitles : [canonicalTitles])
		.map(stringValue)
		.filter(Boolean);
	if (!stringValue(claimed) || !candidates.length) {
		return { matched: true, similarity: 1, matchedTitle: candidates[0] };
	}
	let bestSimilarity = 0;
	let bestTitle = candidates[0];
	for (const candidate of candidates) {
		const sim = computeSingleJournalSimilarity(claimed, candidate);
		if (sim > bestSimilarity) {
			bestSimilarity = sim;
			bestTitle = candidate;
		}
	}
	return {
		matched: bestSimilarity >= 0.55,
		similarity: bestSimilarity,
		matchedTitle: bestTitle,
	};
}

async function fetchJournalJson(url, options = {}) {
	const fetchFn = options.fetchFn ?? globalThis.fetch;
	const timeoutMs = options.timeoutMs ?? JOURNAL_DEFAULT_TIMEOUT_MS;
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
		if (response.status === 404) return { notFound: true, payload: undefined };
		if (!response.ok) {
			const error = new Error(`${url.hostname} isteği başarısız: HTTP ${response.status}`);
			error.status = response.status;
			throw error;
		}
		return { notFound: false, payload: await response.json() };
	} finally {
		if (timer !== undefined) clearTimeout(timer);
		if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
	}
}

function extractLastActiveYear(openAlexSource, crossrefJournal) {
	let maxYear;
	for (const row of arrayValue(recordValue(openAlexSource).counts_by_year)) {
		const rec = recordValue(row);
		const year = numberValue(rec.year);
		const works = numberValue(rec.works_count) ?? 0;
		if (year !== undefined && works > 0 && (maxYear === undefined || year > maxYear)) {
			maxYear = year;
		}
	}
	const crYears = arrayValue(recordValue(recordValue(crossrefJournal).breakdowns)["dois-by-issued-year"]);
	for (const pair of crYears) {
		if (!Array.isArray(pair) || pair.length < 2) continue;
		const year = numberValue(pair[0]);
		const count = numberValue(pair[1]) ?? 0;
		if (year !== undefined && count > 0 && (maxYear === undefined || year > maxYear)) {
			maxYear = year;
		}
	}
	return maxYear;
}

function collectJournalIssns(openAlexSource, crossrefJournal, seedIssn) {
	const out = [];
	const seen = new Set();
	const add = (val) => {
		const norm = normalizeIssn(val);
		if (norm && !seen.has(norm)) {
			seen.add(norm);
			out.push(norm);
		}
	};
	add(seedIssn);
	add(recordValue(openAlexSource).issn_l);
	for (const item of arrayValue(recordValue(openAlexSource).issn)) add(item);
	for (const item of arrayValue(recordValue(crossrefJournal).ISSN)) add(item);
	return out;
}

function collectAlternateTitles(openAlexSource, crossrefJournal, canonicalTitle) {
	const raw = [
		...arrayValue(recordValue(openAlexSource).alternate_titles),
		...arrayValue(recordValue(openAlexSource).former_titles),
		stringValue(recordValue(openAlexSource).abbreviated_title),
		stringValue(recordValue(crossrefJournal).title),
	].map(stringValue).filter(Boolean);
	const canonNorm = normalizeJournalString(canonicalTitle);
	const unique = [];
	const seen = new Set();
	for (const title of raw) {
		const norm = normalizeJournalString(title);
		if (!norm || norm === canonNorm || seen.has(norm)) continue;
		seen.add(norm);
		unique.push(title);
	}
	return unique;
}

function evaluateActivityStatus(openAlexSource, crossrefJournal, currentYear) {
	const oa = recordValue(openAlexSource);
	const cr = recordValue(crossrefJournal);
	const crCounts = recordValue(cr.counts);
	const worksCount = numberValue(oa.works_count) ?? numberValue(crCounts["total-dois"]);
	const currentDois = numberValue(crCounts["current-dois"]);
	const backfileDois = numberValue(crCounts["backfile-dois"]);
	const lastPublishedYear = extractLastActiveYear(oa, cr);

	const statusFields = [stringValue(oa.status), stringValue(cr.status)].filter(Boolean);
	const titleFields = [stringValue(oa.display_name), stringValue(cr.title)].filter(Boolean);
	const explicitCeased = oa.is_active === false
		|| cr.active === false
		|| statusFields.some((s) => CEASED_STATUS_RE.test(s))
		|| titleFields.some((s) => CEASED_TITLE_TAG_RE.test(s));

	const hasYearGap = lastPublishedYear !== undefined && (currentYear - lastPublishedYear) >= JOURNAL_INACTIVE_YEAR_GAP;
	const crDiscontinuedSignal = currentDois === 0 && (backfileDois ?? 0) > 0;
	const oaDiscontinuedSignal = oa.is_in_doaj === false && hasYearGap;

	if (explicitCeased) {
		return {
			activityStatus: "ceased",
			lastPublishedYear,
			worksCount,
			issue: {
				code: "ceased",
				severity: "warning",
				message: lastPublishedYear
					? `Dergi yayınını durdurmuş/sonlandırmış görünüyor (son aktif yayın yılı: ${lastPublishedYear}).`
					: "Dergi kayıtlarında yayınını durdurmuş/sonlandırmış olarak işaretli.",
			},
		};
	}

	if (hasYearGap && (crDiscontinuedSignal || oaDiscontinuedSignal || (worksCount ?? 0) > 0)) {
		const isCeased = crDiscontinuedSignal || oaDiscontinuedSignal;
		return {
			activityStatus: isCeased ? "ceased" : "inactive",
			lastPublishedYear,
			worksCount,
			issue: {
				code: isCeased ? "ceased" : "inactive",
				severity: "warning",
				message: `Dergide ${lastPublishedYear} yılından beri (${currentYear - lastPublishedYear} yıldır) yeni yayın kaydı görünmüyor (${isCeased ? "yayını durmuş olabilir" : "etkin değil"}).`,
			},
		};
	}

	if (crDiscontinuedSignal && lastPublishedYear === undefined) {
		return {
			activityStatus: "inactive",
			lastPublishedYear,
			worksCount,
			issue: {
				code: "inactive",
				severity: "warning",
				message: "Crossref kayıtlarında güncel DOI bulunmuyor (yalnızca arşiv DOI'leri mevcut).",
			},
		};
	}

	return {
		activityStatus: lastPublishedYear !== undefined || (worksCount ?? 0) > 0 ? "active" : "unknown",
		lastPublishedYear,
		worksCount,
		issue: undefined,
	};
}

function parseJournalQuery(query) {
	if (query && typeof query === "object" && !Array.isArray(query)) {
		return {
			rawIssn: stringValue(query.issn ?? query.ISSN ?? query.eissn ?? query.pissn),
			claimedTitle: stringValue(query.claimedTitle ?? query.venue ?? query.name ?? query.title),
		};
	}
	const raw = stringValue(query);
	if (!raw) return { rawIssn: undefined, claimedTitle: undefined };
	if (/^(?:e-?issn|p-?issn|issn-?l|issn)\s*[:=]/i.test(raw) || /^\d{4}-\d{3}[\dX]$/i.test(raw) || /^\d{7}[\dX]$/i.test(raw)) {
		return { rawIssn: raw, claimedTitle: undefined };
	}
	return { rawIssn: undefined, claimedTitle: raw };
}

/**
 * Crossref `/journals/<issn>` ve OpenAlex `/sources` üzerinden dergi üstverisi ve durumunu sorgular.
 */
export async function lookupJournalMetadata(query, options = {}) {
	const { rawIssn, claimedTitle } = parseJournalQuery(query);
	const mailto = resolveMailto(options.mailto);
	const currentYear = options.currentYear ?? new Date().getUTCFullYear();
	const endpoints = Array.isArray(options.endpoints) ? options.endpoints : [];
	const issues = [];
	const sourcesChecked = [];
	const errors = [];

	if (!rawIssn && !claimedTitle) {
		throw new Error("Dergi doğrulaması için geçerli bir ISSN veya dergi adı gerekir.");
	}

	let normalizedIssn;
	if (rawIssn) {
		const hasStrictFormat = validateIssnChecksum(rawIssn);
		normalizedIssn = normalizeIssn(rawIssn);
		const checksumOk = hasStrictFormat || (normalizedIssn ? validateIssnChecksum(normalizedIssn) : false);
		if (!normalizedIssn || !checksumOk) {
			issues.push({
				code: "invalid_issn",
				severity: "error",
				message: `Geçersiz ISSN biçimi veya kontrol basamağı: "${rawIssn}".`,
			});
			return {
				found: false,
				validIssn: false,
				status: "invalid_issn",
				activityStatus: "unknown",
				...(rawIssn ? { requestedIssn: rawIssn } : {}),
				...(claimedTitle ? { claimedTitle } : {}),
				issns: [],
				alternateTitles: [],
				issues,
				sourcesChecked: [],
				endpoints,
			};
		}
	}

	let crossrefJournal;
	let openAlexSource;

	const fetchRawJournal = async () => {
		const rawSourcesChecked = [];
		const rawEndpoints = [];
		const rawErrors = [];
		let crJournal;
		let oaSource;
		if (normalizedIssn) {
			const crUrl = new URL(`${JOURNAL_CROSSREF_BASE}/journals/${encodeURIComponent(normalizedIssn)}`);
			if (mailto) crUrl.searchParams.set("mailto", mailto);
			rawEndpoints.push(sanitizeEndpointUrl(crUrl));

			const oaUrl = new URL(`${JOURNAL_OPENALEX_BASE}/sources/issn:${encodeURIComponent(normalizedIssn)}`);
			if (mailto) oaUrl.searchParams.set("mailto", mailto);
			rawEndpoints.push(sanitizeEndpointUrl(oaUrl));

			const [crRes, oaRes] = await Promise.allSettled([
				runPaced(options.pacer, mailto ? 350 : 1000, () =>
					fetchJournalJson(crUrl, {
						fetchFn: options.fetchFn,
						timeoutMs: options.timeoutMs,
						signal: options.signal,
						headers: { "user-agent": buildUserAgent(mailto) },
					}),
				),
				runPaced(options.pacer, 150, () =>
					fetchJournalJson(oaUrl, {
						fetchFn: options.fetchFn,
						timeoutMs: options.timeoutMs,
						signal: options.signal,
						headers: { "user-agent": buildUserAgent(mailto) },
					}),
				),
			]);

			if (crRes.status === "fulfilled") {
				rawSourcesChecked.push("crossref");
				if (!crRes.value.notFound) {
					const msg = recordValue(recordValue(crRes.value.payload).message);
					if (Object.keys(msg).length > 0) crJournal = msg;
				}
			} else {
				rawErrors.push(`Crossref: ${errMsg(crRes.reason)}`);
			}

			if (oaRes.status === "fulfilled") {
				rawSourcesChecked.push("openalex");
				if (!oaRes.value.notFound) {
					const src = recordValue(oaRes.value.payload);
					if (Object.keys(src).length > 0) oaSource = src;
				}
			} else {
				rawErrors.push(`OpenAlex: ${errMsg(oaRes.reason)}`);
			}
		} else if (claimedTitle) {
			const oaUrl = new URL(`${JOURNAL_OPENALEX_BASE}/sources`);
			oaUrl.searchParams.set("search", claimedTitle);
			oaUrl.searchParams.set("per-page", "5");
			if (mailto) oaUrl.searchParams.set("mailto", mailto);
			rawEndpoints.push(sanitizeEndpointUrl(oaUrl));

			try {
				const oaRes = await runPaced(options.pacer, 150, () =>
					fetchJournalJson(oaUrl, {
						fetchFn: options.fetchFn,
						timeoutMs: options.timeoutMs,
						signal: options.signal,
						headers: { "user-agent": buildUserAgent(mailto) },
					}),
				);
				rawSourcesChecked.push("openalex");
				const results = arrayValue(recordValue(oaRes.payload).results);
				let bestScore = -1;
				for (const item of results) {
					const rec = recordValue(item);
					const titles = [
						stringValue(rec.display_name),
						...arrayValue(rec.alternate_titles).map(stringValue),
						...arrayValue(rec.former_titles).map(stringValue),
					].filter(Boolean);
					if (titles.length === 0) continue;
					const cmp = compareJournalNames(claimedTitle, titles);
					if (cmp.similarity > bestScore) {
						bestScore = cmp.similarity;
						oaSource = rec;
					}
				}
				if (bestScore < 0.45) oaSource = undefined;
			} catch (error) {
				rawErrors.push(`OpenAlex: ${errMsg(error)}`);
			}
		}
		return { crJournal, oaSource, rawSourcesChecked, rawEndpoints, rawErrors };
	};

	const cacheKey = options.lookupCache instanceof Map
		? (normalizedIssn ? `issn:${normalizedIssn}` : claimedTitle ? `title:${claimedTitle.toLowerCase()}` : null)
		: null;
	const callerAborted = Boolean(options.signal?.aborted);
	let rawPromise = cacheKey && !callerAborted ? options.lookupCache.get(cacheKey) : undefined;
	let ownsCacheEntry = false;
	if (!rawPromise) {
		rawPromise = fetchRawJournal();
		if (cacheKey && !callerAborted) {
			options.lookupCache.set(cacheKey, rawPromise);
			ownsCacheEntry = true;
		}
	}
	let raw;
	try {
		raw = await rawPromise;
	} catch (error) {
		if (ownsCacheEntry && cacheKey && options.lookupCache.get(cacheKey) === rawPromise) {
			options.lookupCache.delete(cacheKey);
		}
		throw error;
	}
	if (
		ownsCacheEntry &&
		cacheKey &&
		options.lookupCache.get(cacheKey) === rawPromise &&
		(options.signal?.aborted || (raw.rawSourcesChecked.length === 0 && raw.rawErrors.length > 0))
	) {
		options.lookupCache.delete(cacheKey);
	}
	crossrefJournal = raw.crJournal;
	openAlexSource = raw.oaSource;
	sourcesChecked.push(...raw.rawSourcesChecked);
	endpoints.push(...raw.rawEndpoints);
	errors.push(...raw.rawErrors);

	const found = Boolean(crossrefJournal || openAlexSource);
	if (!found) {
		return {
			found: false,
			validIssn: normalizedIssn ? true : undefined,
			status: sourcesChecked.length > 0 ? "not_found" : "error",
			activityStatus: "unknown",
			...(normalizedIssn ? { requestedIssn: normalizedIssn } : {}),
			...(claimedTitle ? { claimedTitle } : {}),
			issns: normalizedIssn ? [normalizedIssn] : [],
			alternateTitles: [],
			issues,
			sourcesChecked,
			endpoints,
			...(errors.length ? { errors } : {}),
		};
	}

	const canonicalTitle = stringValue(recordValue(openAlexSource).display_name)
		?? stringValue(recordValue(crossrefJournal).title);
	const alternateTitles = collectAlternateTitles(openAlexSource, crossrefJournal, canonicalTitle);
	const issns = collectJournalIssns(openAlexSource, crossrefJournal, normalizedIssn);
	const issnL = normalizeIssn(recordValue(openAlexSource).issn_l);
	const publisher = stringValue(recordValue(openAlexSource).host_organization_name)
		?? stringValue(recordValue(crossrefJournal).publisher);

	// Dergi adı değişikliği ve uyuşmazlık denetimi
	const oaTitle = stringValue(recordValue(openAlexSource).display_name);
	const crTitle = stringValue(recordValue(crossrefJournal).title);
	const explicitFormerTitles = arrayValue(recordValue(openAlexSource).former_titles).map(stringValue).filter(Boolean);

	if (claimedTitle && canonicalTitle) {
		const canonCmp = compareJournalNames(claimedTitle, [canonicalTitle]);
		const altCmp = alternateTitles.length > 0 ? compareJournalNames(claimedTitle, alternateTitles) : { matched: false, similarity: 0 };
		if (!canonCmp.matched && altCmp.matched) {
			issues.push({
				code: "title_changed",
				severity: "warning",
				message: `Dergi adı değişmiş görünüyor: "${claimedTitle}" eski/alternatif ad; güncel dergi adı "${canonicalTitle}".`,
			});
		} else if (!canonCmp.matched && !altCmp.matched) {
			issues.push({
				code: "journal_mismatch",
				severity: "warning",
				message: `İddia edilen dergi adı ("${claimedTitle}") kayıtlı dergi adıyla ("${canonicalTitle}") uyuşmuyor.`,
			});
		}
	} else if (oaTitle && crTitle && !compareJournalNames(crTitle, [oaTitle]).matched) {
		issues.push({
			code: "title_changed",
			severity: "warning",
			message: `Dergi adı dizinler arasında farklılık gösteriyor (ad değişikliği olasılığı): Crossref "${crTitle}", OpenAlex "${oaTitle}".`,
		});
	} else if (explicitFormerTitles.length > 0 && claimedTitle && canonicalTitle && compareJournalNames(claimedTitle, explicitFormerTitles).matched) {
		issues.push({
			code: "title_changed",
			severity: "warning",
			message: `Dergi adı değişmiş: "${claimedTitle}" önceki ad, güncel ad "${canonicalTitle}".`,
		});
	}

	const activity = evaluateActivityStatus(openAlexSource, crossrefJournal, currentYear);
	if (activity.issue) issues.push(activity.issue);

	const status = issues.length > 0 ? issues[0].code : "ok";
	return {
		found: true,
		validIssn: normalizedIssn ? true : undefined,
		status,
		activityStatus: activity.activityStatus,
		...(normalizedIssn ? { requestedIssn: normalizedIssn } : {}),
		...(claimedTitle ? { claimedTitle } : {}),
		...(canonicalTitle ? { canonicalTitle } : {}),
		alternateTitles,
		issns,
		...(issnL ? { issnL } : {}),
		...(publisher ? { publisher } : {}),
		...(typeof recordValue(openAlexSource).is_in_doaj === "boolean" ? { isInDoaj: openAlexSource.is_in_doaj } : {}),
		...(typeof recordValue(openAlexSource).is_oa === "boolean" ? { isOa: openAlexSource.is_oa } : {}),
		...(stringValue(recordValue(openAlexSource).type) ? { type: openAlexSource.type } : {}),
		...(activity.worksCount !== undefined ? { worksCount: activity.worksCount } : {}),
		...(numberValue(recordValue(openAlexSource).cited_by_count) !== undefined ? { citedByCount: openAlexSource.cited_by_count } : {}),
		...(activity.lastPublishedYear !== undefined ? { lastPublishedYear: activity.lastPublishedYear } : {}),
		...(stringValue(recordValue(openAlexSource).id) ? { openAlexId: openAlexSource.id } : {}),
		...(stringValue(recordValue(openAlexSource).homepage_url) ? { homepageUrl: openAlexSource.homepage_url } : {}),
		issues,
		sourcesChecked,
		endpoints,
		...(errors.length ? { errors } : {}),
	};
}

/**
 * Tek bir kaynak kaydında ISSN kontrol basamağı, DOI–dergi uyumu ve (isteğe bağlı) çevrimiçi dergi durumunu denetler.
 */
export async function validateEntryJournal(entry, crossrefMessage, options = {}) {
	const rec = recordValue(entry);
	const msg = recordValue(crossrefMessage);
	const rawIssn = stringValue(rec.issn ?? rec.ISSN ?? rec.eissn ?? rec.pissn);
	const claimedVenue = stringValue(rec.venue ?? rec.journal);
	const issues = [];
	const sourcesChecked = [];

	let normalizedIssn;
	let validIssn;
	if (rawIssn) {
		const strictValid = validateIssnChecksum(rawIssn);
		normalizedIssn = normalizeIssn(rawIssn);
		validIssn = strictValid || (normalizedIssn ? validateIssnChecksum(normalizedIssn) : false);
		if (!validIssn) {
			issues.push({
				code: "invalid_issn",
				severity: "error",
				message: `Geçersiz ISSN biçimi veya kontrol basamağı: "${rawIssn}".`,
			});
		}
	}

	const crossrefContainers = [
		...arrayValue(msg["container-title"]).map(stringValue),
		...arrayValue(msg["short-container-title"]).map(stringValue),
	].filter(Boolean);
	const crossrefIssns = arrayValue(msg.ISSN).map(normalizeIssn).filter(Boolean);

	const registryLabel = options.registry === "datacite" ? "DataCite" : options.registry === "openalex" ? "OpenAlex" : "Crossref";
	const rawDoi = stringValue(options.doi ?? rec.doi ?? rec.DOI ?? msg.DOI)?.toLowerCase() ?? "";
	const isArxivPreprintDoi = rawDoi.startsWith("10.48550/arxiv.");

	if (normalizedIssn && validIssn && crossrefIssns.length > 0 && !crossrefIssns.includes(normalizedIssn)) {
		issues.push({
			code: "journal_mismatch",
			severity: "warning",
			message: `Kaynaktaki ISSN (${normalizedIssn}), DOI'nin ${registryLabel} kaydındaki ISSN listesi (${crossrefIssns.join(", ")}) ile uyuşmuyor.`,
		});
	}

	let venueSimilarity;
	if (claimedVenue && crossrefContainers.length > 0) {
		const isArxivContainer = isArxivPreprintDoi && crossrefContainers.every((c) => /^arxiv(?:\b|\s|$)/iu.test(c.trim()));
		const isBilingual = crossrefContainers.some((c) => isLikelyBilingualJournalPair(claimedVenue, c));
		if (isArxivContainer || isBilingual) {
			venueSimilarity = 1;
		} else {
			const cmp = compareJournalNames(claimedVenue, crossrefContainers);
			venueSimilarity = cmp.similarity;
			if (!cmp.matched) {
				issues.push({
					code: "journal_mismatch",
					severity: "warning",
					message: `İddia edilen dergi ("${claimedVenue}") ile DOI'nin ${registryLabel} dergi kaydı ("${crossrefContainers[0]}") uyuşmuyor.`,
				});
			}
		}
	}

	let onlineJournal;
	const runOnline = !options.offlineOnly && Boolean(options.checkJournalStatus) && (validIssn || crossrefIssns[0] || claimedVenue);
	if (runOnline) {
		const lookupIssn = (validIssn ? normalizedIssn : undefined) ?? crossrefIssns[0];
		onlineJournal = await lookupJournalMetadata(
			{ ...(lookupIssn ? { issn: lookupIssn } : {}), ...(claimedVenue ? { claimedTitle: claimedVenue } : {}) },
			options,
		);
		sourcesChecked.push(...onlineJournal.sourcesChecked);
		for (const issue of onlineJournal.issues) {
			if (!issues.some((existing) => existing.code === issue.code)) {
				issues.push(issue);
			}
		}
	}

	return {
		ok: issues.length === 0,
		...(rawIssn ? { rawIssn } : {}),
		...(normalizedIssn ? { issn: normalizedIssn } : {}),
		...(validIssn !== undefined ? { validIssn } : {}),
		...(claimedVenue ? { claimedVenue } : {}),
		...(crossrefContainers[0] ? { crossrefJournal: crossrefContainers[0] } : {}),
		...(crossrefIssns.length ? { crossrefIssns } : {}),
		...(venueSimilarity !== undefined ? { venueSimilarity } : {}),
		...(onlineJournal ? { journalMetadata: onlineJournal } : {}),
		issues,
		sourcesChecked,
	};
}
