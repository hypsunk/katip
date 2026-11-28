import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
	LITERATUR_PROFILE_IDS,
	PROFILES,
	checkProfileCompleteness,
	checklistItemsFor,
	computeInputDigest,
	computePrisma,
	createRun,
	dedupeObservations,
	getProfile,
	lastStepFor,
	publishRun,
	readRun,
	renderResearchReport,
	secondAssessorSampleSize,
	sha256,
	strongIdentityKey,
	submitStage,
	validateChecklist,
	validateEvidenceBundleSync,
	validateGradeRow,
	validateProtocolChange,
	validateQualityAssessment,
	validateSynthesis,
	writeEvidenceArtifacts,
} from "../scripts/lib/research/index.mjs";
import type { ResearchSynthesis } from "../scripts/lib/research/index.mjs";
import { CHANNEL_COVERAGE } from "./fixtures/research-channel-coverage.js";
import { writeChannelReceipts } from "./fixtures/research-channel-receipts.js";

const DOI = (suffix: string) => ({ doi: `10.1000/${suffix}` });

function prismaInput() {
	// 10 acquisition: 2 duplicate → 8 screened; 3 title exclusion → 5 sought;
	// 1 not retrieved (E9); 4 assessed; 1 fulltext exclusion → 3 included reports;
	// iki rapor aynı çalışmaya bağlı → 2 included studies.
	const acquisitions = [
		DOI("a"), DOI("a"), // aynı DOI iki dizinden
		DOI("b"), DOI("c"), DOI("d"), DOI("e"), DOI("f"), DOI("g"), DOI("h"), DOI("i"),
	];
	const decisions = [
		{ reportId: "r1", stage: "title_abstract", decision: "exclude", primaryReason: "E1", resolution: "resolved" },
		{ reportId: "r2", stage: "title_abstract", decision: "exclude", primaryReason: "E2", resolution: "resolved" },
		{ reportId: "r3", stage: "title_abstract", decision: "exclude", primaryReason: "E3", resolution: "resolved" },
		{ reportId: "r4", stage: "title_abstract", decision: "include", primaryReason: null, resolution: "resolved" },
		{ reportId: "r5", stage: "full_text", decision: "include", primaryReason: null, resolution: "resolved" },
		{ reportId: "r6", stage: "full_text", decision: "include", primaryReason: null, resolution: "resolved" },
		{ reportId: "r7", stage: "full_text", decision: "include", primaryReason: null, resolution: "resolved" },
		{ reportId: "r8", stage: "full_text", decision: "exclude", primaryReason: "E4", resolution: "resolved" },
		{ reportId: "r9", stage: "full_text", decision: "exclude", primaryReason: "E9", resolution: "resolved" },
	];
	const reports = [
		{ id: "r5", studyId: "s1" },
		{ id: "r6", studyId: "s1" },
		{ id: "r7", studyId: "s2" },
	];
	return { acquisitions, decisions, reports };
}

test("PRISMA aritmetiği birleştirme çıktısını girdi saymaz ve E9'u iki kez saymaz", () => {
	const result = computePrisma(prismaInput());
	assert.deepEqual(result.problems, []);
	assert.deepEqual(result.counts, {
		identified: 9,
		duplicates: 1,
		screened: 9,
		excluded_title_abstract: 3,
		reports_sought: 6,
		not_retrieved: 1,
		assessed_fulltext: 4,
		excluded_fulltext_by_reason: { E4: 1 },
		excluded_fulltext: 1,
		included_reports: 3,
		included_studies: 2,
		awaiting: 0,
		pending_retrieval: 1,
	});

	// Aynı kayıt iki kez beslenirse identified artmaz, duplicate artar (idempotent gözlem).
	const repeated = computePrisma({ ...prismaInput(), acquisitions: [...prismaInput().acquisitions, DOI("a")] });
	assert.equal(repeated.counts.identified, 9);
	assert.equal(repeated.counts.duplicates, 2);

	// Merge/aggregate alanı PRISMA girdisi değildir.
	const withMerge = computePrisma({ ...prismaInput(), merge: { totalResults: 99, duplicates: 40 } });
	assert.deepEqual(withMerge.counts, result.counts);

	const doubleE9 = computePrisma({
		...prismaInput(),
		decisions: [...prismaInput().decisions, { reportId: "r9", stage: "full_text", decision: "exclude", primaryReason: "E9", resolution: "resolved" }],
	});
	assert.ok(doubleE9.problems.some((problem) => problem.includes("E9")));

	const missingStudy = computePrisma({ ...prismaInput(), reports: [{ id: "r5", studyId: "s1" }] });
	assert.equal(missingStudy.counts.included_studies, null);
	assert.ok(missingStudy.problems.some((problem) => problem.includes("studyId")));

	const awaiting = computePrisma({
		...prismaInput(),
		decisions: [
			...prismaInput().decisions,
			{ reportId: "r10", stage: "title_abstract", decision: "awaiting_classification", primaryReason: null, resolution: "unresolved" },
		],
	});
	assert.equal(awaiting.counts.awaiting, 1);
});

test("kimlik normalizasyonu ön baskı/yayın ve başlık-yazar-yıl ayrımını korur", () => {
	assert.equal(strongIdentityKey({ doi: "https://doi.org/10.1000/ABC" }), "doi:10.1000/abc");
	assert.equal(strongIdentityKey({ arxivId: "arXiv:2401.00001v2" }), "arxiv:2401.00001");
	assert.equal(strongIdentityKey({ title: "Aynı Başlık", firstAuthor: "Ada Lovelace", year: 2024 }), strongIdentityKey({ title: "aynı başlık", firstAuthor: "ada lovelace", year: 2024 }));
	assert.notEqual(strongIdentityKey({ title: "Aynı Başlık", firstAuthor: "Ada Lovelace", year: 2024 }), strongIdentityKey({ title: "Aynı Başlık", firstAuthor: "Başka Yazar", year: 2024 }));
	// Yazar/yıl yoksa başlık tek başına güçlü kimlik değildir.
	assert.equal(strongIdentityKey({ title: "Aynı Başlık" }), undefined);
	// Ön baskı ve yayın ayrı kayıtlardır.
	assert.notEqual(strongIdentityKey({ doi: "10.1101/2024.01.01.123456" }), strongIdentityKey({ doi: "10.1000/journal" }));

	const deduped = dedupeObservations([
		{ doi: "10.1000/a", platform: "semanticscholar" },
		{ doi: "10.1000/a", platform: "openalex" },
		{ doi: "10.1000/b", platform: "trdizin" },
		{ title: "kimliksiz" },
	]);
	assert.equal(deduped.unique.length, 2);
	assert.equal(deduped.duplicates, 1);
	assert.equal(deduped.unkeyed.length, 1);
	assert.deepEqual(deduped.unique[0]!.platforms.sort(), ["openalex", "semanticscholar"]);
});

test("profil tamlık koşulları pilot, iki geçiş ve ceil(20%) örneklemini uygular", () => {
	assert.equal(secondAssessorSampleSize("sistemli", 9), 2);
	assert.equal(secondAssessorSampleSize("hizli", 0), 0);

	const failing = checkProfileCompleteness({ profile: "sistemli", indexFamilies: ["semanticscholar"], decisionPopulation: 10 });
	assert.equal(failing.ok, false);
	assert.ok(failing.problems.some((problem) => problem.includes("dizin ailesi")));
	assert.ok(failing.problems.some((problem) => problem.includes("İkinci değerlendirme")));

	const passing = checkProfileCompleteness({
		profile: "sistemli",
		indexFamilies: ["semanticscholar", "openalex", "crossref", "pubmed"],
		decisionPopulation: 10,
		secondPassAssessorIds: ["agent-2", "agent-3"],
		secondPassSawPrimaryDecisions: false,
		protocolArtifactRef: "outputs/.plans/x.md",
	});
	assert.equal(passing.ok, true);

	const notBlind = checkProfileCompleteness({
		profile: "hizli",
		indexFamilies: ["semanticscholar", "openalex"],
		decisionPopulation: 5,
		secondPassAssessorIds: ["agent-2"],
		secondPassSawPrimaryDecisions: true,
	});
	assert.equal(notBlind.ok, false);

	const fallback = checkProfileCompleteness({ profile: "hizli", indexFamilies: ["semanticscholar", "openalex"], requestedSource: "openalex", actualSource: "semanticscholar" });
	assert.ok(fallback.notes.some((note) => note.includes("fallback")));

	const guncelle = checkProfileCompleteness({ profile: "guncelle", indexFamilies: ["semanticscholar", "openalex"], decisionPopulation: 2, secondPassAssessorIds: ["x"] });
	assert.equal(guncelle.ok, false);
	assert.ok(guncelle.problems.some((problem) => problem.includes("önceki çıktı")));
	assert.equal(getProfile("guncelle").requiresPreviousOutput, true);
});

test("kalite, GRADE, kontrol listesi ve protokol değişikliği kayıtları denetlenir", () => {
	const goodQuality = validateQualityAssessment({
		tool: "RoB2",
		reportId: "r1",
		domains: [{ id: "randomization", judgment: "low", rationale: "Sekans üretimi tanımlı.", evidenceRefs: ["p1"] }],
		assessor: { id: "reviewer" },
	}, { reportIds: ["r1"] });
	assert.equal(goodQuality.ok, true);

	const tripod = validateQualityAssessment({ tool: "TRIPOD-AI", reportId: "r1", domains: [{ id: "x", judgment: "low", rationale: "y", evidenceRefs: ["p"] }], assessor: { id: "a" } });
	assert.equal(tripod.ok, false);
	assert.match(tripod.problems.join(" "), /raporlama kontrol listesi/u);

	const missingRationale = validateQualityAssessment({ tool: "RoB2", reportId: "r1", domains: [{ id: "randomization", judgment: "low", rationale: "", evidenceRefs: ["p1"] }], assessor: { id: "a" } });
	assert.equal(missingRationale.ok, false);

	const baseGrade = {
		comparisonId: "cmp1",
		outcomeId: "pain",
		timepoint: "12w",
		certainty: "moderate",
		contributingReportIds: ["r1"],
		evidenceDigest: "sha256:" + "a".repeat(64),
		assessor: { id: "verifier" },
		domains: Object.fromEntries(
			["risk_of_bias", "inconsistency", "indirectness", "imprecision", "publication_bias", "large_effect", "dose_response", "residual_confounding"].map((domain) => [
				domain,
				{ status: "assessed", reason: "değerlendirildi", evidenceRefs: ["p1"] },
			]),
		),
	};
	assert.equal(validateGradeRow(baseGrade, { outcomeIds: ["pain"] }).ok, true);
	const missingDomain = { ...baseGrade, domains: { ...baseGrade.domains } as Record<string, unknown> };
	delete (missingDomain.domains as Record<string, unknown>).dose_response;
	assert.equal(validateGradeRow(missingDomain).ok, false);
	assert.equal(validateGradeRow({ ...baseGrade, applicability: "not_applicable", certainty: "high" }).ok, false);
	assert.equal(validateGradeRow({ ...baseGrade, timepoint: "" }).ok, false);
	assert.equal(validateGradeRow(baseGrade, { outcomeIds: ["başka"] }).ok, false);

	assert.deepEqual(checklistItemsFor("PRISMA2020").slice(0, 3), ["1", "2", "3"]);
	const checklistOk = validateChecklist(
		{ standard: "PRISMA2020", itemId: "6", status: "met", artifactRefs: ["outputs/x.md"], assessor: { id: "writer" } },
		{ artifactPaths: ["outputs/x.md"] },
	);
	assert.equal(checklistOk.ok, true);
	assert.equal(validateChecklist({ standard: "PRISMA2020", itemId: "28", status: "met", artifactRefs: ["a"], assessor: { id: "w" } }).ok, false);
	assert.equal(validateChecklist({ standard: "PRISMA-S", itemId: "6a", status: "met", artifactRefs: ["a"], assessor: { id: "w" } }).ok, false);
	assert.equal(validateChecklist({ standard: "PRISMA2020", itemId: "6", status: "met", artifactRefs: ["yok"], assessor: { id: "w" } }, { artifactPaths: ["a"] }).ok, false);
	assert.equal(validateChecklist({ standard: "PRISMA2020", itemId: "6", status: "partial", artifactRefs: [], assessor: { id: "w" } }).ok, false);

	assert.equal(validateProtocolChange({ kind: "post_hoc", at: "2026-11-02T00:00:00Z", artifactRef: "a" }).ok, false);
	assert.equal(validateProtocolChange({ kind: "post_hoc", at: "2026-11-02T00:00:00Z", artifactRef: "a", reason: "Radar kaydı eklendi." }).ok, true);
});

function synthesisFor(title: string): ResearchSynthesis {
	return {
		schemaVersion: 1 as const,
		title,
		sections: [
			{
				title: "Bulgular",
				blocks: [{ kind: "claim" as const, text: "GLP-1 tedavisi migren sıklığını azaltabilir.", claimIds: ["c1"] }],
			},
			{ title: "Sınırlamalar", blocks: [{ kind: "limitation" as const, text: "Yalnız özet kapsamı incelendi." }] },
		],
	};
}

const SOURCES = [{ id: "s1", title: "Örnek çalışma", url: "https://example.org/a", integrity: "unknown" }];

/** Motorun atıf numaralandırmasını sınamak için asgari kayıtlı kanıt paketi. */
function bundleFor() {
	return {
		schemaVersion: 1 as const,
		documentDigest: "sha256:" + "a".repeat(64),
		sources: [{ id: "s1", url: "https://example.org/a", title: "Örnek çalışma", integrity: "unknown" as const, integrityEvidenceRef: null }],
		snapshots: [],
		passages: [],
		claims: [{ id: "c1", text: "GLP-1 migren sıklığını azaltabilir.", critical: false }],
		assessments: [
			{
				id: "a1",
				claimId: "c1",
				sourceId: "s1",
				snapshotId: "n1",
				assessment: "assessed" as const,
				verdict: "supports" as const,
				scope: "abstract" as const,
				rationale: "Özet iddiayı destekliyor.",
				passageRefs: ["p1"],
				assessedCoverage: 0.5,
				assessor: { kind: "agent" as const, id: "verifier" },
			},
		],
	};
}

test("sentez yapısal olarak doğrulanır; sayısal tablo artefakt ister", () => {
	assert.equal(validateSynthesis(synthesisFor("T"), { claimIds: ["c1"] }).ok, true);
	const unknownClaim = synthesisFor("T");
	const claimBlock = unknownClaim.sections[0]!.blocks[0]!;
	assert.equal(claimBlock.kind, "claim");
	if (claimBlock.kind === "claim") claimBlock.claimIds = ["yok"];
	assert.equal(validateSynthesis(unknownClaim, { claimIds: ["c1"] }).ok, false);
	const table = synthesisFor("T");
	table.sections[0]!.blocks.push({ kind: "context", text: "Tablo", table: { headers: ["a"], rows: [["1"]], artifactRefs: [] } });
	assert.equal(validateSynthesis(table, { claimIds: ["c1"] }).ok, false);
});

function createWorkspace(): string {
	const root = mkdtempSync(join(tmpdir(), "katip-standards-"));
	mkdirSync(join(root, "outputs", ".drafts"), { recursive: true });
	return root;
}

async function commitStage(workspace: string, slug: string, stage: "plan" | "evidence" | "draft" | "verify" | "review", attempt: number, extra: Record<string, unknown> = {}) {
	const state = readRun(workspace, slug);
	const inputDigest = computeInputDigest(state, stage, attempt);
	const path = `outputs/.drafts/${slug}-${stage}-a${attempt}.proposed.json`;
	writeFileSync(join(workspace, path), JSON.stringify({ schemaVersion: 1, stage, attempt, ...extra }), "utf8");
	return submitStage({ workspace, slug, stage, attempt, proposalPath: path, inputDigest });
}

function systematicStandardsFixtures() {
	const quality = [
		{
			tool: "RoB2",
			reportId: "r5",
			domains: [{ id: "randomization", judgment: "low", rationale: "Sekans üretimi tanımlı.", evidenceRefs: ["p1"] }],
			assessor: { id: "reviewer" },
		},
	];
	const grade = [
		{
			comparisonId: "cmp1",
			outcomeId: "pain",
			timepoint: "12w",
			certainty: "moderate",
			contributingReportIds: ["r5"],
			evidenceDigest: "sha256:" + "a".repeat(64),
			assessor: { id: "verifier" },
			domains: Object.fromEntries(
				["risk_of_bias", "inconsistency", "indirectness", "imprecision", "publication_bias", "large_effect", "dose_response", "residual_confounding"].map((domain) => [
					domain,
					{ status: "assessed", reason: "değerlendirildi", evidenceRefs: ["p1"] },
				]),
			),
		},
	];
	const checklists = [
		{ standard: "PRISMA2020", itemId: "6", status: "met", artifactRefs: ["outputs/sistemli.md"], assessor: { id: "reviewer" } },
	];
	return { quality, grade, checklists };
}

function writeSystematicValidatedEvidence(workspace: string, slug: string, final: string): string {
	const documentPath = `outputs/.drafts/${slug}-check.md`;
	writeFileSync(join(workspace, documentPath), final, "utf8");
	const artifactPath = `outputs/.drafts/${slug}-snap-0.json`;
	const raw = JSON.stringify({ kind: "text", text: "x".repeat(1200) });
	writeFileSync(join(workspace, artifactPath), raw, "utf8");
	const proposalPath = `outputs/.drafts/${slug}-check.claims.proposed.json`;
	writeFileSync(join(workspace, proposalPath), JSON.stringify({
		schemaVersion: 1,
		documentDigest: sha256(final),
		sources: [{ id: "s1", url: "https://example.org/a", title: "Örnek çalışma", integrity: "unknown", integrityEvidenceRef: null }],
		snapshots: [
			{
				id: "n1",
				sourceId: "s1",
				origin: "tool_output",
				scope: "full_text",
				capturedAt: new Date().toISOString(),
				artifactPath,
				contentHash: sha256(raw),
				complete: true,
				completenessEvidence: "test",
				toolCallId: null,
			},
		],
		passages: [],
		claims: [{ id: "c1", text: "GLP-1 migren sıklığını azaltabilir.", critical: false }],
		assessments: [],
	}), "utf8");
	const result = validateEvidenceBundleSync({ workspace, documentPath, proposalPath });
	if (result.diagnostics.length > 0) throw new Error(result.diagnostics.map((item) => item.code).join(", "));
	return writeEvidenceArtifacts({ workspace, documentPath, result }).validatedPath;
}

test("altı literatur profili motor raporu ve yayın manifesti üretir", async () => {
	for (const profileId of LITERATUR_PROFILE_IDS) {
		const workspace = createWorkspace();
		const run = createRun({ workspace, workflow: "literatur", mode: profileId, topic: `${profileId} konusu` });
		const prisma = computePrisma(prismaInput());
		const isSystematic = profileId === "sistemli";
		const systematicFixtures = isSystematic ? systematicStandardsFixtures() : null;
		const baseRenderInput = {
			slug: run.slug,
			workflow: "literatur",
			mode: profileId,
			topic: run.topic,
			profile: getProfile(profileId),
			synthesis: synthesisFor(`${profileId} raporu`),
			bundle: bundleFor(),
			sources: SOURCES,
			summary: { claims: 1, supports: 1, contradicts: 0, doesNotAddress: 0, unassessable: 0 },
			prisma: profileId === "hizli" ? null : prisma,
			...(systematicFixtures ?? {}),
			verification: "# Kanıt doğrulama\n\nKayıt yok.\n",
		};
		if (isSystematic) writeChannelReceipts(workspace, run.slug, run.runId);
		await commitStage(workspace, run.slug, "plan", 1);
		await commitStage(
			workspace,
			run.slug,
			"evidence",
			1,
			isSystematic ? { channelCoverage: CHANNEL_COVERAGE, prisma, ...systematicFixtures } : {},
		);
		const draft = await commitStage(workspace, run.slug, "draft", 1);
		const draftDigest = lastStepFor(draft, "draft")!.commitHash;
		const verifyExtra: Record<string, unknown> = { candidateDigest: draftDigest };
		if (isSystematic) {
			const preview = renderResearchReport(baseRenderInput);
			verifyExtra.claimsValidated = writeSystematicValidatedEvidence(workspace, run.slug, preview.final);
		}
		await commitStage(workspace, run.slug, "verify", 1, verifyExtra);
		await commitStage(workspace, run.slug, "review", 1, { candidateDigest: draftDigest, findings: [] });

		const state = readRun(workspace, run.slug);
		const renderInput = {
			...baseRenderInput,
			steps: state.steps,
			artifacts: state.artifacts,
		};
		const rendered = renderResearchReport(renderInput);
		assert.equal(rendered.digest, renderResearchReport(renderInput).digest);
		assert.match(rendered.final, /## Kanıt durumu/u);
		assert.match(rendered.final, /\| İddia \| Ajan hükmü \| Kaynak \| Pasaj \|/u);
		assert.match(rendered.final, new RegExp(`^# ${profileId} raporu`, "u"));
		assert.match(rendered.final, /\[1\]/u);
		assert.match(rendered.provenance, /Commit zinciri/u);
		assert.match(rendered.final, /Program kontrolü/u);
		if (renderInput.prisma) {
			assert.match(rendered.final, /## PRISMA akışı/u);
			assert.match(rendered.final, /\| Dahil edilen çalışma \| 2 \|/u);
		} else {
			assert.doesNotMatch(rendered.final, /## PRISMA akışı/u);
		}
		if (profileId !== "sistemli") assert.doesNotMatch(rendered.final, /## GRADE/u);

		const published = await publishRun({ workspace, slug: run.slug, files: rendered });
		assert.equal(published.alreadyPublished, false);
		const paths = join(workspace, "outputs", `${run.slug}.md`);
		assert.ok(existsSync(paths));
		const publishedContent = readFileSync(paths, "utf8");
		assert.ok(publishedContent.includes(`Profil: ${PROFILES[profileId]!.label} (${profileId})`));
		assert.equal(readRun(workspace, run.slug).status, "completed");

		// Profil şartları modele bağlı: hızlı tarama protokol/GRADE istemez.
		assert.equal(PROFILES[profileId]!.requiresProtocol, profileId === "sistemli");
		assert.equal(PROFILES[profileId]!.requiresGrade, profileId === "sistemli");
	}
});
