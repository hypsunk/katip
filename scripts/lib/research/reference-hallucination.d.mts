export declare const HALLUCINATION_CROSSREF_BASE: string;
export declare const HALLUCINATION_DATACITE_BASE: string;
export declare const HALLUCINATION_OPENALEX_BASE: string;
export declare const HALLUCINATION_USER_AGENT: string;
export declare const HALLUCINATION_DEFAULT_TIMEOUT_MS: number;
export declare const DOI_METADATA_TITLE_THRESHOLD: number;
export declare const FUZZY_VERIFIED_TITLE_THRESHOLD: number;
export declare const FUZZY_CONFLICT_TITLE_THRESHOLD: number;

export interface AuthorComparisonResult {
	compatible: boolean;
	hasBoth: boolean;
	overlapCount: number;
	overlapRatio: number;
	claimedSurnames: string[];
	candidateSurnames: string[];
}

export interface YearCompatibilityResult {
	diff: number | null;
	compatible: boolean;
	strongConflict: boolean;
	penalty: number;
}

export interface DoiMetadataMatchOptions {
	registry?: "crossref" | "datacite" | "openalex" | string;
}

export interface DoiMetadataMatchResult {
	matched: boolean;
	skipped: boolean;
	bilingualMatch?: boolean;
	status?: "metadata_mismatch";
	titleSimilarity: number | null;
	authorsCompatible: boolean;
	yearDiff: number | null;
	claimedTitle?: string;
	crossrefTitle?: string;
	crossrefAuthors?: string[];
	crossrefYear?: number;
	reason?: string;
}

export interface VerifyDoiLessOptions {
	fetchFn?: typeof fetch;
	mailto?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	pacer?: <T>(minGapMs: number, run: () => Promise<T>) => Promise<T>;
}

export interface DoiLessVerificationResult {
	status: "verified" | "metadata_mismatch" | "not_found" | "unverified";
	matchMethod?: "fuzzy_metadata";
	suspectedHallucination: boolean;
	confidence?: number;
	titleSimilarity?: number;
	resolvedDoi?: string;
	matchedTitle?: string;
	matchedAuthors?: string[];
	matchedYear?: number;
	matchedVenue?: string;
	matchedSource?: "crossref" | "datacite" | "openalex";
	sourcesChecked: string[];
	reason?: string;
	error?: string;
}

export declare function computeTitleSimilarity(a: unknown, b: unknown): number;
export declare function extractAuthorSurnames(authors: unknown): string[];
export declare function compareAuthorLists(claimedAuthors: unknown, candidateAuthors: unknown): AuthorComparisonResult;
export declare function authorsCompatible(claimedAuthors: unknown, candidateAuthors: unknown): boolean;
export declare function evaluateYearCompatibility(claimedYear: unknown, candidateYear: unknown): YearCompatibilityResult;
export declare function verifyDoiMetadataMatch(
	entry: Record<string, unknown>,
	crossrefMessage: Record<string, unknown>,
	options?: DoiMetadataMatchOptions,
): DoiMetadataMatchResult;
export declare function verifyDoiLessReference(
	entry: Record<string, unknown>,
	options?: VerifyDoiLessOptions,
): Promise<DoiLessVerificationResult>;
export declare function formatIntegrityReportMarkdown(report: unknown): string;
