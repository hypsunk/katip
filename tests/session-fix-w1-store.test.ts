import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
	ResearchError,
	buildPublicationFiles,
	checkRun,
	computeInputDigest,
	createRun,
	lastStepFor,
	publishRun,
	readRun,
	recordChannelReceipt,
	reviseCandidate,
	runPaths,
	submitStage,
	validateResearchSynthesis,
	validateReviewReport,
} from "../scripts/lib/research/index.mjs";
import { validateSystematicEvidenceProposal } from "../scripts/lib/research/systematic-gates.mjs";

function createWorkspace(): string {
	const root = mkdtempSync(join(tmpdir(), "katip-w1-store-"));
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
	const path = `outputs/.drafts/${slug}-${stage}-a${attempt}.proposed.json`;
	writeFileSync(join(workspace, path), JSON.stringify({ schemaVersion: 1, stage, attempt, ...extra }), "utf8");
	return submitStage({ workspace, slug, stage, attempt, proposalPath: path, inputDigest });
}

function rejectsCode(promise: Promise<unknown>, code: string, msgPattern?: RegExp): Promise<void> {
	return assert.rejects(promise, (error: unknown) => {
		assert.ok(error instanceof ResearchError || (typeof error === "object" && error !== null && "code" in error));
		assert.equal((error as { code: string }).code, code);
		if (msgPattern) assert.match((error as { message: string }).message, msgPattern);
		return true;
	});
}

function minimalSynthesis(overrides: Record<string, unknown> = {}) {
	return {
		schemaVersion: 1,
		title: "EV Batarya Hava Soğutma Kapsam İncelemesi",
		profile: "kapsam",
		sections: [
			{
				title: "Bulgular",
				blocks: [{ kind: "context", text: "Zorlamalı hava soğutması incelenmiştir." }],
			},
		],
		...overrides,
	};
}

test("submitStage enforces stage === state.next and attempt === state.activeAttempt", async (t) => {
	const workspace = createWorkspace();
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	const run = createRun({ workspace, workflow: "literatur", mode: "kapsam", topic: "Aşama sırası denetimi" });
	await commitStage(workspace, run.slug, "plan", 1);

	// Skipping evidence -> draft directly must fail with E_STAGE_ORDER naming expected next & activeAttempt
	await rejectsCode(
		commitStage(workspace, run.slug, "draft", 1, { synthesis: minimalSynthesis() }),
		"E_STAGE_ORDER",
		/evidence.*1/u,
	);

	// Wrong attempt on expected stage must fail with E_ATTEMPT_MISMATCH
	await rejectsCode(
		commitStage(workspace, run.slug, "evidence", 2),
		"E_ATTEMPT_MISMATCH",
		/1.*evidence/u,
	);

	// Valid evidence succeeds and idempotent re-submit of plan-a1 still succeeds
	await commitStage(workspace, run.slug, "evidence", 1);
	assert.equal(readRun(workspace, run.slug).next, "draft");
	const planState = readRun(workspace, run.slug);
	await submitStage({
		workspace,
		slug: run.slug,
		stage: "plan",
		attempt: 1,
		proposalPath: `outputs/.drafts/${run.slug}-plan-a1.proposed.json`,
		inputDigest: computeInputDigest(planState, "plan", 1),
	});
});

test("early literatur synthesis gate validates draft/verify and requires synthesis by verify commit", async (t) => {
	const workspace = createWorkspace();
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	const run = createRun({ workspace, workflow: "literatur", mode: "kapsam", topic: "Erken sentez kapısı" });
	await commitStage(workspace, run.slug, "plan", 1);
	await commitStage(workspace, run.slug, "evidence", 1);

	// Invalid synthesis at draft (claim without claimIds) rejected immediately at draft commit
	await rejectsCode(
		commitStage(workspace, run.slug, "draft", 1, {
			synthesis: {
				schemaVersion: 1,
				title: "Bozuk Sentez",
				sections: [{ title: "Bulgular", blocks: [{ kind: "claim", text: "İddia claimIds olmadan." }] }],
			},
		}),
		"E_SYNTHESIS_INVALID",
		/claimId/u,
	);

	// Draft without synthesis is allowed, but verify without synthesis is rejected early (before review/teslim)
	const afterDraft = await commitStage(workspace, run.slug, "draft", 1);
	const draftHash = lastStepFor(afterDraft, "draft")!.commitHash;
	await rejectsCode(
		commitStage(workspace, run.slug, "verify", 1, { candidateDigest: draftHash }),
		"E_SYNTHESIS_REQUIRED",
		/rapor_uret|synthesis/u,
	);

	// Verify with valid synthesis succeeds
	await commitStage(workspace, run.slug, "verify", 1, { candidateDigest: draftHash, synthesis: minimalSynthesis() });
	assert.equal(readRun(workspace, run.slug).next, "review");
});

test("review commit rejects stale review.candidateDigest mismatched with commit candidateDigest", async (t) => {
	const workspace = createWorkspace();
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	const run = createRun({ workspace, workflow: "literatur", mode: "kapsam", topic: "Bayat inceleme testi" });
	await commitStage(workspace, run.slug, "plan", 1);
	await commitStage(workspace, run.slug, "evidence", 1);
	const afterDraft = await commitStage(workspace, run.slug, "draft", 1, { synthesis: minimalSynthesis() });
	const draftHash = lastStepFor(afterDraft, "draft")!.commitHash;
	await commitStage(workspace, run.slug, "verify", 1, { candidateDigest: draftHash });

	const staleDigest = `sha256:${"a".repeat(64)}`;
	await rejectsCode(
		commitStage(workspace, run.slug, "review", 1, {
			candidateDigest: draftHash,
			findings: [],
			review: {
				schemaVersion: 1,
				candidateDigest: staleDigest,
				summary: "Eski özet.",
				strengths: [],
				findings: [],
				questions: [],
				decision: "Onay",
				revisionPlan: [],
			},
		}),
		"E_REVIEW_STALE",
		/candidateDigest/u,
	);

	// Matching review.candidateDigest succeeds
	await commitStage(workspace, run.slug, "review", 1, {
		candidateDigest: draftHash,
		findings: [],
		review: {
			schemaVersion: 1,
			candidateDigest: draftHash,
			summary: "Güncel özet.",
			strengths: [],
			findings: [],
			questions: [],
			decision: "Onay",
			revisionPlan: [],
		},
	});
	assert.equal(readRun(workspace, run.slug).next, "publish");
});

test("reviseCandidate allows revising directly from verify before review", async (t) => {
	const workspace = createWorkspace();
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	const run = createRun({ workspace, workflow: "literatur", mode: "kapsam", topic: "Doğrulamadan revize" });
	await commitStage(workspace, run.slug, "plan", 1);
	await commitStage(workspace, run.slug, "evidence", 1);
	const afterDraft = await commitStage(workspace, run.slug, "draft", 1, { synthesis: minimalSynthesis() });
	const draftHash = lastStepFor(afterDraft, "draft")!.commitHash;
	const afterVerify = await commitStage(workspace, run.slug, "verify", 1, { candidateDigest: draftHash });
	const verifyHash = lastStepFor(afterVerify, "verify")!.commitHash;
	assert.equal(afterVerify.next, "review");

	// Wrong digest still rejected
	await rejectsCode(
		reviseCandidate({ workspace, slug: run.slug, verifyDigest: `sha256:${"f".repeat(64)}`, reason: "PRISMA düzelt" }),
		"E_REVIEW_DIGEST_MISMATCH",
	);

	// Valid revise directly from verify advances to attempt 2 draft
	const revised = await reviseCandidate({ workspace, slug: run.slug, verifyDigest: verifyHash, reason: "PRISMA aritmetiği düzeltildi." });
	assert.equal(revised.activeAttempt, 2);
	assert.equal(revised.next, "draft");
	assert.equal(checkRun({ workspace, slug: run.slug }).ok, true);
});

test("systematic-gates validates PRISMA arithmetic in kapsam mode as well as sistemli", () => {
	// Session bug: 74 != 14 + 64 caught in kapsam mode
	assert.throws(
		() =>
			validateSystematicEvidenceProposal(
				{
					prisma: {
						identified: 295,
						duplicates: 55,
						screened: 240,
						excluded_title_abstract: 166,
						reports_sought: 74,
						not_retrieved: 14,
						assessed_fulltext: 64,
						excluded_fulltext: 30,
						included_studies: 34,
					},
				},
				{ workflow: "literatur", mode: "kapsam" },
			),
		(error: unknown) => error instanceof ResearchError && error.code === "E_PRISMA_ARITHMETIC_INVALID" && /74/.test(error.message),
	);

	// Corrected counts: 78 = 14 + 64 passes cleanly in kapsam mode
	const ok = validateSystematicEvidenceProposal(
		{
			prisma: {
				identified: 295,
				duplicates: 55,
				screened: 240,
				excluded_title_abstract: 162,
				reports_sought: 78,
				not_retrieved: 14,
				assessed_fulltext: 64,
				excluded_fulltext: 30,
				included_studies: 34,
			},
		},
		{ workflow: "literatur", mode: "kapsam" },
	);
	assert.equal(ok.ok, true);
	assert.ok(ok.prisma);
});

test("validateReviewReport defaults omitted strengths, questions, and revisionPlan to [] and RESEARCH_SYNTHESIS_SCHEMA accepts includedRecordIds/citedRecordIds", () => {
	const rev = validateReviewReport({
		summary: "Kısa inceleme özeti.",
		findings: [],
		decision: "Yayınlanabilir.",
	});
	assert.equal(rev.ok, true, rev.ok ? "" : rev.feedback);
	if (rev.ok) {
		assert.deepEqual(rev.value.strengths, []);
		assert.deepEqual(rev.value.questions, []);
		assert.deepEqual(rev.value.revisionPlan, []);
	}

	const syn = validateResearchSynthesis(
		minimalSynthesis({ includedRecordIds: ["R1", "R3"], citedRecordIds: ["R1"] }),
	);
	assert.equal(syn.ok, true, syn.ok ? "" : syn.feedback);
});

test("publication: post-revise re-publish overwrites prior KATIP outputs, blocks user edits, renders fresh verification, merges live channelStats, and scopes bibliography", async (t) => {
	const workspace = createWorkspace();
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	const run = createRun({ workspace, workflow: "literatur", mode: "kapsam", topic: "EV Batarya Soğutma" });
	const slug = run.slug;

	// Build 12-record inventory with stale web_search=n/a and stale "hızlı taramada kullanılmaz"
	const records = Array.from({ length: 12 }, (_, idx) => ({
		recordId: `R${idx + 1}`,
		title: `Battery Cooling Paper ${idx + 1}`,
		authors: [`Yazar${idx + 1}, A.`],
		year: 2024,
		venue: "Applied Thermal Engineering",
		doi: `10.1000/bat.${idx + 1}`,
		doiUrl: `https://doi.org/10.1000/bat.${idx + 1}`,
		url: `https://doi.org/10.1000/bat.${idx + 1}`,
		integrity: "clean",
		sources: ["openalex"],
		effectiveIndexes: ["openalex"],
	}));
	writeFileSync(
		join(workspace, "outputs", ".drafts", `${slug}-inventory.json`),
		JSON.stringify({
			schemaVersion: 1,
			slug,
			topic: run.topic,
			channelStats: [
				{ channel: "openalex", status: "ok", returned: 12, detail: "" },
				{ channel: "citations", status: "n/a", returned: null, detail: "hızlı taramada kullanılmaz" },
				{ channel: "web_search", status: "n/a", returned: null, detail: "web araması yapılmadı" },
			],
			queryLog: [],
			rawCount: 12,
			duplicates: 0,
			records,
		}),
		"utf8",
	);

	// Live web_search receipt recorded after reconcile
	recordChannelReceipt({
		workspace,
		run: slug,
		runId: run.runId,
		tool: "web_search",
		source: "web_search",
		query: "EV battery forced air cooling",
		results: 18,
		status: "ok",
		channels: ["web_search"],
	});

	// Write a stale Attempt-1 static verification file on disk to verify engine ignores it when structured review exists
	writeFileSync(
		join(workspace, "outputs", ".drafts", `${slug}-verification.md`),
		"# ESKİ STATİK DOĞRULAMA DOSYASI\n\nAday Özeti: sha256:0000000000000000000000000000000000000000000000000000000000000000\n",
		"utf8",
	);

	await commitStage(workspace, slug, "plan", 1);
	await commitStage(workspace, slug, "evidence", 1);
	const syn1 = minimalSynthesis({
		sections: [{ title: "Bulgular", blocks: [{ kind: "context", text: "İlk bulgu [@R3] ve [@R7] ile desteklenir." }] }],
		includedRecordIds: ["R3", "R7"],
	});
	const d1 = await commitStage(workspace, slug, "draft", 1, { synthesis: syn1 });
	const d1Hash = lastStepFor(d1, "draft")!.commitHash;
	await commitStage(workspace, slug, "verify", 1, { candidateDigest: d1Hash, synthesis: syn1 });
	const r1 = await commitStage(workspace, slug, "review", 1, {
		candidateDigest: d1Hash,
		findings: [],
		review: {
			schemaVersion: 1,
			candidateDigest: d1Hash,
			summary: "Deneme 1 incelemesi tamamlandı.",
			findings: [],
			decision: "Yayınlanabilir (a1).",
		},
	});
	const r1Hash = lastStepFor(r1, "review")!.commitHash;

	const files1 = buildPublicationFiles(workspace, slug);
	// 1) Bibliography scoped to R3 and R7 only (not all 12 records!)
	assert.match(files1.final, /Battery Cooling Paper 3/u);
	assert.match(files1.final, /Battery Cooling Paper 7/u);
	assert.doesNotMatch(files1.final, /Battery Cooling Paper 1 —/u);
	assert.doesNotMatch(files1.final, /Battery Cooling Paper 12/u);
	// 2) Live channel-ledger merged: web_search shows başarılı / 18, not "web araması yapılmadı"
	assert.doesNotMatch(files1.final, /web araması yapılmadı/u);
	assert.doesNotMatch(files1.final, /hızlı taramada kullanılmaz/u);
	assert.match(files1.final, /Web araması \| başarılı \| 18/u);
	// 3) Verification rendered directly from structured reviewCommit.review (not stale static file)
	assert.match(files1.verification, /Deneme 1 incelemesi tamamlandı/u);
	assert.doesNotMatch(files1.verification, /ESKİ STATİK DOĞRULAMA DOSYASI/u);

	const pub1 = await publishRun({ workspace, slug, files: files1 });
	assert.equal(pub1.ok, true);
	assert.equal(pub1.published.attempt, 1);

	// Now revise -> Attempt 2 and re-publish cleanly without manual archiving!
	await reviseCandidate({ workspace, slug, reviewDigest: r1Hash, reason: "Kapsam tablosu ve ek kaynak eklendi." });
	assert.equal(checkRun({ workspace, slug }).ok, true);
	const syn2 = minimalSynthesis({
		title: "EV Batarya Hava Soğutma — Revize 2",
		sections: [{ title: "Bulgular", blocks: [{ kind: "context", text: "Güncellenmiş bulgu [@R3], [@R7] ve [@R9]." }] }],
		includedRecordIds: ["R3", "R7", "R9"],
	});
	const d2 = await commitStage(workspace, slug, "draft", 2, { synthesis: syn2 });
	const d2Hash = lastStepFor(d2, "draft")!.commitHash;
	await commitStage(workspace, slug, "verify", 2, { candidateDigest: d2Hash, synthesis: syn2 });
	const r2 = await commitStage(workspace, slug, "review", 2, {
		candidateDigest: d2Hash,
		findings: [],
		review: {
			schemaVersion: 1,
			candidateDigest: d2Hash,
			summary: "Deneme 2 taze inceleme.",
			findings: [],
			decision: "Yayınlanabilir (a2).",
		},
	});
	const r2Hash = lastStepFor(r2, "review")!.commitHash;

	const files2 = buildPublicationFiles(workspace, slug);
	assert.match(files2.verification, /Deneme 2 taze inceleme/u);
	assert.match(files2.verification, new RegExp(d2Hash));
	const pub2 = await publishRun({ workspace, slug, files: files2 });
	assert.equal(pub2.ok, true);
	assert.equal(pub2.published.attempt, 2);
	const paths = runPaths(workspace, slug);
	assert.match(readFileSync(paths.finalPath, "utf8"), /Revize 2/u);
	assert.match(readFileSync(paths.verificationPath, "utf8"), /Deneme 2 taze inceleme/u);

	// Attempt 3: if user manually edits outputs/<slug>.md, E_PUBLICATION_CONFLICT MUST still protect user edit!
	await reviseCandidate({ workspace, slug, reviewDigest: r2Hash, reason: "Üçüncü deneme." });
	const syn3 = minimalSynthesis({ title: "EV Batarya Hava Soğutma — Revize 3", includedRecordIds: ["R3"] });
	const d3 = await commitStage(workspace, slug, "draft", 3, { synthesis: syn3 });
	const d3Hash = lastStepFor(d3, "draft")!.commitHash;
	await commitStage(workspace, slug, "verify", 3, { candidateDigest: d3Hash, synthesis: syn3 });
	await commitStage(workspace, slug, "review", 3, {
		candidateDigest: d3Hash,
		findings: [],
		review: { schemaVersion: 1, candidateDigest: d3Hash, summary: "Deneme 3.", findings: [], decision: "Onay" },
	});
	writeFileSync(paths.finalPath, "# Kullanıcının elle düzenlediği rapor\n", "utf8");
	const files3 = buildPublicationFiles(workspace, slug);
	await rejectsCode(publishRun({ workspace, slug, files: files3 }), "E_PUBLICATION_CONFLICT");
	assert.equal(readFileSync(paths.finalPath, "utf8"), "# Kullanıcının elle düzenlediği rapor\n");
});
