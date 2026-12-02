import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { setConfiguredDocxExport } from "../dist/docx/settings.js";
import {
	handleQuickScanPublish,
	locateQuote,
	materializeSnapshots,
	type CapturedReceipt,
} from "../extensions/research-tools/engine/research-bundle-tool.js";
import { handleBuildEvidenceBundle } from "../extensions/research-tools/engine/research-report-tool.js";
import { buildResearchDirective, detectSeedInventory } from "../extensions/research-tools/engine/research-run.js";
import { handlePublishRun } from "../extensions/research-tools/engine/research-stage-tool.js";
import {
	DEFAULT_REFERENCE_LIBRARY_RELATIVE,
	computeInputDigest,
	createRun,
	extractCanonicalRow,
	readReferenceLibrary,
	readRun,
	resolveWorkspaceRoot,
	submitStage,
	writeFileAtomicSync,
	type ResearchInventory,
} from "../scripts/lib/research/index.mjs";
import { CHANNEL_COVERAGE } from "./fixtures/research-channel-coverage.js";
import { writeChannelReceipts } from "./fixtures/research-channel-receipts.js";

function makeTempWorkspace(prefix: string): string {
	const root = mkdtempSync(join(tmpdir(), prefix));
	mkdirSync(join(root, "outputs", ".drafts"), { recursive: true });
	return root;
}

function makeSampleInventory(slug: string): ResearchInventory {
	const r1 = {
		...extractCanonicalRow(
			{
				title: "CGRP Antagonists Clinical Trial",
				authors: ["Yılmaz, A.", "Demir, B."],
				year: 2025,
				venue: "Headache Journal",
				doi: "10.1000/cgrp.clean",
				url: "https://example.org/cgrp-study-1",
				pmcid: "PMC990011",
				biblio: { volume: "14", issue: "2", first_page: "20", last_page: "30" },
			},
			"openalex",
		),
		recordId: "R1",
		integrity: "clean" as const,
	};
	const r2 = {
		...extractCanonicalRow(
			{
				title: "Retracted Migraine Intervention",
				authors: ["Kaya, C."],
				year: 2023,
				venue: "Old Journal",
				doi: "10.1000/cgrp.retracted",
				url: "https://example.org/retracted-study",
				biblio: { volume: "3", issue: "1", first_page: "1", last_page: "9" },
			},
			"pubmed",
		),
		recordId: "R2",
		integrity: "retracted" as const,
	};
	return {
		schemaVersion: 1, slug, topic: "Migren CGRP tedavisi",
		createdAt: "2026-11-27T10:00:00.000Z", updatedAt: "2026-11-27T10:00:00.000Z",
		queries: { englishQuery: "migraine CGRP", turkishDirect: "migren CGRP", turkishSynonym: null, extraEnglishQueries: [] },
		channelStats: [{ channel: "openalex", status: "ok", returned: 2, detail: "" }],
		queryLog: [], rawCount: 2, duplicates: 0, records: [r1, r2],
	};
}

async function preparePublishableRun(workspace: string, workflow: "literatur" | "derinarastir", topic: string) {
	const run = createRun({ workspace, workflow, mode: workflow === "literatur" ? "hizli" : null, topic });
	const slug = run.slug;
	if (workflow === "derinarastir") writeChannelReceipts(workspace, slug, run.runId);
	const inv = makeSampleInventory(slug);
	writeFileAtomicSync(join(workspace, `outputs/.drafts/${slug}-inventory.json`), JSON.stringify({ ...inv, records: [inv.records[0]!] }));

	const commit = async (stage: "plan" | "evidence" | "draft" | "verify" | "review", payload: Record<string, unknown>) => {
		const path = `outputs/.drafts/${slug}-${stage}-a1.proposed.json`;
		writeFileAtomicSync(join(workspace, path), JSON.stringify({ schemaVersion: 1, stage, attempt: 1, ...payload }));
		return submitStage({ workspace, slug, stage, attempt: 1, proposalPath: path, inputDigest: computeInputDigest(readRun(workspace, slug), stage, 1) });
	};

	await commit("plan", {});
	await commit("evidence", { ...(workflow === "derinarastir" ? { channelCoverage: CHANNEL_COVERAGE } : {}), markdown: "# Kanıt Özeti\n\nCGRP incelendi.\n" });

	const draftRel = `outputs/.drafts/${slug}-draft.md`;
	const draftMd = `# ${topic}\n\n## Bulgular\n\nCGRP antagonistleri migren günlerini azaltmıştır [1].\n\n## Kaynakça\n\n1. Yılmaz, A. ve ark. CGRP Antagonists Clinical Trial. Headache Journal, 2025. https://doi.org/10.1000/cgrp.clean\n`;
	writeFileAtomicSync(join(workspace, draftRel), draftMd);
	const afterDraft = await commit("draft", { markdownPath: draftRel });
	const draftHash = afterDraft.steps.at(-1)!.commitHash;

	let claimsValidated: string | undefined;
	if (workflow === "derinarastir") {
		const workspaceRoot = resolveWorkspaceRoot(workspace);
		const marker = "CGRP antagonistleri migren günlerini belirgin azaltmıştır.";
		const receipts: CapturedReceipt[] = Array.from({ length: 5 }, (_, i) => ({
			toolCallId: `tc-${i + 1}`,
			toolName: "fetch_content",
			capturedAt: "2026-11-27T10:05:00.000Z",
			url: i === 0 ? "https://example.org/cgrp-study-1" : `https://example.org/study-${i + 1}`,
			title: i === 0 ? "CGRP Antagonists Clinical Trial" : `Study ${i + 1}`,
			localLabel: null, scope: "full_text", complete: true, completenessEvidence: "tam metin",
			artifact: { kind: "text", text: `${"Bağlam metni. ".repeat(30)}${i === 0 ? marker : `Bulgu ${i + 1}.`}${" Yöntem detayı.".repeat(80)}` },
			raw: {},
		}));
		const mat = materializeSnapshots({ workspaceRoot, workspace, documentPath: draftRel, receipts });
		const bundleRes = handleBuildEvidenceBundle({
			workspaceRoot, workspace, documentPath: draftRel, receipts,
			evidenceJudgment: {
				schemaVersion: 1,
				claims: [{ id: "c1", text: "CGRP migren günlerini azaltır", critical: true }],
				evidence: [{ claimId: "c1", snapshotId: mat.snapshots[0]!.id, quotes: [marker], assessment: "assessed", verdict: "supports", rationale: "Birincil bulgu." }],
			},
		});
		assert.equal(bundleRes.ok, true, bundleRes.text);
		claimsValidated = (bundleRes.details.written as { validatedPath: string }).validatedPath;
	}

	await commit("verify", {
		candidateDigest: draftHash,
		markdown: draftRel,
		...(claimsValidated ? { claimsValidated } : {}),
		...(workflow === "literatur"
			? { synthesis: { schemaVersion: 1, title: topic, profile: "hizli", executiveSummary: ["Özet."], sections: [{ title: "Bulgular", blocks: [{ kind: "context", text: "CGRP incelendi." }] }] } }
			: {}),
	});
	writeFileAtomicSync(join(workspace, `outputs/.drafts/${slug}-verification.md`), "# Doğrulama\n\nÖlümcül sorun yok.\n");
	await commit("review", { candidateDigest: draftHash, findings: [] });
	return slug;
}

describe("wave 2 W2-C: research engine chain bridges", () => {
	it("handlePublishRun saves published sources to library by default, respects saveToLibrary: false opt-out, and triggers autoOnDeliver DOCX for /derinarastir", async () => {
		const wsDefault = makeTempWorkspace("katip-w2c-pub-");
		const wsOptOut = makeTempWorkspace("katip-w2c-optout-");
		try {
			const settingsPath = join(wsDefault, "settings.json");
			setConfiguredDocxExport(settingsPath, { format: "dergipark", autoOnDeliver: true, citationStyle: "apa", locale: "tr-TR", preflight: true });
			const slug = await preparePublishableRun(wsDefault, "derinarastir", "Migren Derin Rapor");
			const res = await handlePublishRun({ workspace: wsDefault, slug, settingsPath, appRoot: join(wsDefault, "nonexistent-app-root") });
			assert.equal(res.ok, true, res.text);
			assert.equal(res.details.librarySavedCount, 5);
			const lib = readReferenceLibrary(wsDefault);
			const cgrp = lib.entries.find((e) => e.doi === "10.1000/cgrp.clean");
			assert.ok(cgrp, "Envanterden zenginleştirilmiş CGRP kaydı kütüphanede olmalı");
			assert.equal(cgrp?.volume, "14");
			assert.equal(cgrp?.integrity, "clean");
			const docxWritten = (res.details.docxWritten as string[] | undefined) ?? [];
			const docxWarnings = (res.details.docxWarnings as string[] | undefined) ?? [];
			assert.ok(docxWritten.length > 0 || docxWarnings.length > 0, "autoOnDeliver DOCX /derinarastir için tetiklenmeliydi");

			const optSlug = await preparePublishableRun(wsOptOut, "literatur", "Migren Opt Out");
			const optSettings = join(wsOptOut, "settings.json");
			setConfiguredDocxExport(optSettings, { format: "off", autoOnDeliver: false });
			const optRes = await handlePublishRun({ workspace: wsOptOut, slug: optSlug, settingsPath: optSettings, saveToLibrary: false });
			assert.equal(optRes.ok, true, optRes.text);
			assert.equal("librarySavedCount" in optRes.details, false);
			assert.equal(existsSync(join(wsOptOut, DEFAULT_REFERENCE_LIBRARY_RELATIVE)), false);
		} finally {
			rmSync(wsDefault, { recursive: true, force: true });
			rmSync(wsOptOut, { recursive: true, force: true });
		}
	});

	it("handleQuickScanPublish saves to library by default (opt-out), honors saveToLibrary: false, and delegates next-step options to KATIP UI", () => {
		const ws = makeTempWorkspace("katip-w2c-qs-");
		try {
			const slug = "qs-zincir";
			const workspaceRoot = resolveWorkspaceRoot(ws);
			writeFileAtomicSync(join(ws, `outputs/.drafts/${slug}-inventory.json`), JSON.stringify(makeSampleInventory(slug)));
			const judgment = {
				schemaVersion: 1, title: "Migren Hızlı Tarama", question: "CGRP etkili midir?",
				scores: [{ recordId: "R1", relevance: 92, reason: "Doğrudan ilgili" }, { recordId: "R2", relevance: 90, reason: "Geri çekilmiş" }],
				summaries: [{ recordId: "R1", summary: "Klinik çalışmada belirgin iyileşme bildirilmiştir." }],
				takeaways: [{ text: "CGRP etkilidir.", recordIds: ["R1"] }], limitations: [],
			};

			const optOut = handleQuickScanPublish({ workspaceRoot, workspace: ws, slug, judgment, saveToLibrary: false });
			assert.equal(optOut.ok, true, optOut.text);
			assert.equal("librarySavedCount" in optOut.details, false);
			assert.equal(existsSync(join(ws, DEFAULT_REFERENCE_LIBRARY_RELATIVE)), false);
			assert.match(optOut.text, /KATIP arayüzü bunları otomatik gösterir/);

			const defaultOn = handleQuickScanPublish({ workspaceRoot, workspace: ws, slug, judgment });
			assert.equal(defaultOn.ok, true, defaultOn.text);
			assert.equal(defaultOn.details.librarySavedCount, 1);
			const lib = readReferenceLibrary(ws);
			assert.equal(lib.entries.length, 1);
			assert.equal(lib.entries[0]?.doi, "10.1000/cgrp.clean");
			assert.equal(lib.entries[0]?.integrity, "clean");
		} finally {
			rmSync(ws, { recursive: true, force: true });
		}
	});

	it("handleBuildEvidenceBundle enriches sources from inventory so retracted integrity is never masked as unknown and locateQuote delegates cleanly", () => {
		const ws = makeTempWorkspace("katip-w2c-ev-");
		try {
			const slug = "retract-test";
			const workspaceRoot = resolveWorkspaceRoot(ws);
			writeFileAtomicSync(join(ws, `outputs/.drafts/${slug}-inventory.json`), JSON.stringify(makeSampleInventory(slug)));
			const docPath = `outputs/.drafts/${slug}-draft.md`;
			writeFileAtomicSync(join(ws, docPath), "# Taslak\n\nGeri çekilmiş çalışma iddiası.\n");

			const exactQuote = "Bu geri çekilmiş çalışmada ağrı skoru %40 düşmüştür.";
			const receipt: CapturedReceipt = {
				toolCallId: "tc-ret", toolName: "fetch_content", capturedAt: "2026-11-27T10:05:00.000Z",
				url: "https://example.org/retracted-study", title: "Retracted Migraine Intervention",
				localLabel: null, scope: "full_text", complete: true, completenessEvidence: "tam metin",
				artifact: { kind: "text", text: `Giriş. ${exactQuote} Sonuç.` }, raw: {},
			};

			const mat = materializeSnapshots({ workspaceRoot, workspace: ws, documentPath: docPath, receipts: [receipt] });
			const snapId = mat.snapshots[0]!.id;
			const located = locateQuote({ workspaceRoot, documentPath: docPath, snapshotId: snapId, quote: exactQuote });
			assert.equal(located.error, undefined);
			assert.equal((located.locator?.locator as { kind: string }).kind, "text");

			const retRes = handleBuildEvidenceBundle({
				workspaceRoot, workspace: ws, documentPath: docPath, receipts: [receipt],
				evidenceJudgment: {
					schemaVersion: 1,
					claims: [{ id: "c1", text: "Ağrı skoru düştü", critical: true }],
					evidence: [{ claimId: "c1", snapshotId: snapId, assessment: "assessed", verdict: "supports", quotes: [exactQuote], rationale: "Destekliyor" }],
				},
			});
			assert.equal(retRes.ok, false);
			assert.match(retRes.text, /E_RETRACTED_SUPPORT/);
			const proposal = JSON.parse(readFileSync(join(ws, `${docPath}.claims.proposed.json`), "utf8")) as { sources: Array<{ integrity: string; doi?: string }> };
			assert.equal(proposal.sources[0]?.integrity, "retracted");
			assert.equal(proposal.sources[0]?.doi, "10.1000/cgrp.retracted");
			const enriched = retRes.details.enrichedSources as Array<{ volume?: string; issue?: string; pages?: string; integrity?: string }>;
			assert.equal(enriched[0]?.volume, "3");
			assert.equal(enriched[0]?.issue, "1");
			assert.equal(enriched[0]?.pages, "1-9");
			assert.equal(enriched[0]?.integrity, "retracted");
		} finally {
			rmSync(ws, { recursive: true, force: true });
		}
	});

	it("detectSeedInventory finds inventory or scrape seed files and buildResearchDirective surfaces handover note", () => {
		const ws = makeTempWorkspace("katip-w2c-seed-");
		try {
			const slug = "diyabet-tohum";
			assert.equal(detectSeedInventory(ws, slug), null);

			writeFileSync(join(ws, `outputs/${slug}-scrape.json`), JSON.stringify([{ id: "a1", title: "Study 1" }, { id: "a2", title: "Study 2" }]), "utf8");
			assert.deepEqual(detectSeedInventory(ws, slug), { path: `outputs/${slug}-scrape.json`, kind: "scrape", recordCount: 2 });
			const dirScrape = buildResearchDirective(
				{ slug, workflow: "derinarastir", mode: null, attempt: 1, stage: "plan", next: "plan", statePath: `outputs/.plans/${slug}.state.json` },
				{ cwd: ws },
			);
			assert.match(dirScrape, /Tohum envanter tespit edildi: `outputs\/diyabet-tohum-scrape\.json` \(2 kayıt\)/);

			writeFileAtomicSync(join(ws, `outputs/.drafts/${slug}-inventory.json`), JSON.stringify(makeSampleInventory(slug)));
			const invSeed = detectSeedInventory(ws, slug);
			assert.deepEqual(invSeed, { path: `outputs/.drafts/${slug}-inventory.json`, kind: "inventory", recordCount: 2 });
			const dirInv = buildResearchDirective(
				{ slug, workflow: "literatur", mode: "sistemli", attempt: 1, stage: "plan", next: "plan", statePath: `outputs/.plans/${slug}.state.json` },
				{ seedInventory: invSeed },
			);
			assert.match(dirInv, /Tohum envanter tespit edildi: `outputs\/\.drafts\/diyabet-tohum-inventory\.json` \(2 kayıt\)/);
		} finally {
			rmSync(ws, { recursive: true, force: true });
		}
	});
});
