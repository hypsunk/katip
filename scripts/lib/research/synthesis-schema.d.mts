import type { TSchema } from "typebox";
import type { RepairErrorItem } from "./normalize-json.mjs";
import type { ResearchSynthesis } from "./render.mjs";

export declare const RESEARCH_SYNTHESIS_SCHEMA: TSchema;
export declare const REVIEW_REPORT_SCHEMA: TSchema;

export interface ReviewFinding {
	id: string;
	severity: "FATAL" | "MAJOR" | "MINOR";
	section?: string;
	quote?: string;
	reason: string;
	fix?: string;
}

export interface ReviewReport {
	schemaVersion: 1;
	candidateDigest?: string;
	summary: string;
	strengths: Array<{ id: string; text: string }>;
	findings: ReviewFinding[];
	questions: Array<{ id: string; text: string }>;
	decision: string;
	revisionPlan: string[];
	sourcesChecked?: Array<{ title: string; url: string }>;
}

export type ValidationOutcome<T> =
	| { ok: true; value: T; errors: []; feedback: "" }
	| { ok: false; value: null; errors: RepairErrorItem[]; feedback: string };

export declare function validateResearchSynthesis(
	raw: unknown,
	options?: { claimIds?: string[] },
): ValidationOutcome<ResearchSynthesis>;

export declare function validateReviewReport(
	raw: unknown,
	options?: { expectedCandidateDigest?: string },
): ValidationOutcome<ReviewReport>;

export declare function renderReviewMarkdown(review: ReviewReport): string;
