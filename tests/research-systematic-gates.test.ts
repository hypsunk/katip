import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
	ResearchError,
	buildPublicationFiles,
	computeInputDigest,
	computePrisma,
	createRun,
	getProfile,
	lastStepFor,
	publishRun,
	readRun,
	renderResearchReport,
	sha256,
	submitStage,
	validateEvidenceBundleSync,
	writeEvidenceArtifacts,
	type ResearchSynthesis,
} from "../scripts/lib/research/index.mjs";
import {
	assertSystematicPublicationReady,
	isSystematicLiteratur,
	validateSystematicEvidenceProposal,
} from "../scripts/lib/research/systematic-gates.mjs";
import { CHANNEL_COVERAGE } from "./fixtures/research-channel-coverage.js";
import { writeChannelReceipts } from "./fixtures/research-channel-receipts.js";

function createWorkspace(): string {
	const root = mkdtempSync(join(tmpdir(), "katip-sys-gates-"));
	mkdirSync(join(root, "outputs", ".drafts"), { recursive: true });
	return root;
}

async function commitStage(
	workspace: string,
	slug: string,
	stage: "plan" | "evidence" | "draft" | "verify" | "review",
	attempt: number,
	extra: Record<string, unknown> = {},
) {
	const state = readRun(workspace, slug);
	const inputDigest = computeInputDigest(state, stage, attempt);
	const proposalPath = `outputs/.drafts/${slug}-${stage}-a${attempt}.proposed.json`;
	writeFileSync(join(workspace, proposalPath), JSON.stringify({ schemaVersion: 1, stage, attempt, ...extra }), "utf8");
	return submitStage({ workspace, slug, stage, attempt, proposalPath, inputDigest });
}

function rejectsCode(promise: Promise<unknown>, code: string): Promise<void> {
	return assert.rejects(promise, (error: unknown) => {
		assert.ok(error instanceof ResearchError || (typeof error === "object" && error !== null && "code" in error));
		assert.equal((error as { code: string }).code, code);
		return true;
	});
}

function throwsCode(callback: () => unknown, code: string): void {
	assert.throws(callback, (error: unknown) => {
		assert.ok(error instanceof ResearchError || (typeof error === "object" && error !== null && "code" in error));
		assert.equal((error as { code: string }).code, code);
		return true;
	});
}

function screeningRecordsFixture() {
	return {
		acquisitions: [
			{ doi: "10.1000/sys-a" },
			{ doi: "10.1000/sys-a" },
			{ doi: "10.1000/sys-b" },
			{ doi: "10.1000/sys-c" },
		],
		decisions: [
			{ reportId: "r1", stage: "title_abstract", decision: "exclude", primaryReason: "E1", resolution: "resolved" },
			{ reportId: "r2", stage: "full_text", decision: "include", primaryReason: null, resolution: "resolved" },
			{ reportId: "r3", stage: "full_text", decision: "include", primaryReason: null, resolution: "resolved" },
		],
		reports: [
			{ id: "r2", studyId: "st1" },
			{ id: "r3", studyId: "st2" },
		],
	};
}

function validQualityFixture() {
	return [
		{
			tool: "RoB2",
			version: "2019",
			reportId: "r2",
			domains: [{ id: "D1-randomization", judgment: "low", rationale: "Bilgisayarlı randomizasyon açıklandı.", evidenceRefs: ["p1"] }],
			assessor: { id: "reviewer" },
		},
	];
}

function validGradeFixture() {
	return [
		{
			comparisonId: "cmp-1",
			outcomeId: "migraine-days",
			timepoint: "12w",
			certainty: "moderate",
			contributingReportIds: ["r2", "r3"],
			evidenceDigest: "sha256:" + "b".repeat(64),
			assessor: { id: "verifier" },
			domains: Object.fromEntries(
				[
					"risk_of_bias",
					"inconsistency",
					"indirectness",
					"imprecision",
					"publication_bias",
					"large_effect",
					"dose_response",
					"residual_confounding",
				].map((domain) => [domain, { status: "assessed", reason: "Kanıt düzeyinde değerlendirildi.", evidenceRefs: ["p1"] }]),
			),
		},
	];
}

function validChecklistsFixture() {
	return [
		{
			standard: "PRISMA2020",
			itemId: "16a",
			status: "met",
			artifactRefs: ["outputs/sistemli.md"],
			assessor: { id: "reviewer" },
		},
	];
}

function validEvidencePayload(options: { useScreeningRecords?: boolean } = {}) {
	const prismaPart = options.useScreeningRecords
		? { screeningRecords: screeningRecordsFixture() }
		: { prisma: computePrisma(screeningRecordsFixture()) };
	return {
		channelCoverage: CHANNEL_COVERAGE,
		...prismaPart,
		quality: validQualityFixture(),
		grade: validGradeFixture(),
		checklists: validChecklistsFixture(),
	};
}

const CITED_SYNTHESIS: ResearchSynthesis = {
	schemaVersion: 1,
	title: "Sistemli İnceleme Bulguları",
	profile: "sistemli",
	executiveSummary: ["İki randomize çalışma sistematik olarak sentezlenmiştir."],
	sections: [
		{
			title: "Ana Bulgular",
			blocks: [{ kind: "claim", text: "Müdahale aylık atak sayısını anlamlı biçimde azaltmıştır.", claimIds: ["c1"] }],
		},
		{
			title: "Sınırlamalar",
			blocks: [{ kind: "limitation", text: "Uzun dönem izlem verisi sınırlıdır." }],
		},
	],
};

const CITATIONLESS_SYNTHESIS: ResearchSynthesis = {
	schemaVersion: 1,
	title: "Atıfsız Sistemli Taslak",
	profile: "sistemli",
	sections: [
		{
			title: "Genel Bakış",
			blocks: [{ kind: "context", text: "Bu taslakta herhangi bir kanıt iddiası veya atıf bulunmamaktadır." }],
		},
	],
};

const SAMPLE_SOURCES = [
	{ id: "s1", title: "Randomize Klinik Çalışma 1", url: "https://example.org/rct-1", integrity: "unknown" },
];

function writeValidatedSystematicBundle(workspace: string, slug: string, finalText: string) {
	const documentPath = `outputs/.drafts/${slug}-final-check.md`;
	writeFileSync(join(workspace, documentPath), finalText, "utf8");
	const quote = "Müdahale grubunda aylık migren günleri ortalama 3.4 gün azaldı.";
	const fullText = `${"Giriş ve yöntem açıklaması. ".repeat(30)}${quote}${" İstatistiksel analiz detayları.".repeat(50)}`;
	const artifactPath = `outputs/.drafts/${slug}-snap-s1.json`;
	const rawArtifact = JSON.stringify({ kind: "text", text: fullText });
	writeFileSync(join(workspace, artifactPath), rawArtifact, "utf8");
	const startOffset = fullText.indexOf(quote);
	const proposalPath = `outputs/.drafts/${slug}-final-check.claims.proposed.json`;
	const bundleProposal = {
		schemaVersion: 1,
		documentDigest: sha256(finalText),
		sources: [{ id: "s1", url: "https://example.org/rct-1", title: "Randomize Klinik Çalışma 1", integrity: "unknown", integrityEvidenceRef: null }],
		snapshots: [
			{
				id: "n1",
				sourceId: "s1",
				origin: "tool_output",
				scope: "full_text",
				capturedAt: new Date().toISOString(),
				artifactPath,
				contentHash: sha256(rawArtifact),
				complete: true,
				completenessEvidence: "Tam metin doğrulandı",
				toolCallId: null,
			},
		],
		passages: [
			{
				id: "p1",
				snapshotId: "n1",
				locator: { kind: "text", start: startOffset, end: startOffset + quote.length },
				quote,
				quoteHash: sha256(quote),
			},
		],
		claims: [{ id: "c1", text: "Müdahale aylık atak sayısını azaltır.", critical: true }],
		assessments: [
			{
				id: "a1",
				claimId: "c1",
				sourceId: "s1",
				snapshotId: "n1",
				assessment: "assessed",
				verdict: "supports",
				scope: "full_text",
				rationale: "Birincil sonlanım doğrudan destekliyor.",
				passageRefs: ["p1"],
				assessedCoverage: 1,
				assessor: { kind: "agent", id: "verifier" },
			},
		],
	};
	writeFileSync(join(workspace, proposalPath), JSON.stringify(bundleProposal), "utf8");
	const result = validateEvidenceBundleSync({ workspace, documentPath, proposalPath });
	assert.deepEqual(result.diagnostics, [], `Kanıt paketi tanıları beklenmiyordu: ${JSON.stringify(result.diagnostics)}`);
	const written = writeEvidenceArtifacts({ workspace, documentPath, result });
	return { validatedPath: written.validatedPath, bundle: result.bundle, summary: result.summary };
}

test("isSystematicLiteratur yalnız literatur + sistemli koşusunda doğrudur", () => {
	assert.equal(isSystematicLiteratur({ workflow: "literatur", mode: "sistemli" }), true);
	assert.equal(isSystematicLiteratur({ workflow: "literatur", mode: "hizli" }), false);
	assert.equal(isSystematicLiteratur({ workflow: "literatur", mode: "konu" }), false);
	assert.equal(isSystematicLiteratur({ workflow: "derinarastir", mode: null }), false);
	assert.equal(isSystematicLiteratur(null), false);
});

test("/literatur kip:sistemli boş kanıtı, eksik PRISMA/RoB2/GRADE/PRISMA2020 kayıtlarını ve eksik claimsValidated'ı reddeder", async (t) => {
	const workspace = createWorkspace();
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	const run = createRun({ workspace, workflow: "literatur", mode: "sistemli", topic: "Sistemli kapı reddi" });
	assert.equal(run.channelPolicy, 1);
	await commitStage(workspace, run.slug, "plan", 1);

	// 1. Makbuz olmadan boş evidence -> E_CHANNEL_COVERAGE
	await rejectsCode(commitStage(workspace, run.slug, "evidence", 1, {}), "E_CHANNEL_COVERAGE");

	// Makbuzları yazıp yapısal sistemli kapıları tek tek test et
	writeChannelReceipts(workspace, run.slug, run.runId);

	// 2. Boş kanıt (PRISMA yok) -> E_SYSTEMATIC_PRISMA_MISSING
	await rejectsCode(commitStage(workspace, run.slug, "evidence", 1, { channelCoverage: CHANNEL_COVERAGE }), "E_SYSTEMATIC_PRISMA_MISSING");

	// 3. Bozuk PRISMA (identified: 0) -> E_SYSTEMATIC_PRISMA_MISSING
	await rejectsCode(
		commitStage(workspace, run.slug, "evidence", 1, {
			...validEvidencePayload(),
			prisma: { identified: 0, included_studies: 0 },
		}),
		"E_SYSTEMATIC_PRISMA_MISSING",
	);

	// 4. Eksik veya geçersiz kalite (RoB2 yerine TRIPOD-AI) -> E_SYSTEMATIC_QUALITY_INVALID
	await rejectsCode(
		commitStage(workspace, run.slug, "evidence", 1, { ...validEvidencePayload(), quality: [] }),
		"E_SYSTEMATIC_QUALITY_INVALID",
	);
	await rejectsCode(
		commitStage(workspace, run.slug, "evidence", 1, {
			...validEvidencePayload(),
			quality: [{ ...validQualityFixture()[0], tool: "TRIPOD-AI" }],
		}),
		"E_SYSTEMATIC_QUALITY_INVALID",
	);

	// 5. Eksik veya geçersiz GRADE -> E_SYSTEMATIC_GRADE_INVALID
	await rejectsCode(
		commitStage(workspace, run.slug, "evidence", 1, { ...validEvidencePayload(), grade: [] }),
		"E_SYSTEMATIC_GRADE_INVALID",
	);
	const brokenGrade = structuredClone(validGradeFixture());
	delete (brokenGrade[0]!.domains as Record<string, unknown>).dose_response;
	await rejectsCode(
		commitStage(workspace, run.slug, "evidence", 1, { ...validEvidencePayload(), grade: brokenGrade }),
		"E_SYSTEMATIC_GRADE_INVALID",
	);

	// 6. Eksik veya PRISMA2020 içermeyen kontrol listesi -> E_SYSTEMATIC_CHECKLIST_INVALID
	await rejectsCode(
		commitStage(workspace, run.slug, "evidence", 1, { ...validEvidencePayload(), checklists: [] }),
		"E_SYSTEMATIC_CHECKLIST_INVALID",
	);
	await rejectsCode(
		commitStage(workspace, run.slug, "evidence", 1, {
			...validEvidencePayload(),
			checklists: [{ standard: "SANRA", itemId: "1", status: "met", artifactRefs: ["outputs/x.md"], assessor: { id: "reviewer" } }],
		}),
		"E_SYSTEMATIC_CHECKLIST_INVALID",
	);

	// Geçerli evidence + draft sonrası claimsValidated olmadan verify reddedilir
	await commitStage(workspace, run.slug, "evidence", 1, validEvidencePayload());
	const afterDraft = await commitStage(workspace, run.slug, "draft", 1, { synthesis: CITED_SYNTHESIS });
	const draftHash = lastStepFor(afterDraft, "draft")!.commitHash;
	await assert.rejects(
		commitStage(workspace, run.slug, "verify", 1, { candidateDigest: draftHash, synthesis: CITED_SYNTHESIS }),
		(error: unknown) => {
			assert.ok(error instanceof ResearchError);
			assert.equal(error.code, "E_EVIDENCE_VALIDATION_MISSING");
			assert.match(error.message, /kanit_paketi_kur/u);
			assert.doesNotMatch(error.message, /kanit_kontrol/u);
			return true;
		},
	);
});

test("/literatur kip:sistemli atıfsız sentezi ve kaynaksız yayını reddeder", () => {
	// Atıfsız sentez + kaynaklı -> E_REPORT_LINT (orphan ref)
	throwsCode(
		() =>
			renderResearchReport({
				slug: "sistemli-atifsiz",
				workflow: "literatur",
				mode: "sistemli",
				profile: getProfile("sistemli"),
				synthesis: CITATIONLESS_SYNTHESIS,
				sources: SAMPLE_SOURCES,
			}),
		"E_REPORT_LINT",
	);

	// Atıfsız sentez + boş sources -> E_REPORT_LINT (missing citations)
	throwsCode(
		() =>
			renderResearchReport({
				slug: "sistemli-bos-kaynak",
				workflow: "literatur",
				mode: "sistemli",
				profile: getProfile("sistemli"),
				synthesis: CITATIONLESS_SYNTHESIS,
				sources: [],
			}),
		"E_REPORT_LINT",
	);

	// Yayın öncesi kapı boş kaynakları reddeder
	throwsCode(
		() =>
			assertSystematicPublicationReady({
				state: { workflow: "literatur", mode: "sistemli" },
				evidence: validEvidencePayload(),
				sources: [],
			}),
		"E_SYSTEMATIC_GATE_FAILED",
	);
});

test("/literatur kip:sistemli tüm kapılar sağlandığında screeningRecords ile uçtan uca yayınlanır", async (t) => {
	const workspace = createWorkspace();
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	const run = createRun({ workspace, workflow: "literatur", mode: "sistemli", topic: "Migren Sistemli Derleme" });
	writeChannelReceipts(workspace, run.slug, run.runId);
	await commitStage(workspace, run.slug, "plan", 1);

	// screeningRecords verildiğinde PRISMA otomatik hesaplanıp kaydedilir
	const evidencePayload = { ...validEvidencePayload({ useScreeningRecords: true }), sources: SAMPLE_SOURCES };
	await commitStage(workspace, run.slug, "evidence", 1, evidencePayload);

	// Önizleme render'ı ile nihai belgenin tam özetini oluştur ve kanıt paketini ona bağla
	const prisma = computePrisma(screeningRecordsFixture());
	const previewBundle = writeValidatedSystematicBundle(workspace, run.slug, "# geçici\n").bundle;
	const expectedRendered = renderResearchReport({
		slug: run.slug,
		workflow: "literatur",
		mode: "sistemli",
		topic: run.topic,
		profile: getProfile("sistemli"),
		synthesis: CITED_SYNTHESIS,
		bundle: previewBundle,
		summary: { claims: 1, supports: 1, contradicts: 0, doesNotAddress: 0, unassessable: 0 },
		sources: SAMPLE_SOURCES,
		prisma,
		quality: validQualityFixture(),
		grade: validGradeFixture(),
		checklists: validChecklistsFixture(),
	});
	const validated = writeValidatedSystematicBundle(workspace, run.slug, expectedRendered.final);

	const afterDraft = await commitStage(workspace, run.slug, "draft", 1, {
		markdown: expectedRendered.final,
		synthesis: CITED_SYNTHESIS,
	});
	const draftHash = lastStepFor(afterDraft, "draft")!.commitHash;
	await commitStage(workspace, run.slug, "verify", 1, {
		candidateDigest: draftHash,
		claimsValidated: validated.validatedPath,
		markdown: expectedRendered.final,
		synthesis: CITED_SYNTHESIS,
	});
	await commitStage(workspace, run.slug, "review", 1, {
		candidateDigest: draftHash,
		findings: [],
		synthesis: CITED_SYNTHESIS,
	});

	const files = buildPublicationFiles(workspace, run.slug);
	// Final metin doğrulanmış belge özetiyle uyuşmazsa yayın reddedilir
	await rejectsCode(
		publishRun({ workspace, slug: run.slug, files: { ...files, final: `${files.final}\nEk metin.\n` } }),
		"E_EVIDENCE_DIGEST_MISMATCH",
	);

	const published = await publishRun({ workspace, slug: run.slug, files });
	assert.equal(published.ok, true);
	assert.equal(readRun(workspace, run.slug).status, "completed");

	const finalPath = join(workspace, "outputs", `${run.slug}.md`);
	assert.equal(existsSync(finalPath), true);
	const finalContent = readFileSync(finalPath, "utf8");
	assert.match(finalContent, /\[1\]/u);
	assert.match(finalContent, /## PRISMA akışı/u);
	assert.match(finalContent, /## Kalite değerlendirmesi/u);
	assert.match(finalContent, /## GRADE \/ kanıt özeti/u);
	assert.match(finalContent, /## Kontrol listesi kayıtları/u);
});

test("/literatur kip:sistemli yayın anında claimsValidated kaldırılırsa E_EVIDENCE_VALIDATION_MISSING ile reddedilir", async (t) => {
	const workspace = createWorkspace();
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	const run = createRun({ workspace, workflow: "literatur", mode: "sistemli", topic: "Sistemli doğrulama denetimi" });
	writeChannelReceipts(workspace, run.slug, run.runId);
	await commitStage(workspace, run.slug, "plan", 1);
	await commitStage(workspace, run.slug, "evidence", 1, { ...validEvidencePayload(), sources: SAMPLE_SOURCES });

	const prisma = computePrisma(screeningRecordsFixture());
	const previewBundle = writeValidatedSystematicBundle(workspace, run.slug, "# geçici\n").bundle;
	const expectedRendered = renderResearchReport({
		slug: run.slug,
		workflow: "literatur",
		mode: "sistemli",
		topic: run.topic,
		profile: getProfile("sistemli"),
		synthesis: CITED_SYNTHESIS,
		bundle: previewBundle,
		summary: { claims: 1, supports: 1, contradicts: 0, doesNotAddress: 0, unassessable: 0 },
		sources: SAMPLE_SOURCES,
		prisma,
		quality: validQualityFixture(),
		grade: validGradeFixture(),
		checklists: validChecklistsFixture(),
	});
	const validated = writeValidatedSystematicBundle(workspace, run.slug, expectedRendered.final);

	const afterDraft = await commitStage(workspace, run.slug, "draft", 1, { markdown: expectedRendered.final, synthesis: CITED_SYNTHESIS });
	const draftHash = lastStepFor(afterDraft, "draft")!.commitHash;
	await commitStage(workspace, run.slug, "verify", 1, {
		candidateDigest: draftHash,
		claimsValidated: validated.validatedPath,
		markdown: expectedRendered.final,
		synthesis: CITED_SYNTHESIS,
	});
	await commitStage(workspace, run.slug, "review", 1, { candidateDigest: draftHash, findings: [], synthesis: CITED_SYNTHESIS });

	const verifyStep = lastStepFor(readRun(workspace, run.slug), "verify")!;
	const verifyPath = join(workspace, verifyStep.commitPath);
	const parsed = JSON.parse(readFileSync(verifyPath, "utf8")) as Record<string, unknown>;
	delete parsed.claimsValidated;
	writeFileSync(verifyPath, JSON.stringify(parsed), "utf8");

	await rejectsCode(publishRun({ workspace, slug: run.slug, files: expectedRendered }), "E_EVIDENCE_VALIDATION_MISSING");
});

test("sistemli olmayan literatur kipleri (konu, hizli) PRISMA/RoB2/GRADE olmadan çalışmaya devam eder", async (t) => {
	for (const mode of ["konu", "hizli"] as const) {
		const workspace = createWorkspace();
		t.after(() => rmSync(workspace, { recursive: true, force: true }));

		const run = createRun({ workspace, workflow: "literatur", mode, topic: `Sistemli dışı ${mode} testi` });
		assert.equal(run.channelPolicy, null);
		await commitStage(workspace, run.slug, "plan", 1);
		await commitStage(workspace, run.slug, "evidence", 1, {});
		const afterDraft = await commitStage(workspace, run.slug, "draft", 1, { synthesis: CITATIONLESS_SYNTHESIS });
		const draftHash = lastStepFor(afterDraft, "draft")!.commitHash;
		await commitStage(workspace, run.slug, "verify", 1, { candidateDigest: draftHash, synthesis: CITATIONLESS_SYNTHESIS });
		await commitStage(workspace, run.slug, "review", 1, { candidateDigest: draftHash, findings: [], synthesis: CITATIONLESS_SYNTHESIS });

		const files = buildPublicationFiles(workspace, run.slug);
		const published = await publishRun({ workspace, slug: run.slug, files });
		assert.equal(published.ok, true);
		assert.equal(readRun(workspace, run.slug).status, "completed");
	}

	// Sistemli dışı kipte açıkça verilen bozuk kalite kaydı yine de yakalanır
	throwsCode(
		() =>
			validateSystematicEvidenceProposal(
				{ quality: [{ ...validQualityFixture()[0], tool: "TRIPOD-AI" }] },
				{ workflow: "literatur", mode: "konu" },
			),
		"E_SYSTEMATIC_QUALITY_INVALID",
	);
});
