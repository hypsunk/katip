// Kanıt paketi tipleri. Motor bilimsel hüküm üretmez; bu tipler yalnız kayıt
// biçimini ve programın denetlediği bağlantıları tanımlar.

export type SourceIntegrity = "clean" | "retracted" | "expression_of_concern" | "corrected" | "unknown";
export type SnapshotOrigin = "tool_output" | "imported_file";
export type SnapshotScope = "full_text" | "abstract" | "selected_passages" | "snippet";
export type AssessmentKind = "assessed" | "unassessable";
export type SemantikHukum = "supports" | "contradicts" | "does_not_address";
export type AssessorKind = "agent" | "human";
export type EvidenceVerdict = "PASS" | "PASS WITH NOTES" | "BLOCKED";

export interface EvidenceSource {
	id: string;
	url: string | null;
	title: string;
	integrity: SourceIntegrity;
	integrityEvidenceRef: string | null;
	doi?: string | null;
	arxivId?: string | null;
	pmid?: string | null;
	localLabel?: string | null;
}

export interface EvidenceSnapshot {
	id: string;
	sourceId: string;
	origin: SnapshotOrigin;
	scope: SnapshotScope;
	capturedAt: string;
	artifactPath: string;
	contentHash: string;
	complete: boolean;
	completenessEvidence: string;
	toolCallId?: string | null;
}

export type PassageLocator =
	| { kind: "text"; start: number; end: number }
	| { kind: "page_text"; page: number; start: number; end: number }
	| { kind: "section_text"; section: string; start: number; end: number };

export interface EvidencePassage {
	id: string;
	snapshotId: string;
	quote: string;
	quoteHash: string;
	locator: PassageLocator;
}

export interface EvidenceClaim {
	id: string;
	text: string;
	critical: boolean;
}

export interface EvidenceAssessor {
	kind: AssessorKind;
	id: string;
}

export interface EvidenceAssessment {
	id: string;
	claimId: string;
	sourceId: string;
	snapshotId: string;
	assessment: AssessmentKind;
	verdict: SemantikHukum | null;
	scope: SnapshotScope | null;
	rationale: string;
	passageRefs: string[];
	assessedCoverage: number | null;
	assessor: EvidenceAssessor;
}

export interface EvidenceBundle {
	schemaVersion: 1;
	documentDigest: string;
	sources: EvidenceSource[];
	snapshots: EvidenceSnapshot[];
	passages: EvidencePassage[];
	claims: EvidenceClaim[];
	assessments: EvidenceAssessment[];
}

export interface EvidenceDiagnostic {
	code: string;
	path: string;
	message: string;
}

export interface EvidenceSummary {
	sources: number;
	snapshots: number;
	passages: number;
	claims: number;
	assessments: number;
	supports: number;
	contradicts: number;
	doesNotAddress: number;
	unassessable: number;
	criticalWithoutSupport: string[];
	staleValidatedPaths: string[];
}

export interface AssessmentCheck {
	assessmentId: string;
	claimId: string;
	ok: boolean;
	codes: string[];
}

export interface PassageCheck {
	passageId: string;
	match: "exact" | "normalized" | "mismatch";
}

export interface ValidatedEvidence {
	schemaVersion: 1;
	documentDigest: string;
	proposalDigest: string;
	verdict: EvidenceVerdict;
	summary: EvidenceSummary;
	diagnostics: EvidenceDiagnostic[];
	warnings: EvidenceDiagnostic[];
	bundle: EvidenceBundle;
	assessmentChecks: AssessmentCheck[];
	passageChecks: PassageCheck[];
}

export interface EvidenceValidationResult {
	schemaVersion: 1;
	ok: boolean;
	verdict: EvidenceVerdict;
	documentPath: string;
	proposalPath: string;
	documentDigest: string;
	proposalDigest: string;
	bundle: EvidenceBundle | null;
	validated: ValidatedEvidence | null;
	diagnostics: EvidenceDiagnostic[];
	warnings: EvidenceDiagnostic[];
	summary: EvidenceSummary;
}

export interface EvidenceArtifactPaths {
	validatedPath: string;
	reportPath: string;
	reused: boolean;
}

export type RunWorkflow = "derinarastir" | "literatur";
export type RunStage = "plan" | "evidence" | "draft" | "verify" | "review" | "publish" | "done";
export type LiteraturMode = "konu" | "hizli" | "kapsam" | "sistemli" | "kulliyat" | "guncelle";

export interface RunStep {
	id: string;
	stage: RunStage;
	attempt: number;
	proposalPath: string;
	commitPath: string;
	commitHash: string;
	inputDigest: string;
	committedAt: string;
}

export interface RunRevision {
	fromAttempt: number;
	toAttempt: number;
	reviewDigest: string;
	reason: string;
	at: string;
}

export interface PendingLaunch {
	requestId: string;
	sourceRunId: string | null;
	argsDigest: string;
	scriptDigest: string;
	attempt: number;
}

export interface PendingPublication {
	digest: string;
	snapshotRef: string;
	baseRevision: number;
	attempt: number;
	reviewDigest: string;
	targets: { key: string; path: string; hash: string }[];
}

export interface PublishedManifest {
	digest: string;
	snapshotRef: string;
	attempt: number;
	reviewDigest: string;
	verifyDigest: string;
	publishedAt: string;
	files: { key: string; path: string; hash: string }[];
}

export interface RunState {
	schemaVersion: 1;
	runId: string;
	slug: string;
	workspace: string;
	workflow: RunWorkflow;
	mode: LiteraturMode | null;
	topic: string;
	engineSchemaVersion: number;
	profileVersion: number;
	/** 1 ise derin koşu kanal kapsamı kapısına tabidir; eski koşularda yoktur. */
	channelPolicy?: number | null;
	createdAt: string;
	updatedAt: string;
	revision: number;
	status: "active" | "interrupted" | "blocked" | "completed";
	stage: RunStage;
	next: RunStage;
	activeAttempt: number;
	completed: string[];
	steps: RunStep[];
	artifacts: Record<string, string>;
	revisions: RunRevision[];
	nativeRootRunId: string | null;
	nativeHeadRunId: string | null;
	pendingLaunch: PendingLaunch | null;
	pendingPublication: PendingPublication | null;
	published: PublishedManifest | null;
}

export interface StageGateResult {
	action: "run" | "skip" | "blocked";
	inputDigest: string;
	stepId?: string | null;
	reason?: string;
}

export interface ResumeContext {
	state: RunState;
	stage: RunStage;
	stageIndex: number;
	attempt: number;
	completed: string[];
	finished: boolean;
}

export interface ValidationReport {
	ok: boolean;
	slug: string;
	problems: string[];
	state: RunState | null;
}

export interface RunStatusSummary {
	slug: string;
	runId: string;
	workflow: RunWorkflow;
	mode: LiteraturMode | null;
	topic: string;
	status: RunState["status"];
	stage: RunStage;
	next: RunStage;
	activeAttempt: number;
	revision: number;
	completed: string[];
	artifacts: Record<string, string>;
	published: PublishedManifest | null;
	pendingPublication: PendingPublication | null;
	pendingLaunch: PendingLaunch | null;
	paths: Record<string, string>;
}

export interface PublicationResult {
	ok: boolean;
	digest: string;
	written: string[];
	reused: string[];
	published: PublishedManifest;
	alreadyPublished: boolean;
}
