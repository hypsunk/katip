import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { Tool, ToolCall } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai";

import { registerResearchEngine } from "../extensions/research-tools/engine/research-engine.js";
import {
	DEFAULT_REFERENCE_LIBRARY_RELATIVE,
	buildEvidenceBundleProposal,
	locateQuoteInArtifact,
	readReferenceLibrary,
	sha256,
	writeFileAtomicSync,
	type EvidenceSnapshot,
	type EvidenceSource,
	type ResearchInventory,
} from "../scripts/lib/research/index.mjs";

function makeTempWorkspace(): string {
	const root = mkdtempSync(join(tmpdir(), "katip-bundle-builder-"));
	mkdirSync(join(root, "outputs", ".drafts"), { recursive: true });
	return root;
}

describe("research bundle builder", () => {
	it("locateQuoteInArtifact finds exact matches across text/pages/sections and flags ambiguity or whitespace mismatch", () => {
		const textArt = { kind: "text", text: "Giriş cümlesi. Randomize kontrollü çalışmada risk %22 azaldı. Sonuç cümlesi." };
		const foundText = locateQuoteInArtifact(textArt, "Randomize kontrollü çalışmada risk %22 azaldı.");
		assert.equal(foundText.ok, true);
		if (foundText.ok) {
			assert.equal(foundText.locator.kind, "text");
			assert.equal(foundText.quoteHash, sha256("Randomize kontrollü çalışmada risk %22 azaldı."));
		}

		const pageArt = {
			kind: "pages",
			pages: [
				{ page: 1, text: "Birinci sayfa metni." },
				{ page: 2, text: "İkinci sayfada benzersiz bir nicel bulgu yer alır." },
			],
		};
		const foundPage = locateQuoteInArtifact(pageArt, "benzersiz bir nicel bulgu");
		assert.equal(foundPage.ok, true);
		if (foundPage.ok) {
			assert.equal(foundPage.locator.kind, "page_text");
			if (foundPage.locator.kind === "page_text") assert.equal(foundPage.locator.page, 2);
		}

		const sectionArt = {
			kind: "sections",
			sections: [{ section: "Methods", text: "Katılımcılar iki kola rastgele ayrıldı. Katılımcılar iki kola ayrıldı." }],
		};
		const ambig = locateQuoteInArtifact(sectionArt, "Katılımcılar");
		assert.equal(ambig.ok, false);
		if (!ambig.ok) assert.match(ambig.reason, /birden fazla/);

		const wsMismatch = locateQuoteInArtifact(textArt, "Randomize   kontrollü\nçalışmada risk %22 azaldı.");
		assert.equal(wsMismatch.ok, false);
		if (!wsMismatch.ok) assert.match(wsMismatch.reason, /boşluk\/NFC/);
	});

	it("buildEvidenceBundleProposal normalizes Turkish enums, dedupes passages, and rejects invalid verdict/scope pairs", () => {
		const workspace = makeTempWorkspace();
		try {
			const docPath = "outputs/.drafts/test-doc.md";
			const docText = "# Rapor\n\nAna bulgu [1].\n";
			writeFileAtomicSync(join(workspace, docPath), docText);

			const fullArtPath = `${docPath}.sources/full.json`;
			const fullRaw = JSON.stringify({
				kind: "text",
				text: `${"Ön bağlam. ".repeat(20)}Klinik denemede birincil sonlanım %18 iyileşti. ${"Ek detay. ".repeat(110)}`,
			});
			writeFileAtomicSync(join(workspace, fullArtPath), fullRaw);

			const abstractArtPath = `${docPath}.sources/abs.json`;
			const absRaw = JSON.stringify({ kind: "text", text: "Özet metni: yalnızca ön değerlendirme." });
			writeFileAtomicSync(join(workspace, abstractArtPath), absRaw);

			const sources: EvidenceSource[] = [
				{ id: "s1", url: "https://example.org/1", title: "Çalışma 1", integrity: "unknown", integrityEvidenceRef: null },
				{ id: "s2", url: "https://example.org/2", title: "Çalışma 2", integrity: "unknown", integrityEvidenceRef: null },
			];
			const snapshots: EvidenceSnapshot[] = [
				{
					id: "n1",
					sourceId: "s1",
					origin: "tool_output",
					scope: "full_text",
					capturedAt: "2026-11-21T10:00:00Z",
					artifactPath: fullArtPath,
					contentHash: sha256(fullRaw),
					complete: true,
					completenessEvidence: "test",
					toolCallId: "tc-1",
				},
				{
					id: "n2",
					sourceId: "s2",
					origin: "tool_output",
					scope: "abstract",
					capturedAt: "2026-11-21T10:00:00Z",
					artifactPath: abstractArtPath,
					contentHash: sha256(absRaw),
					complete: false,
					completenessEvidence: "abstract",
					toolCallId: "tc-2",
				},
			];

			// 1. Rejects does_not_address on abstract snapshot & missing quote on supports
			const bad = buildEvidenceBundleProposal({
				workspace,
				documentPath: docPath,
				materialized: { sources, snapshots },
				judgment: {
					claims: [{ id: "c1", text: "Sonlanım %18 iyileşti", critical: true }],
					evidence: [
						{
							claimId: "c1",
							snapshotId: "n1",
							assessment: "assessed",
							verdict: "supports",
							rationale: "Alıntı eksik.",
						},
						{
							claimId: "c1",
							snapshotId: "n2",
							quotes: ["Özet metni: yalnızca ön değerlendirme."],
							assessment: "assessed",
							verdict: "does_not_address",
							rationale: "Özet yeterli değil.",
						},
					],
				},
			});
			assert.equal(bad.ok, false);
			if (!bad.ok) {
				assert.match(bad.feedback, /birebir alıntı/);
				assert.match(bad.feedback, /full_text/);
			}

			// 2. Normalizes Turkish enums, dedupes identical quotes, and derives hashes/locators
			const quote = "Klinik denemede birincil sonlanım %18 iyileşti.";
			const good = buildEvidenceBundleProposal({
				workspace,
				documentPath: docPath,
				materialized: { sources, snapshots },
				judgment: {
					claims: [
						{ id: "c1", text: "Birincil sonlanım %18 iyileşti", critical: true },
						{ id: "c2", text: "İkincil iddia", critical: false },
					],
					evidence: [
						{
							claimId: "c1",
							snapshotId: "n1",
							quotes: [quote],
							assessment: "DEĞERLENDİRİLDİ",
							verdict: "DESTEKLİYOR",
							rationale: "Tam metin sonucu destekliyor.",
						},
						{
							claimId: "c2",
							snapshotId: "n1",
							quotes: [quote],
							assessment: "assessed",
							verdict: "supports",
							rationale: "Aynı pasaj ikinci iddiayı da destekliyor.",
						},
						{
							claimId: "c1",
							snapshotId: "n2",
							assessment: "ERİŞİLEMEDİ",
							verdict: null,
							rationale: "Tam metin kapalı.",
						},
					],
				},
			});
			assert.equal(good.ok, true, good.ok ? "" : good.feedback);
			if (good.ok) {
				assert.equal(good.proposal.documentDigest, sha256(docText));
				assert.equal(good.proposal.passages.length, 1); // deduped identical quote
				assert.equal(good.proposal.assessments.length, 3);
				assert.equal(good.proposal.assessments[0]?.verdict, "supports");
				assert.equal(good.proposal.assessments[0]?.scope, "full_text");
				assert.equal(good.proposal.assessments[2]?.assessment, "unassessable");
				assert.equal(good.proposal.assessments[2]?.scope, null);
				assert.equal(existsSync(join(workspace, good.proposalPath)), true);
			}
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("katip_arastirma(kanit_paketi_kur) validates via Pi and writes .claims.validated.json + .verification.md", async () => {
		const workspace = makeTempWorkspace();
		try {
			const docPath = "outputs/.drafts/motor-doc.md";
			writeFileAtomicSync(join(workspace, docPath), "# Belge\n\nMetin içi iddia [1].\n");

			const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void>>();
			const tools = new Map<string, Tool & { prepareArguments?: (args: unknown) => unknown; execute?: (...args: unknown[]) => Promise<unknown> }>();
			const fakePi = {
				on(name: string, fn: (event: unknown, ctx: unknown) => Promise<void>) {
					handlers.set(name, fn);
				},
				registerTool(tool: Tool) {
					tools.set(tool.name, tool as never);
				},
				events: { on: () => () => undefined, emit: () => undefined },
			};
			registerResearchEngine(fakePi as never);

			const toolResultHandler = handlers.get("tool_result");
			assert.ok(toolResultHandler);
			const fullContent = `${"Araştırma bağlamı. ".repeat(15)}Model başarımı %91.4 olarak ölçüldü.${" Ek veri.".repeat(120)}`;
			await toolResultHandler(
				{
					type: "tool_result",
					toolCallId: "tc-fetch-1",
					toolName: "fetch_content",
					input: { url: "https://example.org/paper" },
					isError: false,
					content: [{ type: "text", text: "tam metin" }],
					details: { urls: ["https://example.org/paper"] },
					structuredContent: {
						responseId: "resp-1",
						urls: [{ url: "https://example.org/paper", title: "Örnek Makale", content: fullContent, error: null }],
					},
				},
				{ cwd: workspace },
			);

			const engineTool = tools.get("katip_arastirma")!;
			const prepSkeleton = engineTool.prepareArguments!({ islem: "kaynak_hazirla", documentPath: docPath }) as ToolCall["arguments"];
			const skeletonRes = (await engineTool.execute!("tc-prep", prepSkeleton, undefined, undefined, { cwd: workspace })) as {
				details: { snapshots: EvidenceSnapshot[] };
			};
			const snapshotId = skeletonRes.details.snapshots[0]!.id;

			const judgmentStr = JSON.stringify({
				schemaVersion: 1,
				claims: [{ id: "c1", text: "Model başarımı %91.4 olarak ölçüldü", critical: true }],
				evidence: [
					{
						claimId: "c1",
						snapshotId,
						quotes: ["Model başarımı %91.4 olarak ölçüldü."],
						assessment: "assessed",
						verdict: "supports",
						rationale: "Doğrudan tam metin sonucu.",
					},
				],
			});

			const prepared = engineTool.prepareArguments!({
				islem: "kanit_paketi_kur",
				documentPath: docPath,
				evidenceJudgment: judgmentStr,
			}) as ToolCall["arguments"];
			const validatedArgs = validateToolArguments(engineTool, {
				type: "toolCall",
				id: "tc-build",
				name: "katip_arastirma",
				arguments: prepared,
			});

			const outcome = (await engineTool.execute!("tc-build", validatedArgs, undefined, undefined, { cwd: workspace })) as {
				isError?: boolean;
				details: { verdict: string; written: { validatedPath: string; reportPath: string } };
			};
			assert.notEqual(outcome.isError, true);
			assert.equal(outcome.details.verdict, "PASS WITH NOTES");
			assert.equal(existsSync(join(workspace, outcome.details.written.validatedPath)), true);
			assert.equal(existsSync(join(workspace, outcome.details.written.reportPath)), true);
			const validatedJson = JSON.parse(readFileSync(join(workspace, outcome.details.written.validatedPath), "utf8")) as {
				verdict: string;
				bundle: { passages: unknown[] };
			};
			assert.equal(validatedJson.verdict, "PASS WITH NOTES");
			assert.equal(validatedJson.bundle.passages.length, 1);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("katip_arastirma forwards saveToLibrary & exportFormats in hizli_yayinla and keeps PDF-stub/paywall out of full_text snapshots", async () => {
		const workspace = makeTempWorkspace();
		try {
			const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void>>();
			const tools = new Map<string, Tool & { prepareArguments?: (args: unknown) => unknown; execute?: (...args: unknown[]) => Promise<unknown> }>();
			const fakePi = {
				on(name: string, fn: (event: unknown, ctx: unknown) => Promise<void>) {
					handlers.set(name, fn);
				},
				registerTool(tool: Tool) {
					tools.set(tool.name, tool as never);
				},
				events: { on: () => () => undefined, emit: () => undefined },
			};
			registerResearchEngine(fakePi as never);

			const docPath = "outputs/.drafts/stub-check.md";
			writeFileAtomicSync(join(workspace, docPath), "# Taslak\n");
			const txtOut = join(workspace, "outputs", ".drafts", "parsed.txt");
			writeFileAtomicSync(txtOut, "Duz metin PDF cikti icerigi.");

			const toolResultHandler = handlers.get("tool_result")!;
			await toolResultHandler(
				{
					type: "tool_result",
					toolCallId: "tc-stub",
					toolName: "fetch_content",
					input: { url: "https://example.org/paper.pdf" },
					isError: false,
					content: [{ type: "text", text: "stub" }],
					details: {},
					structuredContent: {
						urls: [
							{ url: "https://example.org/paper.pdf", title: "PDF", content: "PDF extracted and saved to: /tmp/pi-web-pdf/paper.md\nPages: 5\nCharacters: 12000", error: null },
							{ url: "https://example.org/locked", title: "Locked", status: 403, content: "Access denied. Please sign in to view.", error: null },
						],
					},
				},
				{ cwd: workspace },
			);
			await toolResultHandler(
				{
					type: "tool_result",
					toolCallId: "tc-txt",
					toolName: "document_parse",
					input: { path: "local.pdf", outputFormat: "text" },
					isError: false,
					content: [{ type: "text", text: "parsed" }],
					details: { sourcePath: "local.pdf", outputFormat: "text", outputPath: txtOut, pageCount: 2 },
				},
				{ cwd: workspace },
			);

			const engineTool = tools.get("katip_arastirma")!;
			const prepRes = (await engineTool.execute!("tc-prep", { islem: "kaynak_hazirla", documentPath: docPath }, undefined, undefined, { cwd: workspace })) as {
				details: { snapshots: EvidenceSnapshot[] };
			};
			assert.equal(prepRes.details.snapshots.filter((s) => s.scope === "snippet").length, 2);
			assert.equal(prepRes.details.snapshots.filter((s) => s.scope === "full_text" && s.complete).length, 1);

			const inv: ResearchInventory = {
				schemaVersion: 1,
				slug: "engine-export",
				topic: "Motor export testi",
				createdAt: "2026-11-24T10:00:00.000Z",
				updatedAt: "2026-11-24T10:00:00.000Z",
				rawCount: 1,
				duplicates: 0,
				queries: { englishQuery: "engine export", turkishDirect: "motor dışa aktarım", turkishSynonym: null, extraEnglishQueries: [] },
				channelStats: [{ channel: "openalex", status: "ok", returned: 1, detail: "" }],
				queryLog: [],
				records: [{
					recordId: "R1",
					title: "Engine Opt-In Export Study",
					authors: ["Kaya, E."],
					year: 2025,
					venue: "Test Journal",
					abstract: "Summary text.",
					citationCount: 5,
					doi: "10.1000/eng.1",
					arxivId: null,
					pmid: null,
					pmcid: null,
					url: "https://doi.org/10.1000/eng.1",
					doiUrl: "https://doi.org/10.1000/eng.1",
					openAccessPdf: null,
					scidbPdf: null,
					scidbStatus: "n/a",
					arxivDoiStatus: "n/a",
					unpaywallStatus: "n/a",
					doiResolution: "existing",
					integrity: "clean",
					integrityNotices: [],
					sources: ["openalex"],
					effectiveIndexes: ["openalex"],
					preprintOfDoi: null,
					publishedVersionDoi: null,
				}],
			};
			writeFileAtomicSync(join(workspace, "outputs/.drafts/engine-export-inventory.json"), `${JSON.stringify(inv, null, 2)}\n`);

			const preparedNulls = engineTool.prepareArguments!({
				islem: "hizli_yayinla",
				slug: "engine-export",
				saveToLibrary: null,
				exportFormats: null,
				judgment: {
					schemaVersion: 1,
					title: "Motor Opt-In Testi",
					question: "Soru?",
					scores: [{ recordId: "R1", relevance: 92, reason: "Doğrudan ilgili" }],
					summaries: [{ recordId: "R1", summary: "Kabul edilen özet." }],
					takeaways: [{ text: "Tek bulgu.", recordIds: ["R1"] }],
					limitations: ["Kısıt."],
				},
			}) as ToolCall["arguments"];
			assert.equal("saveToLibrary" in preparedNulls, false);
			assert.equal("exportFormats" in preparedNulls, false);

			const preparedOptIn = engineTool.prepareArguments!({
				islem: "hizli_yayinla",
				slug: "engine-export",
				saveToLibrary: true,
				exportFormats: ["bib", "json"],
				judgment: (preparedNulls as Record<string, unknown>).judgment,
			}) as ToolCall["arguments"];
			const validatedArgs = validateToolArguments(engineTool, {
				type: "toolCall",
				id: "tc-optin",
				name: "katip_arastirma",
				arguments: preparedOptIn,
			});
			const pubRes = (await engineTool.execute!("tc-optin", validatedArgs, undefined, undefined, { cwd: workspace })) as {
				isError?: boolean;
				details: Record<string, unknown>;
			};
			assert.notEqual(pubRes.isError, true);
			assert.equal(pubRes.details.librarySavedCount, 1);
			assert.equal(pubRes.details.bibPath, "outputs/engine-export-hizli.bib");
			assert.equal(pubRes.details.jsonPath, "outputs/engine-export-hizli.json");
			assert.equal(existsSync(join(workspace, DEFAULT_REFERENCE_LIBRARY_RELATIVE)), true);
			assert.equal(existsSync(join(workspace, "outputs/engine-export-hizli.bib")), true);
			assert.equal(existsSync(join(workspace, "outputs/engine-export-hizli.json")), true);
			assert.equal(readReferenceLibrary(workspace).entries.length, 1);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});
});
