import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
	ResearchError,
	beforeStage,
	buildPublicationFiles,
	createRun,
	enrichSourcesFromInventory,
	getProfile,
	normalizeResearchSlug,
	publishRun,
	readChannelReceipts,
	readRun,
	recordChannelReceipt,
	renderProvenance,
	renderQuickScanReport,
	renderResearchReport,
	renderScrapeOutputs,
	sha256,
	submitStage,
	summarizeChannelReceipts,
	validateChecklist,
	validateEvidenceBundleSync,
	validateGradeRow,
	validateQualityAssessment,
	validateResearchSynthesis,
	writeEvidenceArtifacts,
	type CanonicalRecord,
	type ChannelStat,
	type QuickScanJudgment,
	type ResearchInventory,
	type ScrapeRecord,
} from "../scripts/lib/research/index.mjs";
import * as publicationLib from "../scripts/lib/research/publication.mjs";
import { resolveSystematicPrisma, validateSystematicEvidenceProposal } from "../scripts/lib/research/systematic-gates.mjs";
import { sanitizeHomePath } from "../scripts/lib/research/render-scrape.mjs";
import {
	detectFullTextRecordIds,
	reconcileQuickScanFullTextClaims,
} from "../extensions/research-tools/engine/research-quickscan-publish.js";
import {
	summarizeAccessChannelStats,
	updateReconcileChannelStats,
} from "../extensions/research-tools/engine/batch-reconcile-abstracts.js";
import { reconcileWaveA, reconcileWaveB } from "../extensions/research-tools/engine/batch-reconcile-access.js";
import { resolveDiscoveryChannelPlan } from "../extensions/research-tools/engine/batch-discovery-routing.js";
import { filterRowsByYear, registerBatchDiscoveryTool, runBatchDiscovery } from "../extensions/research-tools/engine/batch-discovery.js";
import { filterScrapeRecordsByYear } from "../extensions/research-tools/engine/batch-scrape-discovery.js";
import { dedupeScrapeRecords } from "../extensions/research-tools/engine/batch-doi-enrich.js";
import { SKELETON_HINTS, appendSchemaHint } from "../extensions/research-tools/engine/research-engine-schemas.js";
import { handlePublishRun, normalizeSlug } from "../extensions/research-tools/engine/research-stage-tool.js";
import { handleRenderReport } from "../extensions/research-tools/engine/research-report-tool.js";
import type { CapturedReceipt } from "../extensions/research-tools/engine/research-bundle-tool.js";

const { mergeLiveChannelStats } = publicationLib;

function makeTmpWorkspace(prefix = "katip-deep-audit-"): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

function makeRecord(overrides: Partial<CanonicalRecord> & { recordId: string; title: string }): CanonicalRecord {
	return {
		recordId: overrides.recordId,
		title: overrides.title,
		authors: overrides.authors ?? ["Alice Smith"],
		year: overrides.year ?? 2024,
		venue: overrides.venue ?? "Journal of Testing",
		doi: overrides.doi ?? null,
		doiUrl: overrides.doiUrl ?? (overrides.doi ? `https://doi.org/${overrides.doi}` : null),
		arxivId: overrides.arxivId ?? null,
		pmid: overrides.pmid ?? null,
		pmcid: overrides.pmcid ?? null,
		url: overrides.url ?? null,
		openAccessPdf: overrides.openAccessPdf ?? null,
		scidbPdf: overrides.scidbPdf ?? null,
		abstract: overrides.abstract ?? "Sample study abstract.",
		sources: overrides.sources ?? ["openalex"],
		integrity: overrides.integrity ?? "clean",
		integrityNotices: overrides.integrityNotices ?? [],
		preprintOfDoi: overrides.preprintOfDoi ?? null,
		publishedVersionDoi: overrides.publishedVersionDoi ?? null,
		isPreprint: overrides.isPreprint ?? false,
		doiResolution: overrides.doiResolution ?? "existing",
		arxivDoiStatus: overrides.arxivDoiStatus ?? "n/a",
		scidbStatus: overrides.scidbStatus ?? "n/a",
		unpaywallStatus: overrides.unpaywallStatus ?? "n/a",
	} as CanonicalRecord;
}

function makeScrapeRecord(overrides: Partial<ScrapeRecord> & { title: string }): ScrapeRecord {
	return {
		title: overrides.title,
		authors: overrides.authors ?? [],
		year: overrides.year ?? null,
		venue: overrides.venue ?? null,
		doi: overrides.doi ?? null,
		doiUrl: overrides.doiUrl ?? null,
		arxivId: overrides.arxivId ?? null,
		pmid: overrides.pmid ?? null,
		pmcid: overrides.pmcid ?? null,
		oaStatus: overrides.oaStatus ?? null,
		abstract: overrides.abstract ?? null,
		url: overrides.url ?? null,
		sources: overrides.sources ?? ["openalex"],
		queryVariants: overrides.queryVariants ?? [],
		fullTextUrls: overrides.fullTextUrls ?? [],
		pdfUrls: overrides.pdfUrls ?? [],
		repositoryUrls: overrides.repositoryUrls ?? [],
		conflicts: overrides.conflicts ?? [],
	};
}

function makeValidGradeRow(reportId = "R1") {
	const na = { status: "not_applicable", reason: "Tek çalışma" };
	return {
		comparisonId: "C1",
		outcomeId: "O1",
		timepoint: "12w",
		certainty: "moderate",
		domains: {
			risk_of_bias: { status: "assessed", reason: "Düşük sapma riski", evidenceRefs: [reportId] },
			inconsistency: na,
			indirectness: na,
			imprecision: na,
			publication_bias: na,
			large_effect: na,
			dose_response: na,
			residual_confounding: na,
		},
		contributingReportIds: [reportId],
		evidenceDigest: "sha256:abc",
		assessor: { id: "researcher" },
	};
}

function seedEightChannelReceipts(workspace: string, slug: string, runId: string) {
	const channels = ["openalex", "crossref", "pubmed", "europepmc", "semanticscholar", "doaj", "arxiv", "integrity"];
	for (const ch of channels) {
		recordChannelReceipt({
			workspace,
			run: slug,
			runId,
			tool: "katip_science_database_search",
			source: ch,
			query: "battery state of health",
			results: 10,
			status: "ok",
			channels: [ch],
		});
	}
	recordChannelReceipt({
		workspace,
		run: slug,
		runId,
		tool: "web_search",
		source: "web_search",
		query: "battery state of health benchmark",
		results: 5,
		status: "ok",
		channels: ["web_search"],
	});
}

describe("Lane 3 Deep Engine Audit Fixes", () => {
	it("BUG-DEEP-01 & BUG-DEEP-05 & BUG-DEEP-09: systematic literatur publishes despite live web_search, batch enrichment, post-verify reviewer citations, and empty table.artifactRefs; legacy fallback works; library saves scoped records with added/updated/total", async (t) => {
		const ws = makeTmpWorkspace("katip-p0-");
		t.after(() => rmSync(ws, { recursive: true, force: true }));

		const created = createRun({
			workspace: ws,
			workflow: "literatur",
			mode: "sistemli",
			topic: "Lityum iyon batarya saglik durumu tahmini",
		});
		const slug = created.slug;
		const runId = created.runId;
		mkdirSync(join(ws, "outputs", ".drafts"), { recursive: true });
		mkdirSync(join(ws, "outputs", ".plans"), { recursive: true });
		writeFileSync(join(ws, "outputs", ".plans", `${slug}.md`), "# Plan\nProtokol planı.\n", "utf8");

		const snapshotRel = `outputs/.drafts/${slug}-cited.md.sources/r1.json`;
		const snapshotText = `Battery state of health RMSE reached 1.2 percent across cyclic aging tests. ${"Experimental discharge curves and electrochemical impedance features confirmed stable capacity fade estimation across temperatures. ".repeat(12)}`;
		const artifactJson = JSON.stringify({ kind: "text", text: snapshotText });
		mkdirSync(join(ws, "outputs", ".drafts", `${slug}-cited.md.sources`), { recursive: true });
		writeFileSync(join(ws, snapshotRel), artifactJson, "utf8");

		const inv: ResearchInventory = {
			schemaVersion: 1,
			slug,
			topic: created.topic,
			createdAt: created.createdAt,
			updatedAt: created.createdAt,
			rawCount: 25,
			duplicates: 5,
			queries: { englishQuery: "lithium ion battery state of health", turkishDirect: "batarya saglik durumu", turkishSynonym: null, extraEnglishQueries: [] },
			channelStats: [
				{ channel: "openalex", status: "ok", returned: 10, detail: "1 sorgu" },
				{ channel: "crossref", status: "ok", returned: 10, detail: "1 sorgu" },
				{ channel: "pubmed", status: "ok", returned: 10, detail: "1 sorgu" },
				{ channel: "europepmc", status: "ok", returned: 10, detail: "1 sorgu" },
				{ channel: "semanticscholar", status: "ok", returned: 10, detail: "1 sorgu" },
				{ channel: "doaj", status: "ok", returned: 10, detail: "1 sorgu" },
				{ channel: "arxiv", status: "ok", returned: 10, detail: "1 sorgu" },
				{ channel: "integrity", status: "ok", returned: 2, detail: "2 DOI denetlendi" },
				{ channel: "web_search", status: "n/a", returned: null, detail: "hızlı taramada kullanılmaz" },
				{ channel: "citations", status: "n/a", returned: null, detail: "çalıştırılmadı" },
			],
			queryLog: [{ stage: "keşif", source: "openalex", query: "battery state of health", status: "ok", returned: 10, used: 2, reason: "ana sorgu" }],
			records: [
				makeRecord({ recordId: "R1", title: "Included Battery SoH Paper", doi: "10.1000/bat.1", url: "https://example.org/bat-1", authors: ["Jane Doe"], year: 2024 }),
				makeRecord({ recordId: "R2", title: "Excluded Uncited Paper In Inventory", doi: "10.1000/bat.2", url: "https://example.org/bat-2", authors: ["John Roe"], year: 2023 }),
			],
		};
		writeFileSync(join(ws, "outputs", ".drafts", `${slug}-inventory.json`), JSON.stringify(inv, null, 2), "utf8");

		seedEightChannelReceipts(ws, slug, runId);
		// OpenAlex batch DOI enrichment (must NOT inflate openalex 10 -> 204)
		recordChannelReceipt({
			workspace: ws,
			run: slug,
			runId,
			tool: "katip_science_database_search",
			source: "openalex",
			query: "50 DOI (toplu üstveri/özet)",
			results: 48,
			status: "ok",
			channels: ["openalex"],
		});

		const planProposal = `outputs/.drafts/${slug}-plan-a1.proposed.json`;
		writeFileSync(join(ws, planProposal), JSON.stringify({ schemaVersion: 1, stage: "plan", attempt: 1, planPath: `outputs/.plans/${slug}.md`, researchQuestion: created.topic }), "utf8");
		await submitStage({
			workspace: ws,
			slug,
			stage: "plan",
			attempt: 1,
			proposalPath: planProposal,
			inputDigest: beforeStage({ workspace: ws, slug, stage: "plan", attempt: 1 }).inputDigest,
		});

		const quote = "Battery state of health RMSE reached 1.2 percent";
		const bundle = {
			schemaVersion: 1,
			sources: [{ id: "R1", title: "Included Battery SoH Paper", url: "https://example.org/bat-1", integrity: "clean", integrityEvidenceRef: "n0" }],
			snapshots: [
				{
					id: "n0",
					sourceId: "R1",
					origin: "tool_output",
					scope: "selected_passages",
					capturedAt: created.createdAt,
					artifactPath: snapshotRel,
					contentHash: sha256(artifactJson),
					complete: false,
					completenessEvidence: "bütünlük makbuzu",
					toolCallId: "tc0",
				},
				{
					id: "n1",
					sourceId: "R1",
					origin: "tool_output",
					scope: "full_text",
					capturedAt: created.createdAt,
					artifactPath: snapshotRel,
					contentHash: sha256(artifactJson),
					complete: true,
					completenessEvidence: "tam metin",
					toolCallId: "tc1",
				},
			],
			passages: [{ id: "p1", snapshotId: "n1", quote, quoteHash: sha256(quote), locator: { kind: "text", start: 0, end: quote.length } }],
			claims: [{ id: "c1", text: "Batarya sağlık durumu tahmininde RMSE %1,2 düzeyine ulaşmıştır.", critical: true }],
			assessments: [
				{
					id: "a1",
					claimId: "c1",
					sourceId: "R1",
					snapshotId: "n1",
					assessment: "assessed",
					verdict: "supports",
					scope: "full_text",
					rationale: "Birebir pasaj desteği.",
					passageRefs: ["p1"],
					assessedCoverage: 1,
					assessor: { kind: "agent", id: "verifier" },
				},
			],
		};
		const evidenceProposal = `outputs/.drafts/${slug}-evidence-a1.proposed.json`;
		writeFileSync(
			join(ws, evidenceProposal),
			JSON.stringify({
				schemaVersion: 1,
				stage: "evidence",
				attempt: 1,
				sources: bundle.sources,
				bundle,
				channelCoverage: [
					{ channel: "openalex", status: "ok", returned: 10 },
					{ channel: "crossref", status: "ok", returned: 10 },
					{ channel: "pubmed", status: "ok", returned: 10 },
					{ channel: "europepmc", status: "ok", returned: 10 },
					{ channel: "semanticscholar", status: "ok", returned: 10 },
					{ channel: "doaj", status: "ok", returned: 10 },
					{ channel: "arxiv", status: "ok", returned: 10 },
					{ channel: "integrity", status: "ok", returned: 2 },
					{ channel: "web_search", status: "ok", returned: 5 },
				],
				// PRISMA 2020 aliases (BUG-DEEP-08)
				prisma: {
					identified: 25,
					duplicates_removed: 5,
					screened: 20,
					excluded: 15,
					sought: 5,
					not_retrieved: 1,
					assessed: 4,
					excluded_with_reasons: 3,
					included_reports: 1,
					included_studies: 1,
				},
				quality: [{
					tool: "PROBAST",
					reportId: "R1",
					domains: [{ id: "D1", judgment: "low", rationale: "Yeterli örneklem", evidenceRefs: ["R1"] }],
					assessor: { id: "researcher" },
				}],
				grade: [makeValidGradeRow("R1")],
				checklists: [{
					standard: "PRISMA2020",
					itemId: "1",
					status: "met",
					artifactRefs: [`outputs/.plans/${slug}.md`],
					assessor: { id: "researcher" },
				}],
			}),
			"utf8",
		);
		await submitStage({
			workspace: ws,
			slug,
			stage: "evidence",
			attempt: 1,
			proposalPath: evidenceProposal,
			inputDigest: beforeStage({ workspace: ws, slug, stage: "evidence", attempt: 1 }).inputDigest,
		});

		// Synthesis with empty table.artifactRefs: [] (must be auto-normalized, not rejected!)
		const synthesis = {
			schemaVersion: 1,
			title: "Lityum İyon Batarya Sağlık Durumu Tahmini",
			executiveSummary: ["Model hata oranı düşüktür [@R1]."],
			includedRecordIds: ["R1"],
			citedRecordIds: ["R1"],
			sections: [
				{
					title: "Temel Bulgular",
					blocks: [
						{ kind: "claim", text: "Batarya sağlık durumu tahmininde RMSE %1,2 düzeyine ulaşmıştır [@R1].", claimIds: ["c1"] },
						{
							kind: "context",
							text: "Özet karşılaştırma tablosu [@R1].",
							table: {
								headers: ["Çalışma", "RMSE"],
								rows: [["[@R1]", "1,2%"]],
								artifactRefs: [],
							},
						},
					],
				},
			],
			evidenceGaps: ["Uzun dönem saha doğrulaması sınırlıdır."],
		};

		const renderOutcome = handleRenderReport({
			workspace: ws,
			workspaceRoot: ws,
			slug,
			synthesis,
			autoRevalidate: true,
		});
		assert.equal(renderOutcome.ok, true, renderOutcome.text);

		const verifyProposalPath = `outputs/.drafts/${slug}-verify-a1.proposed.json`;
		const verifyProposal = JSON.parse(readFileSync(join(ws, verifyProposalPath), "utf8"));
		assert.ok(Array.isArray(verifyProposal.channelStatsSnapshot), "verify proposal should pin channelStatsSnapshot");

		await submitStage({
			workspace: ws,
			slug,
			stage: "draft",
			attempt: 1,
			proposalPath: `outputs/.drafts/${slug}-draft-a1.proposed.json`,
			inputDigest: beforeStage({ workspace: ws, slug, stage: "draft", attempt: 1 }).inputDigest,
		});
		const stateAfterDraft = readRun(ws, slug);
		const draftCommitHash = stateAfterDraft.steps.find((s) => s.stage === "draft")!.commitHash;
		verifyProposal.candidateDigest = draftCommitHash;
		writeFileSync(join(ws, verifyProposalPath), JSON.stringify(verifyProposal, null, 2), "utf8");
		await submitStage({
			workspace: ws,
			slug,
			stage: "verify",
			attempt: 1,
			proposalPath: verifyProposalPath,
			inputDigest: beforeStage({ workspace: ws, slug, stage: "verify", attempt: 1 }).inputDigest,
		});

		// Simulate reviewer calling citations AFTER verify commit (the exact post-verify drift trigger!)
		recordChannelReceipt({
			workspace: ws,
			run: slug,
			runId,
			tool: "katip_science_database_search",
			source: "citations",
			query: "10.1000/bat.1",
			results: 14,
			status: "ok",
			channels: ["citations"],
		});

		const reviewProposal = `outputs/.drafts/${slug}-review-a1.proposed.json`;
		writeFileSync(
			join(ws, reviewProposal),
			JSON.stringify({
				schemaVersion: 1,
				stage: "review",
				attempt: 1,
				candidateDigest: draftCommitHash,
				review: {
					schemaVersion: 1,
					summary: "Yayınlanabilir.",
					findings: [],
					decision: "PASS",
					strengths: ["Tutarlı PRISMA ve kanıt bağı."],
					questions: [],
					revisionPlan: [],
				},
			}),
			"utf8",
		);
		await submitStage({
			workspace: ws,
			slug,
			stage: "review",
			attempt: 1,
			proposalPath: reviewProposal,
			inputDigest: beforeStage({ workspace: ws, slug, stage: "review", attempt: 1 }).inputDigest,
		});

		// Publication MUST succeed without E_EVIDENCE_DIGEST_MISMATCH!
		const pubOutcome = await handlePublishRun({ workspace: ws, slug, docx: "off" });
		assert.equal(pubOutcome.ok, true, pubOutcome.text);
		assert.equal(pubOutcome.details.librarySavedCount, 1, "only cited R1 should be saved, not uncited R2");
		assert.equal(pubOutcome.details.libraryAdded, 1);
		assert.equal(pubOutcome.details.libraryUpdated, 0);
		assert.equal(pubOutcome.details.libraryTotal, 1);

		const provText = readFileSync(join(ws, "outputs", `${slug}.provenance.md`), "utf8");
		assert.match(provText, /citations.*14/u, "provenance reflects live post-verify reviewer citations search");
		assert.match(provText, /^- Tarih:/mu);
		assert.match(provText, /^- Komut: \/literatur kip:sistemli/mu);
		assert.match(provText, /^- Protokol\/plan:/mu);
		assert.match(provText, /^- Bütünlük:/mu);
		assert.match(provText, /^- Verification:/mu);
		assert.match(provText, /^- Rapor:/mu);

		const finalText = readFileSync(join(ws, "outputs", `${slug}.md`), "utf8");
		assert.match(finalText, /\| Tekrar \(duplicate\) \| 5 \|/u, "PRISMA alias duplicates_removed rendered");
		assert.match(finalText, /\| Başlık\/özet dışlanan \| 15 \|/u, "PRISMA alias excluded rendered");
		assert.match(finalText, /\| Tam metni aranan rapor \| 5 \|/u, "PRISMA alias sought rendered");
		assert.match(finalText, /\| Tam metin değerlendirilen \| 4 \|/u, "PRISMA alias assessed rendered");
		assert.match(finalText, /\| Tam metin dışlanan \| 3 \|/u, "PRISMA alias excluded_with_reasons rendered");

		// Legacy un-pinned verify commit fallback check
		const verifyStep = readRun(ws, slug).steps.find((s) => s.stage === "verify")!;
		const committedVerify = JSON.parse(readFileSync(join(ws, verifyStep.commitPath), "utf8"));
		delete committedVerify.channelStatsSnapshot;
		// Point claimsValidated digest to inventory.channelStats render to simulate pre-fix literatur-s2
		const validatedAbs = join(ws, committedVerify.claimsValidated);
		const validatedObj = JSON.parse(readFileSync(validatedAbs, "utf8"));
		const legacySources = enrichSourcesFromInventory(
			publicationLib.resolveScopedPublicationSources({ synthesis: committedVerify.synthesis, evidence: { sources: bundle.sources }, resolvedBundle: bundle, inventory: inv }),
			inv,
		);
		const legacyRender = renderResearchReport({
			slug,
			workflow: "literatur",
			mode: "sistemli",
			topic: created.topic,
			profile: getProfile("sistemli"),
			synthesis: committedVerify.synthesis,
			bundle: { ...bundle, documentDigest: validatedObj.documentDigest } as never,
			summary: validatedObj.summary,
			sources: legacySources,
			prisma: {
				counts: { identified: 25, duplicates: 5, screened: 20, excluded_title_abstract: 15, reports_sought: 5, not_retrieved: 1, assessed_fulltext: 4, excluded_fulltext: 3, included_reports: 1, included_studies: 1 },
				problems: [],
			} as unknown as Parameters<typeof renderResearchReport>[0]["prisma"],
			quality: [{ tool: "PROBAST", reportId: "R1", domains: [{ id: "D1", judgment: "low", rationale: "Yeterli örneklem", evidenceRefs: ["R1"] }], assessor: { id: "researcher" } }],
			grade: [makeValidGradeRow("R1")],
			checklists: [{ standard: "PRISMA2020", itemId: "1", status: "met", artifactRefs: [`outputs/.plans/${slug}.md`], assessor: { id: "researcher" } }],
			channelStats: inv.channelStats,
			queryLog: inv.queryLog,
			steps: readRun(ws, slug).steps,
			artifacts: readRun(ws, slug).artifacts,
		});
		validatedObj.documentDigest = sha256(legacyRender.final);
		writeFileSync(validatedAbs, JSON.stringify(validatedObj, null, 2), "utf8");
		writeFileSync(join(ws, verifyStep.commitPath), JSON.stringify(committedVerify, null, 2), "utf8");
		const legacyFiles = buildPublicationFiles(ws, slug);
		assert.equal(sha256(legacyFiles.final), validatedObj.documentDigest, "legacy fallback matches pre-fix unmerged digest");
	});

	it("BUG-DEEP-03 & BUG-DEEP-15: detectFullTextRecordIds rejects body substring & sidebar hits, assigns <=1 record per receipt; abstract_only is never upgraded; HTML tags stripped & unscored records excluded from quickscan bibliography", () => {
		const inv: ResearchInventory = {
			schemaVersion: 1,
			slug: "kafein-hizli",
			topic: "Caffeine and resistance exercise",
			createdAt: "2026-12-01T10:00:00.000Z",
			updatedAt: "2026-12-01T10:00:00.000Z",
			rawCount: 4,
			duplicates: 0,
			queries: { englishQuery: "caffeine resistance training", turkishDirect: "kafein direnc", turkishSynonym: null, extraEnglishQueries: [] },
			channelStats: [{ channel: "pubmed", status: "ok", returned: 4, detail: "1 sorgu" }],
			queryLog: [],
			records: [
				makeRecord({ recordId: "R1", title: "Effects of Acute Caffeine and <i>CYP1A2</i> Genotype on Bench Press", pmcid: "PMC888111", doi: "10.1000/caf.1", url: "https://pmc.ncbi.nlm.nih.gov/articles/PMC888111/" }),
				makeRecord({ recordId: "R74", title: "Muscular Strength And Endurance", doi: "10.1000/generic.74", authors: [] }),
				makeRecord({ recordId: "R62", title: "Caffeine Dose Response in Trained Lifters", doi: "10.1000/springer.62", url: "https://link.springer.com/article/10.1000/springer.62" }),
				makeRecord({ recordId: "R54", title: "Creatine Versus Caffeine Power Output", doi: "10.1000/springer.54", url: "https://link.springer.com/article/10.1000/springer.54" }),
			],
		};

		const receipts: CapturedReceipt[] = [
			{
				toolCallId: "fc-1",
				toolName: "fetch_content",
				capturedAt: "2026-12-01T10:05:00.000Z",
				url: "https://pmc.ncbi.nlm.nih.gov/articles/PMC888111/",
				title: "Effects of Acute Caffeine and CYP1A2 Genotype on Bench Press - PMC",
				localLabel: null,
				scope: "full_text",
				complete: true,
				completenessEvidence: "full text",
				artifact: { kind: "text", text: "Caffeine ingestion significantly enhanced muscular strength and endurance across randomized sets." },
				raw: {},
			},
			{
				toolCallId: "fc-2",
				toolName: "fetch_content",
				capturedAt: "2026-12-01T10:06:00.000Z",
				url: "https://link.springer.com/article/10.1000/springer.62",
				title: "Caffeine Dose Response in Trained Lifters | SpringerLink",
				localLabel: null,
				scope: "full_text",
				complete: true,
				completenessEvidence: "full text",
				artifact: {
					kind: "text",
					text: "Caffeine Dose Response in Trained Lifters\nMain article body text discussing 3-6 mg/kg dosage.\n\nSimilar content being viewed by others\nCreatine Versus Caffeine Power Output (doi:10.1000/springer.54)\n",
				},
				raw: {},
			},
		];

		assert.deepEqual(detectFullTextRecordIds(inv, receipts), ["R1", "R62"]);

		// Explicit abstract_only on R62 MUST NOT be upgraded even when receipt matches R62
		const judgment: QuickScanJudgment = {
			schemaVersion: 1,
			title: "Kafein ve Direnç Performansı",
			question: "Kafein direnç performansını nasıl etkiler?",
			directAnswerBlocks: [{ text: "Kafein performansı artırır.", recordIds: ["R1", "R62"] }],
			themes: [{ heading: "Güç", explanation: "Orta etki", recordIds: ["R1"], evidenceStrength: "güçlü" }],
			scores: [
				{ recordId: "R1", relevance: 92, reason: "Doğrudan ilgili" },
				{ recordId: "R62", relevance: 85, reason: "Doz yanıtı" },
			],
			summaries: [
				{ recordId: "R1", summary: "Tam metinden incelendi.", readingDepth: "full_text" },
				{ recordId: "R62", summary: "Yalnızca özet üzerinden değerlendirildi.", readingDepth: "abstract_only" },
			],
			takeaways: [{ text: "3-6 mg/kg etkili.", recordIds: ["R1"], singleSource: false, evidenceLevel: "güçlü" }],
			practicalGuidance: ["Egzersizden 60 dk önce."],
			openQuestions: ["Genotip etkileşimi"],
			limitations: [],
			readFullTextIds: ["R1", "R74"],
			unscoredPolicy: "exclude_below_threshold",
		};

		const reconciled = reconcileQuickScanFullTextClaims(judgment, inv, receipts, true);
		assert.deepEqual(reconciled.verifiedFullTextIds, ["R1"]);
		assert.equal(reconciled.judgment.summaries.find((s) => s.recordId === "R62")?.readingDepth, "abstract_only");

		const rendered = renderQuickScanReport({ inventory: inv, judgment: { ...reconciled.judgment, readFullTextIds: ["R1", "R62", "R74"] } });
		assert.ok(!rendered.final.includes("<i>CYP1A2</i>"), "inline HTML tags must be stripped");
		assert.ok(rendered.final.includes("CYP1A2"));
		// R62 marked abstract_only must stay "Özet ve üstveri"
		const r62HeadingIdx = rendered.final.indexOf("Caffeine Dose Response in Trained Lifters");
		const r62Block = rendered.final.slice(r62HeadingIdx, r62HeadingIdx + 400);
		assert.match(r62Block, /Özet ve üstveri/u);
		// Unscored R74 phantom must NOT appear in Kaynakça or Sınırlamalar
		const bibSection = rendered.final.slice(rendered.final.indexOf("## Kaynakça"));
		assert.ok(!bibSection.includes("Muscular Strength And Endurance"), "unscored R74 excluded from Kaynakça");
		const limitSection = rendered.final.slice(rendered.final.indexOf("## Sınırlamalar"), rendered.final.indexOf("## Sonuç Listesi"));
		assert.ok(!limitSection.includes("Yazar bilinmiyor"), "unscored phantom excluded from Sınırlamalar");
	});

	it("BUG-DEEP-04 & BUG-DEEP-09 & BUG-LAB-06: profiles.mjs handles object domains without throwing, emits zero 'undefined', includes assessor:{id} & systematic skeleton hints, and SKELETON_HINTS are strict JSON", () => {
		const res = validateQualityAssessment({
			tool: "RoB2",
			reportId: "R1",
			domains: { D1: { judgment: "low" } } as unknown as never[],
		});
		assert.equal(res.ok, false);
		assert.ok(res.problems.some((p) => /dizi/iu.test(p)));
		assert.ok(res.problems.some((p) => p.includes('assessor: { id: "..." }')));
		assert.ok(res.problems.every((p) => !p.includes("undefined")));

		const badDomainItem = validateQualityAssessment({
			tool: "RoB2",
			reportId: "R1",
			domains: [{}],
		});
		assert.equal(badDomainItem.ok, false);
		assert.ok(badDomainItem.problems.every((p) => !p.includes("undefined")));
		assert.ok(badDomainItem.problems.some((p) => p.includes("domains[0]")));

		const badChecklist = validateChecklist({ standard: "PRISMA2020" } as never);
		assert.equal(badChecklist.ok, false);
		assert.ok(badChecklist.problems.every((p) => !p.includes("undefined")));
		assert.ok(badChecklist.problems.some((p) => p.includes('assessor: { id: "..." }')));

		const badGrade = validateGradeRow({ comparisonId: "C1" });
		assert.equal(badGrade.ok, false);
		assert.ok(badGrade.problems.every((p) => !p.includes("undefined")));

		assert.throws(
			() => validateSystematicEvidenceProposal({ prisma: { identified: 10, included_studies: 2 } }, { workflow: "literatur", mode: "sistemli" }),
			(err: unknown) => err instanceof ResearchError && err.code === "E_SYSTEMATIC_QUALITY_INVALID" && err.message.includes("Beklenen minimal JSON iskeleti"),
		);

		for (const [key, rawJson] of Object.entries(SKELETON_HINTS)) {
			assert.doesNotThrow(() => JSON.parse(rawJson), `SKELETON_HINTS.${key} must be valid JSON`);
		}
		assert.ok(SKELETON_HINTS.incele.includes('"verificationStatus":"PASS"'));
		assert.ok(SKELETON_HINTS.rapor_uret.includes('"artifactRefs"'));
		assert.equal(validateResearchSynthesis(JSON.parse(SKELETON_HINTS.rapor_uret), { claimIds: ["c1"] }).ok, true);
		assert.ok(appendSchemaHint("hata", "incele").includes("PASS WITH NOTES"));
	});

	it("BUG-DEEP-06 & BUG-DEEP-11: applyLedgerChannelStat ignores non-web_search extras; mergeLiveChannelStats skips -batch/enrichment/retries; arxiv majority errors => error; integrity counts checked unknown DOIs; SciDB logs blocked receipt", async () => {
		const stats: ChannelStat[] = [];
		updateReconcileChannelStats({
			channelStats: stats,
			records: [
				makeRecord({ recordId: "R1", title: "P1", doi: "10.1/1", arxivDoiStatus: "found", integrity: "clean" }),
				makeRecord({ recordId: "R2", title: "P2", doi: "10.1/2", arxivDoiStatus: "error", integrity: "unknown" }),
				makeRecord({ recordId: "R3", title: "P3", doi: "10.1/3", arxivDoiStatus: "error", integrity: "unknown" }),
				makeRecord({ recordId: "R4", title: "P4", doi: "10.1/4", arxivDoiStatus: "error", integrity: "unknown" }),
			].map((r) => (r.recordId === "R2" ? Object.assign(r, { integrityChecked: true }) : r)),
			receipts: [],
			extraRecords: [{ source: undefined }, { source: "trdizin" as never }, { source: "eric" as never }],
			crossrefTried: 0,
			crossrefSolved: 0,
			crossrefErrors: 0,
			openalexFallbackSolved: 0,
			unpaywallEmail: "",
			skipSciDb: true,
			integrityErrors: 0,
		});
		const webStat = stats.find((s) => s.channel === "web_search");
		assert.equal(webStat?.status, "n/a", "non-web_search extraRecords must not fabricate web_search: ok");

		const accessSummary = summarizeAccessChannelStats(
			[
				makeRecord({ recordId: "R1", title: "P1", doi: "10.1/1", arxivDoiStatus: "found", integrity: "clean" }),
				Object.assign(makeRecord({ recordId: "R2", title: "P2", doi: "10.1/2", arxivDoiStatus: "error", integrity: "unknown" }), { integrityChecked: true }),
				makeRecord({ recordId: "R3", title: "P3", doi: "10.1/3", arxivDoiStatus: "error", integrity: "unknown" }),
			],
			{ unpaywallEmail: "", skipSciDb: true, integrityErrors: 0 },
		);
		assert.equal(accessSummary.arxiv.status, "error", "majority error rate (2/3) must report error, not ok");
		assert.match(accessSummary.arxiv.detail, /kısmi hata/u);
		assert.equal(accessSummary.integrity.checked, 2, "queried unknown DOI with integrityChecked=true is counted");
		assert.match(accessSummary.integrity.detail, /1 bilinmeyen/u);

		const merged = mergeLiveChannelStats(
			[
				{ channel: "openalex", status: "ok", returned: 48, detail: "3 sorgu" },
				{ channel: "integrity", status: "ok", returned: 189, detail: "189 DOI" },
			],
			[
				{ source: "openalex", query: "50 DOI (toplu üstveri/özet)", status: "ok", results: 48, channels: ["openalex"] },
				{ source: "semanticscholar", query: "battery soh", status: "ok", results: 30, channels: ["openalex"] },
				{ source: "semanticscholar-batch", query: "50 DOI", status: "error", results: 0, channels: ["semanticscholar-batch"] },
				{ source: "integrity", query: "10.1/1,10.1/2", status: "ok", results: 234, channels: ["integrity"] },
				{ source: "web_search", tool: "web_search", query: "battery soh", status: "ok", results: 4, channels: ["web_search"] },
				{ source: "web_search", tool: "web_search", query: "battery soh", status: "ok", results: 4, channels: ["web_search"] },
				{ source: "dblp", query: "battery soh", status: "error", results: 0, channels: ["dblp"], error: "Anubis anti-bot HTTP 202" },
			],
			"sistemli",
		);
		assert.ok(Array.isArray(merged));
		assert.equal(merged.find((c) => c.channel === "openalex")?.returned, 48);
		assert.equal(merged.find((c) => c.channel === "integrity")?.returned, 189);
		assert.equal(merged.find((c) => c.channel === "semanticscholar-batch"), undefined);
		assert.equal(merged.find((c) => c.channel === "web_search")?.returned, 4, "retry duplicate query deduped by max");
		assert.equal(merged.find((c) => c.channel === "dblp")?.status, "blocked");

		// Wave A sets integrityChecked on unknown hits and preserves accurate semanticscholar-batch error attribution (filtered out of Kapsam Tablosu by mergeLiveChannelStats)
		const waveAReceipts: Array<Record<string, unknown>> = [];
		const rWaveA = makeRecord({ recordId: "RA1", title: "Unknown DOI", doi: "10.1000/unk.1", integrity: "unknown" });
		await reconcileWaveA({
			records: [rWaveA],
			attemptedArxivIds: new Set(),
			queryLog: [],
			searchFn: async () => ({ results: [] }),
			batchArxivLookupFn: async () => new Map([["10.1000/unk.1", { status: "error", method: "semanticscholar-batch", error: "429" }]]),
			integrityCheckFn: async () => ({ results: [{ doi: "10.1000/unk.1", status: "unknown" }] }),
			logReceipt: (entry) => waveAReceipts.push(entry as unknown as Record<string, unknown>),
		});
		assert.equal((rWaveA as CanonicalRecord & { integrityChecked?: boolean }).integrityChecked, true);
		const batchErrReceipt = waveAReceipts.find((r) => r.status === "error");
		assert.equal(batchErrReceipt?.source, "semanticscholar-batch");
		assert.deepEqual(batchErrReceipt?.channels, ["semanticscholar-batch"]);
		const afterWaveAMerged = mergeLiveChannelStats(
			[{ channel: "arxiv", status: "error", returned: 0, detail: "1 hata" }],
			waveAReceipts,
			"sistemli",
		);
		assert.equal(afterWaveAMerged?.find((c) => c.channel === "semanticscholar-batch"), undefined);

		// Wave B emits blocked ledger receipt when SciDB is infra-blocked
		const waveBReceipts: Array<Record<string, unknown>> = [];
		const rWaveB = makeRecord({ recordId: "RB1", title: "Closed Paper", doi: "10.1000/closed.1" });
		await reconcileWaveB({
			records: [rWaveB],
			queryLog: [],
			searchFn: async () => ({ results: [] }),
			isScidbInfraBlockedFn: () => true,
			logReceipt: (entry) => waveBReceipts.push(entry as unknown as Record<string, unknown>),
		});
		assert.ok(waveBReceipts.some((r) => r.source === "scidb" && r.status === "blocked"));
	});

	it("BUG-DEEP-08: resolveSystematicPrisma normalizes PRISMA 2020 aliases and warns on unrecognized keys", () => {
		const res = resolveSystematicPrisma({
			prisma: {
				identified: 100,
				duplicates_removed: 20,
				screened: 80,
				excluded: 60,
				sought: 20,
				not_retrieved: 2,
				assessed: 18,
				excluded_with_reasons: 10,
				reports_included: 8,
				studies_included: 8,
				mystery_field: 99,
			},
		});
		assert.equal(res.ok, true);
		assert.ok(res.prisma !== null);
		const counts = "counts" in res.prisma ? res.prisma.counts : res.prisma;
		assert.equal(counts.duplicates, 20);
		assert.equal(counts.excluded_title_abstract, 60);
		assert.equal(counts.reports_sought, 20);
		assert.equal(counts.assessed_fulltext, 18);
		assert.equal(counts.excluded_fulltext, 10);
		assert.equal(counts.included_reports, 8);
		assert.equal(counts.included_studies, 8);
		assert.ok(res.warnings.some((w: string) => w.includes("mystery_field")));
	});

	it("BUG-DEEP-13: renderProvenance preserves existing sections and includes documented summary metadata", () => {
		const prov = renderProvenance({
			slug: "demo-run",
			workflow: "derinarastir",
			mode: null,
			topic: "KV cache compression",
			createdAt: "2026-12-03T10:00:00.000Z",
			planPath: "outputs/.plans/demo-run.md",
			queryLog: [{ source: "openalex", query: "kv cache" }],
			inventory: { rawCount: 40, duplicates: 10, records: [{ recordId: "R1" }] },
			scopeNotes: ["İkinci turda yeni çalışma çıkmadı (doyma)."],
			quality: [{ tool: "JBI" }],
			validatedEvidence: { verdict: "PASS" },
			sources: [{ id: "R1", title: "Paper 1", url: "https://example.org/1", integrity: "verified" }],
			steps: [],
			artifacts: { final: "outputs/demo-run.md" },
		} as unknown as Parameters<typeof renderProvenance>[0]);
		for (const label of [
			"# Kaynak kökeni — demo-run",
			"- Tarih: 2026-12-03T10:00:00.000Z",
			"- Komut: /derinarastir",
			"- Soru/kapsam: KV cache compression",
			"- Protokol/plan: `outputs/.plans/demo-run.md`",
			"- Arama günlüğü: 1 sorgu · `outputs/.drafts/channel-ledger.jsonl`",
			"- Tekilleştirme: ham 40, tekrar 10, tekil 1",
			"- Kalite değerlendirmesi: 1 kayıt (JBI)",
			"- Bütünlük: toplam 1, doğrulanan 1, geri çekilmiş 0, bilinmeyen 0",
			"- Doyma/durdurma:",
			"- Verification: kanıt: PASS",
			"- Rapor: `outputs/demo-run.md`",
			"## Commit zinciri",
			"## Kaynaklar",
			"## Sınır",
		]) {
			assert.ok(prov.includes(label), `missing provenance field: ${label}`);
		}
		assert.equal(prov.includes("outputs/.runs/"), false, "provenance must reference outputs/.drafts/channel-ledger.jsonl, not outputs/.runs/");
	});

	it("BUG-DEEP-14: resolveDiscoveryChannelPlan skips biomed silos for battery state-of-health (engineering) and pure CS, keeps for clinical queries", () => {
		const allChannels = ["openalex", "crossref", "pubmed", "europepmc", "biorxiv", "medrxiv", "clinicaltrials", "dblp", "eric"];

		const batteryPlan = resolveDiscoveryChannelPlan({
			topic: "Lityum-iyon batarya sağlık durumu tahmini ve arıza tanısı",
			englishQuery: "lithium-ion battery state of health estimation fault prognosis",
			turkishDirect: "lityum iyon batarya sağlık durumu tahmini",
			domainHint: "engineering",
			explicitChannels: false,
			requestedChannels: allChannels,
		});
		for (const ch of ["pubmed", "europepmc", "biorxiv", "medrxiv", "clinicaltrials"]) {
			assert.ok(!batteryPlan.activeChannels.includes(ch), `battery engineering should skip ${ch}`);
		}

		const csPlan = resolveDiscoveryChannelPlan({
			topic: "KV cache quantization for long-context LLM inference",
			englishQuery: "KV cache quantization transformer inference",
			turkishDirect: "büyük dil modeli KV önbellek nicemleme",
			domainHint: "auto",
			explicitChannels: false,
			requestedChannels: allChannels,
		});
		assert.ok(csPlan.activeChannels.includes("dblp"));
		for (const ch of ["pubmed", "europepmc", "biorxiv", "medrxiv", "clinicaltrials"]) {
			assert.ok(!csPlan.activeChannels.includes(ch), `pure CS should skip ${ch}`);
		}

		const clinicalPlan = resolveDiscoveryChannelPlan({
			topic: "Deep learning diabetic retinopathy screening on MRI",
			englishQuery: "deep learning diabetic retinopathy patient trial",
			turkishDirect: "diyabetik retinopati hasta taraması",
			domainHint: "cs",
			explicitChannels: false,
			requestedChannels: allChannels,
		});
		assert.ok(clinicalPlan.activeChannels.includes("pubmed"), "interdisciplinary clinical+CS query must retain pubmed");
	});

	it("BUG-WRT-06 & BUG-DEEP-11 & BUG-DEEP-16: year post-filter runs on ALL channels; blocked discovery logs status=blocked; englishSynonym alias maps to extraEnglishQueries; normalizeSlug preserves glp-1", async (t) => {
		const ws = makeTmpWorkspace("katip-disc-");
		t.after(() => rmSync(ws, { recursive: true, force: true }));

		const rows = [
			makeRecord({ recordId: "R1", title: "Old 2018", year: 2018 }),
			makeRecord({ recordId: "R2", title: "In Range 2023", year: 2023 }),
			makeRecord({ recordId: "R3", title: "Future 2027", year: 2027 }),
			makeRecord({ recordId: "R4", title: "Null Year", year: null }),
		];
		assert.deepEqual(
			filterRowsByYear("openalex", rows, 2020, 2026).map((r) => r.recordId),
			["R2", "R4"],
		);

		const scrapeRows = [
			makeScrapeRecord({ title: "Old", year: 2017 }),
			makeScrapeRecord({ title: "Ok", year: 2024 }),
			makeScrapeRecord({ title: "Unknown", year: null }),
		];
		assert.deepEqual(
			filterScrapeRecordsByYear("pubmed", scrapeRows, 2020, 2026).map((r) => r.title),
			["Ok", "Unknown"],
		);

		// Blocked channel logs status "blocked" in channel-ledger
		await runBatchDiscovery(
			{
				workspace: ws,
				slug: "dblp-block",
				runId: "run-dblp-1",
				englishQuery: "transformer quantization",
				turkishDirect: "nicemleme",
				channels: ["dblp"],
			},
			{
				searchFn: async () => ({ source: "dblp", blocked: true, status: "blocked", note: "Anubis anti-bot HTTP 202", results: [] }),
			},
		);
		const receipts = readChannelReceipts({ workspace: ws, slug: "dblp-block", runId: "run-dblp-1" });
		const summary = summarizeChannelReceipts(receipts);
		assert.deepEqual(summary.blockedChannels, ["dblp"]);
		assert.deepEqual(summary.erroredChannels, []);

		// englishSynonym alias inside registerBatchDiscoveryTool.prepareArguments
		let capturedTool: { prepareArguments?: (args: Record<string, unknown>) => Record<string, unknown> } | undefined;
		registerBatchDiscoveryTool({
			registerTool: (def: unknown) => {
				capturedTool = def as typeof capturedTool;
			},
		} as never);
		const prepared = capturedTool!.prepareArguments!({
			slug: "demo",
			englishQuery: "kv cache",
			englishSynonym: "key-value cache compression",
			turkishDirect: "kv önbellek",
		});
		assert.equal("englishSynonym" in prepared, false);
		assert.deepEqual(prepared.extraEnglishQueries, ["key-value cache compression"]);

		assert.equal(
			normalizeSlug("kardiyometabolik-risk-hastalarinda-haftalik-subkutan-uzun-etkili-glp-1-agonistleri"),
			"kardiyometabolik-risk-hastalarinda-haftalik-subkutan-uzun-etkili-glp-1",
		);
		assert.equal(
			normalizeResearchSlug("Kardiyometabolik risk hastalarında haftalık GLP-1 agonistleri", 5),
			"kardiyometabolik-risk-hastalarinda-haftalik-glp-1",
		);
		assert.equal(
			normalizeResearchSlug("Uzun dönem kardiyovasküler sonuçlar COVID-19 hastalarında", 5),
			"uzun-donem-kardiyovaskuler-sonuclar-covid-19",
		);
	});

	it("BUG-WRT-16: dedupeScrapeRecords strips trailing author affiliations and collapses missing-author/missing-year exact normalized titles", () => {
		const deduped = dedupeScrapeRecords([
			makeScrapeRecord({ title: "Deep Learning for Grid Stability", authors: ["Ahmet Yilmaz (Middle East Technical University)"], year: 2024, sources: ["trdizin"] }),
			makeScrapeRecord({ title: "Deep learning for grid stability!", authors: ["Ahmet Yilmaz"], year: 2024, sources: ["openalex"] }),
			makeScrapeRecord({ title: "Deep Learning for Grid Stability", authors: [], year: null, sources: ["core"] }),
		]);
		assert.equal(deduped.length, 1);
		assert.deepEqual(deduped[0]!.sources.sort(), ["core", "openalex", "trdizin"]);
	});

	it("BUG-EXT-10: recordChannelReceipt throws E_CHANNEL_SOURCE_REQUIRED when source is missing or blank", (t) => {
		const ws = makeTmpWorkspace("katip-ledger-");
		t.after(() => rmSync(ws, { recursive: true, force: true }));

		for (const badSource of [undefined, null, "", "   "]) {
			assert.throws(
				() => recordChannelReceipt({ workspace: ws, tool: "katip_science_database_search", source: badSource as unknown as string, status: "ok", results: 1 }),
				(err: unknown) => err instanceof ResearchError && err.code === "E_CHANNEL_SOURCE_REQUIRED",
			);
		}
		assert.equal(existsSync(join(ws, "outputs", ".drafts", "channel-ledger.jsonl")), false);
	});

	it("BUG-WRT-08: writeEvidenceArtifacts preserves .a1/.a2 immutable history and atomically updates canonical validated/verification files", (t) => {
		const ws = makeTmpWorkspace("katip-ev-");
		t.after(() => rmSync(ws, { recursive: true, force: true }));

		const docPath = "draft.md";
		const srcPath = "src.txt";
		const docText1 = "İlk belge metni.";
		const srcText = "Exact quote for evidence verification test.";
		writeFileSync(join(ws, docPath), docText1, "utf8");
		writeFileSync(join(ws, srcPath), srcText, "utf8");

		const makeProposal = (text: string, quote: string, name: string) => {
			const proposalPath = name;
			writeFileSync(
				join(ws, proposalPath),
				JSON.stringify({
					schemaVersion: 1,
					documentDigest: sha256(text),
					sources: [{ id: "s1", title: "Source 1", url: "https://example.org/s1", integrity: "clean" }],
					snapshots: [{ id: "n1", sourceId: "s1", path: srcPath, digest: sha256(srcText), scope: "full_text", capturedAt: "2026-12-03T10:00:00.000Z" }],
					passages: [{ id: "p1", snapshotId: "n1", text: quote, start: 0, end: quote.length, digest: sha256(quote) }],
					claims: [{ id: "c1", text: "Test claim", critical: true }],
					assessments: [{ claimId: "c1", passageIds: ["p1"], assessment: "assessed", verdict: "supports", rationale: "Matches" }],
				}),
				"utf8",
			);
			return proposalPath;
		};

		const p1 = makeProposal(docText1, "Exact quote", "p1.json");
		const res1 = validateEvidenceBundleSync({ workspace: ws, documentPath: docPath, proposalPath: p1 });
		const w1 = writeEvidenceArtifacts({ workspace: ws, documentPath: docPath, result: res1 });
		assert.equal(w1.validatedPath, "draft.md.claims.validated.json");

		const docText2 = "Güncellenmiş ikinci belge metni.";
		writeFileSync(join(ws, docPath), docText2, "utf8");
		const p2 = makeProposal(docText2, "Exact quote for evidence", "p2.json");
		const res2 = validateEvidenceBundleSync({ workspace: ws, documentPath: docPath, proposalPath: p2 });
		const w2 = writeEvidenceArtifacts({ workspace: ws, documentPath: docPath, result: res2 });
		assert.equal(w2.validatedPath, "draft.md.claims.validated.a2.json");

		assert.equal(existsSync(join(ws, "draft.md.claims.validated.a1.json")), true, "attempt 1 archived to .a1");
		assert.equal(existsSync(join(ws, "draft.md.claims.validated.a2.json")), true, "attempt 2 stored in .a2");
		assert.equal(existsSync(join(ws, "draft.md.verification.a1.md")), true);
		assert.equal(existsSync(join(ws, "draft.md.verification.a2.md")), true);

		const canonicalJson = JSON.parse(readFileSync(join(ws, "draft.md.claims.validated.json"), "utf8"));
		const a1Json = JSON.parse(readFileSync(join(ws, "draft.md.claims.validated.a1.json"), "utf8"));
		assert.equal(a1Json.documentDigest, sha256(docText1));
		assert.equal(canonicalJson.documentDigest, sha256(docText2), "canonical validated file must reflect latest attempt");
	});

	it("BUG-WRT-19: renderScrapeOutputs and sanitizeHomePath redact Windows/POSIX home paths to ~/.katip/...", () => {
		const winPath = "C:\\Users\\secretuser\\.katip\\cache\\retraction-watch.csv";
		const macPath = "/Users/secretuser/.katip/cache/retraction-watch.csv";
		const linPath = "/home/secretuser/.katip/cache/retraction-watch.csv";
		assert.equal(sanitizeHomePath(winPath), "~/.katip/cache/retraction-watch.csv");
		assert.equal(sanitizeHomePath(macPath), "~/.katip/cache/retraction-watch.csv");
		assert.equal(sanitizeHomePath(linPath), "~/.katip/cache/retraction-watch.csv");

		const hostPath = join(homedir(), ".katip", "cache", "retraction-watch.csv");
		const rendered = renderScrapeOutputs({
			slug: "path-test",
			topic: "Path sanitization",
			date: "2026-12-03",
			queries: { turkishDirect: "yol", turkishSynonym: null, englishDirect: "path", englishSynonym: null },
			scopeRows: [{ label: "OpenAlex", query: "path", status: "ok", returned: 0 }],
			records: [],
			provenanceRows: [],
			integrityWarnings: [`Önbellek bulunamadı: ${hostPath}`, `Diğer yol: ${winPath}`],
		});
		assert.ok(!rendered.report.includes("secretuser"));
		assert.ok(!rendered.provenance.includes("secretuser"));
		assert.ok(rendered.report.includes("~/.katip/cache/retraction-watch.csv"));
		assert.ok(rendered.provenance.includes("~/.katip/cache/retraction-watch.csv"));
	});
});
