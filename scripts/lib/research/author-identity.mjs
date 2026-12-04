// Yazar kimlik çözümleme: ORCID doğrulama (ISO 7064 Mod 11-2), Türkçe duyarlı
// ad/soyad/baş harf eşleştirme ve külliyat düzeyinde kanonik yazar birleştirme.
import { foldTurkish } from "./identity.mjs";

const DIACRITIC_RE = /[çğıİöşüÇĞÖŞÜ\u00C0-\u024F]/u;
const ORG_WORD_RE = /\b(?:university|universitesi|üniversitesi|institute|enstitusu|enstitüsü|consortium|group|organization|organisation|association|committee|foundation|hospital|hastanesi|center|centre|ministry|bakanligi|bakanlığı|society|council|laboratory|laboratuvari|laboratuvarı|collaboration|network|project|initiative|team|study\s+group)\b/iu;

function cleanStr(value) {
	if (typeof value !== "string") return undefined;
	const trimmed = value.replace(/\s+/gu, " ").trim();
	return trimmed.length > 0 ? trimmed : undefined;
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
	return name.replace(/\s*\([^)]*\)/gu, " ").replace(/\s+/gu, " ").trim();
}

function isOrganizationName(name) {
	return ORG_WORD_RE.test(foldTurkish(name));
}

function splitGivenTokens(rawGiven) {
	const tokens = [];
	const parts = rawGiven
		.replace(/[.,]+/gu, " ")
		.replace(/-/gu, " ")
		.trim()
		.split(/\s+/u)
		.filter(Boolean);
	for (const part of parts) {
		// Bitişik baş harfler: "JP", "AB", "ÖA" (tamamı büyük harf, 2-3 karakter)
		if (/^[\p{Lu}]{2,3}$/u.test(part)) {
			for (const ch of [...part]) {
				const folded = foldTurkish(ch).replace(/[^\p{L}]/gu, "");
				if (folded) tokens.push(folded);
			}
			continue;
		}
		const folded = foldTurkish(part).replace(/[^\p{L}]/gu, "");
		if (folded) tokens.push(folded);
	}
	return tokens;
}

/**
 * Yazar adını `{ family, givenTokens, raw, isOrg, isCommaFormat, fullGivenCount }` yapısına ayrıştırır.
 * Desteklenen biçimler: `"Oğuzhan Yüksel"`, `"O. Yüksel"`, `"Yüksel, O."`,
 * `"Yüksel, Oğuzhan"`, `"A. B. Demir"`, `"Gupta A"`, `"Lugo JP"`.
 */
export function parseAuthorName(name) {
	const cleaned = cleanStr(name);
	if (!cleaned) return null;
	const base = stripParenthetical(cleaned);
	if (!base) return null;
	const isOrg = isOrganizationName(base);
	if (isOrg) {
		return {
			raw: cleaned,
			family: foldTurkish(base).replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/gu, " ").trim(),
			givenTokens: [],
			isOrg: true,
			isCommaFormat: false,
			fullGivenCount: 0,
		};
	}

	const commaIdx = base.indexOf(",");
	if (commaIdx > 0) {
		const left = base.slice(0, commaIdx).trim();
		const right = base.slice(commaIdx + 1).trim();
		const family = foldTurkish(left).replace(/[^\p{L}\p{N}]/gu, "");
		const givenTokens = splitGivenTokens(right);
		if (family) {
			return {
				raw: cleaned,
				family,
				givenTokens,
				isOrg: false,
				isCommaFormat: true,
				fullGivenCount: givenTokens.filter((t) => t.length >= 2).length,
			};
		}
	}

	const rawTokens = base.split(/\s+/u).filter(Boolean);
	if (rawTokens.length === 1) {
		const single = foldTurkish(rawTokens[0]).replace(/[^\p{L}\p{N}]/gu, "");
		if (!single) return null;
		return {
			raw: cleaned,
			family: single,
			givenTokens: [],
			isOrg: false,
			isCommaFormat: false,
			fullGivenCount: 0,
		};
	}

	const lastRaw = rawTokens[rawTokens.length - 1];
	const firstRaw = rawTokens[0];
	// PubMed / Europe PMC biçimi: "Gupta A", "Lugo JP", "Yuenyongviwat V", "Yılmaz Ö"
	const lastNoDots = lastRaw.replace(/\./gu, "");
	const firstNoDots = firstRaw.replace(/\./gu, "");
	const looksLikeUpperSurname =
		lastNoDots.length === 3 &&
		!lastRaw.includes(".") &&
		(/[ĞŞÇ]/u.test(lastNoDots) || /^[^AEIİOÖUÜ][AEIİOÖUÜ][^AEIİOÖUÜ]$/u.test(lastNoDots) || /^[^AEIİOÖUÜ][AEIİOÖUÜ]{2}$/u.test(lastNoDots));
	const lastIsTrailingInitials =
		rawTokens.length === 2 &&
		firstNoDots.length >= 2 &&
		!firstRaw.endsWith(".") &&
		/^[\p{Lu}]{1,3}$/u.test(lastNoDots) &&
		!/^\p{Lu}$/u.test(firstNoDots) &&
		!looksLikeUpperSurname;

	if (lastIsTrailingInitials) {
		const family = foldTurkish(firstRaw).replace(/[^\p{L}\p{N}]/gu, "");
		const givenTokens = splitGivenTokens(lastRaw);
		if (family) {
			return {
				raw: cleaned,
				family,
				givenTokens,
				isOrg: false,
				isCommaFormat: false,
				fullGivenCount: givenTokens.filter((t) => t.length >= 2).length,
			};
		}
	}

	const family = foldTurkish(lastRaw).replace(/[^\p{L}\p{N}]/gu, "");
	const givenTokens = splitGivenTokens(rawTokens.slice(0, -1).join(" "));
	if (!family) return null;
	return {
		raw: cleaned,
		family,
		givenTokens,
		isOrg: false,
		isCommaFormat: false,
		fullGivenCount: givenTokens.filter((t) => t.length >= 2).length,
	};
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
	const parsed = parseAuthorName(name);
	const hasDiacritics = DIACRITIC_RE.test(name) ? 1 : 0;
	const compactLen = name.replace(/[\s.,-]/gu, "").length;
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
	const primary = parseAuthorName(name);
	if (!primary) return [];
	const out = [primary];
	if (primary.isOrg || primary.isCommaFormat) return out;
	const base = stripParenthetical(cleanStr(name) ?? "");
	const parts = base.split(/\s+/u).filter(Boolean);
	if (parts.length !== 2) return out;
	const [firstRaw, lastRaw] = parts;
	if (firstRaw.endsWith(".") || lastRaw.includes(".") || firstRaw.length < 2 || !/^[\p{Lu}]{2,3}$/u.test(lastRaw)) return out;
	if (primary.fullGivenCount > 0 && /[ĞŞÇ]/u.test(lastRaw)) return out;
	const altFamily = primary.fullGivenCount > 0 ? foldTurkish(firstRaw).replace(/[^\p{L}\p{N}]/gu, "") : foldTurkish(lastRaw).replace(/[^\p{L}\p{N}]/gu, "");
	const altGiven = primary.fullGivenCount > 0 ? splitGivenTokens(lastRaw) : splitGivenTokens(firstRaw);
	if (altFamily && altFamily !== primary.family) {
		out.push({ raw: primary.raw, family: altFamily, givenTokens: altGiven, isOrg: false, isCommaFormat: false, fullGivenCount: altGiven.filter((t) => t.length >= 2).length, isAlt: true });
	}
	return out;
}

export function authorsMatch(a, b, options = {}) {
	const profA = normalizeProfileCandidate(a);
	const profB = normalizeProfileCandidate(b);
	if (!profA || !profB) return false;
	if (profA.orcid && profB.orcid) {
		return profA.orcid === profB.orcid;
	}
	const namesA = [profA.canonicalName, ...profA.aliases];
	const namesB = [profB.canonicalName, ...profB.aliases];
	for (const nameA of namesA) {
		const candsA = parseAuthorCandidates(nameA);
		for (const parsedA of candsA) {
			for (const nameB of namesB) {
				for (const parsedB of parseAuthorCandidates(nameB)) {
					if ((parsedA.isAlt && parsedB.fullGivenCount === 0) || (parsedB.isAlt && parsedA.fullGivenCount === 0)) continue;
					if (parsedA.isAlt && parsedA.fullGivenCount === 0 && parsedB.givenTokens.length < parsedA.givenTokens.length) continue;
					if (parsedB.isAlt && parsedB.fullGivenCount === 0 && parsedA.givenTokens.length < parsedB.givenTokens.length) continue;
					if (parsedNamesMatch(parsedA, parsedB, Boolean(options.allowSurnameOnly))) return true;
				}
			}
		}
	}
	return false;
}

function mergeTwoProfiles(target, incoming) {
	const names = [target.canonicalName, ...target.aliases, incoming.canonicalName, ...incoming.aliases];
	const uniqueNames = [];
	for (const n of names) {
		const c = cleanStr(n);
		if (c && !uniqueNames.includes(c)) uniqueNames.push(c);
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
		if (authorsMatch(list[i], candidate)) {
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
	const parsed = parseAuthorName(profile.canonicalName);
	if (!parsed || parsed.isOrg) return false;
	return parsed.givenTokens.length > 0 && parsed.fullGivenCount === 0;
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

	const perRecordProfiles = records.map((rec) => extractAuthorProfiles(rec));

	// Aşama 1: ORCID ve tam ad kümelerini oluştur.
	const fullClusters = [];
	const orcidToCluster = new Map();

	const addToCluster = (cluster, prof) => {
		const updated = mergeTwoProfiles(cluster, prof);
		cluster.canonicalName = updated.canonicalName;
		cluster.orcid = updated.orcid;
		cluster.aliases = updated.aliases;
	};

	// Önce ORCID taşıyan tüm yazarları ORCID kümelerine yerleştir.
	for (const profList of perRecordProfiles) {
		for (const prof of profList) {
			if (!prof.orcid) continue;
			const existing = orcidToCluster.get(prof.orcid);
			if (existing) {
				addToCluster(existing, prof);
			} else {
				const cluster = { canonicalName: prof.canonicalName, orcid: prof.orcid, aliases: [...prof.aliases] };
				orcidToCluster.set(prof.orcid, cluster);
				fullClusters.push(cluster);
			}
		}
	}

	// Sonra ORCID'siz tam adları (veya kurum adlarını) tek anlamlı eşleşen kümeye bağla ya da yeni küme aç.
	for (const profList of perRecordProfiles) {
		for (const prof of profList) {
			if (prof.orcid || isInitialOnlyProfile(prof)) continue;
			const matches = fullClusters.filter((c) => authorsMatch(c, prof));
			if (matches.length === 1) {
				addToCluster(matches[0], prof);
			} else if (matches.length === 0) {
				fullClusters.push({ canonicalName: prof.canonicalName, aliases: [...prof.aliases] });
			}
		}
	}

	// Aşama 2: ORCID'siz baş harfli profilleri değerlendir (yalnızca tek anlamlı eşleşme varsa birleştir).
	const initialClusters = [];
	for (const profList of perRecordProfiles) {
		for (const prof of profList) {
			if (prof.orcid || !isInitialOnlyProfile(prof)) continue;
			const matches = fullClusters.filter((c) => authorsMatch(c, prof));
			if (matches.length === 1) {
				addToCluster(matches[0], prof);
			} else if (matches.length === 0) {
				const initMatches = initialClusters.filter((c) => authorsMatch(c, prof));
				if (initMatches.length === 1) {
					addToCluster(initMatches[0], prof);
				} else if (initMatches.length === 0) {
					initialClusters.push({ canonicalName: prof.canonicalName, aliases: [...prof.aliases] });
				}
			}
		}
	}

	const resolveProfile = (prof) => {
		const buildResolved = (hit, includeOrcid) => {
			const aliases = new Set([
				...hit.aliases,
				...prof.aliases,
				...(prof.canonicalName !== hit.canonicalName ? [prof.canonicalName] : []),
			]);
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
		const fullMatches = fullClusters.filter((c) => authorsMatch(c, prof));
		if (fullMatches.length === 1) {
			return buildResolved(fullMatches[0], true);
		}
		if (fullMatches.length === 0 && isInitialOnlyProfile(prof)) {
			const initMatches = initialClusters.filter((c) => authorsMatch(c, prof));
			if (initMatches.length === 1) {
				return buildResolved(initMatches[0], false);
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
		const profList = perRecordProfiles[index];
		if (profList.length === 0) return rec;
		const resolved = [];
		for (const prof of profList) {
			pushOrMergeProfile(resolved, resolveProfile(prof));
		}
		return {
			...rec,
			authors: resolved.map((p) => p.canonicalName),
			authorProfiles: resolved,
		};
	});
}
