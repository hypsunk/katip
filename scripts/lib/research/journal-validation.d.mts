export declare const JOURNAL_CROSSREF_BASE: string;
export declare const JOURNAL_OPENALEX_BASE: string;
export declare const JOURNAL_USER_AGENT: string;
export declare const JOURNAL_DEFAULT_TIMEOUT_MS: number;
export declare const JOURNAL_INACTIVE_YEAR_GAP: number;

export type JournalIssueCode = "invalid_issn" | "title_changed" | "ceased" | "inactive" | "journal_mismatch";
export type JournalActivityStatus = "active" | "ceased" | "inactive" | "unknown";

export interface JournalValidationIssue {
	code: JournalIssueCode;
	severity: "error" | "warning";
	message: string;
}

export interface JournalComparisonResult {
	matched: boolean;
	similarity: number;
	matchedTitle?: string;
}

export interface JournalLookupQuery {
	issn?: string | null;
	ISSN?: string | null;
	eissn?: string | null;
	pissn?: string | null;
	name?: string | null;
	title?: string | null;
	claimedTitle?: string | null;
	venue?: string | null;
}

export interface JournalLookupOptions {
	fetchFn?: typeof fetch;
	mailto?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	pacer?: <T>(minGapMs: number, run: () => Promise<T>) => Promise<T>;
	endpoints?: string[];
	currentYear?: number;
}

export interface JournalMetadataResult {
	found: boolean;
	validIssn?: boolean;
	status: "ok" | "not_found" | "error" | JournalIssueCode;
	activityStatus: JournalActivityStatus;
	requestedIssn?: string;
	claimedTitle?: string;
	canonicalTitle?: string;
	alternateTitles: string[];
	issns: string[];
	issnL?: string;
	publisher?: string;
	isInDoaj?: boolean;
	isOa?: boolean;
	type?: string;
	worksCount?: number;
	citedByCount?: number;
	lastPublishedYear?: number;
	openAlexId?: string;
	homepageUrl?: string;
	issues: JournalValidationIssue[];
	sourcesChecked: string[];
	endpoints: string[];
	errors?: string[];
}

export interface EntryJournalValidationOptions extends JournalLookupOptions {
	offlineOnly?: boolean;
	checkJournalStatus?: boolean;
	registry?: "crossref" | "datacite" | "openalex" | string;
	doi?: string | null;
}

export interface EntryJournalValidationResult {
	ok: boolean;
	rawIssn?: string;
	issn?: string;
	validIssn?: boolean;
	claimedVenue?: string;
	crossrefJournal?: string;
	crossrefIssns?: string[];
	venueSimilarity?: number;
	journalMetadata?: JournalMetadataResult;
	issues: JournalValidationIssue[];
	sourcesChecked: string[];
}

export declare function normalizeIssn(value: unknown): string | undefined;
export declare function validateIssnChecksum(issn: unknown): boolean;
export declare function compareJournalNames(
	claimed: unknown,
	canonicalTitles: string | readonly string[],
): JournalComparisonResult;
export declare function lookupJournalMetadata(
	query: string | JournalLookupQuery,
	options?: JournalLookupOptions,
): Promise<JournalMetadataResult>;
export declare function validateEntryJournal(
	entry: Record<string, unknown>,
	crossrefMessage?: Record<string, unknown>,
	options?: EntryJournalValidationOptions,
): Promise<EntryJournalValidationResult>;
