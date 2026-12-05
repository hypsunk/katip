import type { ResearchInventory } from "./inventory.mjs";
import type { LintResult } from "./output-linter.mjs";
import type {
	QuickScanEvidenceStrength,
	QuickScanJudgment,
	QuickScanReadingDepth,
	QuickScanScore,
	QuickScanSummary,
	QuickScanTakeaway,
	QuickScanTheme,
	QuickScanWebNote,
} from "./quick-scan-schema.mjs";
import {
	QUICK_SCAN_JUDGMENT_SCHEMA,
	QUICK_SCAN_RELEVANCE_THRESHOLD,
	QUICK_SCAN_REQUIRED_HEADINGS,
	QUICK_SCAN_SUPPORTING_THRESHOLD,
	coerceJudgmentNumbers,
	validateQuickScanJudgment,
} from "./quick-scan-schema.mjs";

export {
	QUICK_SCAN_JUDGMENT_SCHEMA,
	QUICK_SCAN_RELEVANCE_THRESHOLD,
	QUICK_SCAN_REQUIRED_HEADINGS,
	QUICK_SCAN_SUPPORTING_THRESHOLD,
	coerceJudgmentNumbers,
	validateQuickScanJudgment,
};
export type {
	QuickScanEvidenceStrength,
	QuickScanJudgment,
	QuickScanReadingDepth,
	QuickScanScore,
	QuickScanSummary,
	QuickScanTakeaway,
	QuickScanTheme,
	QuickScanWebNote,
};

export declare function renderQuickScanReport(input: {
	inventory: ResearchInventory;
	judgment: unknown;
	date?: string;
	citationStyle?: string;
	locale?: string;
}): {
	final: string;
	provenance: string;
	digest: string;
	verificationStatus: "PASS WITH NOTES" | "BLOCKED";
	verificationNotes: string[];
	lint: LintResult;
	stats: {
		rawCount: number;
		uniqueCount: number;
		passingCount: number;
		displayedCount: number;
		fullTextCount: number;
	};
};
