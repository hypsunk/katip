// `/arastir` (hızlı kaynak taraması) için TypeBox yargı şeması ve envanter doğrulayıcısı.
import { Type } from "typebox";

import { foldTurkish } from "./identity.mjs";
import { isRetractedIntegrity } from "./inventory-biblio.mjs";
import { formatRepairFeedback, normalizeEnumFields, parseTolerantJson } from "./normalize-json.mjs";

export const QUICK_SCAN_RELEVANCE_THRESHOLD = 85;
export const QUICK_SCAN_SUPPORTING_THRESHOLD = 70;
const MANDATORY_SUMMARY_CAP = 12;

export const QUICK_SCAN_REQUIRED_HEADINGS = [
	"Soruya Doğrudan Yanıt ve Sentez",
	"Çıkarımlar",
	"Eşik Üstü Özetler",
	"Sınırlamalar",
	"Sonuç Listesi",
	"Kapsam Tablosu",
	"Kimlik ve Erişim Günlüğü",
	"Kaynakça",
];

const EVIDENCE_STRENGTH_SCHEMA = Type.Union([
	Type.Literal("güçlü"),
	Type.Literal("orta"),
	Type.Literal("sınırlı"),
	Type.Literal("çelişkili"),
]);

export const QUICK_SCAN_JUDGMENT_SCHEMA = Type.Object(
	{
		schemaVersion: Type.Literal(1),
		title: Type.String({ minLength: 1, maxLength: 300 }),
		question: Type.String({ minLength: 1, maxLength: 1000 }),
		directAnswer: Type.Optional(Type.String({ minLength: 1, maxLength: 8000 })),
		directAnswerBlocks: Type.Optional(Type.Array(Type.Object({
			text: Type.String({ minLength: 1, maxLength: 2000 }),
			recordIds: Type.Array(Type.String({ minLength: 1, maxLength: 40 }), { minItems: 1, maxItems: 40 }),
		}, { additionalProperties: false }), { maxItems: 4 })),
		themes: Type.Optional(
			Type.Array(
				Type.Object(
					{
						heading: Type.String({ minLength: 1, maxLength: 200 }),
						explanation: Type.String({ minLength: 1, maxLength: 3000 }),
						recordIds: Type.Array(Type.String({ minLength: 1, maxLength: 40 }), { minItems: 1, maxItems: 40 }),
						evidenceStrength: Type.Optional(EVIDENCE_STRENGTH_SCHEMA),
					},
					{ additionalProperties: false },
				),
				{ maxItems: 8 },
			),
		),
		practicalGuidance: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 1200 }), { maxItems: 8 })),
		openQuestions: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 1000 }), { maxItems: 8 })),
		scores: Type.Array(
			Type.Object(
				{
					recordId: Type.String({ minLength: 1, maxLength: 40 }),
					relevance: Type.Integer({ minimum: 0, maximum: 100 }),
					reason: Type.String({ minLength: 1, maxLength: 500 }),
				},
				{ additionalProperties: false },
			),
			{ maxItems: 500 },
		),
		summaries: Type.Array(
			Type.Object(
				{
					recordId: Type.String({ minLength: 1, maxLength: 40 }),
					summary: Type.String({ minLength: 1, maxLength: 5000 }),
					readingDepth: Type.Optional(Type.Union([Type.Literal("full_text"), Type.Literal("abstract_only")])),
					studyDesign: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
					effectDirection: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
					methodology: Type.Optional(Type.String({ minLength: 1, maxLength: 1000 })),
					sampleOrSetting: Type.Optional(Type.String({ minLength: 1, maxLength: 1000 })),
					keyFindings: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 1000 }), { maxItems: 8 })),
					caveat: Type.Optional(Type.String({ minLength: 1, maxLength: 1000 })),
				},
				{ additionalProperties: false },
			),
			{ maxItems: 200 },
		),
		takeaways: Type.Array(
			Type.Object(
				{
					text: Type.String({ minLength: 1, maxLength: 2000 }),
					recordIds: Type.Array(Type.String({ minLength: 1, maxLength: 40 }), { minItems: 1, maxItems: 40 }),
					singleSource: Type.Optional(Type.Boolean()),
					weakEvidence: Type.Optional(Type.Boolean()),
					evidenceLevel: Type.Optional(EVIDENCE_STRENGTH_SCHEMA),
				},
				{ additionalProperties: false },
			),
			{ maxItems: 8 },
		),
		limitations: Type.Array(Type.String({ minLength: 1, maxLength: 1000 }), { maxItems: 30 }),
		webNotes: Type.Optional(
			Type.Array(
				Type.Object(
					{
						url: Type.String({ minLength: 1, maxLength: 2048 }),
						title: Type.String({ minLength: 1, maxLength: 500 }),
						keyFinding: Type.String({ minLength: 1, maxLength: 1500 }),
					},
					{ additionalProperties: false },
				),
				{ maxItems: 20 },
			),
		),
		readFullTextIds: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 40 }), { maxItems: 100 })),
		unscoredPolicy: Type.Optional(Type.Union([Type.Literal("strict"), Type.Literal("exclude_below_threshold")])),
	},
	{ additionalProperties: false },
);

function normalizeEvidenceStrength(value) {
	if (typeof value !== "string") return value;
	const trimmed = value.trim();
	const folded = foldTurkish(trimmed);
	if (folded === "guclu") return "güçlü";
	if (folded === "orta") return "orta";
	if (folded === "sinirli") return "sınırlı";
	if (folded === "celiskili") return "çelişkili";
	return trimmed;
}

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

function dedupeIdArray(items) {
	const seen = new Set();
	const out = [];
	for (const item of items) {
		if (typeof item !== "string") {
			out.push(item);
			continue;
		}
		const trimmed = item.trim();
		if (!trimmed) {
			out.push(item);
			continue;
		}
		if (seen.has(trimmed)) continue;
		seen.add(trimmed);
		out.push(trimmed);
	}
	return out;
}

export function coerceJudgmentNumbers(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return value;
	const copy = { ...value };
	if (
		copy.schemaVersion === undefined ||
		copy.schemaVersion === null ||
		(typeof copy.schemaVersion === "string" && copy.schemaVersion.trim() === "1")
	) {
		copy.schemaVersion = 1;
	}
	if (typeof copy.readFullTextIds === "string") {
		const ids = coerceCommaSeparatedIds(copy.readFullTextIds);
		if (ids.length > 0) copy.readFullTextIds = ids;
		else delete copy.readFullTextIds;
	} else if (Array.isArray(copy.readFullTextIds)) {
		copy.readFullTextIds = dedupeIdArray(copy.readFullTextIds);
	}
	if (typeof copy.limitations === "string") {
		const trimmed = copy.limitations.trim();
		copy.limitations = trimmed ? [trimmed] : [];
	}
	if (Array.isArray(copy.directAnswerBlocks)) {
		copy.directAnswerBlocks = copy.directAnswerBlocks.map((block) => {
			if (!block || typeof block !== "object" || Array.isArray(block) || typeof block.recordIds !== "string") return block;
			return { ...block, recordIds: coerceCommaSeparatedIds(block.recordIds) };
		});
	}
	if (typeof copy.practicalGuidance === "string") {
		const trimmed = copy.practicalGuidance.trim();
		if (trimmed) copy.practicalGuidance = [trimmed];
		else delete copy.practicalGuidance;
	}
	if (typeof copy.openQuestions === "string") {
		const trimmed = copy.openQuestions.trim();
		if (trimmed) copy.openQuestions = [trimmed];
		else delete copy.openQuestions;
	}
	if (Array.isArray(copy.scores)) {
		copy.scores = copy.scores.map((entry) => {
			if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
			const next = { recordId: entry.recordId, relevance: entry.relevance, reason: entry.reason };
			if (typeof next.relevance === "string" && /^\d+(?:\.\d+)?$/u.test(next.relevance.trim())) {
				next.relevance = Math.round(Number(next.relevance.trim()));
			} else if (typeof next.relevance === "number" && Number.isFinite(next.relevance) && !Number.isInteger(next.relevance)) {
				next.relevance = Math.round(next.relevance);
			}
			return next;
		});
	}
	if (Array.isArray(copy.summaries)) {
		copy.summaries = copy.summaries.map((entry) => {
			if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
			const next = { recordId: entry.recordId, summary: entry.summary };
			if (entry.readingDepth !== undefined) next.readingDepth = entry.readingDepth;
			if (entry.studyDesign !== undefined) next.studyDesign = entry.studyDesign;
			if (entry.effectDirection !== undefined) next.effectDirection = entry.effectDirection;
			if (entry.methodology !== undefined) next.methodology = entry.methodology;
			if (entry.sampleOrSetting !== undefined) next.sampleOrSetting = entry.sampleOrSetting;
			if (typeof entry.keyFindings === "string") {
				const trimmed = entry.keyFindings.trim();
				if (trimmed) next.keyFindings = [trimmed];
			} else if (entry.keyFindings !== undefined) {
				next.keyFindings = entry.keyFindings;
			}
			if (entry.caveat !== undefined) next.caveat = entry.caveat;
			return next;
		});
	}
	if (Array.isArray(copy.takeaways)) {
		copy.takeaways = copy.takeaways.map((entry) => {
			if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
			const next = {
				text: entry.text,
				recordIds: typeof entry.recordIds === "string" ? coerceCommaSeparatedIds(entry.recordIds) : entry.recordIds,
			};
			if (entry.singleSource !== undefined) next.singleSource = entry.singleSource;
			if (entry.weakEvidence !== undefined) next.weakEvidence = entry.weakEvidence;
			if (entry.evidenceLevel !== undefined) next.evidenceLevel = normalizeEvidenceStrength(entry.evidenceLevel);
			return next;
		});
	}
	if (Array.isArray(copy.themes)) {
		copy.themes = copy.themes.map((entry) => {
			if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
			const next = {
				heading: entry.heading !== undefined ? entry.heading : entry.title,
				explanation: entry.explanation !== undefined ? entry.explanation : entry.synthesis,
				recordIds: typeof entry.recordIds === "string" ? coerceCommaSeparatedIds(entry.recordIds) : entry.recordIds,
			};
			if (entry.evidenceStrength !== undefined) {
				next.evidenceStrength = normalizeEvidenceStrength(entry.evidenceStrength);
			}
			return next;
		});
	}
	return copy;
}

/**
 * Modelin `/arastir` için ürettiği JSON karar paketini şema ve envanter
 * tutarlılığına göre doğrular; kırık alan varsa kısa onarım yönergesi döner.
 */
export function validateQuickScanJudgment(rawJudgment, inventory) {
	const parsed = parseTolerantJson(rawJudgment);
	if (!parsed.ok) {
		return {
			ok: false,
			value: null,
			errors: [{ path: "/", message: parsed.error }],
			feedback: `JSON ayrıştırma hatası: ${parsed.error}. Geçerli tek bir JSON nesnesi gönderin.`,
		};
	}

	const normalized = coerceJudgmentNumbers(
		normalizeEnumFields(parsed.value, {}, { stripNullStrings: true, stripNullFields: true }),
	);
	const schemaCheck = formatRepairFeedback(QUICK_SCAN_JUDGMENT_SCHEMA, normalized);
	if (!schemaCheck.ok) {
		return {
			ok: false,
			value: null,
			errors: schemaCheck.errors,
			feedback: schemaCheck.feedback,
		};
	}

	const judgment = normalized;
	const records = Array.isArray(inventory?.records) ? inventory.records : [];
	const byId = new Map(records.map((record) => [record.recordId, record]));
	const domainErrors = [];

	const seenScoreIds = new Set();
	const scoreById = new Map();
	for (const [index, item] of judgment.scores.entries()) {
		if (!byId.has(item.recordId)) {
			domainErrors.push({
				path: `/scores/${index}/recordId`,
				message: `Bilinmeyen kayıt kimliği "${item.recordId}"; envanterde yok.`,
			});
			continue;
		}
		if (seenScoreIds.has(item.recordId)) {
			domainErrors.push({
				path: `/scores/${index}/recordId`,
				message: `Yinelenen puanlanan kayıt "${item.recordId}".`,
			});
			continue;
		}
		seenScoreIds.add(item.recordId);
		scoreById.set(item.recordId, item);
	}

	const missingScores = records.filter((record) => !seenScoreIds.has(record.recordId)).map((record) => record.recordId);
	if (missingScores.length > 0 && judgment.unscoredPolicy !== "exclude_below_threshold") {
		domainErrors.push({
			path: "/scores",
			message: `Envanterdeki şu kayıtlar puanlanmamış: ${missingScores.slice(0, 15).join(", ")}${missingScores.length > 15 ? ` (+${missingScores.length - 15})` : ""}.`,
		});
	}

	const primaryPassing = [];
	for (const record of records) {
		const score = scoreById.get(record.recordId);
		if (score && score.relevance >= QUICK_SCAN_RELEVANCE_THRESHOLD && !isRetractedIntegrity(record.integrity)) {
			primaryPassing.push({ recordId: record.recordId, relevance: score.relevance });
		}
	}
	const minAllowed = primaryPassing.length < 3 ? QUICK_SCAN_SUPPORTING_THRESHOLD : QUICK_SCAN_RELEVANCE_THRESHOLD;

	for (const [index, block] of (judgment.directAnswerBlocks ?? []).entries()) {
		if (!block.text.trim()) {
			domainErrors.push({ path: `/directAnswerBlocks/${index}/text`, message: "Yanıt paragrafı boş olamaz." });
		}
		for (const id of block.recordIds) {
			const record = byId.get(id);
			const message = !record ? `Bilinmeyen kayıt kimliği "${id}".`
				: isRetractedIntegrity(record.integrity) ? `Geri çekilmiş kayıt "${id}" yanıta dayanak olamaz.`
				: (scoreById.get(id)?.relevance ?? 0) < minAllowed ? `Yanıt kaydı "${id}" için en az ${minAllowed} alaka puanı gerekir.`
				: null;
			if (message) domainErrors.push({ path: `/directAnswerBlocks/${index}/recordIds`, message });
		}
	}

	if (Array.isArray(judgment.readFullTextIds)) {
		for (const [index, refId] of judgment.readFullTextIds.entries()) {
			const record = byId.get(refId);
			if (!record) {
				domainErrors.push({
					path: `/readFullTextIds/${index}`,
					message: `Tam metin okuma listesinde bilinmeyen kayıt kimliği "${refId}".`,
				});
				continue;
			}
			if (isRetractedIntegrity(record.integrity)) {
				domainErrors.push({
					path: `/readFullTextIds/${index}`,
					message: `Geri çekilmiş kayıt "${refId}" readFullTextIds içinde yer alamaz.`,
				});
			}
		}
	}

	const seenSummaryIds = new Set();
	for (const [index, item] of judgment.summaries.entries()) {
		const record = byId.get(item.recordId);
		if (!record) {
			domainErrors.push({
				path: `/summaries/${index}/recordId`,
				message: `Özette bilinmeyen kayıt kimliği "${item.recordId}".`,
			});
			continue;
		}
		if (seenSummaryIds.has(item.recordId)) {
			domainErrors.push({
				path: `/summaries/${index}/recordId`,
				message: `Yinelenen özet kaydı "${item.recordId}".`,
			});
			continue;
		}
		seenSummaryIds.add(item.recordId);
		if (isRetractedIntegrity(record.integrity)) {
			domainErrors.push({
				path: `/summaries/${index}/recordId`,
				message: `Geri çekilmiş kayıt "${item.recordId}" özetlenemez; summaries listesinden çıkarın.`,
			});
			continue;
		}
		const score = scoreById.get(item.recordId);
		if (!score) {
			domainErrors.push({
				path: `/summaries/${index}/recordId`,
				message: `Özette puanlanmamış kayıt "${item.recordId}"; önce scores içinde puanlayın veya summaries listesinden çıkarın.`,
			});
		} else if (score.relevance < minAllowed) {
			domainErrors.push({
				path: `/summaries/${index}/recordId`,
				message: `Eşik (${minAllowed}) altındaki kayıt "${item.recordId}" (${score.relevance}) özetlenemez; summaries listesinden çıkarın.`,
			});
		}
	}

	const recordNum = (id) => {
		const m = /^R(\d+)$/u.exec(id);
		return m ? Number.parseInt(m[1], 10) : Number.MAX_SAFE_INTEGER;
	};
	const primarySorted = [...primaryPassing].sort((a, b) => b.relevance - a.relevance || recordNum(a.recordId) - recordNum(b.recordId));
	const primaryIdSet = new Set(primarySorted.map((item) => item.recordId));
	const mandatorySummaryIds = new Set(primarySorted.slice(0, MANDATORY_SUMMARY_CAP).map((item) => item.recordId));
	for (const id of judgment.readFullTextIds ?? []) {
		if (primaryIdSet.has(id)) mandatorySummaryIds.add(id);
	}
	const missingSummaries = primarySorted
		.filter((item) => mandatorySummaryIds.has(item.recordId) && !seenSummaryIds.has(item.recordId))
		.map((item) => item.recordId);
	if (missingSummaries.length > 0) {
		domainErrors.push({
			path: "/summaries",
			message: `Eşiği (>=${QUICK_SCAN_RELEVANCE_THRESHOLD}) geçen ve geri çekilmemiş kayıtlar için özet eksik: ${missingSummaries.join(", ")}.`,
		});
	}

	for (const [index, takeaway] of judgment.takeaways.entries()) {
		for (const refId of takeaway.recordIds) {
			const record = byId.get(refId);
			if (!record) {
				domainErrors.push({
					path: `/takeaways/${index}/recordIds`,
					message: `Çıkarımda bilinmeyen kayıt kimliği "${refId}".`,
				});
				continue;
			}
			if (isRetractedIntegrity(record.integrity)) {
				domainErrors.push({
					path: `/takeaways/${index}/recordIds`,
					message: `Geri çekilmiş kayıt "${refId}" çıkarıma dayanak olamaz.`,
				});
				continue;
			}
			const score = scoreById.get(refId);
			if (!score) {
				domainErrors.push({
					path: `/takeaways/${index}/recordIds`,
					message: `Çıkarımda puanlanmamış kayıt "${refId}" dayanak olamaz.`,
				});
			} else if (score.relevance < minAllowed) {
				domainErrors.push({
					path: `/takeaways/${index}/recordIds`,
					message: `Çıkarım yalnızca eşik (>=${minAllowed}) üstü özetlere dayanabilir; "${refId}" puanı ${score.relevance}.`,
				});
			}
		}
	}

	if (Array.isArray(judgment.themes)) {
		for (const [index, theme] of judgment.themes.entries()) {
			for (const refId of theme.recordIds) {
				const record = byId.get(refId);
				if (!record) {
					domainErrors.push({
						path: `/themes/${index}/recordIds`,
						message: `Temada bilinmeyen kayıt kimliği "${refId}".`,
					});
					continue;
				}
				if (isRetractedIntegrity(record.integrity)) {
					domainErrors.push({
						path: `/themes/${index}/recordIds`,
						message: `Geri çekilmiş kayıt "${refId}" temaya dayanak olamaz.`,
					});
					continue;
				}
				const score = scoreById.get(refId);
				if (!score) {
					domainErrors.push({
						path: `/themes/${index}/recordIds`,
						message: `Temada puanlanmamış kayıt "${refId}" dayanak olamaz.`,
					});
				} else if (score.relevance < minAllowed) {
					domainErrors.push({
						path: `/themes/${index}/recordIds`,
						message: `Tema yalnızca eşik (>=${minAllowed}) üstü kayıtlara dayanabilir; "${refId}" puanı ${score.relevance}.`,
					});
				}
			}
		}
	}

	if (domainErrors.length > 0) {
		const lines = [
			`Envanter doğrulamasında ${domainErrors.length} sorun bulundu; düzeltip yeniden gönderin:`,
			...domainErrors.slice(0, 12).map((item) => `- ${item.path}: ${item.message}`),
		];
		return {
			ok: false,
			value: null,
			errors: domainErrors,
			feedback: lines.join("\n"),
		};
	}

	return { ok: true, value: judgment, errors: [], feedback: "" };
}
