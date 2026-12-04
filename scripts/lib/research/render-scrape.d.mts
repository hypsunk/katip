import type { LintResult } from "./output-linter.mjs";

export declare const SCRAPE_DISCOVERY_CHANNELS: readonly string[];
export declare const EN_ONLY_DISCOVERY_CHANNELS: readonly string[];
export declare const MULTILINGUAL_DISCOVERY_CHANNELS: readonly string[];
export declare const SCRAPE_EXTENDED_DISCOVERY_CHANNELS: readonly string[];
export declare const SCRAPE_DOI_MATRIX_CHANNELS: readonly string[];

export interface ScrapeRecord {
	title: string;
	authors: string[];
	year: number | null;
	venue: string | null;
	volume?: string | null;
	issue?: string | null;
	pages?: string | null;
	type?: string | null;
	doi: string | null;
	doiUrl: string | null;
	arxivId: string | null;
	pmid: string | null;
	pmcid: string | null;
	language?: string | null;
	oaStatus?: string | null;
	license?: string | null;
	version?: string | null;
	abstract: string | null;
	url: string | null;
	publisherUrl?: string | null;
	fullTextUrls?: string[];
	pdfUrls?: string[];
	repositoryUrls?: string[];
	sources: string[];
	queryVariants?: string[];
	preprintOfDoi?: string | null;
	publishedVersionDoi?: string | null;
	doiResolution?: "existing" | "arxiv" | "crossref" | "openalex" | "unresolved";
	conflicts?: string[];
	integrity?: string | null;
	isRetracted?: boolean;
	issn?: string | null;
}

export interface ScrapeScopeRow {
	label: string;
	query: string;
	status: "ok" | "empty" | "error" | "blocked" | "partial_error" | "n/a";
	returned: number | null;
}

export interface ScrapeProvenanceRow {
	stage: string;
	source: string;
	effectiveSource?: string;
	language: string;
	query: string;
	status: "ok" | "empty" | "error" | "blocked" | "n/a";
	returned: number | null;
	linked?: string;
	reason: string;
}

export interface ScrapeBundlePaths {
	slug: string;
	reportPath: { relative: string; absolute: string };
	provenancePath: { relative: string; absolute: string };
	bibPath: { relative: string; absolute: string };
	jsonPath: { relative: string; absolute: string };
	csvPath: { relative: string; absolute: string };
}

export declare function allocateScrapePaths(workspaceRoot: string, baseSlug: string): ScrapeBundlePaths;

export declare function writeScrapeBundle(
	allocated: ScrapeBundlePaths,
	contents: {
		report?: string;
		provenance?: string;
		bib?: string;
		json?: string;
		csv?: string;
	},
): void;

export declare function formatApa7Citation(record: ScrapeRecord, index: number, options?: { locale?: string; abbreviateAuthors?: boolean }): string;

export declare function sanitizeHomePath(text: string): string;

export declare function renderScrapeOutputs(input: {
	slug: string;
	topic: string;
	date?: string;
	queries: {
		turkishDirect: string;
		turkishSynonym: string | null;
		englishDirect: string;
		englishSynonym: string | null;
	};
	scopeRows: ScrapeScopeRow[];
	windowNotes?: string;
	records: ScrapeRecord[];
	provenanceRows: ScrapeProvenanceRow[];
	doiStats?: { resolved: number; unresolved: number };
	reportRelativePath?: string;
	provenanceRelativePath?: string;
	bibRelativePath?: string;
	jsonRelativePath?: string;
	csvRelativePath?: string;
	citationStyle?: string;
	locale?: string;
	integritySummary?: {
		total: number;
		retracted: number;
		concern: number;
		corrected: number;
		unverified: number;
		retractionWatchLoaded?: boolean;
	};
	integrityWarnings?: string[];
}): {
	report: string;
	provenance: string;
	digest: string;
	lint: LintResult;
};
