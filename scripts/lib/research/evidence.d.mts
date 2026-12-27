// Kanıt paketi doğrulaması.
import type {
	EvidenceArtifactPaths,
	EvidenceValidationResult,
} from "./types.mjs";

export declare function normalizeForComparison(text: string): string;
export declare function normalizeOriginKey(value: unknown): string;

export declare function validateEvidenceBundleSync(input: {
	workspace: string;
	proposalPath: string;
	documentPath: string;
	documentText?: string;
	proposal?: unknown;
	skipStaleCheck?: boolean;
}): EvidenceValidationResult;

export declare function serializeEvidenceValidation(result: EvidenceValidationResult): string;
export declare function renderVerificationMarkdown(result: EvidenceValidationResult): string;
export declare function writeEvidenceArtifacts(input: {
	workspace: string;
	documentPath: string;
	result: EvidenceValidationResult;
}): EvidenceArtifactPaths;
export declare function pickArtifactPath(basePath: string, content: string): { path: string; reused: boolean };
