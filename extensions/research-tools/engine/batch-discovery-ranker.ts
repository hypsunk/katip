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
	folded: string;
	enStem: string;
	roots: string[];
	spaced: string;
	compact: string;
	primary: boolean;
	isAcronym: boolean;
	isCompound: boolean;
	isGeneric: boolean;
	isTurkish: boolean;
}

interface CompiledQuery {
	coreTokens: QueryToken[];
	genericTokens: QueryToken[];
	bigrams: Array<{ a: QueryToken; b: QueryToken }>;
	primaryCoreCount: number;
}

interface IndexedField {
	words: string[];
	wordSet: Set<string>;
	normalizedSpaced: string;
}

function stemEnglish(word: string): string {
	if (word.length <= 3) return word;
	if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
	if (word.length > 4 && /(?:sh|ch|x|z)es$/u.test(word)) return word.slice(0, -2);
	return word.endsWith("s") && !/(?:ss|us|is|as|os)$/u.test(word) ? word.slice(0, -1) : word;
}

function createQueryToken(raw: string, primary: boolean, isTurkishSource: boolean): QueryToken | null {
	const folded = foldTurkish(raw).trim();
	if (folded.length < 2 || /^\d{4}$/u.test(folded)) return null;
	const isAcronym = raw.length >= 2 && (/\p{Lu}{2,}/u.test(raw) || /^\p{Lu}[\p{Lu}0-9-]+$/u.test(raw) || /^\p{Ll}\p{Lu}/u.test(raw));
	if (STOPWORDS.has(folded) && !(isAcronym && /[ÇĞİÖŞÜ]/u.test(raw))) return null;
	const isCompound = raw.includes("-");
	const isSpecial = isAcronym || isCompound;
	const enStem = isSpecial ? folded : stemEnglish(folded);
	const isGeneric = !isSpecial && (GENERIC_TOKENS.has(folded) || GENERIC_TOKENS.has(enStem));
	const isTurkish = isTurkishSource || /[çğıöşüÇĞİÖŞÜ]/u.test(raw);
	const roots = new Set<string>([folded]);
	if (!isSpecial && enStem.length >= 2) roots.add(enStem);
	if (isTurkish && !isSpecial && folded.length >= 4) {
		const stripped = folded.replace(TR_QUERY_STRIP_RE, "");
		if (stripped.length >= 3) roots.add(stripped);
		if (/[iu]$/u.test(folded)) roots.add(folded.slice(0, -1));
	}
	return { folded, enStem, roots: [...roots], spaced: folded.replace(/-/gu, " "), compact: folded.replace(/-/gu, ""), primary, isAcronym, isCompound, isGeneric, isTurkish };
}

function tokenizeQueryText(text: string | null | undefined, primary: boolean, isTurkishSource: boolean): QueryToken[] {
	if (typeof text !== "string" || !text.trim()) return [];
	const cleaned = text.replace(/\b(?:year_from|year_to|date_from|date_to|abstracts)=\S+/giu, " ").replace(/\b(?:semantic|openalex_\w+|trdizin_\w+|dergipark_\w+):/giu, " ");
	const tokens: QueryToken[] = [];
	for (const raw of cleaned.match(/[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/gu) ?? []) {
		const token = createQueryToken(raw, primary, isTurkishSource);
		if (!token) continue;
		tokens.push(token);
		if (token.isCompound && !/\d/u.test(raw)) {
			for (const part of raw.split("-")) { const sub = createQueryToken(part, primary, isTurkishSource); if (sub) tokens.push(sub); }
		}
	}
	return tokens;
}

function compileQueryProfile(ctx: PreRankQueryContext): CompiledQuery {
	const tokenMap = new Map<string, QueryToken>();
	const bigramMap = new Map<string, { a: QueryToken; b: QueryToken }>();
	const topicIsTurkish =
		typeof ctx.topic === "string" &&
		(/[çğıöşüÇĞİÖŞÜ]/u.test(ctx.topic) ||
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
			if (!(a.isGeneric && b.isGeneric)) bigramMap.set(`${a.folded}\0${b.folded}`, bigramMap.get(`${a.folded}\0${b.folded}`) ?? { a, b });
		}
	}
	const all = [...tokenMap.values()];
	let coreTokens = all.filter((t) => !t.isGeneric);
	let genericTokens = all.filter((t) => t.isGeneric);
	if (coreTokens.length === 0 && genericTokens.length > 0) { coreTokens = genericTokens.map((t) => ({ ...t, isGeneric: false })); genericTokens = []; }
	return { coreTokens, genericTokens, bigrams: [...bigramMap.values()], primaryCoreCount: coreTokens.filter((t) => t.primary).length };
}

function indexDocumentText(text: string | null | undefined): IndexedField {
	if (typeof text !== "string" || !text.trim()) return { words: [], wordSet: new Set(), normalizedSpaced: " " };
	const folded = foldTurkish(text);
	const words = folded.match(/[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/gu) ?? [];
	const wordSet = new Set<string>(words);
	for (const w of words) if (w.includes("-")) { wordSet.add(w.replace(/-/gu, "")); for (const p of w.split("-")) if (p.length >= 2) wordSet.add(p); }
	return { words, wordSet, normalizedSpaced: ` ${folded.replace(/[^\p{L}\p{N}]+/gu, " ").trim()} ` };
}

function wordMatchesToken(word: string, token: QueryToken): boolean {
	if (token.isCompound) return word === token.folded || word.replace(/-/gu, "") === token.compact;
	const minRootLen = token.isTurkish ? 3 : 5;
	for (const part of word.includes("-") ? [word, ...word.split("-")] : [word]) {
		const partStem = stemEnglish(part);
		if (token.roots.includes(part) || token.roots.includes(partStem) || (token.enStem.length >= 2 && partStem === token.enStem)) return true;
		if (!token.isAcronym && token.roots.some((r) => r.length >= minRootLen && part.length > r.length && part.startsWith(r) && TR_SUFFIX_RE.test(part.slice(r.length)))) return true;
	}
	return false;
}

function matchesField(field: IndexedField, token: QueryToken): boolean {
	if (field.words.length === 0) return false;
	if (token.isCompound) return field.wordSet.has(token.folded) || field.wordSet.has(token.compact) || field.normalizedSpaced.includes(` ${token.spaced} `);
	return field.wordSet.has(token.folded) || field.words.some((w) => wordMatchesToken(w, token));
}

function matchesBigram(field: IndexedField, a: QueryToken, b: QueryToken): boolean {
	if (field.words.length < 2) return false;
	if ((a.isCompound || b.isCompound) && field.normalizedSpaced.includes(` ${a.spaced} ${b.spaced} `)) return true;
	return field.words.some((_, i) => i + 1 < field.words.length && wordMatchesToken(field.words[i]!, a) && wordMatchesToken(field.words[i + 1]!, b));
}

const roundScore = (v: number): number => Math.round(v * 10_000) / 10_000;

function evaluateRecord(record: CanonicalRecordLike, profile: CompiledQuery): { score: number; demoted: boolean; indexCount: number; citations: number } {
	const indexCount = record.effectiveIndexes?.length ?? record.sources?.length ?? 0;
	const rawCitations = typeof record.citationCount === "number" && Number.isFinite(record.citationCount) ? record.citationCount : 0;
	const citations = Math.max(0, rawCitations);
	const metaBonus = indexCount * 1.5 + Math.log1p(citations) * 0.6;
	if (profile.coreTokens.length === 0) return { score: roundScore(metaBonus), demoted: false, indexCount, citations };

	const titleField = indexDocumentText(record.title);
	const abstractField = indexDocumentText(record.abstract ?? record.abstractSnippet);
	const trP = { t: 0, aNew: 0, aRep: 0 };
	const trE = { t: 0, aNew: 0, aRep: 0 };
	const enP = { t: 0, aNew: 0, aRep: 0 };
	const enE = { t: 0, aNew: 0, aRep: 0 };
	const matchedCore = new Set<string>();
	const matchedPrimary = new Set<string>();
	let matchedAcronym = false;
	let acronymBonus = 0;

	for (const token of profile.coreTokens) {
		const inT = matchesField(titleField, token);
		const inA = matchesField(abstractField, token);
		if (!inT && !inA) continue;
		matchedCore.add(token.folded);
		if (token.primary) matchedPrimary.add(token.folded);
		const b = token.isTurkish ? (token.primary ? trP : trE) : (token.primary ? enP : enE);
		if (inT) b.t += 1;
		if (inA && !inT) b.aNew += 1;
		else if (inA) b.aRep += 1;
		if (token.isAcronym || token.isCompound) { matchedAcronym = true; acronymBonus += token.primary ? (inT ? 4 : 1.5) : (inT ? 2 : 0.8); }
	}

	let genericScore = 0;
	for (const token of profile.genericTokens) genericScore += (matchesField(titleField, token) ? 1.5 : 0) + (matchesField(abstractField, token) ? 0.5 : 0);

	const effSources = record.effectiveIndexes?.length ? record.effectiveIndexes : record.sources ?? [];
	const noisyOnly = effSources.length > 0 && effSources.every((s) => NOISY_REPOS.has(s.toLowerCase()));
	if (matchedCore.size === 0) return { score: roundScore(-100 + Math.min(40, metaBonus) + genericScore * 0.1), demoted: true, indexCount, citations };
	if (noisyOnly && profile.coreTokens.length >= 2 && matchedCore.size === 1 && !matchedAcronym) return { score: roundScore(-50 + Math.min(40, metaBonus)), demoted: true, indexCount, citations };

	const expFactor = matchedPrimary.size <= 1 && profile.primaryCoreCount >= 3 ? 0.4 : 0.75;
	const scoreLang = (lp: { t: number; aNew: number; aRep: number }, le: { t: number; aNew: number; aRep: number }) => {
		const lex = lp.t * 12 + lp.aNew * 4 + lp.aRep + (le.t * 12 + le.aNew * 4 + le.aRep) * expFactor;
		const br = Math.max(0, lp.t - 1) * 4 + Math.max(0, lp.t + le.t * expFactor - 1) * 6 + (lp.aNew + le.aNew * expFactor) * 1.5;
		return lex + br;
	};
	const trScore = scoreLang(trP, trE);
	const enScore = scoreLang(enP, enE);
	const combinedLexical = Math.max(trScore, enScore) + Math.min(trScore, enScore) * 0.25 + genericScore;
	const designBonus =
		matchedCore.size >= 2 && (record.studyDesign === "meta_analysis" || record.studyDesign === "systematic_review" || record.studyDesign === "rct" || record.studyDesign === "clinical_trial")
			? 4
			: 0;
	let phraseBonus = 0;
	for (const { a, b } of profile.bigrams) phraseBonus += matchesBigram(titleField, a, b) ? 3 : matchesBigram(abstractField, a, b) ? 1 : 0;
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
