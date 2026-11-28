import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";

import type { Tool, ToolCall } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai";

import { searchOpenAlex } from "../extensions/research-tools/databases/science-database-openalex.js";
import { runBatchDiscovery } from "../extensions/research-tools/engine/batch-discovery.js";
import {
	captureReceipts,
	formatPreparedSourcesSummary,
	materializeSnapshots,
} from "../extensions/research-tools/engine/research-bundle-tool.js";
import { SYNTHESIS_PARAM_SCHEMA } from "../extensions/research-tools/engine/research-engine-schemas.js";
import { registerResearchEngine } from "../extensions/research-tools/engine/research-engine.js";
import { handleBuildEvidenceBundle, handleRenderReport } from "../extensions/research-tools/engine/research-report-tool.js";
import { clearSessionResearchBinding } from "../extensions/research-tools/engine/research-session-state.js";
import { handleStageCommit } from "../extensions/research-tools/engine/research-stage-tool.js";
import {
	createRun,
	extractCanonicalRow,
	resolveWorkspaceRoot,
	sha256,
	writeFileAtomicSync,
	type ResearchInventory,
} from "../scripts/lib/research/index.mjs";

const originalFetch = globalThis.fetch;

afterEach(() => {
	clearSessionResearchBinding();
	globalThis.fetch = originalFetch;
});

function makeTempWorkspace(prefix = "katip-s2-eng-"): string {
	const root = mkdtempSync(join(tmpdir(), prefix));
	mkdirSync(join(root, "outputs", ".drafts"), { recursive: true });
	return root;
}

function makeEngineHarness(workspace: string, sessionId = "sess-s2") {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void> | unknown>();
	const tools = new Map<string, Tool & { prepareArguments?: (args: unknown) => unknown; execute?: (...args: unknown[]) => Promise<unknown> }>();
	registerResearchEngine({
		on(name: string, fn: (event: unknown, ctx: unknown) => Promise<void> | unknown) {
			handlers.set(name, fn);
		},
		registerTool(tool: Tool) {
			tools.set(tool.name, tool as never);
		},
		events: { on: () => () => undefined, emit: () => undefined },
	} as never);
	const tool = tools.get("katip_arastirma")!;
	const ctx = { cwd: workspace, sessionManager: { getSessionId: () => sessionId } };
	return {
		tool,
		emit: (event: unknown) => handlers.get("tool_result")!(event, ctx),
		call: async (rawArgs: Record<string, unknown>) => {
			const prepared = tool.prepareArguments!(rawArgs) as ToolCall["arguments"];
			const validated = validateToolArguments(tool, {
				type: "toolCall",
				id: `tc-${Math.random().toString(36).slice(2, 8)}`,
				name: "katip_arastirma",
				arguments: prepared,
			});
			return (await tool.execute!("tc-call", validated, undefined, undefined, ctx)) as {
				isError?: boolean;
				content: Array<{ text: string }>;
				details: Record<string, unknown>;
			};
		},
	};
}

describe("Wave 2 dw2-engine-tools session fixes", () => {
	it("1. ingests PDF extracted markdown inside pi-web-pdf as full_text and rejects path traversal outside pi-web-pdf", () => {
		const pdfDir = resolve(tmpdir(), "pi-web-pdf");
		mkdirSync(pdfDir, { recursive: true });
		const uniqueTag = `katip-s2-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		const validPdfMd = join(pdfDir, `${uniqueTag}.md`);
		const outsideFile = join(tmpdir(), `${uniqueTag}-outside.md`);
		const extractedBody = "# Extracted PDF Title\n\nFeedback loops improved calibration accuracy by 18.4% across benchmarks. ".repeat(25);
		const secretBody = "SENSITIVE_OUTSIDE_FILE_MUST_NOT_BE_READ";
		writeFileSync(validPdfMd, extractedBody, "utf8");
		writeFileSync(outsideFile, secretBody, "utf8");

		try {
			const receiptsOk = captureReceipts({
				toolCallId: "tc-pdf-ok",
				toolName: "fetch_content",
				isError: false,
				details: {},
				structuredContent: {
					urls: [
						{
							url: "https://example.org/paper.pdf",
							title: "Feedback Paper PDF",
							status: 200,
							content: `PDF extracted and saved to: ${validPdfMd}\n\nPages: 14\nCharacters: ${extractedBody.length}`,
							error: null,
						},
					],
				},
			});
			assert.equal(receiptsOk.length, 1);
			assert.equal(receiptsOk[0]!.scope, "full_text");
			assert.equal(receiptsOk[0]!.complete, true);
			assert.equal(receiptsOk[0]!.artifact.kind, "text");
			if (receiptsOk[0]!.artifact.kind === "text") {
				assert.equal(receiptsOk[0]!.artifact.text, extractedBody);
			}

			// Path traversal via `..` out of pi-web-pdf must be rejected and fall back safely to snippet
			const traversalPath = join(pdfDir, "..", `${uniqueTag}-outside.md`);
			const receiptsTraversal = captureReceipts({
				toolCallId: "tc-pdf-traversal",
				toolName: "fetch_content",
				isError: false,
				details: {},
				structuredContent: {
					urls: [
						{
							url: "https://example.org/evil.pdf",
							title: "Traversal Attempt",
							status: 200,
							content: `PDF extracted and saved to: ${traversalPath}\n\nPages: 1\nCharacters: 40`,
							error: null,
						},
					],
				},
			});
			assert.equal(receiptsTraversal.length, 1);
			assert.equal(receiptsTraversal[0]!.scope, "snippet");
			assert.equal(receiptsTraversal[0]!.complete, false);
			if (receiptsTraversal[0]!.artifact.kind === "text") {
				assert.equal(receiptsTraversal[0]!.artifact.text.includes(secretBody), false);
			}

			// Direct outside path and missing file inside pi-web-pdf also fall back safely to snippet
			const receiptsOutside = captureReceipts({
				toolCallId: "tc-pdf-outside",
				toolName: "fetch_content",
				isError: false,
				details: {},
				structuredContent: {
					urls: [
						{
							url: "https://example.org/direct-outside.pdf",
							title: "Direct Outside",
							content: `PDF extracted and saved to: ${outsideFile}\nCharacters: 40`,
							error: null,
						},
						{
							url: "https://example.org/missing.pdf",
							title: "Missing Inside",
							content: `PDF extracted and saved to: ${join(pdfDir, `${uniqueTag}-does-not-exist.md`)}\nCharacters: 40`,
							error: null,
						},
					],
				},
			});
			assert.equal(receiptsOutside.length, 2);
			for (const r of receiptsOutside) {
				assert.equal(r.scope, "snippet");
				assert.equal(r.complete, false);
				if (r.artifact.kind === "text") {
					assert.equal(r.artifact.text.includes(secretBody), false);
				}
			}
		} finally {
			rmSync(validPdfMd, { force: true });
			rmSync(outsideFile, { force: true });
		}
	});

	it("2. formatPreparedSourcesSummary includes sourceId column alongside snapshotId and explicit snapshotId hint", () => {
		const workspace = makeTempWorkspace("katip-s2-prep-");
		try {
			const docPath = "outputs/.drafts/sample-draft.md";
			writeFileAtomicSync(join(workspace, docPath), "# Sample\n\nBody.\n");
			const receipts = captureReceipts({
				toolCallId: "tc-f1",
				toolName: "fetch_content",
				isError: false,
				details: {},
				structuredContent: {
					urls: [
						{
							url: "https://example.org/study-1",
							title: "Study One",
							content: "Full text body of study one with quantitative results. ".repeat(30),
							error: null,
						},
					],
				},
			});
			const materialized = materializeSnapshots({
				workspaceRoot: resolveWorkspaceRoot(workspace),
				workspace,
				documentPath: docPath,
				receipts,
			});
			const summary = formatPreparedSourcesSummary({
				documentPath: docPath,
				proposalPath: `${docPath}.claims.proposed.json`,
				materialized,
			});
			const snap = materialized.snapshots[0]!;
			assert.match(summary, /\|\s*snapshotId\s*\|\s*sourceId\s*\|/);
			assert.equal(summary.includes(`\`${snap.id}\``), true);
			assert.equal(summary.includes(`\`${snap.sourceId}\``), true);
			assert.equal(summary.includes('kanit_paketi_kur evidence öğelerinde snapshotId ("n-...") alanını kullanın.'), true);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("3. asama_kaydet accepts inline proposal object without bash and returns exact stepFor(stage, attempt) on idempotent re-commit", async () => {
		const workspace = makeTempWorkspace("katip-s2-stage-");
		try {
			const run = createRun({ workspace, workflow: "literatur", mode: "hizli", topic: "Inline Proposal Testi" });
			const slug = run.slug;
			const h = makeEngineHarness(workspace);

			// Commit plan directly with inline `proposal` (no pre-written .proposed.json, no schemaVersion/stage/attempt)
			const planRes = await h.call({
				islem: "asama_kaydet",
				slug,
				stage: "plan",
				proposal: { protocol: "Hızlı literatür taraması protokolü", queries: ["feedback loop AI"] },
			});
			assert.notEqual(planRes.isError, true, planRes.content[0]?.text);
			const planProposalAbs = join(workspace, "outputs", ".drafts", `${slug}-plan-a1.proposed.json`);
			assert.equal(existsSync(planProposalAbs), true);
			const writtenPlan = JSON.parse(readFileSync(planProposalAbs, "utf8")) as Record<string, unknown>;
			assert.equal(writtenPlan.schemaVersion, 1);
			assert.equal(writtenPlan.stage, "plan");
			assert.equal(writtenPlan.attempt, 1);
			assert.equal(writtenPlan.protocol, "Hızlı literatür taraması protokolü");
			assert.equal((planRes.details.step as { stage: string }).stage, "plan");

			// Advance to evidence via inline proposal
			const evRes = await h.call({
				islem: "asama_kaydet",
				slug,
				stage: "evidence",
				proposal: { summary: "Kanıt toplandı." },
			});
			assert.notEqual(evRes.isError, true, evRes.content[0]?.text);
			assert.equal((evRes.details.step as { stage: string }).stage, "evidence");

			// Re-commit plan (idempotent no-op while evidence is now steps.at(-1)):
			// must return stepFor(updated, "plan", 1), NOT evidence-a1!
			const planAgain = await handleStageCommit({
				workspace,
				slug,
				stage: "plan",
				attempt: 1,
				proposalPath: `outputs/.drafts/${slug}-plan-a1.proposed.json`,
			});
			assert.equal(planAgain.ok, true, planAgain.text);
			const returnedStep = planAgain.details.step as { id: string; stage: string; attempt: number };
			assert.equal(returnedStep.stage, "plan");
			assert.equal(returnedStep.id, "plan-a1");
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("4. rapor_uret resolves [@R...] tokens via resolveScopedPublicationSources and writes draft-aN.proposed.json when draft uncommitted", async () => {
		const workspace = makeTempWorkspace("katip-s2-report-");
		try {
			const run = createRun({ workspace, workflow: "literatur", mode: "hizli", topic: "Rapor Atif Kapsami" });
			const slug = run.slug;
			const wsRoot = resolveWorkspaceRoot(workspace);

			// Commit plan + evidence ONLY (leave draft uncommitted!)
			const p = await handleStageCommit({ workspace, slug, stage: "plan", proposal: { note: "plan" } });
			assert.equal(p.ok, true, p.text);
			const e = await handleStageCommit({ workspace, slug, stage: "evidence", proposal: { note: "evidence" } });
			assert.equal(e.ok, true, e.text);

			// Inventory contains R1 (also in bundle), R2 (cited in synthesis ONLY, not in bundle), and R3 (uncited)
			const inventory: ResearchInventory = {
				schemaVersion: 1,
				slug,
				topic: "Rapor Atif Kapsami",
				createdAt: "2026-11-28T10:00:00.000Z",
				updatedAt: "2026-11-28T10:05:00.000Z",
				queries: { englishQuery: "feedback AI", turkishDirect: "geri bildirim yapay zeka", turkishSynonym: null, extraEnglishQueries: [] },
				channelStats: [{ channel: "openalex", status: "ok", returned: 3, detail: "" }],
				queryLog: [],
				rawCount: 3,
				duplicates: 0,
				records: [
					{
						...extractCanonicalRow(
							{ title: "Feedback Calibration in LLMs", authors: ["Alice Smith"], year: 2025, venue: "ICML", doi: "10.1000/fb.1", url: "https://doi.org/10.1000/fb.1" },
							"openalex",
						),
						recordId: "R1",
						integrity: "clean",
					},
					{
						...extractCanonicalRow(
							{ title: "Self-Correcting Reasoning Agents", authors: ["Bob Jones"], year: 2026, venue: "NeurIPS", arxivId: "2601.12345", url: "https://arxiv.org/abs/2601.12345" },
							"openalex",
						),
						recordId: "R2",
						integrity: "unknown",
					},
					{
						...extractCanonicalRow(
							{ title: "Unrelated Discovery Noise", authors: ["Carol Lee"], year: 2020, venue: "Misc", doi: "10.1000/noise.3" },
							"openalex",
						),
						recordId: "R3",
						integrity: "unknown",
					},
				],
			};
			writeFileAtomicSync(join(workspace, `outputs/.drafts/${slug}-inventory.json`), `${JSON.stringify(inventory, null, 2)}\n`);

			// Create a validated evidence bundle containing ONLY R1's snapshot
			const seedDoc = `outputs/.drafts/${slug}-seed.md`;
			writeFileAtomicSync(join(workspace, seedDoc), "# Seed\n\nFeedback calibration improved accuracy.\n");
			const quote1 = "Iterative feedback reduced calibration error by 31% on reasoning tasks.";
			const receipts = captureReceipts({
				toolCallId: "tc-fb-1",
				toolName: "fetch_content",
				isError: false,
				details: {},
				structuredContent: {
					urls: [
						{
							url: "https://doi.org/10.1000/fb.1",
							title: "Feedback Calibration in LLMs",
							content: `Introduction. ${quote1} ${"Detailed experimental evidence. ".repeat(40)}`,
							error: null,
						},
					],
				},
			});
			const snapId = `n-${sha256(`${JSON.stringify(receipts[0]!.artifact)}\n`).slice(7, 19)}`;
			const bundleOutcome = handleBuildEvidenceBundle({
				workspaceRoot: wsRoot,
				workspace,
				documentPath: seedDoc,
				slug,
				receipts,
				evidenceJudgment: {
					schemaVersion: 1,
					claims: [{ id: "c1", text: "Geri bildirim kalibrasyon hatasını %31 azalttı", critical: true }],
					evidence: [{ claimId: "c1", snapshotId: snapId, quotes: [quote1], assessment: "assessed", verdict: "supports", rationale: "Tam metin." }],
				},
			});
			assert.equal(bundleOutcome.ok, true, bundleOutcome.text);
			const validatedPath = (bundleOutcome.details.written as { validatedPath: string }).validatedPath;

			// Call rapor_uret(autoRevalidate: true) citing BOTH [@R1] and [@R2] while draft-a1 is NOT yet committed
			const reportRes = handleRenderReport({
				workspaceRoot: wsRoot,
				workspace,
				slug,
				validatedBundlePath: validatedPath,
				autoRevalidate: true,
				synthesis: {
					schemaVersion: 1,
					title: "Geri Bildirim Sentezi",
					executiveSummary: ["İki temel çalışma incelendi [@R1; @R2]."],
					includedRecordIds: ["R1", "R2"],
					sections: [
						{
							title: "Temel Bulgular",
							blocks: [
								{ kind: "claim", text: "Yinelemeli geri bildirim kalibrasyon hatasını %31 düşürdü [@R1].", claimIds: ["c1"] },
								{ kind: "context", text: "Öz-düzeltmeli ajanlar ek kazanım gösterdi [@R2]." },
							],
						},
					],
				},
			});
			assert.equal(reportRes.ok, true, reportRes.text);

			const citedText = readFileSync(join(workspace, String(reportRes.details.outputPath)), "utf8");
			assert.equal(/\[@R\d+/.test(citedText), false, `Unresolved [@R...] token remained in cited.md:\n${citedText}`);
			assert.match(citedText, /Feedback Calibration in LLMs/);
			assert.match(citedText, /Self-Correcting Reasoning Agents/);
			assert.equal(citedText.includes("Unrelated Discovery Noise"), false, "Uncited R3 must stay out of bibliography");

			const lintWarnings = (reportRes.details.lint as { warnings: Array<{ code: string; message: string }> }).warnings;
			assert.equal(
				lintWarnings.some((w) => /@R\d+|çözümlenmemiş|unresolved/iu.test(`${w.code} ${w.message}`)),
				false,
				`Expected 0 unresolved citation linter warnings, got: ${JSON.stringify(lintWarnings)}`,
			);

			// draft-a1.proposed.json must be written because draft-a1 was uncommitted
			const draftPropRel = String(reportRes.details.proposalPath);
			assert.match(draftPropRel, new RegExp(`${slug}-draft-a1\\.proposed\\.json$`));
			assert.equal(existsSync(join(workspace, draftPropRel)), true);
			const draftProp = JSON.parse(readFileSync(join(workspace, draftPropRel), "utf8")) as Record<string, unknown>;
			assert.equal(draftProp.schemaVersion, 1);
			assert.equal(draftProp.stage, "draft");
			assert.equal(draftProp.attempt, 1);
			assert.equal(draftProp.markdownPath, reportRes.details.outputPath);
			assert.ok(draftProp.synthesis);
			assert.match(reportRes.text, /draft.*commit/iu);

			// verify-a1.proposed.json must also exist without a stale candidateDigest
			const verifyPropRel = String(reportRes.details.verifyProposalPath);
			assert.equal(existsSync(join(workspace, verifyPropRel)), true);
			const verifyProp = JSON.parse(readFileSync(join(workspace, verifyPropRel), "utf8")) as Record<string, unknown>;
			assert.equal(verifyProp.candidateDigest, undefined);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("5. outer synthesis schema accepts table-only blocks without text and removes Type.Null() from claimIds", () => {
		const workspace = makeTempWorkspace("katip-s2-schema-");
		try {
			const h = makeEngineHarness(workspace);
			const blockProps = (
				(SYNTHESIS_PARAM_SCHEMA as unknown as {
					properties: {
						sections: { items: { properties: { blocks: { items: { properties: Record<string, unknown> } } } } };
					};
				}).properties.sections.items.properties.blocks.items.properties
			);
			const claimIdsSchemaJson = JSON.stringify(blockProps.claimIds);
			assert.equal(claimIdsSchemaJson.includes('"type":"null"'), false, "claimIds outer schema must not include Type.Null()");

			// Table-only block (no `text`) and defensive `claimIds: null` stripped by prepareArguments must pass Pi AJV validation
			const prepared = h.tool.prepareArguments!({
				islem: "rapor_uret",
				slug: "tablo-testi",
				synthesis: {
					schemaVersion: 1,
					title: "Tablo Testi",
					sections: [
						{
							title: "Karşılaştırma",
							blocks: [
								{
									kind: "context",
									claimIds: null,
									table: {
										headers: ["Yöntem", "Skor"],
										rows: [["A", "0.91"]],
										artifactRefs: ["outputs/.drafts/tablo-testi-inventory.json"],
									},
								},
							],
						},
					],
				},
			}) as ToolCall["arguments"];

			const validated = validateToolArguments(h.tool, {
				type: "toolCall",
				id: "tc-table-only",
				name: "katip_arastirma",
				arguments: prepared,
			});
			const syn = validated.synthesis as { sections: Array<{ blocks: Array<Record<string, unknown>> }> };
			assert.equal("text" in syn.sections[0]!.blocks[0]!, false);
			assert.equal("claimIds" in syn.sections[0]!.blocks[0]!, false);
			assert.ok(syn.sections[0]!.blocks[0]!.table);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("6. katip_kesif_yurut summaryText includes TR channel breakdown and compact <=1.5 KB top-15 preview; OpenAlex uses single compact provenance.docs URL", async () => {
		const workspace = makeTempWorkspace("katip-s2-disc-");
		try {
			const discovery = await runBatchDiscovery(
				{
					workspace,
					slug: "geri-bildirim-onizleme",
					topic: "Geri bildirim mekanizmasıyla yapay zekâ",
					englishQuery: "feedback loop AI self correction",
					turkishDirect: "geri bildirim yapay zeka",
					channels: ["openalex", "dergipark", "trdizin", "yoktez", "harman"],
					limitPerChannel: 20,
				},
				{
					searchFn: async (params) => {
						if (params.source === "openalex" && params.query.includes("semantic:")) {
							return {
								totalCount: 18,
								results: Array.from({ length: 18 }, (_, i) => ({
									title: `Feedback Self-Correction Mechanism Study Number ${i + 1}`,
									authors: [`Author${i + 1}, A.`],
									year: 2025 - (i % 4),
									venue: "AI Journal",
									doi: i % 2 === 0 ? `10.1000/fb.${i + 1}` : undefined,
									arxivId: i % 2 === 1 ? `2501.${String(i + 1).padStart(5, "0")}` : undefined,
									abstract: "Feedback loop improves self correction accuracy.",
								})),
							};
						}
						if (params.source === "dergipark" && params.query.includes("geri bildirim")) {
							return {
								totalCount: 2,
								results: [
									{ title: "Yapay Zekada Geri Bildirim Mekanizması", authors: ["Kaya, E."], year: 2024, doi: "10.1000/dp.1" },
									{ title: "Eğitimde Geri Bildirimli Yapay Zeka", authors: ["Demir, S."], year: 2023, doi: "10.1000/dp.2" },
								],
							};
						}
						if (params.source === "trdizin" && params.query.includes("geri bildirim")) {
							return {
								totalCount: 1,
								results: [{ title: "TR Dizin Geri Bildirim Çalışması", authors: ["Yılmaz, A."], year: 2025, doi: "10.1000/trd.1" }],
							};
						}
						return { totalCount: 0, results: [] };
					},
				},
			);

			assert.equal(discovery.inventory.records.length, 21);
			assert.match(discovery.summaryText, /TR kanalları: dergipark=2, trdizin=1, yoktez=0, harman=0/);
			assert.match(discovery.summaryText, /Ön sıralanan ilk 15\/21 kayıt:/);
			assert.match(discovery.summaryText, /R1: \d{4} \| .+ \| .+ \| (?:doi:|arXiv:)/);
			assert.equal(discovery.summaryText.includes("\nR16:"), false, "preview must stop at R15");

			const previewStart = discovery.summaryText.indexOf("TR kanalları:");
			const previewEnd = discovery.summaryText.indexOf("\nSonraki adım:");
			assert.ok(previewStart >= 0 && previewEnd > previewStart);
			const previewSlice = discovery.summaryText.slice(previewStart, previewEnd);
			assert.ok(Buffer.byteLength(previewSlice, "utf8") <= 1500, `preview slice was ${Buffer.byteLength(previewSlice, "utf8")} bytes (>1500)`);

			// OpenAlex provenance.docs should be a single compact URL string instead of a 4-URL array
			globalThis.fetch = (async () =>
				new Response(
					JSON.stringify({
						meta: { count: 1 },
						results: [
							{
								id: "https://openalex.org/W123456",
								doi: "https://doi.org/10.1000/oa.1",
								title: "Compact Provenance Study",
								publication_year: 2025,
							},
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				)) as typeof fetch;

			const oaRes = await searchOpenAlex({ source: "openalex", query: "compact provenance", limit: 1 });
			const prov = oaRes.provenance as { docs: unknown; endpoints: string[] };
			assert.equal(typeof prov.docs, "string");
			assert.equal(prov.docs, "https://developers.openalex.org/");
			assert.equal(Array.isArray(prov.endpoints), true);
			assert.equal(prov.endpoints.length, 1);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});
});
