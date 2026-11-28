// TypeBox şemaları. Tip düzeyinde yalnız "JSON şeması" olarak bildirilir; tüketiciler
// şemayı Value.Check'e vermek zorunda değildir, doğrulama motoru içindedir.
export type SchemaObject = Readonly<Record<string, unknown>>;

export declare const SHA256_SCHEMA: SchemaObject;
export declare const ID_SCHEMA: SchemaObject;
export declare const ISO_TIMESTAMP_SCHEMA: SchemaObject;
export declare const EVIDENCE_SOURCE_SCHEMA: SchemaObject;
export declare const SNAPSHOT_ARTIFACT_SCHEMA: SchemaObject;
export declare const EVIDENCE_SNAPSHOT_SCHEMA: SchemaObject;
export declare const PASSAGE_LOCATOR_SCHEMA: SchemaObject;
export declare const EVIDENCE_PASSAGE_SCHEMA: SchemaObject;
export declare const EVIDENCE_CLAIM_SCHEMA: SchemaObject;
export declare const EVIDENCE_ASSESSOR_SCHEMA: SchemaObject;
export declare const EVIDENCE_ASSESSMENT_SCHEMA: SchemaObject;
export declare const EVIDENCE_BUNDLE_SCHEMA: SchemaObject;

export declare const SOURCE_INTEGRITY_VALUES: readonly string[];
export declare const SNAPSHOT_ORIGIN_VALUES: readonly string[];
export declare const SNAPSHOT_SCOPE_VALUES: readonly string[];
export declare const ASSESSMENT_KIND_VALUES: readonly string[];
export declare const VERDICT_VALUES: readonly string[];
export declare const ASSESSOR_KIND_VALUES: readonly string[];

export declare const EVIDENCE_SCHEMA_VERSION: 1;
export declare const EVIDENCE_BUNDLE_FILE_SUFFIX: ".claims.proposed.json";
export declare const EVIDENCE_VALIDATED_FILE_SUFFIX: ".claims.validated.json";
export declare const EVIDENCE_REPORT_FILE_SUFFIX: ".verification.md";
export declare const EVIDENCE_SOURCES_DIR_SUFFIX: ".sources";
