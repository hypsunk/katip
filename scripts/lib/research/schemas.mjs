// Kanıt paketi (evidence bundle) şemaları.
//
// Motor yalnız kayıt/bağlantı/kapsam tutarlılığını denetler. Bilimsel hüküm
// (supports/contradicts/does_not_address) ajanın değerlendirmesidir; bu dosya
// o hükmü üretmez, yalnız taşınabilir ve denetlenebilir biçimini sabitler.
import { Type } from "typebox";

const SHA256_PATTERN = "^sha256:[0-9a-f]{64}$";
const ISO_TIMESTAMP_PATTERN = "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,9})?Z$";
// UTF-16 kod birimi aralığı; astral karakterler iki birim kaplar.
const OFFSET = Type.Integer({ minimum: 0, maximum: 2_000_000_000 });

export const SHA256_SCHEMA = Type.String({ pattern: SHA256_PATTERN, maxLength: 71 });
export const ID_SCHEMA = Type.String({ minLength: 1, maxLength: 200, pattern: "^[^\\s]+$" });
export const ISO_TIMESTAMP_SCHEMA = Type.String({ pattern: ISO_TIMESTAMP_PATTERN, maxLength: 40 });

export const SOURCE_INTEGRITY_VALUES = ["clean", "retracted", "expression_of_concern", "corrected", "unknown"];
export const SNAPSHOT_ORIGIN_VALUES = ["tool_output", "imported_file"];
export const SNAPSHOT_SCOPE_VALUES = ["full_text", "abstract", "selected_passages", "snippet"];
export const ASSESSMENT_KIND_VALUES = ["assessed", "unassessable"];
export const VERDICT_VALUES = ["supports", "contradicts", "does_not_address"];
export const ASSESSOR_KIND_VALUES = ["agent", "human"];

const literalUnion = (values) => Type.Union(values.map((value) => Type.Literal(value)));

export const EVIDENCE_SOURCE_SCHEMA = Type.Object(
	{
		id: ID_SCHEMA,
		// Yerel kaynağın dış URL'si yoksa null; o zaman dış URL doğrulaması iddia edilmez.
		url: Type.Union([Type.String({ minLength: 8, maxLength: 2048, pattern: "^https?://\\S+$" }), Type.Null()]),
		title: Type.String({ minLength: 1, maxLength: 1000 }),
		integrity: literalUnion(SOURCE_INTEGRITY_VALUES),
		integrityEvidenceRef: Type.Union([ID_SCHEMA, Type.Null()]),
		doi: Type.Optional(Type.Union([Type.String({ minLength: 3, maxLength: 200 }), Type.Null()])),
		arxivId: Type.Optional(Type.Union([Type.String({ minLength: 3, maxLength: 64 }), Type.Null()])),
		pmid: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 32 }), Type.Null()])),
		localLabel: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 200 }), Type.Null()])),
		// Kaynağın dayandığı veri kümesi/kohort/çalışma; ajan beyan eder, motor tahmin etmez.
		originId: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 200 }), Type.Null()])),
		originBasis: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 500 }), Type.Null()])),
	},
	{ additionalProperties: false },
);

// Kalıcı artefakt biçimi. locator, bu biçimin metnine göre çözülür.
export const SNAPSHOT_ARTIFACT_SCHEMA = Type.Union([
	Type.Object({ kind: Type.Literal("text"), text: Type.String({ maxLength: 40_000_000 }) }, { additionalProperties: false }),
	Type.Object(
		{
			kind: Type.Literal("pages"),
			pages: Type.Array(
				Type.Object({ page: Type.Integer({ minimum: 1 }), text: Type.String({ maxLength: 40_000_000 }) }, { additionalProperties: false }),
				{ maxItems: 20_000 },
			),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			kind: Type.Literal("sections"),
			sections: Type.Array(
				Type.Object(
					{ section: Type.String({ minLength: 1, maxLength: 200 }), text: Type.String({ maxLength: 40_000_000 }) },
					{ additionalProperties: false },
				),
				{ maxItems: 20_000 },
			),
		},
		{ additionalProperties: false },
	),
]);

export const EVIDENCE_SNAPSHOT_SCHEMA = Type.Object(
	{
		id: ID_SCHEMA,
		sourceId: ID_SCHEMA,
		origin: literalUnion(SNAPSHOT_ORIGIN_VALUES),
		scope: literalUnion(SNAPSHOT_SCOPE_VALUES),
		capturedAt: ISO_TIMESTAMP_SCHEMA,
		// Motorun kalıcı artefakt dosyası; workspace'e göreli.
		artifactPath: Type.String({ minLength: 1, maxLength: 500 }),
		contentHash: SHA256_SCHEMA,
		complete: Type.Boolean(),
		completenessEvidence: Type.String({ maxLength: 2000 }),
		toolCallId: Type.Optional(Type.Union([ID_SCHEMA, Type.Null()])),
	},
	{ additionalProperties: false },
);

const TEXT_LOCATOR = Type.Object({ kind: Type.Literal("text"), start: OFFSET, end: OFFSET }, { additionalProperties: false });
const PAGE_LOCATOR = Type.Object(
	{ kind: Type.Literal("page_text"), page: Type.Integer({ minimum: 1 }), start: OFFSET, end: OFFSET },
	{ additionalProperties: false },
);
const SECTION_LOCATOR = Type.Object(
	{
		kind: Type.Literal("section_text"),
		section: Type.String({ minLength: 1, maxLength: 200 }),
		start: OFFSET,
		end: OFFSET,
	},
	{ additionalProperties: false },
);

export const PASSAGE_LOCATOR_SCHEMA = Type.Union([TEXT_LOCATOR, PAGE_LOCATOR, SECTION_LOCATOR]);

export const EVIDENCE_PASSAGE_SCHEMA = Type.Object(
	{
		id: ID_SCHEMA,
		snapshotId: ID_SCHEMA,
		quote: Type.String({ minLength: 1, maxLength: 20_000 }),
		quoteHash: SHA256_SCHEMA,
		locator: PASSAGE_LOCATOR_SCHEMA,
	},
	{ additionalProperties: false },
);

export const EVIDENCE_CLAIM_SCHEMA = Type.Object(
	{
		id: ID_SCHEMA,
		text: Type.String({ minLength: 1, maxLength: 4000 }),
		critical: Type.Boolean(),
	},
	{ additionalProperties: false },
);

export const EVIDENCE_ASSESSOR_SCHEMA = Type.Object(
	{ kind: literalUnion(ASSESSOR_KIND_VALUES), id: ID_SCHEMA },
	{ additionalProperties: false },
);

export const EVIDENCE_ASSESSMENT_SCHEMA = Type.Object(
	{
		id: ID_SCHEMA,
		claimId: ID_SCHEMA,
		sourceId: ID_SCHEMA,
		snapshotId: ID_SCHEMA,
		assessment: literalUnion(ASSESSMENT_KIND_VALUES),
		// assessed iken ilk üç değerden biri; unassessable iken null.
		verdict: Type.Union([...VERDICT_VALUES.map((value) => Type.Literal(value)), Type.Null()]),
		// unassessable için null; assessed için incelenen kapsam.
		scope: Type.Union([literalUnion(SNAPSHOT_SCOPE_VALUES), Type.Null()]),
		rationale: Type.String({ minLength: 1, maxLength: 4000 }),
		passageRefs: Type.Array(ID_SCHEMA, { maxItems: 200 }),
		// Ajanın beyan ettiği, kayıtlı iddia metninin pasajlarla karşılanan oranı.
		assessedCoverage: Type.Union([Type.Number({ minimum: 0, maximum: 1 }), Type.Null()]),
		assessor: EVIDENCE_ASSESSOR_SCHEMA,
	},
	{ additionalProperties: false },
);

export const EVIDENCE_BUNDLE_SCHEMA = Type.Object(
	{
		schemaVersion: Type.Literal(1),
		// Belgenin motor tarafından hesaplanan özeti; öneri dosyası bunu taşır ama
		// motor yeniden hesaplayıp karşılaştırır.
		documentDigest: SHA256_SCHEMA,
		sources: Type.Array(EVIDENCE_SOURCE_SCHEMA, { maxItems: 5000 }),
		snapshots: Type.Array(EVIDENCE_SNAPSHOT_SCHEMA, { maxItems: 20_000 }),
		passages: Type.Array(EVIDENCE_PASSAGE_SCHEMA, { maxItems: 200_000 }),
		claims: Type.Array(EVIDENCE_CLAIM_SCHEMA, { maxItems: 50_000 }),
		assessments: Type.Array(EVIDENCE_ASSESSMENT_SCHEMA, { maxItems: 200_000 }),
	},
	{ additionalProperties: false },
);

export const EVIDENCE_SCHEMA_VERSION = 1;
export const EVIDENCE_BUNDLE_FILE_SUFFIX = ".claims.proposed.json";
export const EVIDENCE_VALIDATED_FILE_SUFFIX = ".claims.validated.json";
export const EVIDENCE_REPORT_FILE_SUFFIX = ".verification.md";
export const EVIDENCE_SOURCES_DIR_SUFFIX = ".sources";
