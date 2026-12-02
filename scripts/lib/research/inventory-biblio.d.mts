import type { CanonicalRecord, CanonicalStudyDesign, RecordIntegrity } from "./inventory.mjs";

export declare const INTEGRITY_RANK: Readonly<Record<RecordIntegrity, number>>;
export declare const PREPRINT_DOI_PREFIXES: readonly string[];
export declare const STUDY_DESIGN_RANK: Readonly<Record<CanonicalStudyDesign, number>>;

export interface BiblioFields {
	volume: string | null;
	issue: string | null;
	pages: string | null;
}

export interface OaMetadata {
	oaStatus: string | null;
	oaLandingUrl: string | null;
}

export declare function cleanStr(value: unknown): string | undefined;
export declare function asObj(value: unknown): Record<string, unknown>;
export declare function isPreprintDoi(doi: string | null | undefined): boolean;
export declare function extractOaMetadata(row: unknown): OaMetadata;
export declare function extractBiblioFields(row: unknown): BiblioFields;
export declare function preferOaStatus(current: string | null | undefined, incoming: string | null | undefined): string | null;
export declare function isGenericVenue(value: string | null | undefined): boolean;
export declare function canMergeRecords(
	existing: { doi?: string | null } | null | undefined,
	incoming: { doi?: string | null } | null | undefined,
): boolean;
export declare function linkPreprintRelation(
	left: { doi?: string | null; preprintOfDoi?: string | null; publishedVersionDoi?: string | null },
	right: { doi?: string | null; preprintOfDoi?: string | null; publishedVersionDoi?: string | null },
): void;
export declare function mergePreprintIntoPublishedRecord(published: CanonicalRecord, preprint: CanonicalRecord): void;
export declare function mergeRecordInto(target: CanonicalRecord, incoming: CanonicalRecord): void;
export declare function cloneRecord(record: CanonicalRecord): CanonicalRecord;
