// Kalıcı araştırma koşusu durumu ve aşama checkpoint'leri.
import type {
	ResumeContext,
	RunStage,
	RunState,
	RunStatusSummary,
	StageGateResult,
	ValidationReport,
} from "./types.mjs";

export declare const RUN_SCHEMA_VERSION: 1;
export declare const RUN_PROFILE_VERSION: number;
export declare const RUN_STAGES: readonly RunStage[];
export declare const RUN_WORKFLOWS: readonly string[];
export declare const LITERATUR_MODES: readonly string[];
export declare const LITERATUR_MODE_ALIASES: Readonly<Record<string, string>>;

export declare function normalizeLiteraturMode(raw: unknown): string | null;
export declare function stripSlugRunSuffix(slug: string): string;
export declare function foldSlugText(value: string): string;
export declare function selectSlugWords(value: string, maxWords?: number): string[];
export declare function normalizeResearchSlug(raw: string, maxWords?: number): string;
export declare function runPaths(workspaceRoot: string, slug: string): Record<string, string>;
export declare function allocateSlug(workspaceRoot: string, topic: string, options?: { mode?: string | null }): string;
export declare function stateDigest(state: RunState): string;
export declare function readRun(workspace: string, slug: string): RunState;
export declare function createRun(input: {
	workspace: string;
	workflow: string;
	mode?: string | null;
	topic: string;
}): RunState;
export declare function lastStepFor(state: RunState, stage: RunStage): RunState["steps"][number] | undefined;
export declare function stepFor(state: RunState, stage: RunStage, attempt: number): RunState["steps"][number] | undefined;
export declare function computeInputDigest(state: RunState, stage: RunStage, attempt: number): string;
export declare function withRunClaim(
	workspaceRoot: string,
	slug: string,
	callback: (state: RunState, paths: Record<string, string>) => RunState | Promise<RunState>,
): Promise<RunState>;
export declare function verificationCoversDraft(draftMarkdown: string | undefined, verificationMarkdown: string | undefined, minRatio?: number): boolean;
export declare function beforeStage(input: {
	workspace: string;
	slug: string;
	stage: RunStage;
	attempt: number;
}): StageGateResult;
export declare function submitStage(input: {
	workspace: string;
	slug: string;
	stage: RunStage;
	attempt: number;
	proposalPath: string;
	inputDigest: string;
}): Promise<RunState>;
export declare function resumeRun(input: { workspace: string; slug: string }): ResumeContext;
export declare function reviseCandidate(input: {
	workspace: string;
	slug: string;
	reviewDigest?: string;
	verifyDigest?: string;
	reason: string;
}): Promise<RunState>;
export declare function checkRun(input: { workspace: string; slug: string }): ValidationReport;
export declare function runStatus(input: { workspace: string; slug: string }): RunStatusSummary;
export declare function updateRunMetadata(
	input: { workspace: string; slug: string },
	mutate: (state: RunState) => void,
): Promise<RunState>;
export { acquireClaim } from "./lock.mjs";
