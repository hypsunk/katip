// Standart rapor üretimi.
import type { EvidenceBundle, RunStep } from "./types.mjs";
import type { ChannelStat, QueryLogEntry } from "./inventory.mjs";
import type { LintResult, LintIssue } from "./output-linter.mjs";
import type { PrismaCounts } from "./profiles.mjs";

export declare const SYNTHESIS_SCHEMA_VERSION: 1;
export declare const BLOCK_KINDS: readonly string[];
export declare const SNAPSHOT_SCOPE_LABELS: Record<string, string>;
export declare function normalizePrismaCounts(prisma: unknown): Record<string, unknown>;

export interface SynthesisBlock {
	kind: "claim" | "context" | "limitation";
	text?: string;
	claimIds?: string[];
	table?: { headers: string[]; rows: string[][]; artifactRefs: string[] };
}

export interface SynthesisSection {
	title: string;
	blocks: SynthesisBlock[];
}

export interface ResearchSynthesis {
	schemaVersion: 1;
	title: string;
	profile?: string;
	executiveSummary?: string[];
	sections: SynthesisSection[];
	consensusAndConflicts?: { consensus: string[]; conflicts: string[] };
	evidenceGaps?: string[];
	whatWouldChangeAnswer?: string[];
	openQuestions?: string[];
	includedRecordIds?: string[];
	citedRecordIds?: string[];
	profileExtras?: {
		shortcuts?: Array<{ step: string; shortcut: string; compensation: string; notClaimed: string }>;
		delta?: Array<{ item: string; status: string; impact: string }>;
	};
}

export interface ReportSource {
	id: string;
	recordId?: string;
	aliases?: string[];
	title: string;
	url: string | null;
	authors?: string[];
	year?: number | null;
	venue?: string | null;
	doi?: string | null;
	arxivId?: string | null;
	pmid?: string | null;
	pmcid?: string | null;
	volume?: string | null;
	issue?: string | null;
	pages?: string | null;
	type?: string | null;
	integrity?: string;
	localLabel?: string | null;
}

export declare function validateSynthesis(
	synthesis: unknown,
	options?: { claimIds?: string[] },
): { ok: boolean; problems: string[] };
export declare function buildCitationMap(
	bundle: EvidenceBundle | null | undefined,
	sources: ReportSource[],
): Map<string, { supports: Set<number>; contradicts: Set<number> }>;
export declare function renderResearchReport(input: {
	slug: string;
	workflow: string;
	mode?: string | null;
	topic?: string;
	profile?: { id: string; label: string };
	synthesis: ResearchSynthesis;
	bundle?: EvidenceBundle | null;
	summary?: Record<string, number>;
	sources?: ReportSource[];
	prisma?: { counts: PrismaCounts; problems: string[] } | null;
	quality?: Record<string, unknown>[];
	grade?: Record<string, unknown>[];
	checklists?: Record<string, unknown>[];
	scopeNotes?: string[];
	channelStats?: ChannelStat[];
	provenanceChannelStats?: ChannelStat[];
	queryLog?: QueryLogEntry[];
	verification?: string;
	steps?: RunStep[];
	artifacts?: Record<string, string>;
	citationStyle?: string;
	locale?: string;
}): { final: string; provenance: string; verification: string; digest: string; lint: LintResult };
export declare function renderProvenance(input: {
	slug: string;
	workflow: string;
	mode?: string | null;
	topic?: string;
	steps?: RunStep[];
	artifacts?: Record<string, string>;
	sources?: ReportSource[];
	prisma?: { counts: PrismaCounts } | null;
	channelStats?: ChannelStat[];
	queryLog?: QueryLogEntry[];
	lintWarnings?: LintIssue[];
}): string;
