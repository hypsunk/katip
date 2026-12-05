import type { AuthorProfile } from "./author-identity.mjs";

export declare const DEFAULT_REFERENCE_LIBRARY_RELATIVE = "outputs/.library/references.json";

export type ReferenceSourceFormat = "bibtex" | "csl-json" | "manual";

export interface ReferenceLibraryEntry {
	citekey: string;
	title: string;
	authors: string[];
	authorProfiles?: AuthorProfile[];
	year?: number | null;
	venue?: string | null;
	volume?: string | null;
	issue?: string | null;
	pages?: string | null;
	doi?: string | null;
	url?: string | null;
	pmid?: string | null;
	pmcid?: string | null;
	type?: string | null;
	publisher?: string | null;
	publisherPlace?: string | null;
	genre?: string | null;
	edition?: string | null;
	abstract?: string | null;
	integrity?: string | null;
	sourceFormat?: ReferenceSourceFormat;
	addedAt?: string;
}

export interface ReferenceLibraryDocument {
	schemaVersion: 1;
	updatedAt: string | null;
	entries: ReferenceLibraryEntry[];
}

export interface ImportReferencesInput {
	workspace: string;
	inputPath: string;
	libraryPath?: string;
}

export interface ImportReferencesResult {
	libraryPath: string;
	format: "bibtex" | "csl-json";
	parsed: number;
	added: number;
	updated: number;
	total: number;
	entries: ReferenceLibraryEntry[];
}

export interface LibraryRecordInput {
	citekey?: string | null;
	title?: string | null;
	authors?: readonly (string | { family?: string; given?: string; literal?: string; name?: string; orcid?: string; ORCID?: string })[] | null;
	authorProfiles?: readonly AuthorProfile[] | null;
	year?: number | string | null;
	venue?: string | null;
	journal?: string | null;
	volume?: string | number | null;
	issue?: string | number | null;
	pages?: string | null;
	doi?: string | null;
	doiUrl?: string | null;
	url?: string | null;
	publisherUrl?: string | null;
	openAccessPdf?: string | null;
	pmid?: string | null;
	pmcid?: string | null;
	type?: string | null;
	publisher?: string | null;
	publisherPlace?: string | null;
	genre?: string | null;
	edition?: string | null;
	abstract?: string | null;
	integrity?: string | null;
	sourceFormat?: ReferenceSourceFormat;
	addedAt?: string;
}

export interface UpsertRecordsInput {
	workspace: string;
	records: readonly LibraryRecordInput[];
	libraryPath?: string;
}

export interface UpsertRecordsResult {
	libraryPath: string;
	processed: number;
	added: number;
	updated: number;
	total: number;
	entries: ReferenceLibraryEntry[];
}

export interface ResolvedReferenceSource {
	index: number;
	citekey: string;
	entry: ReferenceLibraryEntry;
	citation: string;
}

export interface FormatReferenceEntryOptions {
	style?: import("./csl-formatter.mjs").CslStyle | string | null;
	locale?: import("./csl-formatter.mjs").CslLocale | string | null;
}

export interface ResolveCitekeysOptions {
	appendBibliography?: boolean;
	probeOnly?: boolean;
	skipSourceCitations?: boolean;
	startingIndex?: number;
	existingCitekeyToIndex?: Record<string, number>;
	style?: import("./csl-formatter.mjs").CslStyle | string | null;
	locale?: import("./csl-formatter.mjs").CslLocale | string | null;
}

export interface ResolveCitekeysResult {
	markdown: string;
	resolvedSources: ResolvedReferenceSource[];
	citekeyToIndex: Record<string, number>;
	unresolvedCitekeys: string[];
	style: import("./csl-formatter.mjs").CslStyle;
	locale: import("./csl-formatter.mjs").CslLocale;
}

export declare function parseBibtex(text: string): ReferenceLibraryEntry[];

export declare function parseCslJson(
	input: string | readonly unknown[] | { items: readonly unknown[] },
): ReferenceLibraryEntry[];

export declare function readReferenceLibrary(
	workspace: string,
	libraryPath?: string,
): ReferenceLibraryDocument;

export declare function importReferencesToLibrary(
	input: ImportReferencesInput,
): ImportReferencesResult;

export declare function upsertRecordsToLibrary(
	input: UpsertRecordsInput,
): UpsertRecordsResult;

export declare function formatReferenceEntry(
	entry: ReferenceLibraryEntry,
	options?: FormatReferenceEntryOptions,
): string;

export declare function resolveCitekeysInMarkdown(
	markdown: string,
	entries: readonly ReferenceLibraryEntry[],
	options?: ResolveCitekeysOptions,
): ResolveCitekeysResult;

export interface CollectPublishedLibraryOptions {
	publishedOnly?: boolean;
	scopedSources?: readonly LibraryRecordInput[] | null;
	synthesis?: {
		includedRecordIds?: readonly string[];
		citedRecordIds?: readonly string[];
		[key: string]: unknown;
	} | null;
	inventory?: {
		records?: readonly Record<string, unknown>[];
		sources?: readonly Record<string, unknown>[];
		[key: string]: unknown;
	} | null;
}

export declare function collectPublishedLibraryRecords(
	workspace: string,
	state: import("./types.mjs").RunState,
	options?: CollectPublishedLibraryOptions,
): LibraryRecordInput[];
