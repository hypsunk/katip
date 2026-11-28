import type { TSchema } from "typebox";
import type { EvidenceBundle, EvidenceSnapshot, EvidenceSource, PassageLocator } from "./types.mjs";
import type { RepairErrorItem } from "./normalize-json.mjs";

export declare const EVIDENCE_JUDGMENT_SCHEMA: TSchema;

export type LocateQuoteResult =
	| { ok: true; locator: PassageLocator; quoteHash: string; canonicalQuote?: string; normalizedMatch?: boolean }
	| { ok: false; reason: string };

export declare function locateQuoteInArtifact(
	artifact: unknown,
	quote: string,
	options?: { allowNormalizedSnap?: boolean },
): LocateQuoteResult;

export type BuildEvidenceProposalResult =
	| {
			ok: true;
			proposalPath: string;
			proposal: EvidenceBundle;
			stats: {
				sources: number;
				snapshots: number;
				passages: number;
				claims: number;
				assessments: number;
			};
	  }
	| {
			ok: false;
			errors: RepairErrorItem[];
			feedback: string;
	  };

export declare function buildEvidenceBundleProposal(input: {
	workspace: string;
	documentPath: string;
	judgment: unknown;
	materialized?: { sources: EvidenceSource[]; snapshots: EvidenceSnapshot[] };
}): BuildEvidenceProposalResult;
