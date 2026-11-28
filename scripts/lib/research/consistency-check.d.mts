export interface ConsistencyIssue {
	code: string;
	message: string;
}

export interface ConsistencyOptions {
	knownCitekeys?: string[];
	expectedCitationCount?: number;
}

export interface ConsistencyStats {
	citedNumbers: number[];
	definedReferences: number;
	orphanReferences: Array<number | string>;
	unresolvedCitekeys: string[];
	tableCaptions: number[];
	figureCaptions: number[];
	brokenTableRefs: number[];
	brokenFigureRefs: number[];
	numberingIssues: string[];
}

export interface ConsistencyResult {
	ok: boolean;
	errors: ConsistencyIssue[];
	warnings: ConsistencyIssue[];
	stats: ConsistencyStats;
}

export declare function checkDocumentConsistency(markdown: string, options?: ConsistencyOptions): ConsistencyResult;
