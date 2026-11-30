// Çok bölümlü tez çalışma alanı ve kaynakça birleştirici tip tanımları.
export interface ThesisChapterSpec {
	file: string;
	title?: string;
}

export interface ThesisManifest {
	schemaVersion: 1;
	slug: string;
	title: string;
	author?: string;
	advisor?: string;
	university?: string;
	institute?: string;
	department?: string;
	degree?: string;
	date?: string;
	ethicsStatement?: string;
	conflictStatement?: string;
	authorContributions?: string;
	abstractTr?: string;
	keywordsTr?: string[];
	abstractEn?: string;
	keywordsEn?: string[];
	citationStyle?: import("./csl-formatter.mjs").CslStyle;
	locale?: import("./csl-formatter.mjs").CslLocale;
	profile?: string;
	sourceProposalSlug?: string;
	sourceLiteratureSlug?: string;
	chapters: ThesisChapterSpec[];
}

export interface ThesisChapterStatus {
	file: string;
	title: string;
	exists: boolean;
	wordCount: number;
	status: "bos" | "taslak";
}

export interface ThesisStatusResult {
	slug: string;
	title: string;
	dir: string;
	manifestPath: string;
	outputPath: string;
	assembled: boolean;
	totalWords: number;
	chapters: ThesisChapterStatus[];
}

export interface InitThesisInput {
	workspace: string;
	slug: string;
	title?: string;
	author?: string;
	advisor?: string;
	university?: string;
	institute?: string;
	department?: string;
	degree?: string;
	date?: string;
	ethicsStatement?: string;
	conflictStatement?: string;
	authorContributions?: string;
	abstractTr?: string;
	keywordsTr?: string[];
	abstractEn?: string;
	keywordsEn?: string[];
	citationStyle?: import("./csl-formatter.mjs").CslStyle | string;
	locale?: import("./csl-formatter.mjs").CslLocale | string;
	profile?: string;
	libraryPath?: string;
	fromProposalSlug?: string;
	fromLiteratureSlug?: string;
	chapters?: ThesisChapterSpec[];
}

export type ThesisWorkspaceInitOptions = InitThesisInput;

export interface InitThesisChapterResult {
	file: string;
	title: string;
	path: string;
}

export interface InitThesisResult {
	slug: string;
	dir: string;
	manifestPath: string;
	chapters: InitThesisChapterResult[];
	literatureImport?: { source: "inventory" | "publication" | "none"; recordCount: number };
}

export interface AssembleThesisInput {
	workspace: string;
	slug: string;
	libraryPath?: string;
	outPath?: string;
	citationStyle?: import("./csl-formatter.mjs").CslStyle | string;
	locale?: import("./csl-formatter.mjs").CslLocale | string;
}

export interface AssembledChapterSummary {
	file: string;
	title: string;
	wordCount: number;
	localSourceCount: number;
	citekeyCount: number;
}

export interface AssembleThesisResult {
	slug: string;
	outputPath: string;
	provenancePath: string;
	inventoryPath: string;
	chapterCount: number;
	totalSources: number;
	dedupedSources: number;
	unresolvedCitekeys: string[];
	profile?: string;
	citationStyle: import("./csl-formatter.mjs").CslStyle;
	locale: import("./csl-formatter.mjs").CslLocale;
	consistency: import("./consistency-check.mjs").ConsistencyResult;
	chapters: AssembledChapterSummary[];
}

export declare const THESIS_SCHEMA_VERSION: 1;
export declare const DEFAULT_THESIS_CHAPTERS: readonly ThesisChapterSpec[];
export declare function thesisWorkspaceDir(workspace: string, slug: string): string;
export declare function readThesisManifest(workspace: string, slug: string): ThesisManifest;
export declare function thesisStatus(input: { workspace: string; slug: string }): ThesisStatusResult;
export declare function initThesisWorkspace(input: InitThesisInput): InitThesisResult;
export declare function assembleThesis(input: AssembleThesisInput): AssembleThesisResult;
