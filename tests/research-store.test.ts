import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
	acquireClaim,
	beforeStage,
	checkRun,
	computeInputDigest,
	createRun,
	foldSlugText,
	lastStepFor,
	normalizeResearchSlug,
	readRun,
	recordChannelReceipt,
	resumeRun,
	reviseCandidate,
	runPaths,
	runStatus,
	selectSlugWords,
	stateDigest,
	submitStage,
} from "../scripts/lib/research/index.mjs";
import type { RunStage, RunState } from "../scripts/lib/research/index.mjs";


function rejectsCode(promise: Promise<unknown> | (() => Promise<unknown>), code: string): Promise<void> {
	const target = typeof promise === "function" ? promise() : promise;
	return assert.rejects(target, (error: unknown) => {
		if (typeof error !== "object" || error === null || !("code" in error)) return false;
		assert.equal(error.code, code);
		return true;
	});
}

function throwsCode(callback: () => unknown, code: string): void {
	assert.throws(callback, (error: unknown) => {
		if (typeof error !== "object" || error === null || !("code" in error)) return false;
		assert.equal(error.code, code);
		return true;
	});
}

function createWorkspace(): string {
	const root = mkdtempSync(join(tmpdir(), "katip-store-"));
	mkdirSync(join(root, "outputs", ".drafts"), { recursive: true });
	return root;
}

function writeProposal(workspace: string, name: string, body: Record<string, unknown>): string {
	const path = join(workspace, "outputs", ".drafts", name);
	writeFileSync(path, JSON.stringify(body, null, 2), "utf8");
	return `outputs/.drafts/${name}`;
}

async function commitStage(workspace: string, slug: string, stage: RunStage, attempt: number, extra: Record<string, unknown> = {}) {
	const state = readRun(workspace, slug);
	const inputDigest = computeInputDigest(state, stage, attempt);
	const proposalPath = writeProposal(workspace, `${slug}-${stage}-a${attempt}.proposed.json`, {
		schemaVersion: 1,
		stage,
		attempt,
		...extra,
	});
	return submitStage({ workspace, slug, stage, attempt, proposalPath, inputDigest });
}

test("createRun ad alanını rezerve eder ve aynı konu için yeni slug seçer", () => {
	const workspace = createWorkspace();
	const first = createRun({ workspace, workflow: "derinarastir", mode: null, topic: "Migren tedavisinde GLP-1" });
	assert.equal(first.slug, "migren-tedavisinde-glp-1");
	assert.equal(first.status, "active");
	assert.equal(first.stage, "plan");
	assert.equal(first.revision, 1);

	const second = createRun({ workspace, workflow: "literatur", mode: "sistemli", topic: "Migren tedavisinde GLP-1" });
	assert.notEqual(second.slug, first.slug);
	assert.match(second.slug, /^migren-tedavisinde-glp-1?-[0-9a-f]{8}$|^migren-tedavisinde-glp-[0-9a-f]{8}$/u);
	throwsCode(() => createRun({ workspace, workflow: "literatur", mode: "bozuk", topic: "x" }), "E_MODE_INVALID");
	throwsCode(() => createRun({ workspace, workflow: "derinarastir", mode: "konu", topic: "x" }), "E_MODE_INVALID");
	throwsCode(() => createRun({ workspace, workflow: "bilinmeyen", mode: null, topic: "x" }), "E_WORKFLOW_INVALID");
	throwsCode(() => createRun({ workspace, workflow: "derinarastir", mode: null, topic: "   " }), "E_TOPIC_EMPTY");
});

test("aşama kapısı commit edilmiş ve aynı girdili aşamayı atlar, sıra dışını engeller", async () => {
	const workspace = createWorkspace();
	const run = createRun({ workspace, workflow: "derinarastir", mode: null, topic: "Kanıt kapısı" });
	const gate = beforeStage({ workspace, slug: run.slug, stage: "plan", attempt: 1 });
	assert.equal(gate.action, "run");

	const blocked = beforeStage({ workspace, slug: run.slug, stage: "draft", attempt: 1 });
	assert.equal(blocked.action, "blocked");

	const afterPlan = await commitStage(workspace, run.slug, "plan", 1, { sections: [] });
	assert.equal(afterPlan.revision, 2);
	assert.equal(afterPlan.next, "evidence");
	assert.deepEqual(afterPlan.completed, ["plan-a1"]);
	const commitPath = join(workspace, afterPlan.steps[0]!.commitPath);
	assert.equal(afterPlan.steps[0]!.commitHash.length, 71);
	assert.ok(readFileSync(commitPath, "utf8").includes('"stage": "plan"'));

	const skip = beforeStage({ workspace, slug: run.slug, stage: "plan", attempt: 1 });
	assert.equal(skip.action, "skip");
	assert.equal(skip.stepId, "plan-a1");

	// Girdi değişirse (burada attempt) committed adım skip edilmez.
	const changed = beforeStage({ workspace, slug: run.slug, stage: "plan", attempt: 2 });
	assert.equal(changed.action, "blocked");
});

test("girdi özeti uyuşmazlığı ve çalışma alanı dışı öneri reddedilir", async () => {
	const workspace = createWorkspace();
	const run = createRun({ workspace, workflow: "derinarastir", mode: null, topic: "Girdi özeti" });
	const proposalPath = writeProposal(workspace, "p.json", { schemaVersion: 1, stage: "plan", attempt: 1 });
	await rejectsCode(() => submitStage({ workspace, slug: run.slug, stage: "plan", attempt: 1, proposalPath, inputDigest: "sha256:" + "0".repeat(64) }), "E_INPUT_DIGEST_MISMATCH");
	await rejectsCode(() => submitStage({ workspace, slug: run.slug, stage: "plan", attempt: 1, proposalPath: "../kacis.json", inputDigest: computeInputDigest(readRun(workspace, run.slug), "plan", 1) }), "E_WORKSPACE_ESCAPE");
	const missing = beforeStage({ workspace, slug: run.slug, stage: "plan", attempt: 2 });
	assert.equal(missing.action, "blocked");
});

test("canlı claim ikinci yazarı engeller, ölü claim devralınmaz ama yeni generation açar", () => {
	const workspace = createWorkspace();
	const run = createRun({ workspace, workflow: "derinarastir", mode: null, topic: "Kilit yarışı" });
	const paths = runPaths(workspace, run.slug);
	const state = readRun(workspace, run.slug);
	const digest = stateDigest(state);

	const first = acquireClaim({ claimDirectory: paths.claimDirectory, slug: run.slug, state, stateDigest: digest });
	throwsCode(() => acquireClaim({ claimDirectory: paths.claimDirectory, slug: run.slug, state, stateDigest: digest }), "E_RESEARCH_BUSY");
	first.close("error", "test");

	// Kapanmış claim yeni yazarı engellemez; generation artar.
	const second = acquireClaim({ claimDirectory: paths.claimDirectory, slug: run.slug, state, stateDigest: digest });
	assert.ok(second.generation > first.generation);
	assert.ok(second.generation > state.revision);
	second.close("error", "test");
});

test("yabancı host, bozuk metadata ve canlı PID devralınmaz", () => {
	const workspace = createWorkspace();
	const run = createRun({ workspace, workflow: "derinarastir", mode: null, topic: "Yabancı claim" });
	const paths = runPaths(workspace, run.slug);
	const state = readRun(workspace, run.slug);
	mkdirSync(paths.claimDirectory, { recursive: true });
	const token = (overrides: Record<string, unknown>) =>
		JSON.stringify({ generation: 1, baseRevision: state.revision, baseStateDigest: stateDigest(state), host: "other-host", pid: process.pid, nonce: "abcdefgh", ...overrides });

	writeFileSync(join(paths.claimDirectory, `${run.slug}-g1.claim.json`), token({}), "utf8");
	throwsCode(() => acquireClaim({ claimDirectory: paths.claimDirectory, slug: run.slug, state, stateDigest: stateDigest(state) }), "E_RESEARCH_BUSY");

	writeFileSync(join(paths.claimDirectory, `${run.slug}-g1.claim.json`), JSON.stringify({ generation: 1 }), "utf8");
	throwsCode(() => acquireClaim({ claimDirectory: paths.claimDirectory, slug: run.slug, state, stateDigest: stateDigest(state) }), "E_RESEARCH_BUSY");
});

test("ölü PID claim'i yok sayılır ve generation artırılarak ilerlenir", () => {
	const workspace = createWorkspace();
	const run = createRun({ workspace, workflow: "derinarastir", mode: null, topic: "Ölü süreç" });
	const paths = runPaths(workspace, run.slug);
	const state = readRun(workspace, run.slug);
	mkdirSync(paths.claimDirectory, { recursive: true });
	// 0x7FFFFFFF Windows'ta da pratikte kullanılmayan bir PID'dir.
	writeFileSync(
		join(paths.claimDirectory, `${run.slug}-g3.claim.json`),
		JSON.stringify({ generation: 3, baseRevision: state.revision, baseStateDigest: stateDigest(state), host: process.env.COMPUTERNAME ?? "unknown", pid: 2147483646, nonce: "abcdefgh" }),
		"utf8",
	);
	const claim = acquireClaim({ claimDirectory: paths.claimDirectory, slug: run.slug, state, stateDigest: stateDigest(state) });
	assert.ok(claim.generation > 1);
	claim.close("error", "test");
});

test("commit sonrası aynı claim ikinci mutasyon yapamaz; bozuk state boş koşuya düşmez", async () => {
	const workspace = createWorkspace();
	const run = createRun({ workspace, workflow: "derinarastir", mode: null, topic: "Tek commit" });
	const paths = runPaths(workspace, run.slug);
	const state = readRun(workspace, run.slug);
	const claim = acquireClaim({ claimDirectory: paths.claimDirectory, slug: run.slug, state, stateDigest: stateDigest(state) });
	const next: RunState = { ...state, revision: claim.generation, next: "evidence", stage: "evidence" };
	claim.commitState(next, paths.statePath);
	assert.equal(readRun(workspace, run.slug).next, "evidence");
	throwsCode(() => claim.commitState({ ...next, revision: claim.generation + 1 }, paths.statePath), "E_CLAIM_CLOSED");

	writeFileSync(paths.statePath, "{ bu geçerli JSON değil", "utf8");
	throwsCode(() => readRun(workspace, run.slug), "E_STATE_INVALID");
});

test("resumeRun commit edilmiş aşamaları doğrular, eksik artefaktta durur", async () => {
	const workspace = createWorkspace();
	const run = createRun({ workspace, workflow: "literatur", mode: "konu", topic: "Devam" });
	await commitStage(workspace, run.slug, "plan", 1);
	await commitStage(workspace, run.slug, "evidence", 1);
	const context = resumeRun({ workspace, slug: run.slug });
	assert.equal(context.stage, "draft");
	assert.equal(context.attempt, 1);
	assert.deepEqual(context.completed, ["plan-a1", "evidence-a1"]);
	assert.equal(context.finished, false);

	const state = readRun(workspace, run.slug);
	const planStep = lastStepFor(state, "plan")!;
	writeFileSync(join(workspace, planStep.commitPath), '{"değişti":true}', "utf8");
	throwsCode(() => resumeRun({ workspace, slug: run.slug }), "E_RUN_ARTIFACT_MISMATCH");
});

test("reviseCandidate review bağını doğrular, attempt artırır ve draft'a döner", async () => {
	const workspace = createWorkspace();
	const run = createRun({ workspace, workflow: "literatur", mode: "konu", topic: "Revizyon" });
	await commitStage(workspace, run.slug, "plan", 1);
	await commitStage(workspace, run.slug, "evidence", 1);
	const afterDraft = await commitStage(workspace, run.slug, "draft", 1);
	const draftDigest = lastStepFor(afterDraft, "draft")!.commitHash;
	await commitStage(workspace, run.slug, "verify", 1, { candidateDigest: draftDigest });
	const afterReview = await commitStage(workspace, run.slug, "review", 1, {
		candidateDigest: draftDigest,
		findings: [{ id: "F1", severity: "MAJOR", reason: "Kaynak eşleşmesi zayıf." }],
	});
	const reviewDigest = lastStepFor(afterReview, "review")!.commitHash;

	await rejectsCode(() => reviseCandidate({ workspace, slug: run.slug, reviewDigest: "sha256:" + "1".repeat(64), reason: "x" }), "E_REVIEW_DIGEST_MISMATCH");
	await rejectsCode(() => reviseCandidate({ workspace, slug: run.slug, reviewDigest, reason: "  " }), "E_REASON_MISSING");

	const revised = await reviseCandidate({ workspace, slug: run.slug, reviewDigest, reason: "MAJOR bulguyu düzelt." });
	assert.equal(revised.activeAttempt, 2);
	assert.equal(revised.next, "draft");
	assert.equal(revised.steps.length, 5);
	assert.equal(revised.revisions.length, 1);
	assert.equal(resumeRun({ workspace, slug: run.slug }).stage, "draft");

	const status = runStatus({ workspace, slug: run.slug });
	assert.equal(status.next, "draft");
	assert.equal(status.revision, revised.revision);
	assert.equal(checkRun({ workspace, slug: run.slug }).ok, true);
});

test("evidence commit blocked durumunu ve EXTENDED_RESEARCH_CHANNELS kanallarını korur", async () => {
	const workspace = createWorkspace();
	const run = createRun({ workspace, workflow: "derinarastir", mode: null, topic: "Uzatılmış kanallar" });
	await commitStage(workspace, run.slug, "plan", 1);

	const okChannels = [
		"semanticscholar",
		"openalex",
		"crossref",
		"pubmed",
		"europepmc",
		"merge",
		"integrity",
		"citations",
		"bioc",
		"web_search",
	];
	for (const ch of okChannels) {
		recordChannelReceipt({
			workspace,
			run: run.slug,
			runId: run.runId,
			tool: ch === "web_search" ? "web_search" : "katip_science_database_search",
			source: ch,
			query: "test",
			results: 3,
			status: "ok",
			channels: [ch],
		});
	}
	recordChannelReceipt({
		workspace,
		run: run.slug,
		runId: run.runId,
		tool: "katip_science_database_search",
		source: "scidb",
		query: "test",
		results: 0,
		status: "error",
		channels: ["scidb"],
		error: "bot koruması",
	});

	const afterEvidence = await commitStage(workspace, run.slug, "evidence", 1, {
		channelCoverage: [
			{ channel: "scidb", status: "blocked", reason: "bot koruması" },
			{ channel: "openaire", status: "ok", query: "test", results: 2, used: 1 },
		],
	});
	const evidenceStep = lastStepFor(afterEvidence, "evidence")!;
	const committed = JSON.parse(readFileSync(join(workspace, evidenceStep.commitPath), "utf8")) as {
		channelCoverage: Array<{ channel: string; status: string; reason?: string }>;
	};
	const byChannel = new Map(committed.channelCoverage.map((item) => [item.channel, item]));
	assert.equal(byChannel.get("scidb")?.status, "blocked");
	assert.equal(byChannel.get("scidb")?.reason, "bot koruması");
	assert.equal(byChannel.get("bioc")?.status, "ok");
	assert.equal(byChannel.get("openaire")?.status, "n/a");
});

test("foldSlugText, selectSlugWords ve normalizeResearchSlug Türkçe karakterleri, dolgu sözcüklerini ve 5 sözcük sınırını korur", () => {
	assert.equal(foldSlugText("İSTANBUL Işık ĞÜŞÖÇ âîû!"), "istanbul-isik-gusoc-aiu");
	assert.equal(foldSlugText("I\u0307stanbul"), "istanbul");
	assert.equal(foldSlugText("İ".toLowerCase()), "i");
	assert.deepEqual(
		selectSlugWords("Kedi deri ve tüy sağlığı için somon yağı hakkında inceleme", 5),
		["kedi", "deri", "tuy", "sagligi", "somon"],
	);
	assert.deepEqual(
		selectSlugWords("The effect of omega-3 on feline skin and coat", 5),
		["effect", "omega", "3", "feline", "skin"],
	);
	assert.equal(normalizeResearchSlug("uyku-ve-hafiza"), "uyku-ve-hafiza");
	assert.equal(normalizeResearchSlug("Kedi deri ve tüy sağlığı için somon yağı"), "kedi-deri-tuy-sagligi-somon");
	assert.equal(normalizeResearchSlug("migren-tedavisinde-glp-1-a1b2c3d4"), "migren-tedavisinde-glp-1-a1b2c3d4");

	const workspace = createWorkspace();
	const run = createRun({
		workspace,
		workflow: "derinarastir",
		mode: null,
		topic: "Kedi deri ve tüy sağlığı için somon yağı hakkında",
	});
	assert.equal(run.slug, "kedi-deri-tuy-sagligi-somon");
});
