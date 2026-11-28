import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
	ResearchError,
	buildPublicationFiles,
	computeInputDigest,
	computePrisma,
	createRun,
	lastStepFor,
	lintRenderedReport,
	publishRun,
	readRun,
	sha256,
	submitStage,
	validateEvidenceBundleSync,
	writeEvidenceArtifacts,
} from "../scripts/lib/research/index.mjs";
import { checkRetractedSourcesOffline } from "../scripts/lib/research/publication.mjs";
import {
	assertSystematicPublicationReady,
	validateSystematicEvidenceProposal,
} from "../scripts/lib/research/systematic-gates.mjs";
import { CHANNEL_COVERAGE } from "./fixtures/research-channel-coverage.js";
import { writeChannelReceipts } from "./fixtures/research-channel-receipts.js";

function createWorkspace(): string {
	const root = mkdtempSync(join(tmpdir(), "katip-w1-gates-"));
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

function writeValidatedEvidence(workspace: string, slug: string, final: string, extraDoi?: string): string {
	const documentPath = `outputs/.drafts/${slug}-check.md`;
	writeFileSync(join(workspace, documentPath), final, "utf8");
	const sources = [];
	const snapshots = [];
	for (let index = 0; index < 5; index += 1) {
		const artifactPath = `outputs/.drafts/${slug}-snap-${index}.json`;
		const raw = JSON.stringify({ kind: "text", text: "x".repeat(1200) });
		writeFileSync(join(workspace, artifactPath), raw, "utf8");
		const sourceId = `s-${index}`;
		sources.push({
			id: sourceId,
			url: index === 0 && extraDoi ? `https://doi.org/${extraDoi}` : null,
			...(index === 0 && extraDoi ? { doi: extraDoi } : {}),
			title: `Kaynak ${index}`,
			integrity: "unknown",
			integrityEvidenceRef: null,
		});
		snapshots.push({
			id: `n-${index}`,
			sourceId,
			origin: "tool_output",
			scope: "full_text",
			capturedAt: new Date().toISOString(),
			artifactPath,
			contentHash: sha256(raw),
			complete: true,
			completenessEvidence: "test",
			toolCallId: null,
		});
	}
	const proposalPath = `outputs/.drafts/${slug}-check.claims.proposed.json`;
	writeFileSync(join(workspace, proposalPath), JSON.stringify({
		schemaVersion: 1,
		documentDigest: sha256(final),
		sources,
		snapshots,
		passages: [],
		claims: [{ id: "c1", text: "Test iddiası", critical: false }],
		assessments: [],
	}), "utf8");
	const result = validateEvidenceBundleSync({ workspace, documentPath, proposalPath });
	assert.deepEqual(result.diagnostics, []);
	return writeEvidenceArtifacts({ workspace, documentPath, result }).validatedPath;
}

function validSystematicPayload() {
	return {
		channelCoverage: CHANNEL_COVERAGE,
		prisma: computePrisma({
			acquisitions: [{ doi: "10.1000/a" }, { doi: "10.1000/b" }],
			decisions: [
				{ reportId: "r1", stage: "title_abstract", decision: "exclude", primaryReason: "E1", resolution: "resolved" },
				{ reportId: "r2", stage: "full_text", decision: "include", primaryReason: null, resolution: "resolved" },
			],
			reports: [{ id: "r2", studyId: "st1" }],
		}),
		quality: [{
			tool: "RoB2",
			reportId: "r2",
			domains: [{ id: "D1", judgment: "low", rationale: "Uygun randomizasyon.", evidenceRefs: ["p1"] }],
			assessor: { id: "reviewer" },
		}],
		grade: [{
			comparisonId: "c1",
			outcomeId: "o1",
			timepoint: "12w",
			certainty: "moderate",
			contributingReportIds: ["r2"],
			evidenceDigest: "sha256:" + "a".repeat(64),
			assessor: { id: "verifier" },
			domains: Object.fromEntries(
				["risk_of_bias", "inconsistency", "indirectness", "imprecision", "publication_bias", "large_effect", "dose_response", "residual_confounding"]
					.map((d) => [d, { status: "assessed", reason: "Değerlendirildi.", evidenceRefs: ["p1"] }]),
			),
		}],
		checklists: [{
			standard: "PRISMA2020",
			itemId: "16a",
			status: "met",
			artifactRefs: ["outputs/sistemli.md"],
			assessor: { id: "reviewer" },
		}],
	};
}

test("output-linter keeps E_CONSISTENCY_UNDEFINED_CITATION and E_CONSISTENCY_UNRESOLVED_CITEKEY in errors and orphans in warnings", () => {
	const undefinedCitationDoc = [
		"# Rapor",
		"",
		"## Bulgular",
		"",
		"Bu bulgu tanımsız atıfa [99] gönderme yapar.",
		"",
		"## Kaynakça",
		"",
		"1. Gerçek kaynak (2024).",
	].join("\n");
	const res1 = lintRenderedReport(undefinedCitationDoc, { language: "tr" });
	assert.equal(res1.ok, false);
	assert.ok(res1.errors.some((e) => e.code === "E_CONSISTENCY_UNDEFINED_CITATION"));
	assert.ok(res1.warnings.some((w) => w.code === "W_CONSISTENCY_ORPHAN_REFERENCE"));

	const unresolvedKeyDoc = [
		"# Rapor",
		"",
		"## Bulgular",
		"",
		"Çözülmemiş anahtar [@foo] ve geçerli kaynak [1].",
		"",
		"## Kaynakça",
		"",
		"1. Kaynak 1.",
	].join("\n");
	const res2 = lintRenderedReport(unresolvedKeyDoc, { language: "tr", knownCitekeys: ["yilmaz2024"] });
	assert.equal(res2.ok, false);
	assert.ok(res2.errors.some((e) => e.code === "E_CONSISTENCY_UNRESOLVED_CITEKEY"));
});

test("publication free-markdown path blocks lint/consistency errors and records warnings as PASS WITH NOTES", async (t) => {
	const workspace = createWorkspace();
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	// 1) Broken citation [99] blocks buildPublicationFiles with E_REPORT_LINT
	const badRun = createRun({ workspace, workflow: "derinarastir", mode: null, topic: "Bozuk Serbest Markdown" });
	writeChannelReceipts(workspace, badRun.slug, badRun.runId);
	await commitStage(workspace, badRun.slug, "plan", 1);
	await commitStage(workspace, badRun.slug, "evidence", 1, { channelCoverage: CHANNEL_COVERAGE });
	const badDoc = `# Rapor\n\n## Bulgular\n\n${"Tanımsız atıf [99] içerir.\n".repeat(40)}\n## Kaynakça\n\n1. Tek kaynak.\n`;
	const afterBadDraft = await commitStage(workspace, badRun.slug, "draft", 1, { markdown: badDoc });
	const badDigest = lastStepFor(afterBadDraft, "draft")!.commitHash;
	await commitStage(workspace, badRun.slug, "verify", 1, {
		candidateDigest: badDigest,
		markdown: badDoc,
		claimsValidated: writeValidatedEvidence(workspace, badRun.slug, badDoc),
	});
	await commitStage(workspace, badRun.slug, "review", 1, { candidateDigest: badDigest, findings: [] });
	writeFileSync(join(workspace, "outputs", ".drafts", `${badRun.slug}-verification.md`), "# Doğrulama\n\nTemiz.\n", "utf8");
	assert.throws(() => buildPublicationFiles(workspace, badRun.slug), (err: unknown) => (err as { code?: string })?.code === "E_REPORT_LINT");

	// 2) Warnings-only doc (orphan reference) passes and appends PASS WITH NOTES to verification
	const warnRun = createRun({ workspace, workflow: "derinarastir", mode: null, topic: "Uyarılı Serbest Markdown" });
	writeChannelReceipts(workspace, warnRun.slug, warnRun.runId);
	await commitStage(workspace, warnRun.slug, "plan", 1);
	await commitStage(workspace, warnRun.slug, "evidence", 1, { channelCoverage: CHANNEL_COVERAGE });
	const warnDoc = `# Rapor\n\n## Bulgular\n\n${"Kanıtlı bulgu [1].\n".repeat(40)}\n## Kaynakça\n\n1. Atıflı kaynak.\n2. Yetim kaynak.\n`;
	const afterWarnDraft = await commitStage(workspace, warnRun.slug, "draft", 1, { markdown: warnDoc });
	const warnDigest = lastStepFor(afterWarnDraft, "draft")!.commitHash;
	await commitStage(workspace, warnRun.slug, "verify", 1, {
		candidateDigest: warnDigest,
		markdown: warnDoc,
		claimsValidated: writeValidatedEvidence(workspace, warnRun.slug, warnDoc),
	});
	await commitStage(workspace, warnRun.slug, "review", 1, { candidateDigest: warnDigest, findings: [] });
	writeFileSync(join(workspace, "outputs", ".drafts", `${warnRun.slug}-verification.md`), "# Doğrulama\n\nTemiz.\n", "utf8");
	const built = buildPublicationFiles(workspace, warnRun.slug);
	assert.match(built.verification, /PASS WITH NOTES/);
	assert.match(built.verification, /W_CONSISTENCY_ORPHAN_REFERENCE/);
});

test("publication gate detects retracted DOI via offline Retraction Watch CSV without network calls", async (t) => {
	const workspace = createWorkspace();
	const rwDir = mkdtempSync(join(tmpdir(), "katip-rw-cache-"));
	t.after(() => {
		rmSync(workspace, { recursive: true, force: true });
		rmSync(rwDir, { recursive: true, force: true });
	});

	const retractedDoi = "10.1002/retracted.w1b";
	const csvPath = join(rwDir, "retraction-watch.csv");
	writeFileSync(csvPath, [
		"Record ID,Title,Subject,Institution,RetractionDate,Reason,RetractionDOI,OriginalPaperDOI,RetractionNature,Paywalled,Notes",
		`1,Geri Çekilmiş Çalışma,Tıp,Örnek Üni,2023/04/10,Data Fabrication,10.1002/ret.notice,${retractedDoi},Retraction,No,`,
	].join("\n"), "utf8");

	const offlineCheck = await checkRetractedSourcesOffline(
		[{ id: "s1", title: "Geri Çekilmiş Çalışma", doi: retractedDoi, integrity: "unknown" }],
		{ cachePath: csvPath },
	);
	assert.equal(offlineCheck.ok, false);
	assert.equal(offlineCheck.retracted[0]?.doi, retractedDoi);
	assert.equal(offlineCheck.retracted[0]?.source, "retraction-watch");

	const run = createRun({ workspace, workflow: "derinarastir", mode: null, topic: "Geri Çekilmiş Yayın Kapısı" });
	writeChannelReceipts(workspace, run.slug, run.runId);
	await commitStage(workspace, run.slug, "plan", 1);
	await commitStage(workspace, run.slug, "evidence", 1, { channelCoverage: CHANNEL_COVERAGE });
	const finalDoc = `# Rapor\n\n## Bulgular\n\n${"Bulgular sunulmuştur [1].\n".repeat(40)}\n## Kaynakça\n\n1. Geri Çekilmiş Çalışma. https://doi.org/${retractedDoi}\n`;
	const afterDraft = await commitStage(workspace, run.slug, "draft", 1, { markdown: finalDoc });
	const draftHash = lastStepFor(afterDraft, "draft")!.commitHash;
	await commitStage(workspace, run.slug, "verify", 1, {
		candidateDigest: draftHash,
		markdown: finalDoc,
		claimsValidated: writeValidatedEvidence(workspace, run.slug, finalDoc, retractedDoi),
	});
	await commitStage(workspace, run.slug, "review", 1, { candidateDigest: draftHash, findings: [] });
	writeFileSync(join(workspace, "outputs", ".drafts", `${run.slug}-verification.md`), "# Doğrulama\n\nNotlar.\n", "utf8");
	const files = buildPublicationFiles(workspace, run.slug);

	await assert.rejects(
		publishRun({ workspace, slug: run.slug, files, retractionWatchCachePath: csvPath }),
		(err: unknown) => (err as { code?: string })?.code === "E_RETRACTED_SOURCE",
	);
});

test("systematic-gates validates checklist artifactRefs, profile completeness, and protocol changes (warning vs gate)", () => {
	// 1) Broken checklist artifactRef rejected when artifactPaths provided
	assert.throws(
		() => validateSystematicEvidenceProposal(validSystematicPayload(), { workflow: "literatur", mode: "sistemli" }, { artifactPaths: ["outputs/baska.md"] }),
		(err: unknown) => err instanceof ResearchError && err.code === "E_SYSTEMATIC_CHECKLIST_INVALID",
	);

	// 2) Missing PRISMA-S in sistemli is backwards-compatible (produces profileWarning, not hard fail)
	const sysRes = validateSystematicEvidenceProposal(validSystematicPayload(), { workflow: "literatur", mode: "sistemli" });
	assert.equal(sysRes.ok, true);
	assert.ok(sysRes.profileWarnings.some((w) => w.includes("PRISMA-S")));

	// 3) Post-hoc protocol change without reason: hard gate in sistemli, non-blocking warning in lightweight mode (kapsam/konu/hizli)
	const badChange = [{ kind: "post_hoc", reason: "", at: "2026-01-01", artifactRef: "outputs/.plans/p.md" }];
	assert.throws(
		() => validateSystematicEvidenceProposal({ ...validSystematicPayload(), protocolChanges: badChange }, { workflow: "literatur", mode: "sistemli" }),
		(err: unknown) => err instanceof ResearchError && err.code === "E_PROTOCOL_CHANGE_INVALID",
	);
	const lightRes = validateSystematicEvidenceProposal(
		{ protocolChanges: badChange, indexFamilies: ["pubmed"] },
		{ workflow: "literatur", mode: "kapsam" },
	);
	assert.equal(lightRes.ok, true);
	assert.ok(lightRes.profileWarnings.some((w) => w.includes("gerekçesiz")));
	assert.ok(lightRes.profileWarnings.some((w) => w.includes("en az 3")));

	// 4) Explicit profileCheck failure in sistemli acts as hard gate via assertSystematicPublicationReady
	assert.throws(
		() => assertSystematicPublicationReady({
			state: { workflow: "literatur", mode: "sistemli" },
			evidence: { ...validSystematicPayload(), profileCheck: { indexFamilies: ["pubmed"], protocolArtifactRef: null } },
			sources: [{ id: "s1", title: "Çalışma" }],
		}),
		(err: unknown) => err instanceof ResearchError && err.code === "E_PROFILE_COMPLETENESS",
	);
});
