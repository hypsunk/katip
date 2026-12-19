// Yazar kimlik çözümleme: ORCID doğrulama (ISO 7064 Mod 11-2), Türkçe duyarlı
// ad/soyad/baş harf eşleştirme ve külliyat düzeyinde kanonik yazar birleştirme.
import { foldTurkish } from "./identity.mjs";

const DIACRITIC_RE = /[çğıİöşüÇĞÖŞÜ\u00C0-\u024F]/u;
const ORG_WORD_RE = /\b(?:university|universitesi|üniversitesi|institute|enstitusu|enstitüsü|consortium|group|organization|organisation|association|committee|foundation|hospital|hastanesi|center|centre|ministry|bakanligi|bakanlığı|society|council|laboratory|laboratuvari|laboratuvarı|collaboration|network|project|initiative|team|study\s+group)\b/iu;
const NEED_COLLAPSE_WS_RE = /[^\S ]| {2}/u;
const WS_MULTI_RE = /\s+/gu;
const WS_SPLIT_RE = /\s+/u;
const PAREN_RE = /\s*\([^)]*\)/gu;
const DOT_COMMA_HYPHEN_RE = /[.,-]+/gu;
const NON_LETTER_RE = /[^\p{L}]/gu;
const NON_ALNUM_RE = /[^\p{L}\p{N}]/gu;
const NON_ALNUM_SPACE_RE = /[^\p{L}\p{N}\s]/gu;
const COMPACT_STRIP_RE = /[\s.,-]/gu;
const UPPER_2_3_RE = /^[\p{Lu}]{2,3}$/u;
const UPPER_1_3_RE = /^[\p{Lu}]{1,3}$/u;
const UPPER_1_RE = /^\p{Lu}$/u;
const TR_UPPER_HINT_RE = /[ĞŞÇ]/u;
const CVC_TR_RE = /^[^AEIİOÖUÜ][AEIİOÖUÜ][^AEIİOÖUÜ]$/u;
const CVV_TR_RE = /^[^AEIİOÖUÜ][AEIİOÖUÜ]{2}$/u;
const DOT_RE = /\./gu;
const PARSE_CACHE_LIMIT = 4096;
const parsedNameCache = new Map();
const parsedCandidatesCache = new Map();
const AMBIGUOUS_MATCH = Symbol("ambiguous");

function cleanStr(value) {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (trimmed.length === 0) return undefined;
	return NEED_COLLAPSE_WS_RE.test(trimmed) ? trimmed.replace(WS_MULTI_RE, " ") : trimmed;
}

function asObj(value) {
	return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

/** ISO 7064 Mod 11-2 sağlama toplamı ile ORCID doğrular ve `0000-0000-0000-000X` biçimine getirir. */
export function normalizeOrcid(value) {
	const raw = cleanStr(value);
	if (!raw) return undefined;
	const stripped = raw
		.replace(/^(?:https?:\/\/)?(?:www\.|sandbox\.)?orcid\.org\//iu, "")
		.replace(/^orcid:\s*/iu, "")
		.replace(/\/+$/u, "")
		.trim();
	const compact = stripped.replace(/-/gu, "").toUpperCase();
	if (!/^\d{15}[\dX]$/u.test(compact)) return undefined;
	// Eğer tire içeriyorsa yalnızca standart 4-4-4-4 biçimini kabul et.
	if (stripped.includes("-") && !/^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/iu.test(stripped)) {
		return undefined;
	}
	let total = 0;
	for (let i = 0; i < 15; i += 1) {
		total = (total + (compact.charCodeAt(i) - 48)) * 2;
	}
	const remainder = total % 11;
	const result = (12 - remainder) % 11;
	const expected = result === 10 ? "X" : String(result);
	if (compact[15] !== expected) return undefined;
	return `${compact.slice(0, 4)}-${compact.slice(4, 8)}-${compact.slice(8, 12)}-${compact.slice(12, 16)}`;
}

function stripParenthetical(name) {
	if (!name.includes("(")) return name;
	return name.replace(PAREN_RE, " ").replace(WS_MULTI_RE, " ").trim();
}

function isOrganizationName(name) {
	return ORG_WORD_RE.test(foldTurkish(name));
}

function splitGivenTokens(rawGiven) {
	const tokens = [];
	const cleaned = rawGiven.replace(DOT_COMMA_HYPHEN_RE, " ").trim();
	if (!cleaned) return tokens;
	const parts = cleaned.split(WS_SPLIT_RE);
	for (let i = 0; i < parts.length; i += 1) {
		const part = parts[i];
		if (!part) continue;
		// Bitişik baş harfler: "JP", "AB", "ÖA" (tamamı büyük harf, 2-3 karakter)
		if (UPPER_2_3_RE.test(part)) {
			for (const ch of part) {
				const folded = foldTurkish(ch).replace(NON_LETTER_RE, "");
				if (folded) tokens.push(folded);
			}
			continue;
		}
		const folded = foldTurkish(part).replace(NON_LETTER_RE, "");
		if (folded) tokens.push(folded);
	}
	return tokens;
}

function countFullGiven(givenTokens) {
	let count = 0;
	for (let i = 0; i < givenTokens.length; i += 1) {
		if (givenTokens[i].length >= 2) count += 1;
	}
	return count;
}

function parseAuthorNameUncached(cleaned) {
	const base = stripParenthetical(cleaned);
	if (!base) return null;
	if (isOrganizationName(base)) {
		return { raw: cleaned, family: foldTurkish(base).replace(NON_ALNUM_SPACE_RE, " ").replace(WS_MULTI_RE, " ").trim(), givenTokens: [], isOrg: true, isCommaFormat: false, fullGivenCount: 0 };
	}

	const commaIdx = base.indexOf(",");
	if (commaIdx > 0) {
		const family = foldTurkish(base.slice(0, commaIdx).trim()).replace(NON_ALNUM_RE, "");
		const givenTokens = splitGivenTokens(base.slice(commaIdx + 1).trim());
		if (family) return { raw: cleaned, family, givenTokens, isOrg: false, isCommaFormat: true, fullGivenCount: countFullGiven(givenTokens) };
	}

	const rawTokens = base.split(WS_SPLIT_RE);
	if (rawTokens.length === 1) {
		const single = foldTurkish(rawTokens[0]).replace(NON_ALNUM_RE, "");
		return single ? { raw: cleaned, family: single, givenTokens: [], isOrg: false, isCommaFormat: false, fullGivenCount: 0 } : null;
	}

	const lastRaw = rawTokens[rawTokens.length - 1];
	const firstRaw = rawTokens[0];
	// PubMed / Europe PMC biçimi: "Gupta A", "Lugo JP", "Yuenyongviwat V", "Yılmaz Ö"
	const lastNoDots = lastRaw.includes(".") ? lastRaw.replace(DOT_RE, "") : lastRaw;
	const firstNoDots = firstRaw.includes(".") ? firstRaw.replace(DOT_RE, "") : firstRaw;
	const looksLikeUpperSurname =
		lastNoDots.length === 3 &&
		!lastRaw.includes(".") &&
		(TR_UPPER_HINT_RE.test(lastNoDots) || CVC_TR_RE.test(lastNoDots) || CVV_TR_RE.test(lastNoDots));
	if (
		rawTokens.length === 2 &&
		firstNoDots.length >= 2 &&
		!firstRaw.endsWith(".") &&
		UPPER_1_3_RE.test(lastNoDots) &&
		!UPPER_1_RE.test(firstNoDots) &&
		!looksLikeUpperSurname
	) {
		const family = foldTurkish(firstRaw).replace(NON_ALNUM_RE, "");
		const givenTokens = splitGivenTokens(lastRaw);
		if (family) return { raw: cleaned, family, givenTokens, isOrg: false, isCommaFormat: false, fullGivenCount: countFullGiven(givenTokens) };
	}

	const family = foldTurkish(lastRaw).replace(NON_ALNUM_RE, "");
	const givenTokens = splitGivenTokens(rawTokens.length === 2 ? firstRaw : rawTokens.slice(0, -1).join(" "));
	return family ? { raw: cleaned, family, givenTokens, isOrg: false, isCommaFormat: false, fullGivenCount: countFullGiven(givenTokens) } : null;
}

function parseAuthorNameCached(name) {
	const cleaned = cleanStr(name);
	if (!cleaned) return null;
	const hit = parsedNameCache.get(cleaned);
	if (hit !== undefined) return hit;
	const parsed = parseAuthorNameUncached(cleaned);
	if (parsedNameCache.size >= PARSE_CACHE_LIMIT) parsedNameCache.clear();
	parsedNameCache.set(cleaned, parsed);
	return parsed;
}

/**
 * Yazar adını `{ family, givenTokens, raw, isOrg, isCommaFormat, fullGivenCount }` yapısına ayrıştırır.
 * Desteklenen biçimler: `"Oğuzhan Yüksel"`, `"O. Yüksel"`, `"Yüksel, O."`,
 * `"Yüksel, Oğuzhan"`, `"A. B. Demir"`, `"Gupta A"`, `"Lugo JP"`.
 */
export function parseAuthorName(name) {
	const parsed = parseAuthorNameCached(name);
	return parsed ? { ...parsed, givenTokens: [...parsed.givenTokens] } : null;
}

function givenTokensCompatible(tokensA, tokensB) {
	if (tokensA.length === 0 || tokensB.length === 0) return false;
	const minLen = Math.min(tokensA.length, tokensB.length);
	for (let i = 0; i < minLen; i += 1) {
		const a = tokensA[i];
		const b = tokensB[i];
		if (a === b) continue;
		if (a.length === 1 && b.startsWith(a)) continue;
		if (b.length === 1 && a.startsWith(b)) continue;
		return false;
	}
	return true;
}

function parsedNamesMatch(parsedA, parsedB, allowSurnameOnly) {
	if (!parsedA || !parsedB) return false;
	if (parsedA.isOrg || parsedB.isOrg) {
		return parsedA.isOrg === parsedB.isOrg && parsedA.family === parsedB.family;
	}
	if (parsedA.family !== parsedB.family) return false;
	if (parsedA.givenTokens.length === 0 && parsedB.givenTokens.length === 0) {
		return true;
	}
	if (parsedA.givenTokens.length === 0 || parsedB.givenTokens.length === 0) {
		return Boolean(allowSurnameOnly);
	}
	return givenTokensCompatible(parsedA.givenTokens, parsedB.givenTokens);
}

function extractOrcidFromObject(obj) {
	const direct =
		normalizeOrcid(obj.orcid) ??
		normalizeOrcid(obj.ORCID) ??
		normalizeOrcid(obj.orcidId) ??
		normalizeOrcid(obj.orcid_id) ??
		normalizeOrcid(asObj(obj.author).orcid) ??
		normalizeOrcid(asObj(obj.author).ORCID);
	if (direct) return direct;

	const authorId = asObj(obj.authorId);
	if (String(authorId.type ?? "").toUpperCase() === "ORCID") {
		const fromId = normalizeOrcid(authorId.value);
		if (fromId) return fromId;
	}
	if (Array.isArray(obj.nameIdentifiers)) {
		for (const ident of obj.nameIdentifiers) {
			const rec = asObj(ident);
			const scheme = String(rec.nameIdentifierScheme ?? rec.scheme ?? "").toUpperCase();
			if (!scheme || scheme === "ORCID") {
				const found = normalizeOrcid(rec.nameIdentifier ?? rec.value ?? rec.id);
				if (found) return found;
			}
		}
	}
	return undefined;
}

function normalizeProfileCandidate(input) {
	if (typeof input === "string") {
		const name = cleanStr(input);
		return name ? { canonicalName: name, aliases: [] } : null;
	}
	if (!input || typeof input !== "object" || Array.isArray(input)) return null;
	const obj = input;
	const orcid = extractOrcidFromObject(obj);
	const aliases = [];
	const pushAlias = (value) => {
		const cleaned = cleanStr(value);
		if (cleaned && !aliases.includes(cleaned)) aliases.push(cleaned);
	};

	// Canonical / display name adaylarını topla
	const nestedAuthor = asObj(obj.author);
	const given = cleanStr(obj.given) ?? cleanStr(obj.givenName) ?? cleanStr(obj.firstName);
	const family = cleanStr(obj.family) ?? cleanStr(obj.familyName) ?? cleanStr(obj.lastName);
	const givenFamily = given && family ? `${given} ${family}` : undefined;

	pushAlias(obj.canonicalName);
	pushAlias(givenFamily);
	pushAlias(obj.literal);
	pushAlias(obj.fullName);
	pushAlias(obj.name);
	pushAlias(obj.display_name);
	pushAlias(obj.inPublicationName);
	pushAlias(nestedAuthor.display_name);
	pushAlias(nestedAuthor.name);
	pushAlias(obj.raw_author_name);
	if (!givenFamily) {
		pushAlias(family ?? given);
	}
	if (Array.isArray(obj.aliases)) {
		for (const alias of obj.aliases) pushAlias(alias);
	}

	if (aliases.length === 0) return null;
	const canonicalName = pickBestCanonicalName(aliases);
	const restAliases = aliases.filter((a) => a !== canonicalName);
	return {
		canonicalName,
		...(orcid ? { orcid } : {}),
		aliases: restAliases,
	};
}

function nameQualityScore(name) {
	const parsed = parseAuthorNameCached(name);
	const hasDiacritics = DIACRITIC_RE.test(name) ? 1 : 0;
	const compactLen = name.replace(COMPACT_STRIP_RE, "").length;
	if (!parsed) return [0, 0, hasDiacritics, compactLen];
	const nonComma = parsed.isCommaFormat ? 0 : 1;
	const givenCount = parsed.givenTokens.length;
	return [parsed.fullGivenCount, nonComma, hasDiacritics, givenCount, compactLen];
}

function compareScores(a, b) {
	const len = Math.max(a.length, b.length);
	for (let i = 0; i < len; i += 1) {
		const diff = (a[i] ?? 0) - (b[i] ?? 0);
		if (diff !== 0) return diff;
	}
	return 0;
}

/** Aday adlar içinden en tam, Türkçe/aksan koruyan kanonik adı seçer. */
export function pickBestCanonicalName(candidates) {
	let best = null;
	let bestScore = null;
	for (const raw of candidates) {
		const name = cleanStr(raw);
		if (!name) continue;
		const score = nameQualityScore(name);
		if (!best || compareScores(score, bestScore) > 0) {
			best = name;
			bestScore = score;
		}
	}
	return best ?? "";
}

/**
 * İki yazar temsilinin aynı kişiye ait olup olmadığını denetler.
 * Önce geçerli ORCID eşleşmesine bakar (ikisi de ORCID taşıyorsa kesin karar verir);
 * aksi halde `foldTurkish` tabanlı soyad + ad/baş harf uyumluluğunu kontrol eder.
 */
function parseAuthorCandidates(name) {
	const cleaned = cleanStr(name);
	if (!cleaned) return [];
	const hit = parsedCandidatesCache.get(cleaned);
	if (hit !== undefined) return hit;
	const primary = parseAuthorNameCached(cleaned);
	if (!primary) {
		if (parsedCandidatesCache.size >= PARSE_CACHE_LIMIT) parsedCandidatesCache.clear();
		parsedCandidatesCache.set(cleaned, []);
		return [];
	}
	const out = [primary];
	if (!primary.isOrg && !primary.isCommaFormat) {
		const base = stripParenthetical(cleaned);
		const parts = base.split(WS_SPLIT_RE);
		if (parts.length === 2) {
			const [firstRaw, lastRaw] = parts;
			if (
				!firstRaw.endsWith(".") &&
				!lastRaw.includes(".") &&
				firstRaw.length >= 2 &&
				UPPER_2_3_RE.test(lastRaw) &&
				!(primary.fullGivenCount > 0 && TR_UPPER_HINT_RE.test(lastRaw))
			) {
				const altFamily =
					primary.fullGivenCount > 0
						? foldTurkish(firstRaw).replace(NON_ALNUM_RE, "")
						: foldTurkish(lastRaw).replace(NON_ALNUM_RE, "");
				const altGiven = primary.fullGivenCount > 0 ? splitGivenTokens(lastRaw) : splitGivenTokens(firstRaw);
				if (altFamily && altFamily !== primary.family) {
					out.push({
						raw: primary.raw,
						family: altFamily,
						givenTokens: altGiven,
						isOrg: false,
						isCommaFormat: false,
						fullGivenCount: countFullGiven(altGiven),
						isAlt: true,
					});
				}
			}
		}
	}
	if (parsedCandidatesCache.size >= PARSE_CACHE_LIMIT) parsedCandidatesCache.clear();
	parsedCandidatesCache.set(cleaned, out);
	return out;
}

function candidateListsMatch(candsA, candsB, allowSurnameOnly) {
	for (let i = 0; i < candsA.length; i += 1) {
		const parsedA = candsA[i];
		for (let j = 0; j < candsB.length; j += 1) {
			const parsedB = candsB[j];
			if ((parsedA.isAlt && parsedB.fullGivenCount === 0) || (parsedB.isAlt && parsedA.fullGivenCount === 0)) continue;
			if (parsedA.isAlt && parsedA.fullGivenCount === 0 && parsedB.givenTokens.length < parsedA.givenTokens.length) continue;
			if (parsedB.isAlt && parsedB.fullGivenCount === 0 && parsedA.givenTokens.length < parsedB.givenTokens.length) continue;
			if (parsedNamesMatch(parsedA, parsedB, allowSurnameOnly)) return true;
		}
	}
	return false;
}

function isSubsumedInitialCandidate(cand, cands) {
	if (cand.isOrg || cand.givenTokens.length === 0 || cand.fullGivenCount > 0) return false;
	for (let i = 0; i < cands.length; i += 1) {
		const other = cands[i];
		if (other === cand || other.isOrg || other.isAlt || other.fullGivenCount === 0) continue;
		if (parsedNamesMatch(cand, other, false)) return true;
	}
	return false;
}

function pruneSubsumedInitialCandidates(cands) {
	let hasFull = false;
	let hasInitialOnly = false;
	for (let i = 0; i < cands.length; i += 1) {
		const c = cands[i];
		if (c.isOrg) continue;
		if (c.fullGivenCount > 0) hasFull = true;
		else if (c.givenTokens.length > 0) hasInitialOnly = true;
		if (hasFull && hasInitialOnly) break;
	}
	if (!hasFull || !hasInitialOnly) return cands;
	return cands.filter((cand) => !isSubsumedInitialCandidate(cand, cands));
}

function collectProfileCandidates(profile) {
	const primary = parseAuthorCandidates(profile.canonicalName);
	if (profile.aliases.length === 0) return primary;
	const out = [...primary];
	for (let i = 0; i < profile.aliases.length; i += 1) {
		const aliasCands = parseAuthorCandidates(profile.aliases[i]);
		for (let j = 0; j < aliasCands.length; j += 1) out.push(aliasCands[j]);
	}
	return pruneSubsumedInitialCandidates(out);
}

function profilesMatch(profA, profB, allowSurnameOnly) {
	if (profA.orcid && profB.orcid) {
		return profA.orcid === profB.orcid;
	}
	const candsA = collectProfileCandidates(profA);
	if (candsA.length === 0) return false;
	const candsB = collectProfileCandidates(profB);
	if (candsB.length === 0) return false;
	return candidateListsMatch(candsA, candsB, allowSurnameOnly);
}

export function authorsMatch(a, b, options = {}) {
	const profA = normalizeProfileCandidate(a);
	const profB = normalizeProfileCandidate(b);
	if (!profA || !profB) return false;
	return profilesMatch(profA, profB, Boolean(options.allowSurnameOnly));
}

function mergeTwoProfiles(target, incoming) {
	const sameCanon = incoming.canonicalName === target.canonicalName;
	if (sameCanon && incoming.aliases.length === 0 && (!incoming.orcid || target.orcid)) {
		return target;
	}
	const uniqueNames = [];
	const pushUnique = (n) => {
		const c = cleanStr(n);
		if (c && !uniqueNames.includes(c)) uniqueNames.push(c);
	};
	pushUnique(target.canonicalName);
	for (let i = 0; i < target.aliases.length; i += 1) pushUnique(target.aliases[i]);
	const beforeCount = uniqueNames.length;
	pushUnique(incoming.canonicalName);
	for (let i = 0; i < incoming.aliases.length; i += 1) pushUnique(incoming.aliases[i]);
	if (uniqueNames.length === beforeCount && (!incoming.orcid || target.orcid)) {
		return target;
	}
	const canonicalName = pickBestCanonicalName(uniqueNames);
	const orcid = target.orcid ?? incoming.orcid;
	return {
		canonicalName,
		...(orcid ? { orcid } : {}),
		aliases: uniqueNames.filter((n) => n !== canonicalName),
	};
}

function pushOrMergeProfile(list, candidate) {
	if (!candidate) return;
	for (let i = 0; i < list.length; i += 1) {
		if (profilesMatch(list[i], candidate, false)) {
			list[i] = mergeTwoProfiles(list[i], candidate);
			return;
		}
	}
	list.push(candidate);
}

/**
 * Ham adaptör satırından (Crossref `author`, OpenAlex `authorships`, Europe PMC `authorList`,
 * DataCite `creators`, OSF `contributors`, mevcut `authorProfiles` veya düz `authors`)
 * standart `{ canonicalName, orcid?, aliases }[]` profil listesi çıkarır.
 */
export function extractAuthorProfiles(row) {
	const src = asObj(row);
	const profiles = [];

	const ingestArray = (arr) => {
		if (!Array.isArray(arr)) return;
		for (const entry of arr) {
			const prof = normalizeProfileCandidate(entry);
			if (prof) pushOrMergeProfile(profiles, prof);
		}
	};

	ingestArray(src.authorProfiles);
	if (Array.isArray(src.authorships)) ingestArray(src.authorships);
	if (Array.isArray(src.author)) ingestArray(src.author);
	if (Array.isArray(src.creators)) ingestArray(src.creators);
	if (src.authorList) {
		const epmcList = Array.isArray(src.authorList) ? src.authorList : asObj(src.authorList).author;
		ingestArray(epmcList);
	}
	if (Array.isArray(src.contributors)) {
		for (const contrib of src.contributors) {
			const obj = asObj(contrib);
			const userAttrs = asObj(asObj(asObj(obj.embeds).users).data).attributes ?? asObj(obj.attributes);
			const candidate = normalizeProfileCandidate({
				name: obj.name ?? userAttrs.full_name ?? userAttrs.name,
				given: userAttrs.given_name,
				family: userAttrs.family_name,
				orcid: obj.orcid ?? userAttrs.orcid ?? asObj(userAttrs.social).orcid,
			});
			if (candidate) pushOrMergeProfile(profiles, candidate);
		}
	}
	if (Array.isArray(src.authors)) {
		ingestArray(src.authors);
	} else if (typeof src.authors === "string") {
		for (const part of src.authors.split(/[,;]/u)) {
			const prof = normalizeProfileCandidate(part);
			if (prof) pushOrMergeProfile(profiles, prof);
		}
	}

	if (profiles.length === 0) {
		const single =
			cleanStr(src.authorString) ??
			(typeof src.author === "string" ? cleanStr(src.author) : undefined) ??
			cleanStr(src.firstAuthor) ??
			cleanStr(src.first_author);
		if (single) {
			for (const part of single.split(/[,;]/u)) {
				const prof = normalizeProfileCandidate(part);
				if (prof) pushOrMergeProfile(profiles, prof);
			}
		}
	}
	if (profiles.length === 0) {
		const sponsor = cleanStr(asObj(src.leadSponsor).name) ?? cleanStr(asObj(src.organization).fullName);
		if (sponsor) profiles.push({ canonicalName: sponsor, aliases: [] });
	}

	return profiles.slice(0, 24);
}

/**
 * Birden fazla yazar listesi veya profilini tekilleştirip birleştirir;
 * her yazar için en tam kanonik adı, ORCID'yi ve tüm takma adları (`aliases`) toplar.
 */
export function unifyAuthors(authorListsOrProfiles) {
	const items = [];
	const collect = (input) => {
		if (!input) return;
		if (Array.isArray(input)) {
			for (const entry of input) {
				if (Array.isArray(entry)) {
					collect(entry);
				} else {
					const prof = normalizeProfileCandidate(entry);
					if (prof) items.push(prof);
				}
			}
			return;
		}
		if (typeof input === "object" && (input.authors || input.authorProfiles || input.authorships || input.author || input.creators || input.authorList)) {
			items.push(...extractAuthorProfiles(input));
			return;
		}
		const prof = normalizeProfileCandidate(input);
		if (prof) items.push(prof);
	};

	collect(authorListsOrProfiles);
	const merged = [];
	for (const item of items) {
		pushOrMergeProfile(merged, item);
	}
	return {
		authors: merged.map((p) => p.canonicalName),
		authorProfiles: merged,
	};
}

function isInitialOnlyProfile(profile) {
	const parsed = parseAuthorNameCached(profile.canonicalName);
	if (!parsed || parsed.isOrg) return false;
	return parsed.givenTokens.length > 0 && parsed.fullGivenCount === 0;
}

function collectUniqueFamilies(cands) {
	if (cands.length === 0) return [];
	if (cands.length === 1) return [cands[0].family];
	const families = [cands[0].family];
	for (let i = 1; i < cands.length; i += 1) {
		const fam = cands[i].family;
		if (!families.includes(fam)) families.push(fam);
	}
	return families;
}

function indexClusterFamilies(byFamily, cluster, families) {
	for (let i = 0; i < families.length; i += 1) {
		const fam = families[i];
		if (cluster.familySet.has(fam)) continue;
		cluster.familySet.add(fam);
		let bucket = byFamily.get(fam);
		if (!bucket) {
			bucket = [];
			byFamily.set(fam, bucket);
		}
		bucket.push(cluster);
	}
}

function findClusterMatch(byFamily, profEntry) {
	const { families, cands } = profEntry;
	let firstMatch = null;
	for (let i = 0; i < families.length; i += 1) {
		const bucket = byFamily.get(families[i]);
		if (!bucket) continue;
		for (let j = 0; j < bucket.length; j += 1) {
			const cluster = bucket[j];
			if (cluster === firstMatch) continue;
			if (candidateListsMatch(cluster.cands, cands, false)) {
				if (firstMatch === null) {
					firstMatch = cluster;
				} else {
					return AMBIGUOUS_MATCH;
				}
			}
		}
	}
	return firstMatch;
}

/**
 * Külliyat (kayıt dizisi) genelinde yazar adlarını ve ORCID profillerini birleştirir.
 * - Aynı geçerli ORCID'ye sahip tüm yazarlar en tam kanonik ada birleştirilir.
 * - Baş harfli yazar (`"O. Yüksel"`, `"Yüksel, O."`), külliyatta YALNIZCA TEK bir tam ad
 *   kümesiyle çelişkisiz eşleşiyorsa (`"Oğuzhan Yüksel"`) o kanonik ada yükseltilir;
 *   birden fazla çelişen tam ad varsa (örn. `"Oğuzhan Yüksel"` + `"Osman Yüksel"`)
 *   belirsiz bırakılır ve yanlış birleştirme yapılmaz.
 */
export function canonicalizeCorpusAuthors(records) {
	if (!Array.isArray(records) || records.length === 0) return Array.isArray(records) ? [...records] : [];

	const perRecordEntries = records.map((rec) =>
		extractAuthorProfiles(rec).map((prof) => {
			const cands = collectProfileCandidates(prof);
			return {
				prof,
				cands,
				families: collectUniqueFamilies(cands),
				isInitialOnly: isInitialOnlyProfile(prof),
			};
		}),
	);

	// Aşama 1: ORCID ve tam ad kümelerini oluştur.
	const fullByFamily = new Map();
	const orcidToCluster = new Map();

	const createCluster = (entry, byFamily, includeOrcid) => {
		const cluster = {
			canonicalName: entry.prof.canonicalName,
			...(includeOrcid && entry.prof.orcid ? { orcid: entry.prof.orcid } : {}),
			aliases: [...entry.prof.aliases],
			cands: [...entry.cands],
			nameSet: new Set([entry.prof.canonicalName, ...entry.prof.aliases]),
			familySet: new Set(),
		};
		indexClusterFamilies(byFamily, cluster, entry.families);
		return cluster;
	};

	const appendNameCands = (cluster, name) => {
		if (cluster.nameSet.has(name)) return;
		cluster.nameSet.add(name);
		for (const c of parseAuthorCandidates(name)) cluster.cands.push(c);
	};
	const addToCluster = (cluster, entry, byFamily) => {
		const { prof } = entry;
		if (cluster.nameSet.has(prof.canonicalName) && prof.aliases.every((a) => cluster.nameSet.has(a))) {
			if (!cluster.orcid && prof.orcid) cluster.orcid = prof.orcid;
			return;
		}
		const updated = mergeTwoProfiles(cluster, prof);
		cluster.canonicalName = updated.canonicalName;
		cluster.orcid = updated.orcid;
		cluster.aliases = updated.aliases;
		appendNameCands(cluster, prof.canonicalName);
		for (const alias of prof.aliases) appendNameCands(cluster, alias);
		cluster.cands = pruneSubsumedInitialCandidates(cluster.cands);
		indexClusterFamilies(byFamily, cluster, entry.families);
	};

	for (const entries of perRecordEntries) {
		for (const entry of entries) {
			if (!entry.prof.orcid) continue;
			const existing = orcidToCluster.get(entry.prof.orcid);
			if (existing) addToCluster(existing, entry, fullByFamily);
			else orcidToCluster.set(entry.prof.orcid, createCluster(entry, fullByFamily, true));
		}
	}
	for (const entries of perRecordEntries) {
		for (const entry of entries) {
			if (entry.prof.orcid || entry.isInitialOnly) continue;
			const match = findClusterMatch(fullByFamily, entry);
			if (match === null) createCluster(entry, fullByFamily, false);
			else if (match !== AMBIGUOUS_MATCH) addToCluster(match, entry, fullByFamily);
		}
	}
	const initByFamily = new Map();
	for (const entries of perRecordEntries) {
		for (const entry of entries) {
			if (entry.prof.orcid || !entry.isInitialOnly) continue;
			const match = findClusterMatch(fullByFamily, entry);
			if (match === null) {
				const initMatch = findClusterMatch(initByFamily, entry);
				if (initMatch === null) createCluster(entry, initByFamily, false);
				else if (initMatch !== AMBIGUOUS_MATCH) addToCluster(initMatch, entry, initByFamily);
			} else if (match !== AMBIGUOUS_MATCH) {
				addToCluster(match, entry, fullByFamily);
			}
		}
	}

	const resolveProfile = (entry) => {
		const { prof } = entry;
		const buildResolved = (hit, includeOrcid) => {
			const aliases = new Set(hit.aliases);
			for (let i = 0; i < prof.aliases.length; i += 1) aliases.add(prof.aliases[i]);
			if (prof.canonicalName !== hit.canonicalName) aliases.add(prof.canonicalName);
			aliases.delete(hit.canonicalName);
			return {
				canonicalName: hit.canonicalName,
				...(includeOrcid && hit.orcid ? { orcid: hit.orcid } : {}),
				aliases: [...aliases],
			};
		};
		if (prof.orcid) {
			const hit = orcidToCluster.get(prof.orcid);
			if (hit) return buildResolved(hit, true);
		}
		const fullMatch = findClusterMatch(fullByFamily, entry);
		if (fullMatch !== null && fullMatch !== AMBIGUOUS_MATCH) {
			return buildResolved(fullMatch, true);
		}
		if (fullMatch === null && entry.isInitialOnly) {
			const initMatch = findClusterMatch(initByFamily, entry);
			if (initMatch !== null && initMatch !== AMBIGUOUS_MATCH) {
				return buildResolved(initMatch, false);
			}
		}
		return {
			canonicalName: prof.canonicalName,
			...(prof.orcid ? { orcid: prof.orcid } : {}),
			aliases: [...prof.aliases],
		};
	};

	return records.map((rec, index) => {
		if (!rec || typeof rec !== "object") return rec;
		const entries = perRecordEntries[index];
		if (entries.length === 0) return rec;
		const resolved = [];
		for (let i = 0; i < entries.length; i += 1) {
			pushOrMergeProfile(resolved, resolveProfile(entries[i]));
		}
		return {
			...rec,
			authors: resolved.map((p) => p.canonicalName),
			authorProfiles: resolved,
		};
	});
}
