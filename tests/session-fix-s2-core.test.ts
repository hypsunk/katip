import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
	buildEvidenceBundleProposal,
	locateQuoteInArtifact,
} from "../scripts/lib/research/bundle-builder.mjs";
import { checkDocumentConsistency } from "../scripts/lib/research/consistency-check.mjs";
import { validateEvidenceBundleSync } from "../scripts/lib/research/evidence.mjs";
import {
	enrichSourcesFromInventory,
	extractArxivIdFromUrl,
	extractDoiFromUrl,
	type ResearchInventory,
} from "../scripts/lib/research/inventory.mjs";
import { normalizeEnumFields } from "../scripts/lib/research/normalize-json.mjs";
import {
	buildPublicationFiles,
	publishRun,
	resolveScopedPublicationSources,
} from "../scripts/lib/research/publication.mjs";
import {
	buildCitationMap,
	renderResearchReport,
	validateSynthesis,
} from "../scripts/lib/research/render.mjs";
import {
	computeInputDigest,
	createRun,
	lastStepFor,
	readRun,
	reviseCandidate,
	submitStage,
} from "../scripts/lib/research/store.mjs";
import {
	validateResearchSynthesis,
	validateReviewReport,
} from "../scripts/lib/research/synthesis-schema.mjs";
import { ResearchError, sha256, writeFileAtomicSync } from "../scripts/lib/research/workspace.mjs";

function makeInventory(records: Array<Record<string, unknown>>): ResearchInventory {
	return {
		schemaVersion: 1,
		slug: "test-slug",
		topic: "Test topic",
		createdAt: "2026-11-28T10:00:00Z",
		updatedAt: "2026-11-28T10:00:00Z",
		queries: { englishQuery: "q", turkishDirect: "q", turkishSynonym: null, extraEnglishQueries: [] },
		channelStats: [{ channel: "openalex", status: "ok", returned: records.length, detail: "" }],
		queryLog: [],
		rawCount: records.length,
		duplicates: 0,
		records: records as never,
	};
}

function makeWorkspace(prefix: string): string {
	const root = mkdtempSync(join(tmpdir(), prefix));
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

describe("session-fix s2-core: Task 1 — inventory URL ID extraction, scoped dedupe & citation deduplication", () => {
	it("extracts DOI and arXiv IDs from publisher/arXiv HTML/PDF URLs and copies recordId + clean integrity in enrichSourcesFromInventory", () => {
		assert.equal(extractArxivIdFromUrl("https://arxiv.org/html/2511.12224v1"), "2511.12224");
		assert.equal(extractArxivIdFromUrl("https://arxiv.org/pdf/2506.01234v2.pdf?download=1"), "2506.01234");
		assert.equal(extractArxivIdFromUrl("https://arxiv.org/abs/cs/0102003"), "cs/0102003");
		assert.equal(extractDoiFromUrl("https://doi.org/10.1145/3650212.3680323"), "10.1145/3650212.3680323");
		assert.equal(extractDoiFromUrl("https://dl.acm.org/doi/abs/10.1145/3650212.3680323"), "10.1145/3650212.3680323");
		assert.equal(extractDoiFromUrl("https://onlinelibrary.wiley.com/doi/full/10.1002/abc.123?foo=1"), "10.1002/abc.123");
		assert.equal(extractDoiFromUrl("https://www.tandfonline.com/doi/pdf/10.1080/1234.5678"), "10.1080/1234.5678");
		assert.equal(extractDoiFromUrl("https://link.springer.com/article/10.1007/s10994-024-06512-3"), "10.1007/s10994-024-06512-3");

		const inventory = makeInventory([
			{
				recordId: "R32",
				title: "RulePilot: Generating Detection Rules with Feedback Loops",
				authors: ["Alice Kim", "Bob Lee"],
				year: 2025,
				venue: "arXiv",
				doi: "10.48550/arxiv.2511.12224",
				arxivId: "2511.12224",
				url: "https://doi.org/10.48550/arxiv.2511.12224",
				doiUrl: "https://doi.org/10.48550/arxiv.2511.12224",
				integrity: "clean",
			},
			{
				recordId: "R14",
				title: "GRIDAI: Adaptive Threat Detection",
				authors: ["Carol Chen"],
				year: 2024,
				venue: "ACM CCS",
				doi: "10.1145/3650212.3680323",
				arxivId: null,
				url: "https://doi.org/10.1145/3650212.3680323",
				doiUrl: "https://doi.org/10.1145/3650212.3680323",
				integrity: "clean",
			},
		]);

		const receipts = [
			{
				id: "s-654ae9a2f4ba",
				title: "Generating Detection Rules with Feedback Loops", // HTML <title> dropped "RulePilot: "
				url: "https://arxiv.org/html/2511.12224v1",
				integrity: "unknown",
			},
			{
				id: "s-998877665544",
				title: "ACM Digital Library", // Generic page title, publisher DOI URL
				url: "https://dl.acm.org/doi/pdf/10.1145/3650212.3680323?download=true",
				integrity: "unknown",
			},
		];

		const enriched = enrichSourcesFromInventory(receipts, inventory);
		assert.equal(enriched[0]?.recordId, "R32");
		assert.equal(enriched[0]?.arxivId, "2511.12224");
		assert.equal(enriched[0]?.doi, "10.48550/arxiv.2511.12224");
		assert.equal(enriched[0]?.integrity, "clean");
		assert.deepEqual(enriched[0]?.authors, ["Alice Kim", "Bob Lee"]);

		assert.equal(enriched[1]?.recordId, "R14");
		assert.equal(enriched[1]?.doi, "10.1145/3650212.3680323");
		assert.equal(enriched[1]?.integrity, "clean");
		assert.equal(enriched[1]?.venue, "ACM CCS");
	});

	it("resolveScopedPublicationSources deduplicates s-... bundle sources against R... inventory records with aliases and eliminates double-numbered citations", () => {
		const inventory = makeInventory([
			{
				recordId: "R2",
				title: "RulePilot: Automated Sigma Generation",
				authors: ["Kim, A."],
				year: 2025,
				venue: "arXiv",
				doi: "10.48550/arxiv.2511.12224",
				arxivId: "2511.12224",
				url: "https://doi.org/10.48550/arxiv.2511.12224",
				doiUrl: "https://doi.org/10.48550/arxiv.2511.12224",
				integrity: "clean",
			},
			{
				recordId: "R4",
				title: "GRIDAI Feedback Optimization",
				authors: ["Chen, C."],
				year: 2025,
				venue: "IEEE S&P",
				doi: "10.1109/sp.2025.00012",
				arxivId: null,
				url: "https://doi.org/10.1109/sp.2025.00012",
				doiUrl: "https://doi.org/10.1109/sp.2025.00012",
				integrity: "clean",
			},
			{
				recordId: "R7",
				title: "CTI-REALM Benchmark Study",
				authors: ["Patel, R."],
				year: 2025,
				venue: "NDSS",
				doi: null,
				arxivId: null,
				url: "https://example.org/cti-realm/",
				doiUrl: null,
				integrity: "clean",
			},
			{
				recordId: "R99",
				title: "Uncited Background Paper",
				authors: ["Other, X."],
				year: 2020,
				venue: "Old Journal",
				doi: "10.1000/old.99",
				arxivId: null,
				url: "https://doi.org/10.1000/old.99",
				doiUrl: "https://doi.org/10.1000/old.99",
				integrity: "clean",
			},
		]);

		const resolvedBundle = {
			schemaVersion: 1 as const,
			documentDigest: `sha256:${"a".repeat(64)}`,
			sources: [
				{ id: "s-rulepilot", title: "Automated Sigma Generation", url: "https://arxiv.org/html/2511.12224v1", integrity: "unknown" as const, integrityEvidenceRef: null },
				{ id: "s-gridai", title: "GRIDAI Feedback Optimization", url: "https://ieeexplore.ieee.org/doi/abs/10.1109/sp.2025.00012", integrity: "unknown" as const, integrityEvidenceRef: null },
				{ id: "s-ctirealm", title: "CTI-REALM Benchmark Study", url: "http://www.example.org/cti-realm", integrity: "unknown" as const, integrityEvidenceRef: null },
				{ id: "s-webonly", title: "Independent Web Report", url: "https://blog.example.org/post", integrity: "unknown" as const, integrityEvidenceRef: null },
			],
			snapshots: [],
			passages: [],
			claims: [
				{ id: "c1", text: "RulePilot achieves 95% F1", critical: true },
				{ id: "c2", text: "GRIDAI and RulePilot both improve precision", critical: true },
				{ id: "c3", text: "CTI-REALM shows seeded context closes 33% gap", critical: false },
				{ id: "c4", text: "Web report offers independent evidence", critical: false },
			],
			assessments: [
				{ id: "a1", claimId: "c1", sourceId: "s-rulepilot", snapshotId: "n1", assessment: "assessed" as const, verdict: "supports" as const, scope: "full_text" as const, rationale: "ok", passageRefs: ["p1"], assessedCoverage: 1, assessor: { kind: "agent" as const, id: "v" } },
				{ id: "a2", claimId: "c2", sourceId: "s-rulepilot", snapshotId: "n1", assessment: "assessed" as const, verdict: "supports" as const, scope: "full_text" as const, rationale: "ok", passageRefs: ["p1"], assessedCoverage: 1, assessor: { kind: "agent" as const, id: "v" } },
				{ id: "a3", claimId: "c2", sourceId: "s-gridai", snapshotId: "n2", assessment: "assessed" as const, verdict: "supports" as const, scope: "full_text" as const, rationale: "ok", passageRefs: ["p2"], assessedCoverage: 1, assessor: { kind: "agent" as const, id: "v" } },
				{ id: "a4", claimId: "c3", sourceId: "s-ctirealm", snapshotId: "n3", assessment: "assessed" as const, verdict: "supports" as const, scope: "full_text" as const, rationale: "ok", passageRefs: ["p3"], assessedCoverage: 1, assessor: { kind: "agent" as const, id: "v" } },
				{ id: "a5", claimId: "c4", sourceId: "s-webonly", snapshotId: "n4", assessment: "assessed" as const, verdict: "supports" as const, scope: "full_text" as const, rationale: "ok", passageRefs: ["p4"], assessedCoverage: 1, assessor: { kind: "agent" as const, id: "v" } },
			],
		};

		const synthesis = {
			schemaVersion: 1 as const,
			title: "Geri Bildirim Mekanizmalı Tespit Kuralı Üretimi",
			sections: [
				{
					title: "Bulgular",
					blocks: [
						{ kind: "claim" as const, text: "RulePilot %95 F1 skoruna ulaşmaktadır [@R2].", claimIds: ["c1"] },
						{ kind: "claim" as const, text: "RulePilot ve GRIDAI doğruluğu artırmaktadır [@R2].", claimIds: ["c2"] },
						{ kind: "claim" as const, text: "CTI-REALM bağlam desteğinin farkın %33'ünü kapattığını gösterir [@R7].", claimIds: ["c3"] },
						{ kind: "claim" as const, text: "Bağımsız web raporu ek doğrulama sağlar.", claimIds: ["c4"] },
						{
							kind: "context" as const,
							table: {
								headers: ["Sistem", "Kaynak"],
								rows: [["RulePilot", "[@R2]"], ["GRIDAI", "[@R4]"]],
								artifactRefs: ["outputs/.drafts/snap.json"],
							},
						},
					],
				},
			],
		};

		const scoped = resolveScopedPublicationSources({ synthesis, evidence: null, resolvedBundle, inventory });
		// R2, R7, R4 (in synthesis appearance order) + s-webonly (unmatched extra). ZERO duplicates!
		assert.equal(scoped.length, 4);
		assert.deepEqual(scoped.map((s) => s.id), ["R2", "R7", "R4", "s-webonly"]);
		assert.deepEqual(scoped[0]?.aliases, ["s-rulepilot"]);
		assert.deepEqual(scoped[1]?.aliases, ["s-ctirealm"]);
		assert.deepEqual(scoped[2]?.aliases, ["s-gridai"]);

		// buildCitationMap resolves s-... aliases to the exact same 1-based numbers as R...
		const citeMap = buildCitationMap(resolvedBundle, scoped);
		assert.deepEqual([...(citeMap.get("c1")?.supports ?? [])], [1]);
		assert.deepEqual([...(citeMap.get("c2")?.supports ?? [])].sort(), [1, 3]);
		assert.deepEqual([...(citeMap.get("c3")?.supports ?? [])], [2]);
		assert.deepEqual([...(citeMap.get("c4")?.supports ?? [])], [4]);

		const rendered = renderResearchReport({
			slug: "feedback-rules",
			workflow: "literatur",
			mode: "hizli",
			synthesis,
			bundle: resolvedBundle,
			sources: scoped,
		});

		// No double-numbered citations like [1]. [1] or [1]. [5]!
		assert.match(rendered.final, /RulePilot %95 F1 skoruna ulaşmaktadır \[1\]\.\n/u);
		assert.doesNotMatch(rendered.final, /\[1\]\.\s*\[1\]/u);
		// c2 already cited [1] inline, so only missing [3] is appended!
		assert.match(rendered.final, /RulePilot ve GRIDAI doğruluğu artırmaktadır \[1\]\. \[3\]\n/u);
		// c3 already cited [2] inline, so no duplicate [2] appended
		assert.match(rendered.final, /CTI-REALM bağlam desteğinin farkın %33'ünü kapattığını gösterir \[2\]\.\n/u);
		// c4 had no inline citation, so [4] IS appended
		assert.match(rendered.final, /Bağımsız web raporu ek doğrulama sağlar\. \[4\]\n/u);
		// Table-only block rendered cleanly without crashing
		assert.match(rendered.final, /\| RulePilot \| \[1\] \|/u);
		assert.match(rendered.final, /\| GRIDAI \| \[3\] \|/u);
		// Kanıt durumu resolves aliased s-rulepilot to canonical title
		assert.match(rendered.final, /\| `c1` \| supports \| RulePilot: Automated Sigma Generation \| p1 \|/u);
		// Bibliography has exactly 4 entries, no #5 duplicate
		const bibSection = rendered.final.split("## Kaynakça")[1]?.split("## Program kontrolü")[0] ?? "";
		const bibLines = bibSection.trim().split("\n").filter((l) => /^\d+\.\s/u.test(l));
		assert.equal(bibLines.length, 4);
		assert.doesNotMatch(bibSection, /Uncited Background Paper/u);

		const consistency = checkDocumentConsistency(rendered.final);
		assert.equal(consistency.ok, true);
		assert.deepEqual(consistency.stats.unresolvedCitekeys, []);
		assert.deepEqual(consistency.stats.orphanReferences, []);
	});
});

describe("session-fix s2-core: Task 2 — store.mjs verify candidateDigest auto-bind & early E_VERIFICATION_STALE", () => {
	const minimalSynthesis = {
		schemaVersion: 1 as const,
		title: "Test Sentezi",
		sections: [{ title: "Bulgular", blocks: [{ kind: "context" as const, text: "İçerik özeti." }] }],
	};

	it("auto-binds omitted candidateDigest to draftStep.commitHash during verify commit and allows publishRun without E_VERIFICATION_STALE", async (t) => {
		const workspace = makeWorkspace("katip-s2-verify-auto-");
		t.after(() => rmSync(workspace, { recursive: true, force: true }));

		const run = createRun({ workspace, workflow: "literatur", mode: "hizli", topic: "Otomatik candidateDigest testi" });
		await commitStage(workspace, run.slug, "plan", 1);
		await commitStage(workspace, run.slug, "evidence", 1);
		const afterDraft = await commitStage(workspace, run.slug, "draft", 1, { synthesis: minimalSynthesis });
		const draftHash = lastStepFor(afterDraft, "draft")!.commitHash;

		// Submit verify WITHOUT candidateDigest
		const afterVerify = await commitStage(workspace, run.slug, "verify", 1, { synthesis: minimalSynthesis });
		const verifyStep = lastStepFor(afterVerify, "verify")!;
		const committedVerify = JSON.parse(readFileSync(join(workspace, verifyStep.commitPath), "utf8")) as { candidateDigest?: string };
		assert.equal(committedVerify.candidateDigest, draftHash);

		// Idempotent re-submit with the same omitted-digest proposal succeeds
		await submitStage({
			workspace,
			slug: run.slug,
			stage: "verify",
			attempt: 1,
			proposalPath: `outputs/.drafts/${run.slug}-verify-a1.proposed.json`,
			inputDigest: verifyStep.inputDigest,
		});

		await commitStage(workspace, run.slug, "review", 1, {
			candidateDigest: draftHash,
			findings: [],
			review: { schemaVersion: 1, candidateDigest: draftHash, summary: "Tamam.", findings: [], decision: "Onay" },
		});
		const files = buildPublicationFiles(workspace, run.slug);
		const pub = await publishRun({ workspace, slug: run.slug, files });
		assert.equal(pub.ok, true);
	});

	it("fails immediately at verify commit with E_VERIFICATION_STALE when explicit candidateDigest mismatches draftStep.commitHash", async (t) => {
		const workspace = makeWorkspace("katip-s2-verify-stale-");
		t.after(() => rmSync(workspace, { recursive: true, force: true }));

		const run = createRun({ workspace, workflow: "literatur", mode: "hizli", topic: "Erken bayat doğrulama testi" });
		await commitStage(workspace, run.slug, "plan", 1);
		await commitStage(workspace, run.slug, "evidence", 1);
		const afterDraft = await commitStage(workspace, run.slug, "draft", 1, { synthesis: minimalSynthesis });
		const draft1Hash = lastStepFor(afterDraft, "draft")!.commitHash;
		const wrongDigest = `sha256:${"9".repeat(64)}`;

		await assert.rejects(
			commitStage(workspace, run.slug, "verify", 1, { candidateDigest: wrongDigest, synthesis: minimalSynthesis }),
			(error: unknown) => {
				assert.ok(error instanceof ResearchError);
				assert.equal(error.code, "E_VERIFICATION_STALE");
				assert.ok(error.message.includes(draft1Hash));
				assert.ok(error.message.includes(wrongDigest));
				return true;
			},
		);

		// Verify succeeds cleanly, then revise to attempt 2; stale draft1Hash is rejected at verify-a2, while omitted auto-binds to draft2Hash
		const afterV1 = await commitStage(workspace, run.slug, "verify", 1, { synthesis: minimalSynthesis });
		await reviseCandidate({ workspace, slug: run.slug, verifyDigest: lastStepFor(afterV1, "verify")!.commitHash, reason: "Revize" });
		const afterD2 = await commitStage(workspace, run.slug, "draft", 2, { synthesis: { ...minimalSynthesis, title: "Sürüm 2" } });
		const draft2Hash = lastStepFor(afterD2, "draft")!.commitHash;
		assert.notEqual(draft2Hash, draft1Hash);

		await assert.rejects(
			commitStage(workspace, run.slug, "verify", 2, { candidateDigest: draft1Hash, synthesis: minimalSynthesis }),
			(error: unknown) => error instanceof ResearchError && error.code === "E_VERIFICATION_STALE",
		);
		const afterV2 = await commitStage(workspace, run.slug, "verify", 2, { synthesis: minimalSynthesis });
		const v2Committed = JSON.parse(readFileSync(join(workspace, lastStepFor(afterV2, "verify")!.commitPath), "utf8")) as { candidateDigest?: string };
		assert.equal(v2Committed.candidateDigest, draft2Hash);
	});
});

describe("session-fix s2-core: Task 3 — null stripping on optional fields & table-only synthesis blocks", () => {
	it("strips JSON null on optional synthesis/review fields while preserving null in default normalizeEnumFields", () => {
		// Default normalizeEnumFields preserves JSON null (needed by verdict: null in bundle-builder)
		const kept = normalizeEnumFields({ assessment: "unassessable", verdict: null, note: "null" }, {}, { stripNullStrings: true });
		assert.deepEqual(kept, { assessment: "unassessable", verdict: null });

		// stripNullFields: true removes JSON null except preserveNullKeys
		const stripped = normalizeEnumFields(
			{ verdict: null, claimIds: null, notes: null },
			{},
			{ stripNullFields: true, preserveNullKeys: ["verdict"] },
		);
		assert.deepEqual(stripped, { verdict: null });

		const syn = validateResearchSynthesis({
			schemaVersion: 1,
			title: "Null Alanlı Sentez",
			subtitle: null,
			notes: null,
			includedRecordIds: null,
			citedRecordIds: null,
			sections: [
				{
					title: "Bağlam ve Tablo",
					blocks: [
						{ kind: "context", text: "Bağlam paragrafı.", claimIds: null, table: null },
						{ kind: "limitation", text: "Kısıt paragrafı.", claimIds: null },
						{
							kind: "context",
							claimIds: null,
							table: { headers: ["A", "B"], rows: [["1", "2"]], artifactRefs: ["outputs/.drafts/a.json"] },
						},
					],
				},
			],
		});
		assert.equal(syn.ok, true, syn.ok ? "" : syn.feedback);
		if (syn.ok) {
			assert.equal("claimIds" in syn.value.sections[0]!.blocks[0]!, false);
			assert.equal(syn.value.sections[0]!.blocks[2]!.text, undefined);
		}

		// Block with neither text nor valid table is rejected by both validateResearchSynthesis & validateSynthesis
		const emptyBlock = {
			schemaVersion: 1 as const,
			title: "Eksik Blok",
			sections: [{ title: "S1", blocks: [{ kind: "context" as const }] }],
		};
		const badSyn = validateResearchSynthesis(emptyBlock);
		assert.equal(badSyn.ok, false);
		assert.equal(validateSynthesis(emptyBlock).ok, false);

		// Review report strips null optional fields
		const rev = validateReviewReport({
			summary: "Özet",
			findings: [{ id: "F1", severity: "minor", section: null, quote: null, reason: "Küçük yazım", fix: null }],
			decision: "Onay",
			candidateDigest: null,
		});
		assert.equal(rev.ok, true, rev.ok ? "" : rev.feedback);
	});
});

describe("session-fix s2-core: Task 4 — LaTeX/Markdown quote escape snapping & s-/n- mixup auto-resolution", () => {
	it("snaps unescaped quotes across Markdown/LaTeX backslash escapes (33\\\\%, 33\\%, \\_) with exact canonical offsets passing validateEvidenceBundleSync", (t) => {
		const workspace = makeWorkspace("katip-s2-escape-");
		t.after(() => rmSync(workspace, { recursive: true, force: true }));

		const rawSnapshotText = [
			"Intro context before finding.",
			"A memory augmentation study shows that seeded context can close 33\\\\% of the performance gap between smaller and larger models.",
			"Secondary metric foo\\_bar \\& \\{alpha\\} \\#1 cost \\$50 at 12\\% error.",
		].join(" ");
		const artifact = { kind: "text", text: rawSnapshotText };

		const hit1 = locateQuoteInArtifact(
			artifact,
			"a memory augmentation study shows that seeded context can close 33% of the performance gap between smaller and larger models".replace(/^a/, "A"),
			{ allowNormalizedSnap: true },
		);
		assert.equal(hit1.ok, true, hit1.ok ? "" : hit1.reason);
		if (hit1.ok) {
			assert.equal(hit1.normalizedMatch, true);
			assert.equal(
				rawSnapshotText.slice(hit1.locator.start, hit1.locator.end),
				"A memory augmentation study shows that seeded context can close 33\\\\% of the performance gap between smaller and larger models",
			);
			assert.equal(hit1.quoteHash, sha256(hit1.canonicalQuote!));
		}

		const hit2 = locateQuoteInArtifact(artifact, "foo_bar & {alpha} #1 cost $50 at 12% error", { allowNormalizedSnap: true });
		assert.equal(hit2.ok, true, hit2.ok ? "" : hit2.reason);
		if (hit2.ok) {
			assert.equal(
				rawSnapshotText.slice(hit2.locator.start, hit2.locator.end),
				"foo\\_bar \\& \\{alpha\\} \\#1 cost \\$50 at 12\\% error",
			);
		}

		// End-to-end buildEvidenceBundleProposal + strict validateEvidenceBundleSync + s- -> n- prefix swap auto-resolve
		const docPath = "outputs/.drafts/esc-doc.md";
		writeFileAtomicSync(join(workspace, docPath), "# Test\n\nBulgu [1].\n");
		const artPath = `${docPath}.sources/cti.json`;
		const artRaw = JSON.stringify(artifact);
		writeFileAtomicSync(join(workspace, artPath), artRaw);

		const sources = [{ id: "s-real00001111", url: "https://arxiv.org/html/2511.12224v1", title: "CTI-REALM", integrity: "unknown" as const, integrityEvidenceRef: null }];
		const snapshots = [
			{
				id: "n-336d5d106340",
				sourceId: "s-real00001111",
				origin: "tool_output" as const,
				scope: "full_text" as const,
				capturedAt: "2026-11-28T10:00:00Z",
				artifactPath: artPath,
				contentHash: sha256(artRaw),
				complete: true,
				completenessEvidence: "test",
				toolCallId: "tc-1",
			},
		];

		// Model omitted snapshotId and passed s-336d5d106340 (swapped n- -> s-) + unescaped 33% quote
		const built = buildEvidenceBundleProposal({
			workspace,
			documentPath: docPath,
			materialized: { sources, snapshots },
			judgment: {
				schemaVersion: 1,
				claims: [{ id: "c1", text: "Seeded context closes 33% gap", critical: true }],
				evidence: [
					{
						claimId: "c1",
						sourceId: "s-336d5d106340",
						quotes: ["seeded context can close 33% of the performance gap"],
						assessment: "assessed",
						verdict: "supports",
						rationale: "Direct finding from snapshot.",
					},
				],
			},
		});
		assert.equal(built.ok, true, built.ok ? "" : built.feedback);
		if (built.ok) {
			assert.equal(built.proposal.assessments[0]?.snapshotId, "n-336d5d106340");
			assert.equal(built.proposal.assessments[0]?.sourceId, "s-real00001111");
			const validated = validateEvidenceBundleSync({ workspace, documentPath: docPath, proposalPath: built.proposalPath });
			assert.deepEqual(validated.diagnostics, []);
		}

		// Unresolved snapshotId includes available snapshotIds (up to 15) in error feedback
		const manySnapshots = Array.from({ length: 18 }, (_, i) => ({
			...snapshots[0]!,
			id: `n-snap${String(i + 1).padStart(2, "0")}`,
		}));
		const unresolved = buildEvidenceBundleProposal({
			workspace,
			documentPath: docPath,
			materialized: { sources, snapshots: manySnapshots },
			judgment: {
				schemaVersion: 1,
				claims: [{ id: "c1", text: "Claim", critical: false }],
				evidence: [{ claimId: "c1", snapshotId: "n-nonexistent", assessment: "unassessable", verdict: null, rationale: "missing" }],
			},
		});
		assert.equal(unresolved.ok, false);
		if (!unresolved.ok) {
			assert.match(unresolved.feedback, /n-snap01/);
			assert.match(unresolved.feedback, /n-snap15/);
			assert.doesNotMatch(unresolved.feedback, /n-snap16/);
			assert.match(unresolved.feedback, /\+3 daha/);
		}

		// Explicit snapshotId + wrong sourceId still fails strictly
		const mismatched = buildEvidenceBundleProposal({
			workspace,
			documentPath: docPath,
			materialized: { sources, snapshots },
			judgment: {
				schemaVersion: 1,
				claims: [{ id: "c1", text: "Claim", critical: false }],
				evidence: [{ claimId: "c1", snapshotId: "n-336d5d106340", sourceId: "s-wrong", assessment: "unassessable", verdict: null, rationale: "mismatch" }],
			},
		});
		assert.equal(mismatched.ok, false);
		if (!mismatched.ok) assert.match(mismatched.feedback, /uyuşmuyor/);
	});
});
