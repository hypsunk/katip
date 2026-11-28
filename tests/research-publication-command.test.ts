import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
	computeInputDigest,
	createRun,
	lastStepFor,
	readRun,
	sha256,
	submitStage,
	validateEvidenceBundleSync,
	writeEvidenceArtifacts,
} from "../scripts/lib/research/index.mjs";
import { runResearchCommand } from "../src/commands/research.js";
import { CHANNEL_COVERAGE } from "./fixtures/research-channel-coverage.js";
import { writeChannelReceipts } from "./fixtures/research-channel-receipts.js";

function createWorkspace(): string {
	const root = mkdtempSync(join(tmpdir(), "katip-publish-command-"));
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

function rewriteVerifyMarkdown(workspace: string, slug: string, markdown: string): void {
	const verify = lastStepFor(readRun(workspace, slug), "verify")!;
	const path = join(workspace, verify.commitPath);
	const parsed = JSON.parse(readFileSync(path, "utf8"));
	parsed.markdown = markdown;
	writeFileSync(path, JSON.stringify(parsed), "utf8");
}

async function prepareRun(workspace: string, verifyMarkdown: string, findings: Record<string, unknown>[] = []) {
	const run = createRun({ workspace, workflow: "derinarastir", mode: null, topic: "Yayın komutu" });
	const slug = run.slug;
	writeChannelReceipts(workspace, slug, run.runId);
	await commitStage(workspace, slug, "plan", 1);
	await commitStage(workspace, slug, "evidence", 1, { channelCoverage: CHANNEL_COVERAGE });
	const draftPath = `outputs/.drafts/${slug}-draft.md`;
	const draft = `# Rapor\n\n${"Kanıt paragrafı [1].\n".repeat(80)}`;
	writeFileSync(join(workspace, draftPath), draft, "utf8");
	await commitStage(workspace, slug, "draft", 1, { markdownPath: draftPath });
	const draftDigest = lastStepFor(readRun(workspace, slug), "draft")!.commitHash;
	await commitStage(workspace, slug, "verify", 1, {
		candidateDigest: draftDigest,
		markdown: verifyMarkdown,
		claimsValidated: writeValidatedEvidence(workspace, slug, verifyMarkdown),
	});
	await commitStage(workspace, slug, "review", 1, { candidateDigest: draftDigest, findings });
	return { slug, draft };
}

test("teslim doğrulanmış tam belgeyi yayınlar", async () => {
	const workspace = createWorkspace();
	const cited = `# Rapor\n\n${"Kanıt paragrafı [1].\n".repeat(80)}\n## Kaynaklar\n\n1. Kaynak — https://example.com\n`;
	const { slug } = await prepareRun(workspace, cited);
	writeFileSync(join(workspace, "outputs", ".drafts", `${slug}-cited.md`), cited, "utf8");
	writeFileSync(join(workspace, "outputs", ".drafts", `${slug}-verification.md`), "# İnceleme\n\nFATAL yok.\n", "utf8");

	const code = await runResearchCommand({ subcommand: "teslim", args: [slug], cwd: workspace });

	assert.equal(code, 0);
	assert.equal(readFileSync(join(workspace, "outputs", `${slug}.md`), "utf8"), cited);
	assert.equal(readFileSync(join(workspace, "outputs", `${slug}-verification.md`), "utf8"), "# İnceleme\n\nFATAL yok.\n");
	assert.equal(readRun(workspace, slug).published !== null, true);
});

test("teslim kısa doğrulama notunu atıflı aday olsa bile yayınlamaz", async () => {
	const workspace = createWorkspace();
	const { slug, draft } = await prepareRun(workspace, `# Rapor\n\n${"Kanıt paragrafı [1].\n".repeat(80)}`);
	rewriteVerifyMarkdown(workspace, slug, "Doğrulama notu: kısa.");
	writeFileSync(join(workspace, "outputs", ".drafts", `${slug}-cited.md`), `${draft}\n## Kaynaklar\n`, "utf8");
	writeFileSync(join(workspace, "outputs", ".drafts", `${slug}-verification.md`), "# İnceleme\n\nFATAL yok.\n", "utf8");

	const code = await runResearchCommand({ subcommand: "teslim", args: [slug], cwd: workspace });

	assert.equal(code, 1);
	assert.equal(existsSync(join(workspace, "outputs", `${slug}.md`)), false);
});

test("revize FATAL sonrası yeni draft attempt açar", async () => {
	const workspace = createWorkspace();
	const { slug } = await prepareRun(workspace, `# Rapor\n\n${"Kanıt paragrafı [1].\n".repeat(80)}`, [{ id: "F1", severity: "FATAL", reason: "Kapsam eksik." }]);
	const review = lastStepFor(readRun(workspace, slug), "review")!;

	const code = await runResearchCommand({ subcommand: "revize", args: [slug, review.commitHash, "FATAL bulguyu düzelt."], cwd: workspace });

	assert.equal(code, 0);
	const state = readRun(workspace, slug);
	assert.equal(state.activeAttempt, 2);
	assert.equal(state.next, "draft");
	assert.equal(state.revisions.length, 1);
});

test("teslim aday dosyası yoksa ve verify notu kısa kaldıysa yayın yapmaz", async () => {
	const workspace = createWorkspace();
	const { slug } = await prepareRun(workspace, `# Rapor\n\n${"Kanıt paragrafı [1].\n".repeat(80)}`);
	rewriteVerifyMarkdown(workspace, slug, "Doğrulama notu: kısa.");
	writeFileSync(join(workspace, "outputs", ".drafts", `${slug}-verification.md`), "# İnceleme\n\nFATAL yok.\n", "utf8");

	const code = await runResearchCommand({ subcommand: "teslim", args: [slug], cwd: workspace });

	assert.equal(code, 1);
	assert.equal(existsSync(join(workspace, "outputs", `${slug}.md`)), false);
});
