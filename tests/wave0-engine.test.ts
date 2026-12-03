import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { SKELETON_HINTS } from "../extensions/research-tools/engine/research-engine-schemas.js";
import { buildCleanPrompt, parseResearchCommand } from "../extensions/research-tools/engine/research-run.js";
import {
	AUXILIARY_DOC_KINDS,
	AUXILIARY_DOC_SCHEMAS,
	EVIDENCE_JUDGMENT_SCHEMA,
	QUICK_SCAN_JUDGMENT_SCHEMA,
	RESEARCH_SYNTHESIS_SCHEMA,
	REVIEW_REPORT_SCHEMA,
	formatRepairFeedback,
	validateAuxiliaryDoc,
	validateResearchSynthesis,
	validateReviewReport,
} from "../scripts/lib/research/index.mjs";

describe("wave 0 engine: /literatur kip:<ad> parser", () => {
	it("parses bare modes and kip:<ad> prefix at start, middle, or end of command", () => {
		assert.deepEqual(parseResearchCommand("/literatur kip:sistemli diyabet"), {
			command: "literatur",
			resumeSlug: null,
			mode: "sistemli",
			topic: "diyabet",
		});
		assert.deepEqual(parseResearchCommand("/literatur sistemli diyabet"), {
			command: "literatur",
			resumeSlug: null,
			mode: "sistemli",
			topic: "diyabet",
		});
		assert.deepEqual(parseResearchCommand("/literatur diyabet kip:kapsam"), {
			command: "literatur",
			resumeSlug: null,
			mode: "kapsam",
			topic: "diyabet",
		});
		assert.deepEqual(parseResearchCommand("/literatur yapay kip:konu zeka"), {
			command: "literatur",
			resumeSlug: null,
			mode: "konu",
			topic: "yapay zeka",
		});
		assert.equal(
			buildCleanPrompt(parseResearchCommand("/literatur kip:sistemli diyabet")!),
			"/literatur sistemli diyabet",
		);
	});

	it("handles Turkish characters and case-insensitivity for kip:<ad> and bare modes", () => {
		assert.deepEqual(parseResearchCommand("/literatur kip:hızlı yapay zeka"), {
			command: "literatur",
			resumeSlug: null,
			mode: "hizli",
			topic: "yapay zeka",
		});
		assert.deepEqual(parseResearchCommand("/literatur kip:külliyat klinik denemeler"), {
			command: "literatur",
			resumeSlug: null,
			mode: "kulliyat",
			topic: "klinik denemeler",
		});
		assert.deepEqual(parseResearchCommand("/literatur kip:güncelle migren tedavisi"), {
			command: "literatur",
			resumeSlug: null,
			mode: "guncelle",
			topic: "migren tedavisi",
		});
		assert.deepEqual(parseResearchCommand("/literatur diyabet KİP:SİSTEMLİ"), {
			command: "literatur",
			resumeSlug: null,
			mode: "sistemli",
			topic: "diyabet",
		});
		assert.deepEqual(parseResearchCommand("/literatur KIP:GÜNCELLE kardiyoloji"), {
			command: "literatur",
			resumeSlug: null,
			mode: "guncelle",
			topic: "kardiyoloji",
		});
		assert.deepEqual(parseResearchCommand("/literatur Hızlı yapay zeka"), {
			command: "literatur",
			resumeSlug: null,
			mode: "hizli",
			topic: "yapay zeka",
		});
	});

	it("leaves invalid kip values and /derinarastir arguments untouched in topic", () => {
		assert.deepEqual(parseResearchCommand("/literatur kip:bilinmeyen diyabet"), {
			command: "literatur",
			resumeSlug: null,
			mode: null,
			topic: "kip:bilinmeyen diyabet",
		});
		assert.deepEqual(parseResearchCommand("/derinarastir kip:sistemli diyabet"), {
			command: "derinarastir",
			resumeSlug: null,
			mode: null,
			topic: "kip:sistemli diyabet",
		});
	});
});

describe("wave 0 engine: SKELETON_HINTS strict schema parity", () => {
	it("passes validateAuxiliaryDoc and strict TypeBox schema checks for every auxiliary docKind", () => {
		for (const docKind of AUXILIARY_DOC_KINDS) {
			const hint = SKELETON_HINTS[docKind];
			assert.ok(hint, `SKELETON_HINTS.${docKind} eksik`);
			const parsed = JSON.parse(hint) as Record<string, unknown>;

			const directSchema = formatRepairFeedback(
				AUXILIARY_DOC_SCHEMAS[docKind as keyof typeof AUXILIARY_DOC_SCHEMAS],
				parsed,
			);
			assert.equal(directSchema.ok, true, `${docKind} strict şema hatası: ${directSchema.feedback}`);
			assert.deepEqual(directSchema.errors, []);

			const validated = validateAuxiliaryDoc(docKind, hint);
			assert.equal(validated.ok, true, `${docKind} validateAuxiliaryDoc hatası: ${validated.feedback}`);
			assert.deepEqual(validated.errors, []);
		}
	});

	it("aligns SKELETON_HINTS.incele and SKELETON_HINTS.tarif keys exactly with render-auxiliary.mjs", () => {
		const incele = JSON.parse(SKELETON_HINTS.incele!) as Record<string, unknown>;
		assert.equal("questions" in incele, false);
		assert.equal(typeof incele.reproducibility, "string");
		assert.equal(typeof incele.recommendation, "string");

		const tarif = JSON.parse(SKELETON_HINTS.tarif!) as Record<string, unknown>;
		assert.equal("question" in tarif, false);
		assert.equal("datasets" in tarif, false);
		assert.equal("gaps" in tarif, false);
		assert.equal(typeof tarif.targetTask, "string");
		assert.ok(Array.isArray(tarif.datasetNotes));
		assert.ok(Array.isArray(tarif.knownGaps));
		assert.ok(Array.isArray(tarif.implementationPlan) && tarif.implementationPlan.length >= 1);
		const firstRecipe = (tarif.recipes as Array<Record<string, unknown>>)[0]!;
		assert.deepEqual(Object.keys(firstRecipe).sort(), [
			"codeOrDocs",
			"compute",
			"dataset",
			"hyperparameters",
			"method",
			"name",
			"result",
			"source",
			"status",
		]);
	});

	it("validates every remaining core engine SKELETON_HINTS entry against its strict schema", () => {
		const coreSchemas = {
			hizli_yayinla: QUICK_SCAN_JUDGMENT_SCHEMA,
			kanit_paketi_kur: EVIDENCE_JUDGMENT_SCHEMA,
			rapor_uret: RESEARCH_SYNTHESIS_SCHEMA,
			inceleme_kaydet: REVIEW_REPORT_SCHEMA,
		} as const;

		for (const [key, schema] of Object.entries(coreSchemas)) {
			const hint = SKELETON_HINTS[key];
			assert.ok(hint, `SKELETON_HINTS.${key} eksik`);
			const parsed = JSON.parse(hint) as Record<string, unknown>;
			const check = formatRepairFeedback(schema, parsed);
			assert.equal(check.ok, true, `${key} strict şema hatası: ${check.feedback}`);
			assert.deepEqual(check.errors, []);
		}

		const synCheck = validateResearchSynthesis(SKELETON_HINTS.rapor_uret!, { claimIds: ["c1"] });
		assert.equal(synCheck.ok, true, synCheck.feedback);

		const revCheck = validateReviewReport(SKELETON_HINTS.inceleme_kaydet!);
		assert.equal(revCheck.ok, true, revCheck.feedback);

		assert.doesNotThrow(() => JSON.parse(SKELETON_HINTS.evidence_sistemli!));
		const covered = new Set<string>([...AUXILIARY_DOC_KINDS, ...Object.keys(coreSchemas), "evidence_sistemli"]);
		assert.deepEqual(Object.keys(SKELETON_HINTS).sort(), [...covered].sort());
	});
});
