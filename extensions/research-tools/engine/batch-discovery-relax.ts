import { foldTurkish } from "../../../scripts/lib/research/index.mjs";

export const STRICT_AND_RELAX_CHANNELS = new Set<string>([
	"semanticscholar",
	"pubmed",
	"europepmc",
	"biorxiv",
	"medrxiv",
	"yoktez",
	"dblp",
]);

const RELAX_STOPWORDS = new Set<string>([
	"a", "an", "and", "are", "as", "at", "between", "by", "for", "from", "in", "into", "is", "of", "on", "or", "the", "to", "with",
	"bir", "bu", "da", "de", "icin", "ile", "mi", "mu", "ve", "veya",
]);

const BARE_YEAR_RE = /^(?:19|20)\d{2}$/u;

const GENERIC_TAIL_FILLERS = new Set<string>([
	"treatment", "therapy", "effects", "effect", "study", "studies", "trial", "trials", "review", "reviews",
	"health", "use", "new",
	"tedavi", "tedavisi", "tedavileri",
	"ilac", "ilaclar",
	"yeni",
	"etki", "etkisi", "etkileri",
	"saglik", "sagligi",
	"kullanim", "kullanimi",
]);

function stripEdgePunctuation(token: string): string {
	return token.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
}

function isBareYear(token: string): boolean {
	return BARE_YEAR_RE.test(stripEdgePunctuation(token));
}

function isDisqualifiedTailToken(token: string): boolean {
	const stripped = stripEdgePunctuation(token);
	if (!stripped) return true;
	if (BARE_YEAR_RE.test(stripped)) return true;
	return GENERIC_TAIL_FILLERS.has(foldTurkish(stripped).toLowerCase());
}

function scoreTailToken(token: string): number {
	const stripped = stripEdgePunctuation(token);
	if (!stripped || isDisqualifiedTailToken(stripped)) return -1;

	const hasLetter = /\p{L}/u.test(stripped);
	const hasDigitOrHyphen = /[-0-9]/u.test(stripped);
	const isAllUpperAcronym =
		stripped.length >= 2 &&
		stripped.length <= 12 &&
		/[A-Z]/u.test(stripped) &&
		stripped === stripped.toUpperCase() &&
		stripped !== stripped.toLowerCase();
	// İlk harfi büyük normal sözcükler ("Migraine") yerine karma teknik adları ("mRNA", "HbA1c") öne çıkar.
	const isMixedTechnical = /[a-z]/u.test(stripped) && /[A-Z]/u.test(stripped.slice(1));

	let score = 0;
	if (hasLetter && hasDigitOrHyphen) score += 12;
	if (isAllUpperAcronym) score += 10;
	else if (isMixedTechnical) score += 8;
	if (stripped.length >= 8) score += 3;
	else if (stripped.length >= 6) score += 2;
	else if (stripped.length >= 4) score += 1;
	return score;
}

function extractContentTokens(baseQuery: string): string[] | null {
	const trimmed = baseQuery.trim();
	if (!trimmed) return null;
	if (
		/["()]|\b(?:OR|AND|NOT)\b/u.test(trimmed) ||
		/^(?:semantic|openalex_\w+|trdizin_\w+|dergipark_\w+|arxiv\w*|pmid|pmcid|doi|article|fulltext|sparql):/iu.test(trimmed)
	) {
		return null;
	}
	const tokens = trimmed.split(/\s+/u).filter(Boolean);
	const content: string[] = [];
	const seen = new Set<string>();
	for (const token of tokens) {
		const stripped = stripEdgePunctuation(token);
		if (!stripped) continue;
		const folded = foldTurkish(stripped).toLowerCase().trim();
		if (!folded || RELAX_STOPWORDS.has(folded) || seen.has(folded)) continue;
		seen.add(folded);
		content.push(token);
	}
	return content;
}

/** Verilen keşif kanalında 0/0 sonrasında sorgu gevşetme uygulanıp uygulanmayacağını döndürür. */
export function shouldRelaxChannel(channel: string): boolean {
	return STRICT_AND_RELAX_CHANNELS.has(channel.trim().toLowerCase());
}

/** Katı AND uygulayan kanallarda ≥4 içerik terimli 0/0 sorguyu tek kontrollü 3 terimli sorguya gevşetir. */
export function relaxLongQuery(baseQuery: string): string | null {
	const content = extractContentTokens(baseQuery);
	if (!content || content.length < 4) return null;
	const nonYear = content.filter((token) => !isBareYear(token));
	const pool = nonYear.length >= 3 ? nonYear : content;
	const relaxed = pool.slice(0, 3).join(" ");
	return relaxed.toLowerCase() === baseQuery.trim().toLowerCase() ? null : relaxed;
}

/**
 * İlk 3 terimli gevşetme de 0/0 dönerse baş terim ile sondaki en ayırt edici terimi
 * (alan kısaltmaları ve özgül adları önceleyip çıplak yıllar ile genel dolgu sözcüklerini
 * eleyerek) eşleyen 2 terimli çekirdek ikili üretir.
 */
export function buildSecondaryRelaxedQuery(baseQuery: string, firstRelaxed: string | null): string | null {
	const content = extractContentTokens(baseQuery);
	if (!content || content.length < 4) return null;

	const headAnchor = content.find((token) => !isDisqualifiedTailToken(token)) ?? content[0]!;
	const headFolded = foldTurkish(headAnchor);
	const isEligible = (token: string): boolean => !isDisqualifiedTailToken(token) && foldTurkish(token) !== headFolded;

	const tail = content.slice(3).filter(isEligible);
	const candidatePool = tail.length > 0 ? tail : content.slice(1).filter(isEligible);
	if (candidatePool.length === 0) return null;

	let bestTail = candidatePool[0]!;
	let bestScore = -1;
	for (const token of candidatePool) {
		const score = scoreTailToken(token);
		if (score >= bestScore) {
			bestScore = score;
			bestTail = token;
		}
	}
	if (bestScore < 0) return null;

	const pair = headFolded === foldTurkish(bestTail) ? bestTail : `${headAnchor} ${bestTail}`;
	const normPair = pair.toLowerCase();
	if (normPair === baseQuery.trim().toLowerCase() || (firstRelaxed && normPair === firstRelaxed.toLowerCase())) {
		return null;
	}
	return pair;
}
