export interface LintIssue {
	code: string;
	message: string;
}

export interface LintOptions {
	requiredHeadings?: string[];
	requireCitations?: boolean;
	language?: "tr" | "any";
	minSectionSentences?: number;
	strictConsistency?: boolean;
	knownCitekeys?: string[];
	expectedCitationCount?: number;
	mode?: "default" | "scrape";
}

export interface LintResult {
	ok: boolean;
	errors: LintIssue[];
	warnings: LintIssue[];
}

export declare function lintRenderedReport(markdown: string, options?: LintOptions): LintResult;
