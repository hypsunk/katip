// Deterministik sözlüksel ön-sıralayıcı: keşif kayıtlarını sorgu alakasına,
// kısaltma/bileşik terim eşleşmesine, dizin kapsamına ve atıfa göre sıralar.
import { foldTurkish } from "../../../scripts/lib/research/index.mjs";

const DEFAULT_MAX_TOP_CANDIDATES = 60;
const TOP_CANDIDATE_FLOOR = 20;
const NOISY_REPOS = new Set(["eric", "zenodo", "datacite"]);

const STOPWORDS = new Set(
	("a an and are as at be been between both but by can could did do does during each for from had has have how in into is it its may might more most no not of on or other our out over should so some such than that the their them then there these they this those through to under up vs versus was we were what when where which while who why will with within without would " +
		"ama ancak arasinda artik ayni az bazi belki beri bile bir birkac biz boyle bu buna bunda bundan bunlar bunu cok cunku da daha dahi de degil diger diye dolayi eger en fakat gibi gore hangi hatta hem hep hepsi her hic icin ile ilgili ise kadar karsi kendi ki mi mu nasil ne neden o olan olarak oldu olmak onlar oysa pek ragmen sadece sonra su tarafindan tum uzere uzerinde uzerine var ve veya ya yani yada yerine yine yok").split(" "),
);

const GENERIC_TOKENS = new Set(
	("treatment treatments therapy therapies tedavi tedavisi tedavileri drug drugs ilac ilaclar ilaclari new yeni effect effects etki etkisi etkileri clinical klinik study studies calisma calismalar trial trials review systematic meta analysis analiz evaluation role efficacy safety health saglik sagligi management quality kalite kalitesi use used using impact outcome outcomes approach approaches method methods yontem yontemler yontemleri model models system systems evidence kanit data factor factors mechanism mechanisms patient patients hasta hastalar disease diseases disorder disorders prevention onleme control care supplement supplements supplementation takviye takviyesi dietary option options strategy strategies research arastirma").split(" "),
);

const TR_SUFFIX_RE = /^(?:(?:lar|ler)(?:i|u|a|e|in|un|da|de|dan|den|ta|te|tan|ten|la|le|yla|yle|dir|tir|dur|tur)?|(?:si|su|yi|yu|i|u|a|e)?(?:n(?:in|un|da|de|dan|den)|da|de|dan|den|ta|te|tan|ten|in|un|la|le|yla|yle|li|lu|lik|luk|siz|suz)?)$/u;
const TR_QUERY_STRIP_RE = /(?:larinda|lerinde|larindan|lerinden|larinin|lerinin|sinin|sunun|sinda|sinde|lari|leri|larin|lerin|lar|ler|inin|unun|inda|inde|nin|nun|si|su)$/u;
const WORD_RE = /[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/gu;
const ASCII_ONLY_RE = /^[\x00-\x7f]*$/;
const ASCII_WORD_RE = /[a-z0-9]+(?:-[a-z0-9]+)*/g;
const NON_ALNUM_RE = /[^\p{L}\p{N}]+/gu;
const YEAR4_RE = /^\d{4}$/u;
const ACRONYM_MULTI_RE = /\p{Lu}{2,}/u;
const ACRONYM_ALL_RE = /^\p{Lu}[\p{Lu}0-9-]+$/u;
const ACRONYM_CAMEL_RE = /^\p{Ll}\p{Lu}/u;
const TR_UPPER_RE = /[ÇĞİÖŞÜ]/u;
const TR_ANY_RE = /[çğıöşüÇĞİÖŞÜ]/u;
const QUERY_FLAG_RE = /\b(?:year_from|year_to|date_from|date_to|abstracts)=\S+/giu;
const QUERY_PREFIX_RE = /\b(?:semantic|openalex_\w+|trdizin_\w+|dergipark_\w+):/giu;
const PROFILE_CACHE = new Map<string, CompiledQuery>();
const PROFILE_CACHE_MAX = 16;

export interface CanonicalRecordLike {
	recordId?: string;
	title?: string | null;
	abstract?: string | null;
	abstractSnippet?: string | null;
	citationCount?: number | null;
	year?: number | null;
	sources?: string[];
	effectiveIndexes?: string[];
	integrity?: string | null;
	studyDesign?: string | null;
}

export interface PreRankQueryContext {
	topic?: string | null;
	englishQuery?: string | null;
	extraEnglishQueries?: readonly string[] | null;
	turkishDirect?: string | null;
	turkishSynonym?: string | null;
}

export interface RankedCandidateResult<T> {
	ranked: T[];
	topCandidateCount: number;
	filteredLowRelevance: number;
	scoresById: Record<string, number>;
}

interface QueryToken {
	id: number;
	folded: string;
	enStem: string;
	roots: string[];
	rootSet: Set<string>;
	suffixRoots: string[];
	spaced: string;
	spacedNeedle: string;
	compact: string;
	primary: boolean;
	isAcronym: boolean;
	isCompound: boolean;
	isGeneric: boolean;
	isTurkish: boolean;
}

interface CompiledQuery {
	tokenCount: number;
	coreTokens: QueryToken[];
	genericTokens: QueryToken[];
	bigrams: Array<{ a: QueryToken; b: QueryToken; spacedNeedle: string }>;
	primaryCoreCount: number;
	hasCompound: boolean;
	suffixPrefix3: Set<string> | null;
}

interface IndexedField {
	folded: string;
	words: string[];
	wordSet: Set<string>;
	partSet: Set<string>;
	partStemSet: Set<string>;
	byPrefix3: Map<string, string[]> | null;
	normalizedSpaced: string | null;
}

const EMPTY_FIELD: IndexedField = {
	folded: "",
	words: [],
	wordSet: new Set(),
	partSet: new Set(),
	partStemSet: new Set(),
	byPrefix3: null,
	normalizedSpaced: " ",
};

function stemEnglish(word: string): string {
	const len = word.length;
	if (len <= 3) return word;
	const last = word.charCodeAt(len - 1);
	if (last !== 115 /* 's' */) return word;
	if (len > 4) {
		const prev = word.charCodeAt(len - 2);
		if (prev === 101 /* 'e' */) {
			const c3 = word.charCodeAt(len - 3);
			if (c3 === 105 /* 'i' */) return `${word.slice(0, -3)}y`;
			if (c3 === 120 /* 'x' */ || c3 === 122 /* 'z' */) return word.slice(0, -2);
			if (c3 === 104 /* 'h' */) {
				const c4 = word.charCodeAt(len - 4);
				if (c4 === 115 /* 's' */ || c4 === 99 /* 'c' */) return word.slice(0, -2);
			}
		}
	}
	const prev = word.charCodeAt(len - 2);
	if (prev === 115 || prev === 117 || prev === 105 || prev === 97 || prev === 111) return word;
	return word.slice(0, -1);
}

function finalizeToken(t: QueryToken, id: number): QueryToken {
	t.id = id;
	t.rootSet = new Set(t.roots);
	const minRootLen = t.isTurkish ? 3 : 5;
	t.suffixRoots = t.isAcronym || t.isCompound ? [] : t.roots.filter((r) => r.length >= minRootLen);
	t.spacedNeedle = ` ${t.spaced} `;
	return t;
}

function createQueryToken(raw: string, primary: boolean, isTurkishSource: boolean): QueryToken | null {
	const folded = foldTurkish(raw).trim();
	if (folded.length < 2 || YEAR4_RE.test(folded)) return null;
	const isAcronym = raw.length >= 2 && (ACRONYM_MULTI_RE.test(raw) || ACRONYM_ALL_RE.test(raw) || ACRONYM_CAMEL_RE.test(raw));
	if (STOPWORDS.has(folded) && !(isAcronym && TR_UPPER_RE.test(raw))) return null;
	const isCompound = raw.includes("-");
	const isSpecial = isAcronym || isCompound;
	const enStem = isSpecial ? folded : stemEnglish(folded);
	const isGeneric = !isSpecial && (GENERIC_TOKENS.has(folded) || GENERIC_TOKENS.has(enStem));
	const isTurkish = isTurkishSource || TR_ANY_RE.test(raw);
	const roots = new Set<string>([folded]);
	if (!isSpecial && enStem.length >= 2) roots.add(enStem);
	if (isTurkish && !isSpecial && folded.length >= 4) {
		const stripped = folded.replace(TR_QUERY_STRIP_RE, "");
		if (stripped.length >= 3) roots.add(stripped);
		const tail = folded.charCodeAt(folded.length - 1);
		if (tail === 105 || tail === 117) roots.add(folded.slice(0, -1));
	}
	const spaced = folded.replace(/-/g, " ");
	return {
		id: -1, folded, enStem, roots: [...roots], rootSet: roots, suffixRoots: [],
		spaced, spacedNeedle: ` ${spaced} `, compact: folded.replace(/-/g, ""),
		primary, isAcronym, isCompound, isGeneric, isTurkish,
	};
}

function tokenizeQueryText(text: string | null | undefined, primary: boolean, isTurkishSource: boolean): QueryToken[] {
	if (typeof text !== "string" || !text.trim()) return [];
	const cleaned = text.replace(QUERY_FLAG_RE, " ").replace(QUERY_PREFIX_RE, " ");
	const tokens: QueryToken[] = [];
	for (const raw of cleaned.match(WORD_RE) ?? []) {
		const token = createQueryToken(raw, primary, isTurkishSource);
		if (!token) continue;
		tokens.push(token);
		if (token.isCompound && !/\d/.test(raw)) {
			for (const part of raw.split("-")) { const sub = createQueryToken(part, primary, isTurkishSource); if (sub) tokens.push(sub); }
		}
	}
	return tokens;
}

function compileQueryProfile(ctx: PreRankQueryContext): CompiledQuery {
	const cacheKey = `${ctx.topic ?? ""}\0${ctx.turkishDirect ?? ""}\0${ctx.englishQuery ?? ""}\0${ctx.turkishSynonym ?? ""}\0${(ctx.extraEnglishQueries ?? []).join("\x01")}`;
	const cached = PROFILE_CACHE.get(cacheKey);
	if (cached) return cached;

	const tokenMap = new Map<string, QueryToken>();
	const bigramMap = new Map<string, { a: QueryToken; b: QueryToken }>();
	const topicIsTurkish =
		typeof ctx.topic === "string" &&
		(TR_ANY_RE.test(ctx.topic) ||
			(typeof ctx.turkishDirect === "string" &&
				ctx.turkishDirect.trim().length > 0 &&
				foldTurkish(ctx.topic).trim() === foldTurkish(ctx.turkishDirect).trim() &&
				(!ctx.englishQuery || foldTurkish(ctx.topic).trim() !== foldTurkish(ctx.englishQuery).trim())));
	const inputs: Array<[string | null | undefined, boolean, boolean]> = [
		[ctx.topic, true, topicIsTurkish], [ctx.turkishDirect, true, true], [ctx.englishQuery, true, false], [ctx.turkishSynonym, false, true],
		...(ctx.extraEnglishQueries ?? []).map((q): [string, boolean, boolean] => [q, false, false]),
	];
	for (const [text, primary, tr] of inputs) {
		const seq = tokenizeQueryText(text, primary, tr);
		for (const token of seq) {
			const prev = tokenMap.get(token.folded);
			if (!prev) tokenMap.set(token.folded, token);
			else {
				prev.primary ||= token.primary;
				prev.isAcronym ||= token.isAcronym;
				prev.isTurkish ||= token.isTurkish;
				for (const r of token.roots) if (!prev.roots.includes(r)) prev.roots.push(r);
			}
		}
		for (let i = 0; i + 1 < seq.length; i += 1) {
			const a = tokenMap.get(seq[i]!.folded)!;
			const b = tokenMap.get(seq[i + 1]!.folded)!;
			if (!(a.isGeneric && b.isGeneric)) {
				const k = `${a.folded}\0${b.folded}`;
				if (!bigramMap.has(k)) bigramMap.set(k, { a, b });
			}
		}
	}
	const all = [...tokenMap.values()];
	let nextId = 0;
	for (const t of all) finalizeToken(t, nextId++);
	let coreTokens = all.filter((t) => !t.isGeneric);
	let genericTokens = all.filter((t) => t.isGeneric);
	if (coreTokens.length === 0 && genericTokens.length > 0) {
		coreTokens = genericTokens.map((t) => ({ ...t, isGeneric: false }));
		genericTokens = [];
	}
	const hasCompound = all.some((t) => t.isCompound);
	const suffixPrefix3 = new Set<string>();
	for (const t of all) {
		for (const r of t.suffixRoots) suffixPrefix3.add(r.slice(0, 3));
	}
	const bigrams = [...bigramMap.values()].map(({ a, b }) => ({ a, b, spacedNeedle: ` ${a.spaced} ${b.spaced} ` }));
	const profile: CompiledQuery = {
		tokenCount: nextId,
		coreTokens,
		genericTokens,
		bigrams,
		primaryCoreCount: coreTokens.filter((t) => t.primary).length,
		hasCompound,
		suffixPrefix3: suffixPrefix3.size > 0 ? suffixPrefix3 : null,
	};
	if (PROFILE_CACHE.size >= PROFILE_CACHE_MAX) {
		const oldest = PROFILE_CACHE.keys().next().value;
		if (oldest !== undefined) PROFILE_CACHE.delete(oldest);
	}
	PROFILE_CACHE.set(cacheKey, profile);
	return profile;
}

function getNormalizedSpaced(field: IndexedField): string {
	if (field.normalizedSpaced === null) {
		field.normalizedSpaced = ` ${field.folded.replace(NON_ALNUM_RE, " ").trim()} `;
	}
	return field.normalizedSpaced;
}

function indexDocumentText(text: string | null | undefined, suffixPrefix3: Set<string> | null): IndexedField {
	if (typeof text !== "string" || text.length === 0) return EMPTY_FIELD;
	const isAscii = ASCII_ONLY_RE.test(text);
	const folded = isAscii ? text.toLowerCase() : foldTurkish(text);
	const words = folded.match(isAscii ? ASCII_WORD_RE : WORD_RE);
	if (!words || words.length === 0) return EMPTY_FIELD;

	const wordSet = new Set<string>();
	const partSet = new Set<string>();
	const partStemSet = new Set<string>();
	let byPrefix3: Map<string, string[]> | null = null;
	const addPart = (part: string) => {
		if (partSet.has(part)) return;
		partSet.add(part);
		partStemSet.add(stemEnglish(part));
		if (suffixPrefix3 && part.length > 3) {
			const p3 = part.slice(0, 3);
			if (suffixPrefix3.has(p3)) {
				byPrefix3 ??= new Map();
				const bucket = byPrefix3.get(p3);
				if (bucket) bucket.push(part);
				else byPrefix3.set(p3, [part]);
			}
		}
	};
	for (let i = 0; i < words.length; i += 1) {
		const w = words[i]!;
		if (partSet.has(w) && wordSet.has(w)) continue;
		wordSet.add(w);
		addPart(w);
		if (w.includes("-")) {
			wordSet.add(w.replace(/-/g, ""));
			const parts = w.split("-");
			for (let j = 0; j < parts.length; j += 1) {
				const p = parts[j]!;
				if (p.length >= 2) wordSet.add(p);
				if (p.length > 0) addPart(p);
			}
		}
	}
	return { folded, words, wordSet, partSet, partStemSet, byPrefix3, normalizedSpaced: null };
}

function partMatchesToken(part: string, token: QueryToken): boolean {
	if (token.rootSet.has(part)) return true;
	const partStem = stemEnglish(part);
	if (token.rootSet.has(partStem) || (token.enStem.length >= 2 && partStem === token.enStem)) return true;
	for (let i = 0; i < token.suffixRoots.length; i += 1) {
		const r = token.suffixRoots[i]!;
		if (part.length > r.length && part.startsWith(r) && TR_SUFFIX_RE.test(part.slice(r.length))) return true;
	}
	return false;
}

function wordMatchesToken(word: string, token: QueryToken): boolean {
	if (token.isCompound) {
		return word === token.folded || word === token.compact || (word.includes("-") && word.replace(/-/g, "") === token.compact);
	}
	if (partMatchesToken(word, token)) return true;
	if (word.includes("-")) {
		const parts = word.split("-");
		for (let i = 0; i < parts.length; i += 1) {
			if (partMatchesToken(parts[i]!, token)) return true;
		}
	}
	return false;
}

function matchesField(field: IndexedField, token: QueryToken): boolean {
	if (field.words.length === 0) return false;
	if (token.isCompound) {
		return field.wordSet.has(token.folded) || field.wordSet.has(token.compact) || getNormalizedSpaced(field).includes(token.spacedNeedle);
	}
	if (field.wordSet.has(token.folded)) return true;
	if (token.enStem.length >= 2 && field.partStemSet.has(token.enStem)) return true;
	for (let i = 0; i < token.roots.length; i += 1) {
		const r = token.roots[i]!;
		if (field.partSet.has(r) || field.partStemSet.has(r)) return true;
	}
	if (token.suffixRoots.length > 0 && field.byPrefix3) {
		for (let i = 0; i < token.suffixRoots.length; i += 1) {
			const r = token.suffixRoots[i]!;
			const bucket = field.byPrefix3.get(r.slice(0, 3));
			if (!bucket) continue;
			for (let j = 0; j < bucket.length; j += 1) {
				const part = bucket[j]!;
				if (part.length > r.length && part.startsWith(r) && TR_SUFFIX_RE.test(part.slice(r.length))) return true;
			}
		}
	}
	return false;
}

function matchesBigram(field: IndexedField, a: QueryToken, b: QueryToken, spacedNeedle: string): boolean {
	const words = field.words;
	if (words.length < 2) return false;
	if ((a.isCompound || b.isCompound) && getNormalizedSpaced(field).includes(spacedNeedle)) return true;
	const aCache = new Map<string, boolean>();
	const bCache = new Map<string, boolean>();
	const check = (cache: Map<string, boolean>, w: string, tok: QueryToken): boolean => {
		let v = cache.get(w);
		if (v === undefined) {
			v = wordMatchesToken(w, tok);
			cache.set(w, v);
		}
		return v;
	};
	for (let i = 0; i + 1 < words.length; i += 1) {
		if (check(aCache, words[i]!, a) && check(bCache, words[i + 1]!, b)) return true;
	}
	return false;
}

const roundScore = (v: number): number => Math.round(v * 10_000) / 10_000;

function evaluateRecord(record: CanonicalRecordLike, profile: CompiledQuery): { score: number; demoted: boolean; indexCount: number; citations: number } {
	const indexCount = record.effectiveIndexes?.length ?? record.sources?.length ?? 0;
	const rawCitations = typeof record.citationCount === "number" && Number.isFinite(record.citationCount) ? record.citationCount : 0;
	const citations = Math.max(0, rawCitations);
	const metaBonus = indexCount * 1.5 + Math.log1p(citations) * 0.6;
	if (profile.coreTokens.length === 0) return { score: roundScore(metaBonus), demoted: false, indexCount, citations };

	const titleField = indexDocumentText(record.title, profile.suffixPrefix3);
	const abstractField = indexDocumentText(record.abstract ?? record.abstractSnippet, profile.suffixPrefix3);
	const inTitleMask = new Uint8Array(profile.tokenCount);
	const inAbstractMask = new Uint8Array(profile.tokenCount);
	let trPt = 0, trPaNew = 0, trPaRep = 0;
	let trEt = 0, trEaNew = 0, trEaRep = 0;
	let enPt = 0, enPaNew = 0, enPaRep = 0;
	let enEt = 0, enEaNew = 0, enEaRep = 0;
	let matchedCoreCount = 0;
	let matchedPrimaryCount = 0;
	let matchedAcronym = false;
	let acronymBonus = 0;

	for (let i = 0; i < profile.coreTokens.length; i += 1) {
		const token = profile.coreTokens[i]!;
		const inT = matchesField(titleField, token);
		const inA = matchesField(abstractField, token);
		if (inT) inTitleMask[token.id] = 1;
		if (inA) inAbstractMask[token.id] = 1;
		if (!inT && !inA) continue;
		matchedCoreCount += 1;
		if (token.primary) matchedPrimaryCount += 1;
		if (token.isTurkish) {
			if (token.primary) { if (inT) trPt += 1; if (inA && !inT) trPaNew += 1; else if (inA) trPaRep += 1; }
			else { if (inT) trEt += 1; if (inA && !inT) trEaNew += 1; else if (inA) trEaRep += 1; }
		} else {
			if (token.primary) { if (inT) enPt += 1; if (inA && !inT) enPaNew += 1; else if (inA) enPaRep += 1; }
			else { if (inT) enEt += 1; if (inA && !inT) enEaNew += 1; else if (inA) enEaRep += 1; }
		}
		if (token.isAcronym || token.isCompound) { matchedAcronym = true; acronymBonus += token.primary ? (inT ? 4 : 1.5) : (inT ? 2 : 0.8); }
	}

	let genericScore = 0;
	for (let i = 0; i < profile.genericTokens.length; i += 1) {
		const token = profile.genericTokens[i]!;
		const inT = matchesField(titleField, token);
		const inA = matchesField(abstractField, token);
		if (inT) { inTitleMask[token.id] = 1; genericScore += 1.5; }
		if (inA) { inAbstractMask[token.id] = 1; genericScore += 0.5; }
	}

	const effSources = record.effectiveIndexes?.length ? record.effectiveIndexes : record.sources ?? [];
	const noisyOnly = effSources.length > 0 && effSources.every((s) => NOISY_REPOS.has(s.toLowerCase()));
	if (matchedCoreCount === 0) return { score: roundScore(-100 + Math.min(40, metaBonus) + genericScore * 0.1), demoted: true, indexCount, citations };
	if (noisyOnly && profile.coreTokens.length >= 2 && matchedCoreCount === 1 && !matchedAcronym) return { score: roundScore(-50 + Math.min(40, metaBonus)), demoted: true, indexCount, citations };

	const expFactor = matchedPrimaryCount <= 1 && profile.primaryCoreCount >= 3 ? 0.4 : 0.75;
	const trScore = trPt * 12 + trPaNew * 4 + trPaRep + (trEt * 12 + trEaNew * 4 + trEaRep) * expFactor
		+ Math.max(0, trPt - 1) * 4 + Math.max(0, trPt + trEt * expFactor - 1) * 6 + (trPaNew + trEaNew * expFactor) * 1.5;
	const enScore = enPt * 12 + enPaNew * 4 + enPaRep + (enEt * 12 + enEaNew * 4 + enEaRep) * expFactor
		+ Math.max(0, enPt - 1) * 4 + Math.max(0, enPt + enEt * expFactor - 1) * 6 + (enPaNew + enEaNew * expFactor) * 1.5;
	const combinedLexical = Math.max(trScore, enScore) + Math.min(trScore, enScore) * 0.25 + genericScore;
	const designBonus =
		matchedCoreCount >= 2 && (record.studyDesign === "meta_analysis" || record.studyDesign === "systematic_review" || record.studyDesign === "rct" || record.studyDesign === "clinical_trial")
			? 4
			: 0;
	let phraseBonus = 0;
	for (let i = 0; i < profile.bigrams.length; i += 1) {
		const { a, b, spacedNeedle } = profile.bigrams[i]!;
		if (inTitleMask[a.id] && inTitleMask[b.id] && matchesBigram(titleField, a, b, spacedNeedle)) {
			phraseBonus += 3;
		} else if (inAbstractMask[a.id] && inAbstractMask[b.id] && matchesBigram(abstractField, a, b, spacedNeedle)) {
			phraseBonus += 1;
		}
		if (phraseBonus >= 6) break;
	}
	return { score: roundScore(combinedLexical + designBonus + Math.min(6, acronymBonus) + Math.min(6, phraseBonus) + metaBonus), demoted: false, indexCount, citations };
}

/** Tek bir kaydın keşif sorgu bağlamıyla olan deterministik alaka puanını hesaplar. */
export function scoreRecordRelevance(record: CanonicalRecordLike, ctx: PreRankQueryContext): number {
	return evaluateRecord(record, compileQueryProfile(ctx)).score;
}

/** Keşif kayıtlarını alaka, dizin kapsamı ve atıfa göre deterministik biçimde ön-sıralar. */
export function rankDiscoveryRecords<T extends CanonicalRecordLike>(
	records: T[],
	ctx: PreRankQueryContext,
	options?: { maxTopCandidates?: number },
): RankedCandidateResult<T> {
	const profile = compileQueryProfile(ctx);
	const scoresById: Record<string, number> = {};
	const evaluated = records.map((record, originalIndex) => {
		const res = evaluateRecord(record, profile);
		scoresById[record.recordId && record.recordId.trim().length > 0 ? record.recordId : `R${originalIndex + 1}`] = res.score;
		return { record, originalIndex, ...res };
	});
	evaluated.sort((l, r) => (r.score - l.score) || (r.indexCount - l.indexCount) || (r.citations - l.citations) || (l.originalIndex - r.originalIndex));
	const strongCount = evaluated.filter((e) => !e.demoted).length;
	const requestedMax =
		typeof options?.maxTopCandidates === "number" && Number.isFinite(options.maxTopCandidates)
			? options.maxTopCandidates
			: DEFAULT_MAX_TOP_CANDIDATES;
	const maxAllowed = Math.min(records.length, Math.max(0, Math.floor(requestedMax)));
	const topCandidateCount = Math.min(maxAllowed, Math.max(Math.min(maxAllowed, TOP_CANDIDATE_FLOOR), strongCount));
	return { ranked: evaluated.map((e) => e.record), topCandidateCount, filteredLowRelevance: evaluated.slice(topCandidateCount).filter((e) => e.demoted).length, scoresById };
}
