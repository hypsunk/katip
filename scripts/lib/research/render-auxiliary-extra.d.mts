import type { TSchema } from "typebox";
import type { LintIssue } from "./output-linter.mjs";

export interface AuxiliarySourceLink {
	title: string;
	url: string;
	authors?: string[];
	year?: number;
	doi?: string;
	venue?: string;
}

export declare function formatAuxSourceLine(source: AuxiliarySourceLink, index: number): string;
export declare function sanitizeSectionBody(raw: unknown, parentHeading?: string): string;

export interface TekrarlaPayload {
	schemaVersion: 1;
	title: string;
	paperRef: string;
	repoRef: string;
	date?: string;
	environment: string;
	claimsMatrix: Array<{
		claim: string;
		dataset: string;
		metric: string;
		codePath: string;
		status: string;
	}>;
	checks: string[];
	rawOutputPaths: string[];
	gaps: string[];
	sources: AuxiliarySourceLink[];
}

export interface OneriPayload {
	schemaVersion: 1;
	title: string;
	degreeLevel: "yüksek lisans" | "doktora" | "makale";
	date?: string;
	problemStatement: string;
	purposeAndSignificance: string;
	researchQuestions: string[];
	hypothesesOrAssumptions: string[];
	literatureGapSummary: string;
	methodologyPlan: string;
	ethicsAndKvkkChecklist: {
		ethicsApprovalRequired: boolean;
		kvkkScope: string;
		informedConsentPlan: string;
		dataRetentionPlan: string;
		notes?: string;
	};
	timeline: Array<{
		phase: string;
		period: string;
		deliverable: string;
	}>;
	expectedContributions: string[];
	limitations: string[];
	sources: AuxiliarySourceLink[];
}

export declare const TEKRARLA_SCHEMA: TSchema;

export declare function renderTekrarla(
	payload: TekrarlaPayload,
	date: string,
): { markdown: string; requiredHeadings: string[] };

export declare const ONERI_SCHEMA: TSchema;

export declare function renderOneri(
	payload: OneriPayload,
	date: string,
): { markdown: string; requiredHeadings: string[] };

export declare function renderAuxiliaryProvenance(input: {
	docKind: string;
	slug: string;
	payload: {
		title?: string;
		date?: string;
		sources?: AuxiliarySourceLink[];
	} | null | undefined;
	date: string;
}): string;

export interface CheckAuxiliaryCitationBoundsOptions {
	docKind?: string;
}

export declare function checkAuxiliaryCitationBounds(
	markdown: string,
	sourceCount: number,
	options?: CheckAuxiliaryCitationBoundsOptions,
): LintIssue[];
