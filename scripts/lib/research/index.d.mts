// KATIP iç araştırma motorunun public yüzeyi.
export * from "./types.mjs";
export * from "./schemas.mjs";
export * from "./workspace.mjs";
export * from "./evidence.mjs";
export * from "./store.mjs";
export * from "./lock.mjs";
export * from "./publication.mjs";
export * from "./coverage.mjs";
export * from "./channel-ledger.mjs";
export * from "./profiles.mjs";
export * from "./identity.mjs";
export * from "./render.mjs";
export * from "./normalize-json.mjs";
export * from "./inventory.mjs";
export * from "./author-identity.mjs";
export {
	PREPRINT_DOI_PREFIXES,
	collapsePreprintPairs,
	detectPreprintServer,
	extractPreprintLinks,
	isPreprintDoi,
	isPreprintPublishedPair,
	type CollapsePreprintResult,
	type PreprintEnrichedFields,
	type PreprintLinks,
	type PreprintPairReason,
	type PreprintPublishedMatch,
	type PreprintVersionEntry,
} from "./preprint-linker.mjs";
export * from "./journal-validation.mjs";
export * from "./reference-hallucination.mjs";
export * from "./output-linter.mjs";
export * from "./consistency-check.mjs";
export * from "./csl-formatter.mjs";
export {
	formatIntegrityReportTurkish,
	loadRetractionWatch,
	retractionWatchIndexFromCsv,
	verifyReferencesIntegrity,
	type ReferenceIntegrityInput,
	type ReferenceIntegrityItem,
	type ReferenceIntegrityReport,
	type ReferenceIntegrityStatus,
	type ReferenceIntegritySummary,
	type RetractionWatchEntry,
	type RetractionWatchLoadOptions,
	type RetractionWatchLoadResult,
	type VerifyReferencesIntegrityOptions,
} from "./doi-integrity.mjs";
export * from "./verify-gate.mjs";
export * from "./quick-scan-schema.mjs";
export * from "./render-quick-scan.mjs";
export * from "./bundle-builder.mjs";
export * from "./synthesis-schema.mjs";
export * from "./render-scrape.mjs";
export * from "./export-scrape.mjs";
export * from "./render-auxiliary.mjs";
export * from "./reference-library.mjs";
export * from "./thesis-assembler.mjs";
export * from "./systematic-gates.mjs";

/** Tez Önerisi Paketi (`docKind: "oneri"`) şeması ve Markdown oluşturucusu. */
export declare const ONERI_SCHEMA: import("typebox").TSchema;
export declare function renderOneri(
	payload: Record<string, unknown>,
	date: string,
): { markdown: string; requiredHeadings: string[] };

export declare function validateEvidenceBundle(input: {
	workspace: string;
	proposalPath: string;
	documentPath: string;
}): Promise<import("./types.mjs").EvidenceValidationResult>;
