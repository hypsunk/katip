// `/derinarastir` ve `/literatur` rapor sentezi ile inceleme raporu için
// TypeBox şemaları, toleranslı ayrıştırma ve Markdown üreticisi.
import { Type } from "typebox";

import { formatRepairFeedback, normalizeEnumFields, parseTolerantJson } from "./normalize-json.mjs";

const TABLE_SCHEMA = Type.Object(
	{
		headers: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 20 }),
		rows: Type.Array(Type.Array(Type.String()), { maxItems: 200 }),
		artifactRefs: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 50 }),
	},
	{ additionalProperties: false },
);

const SECTION_BLOCK_SCHEMA = Type.Object(
	{
		kind: Type.Union([Type.Literal("claim"), Type.Literal("context"), Type.Literal("limitation")]),
		text: Type.Optional(Type.String({ minLength: 1, maxLength: 8000 })),
		claimIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: 50 })),
		table: Type.Optional(TABLE_SCHEMA),
	},
	{ additionalProperties: false },
);

export const RESEARCH_SYNTHESIS_SCHEMA = Type.Object(
	{
		schemaVersion: Type.Literal(1),
		title: Type.String({ minLength: 1, maxLength: 300 }),
		profile: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
		executiveSummary: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 4000 }), { maxItems: 6 })),
		sections: Type.Array(
			Type.Object(
				{
					title: Type.String({ minLength: 1, maxLength: 300 }),
					blocks: Type.Array(SECTION_BLOCK_SCHEMA, { minItems: 1, maxItems: 100 }),
				},
				{ additionalProperties: false },
			),
			{ minItems: 1, maxItems: 50 },
		),
		consensusAndConflicts: Type.Optional(
			Type.Object(
				{
					consensus: Type.Array(Type.String({ minLength: 1, maxLength: 2000 }), { maxItems: 40 }),
					conflicts: Type.Array(Type.String({ minLength: 1, maxLength: 2000 }), { maxItems: 40 }),
				},
				{ additionalProperties: false },
			),
		),
		evidenceGaps: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 2000 }), { maxItems: 40 })),
		whatWouldChangeAnswer: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 2000 }), { maxItems: 40 })),
		openQuestions: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 2000 }), { maxItems: 40 })),
		includedRecordIds: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 500 })),
		citedRecordIds: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 500 })),
		profileExtras: Type.Optional(
			Type.Object(
				{
					shortcuts: Type.Optional(
						Type.Array(
							Type.Object(
								{
									step: Type.String({ minLength: 1 }),
									shortcut: Type.String({ minLength: 1 }),
									compensation: Type.String({ minLength: 1 }),
									notClaimed: Type.String({ minLength: 1 }),
								},
								{ additionalProperties: false },
							),
							{ maxItems: 30 },
						),
					),
					delta: Type.Optional(
						Type.Array(
							Type.Object(
								{
									item: Type.String({ minLength: 1 }),
									status: Type.String({ minLength: 1 }),
									impact: Type.String({ minLength: 1 }),
								},
								{ additionalProperties: false },
							),
							{ maxItems: 40 },
						),
					),
				},
				{ additionalProperties: false },
			),
		),
	},
	{ additionalProperties: false },
);

export const REVIEW_REPORT_SCHEMA = Type.Object(
	{
		schemaVersion: Type.Literal(1),
		candidateDigest: Type.Optional(Type.String({ pattern: "^sha256:[0-9a-f]{64}$" })),
		summary: Type.String({ minLength: 1, maxLength: 4000 }),
		strengths: Type.Array(
			Type.Object(
				{
					id: Type.String({ minLength: 1, maxLength: 32 }),
					text: Type.String({ minLength: 1, maxLength: 2000 }),
				},
				{ additionalProperties: false },
			),
			{ maxItems: 40 },
		),
		findings: Type.Array(
			Type.Object(
				{
					id: Type.String({ minLength: 1, maxLength: 32 }),
					severity: Type.Union([Type.Literal("FATAL"), Type.Literal("MAJOR"), Type.Literal("MINOR")]),
					section: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
					quote: Type.Optional(Type.String({ minLength: 1, maxLength: 2000 })),
					reason: Type.String({ minLength: 1, maxLength: 3000 }),
					fix: Type.Optional(Type.String({ minLength: 1, maxLength: 2000 })),
				},
				{ additionalProperties: false },
			),
			{ maxItems: 100 },
		),
		questions: Type.Array(
			Type.Object(
				{
					id: Type.String({ minLength: 1, maxLength: 32 }),
					text: Type.String({ minLength: 1, maxLength: 2000 }),
				},
				{ additionalProperties: false },
			),
			{ maxItems: 40 },
		),
		decision: Type.String({ minLength: 1, maxLength: 3000 }),
		revisionPlan: Type.Array(Type.String({ minLength: 1, maxLength: 2000 }), { maxItems: 50 }),
		sourcesChecked: Type.Optional(
			Type.Array(
				Type.Object(
					{
						title: Type.String({ minLength: 1, maxLength: 500 }),
						url: Type.String({ minLength: 1, maxLength: 2048 }),
					},
					{ additionalProperties: false },
				),
				{ maxItems: 100 },
			),
		),
	},
	{ additionalProperties: false },
);

const SYNTHESIS_ENUM_RULES = {
	kind: {
		claim: "claim",
		iddia: "claim",
		context: "context",
		bağlam: "context",
		baglam: "context",
		limitation: "limitation",
		sınırlama: "limitation",
		sinirlama: "limitation",
	},
};

const REVIEW_ENUM_RULES = {
	severity: {
		fatal: "FATAL",
		ölümcül: "FATAL",
		olumcul: "FATAL",
		major: "MAJOR",
		önemli: "MAJOR",
		onemli: "MAJOR",
		minor: "MINOR",
		küçük: "MINOR",
		kucuk: "MINOR",
	},
};

function coerceCommaSeparatedIds(value) {
	if (typeof value !== "string") return value;
	const seen = new Set();
	const out = [];
	for (const part of value.split(",")) {
		const trimmed = part.trim();
		if (!trimmed || seen.has(trimmed)) continue;
		seen.add(trimmed);
		out.push(trimmed);
	}
	return out;
}

function coerceSingleStringArray(value) {
	if (typeof value !== "string") return value;
	const trimmed = value.trim();
	return trimmed ? [trimmed] : [];
}

function coerceLabeledReviewItems(value, prefix) {
	if (value === undefined || value === null) return [];
	if (typeof value === "string") {
		const trimmed = value.trim();
		return trimmed ? [{ id: `${prefix}1`, text: trimmed }] : [];
	}
	if (!Array.isArray(value)) return value;
	let autoIndex = 0;
	const out = [];
	for (const item of value) {
		if (typeof item === "string") {
			const trimmed = item.trim();
			if (!trimmed) continue;
			autoIndex += 1;
			out.push({ id: `${prefix}${autoIndex}`, text: trimmed });
		} else {
			out.push(item);
		}
	}
	return out;
}

/**
 * Ajan sentezini toleranslı ayrıştırıp TypeBox + iddia bağı kurallarına göre
 * doğrular; hata durumunda alan yollu onarım geri bildirimi döndürür.
 */
export function validateResearchSynthesis(raw, options = {}) {
	const parsed = parseTolerantJson(raw);
	if (!parsed.ok) {
		return { ok: false, value: null, errors: [{ path: "/", message: parsed.error }], feedback: parsed.error };
	}
	if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
		const msg = "Sentez JSON nesnesi olmalıdır.";
		return { ok: false, value: null, errors: [{ path: "/", message: msg }], feedback: msg };
	}
	const normalized = normalizeEnumFields(
		{ ...parsed.value },
		SYNTHESIS_ENUM_RULES,
		{ stripNullStrings: true, stripEmptyStrings: true, stripNullFields: true },
	);
	if (
		normalized.schemaVersion === undefined ||
		normalized.schemaVersion === null ||
		(typeof normalized.schemaVersion === "string" && normalized.schemaVersion.trim() === "1")
	) {
		normalized.schemaVersion = 1;
	}
	if (typeof normalized.includedRecordIds === "string") {
		const ids = coerceCommaSeparatedIds(normalized.includedRecordIds);
		if (ids.length > 0) normalized.includedRecordIds = ids;
		else delete normalized.includedRecordIds;
	}
	if (typeof normalized.citedRecordIds === "string") {
		const ids = coerceCommaSeparatedIds(normalized.citedRecordIds);
		if (ids.length > 0) normalized.citedRecordIds = ids;
		else delete normalized.citedRecordIds;
	}
	for (const key of ["executiveSummary", "evidenceGaps", "whatWouldChangeAnswer", "openQuestions"]) {
		if (typeof normalized[key] === "string") {
			const items = coerceSingleStringArray(normalized[key]);
			if (items.length > 0) normalized[key] = items;
			else delete normalized[key];
		}
	}
	if (Array.isArray(normalized.sections)) {
		for (const section of normalized.sections) {
			if (!section || typeof section !== "object" || !Array.isArray(section.blocks)) continue;
			for (const block of section.blocks) {
				if (!block || typeof block !== "object") continue;
				if (typeof block.claimIds === "string") {
					const ids = coerceCommaSeparatedIds(block.claimIds);
					if (ids.length > 0) block.claimIds = ids;
					else delete block.claimIds;
				}
			}
		}
	}
	const schemaCheck = formatRepairFeedback(RESEARCH_SYNTHESIS_SCHEMA, normalized);
	if (!schemaCheck.ok) {
		return { ok: false, value: null, errors: schemaCheck.errors, feedback: schemaCheck.feedback };
	}

	const domainErrors = [];
	const claimIds = new Set(options.claimIds ?? []);
	for (const [sIdx, section] of normalized.sections.entries()) {
		for (const [bIdx, block] of section.blocks.entries()) {
			const where = `/sections/${sIdx}/blocks/${bIdx}`;
			const hasText = typeof block.text === "string" && block.text.trim().length > 0;
			const hasTable = Boolean(block.table && Array.isArray(block.table.headers) && block.table.headers.length > 0 && Array.isArray(block.table.rows));
			if (!hasText && !hasTable) {
				domainErrors.push({ path: `${where}/text`, message: "Blok boş olmayan `text` veya geçerli bir `table` içermelidir." });
			}
			if (block.kind === "claim") {
				if (!Array.isArray(block.claimIds) || block.claimIds.length === 0) {
					domainErrors.push({ path: `${where}/claimIds`, message: "İddia bloğu en az bir claimId gerektirir." });
				} else if (claimIds.size > 0) {
					for (const cid of block.claimIds) {
						if (!claimIds.has(cid)) {
							domainErrors.push({ path: `${where}/claimIds`, message: `Kayıtlı olmayan iddia kimliği: "${cid}".` });
						}
					}
				}
			}
		}
	}
	if (domainErrors.length > 0) {
		const feedback = [
			`Sentez alan denetiminde ${domainErrors.length} hata bulundu:`,
			...domainErrors.slice(0, 12).map((item) => `- ${item.path}: ${item.message}`),
		].join("\n");
		return { ok: false, value: null, errors: domainErrors, feedback };
	}
	return { ok: true, value: normalized, errors: [], feedback: "" };
}

/**
 * İnceleme JSON'unu toleranslı ayrıştırıp şemaya ve aday özetine göre doğrular.
 */
export function validateReviewReport(raw, options = {}) {
	const parsed = parseTolerantJson(raw);
	if (!parsed.ok) {
		return { ok: false, value: null, errors: [{ path: "/", message: parsed.error }], feedback: parsed.error };
	}
	if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
		const msg = "İnceleme raporu JSON nesnesi olmalıdır.";
		return { ok: false, value: null, errors: [{ path: "/", message: msg }], feedback: msg };
	}
	const normalized = normalizeEnumFields(
		{ ...parsed.value },
		REVIEW_ENUM_RULES,
		{ stripNullStrings: true, stripEmptyStrings: true, stripNullFields: true },
	);
	if (
		normalized.schemaVersion === undefined ||
		normalized.schemaVersion === null ||
		(typeof normalized.schemaVersion === "string" && normalized.schemaVersion.trim() === "1")
	) {
		normalized.schemaVersion = 1;
	}
	normalized.strengths = coerceLabeledReviewItems(normalized.strengths, "S");
	normalized.questions = coerceLabeledReviewItems(normalized.questions, "Q");
	if (normalized.revisionPlan === undefined || normalized.revisionPlan === null) {
		normalized.revisionPlan = [];
	} else if (typeof normalized.revisionPlan === "string") {
		normalized.revisionPlan = coerceSingleStringArray(normalized.revisionPlan);
	}
	if (normalized.candidateDigest === undefined && typeof options.expectedCandidateDigest === "string") {
		normalized.candidateDigest = options.expectedCandidateDigest;
	}
	const schemaCheck = formatRepairFeedback(REVIEW_REPORT_SCHEMA, normalized);
	if (!schemaCheck.ok) {
		return { ok: false, value: null, errors: schemaCheck.errors, feedback: schemaCheck.feedback };
	}

	if (
		typeof options.expectedCandidateDigest === "string" &&
		normalized.candidateDigest &&
		normalized.candidateDigest !== options.expectedCandidateDigest
	) {
		const err = {
			path: "/candidateDigest",
			message: `candidateDigest (${normalized.candidateDigest}) güncel draft özeti (${options.expectedCandidateDigest}) ile uyuşmuyor.`,
		};
		return { ok: false, value: null, errors: [err], feedback: `- ${err.path}: ${err.message}` };
	}
	return { ok: true, value: normalized, errors: [], feedback: "" };
}

/**
 * Doğrulanmış inceleme JSON'unu deterministik Türkçe Markdown inceleme
 * raporuna (`outputs/.drafts/<slug>-verification.md`) dönüştürür.
 */
export function renderReviewMarkdown(review) {
	const lines = ["# İnceleme ve Doğrulama Raporu", ""];
	if (review.candidateDigest) {
		lines.push(`- **Aday Özeti:** \`${review.candidateDigest}\``, "");
	}

	lines.push("## Özet", "", review.summary.trim(), "");

	lines.push("## Güçlü Yönler", "");
	if (review.strengths.length === 0) {
		lines.push("_Kayıtlı güçlü yön yok._", "");
	} else {
		for (const item of review.strengths) {
			lines.push(`- [${item.id}] ${item.text.trim()}`);
		}
		lines.push("");
	}

	lines.push("## Zayıf Yönler", "");
	if (review.findings.length === 0) {
		lines.push("_FATAL veya başka zayıf yön bulgusu yok._", "");
	} else {
		for (const finding of review.findings) {
			const sectionPrefix = finding.section ? ` (${finding.section.trim()})` : "";
			const fixSuffix = finding.fix ? ` **Düzeltme:** ${finding.fix.trim()}` : "";
			lines.push(`- [${finding.id}] **${finding.severity}:**${sectionPrefix} ${finding.reason.trim()}${fixSuffix}`);
		}
		lines.push("");
	}

	lines.push("## Yazarlara Sorular", "");
	if (review.questions.length === 0) {
		lines.push("_Açık soru yok._", "");
	} else {
		for (const q of review.questions) {
			lines.push(`- [${q.id}] ${q.text.trim()}`);
		}
		lines.push("");
	}

	lines.push("## Karar", "", review.decision.trim(), "");

	lines.push("## Düzeltme Planı", "");
	if (review.revisionPlan.length === 0) {
		lines.push("_Ek düzeltme adımı gerekmedi._", "");
	} else {
		review.revisionPlan.forEach((step, idx) => {
			lines.push(`${idx + 1}. ${step.trim()}`);
		});
		lines.push("");
	}

	const quotedFindings = review.findings.filter((f) => typeof f.quote === "string" && f.quote.trim().length > 0);
	if (quotedFindings.length > 0) {
		lines.push("## Satır İçi Açıklamalar", "");
		for (const finding of quotedFindings) {
			lines.push(`> "${finding.quote.trim()}"`);
			lines.push(`**[${finding.id}] ${finding.severity}:** ${finding.reason.trim()}`, "");
		}
	}

	if (Array.isArray(review.sourcesChecked) && review.sourcesChecked.length > 0) {
		lines.push("## Kaynaklar", "");
		review.sourcesChecked.forEach((src, idx) => {
			lines.push(`${idx + 1}. ${src.title.trim()} — ${src.url.trim()}`);
		});
		lines.push("");
	}

	return lines.join("\n");
}
