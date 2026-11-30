import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
	checkRun,
	computeInputDigest,
	createRun,
	initThesisWorkspace,
	lastStepFor,
	publishRun,
	publicationStatus,
	readReferenceLibrary,
	readRun,
	resumeRun,
	reviseCandidate,
	runPaths,
	sha256,
	submitStage,
	validateEvidenceBundleSync,
	writeEvidenceArtifacts,
} from "../scripts/lib/research/index.mjs";
import type { RunState } from "../scripts/lib/research/index.mjs";
import { CHANNEL_COVERAGE } from "./fixtures/research-channel-coverage.js";
import { channelReceipts, writeChannelReceipts } from "./fixtures/research-channel-receipts.js";

function createWorkspace(): string {
	const root = mkdtempSync(join(tmpdir(), "katip-publish-"));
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

function writeValidatedEvidence(workspace: string, slug: string, final: string): string {
	const documentPath = `outputs/.drafts/${slug}-check.md`;
	writeFileSync(join(workspace, documentPath), final, "utf8");
	const sources = [];
	const snapshots = [];
	for (let index = 0; index < 5; index += 1) {
		const artifactPath = `outputs/.drafts/${slug}-snap-${index}.json`;
		const raw = JSON.stringify({ kind: "text", text: "x".repeat(1200) });
		writeFileSync(join(workspace, artifactPath), raw, "utf8");
		const sourceId = `s-${index}`;
		sources.push({ id: sourceId, url: null, title: `Kaynak ${index}`, integrity: "unknown", integrityEvidenceRef: null });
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
	if (result.diagnostics.length > 0) throw new Error(result.diagnostics.map((item) => item.code).join(", "));
	const written = writeEvidenceArtifacts({ workspace, documentPath, result });
	return written.validatedPath;
}

async function prepareRun(workspace: string, findings: Record<string, unknown>[] = [], coverage: unknown = CHANNEL_COVERAGE) {
	const run = createRun({ workspace, workflow: "derinarastir", mode: null, topic: "Yayın protokolü" });
	if (coverage !== null) writeChannelReceipts(workspace, run.slug, run.runId);
	await commitStage(workspace, run.slug, "plan", 1);
	await commitStage(workspace, run.slug, "evidence", 1, coverage === null ? {} : { channelCoverage: coverage });
	const afterDraft = await commitStage(workspace, run.slug, "draft", 1);
	const draftDigest = lastStepFor(afterDraft, "draft")!.commitHash;
	await commitStage(workspace, run.slug, "verify", 1, { candidateDigest: draftDigest, claimsValidated: writeValidatedEvidence(workspace, run.slug, FILES.final) });
	await commitStage(workspace, run.slug, "review", 1, { candidateDigest: draftDigest, findings });
	return { slug: run.slug, draftDigest };
}

const FILES = {
	final: "# Rapor\n\nBulgu metni [1].\n",
	provenance: "# Kaynak kökeni\n\n- Kaynak 1\n",
	verification: "# Kanıt doğrulama\n\n| İddia | Hüküm |\n| --- | --- |\n",
};

function rejectsCode(promise: Promise<unknown>, code: string): Promise<void> {
	return assert.rejects(promise, (error: unknown) => {
		if (typeof error !== "object" || error === null || !("code" in error)) return false;
		assert.equal(error.code, code);
		return true;
	});
}

test("yayın üç dosyayı ve manifesti üretir, aynı içerikte yeniden üretmez", async () => {
	const workspace = createWorkspace();
	const { slug } = await prepareRun(workspace);
	const result = await publishRun({ workspace, slug, files: FILES });
	assert.deepEqual([...result.written].sort(), ["outputs/yayin-protokolu.md", "outputs/yayin-protokolu.provenance.md", "outputs/yayin-protokolu-verification.md"].sort());
	assert.equal(result.alreadyPublished, false);
	const paths = runPaths(workspace, slug);
	assert.equal(readFileSync(paths.finalPath, "utf8"), FILES.final);
	assert.equal(readFileSync(paths.provenancePath, "utf8"), FILES.provenance);
	assert.equal(readFileSync(paths.verificationPath, "utf8"), FILES.verification);

	const state = readRun(workspace, slug);
	assert.equal(state.status, "completed");
	assert.equal(state.next, "done");
	assert.equal(state.pendingPublication, null);
	assert.equal(state.published?.digest, result.digest);
	assert.equal(state.published?.files.length, 3);

	const again = await publishRun({ workspace, slug, files: FILES });
	assert.equal(again.alreadyPublished, true);
	assert.equal(again.written.length, 0);
	assert.equal(checkRun({ workspace, slug }).ok, true);
	assert.equal(resumeRun({ workspace, slug }).finished, true);
});

test("tez, envantersiz literatür yayınının doğrulama kaynaklarını devralır", async () => {
	const workspace = createWorkspace();
	const { slug } = createRun({ workspace, workflow: "literatur", mode: "hizli", topic: "Önceki Literatür" });
	await commitStage(workspace, slug, "plan", 1);
	await commitStage(workspace, slug, "evidence", 1);
	const synthesis = { schemaVersion: 1, title: "Önceki Literatür", sections: [{ title: "Bulgular", blocks: [{ kind: "context", text: "Bulgu metni." }] }] };
	const state = await commitStage(workspace, slug, "draft", 1, { synthesis });
	const candidateDigest = lastStepFor(state, "draft")!.commitHash;
	await commitStage(workspace, slug, "verify", 1, { candidateDigest, claimsValidated: writeValidatedEvidence(workspace, slug, FILES.final) });
	await commitStage(workspace, slug, "review", 1, { candidateDigest, findings: [] });
	const before = initThesisWorkspace({ workspace, slug: "yayin-oncesi", fromLiteratureSlug: slug });
	assert.deepEqual(before.literatureImport, { source: "none", recordCount: 0 });
	await publishRun({ workspace, slug, files: FILES });
	const thesis = initThesisWorkspace({ workspace, slug: "devralinan-tez", fromLiteratureSlug: slug });
	assert.deepEqual(thesis.literatureImport, { source: "publication", recordCount: 5 });
	assert.equal(readReferenceLibrary(workspace).entries.length, 5);
	assert.match(readFileSync(join(workspace, thesis.dir, "bolum-02-literatur.md"), "utf8"), /Bulgu metni/u);
});

test("FATAL review yayını engeller, MAJOR düzeltme döngüsü yeni attempt açar", async () => {
	const workspace = createWorkspace();
	const { slug, draftDigest } = await prepareRun(workspace, [{ id: "F1", severity: "FATAL", reason: "Desteklenmeyen iddia." }]);
	await rejectsCode(publishRun({ workspace, slug, files: FILES }), "E_PUBLICATION_BLOCKED_FATAL");
	assert.equal(readRun(workspace, slug).published, null);

	const review = lastStepFor(readRun(workspace, slug), "review")!;
	await reviseCandidate({ workspace, slug, reviewDigest: review.commitHash, reason: "FATAL bulguyu düzelt." });
	await commitStage(workspace, slug, "draft", 2, { candidateDigest: draftDigest });
	const secondDraft = lastStepFor(readRun(workspace, slug), "draft")!;
	await commitStage(workspace, slug, "verify", 2, { candidateDigest: secondDraft.commitHash, claimsValidated: writeValidatedEvidence(workspace, slug, FILES.final) });
	await commitStage(workspace, slug, "review", 2, { candidateDigest: secondDraft.commitHash, findings: [] });
	const published = await publishRun({ workspace, slug, files: FILES });
	assert.equal(published.ok, true);
	assert.equal(published.published.attempt, 2);
});

test("aday değişmişse eski doğrulama ile yayın yapılmaz", async () => {
	const workspace = createWorkspace();
	const { slug } = await prepareRun(workspace);
	// Verify commit'ini farklı bir adaya bağlıymış gibi yeniden yaz.
	const state = readRun(workspace, slug);
	const verify = lastStepFor(state, "verify")!;
	const absolute = join(workspace, verify.commitPath);
	const parsed = JSON.parse(readFileSync(absolute, "utf8"));
	writeFileSync(absolute, JSON.stringify({ ...parsed, candidateDigest: "sha256:" + "2".repeat(64) }), "utf8");
	await rejectsCode(publishRun({ workspace, slug, files: FILES }), "E_VERIFICATION_STALE");
});

test("kullanıcı düzenlemesi ezilmez; niyet kaydı kalır ve çakışma kalkınca yalnız eksikler yazılır", async () => {
	const workspace = createWorkspace();
	const { slug } = await prepareRun(workspace);
	const paths = runPaths(workspace, slug);
	writeFileSync(paths.finalPath, "# Kullanıcı sürümü\n", "utf8");

	await rejectsCode(publishRun({ workspace, slug, files: FILES }), "E_PUBLICATION_CONFLICT");
	assert.equal(readFileSync(paths.finalPath, "utf8"), "# Kullanıcı sürümü\n");
	const pending = readRun(workspace, slug);
	assert.ok(pending.pendingPublication);
	assert.equal(pending.published, null);

	const status = await publicationStatus({ workspace, slug });
	assert.equal(status.hasFreshVerification, true);
	assert.equal(status.targets.find((item) => item.key === "final")?.exists, true);

	unlinkSync(paths.finalPath);
	const recovered = await publishRun({ workspace, slug, files: FILES });
	assert.equal(recovered.written.length, 3);
	assert.equal(readFileSync(paths.finalPath, "utf8"), FILES.final);
	assert.equal(readRun(workspace, slug).pendingPublication, null);
	assert.ok(existsSync(paths.verificationPath));
});

test("boş yayın içeriği ve farklı tamamlanmamış niyet reddedilir", async () => {
	const workspace = createWorkspace();
	const { slug } = await prepareRun(workspace);
	await rejectsCode(publishRun({ workspace, slug, files: { ...FILES, final: "   " } }), "E_PUBLISH_INPUT");

	const published = await publishRun({ workspace, slug, files: FILES });
	assert.equal(published.alreadyPublished, false);
	// Aynı hedefler farklı içerikle yayınlanamaz.
	await rejectsCode(publishRun({ workspace, slug, files: { ...FILES, verification: "# Başka doğrulama\n" } }), "E_PUBLICATION_CONFLICT");
	const state: RunState = readRun(workspace, slug);
	assert.ok(state.pendingPublication);
	// Yeni final, doğrulanmış belge özetiyle eşleşmediği için önce bu kapı durur.
	await rejectsCode(publishRun({ workspace, slug, files: { ...FILES, final: "# Üçüncü sürüm\n" } }), "E_EVIDENCE_DIGEST_MISMATCH");
});

test("claimsValidated yoksa derin yayın reddedilir", async () => {
	const workspace = createWorkspace();
	const { slug } = await prepareRun(workspace);
	const verify = lastStepFor(readRun(workspace, slug), "verify")!;
	const commitPath = join(workspace, verify.commitPath);
	const parsed = JSON.parse(readFileSync(commitPath, "utf8"));
	delete parsed.claimsValidated;
	writeFileSync(commitPath, JSON.stringify(parsed), "utf8");
	await rejectsCode(publishRun({ workspace, slug, files: FILES }), "E_EVIDENCE_VALIDATION_MISSING");
});

test("review farklı adaya bağlıysa yayın reddedilir", async () => {
	const workspace = createWorkspace();
	const { slug } = await prepareRun(workspace);
	const review = lastStepFor(readRun(workspace, slug), "review")!;
	const commitPath = join(workspace, review.commitPath);
	const parsed = JSON.parse(readFileSync(commitPath, "utf8"));
	parsed.candidateDigest = "sha256:" + "0".repeat(64);
	writeFileSync(commitPath, JSON.stringify(parsed), "utf8");
	await rejectsCode(publishRun({ workspace, slug, files: FILES }), "E_REVIEW_STALE");
});

test("başka koşunun makbuzları yayına sayılmaz", async () => {
	const workspace = createWorkspace();
	const { slug } = await prepareRun(workspace);
	const otherRunId = "00000000-0000-4000-8000-000000000000";
	const entries = channelReceipts(slug, otherRunId);
	writeFileSync(join(workspace, "outputs", ".drafts", "channel-ledger.jsonl"), `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
	await rejectsCode(publishRun({ workspace, slug, files: FILES }), "E_CHANNEL_RECEIPTS");
});

test("kanal kapsamı olmayan derin koşu commit edilemez", async () => {
	const workspace = createWorkspace();
	await rejectsCode(prepareRun(workspace, [], null), "E_CHANNEL_COVERAGE");
});

test("beyan edilen kanalların gerçek makbuzu yoksa yayınlanmaz", async () => {
	const workspace = createWorkspace();
	const { slug } = await prepareRun(workspace);
	unlinkSync(join(workspace, "outputs", ".drafts", "channel-ledger.jsonl"));
	await rejectsCode(publishRun({ workspace, slug, files: FILES }), "E_CHANNEL_RECEIPTS");
	assert.equal(readRun(workspace, slug).published, null);
});
