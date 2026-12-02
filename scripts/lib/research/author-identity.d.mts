export interface AuthorProfile {
	canonicalName: string;
	orcid?: string;
	aliases: string[];
}

export interface ParsedAuthorName {
	raw: string;
	family: string;
	givenTokens: string[];
	isOrg: boolean;
	isCommaFormat: boolean;
	fullGivenCount: number;
}

export type AuthorCandidate =
	| string
	| AuthorProfile
	| {
			canonicalName?: string;
			name?: string;
			display_name?: string;
			fullName?: string;
			literal?: string;
			given?: string;
			family?: string;
			givenName?: string;
			familyName?: string;
			firstName?: string;
			lastName?: string;
			inPublicationName?: string;
			orcid?: string;
			ORCID?: string;
			aliases?: string[];
			author?: { display_name?: string; name?: string; orcid?: string; ORCID?: string };
			authorId?: { type?: string; value?: string };
			nameIdentifiers?: Array<{ nameIdentifier?: string; nameIdentifierScheme?: string; value?: string; scheme?: string }>;
			[key: string]: unknown;
	  };

export declare function normalizeOrcid(value: unknown): string | undefined;

export declare function parseAuthorName(name: unknown): ParsedAuthorName | null;

export declare function pickBestCanonicalName(candidates: readonly (string | undefined | null)[]): string;

export declare function authorsMatch(
	a: AuthorCandidate | null | undefined,
	b: AuthorCandidate | null | undefined,
	options?: { allowSurnameOnly?: boolean },
): boolean;

export declare function extractAuthorProfiles(row: unknown): AuthorProfile[];

export declare function unifyAuthors(
	authorListsOrProfiles: unknown,
): { authors: string[]; authorProfiles: AuthorProfile[] };

export declare function canonicalizeCorpusAuthors<T extends Record<string, unknown>>(
	records: readonly T[],
): Array<T & { authors?: string[]; authorProfiles?: AuthorProfile[] }>;
