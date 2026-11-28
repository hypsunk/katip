// Literatür profilleri, PRISMA aritmetiği ve raporlama standartları.
export interface LiteratureProfile {
	id: string;
	kind: "deep" | "literatur";
	label: string;
	version: number;
	minIndexFamilies: number;
	pilotSamples: [number, number] | null;
	doubleScreening: "optional" | "sample" | "full-text-sample";
	secondAssessorFraction: number;
	requiresProtocol: boolean;
	requiresGrade: boolean;
	requiresQuality: boolean;
	requiresChecklists: string[];
	requiresPcc?: boolean;
	requiresCharting?: boolean;
	requiresIdentityEvidence?: boolean;
	requiresPublicationLog?: boolean;
	requiresPreviousOutput?: boolean;
	requiresSearchLog: boolean;
	requiresTrace?: string[];
	statement: string;
}

export interface PrismaCounts {
	identified: number;
	duplicates: number;
	screened: number;
	excluded_title_abstract: number;
	reports_sought: number;
	not_retrieved: number;
	assessed_fulltext: number;
	excluded_fulltext_by_reason: Record<string, number>;
	excluded_fulltext: number;
	included_reports: number;
	included_studies: number | null;
	awaiting: number;
	pending_retrieval: number;
}

export declare const PROFILE_VERSION: 1;
export declare const PROFILE_IDS: string[];
export declare const LITERATUR_PROFILE_IDS: string[];
export declare const PROFILES: Record<string, LiteratureProfile>;
export declare const SCREENING_REASONS: string[];
export declare const QUALITY_TOOLS: string[];
export declare const REPORTING_ONLY_STANDARDS: string[];
export declare const CERTAINTY_LEVELS: string[];
export declare const GRADE_DOWNGRADE_DOMAINS: string[];
export declare const GRADE_UPGRADE_DOMAINS: string[];
export declare const CHECKLIST_REGISTRY: Record<string, { standard: string; itemCount: number; allowsSubItems: boolean; note: string }>;

export declare function getProfile(id: string): LiteratureProfile;
export declare function secondAssessorSampleSize(profileId: string, population: number): number;
export declare function computePrisma(input: {
	acquisitions?: unknown[];
	decisions?: Record<string, unknown>[];
	reports?: { id: string; studyId?: string | null }[];
	readonly [key: string]: unknown;
}): { counts: PrismaCounts; problems: string[] };
export declare function dedupeObservations(observations: Record<string, unknown>[]): {
	unique: { key: string; record: Record<string, unknown>; platforms: string[] }[];
	unkeyed: Record<string, unknown>[];
	duplicates: number;
};
export declare function checkProfileCompleteness(input: {
	profile: string;
	indexFamilies?: string[];
	requestedSource?: string;
	actualSource?: string;
	decisionPopulation?: number;
	secondPassAssessorIds?: string[];
	secondPassSawPrimaryDecisions?: boolean;
	protocolArtifactRef?: string;
	previousOutputDigest?: string;
	traces?: Record<string, unknown[]>;
}): { profileId: string; problems: string[]; notes: string[]; ok: boolean };
export declare function validateQualityAssessment(
	assessment: Record<string, unknown> & { tool: string; reportId: string; domains: Record<string, unknown>[]; assessor?: { id?: string } },
	input?: { reportIds?: string[] },
): { ok: boolean; problems: string[] };
export declare function validateGradeRow(row: Record<string, unknown>, input?: { outcomeIds?: string[] }): { ok: boolean; problems: string[] };
export declare function checklistItemsFor(standard: string): string[];
export declare function validateChecklist(
	record: Record<string, unknown> & { standard: string; itemId: string; status: string; artifactRefs?: string[]; assessor?: { id?: string } },
	input?: { artifactPaths?: string[] },
): { ok: boolean; problems: string[] };
export declare function validateProtocolChange(change: Record<string, unknown>): { ok: boolean; problems: string[] };
export declare function standardsDigest(value: unknown): string;
