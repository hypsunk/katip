import type { AuthorProfile } from "./author-identity.mjs";

export declare const PREPRINT_DOI_PREFIXES: readonly string[];

export interface PreprintVersionEntry {
	doi?: string;
	server?: string;
	url?: string;
	date?: string;
}

export interface PreprintLinks {
	isPreprint: boolean;
	publishedVersionDoi?: string;
	preprintOfDoi?: string;
	server?: string;
}

export type PreprintPairReason =
	| "explicit_published_doi"
	| "explicit_preprint_doi"
	| "title_exact_and_first_author"
	| "title_jaccard_and_first_author";

export interface PreprintPublishedMatch<T = Record<string, unknown>> {
	published: T;
	preprint: T;
	reason: PreprintPairReason;
}

export interface PreprintEnrichedFields {
	preprintOfDoi?: string | null;
	preprintVersions?: PreprintVersionEntry[];
	authorProfiles?: AuthorProfile[];
	isPreprint?: boolean;
}

export interface CollapsePreprintResult<T = Record<string, unknown>> {
	records: Array<T & PreprintEnrichedFields>;
	collapsedCount: number;
	pairs: Array<{ publishedDoi?: string; preprintDoi?: string; reason: PreprintPairReason }>;
}

export declare function isPreprintDoi(doi: string | null | undefined): boolean;

export declare function detectPreprintServer(row: unknown): string | undefined;

export declare function extractPreprintLinks(row: unknown): PreprintLinks;

export declare function isPreprintPublishedPair<
	A extends Record<string, unknown>,
	B extends Record<string, unknown> = A,
>(
	a: A | null | undefined,
	b: B | null | undefined,
): PreprintPublishedMatch<A | B> | null;

export declare function collapsePreprintPairs<T extends Record<string, unknown>>(
	records: readonly T[],
	mergeIntoPublishedFn?: (
		published: T & PreprintEnrichedFields,
		preprint: T & PreprintEnrichedFields,
		match: PreprintPublishedMatch<T & PreprintEnrichedFields>,
	) => void,
	options?: { explicitOnly?: boolean },
): CollapsePreprintResult<T>;
