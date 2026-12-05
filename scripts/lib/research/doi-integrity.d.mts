import type { EntryJournalValidationResult } from "./journal-validation.mjs";
import type { DoiMetadataMatchResult } from "./reference-hallucination.mjs";

export declare const CROSSREF_BASE: string;
export declare const DATACITE_BASE: string;
export declare const OPENALEX_BASE: string;
export declare const CROSSREF_USER_AGENT: string;
export declare const EUROPE_PMC_REST_BASE: string;
export declare const RETRACTION_WATCH_URL: string;
export declare const RETRACTION_WATCH_ENV: string;
export declare const RETRACTION_WATCH_TTL_MS: number;
export declare const RETRACTION_WATCH_TIMEOUT_MS: number;
export declare const DEFAULT_REQUEST_TIMEOUT_MS: number;
export declare const EUROPE_PMC_INTEGRITY_TIMEOUT_MS: number;
export declare const CROSSREF_BATCH_CHUNK_SIZE: number;
export declare const CROSSREF_BATCH_CONCURRENCY: number;
export declare const DATACITE_CONCURRENCY: number;
export declare const OPENALEX_DOI_CHUNK_SIZE: number;
export declare const EUROPE_PMC_BATCH_CHUNK_SIZE: number;
export declare const NON_CROSSREF_DOI_PREFIXES: readonly string[];
export declare const BIOMEDICAL_INTEGRITY_SOURCES: ReadonlySet<string>;

export type IntegrityStatus =
	| "corrected"
	| "clean"
	| "expression_of_concern"
	| "reinstated"
	| "retracted"
	| "unknown";

export type ReferenceIntegrityStatus =
	| "verified"
	| "retracted"
	| "concern"
	| "corrected"
	| "not_found"
	| "metadata_mismatch"
	| "unverified";

export interface IntegrityNotice {
	date?: string;
	label?: string;
	noticeDoi?: string;
	source: string;
	type: string;
}

export interface RetractionWatchEntry {
	date?: string;
	nature?: string;
	noticeDoi?: string;
	reason?: string;
}

export interface RetractionWatchLoadOptions {
	cachePath?: string;
	offlineOnly?: boolean;
	allowDownload?: boolean;
	requireOptIn?: boolean;
	fetchFn?: typeof fetch;
	timeoutMs?: number;
}

export interface RetractionWatchLoadResult {
	index: Map<string, RetractionWatchEntry> | undefined;
	loaded: boolean;
	count: number;
	cachePath: string;
	fromCache: boolean;
	note?: string;
}

export interface RequestPacer {
	<T>(minGapMs: number, run: () => Promise<T>): Promise<T>;
}

export interface CrossrefFetchOptions {
	endpoints?: string[];
	fetchFn?: typeof fetch;
	mailto?: string;
	timeoutMs?: number;
	pacer?: RequestPacer;
	signal?: AbortSignal;
	maxAttempts?: number;
	baseDelayMs?: number;
	maxDelayMs?: number;
	sleepFn?: (ms: number) => Promise<void>;
}

export interface EuropePmcFetchOptions {
	endpoints?: string[];
	fetchFn?: typeof fetch;
	timeoutMs?: number;
	synonym?: string;
	signal?: AbortSignal;
	fetchJsonFn?: (url: URL) => Promise<Record<string, unknown>>;
	fetchPostJsonFn?: (url: URL, formParams: Record<string, string>, signal?: AbortSignal) => Promise<Record<string, unknown>>;
}

export interface DoiIntegrityRecord {
	doi: string;
	status: IntegrityStatus;
	isRetracted: boolean;
	notices: IntegrityNotice[];
	europePmc?: { pmid?: string; comments?: number };
	retractionWatch?: { reason?: string; nature?: string };
	url: string;
	[key: string]: unknown;
}

export interface ReferenceIntegrityInput {
	citekey?: string | null;
	title?: string | null;
	authors?: readonly (string | { family?: string; given?: string; literal?: string; name?: string })[] | null;
	year?: number | string | null;
	venue?: string | null;
	journal?: string | null;
	issn?: string | null;
	ISSN?: string | null;
	doi?: string | null;
	doiUrl?: string | null;
	DOI?: string | null;
	url?: string | null;
	pmid?: string | number | null;
	pmcid?: string | null;
	source?: string | null;
	sources?: readonly string[] | null;
	provider?: string | null;
	biomedical?: boolean | null;
	retracted?: boolean | null;
	isRetracted?: boolean | null;
	[key: string]: unknown;
}

export interface VerifyReferencesIntegrityOptions {
	offlineOnly?: boolean;
	cachePath?: string;
	fetchFn?: typeof fetch;
	fetchImpl?: typeof fetch;
	mailto?: string;
	timeoutMs?: number;
	europePmcTimeoutMs?: number;
	crossrefBatchSize?: number;
	crossrefConcurrency?: number;
	europePmcBatchSize?: number;
	doiLessConcurrency?: number;
	biomedicalDois?: Iterable<string>;
	pacer?: RequestPacer;
	checkEuropePmc?: boolean;
	checkDoiLess?: boolean;
	checkMetadataMatch?: boolean;
	checkJournals?: boolean;
	checkJournalStatus?: boolean;
	allowRetractionWatchDownload?: boolean;
	signal?: AbortSignal;
	onProgress?: (progress: { completed: number; total: number; current?: string }) => void;
}

export interface ReferenceIntegrityItem {
	citekey?: string;
	title?: string;
	doi?: string;
	rawDoi?: string;
	status: ReferenceIntegrityStatus;
	isRetracted: boolean;
	notices: IntegrityNotice[];
	sourcesChecked: string[];
	url?: string;
	crossrefTitle?: string;
	retractionWatch?: { reason?: string; nature?: string };
	europePmc?: { pmid?: string; comments?: number };
	matchMethod?: "fuzzy_metadata";
	confidence?: number;
	resolvedDoi?: string;
	matchedTitle?: string;
	matchedAuthors?: string[];
	matchedYear?: number;
	suspectedHallucination?: boolean;
	metadataMatch?: DoiMetadataMatchResult;
	journalCheck?: EntryJournalValidationResult;
	reason?: string;
	error?: string;
}

export interface ReferenceIntegritySummary {
	total: number;
	verified: number;
	retracted: number;
	concern: number;
	corrected: number;
	notFound: number;
	unverified: number;
	metadataMismatch: number;
	journalWarnings: number;
}

export interface ReferenceIntegrityReport {
	summary: ReferenceIntegritySummary;
	results: ReferenceIntegrityItem[];
	notes: string[];
	retractionWatchLoaded: boolean;
	retractionWatchCount: number;
}

export declare class IntegrityRequestError extends Error {
	readonly status: number;
	readonly retryAfterMs?: number;
	constructor(message: string, status: number, retryAfterMs?: number);
}

export declare function resolveCrossrefMailto(explicitMailto?: string): string | undefined;
export declare function isNonCrossrefDoiPrefix(doi: unknown): boolean;
export declare function isBiomedicalIntegrityEntry(entry: ReferenceIntegrityInput): boolean | undefined;
export declare function normalizeIntegrityDoi(value: unknown): string | undefined;
export declare function parseDois(input: string): string[];
export declare function noticeStatus(type: string): IntegrityStatus | undefined;
export declare function noticeTypeForStatus(status: IntegrityStatus): string;
export declare function crossrefNotices(message: Record<string, unknown>): IntegrityNotice[];
export declare function europePmcNotices(result: Record<string, unknown>): { comments: number; notices: IntegrityNotice[] };
export declare function defaultRetractionWatchCachePath(): string;
export declare function retractionWatchCacheFresh(cachePath: string, ttlMs?: number): boolean;
export declare function downloadRetractionWatch(
	cachePath: string,
	options?: { fetchFn?: typeof fetch; timeoutMs?: number },
): Promise<string>;
export declare function retractionWatchIndexFromCsv(text: string): Map<string, RetractionWatchEntry>;
export declare function readCachedRetractionWatchIndex(cachePath: string): Map<string, RetractionWatchEntry>;
export declare function loadRetractionWatch(options?: RetractionWatchLoadOptions): Promise<RetractionWatchLoadResult>;
export declare function fetchCrossrefMessage(
	doi: string,
	options?: CrossrefFetchOptions,
): Promise<Record<string, unknown> | undefined>;
export declare function fetchCrossrefBatch(
	dois: readonly string[],
	options?: CrossrefFetchOptions,
): Promise<Map<string, Record<string, unknown>>>;
export declare function fetchDataCiteDoiRecord(
	doi: string,
	options?: CrossrefFetchOptions,
): Promise<Record<string, unknown> | undefined>;
export declare function fetchOpenAlexDoiBatch(
	dois: readonly string[],
	options?: CrossrefFetchOptions & { openAlexApiKey?: string },
): Promise<Map<string, Record<string, unknown>>>;
export declare function fetchEuropePmcResult(
	doi: string,
	options?: EuropePmcFetchOptions,
): Promise<Record<string, unknown> | undefined>;
export declare function fetchEuropePmcBatch(
	dois: readonly string[],
	options?: EuropePmcFetchOptions,
): Promise<Map<string, Record<string, unknown>>>;
export declare function buildDoiIntegrityResult(
	doi: string,
	message: Record<string, unknown> | undefined,
	europePmcResult: Record<string, unknown> | undefined,
	retractionWatch: Map<string, RetractionWatchEntry> | undefined,
): { found: boolean; result: DoiIntegrityRecord };
export declare function verifyReferencesIntegrity(
	entries: readonly ReferenceIntegrityInput[],
	options?: VerifyReferencesIntegrityOptions,
): Promise<ReferenceIntegrityReport>;
export declare function formatIntegrityReportTurkish(report: ReferenceIntegrityReport): string;
