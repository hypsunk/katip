import type { ResearchInventory } from "./inventory.mjs";
import type { SchemaObject } from "./schemas.mjs";

export declare const QUICK_SCAN_RELEVANCE_THRESHOLD: 85;
export declare const QUICK_SCAN_SUPPORTING_THRESHOLD: 70;
export declare const QUICK_SCAN_REQUIRED_HEADINGS: readonly string[];
export declare const QUICK_SCAN_JUDGMENT_SCHEMA: SchemaObject;

export type QuickScanEvidenceStrength = "güçlü" | "orta" | "sınırlı" | "çelişkili";
export type QuickScanReadingDepth = "full_text" | "abstract_only";

export interface QuickScanScore {
	recordId: string;
	relevance: number;
	reason: string;
}

export interface QuickScanSummary {
	recordId: string;
	summary: string;
	readingDepth?: QuickScanReadingDepth;
	studyDesign?: string;
	effectDirection?: string;
	methodology?: string;
	sampleOrSetting?: string;
	keyFindings?: string[];
	caveat?: string;
}

export interface QuickScanTakeaway {
	text: string;
	recordIds: string[];
	singleSource?: boolean;
	weakEvidence?: boolean;
	evidenceLevel?: QuickScanEvidenceStrength;
}

export interface QuickScanTheme {
	heading: string;
	explanation: string;
	recordIds: string[];
	evidenceStrength?: QuickScanEvidenceStrength;
}

export interface QuickScanWebNote {
	url: string;
	title: string;
	keyFinding: string;
}

export interface QuickScanJudgment {
	schemaVersion: 1;
	title: string;
	question: string;
	directAnswer?: string;
	directAnswerBlocks?: Array<{ text: string; recordIds: string[] }>;
	themes?: QuickScanTheme[];
	practicalGuidance?: string[];
	openQuestions?: string[];
	scores: QuickScanScore[];
	summaries: QuickScanSummary[];
	takeaways: QuickScanTakeaway[];
	limitations: string[];
	webNotes?: QuickScanWebNote[];
	readFullTextIds?: string[];
	unscoredPolicy?: "strict" | "exclude_below_threshold";
}

export declare function coerceJudgmentNumbers<T>(value: T): T;

export declare function validateQuickScanJudgment(
	rawJudgment: unknown,
	inventory: ResearchInventory,
): {
	ok: boolean;
	value: QuickScanJudgment | null;
	errors: { path: string; message: string }[];
	feedback: string;
};
