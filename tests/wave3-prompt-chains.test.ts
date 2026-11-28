import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

const rootDir = join(import.meta.dirname, "..");

const WAVE3_PROMPTS = [
	"prompts/tez.md",
	"prompts/arastir.md",
	"prompts/derinarastir.md",
	"prompts/literatur.md",
	"prompts/scrape.md",
	"prompts/taslak.md",
	"prompts/oneri.md",
	"prompts/tekrarla.md",
	"prompts/deney.md",
	"prompts/ozetle.md",
	"prompts/karsilastir.md",
	"prompts/incele.md",
] as const;

const WAVE3_AGENTS = [
	".katip/agents/researcher.md",
	".katip/agents/reviewer.md",
	".katip/agents/verifier.md",
] as const;

function readDoc(relPath: string): string {
	return readFileSync(join(rootDir, relPath), "utf8");
}

describe("wave 3 W3-B: prompt & agent handover chains", () => {
	it("preserves pure LF (no CR) line endings across all 12 prompts and 3 agent definitions", () => {
		for (const relPath of [...WAVE3_PROMPTS, ...WAVE3_AGENTS]) {
			const raw = readDoc(relPath);
			assert.equal(raw.includes("\r"), false, `${relPath} CRLF (\\r) içermemeli; tekil LF zorunlu`);
			assert.ok(raw.includes("\n"), `${relPath} geçerli LF satırları içermeli`);
		}
	});

	it("prioritizes first-class Pi tools (katip_tez, katip_kaynak, katip_docx_yok_tez) and proposal/literature handover in prompts/tez.md", () => {
		const tez = readDoc("prompts/tez.md");
		assert.match(tez, /katip_tez/);
		assert.match(tez, /katip_kaynak/);
		assert.match(tez, /katip_docx_yok_tez/);
		assert.match(tez, /oneriSlug/);
		assert.match(tez, /literaturSlug/);
		assert.match(tez, /thesisMode:\s*true/);
		assert.match(tez, /preflight:\s*true/);
		assert.match(tez, /consistency/);
		assert.match(tez, /doi_integrity/);
	});

	it("wires research workflow handovers across arastir, derinarastir, literatur, scrape, and oneri", () => {
		const arastir = readDoc("prompts/arastir.md");
		assert.match(arastir, /saveToLibrary:\s*false/);
		assert.match(arastir, /\/docx <slug>/);
		assert.match(arastir, /\/derinarastir/);
		assert.match(arastir, /\/literatur/);

		for (const relPath of ["prompts/derinarastir.md", "prompts/literatur.md"]) {
			const doc = readDoc(relPath);
			assert.match(doc, /-inventory\.json/, `${relPath} tohum inventory devrini belirtmeli`);
			assert.match(doc, /-scrape\.json/, `${relPath} tohum scrape devrini belirtmeli`);
			assert.match(doc, /belge_parcala/, `${relPath} uzun PDF için belge_parcala belirtmeli`);
			assert.match(doc, /bioc/, `${relPath} PMC bioc kullanımını belirtmeli`);
			assert.match(doc, /autoOnDeliver/, `${relPath} autoOnDeliver DOCX notunu taşımalı`);
			assert.match(doc, /--kor-hakem/, `${relPath} --kor-hakem bayrağını taşımalı`);
			assert.match(doc, /--on-kontrol/, `${relPath} --on-kontrol bayrağını taşımalı`);
			assert.match(doc, /\/tez/, `${relPath} /tez devrini belirtmeli`);
			assert.match(doc, /\/taslak/, `${relPath} /taslak devrini belirtmeli`);
		}

		const scrape = readDoc("prompts/scrape.md");
		assert.match(scrape, /saveToLibrary/);
		assert.match(scrape, /verifyIntegrity/);
		assert.match(scrape, /citationStyle/);
		assert.match(scrape, /katip_kaynak/);
		assert.match(scrape, /\/tez/);
		assert.match(scrape, /\/taslak/);
		assert.match(scrape, /\/derinarastir/);

		const oneri = readDoc("prompts/oneri.md");
		assert.match(oneri, /katip_tez/);
		assert.match(oneri, /oneriSlug/);
	});

	it("wires draft, review, reproduction, experiment, summarize, and compare handovers", () => {
		const taslak = readDoc("prompts/taslak.md");
		assert.match(taslak, /outputs\/\.library\/references\.json/);
		assert.match(taslak, /katip_kaynak/);
		assert.match(taslak, /autoresearch\.jsonl/);
		assert.match(taslak, /provenanceRef/);
		assert.match(taslak, /\/incele/);
		assert.match(taslak, /katip_docx_dergipark/);
		assert.match(taslak, /blindReview/);
		assert.match(taslak, /--kor-hakem/);

		const incele = readDoc("prompts/incele.md");
		assert.match(incele, /belge_parcala/);
		assert.match(incele, /katip_kaynak/);
		assert.match(incele, /doi_integrity/);

		const tekrarla = readDoc("prompts/tekrarla.md");
		assert.match(tekrarla, /outputs\/<slug>-recipe\.md/);

		const deney = readDoc("prompts/deney.md");
		assert.match(deney, /autoresearch\.jsonl/);
		assert.match(deney, /\/taslak/);
		assert.match(deney, /bolum-04-bulgular\.md/);

		const ozetle = readDoc("prompts/ozetle.md");
		assert.match(ozetle, /bioc/);
		assert.match(ozetle, /belge_parcala/);
		assert.match(ozetle, /katip_kaynak/);
		assert.match(ozetle, /\/karsilastir/);

		const karsilastir = readDoc("prompts/karsilastir.md");
		assert.match(karsilastir, /-summary\.md/);
		assert.match(karsilastir, /-hizli\.md/);
		assert.match(karsilastir, /katip_kaynak/);
	});

	it("updates researcher, reviewer, and verifier agent contracts with chunking, bioc/pmcLinks, consistency, citation_contexts, and doi_integrity", () => {
		const researcher = readDoc(".katip/agents/researcher.md");
		assert.match(researcher, /belge_parcala/);
		assert.match(researcher, /bioc/);
		assert.match(researcher, /pmcLinks/);

		const reviewer = readDoc(".katip/agents/reviewer.md");
		assert.match(reviewer, /belge_parcala/);
		assert.match(reviewer, /consistency/);
		assert.match(reviewer, /citation_contexts/);
		assert.match(reviewer, /summary/);

		const verifier = readDoc(".katip/agents/verifier.md");
		assert.match(verifier, /doi_integrity/);
		assert.match(verifier, /katip_kaynak/);
		assert.match(verifier, /Retraction Watch/);
		assert.match(verifier, /consistency/);
	});
});
