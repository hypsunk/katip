// `katip_arastirma` için Postel argüman normalizasyonu, dosya tabanlı JSON yükleme
// ve doğrulama hatası sonrası bekleyen taslak (`.pending.json`) önbelleği yardımcıları.
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import {
	ResearchError,
	foldSlugText,
	parseTolerantJson,
	resolveWorkspacePath,
	writeFileAtomicSync,
} from "../../../scripts/lib/research/index.mjs";

export type PendingPayloadOperation = "hizli_yayinla" | "rapor_uret" | "kanit_paketi_kur";
export type PendingPayloadParamName = "judgmentPath" | "synthesisPath" | "evidenceJudgmentPath";

/** `evidenceJudgment` girdisindeki izin verilmeyen `integrity`/`integrityEvidenceRef` alanlarını temizler. */
export function sanitizeEvidenceJudgment(raw: unknown): unknown {
	let obj: Record<string, unknown> | null = null;
	if (typeof raw === "string") {
		const parsed = parseTolerantJson(raw);
		if (parsed.ok && parsed.value && typeof parsed.value === "object" && !Array.isArray(parsed.value)) {
			obj = parsed.value as Record<string, unknown>;
		} else {
			return raw;
		}
	} else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
		obj = raw as Record<string, unknown>;
	} else {
		return raw;
	}
	if (!Array.isArray(obj.evidence)) return obj;
	const cleanedEvidence = obj.evidence.map((entry) => {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
		const copy = { ...(entry as Record<string, unknown>) };
		delete copy.integrity;
		delete copy.integrityEvidenceRef;
		return copy;
	});
	return { ...obj, evidence: cleanedEvidence };
}

const OPTIONAL_TOP_LEVEL_KEYS = [
	"documentPath", "proposalPath", "proposal", "snapshotId", "quote", "slug", "stage",
	"inputDigest", "reviewDigest", "reason", "planDigest", "candidateAttempt", "evidenceTasks",
	"judgment", "judgmentPath", "webCoverage", "evidenceJudgment", "evidenceJudgmentPath",
	"synthesis", "synthesisPath", "review", "outputPath", "validatedBundlePath",
	"autoRevalidate", "overwrite", "saveToLibrary", "exportFormats",
	"attempt", "docKind", "payload", "sourcePath", "maxChunkChars", "overlapChars",
	"experiment", "ledgerPath",
] as const;

const NUMERIC_STRING_KEYS = ["candidateAttempt", "attempt", "maxChunkChars", "overlapChars"] as const;
const JSON_OBJECT_KEYS = ["judgment", "evidenceJudgment", "synthesis", "review", "payload", "experiment", "proposal"] as const;
const SCHEMA_VERSIONED_KEYS = ["judgment", "synthesis", "evidenceJudgment", "review"] as const;

const JUDGMENT_OPTIONAL_NULLABLE_KEYS = [
	"directAnswer", "directAnswerBlocks", "themes", "practicalGuidance", "openQuestions", "webNotes", "readFullTextIds", "unscoredPolicy",
] as const;

const SUMMARY_OPTIONAL_NULLABLE_KEYS = [
	"readingDepth", "studyDesign", "effectDirection", "methodology", "sampleOrSetting", "keyFindings", "caveat",
] as const;

const UNASSESSABLE_VARIANTS = new Set([
	"unassessable", "erişilemedi", "erisilemedi", "değerlendirilemedi", "degerlendirilemedi",
]);

function splitIdListString(raw: string): string[] {
	return raw
		.split(/[,;\n]+/u)
		.map((part) => part.trim())
		.filter(Boolean);
}

/** `hizli_yayinla` judgment nesnesini Pi AJV doğrulamasından önce toleranslı biçimde normalize eder. */
export function normalizeQuickScanJudgmentArg(raw: unknown): unknown {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
	const obj = { ...(raw as Record<string, unknown>) };
	if (obj.schemaVersion === undefined || obj.schemaVersion === null) {
		obj.schemaVersion = 1;
	}
	for (const key of JUDGMENT_OPTIONAL_NULLABLE_KEYS) {
		if (obj[key] === null) delete obj[key];
	}
	if (typeof obj.readFullTextIds === "string") {
		obj.readFullTextIds = splitIdListString(obj.readFullTextIds);
	}
	if (Array.isArray(obj.directAnswerBlocks)) {
		obj.directAnswerBlocks = obj.directAnswerBlocks.map((block) => {
			if (!block || typeof block !== "object" || Array.isArray(block) || typeof block.recordIds !== "string") return block;
			return { ...block, recordIds: splitIdListString(block.recordIds) };
		});
	}
	if (obj.limitations === null) {
		obj.limitations = [];
	} else if (typeof obj.limitations === "string") {
		const trimmed = obj.limitations.trim();
		obj.limitations = trimmed ? [trimmed] : [];
	}
	for (const arrKey of ["practicalGuidance", "openQuestions"] as const) {
		if (typeof obj[arrKey] === "string") {
			const trimmed = (obj[arrKey] as string).trim();
			if (trimmed) obj[arrKey] = [trimmed];
			else delete obj[arrKey];
		}
	}
	if (Array.isArray(obj.summaries)) {
		obj.summaries = obj.summaries.map((item) => {
			if (!item || typeof item !== "object" || Array.isArray(item)) return item;
			const copy = { ...(item as Record<string, unknown>) };
			for (const key of SUMMARY_OPTIONAL_NULLABLE_KEYS) {
				if (copy[key] === null) delete copy[key];
			}
			if (typeof copy.keyFindings === "string") {
				const trimmed = copy.keyFindings.trim();
				if (trimmed) copy.keyFindings = [trimmed];
				else delete copy.keyFindings;
			}
			return copy;
		});
	}
	if (Array.isArray(obj.themes)) {
		obj.themes = obj.themes.map((item) => {
			if (!item || typeof item !== "object" || Array.isArray(item)) return item;
			const copy = { ...(item as Record<string, unknown>) };
			if (copy.evidenceStrength === null) delete copy.evidenceStrength;
			if (typeof copy.recordIds === "string") copy.recordIds = splitIdListString(copy.recordIds);
			return copy;
		});
	}
	if (Array.isArray(obj.takeaways)) {
		obj.takeaways = obj.takeaways.map((item) => {
			if (!item || typeof item !== "object" || Array.isArray(item)) return item;
			const copy = { ...(item as Record<string, unknown>) };
			for (const key of ["singleSource", "weakEvidence", "evidenceLevel"] as const) {
				if (copy[key] === null) delete copy[key];
			}
			if (typeof copy.recordIds === "string") copy.recordIds = splitIdListString(copy.recordIds);
			return copy;
		});
	}
	return obj;
}

/** `rapor_uret` synthesis nesnesinde `schemaVersion` doldurur ve bloklardaki null alanları temizler. */
export function normalizeSynthesisArg(raw: unknown): unknown {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
	const syn = { ...(raw as Record<string, unknown>) };
	if (syn.schemaVersion === undefined || syn.schemaVersion === null) {
		syn.schemaVersion = 1;
	}
	if (Array.isArray(syn.sections)) {
		syn.sections = syn.sections.map((sec) => {
			if (!sec || typeof sec !== "object" || Array.isArray(sec)) return sec;
			const secObj = sec as Record<string, unknown>;
			if (!Array.isArray(secObj.blocks)) return sec;
			return {
				...secObj,
				blocks: secObj.blocks.map((blk) => {
					if (!blk || typeof blk !== "object" || Array.isArray(blk)) return blk;
					const copy = { ...(blk as Record<string, unknown>) };
					if (copy.claimIds === null) delete copy.claimIds;
					if (copy.text === null) delete copy.text;
					if (copy.table === null) delete copy.table;
					return copy;
				}),
			};
		});
	}
	return syn;
}

/** `kanit_paketi_kur` evidenceJudgment nesnesini temizler, `schemaVersion` ve `unassessable` verdict'ını doldurur. */
export function normalizeEvidenceJudgmentArg(raw: unknown): unknown {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
	const sanitized = { ...(sanitizeEvidenceJudgment(raw) as Record<string, unknown>) };
	if (sanitized.schemaVersion === undefined || sanitized.schemaVersion === null) {
		sanitized.schemaVersion = 1;
	}
	if (Array.isArray(sanitized.evidence)) {
		sanitized.evidence = sanitized.evidence.map((entry) => {
			if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
			const row = { ...(entry as Record<string, unknown>) };
			const assess = typeof row.assessment === "string" ? row.assessment.trim().toLowerCase() : "";
			if (row.verdict === undefined && UNASSESSABLE_VARIANTS.has(assess)) {
				row.verdict = null;
			}
			return row;
		});
	}
	return sanitized;
}

/** `katip_arastirma.prepareArguments` — Pi AJV öncesi Postel argüman normalizasyonu. */
export function prepareResearchEngineArguments(args: unknown): unknown {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args;
	const input = { ...(args as Record<string, unknown>) };
	for (const key of OPTIONAL_TOP_LEVEL_KEYS) {
		if (input[key] === null || input[key] === "" || input[key] === "null") delete input[key];
	}
	for (const numKey of NUMERIC_STRING_KEYS) {
		const rawNum = input[numKey];
		if (typeof rawNum === "string" && /^\d+$/u.test(rawNum.trim())) input[numKey] = Number(rawNum.trim());
	}
	for (const jsonKey of JSON_OBJECT_KEYS) {
		if (typeof input[jsonKey] === "string") {
			const parsed = parseTolerantJson(input[jsonKey]);
			if (parsed.ok && parsed.value && typeof parsed.value === "object" && !Array.isArray(parsed.value)) {
				input[jsonKey] = parsed.value;
			}
		}
	}
	for (const key of SCHEMA_VERSIONED_KEYS) {
		const val = input[key];
		if (val && typeof val === "object" && !Array.isArray(val)) {
			const copy = { ...(val as Record<string, unknown>) };
			if (copy.schemaVersion === undefined || copy.schemaVersion === null) copy.schemaVersion = 1;
			input[key] = copy;
		}
	}
	if (input.judgment && typeof input.judgment === "object" && !Array.isArray(input.judgment)) {
		input.judgment = normalizeQuickScanJudgmentArg(input.judgment);
	}
	if (input.synthesis && typeof input.synthesis === "object" && !Array.isArray(input.synthesis)) {
		input.synthesis = normalizeSynthesisArg(input.synthesis);
	}
	if (input.evidenceJudgment && typeof input.evidenceJudgment === "object" && !Array.isArray(input.evidenceJudgment)) {
		input.evidenceJudgment = normalizeEvidenceJudgmentArg(input.evidenceJudgment);
	}
	return input;
}

/** Çalışma alanı içindeki JSON taslak dosyasını güvenle okur, toleranslı ayrıştırır ve normalize eder. */
export function loadJsonPayloadFromPath(input: {
	workspaceRoot: string;
	targetPath: string;
	label: string;
	normalize?: (raw: unknown) => unknown;
}): { ok: true; value: unknown; relativePath: string } | { ok: false; text: string; error: string } {
	let resolved;
	try {
		resolved = resolveWorkspacePath({
			workspaceRoot: input.workspaceRoot,
			target: input.targetPath,
			label: input.label,
			mustExist: true,
		});
	} catch (error) {
		const message = error instanceof ResearchError ? `${error.code}: ${error.message}` : String(error);
		return { ok: false, text: message, error: message };
	}
	let rawText: string;
	try {
		rawText = readFileSync(resolved.absolute, "utf8");
	} catch (error) {
		const message = `${input.label} okunamadı (${resolved.relative}): ${error instanceof Error ? error.message : String(error)}`;
		return { ok: false, text: message, error: "E_PAYLOAD_READ" };
	}
	const parsed = parseTolerantJson(rawText);
	if (!parsed.ok || !parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
		const reason = parsed.ok ? "Kök JSON bir nesne olmalıdır." : parsed.error;
		return {
			ok: false,
			text: `${input.label} geçerli bir JSON nesnesi değil (${resolved.relative}): ${reason}`,
			error: "E_PAYLOAD_JSON_INVALID",
		};
	}
	return {
		ok: true,
		value: input.normalize ? input.normalize(parsed.value) : parsed.value,
		relativePath: resolved.relative.replace(/\\/gu, "/"),
	};
}

/** Satır içi JSON nesnesi veya çalışma alanı içi `*Path` dosyasını tek adımda çözer. */
export function resolveInlineOrPathPayload(input: {
	workspaceRoot: string;
	inlineValue: unknown;
	filePath?: string;
	label: string;
	missingMessage: string;
	normalize?: (raw: unknown) => unknown;
}): { ok: true; value: unknown; fromPath: boolean } | { ok: false; text: string; error: string } {
	if (input.inlineValue !== undefined) {
		return { ok: true, value: input.inlineValue, fromPath: false };
	}
	if (input.filePath) {
		const loaded = loadJsonPayloadFromPath({
			workspaceRoot: input.workspaceRoot,
			targetPath: input.filePath,
			label: input.label,
			normalize: input.normalize,
		});
		return loaded.ok ? { ok: true, value: loaded.value, fromPath: true } : loaded;
	}
	return { ok: false, text: input.missingMessage, error: "E_ARGUMENT_MISSING" };
}

function resolvePendingDraftTarget(workspaceRoot: string, rawSlug: string, islem: PendingPayloadOperation) {
	const safeSlug = foldSlugText(rawSlug).split("-").filter(Boolean).slice(0, 8).join("-") || "taslak";
	return resolveWorkspacePath({
		workspaceRoot,
		target: join("outputs", ".drafts", `${safeSlug}-${islem}.pending.json`),
		label: "bekleyen taslak yükü",
	});
}

/** Doğrulama hatasında ham satır içi yükü diske kaydeder ve 1 satırlık düzenleme ipucu döndürür. */
export function savePendingPayload(input: {
	workspaceRoot: string;
	slug: string;
	islem: PendingPayloadOperation;
	payload: unknown;
	paramName: PendingPayloadParamName;
}): { path: string; hint: string } | null {
	try {
		const target = resolvePendingDraftTarget(input.workspaceRoot, input.slug, input.islem);
		const serialized =
			typeof input.payload === "string"
				? `${input.payload.trimEnd()}\n`
				: `${JSON.stringify(input.payload, null, 2)}\n`;
		writeFileAtomicSync(target.absolute, serialized);
		const relPosix = target.relative.replace(/\\/gu, "/");
		return {
			path: relPosix,
			hint: `Gönderdiğiniz yük kaydedildi: ${relPosix} — tüm JSON'u baştan yazmak yerine yalnızca hatalı satırı \`edit\` ile düzeltip \`${input.paramName}\` parametresiyle yeniden çağırabilirsiniz.`,
		};
	} catch {
		return null;
	}
}

/** Başarılı bir çağrı sonrası varsa önceki `.pending.json` önbellek dosyasını temizler. */
export function clearPendingPayload(input: {
	workspaceRoot: string;
	slug: string;
	islem: PendingPayloadOperation;
}): void {
	try {
		const target = resolvePendingDraftTarget(input.workspaceRoot, input.slug, input.islem);
		rmSync(target.absolute, { force: true });
	} catch {
		// Temizlik hatası başarılı işlemi bozmaz.
	}
}
