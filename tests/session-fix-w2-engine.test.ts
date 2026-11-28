import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import type { Tool, ToolCall } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { CapturedReceipt } from "../extensions/research-tools/engine/research-bundle-tool.js";
import { registerResearchEngine } from "../extensions/research-tools/engine/research-engine.js";
import { WorkspaceReceiptStore } from "../extensions/research-tools/engine/research-receipt-store.js";
import { handleBuildEvidenceBundle } from "../extensions/research-tools/engine/research-report-tool.js";
import { buildResearchDirective, registerResearchRun } from "../extensions/research-tools/engine/research-run.js";
import { clearSessionResearchBinding, setSessionResearchBinding } from "../extensions/research-tools/engine/research-session-state.js";
import { handleReviseRun } from "../extensions/research-tools/engine/research-stage-tool.js";
import {
	computeInputDigest,
	createRun,
	extractCanonicalRow,
	readRun,
	resolveWorkspaceRoot,
	sha256,
	submitStage,
	writeFileAtomicSync,
	type EvidenceSnapshot,
	type EvidenceSource,
	type ResearchInventory,
} from "../scripts/lib/research/index.mjs";

afterEach(() => {
	clearSessionResearchBinding();
});

function makeTempWorkspace(prefix = "katip-w2-fix-"): string {
	const root = mkdtempSync(join(tmpdir(), prefix));
	mkdirSync(join(root, "outputs", ".drafts"), { recursive: true });
	return root;
}

function makeEngineHarness(workspace: string, sessionId = "sess-default") {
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

describe("Dalga 2 w2-ext-engine session forensic fixes", () => {
	it("1. isolates receipts across runs, blocks stale untagged receipts, preserves newer untagged receipts, and survives --devam reload", async () => {
		const workspace = makeTempWorkspace("katip-w2-iso-");
		try {
			const oldRun = createRun({ workspace, workflow: "literatur", mode: "kapsam", topic: "Eski Migren Kosusu" });
			const receiptFile = join(workspace, "outputs", ".drafts", ".katip-receipts.jsonl");
			const staleUntagged: CapturedReceipt = {
				toolCallId: "tc-cat-old",
				toolName: "fetch_content",
				capturedAt: "2026-11-21T10:00:00.000Z",
				url: "https://example.org/cat-pufa",
				title: "PUFA Cat Coat Oil (Nov 21)",
				localLabel: null,
				scope: "full_text",
				complete: true,
				completenessEvidence: "tam metin",
				artifact: { kind: "text", text: "Cat coat PUFA oil improved feline gloss significantly." },
				raw: {},
			};
			const oldTagged: CapturedReceipt = {
				toolCallId: "tc-mig-old",
				toolName: "fetch_content",
				capturedAt: "2026-11-22T12:00:00.000Z",
				recordedAt: "2026-11-22T12:00:00.000Z",
				slug: oldRun.slug,
				runId: oldRun.runId,
				sessionId: "sess-old",
				url: "https://example.org/migraine-old",
				title: "Migraine Pipeline Old",
				localLabel: null,
				scope: "full_text",
				complete: true,
				completenessEvidence: "tam metin",
				artifact: { kind: "text", text: "Migraine clinical outcome from prior run." },
				raw: {},
			};
			writeFileSync(
				receiptFile,
				[
					JSON.stringify({ hash: sha256("stale-1"), receipt: staleUntagged }),
					JSON.stringify({ hash: sha256("old-2"), receipt: oldTagged }),
				].join("\n") + "\n",
				"utf8",
			);

			const evRun = createRun({ workspace, workflow: "literatur", mode: "kapsam", topic: "EV Battery Forced Air" });
			setSessionResearchBinding(workspace, { slug: evRun.slug, runId: evRun.runId, workflow: "literatur" });

			const docPath = `outputs/.drafts/${evRun.slug}-draft.md`;
			writeFileAtomicSync(join(workspace, docPath), "# EV Batarya Sogutma\n\nHava sogutma bulgusu.\n");

			// Untagged receipt recorded AFTER evRun.createdAt should stay compatible.
			const freshUntagged: CapturedReceipt = {
				toolCallId: "tc-fresh-untagged",
				toolName: "fetch_content",
				capturedAt: new Date(Date.now() + 500).toISOString(),
				recordedAt: new Date(Date.now() + 500).toISOString(),
				url: "https://example.org/ev-untagged-fresh",
				title: "EV Untagged Fresh Study",
				localLabel: null,
				scope: "full_text",
				complete: true,
				completenessEvidence: "tam metin",
				artifact: { kind: "text", text: "Forced air cooling reduced peak cell temperature by 6.4 K." },
				raw: {},
			};
			const storeDirect = new WorkspaceReceiptStore();
			storeDirect.addReceipts(workspace, [freshUntagged]);

			// Unscoped call in unit tests still sees everything on disk.
			assert.equal(storeDirect.getReceipts(workspace).length, 3);

			const h1 = makeEngineHarness(workspace, "sess-ev-1");
			await h1.emit({
				toolCallId: "tc-ev-1",
				toolName: "fetch_content",
				isError: false,
				structuredContent: {
					urls: [
						{
							url: "https://example.org/ev-battery-2025",
							title: "Forced Air Cooling Battery Pack 2025",
							content: "Z-type air channel lowered maximum temperature difference to 3.1 C.",
							error: null,
						},
					],
				},
			});

			const prep1 = await h1.call({ islem: "kaynak_hazirla", documentPath: docPath });
			assert.notEqual(prep1.isError, true);
			const sources1 = prep1.details.sources as EvidenceSource[];
			assert.equal(sources1.some((s) => s.url === "https://example.org/ev-battery-2025"), true);
			assert.equal(sources1.some((s) => s.url === "https://example.org/ev-untagged-fresh"), true);
			assert.equal(sources1.some((s) => s.url === "https://example.org/cat-pufa"), false, "Nov 21 cat receipt must not leak");
			assert.equal(sources1.some((s) => s.url === "https://example.org/migraine-old"), false, "Prior run receipt must not leak");

			// Simulate --devam reload in a new engine instance and new session without session binding.
			clearSessionResearchBinding();
			const h2 = makeEngineHarness(workspace, "sess-ev-2");
			const prep2 = await h2.call({ islem: "kaynak_hazirla", documentPath: docPath });
			assert.notEqual(prep2.isError, true);
			const sources2 = prep2.details.sources as EvidenceSource[];
			assert.equal(sources2.some((s) => s.url === "https://example.org/ev-battery-2025"), true);
			assert.equal(sources2.some((s) => s.url === "https://example.org/cat-pufa"), false);
			assert.equal(sources2.some((s) => s.url === "https://example.org/migraine-old"), false);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("2. aligns kanit_paketi_kur & inceleme_kaydet schemas (quote occurrence, strips integrity, defaults optional review arrays) and compacts kaynak_hazirla", async () => {
		const workspace = makeTempWorkspace("katip-w2-schema-");
		try {
			const run = createRun({ workspace, workflow: "literatur", mode: "kapsam", topic: "Termal Yonetim" });
			const slug = run.slug;
			setSessionResearchBinding(workspace, { slug, runId: run.runId, workflow: "literatur" });

			const docPath = `outputs/.drafts/${slug}-draft.md`;
			writeFileAtomicSync(join(workspace, docPath), "# Termal Yonetim\n\nAna bulgu.\n");

			const h = makeEngineHarness(workspace, "sess-schema");
			// Emit 8 receipts to confirm compact kaynak_hazirla text size.
			for (let i = 1; i <= 8; i += 1) {
				await h.emit({
					toolCallId: `tc-f-${i}`,
					toolName: "fetch_content",
					isError: false,
					structuredContent: {
						urls: [
							{
								url: `https://example.org/thermal-${i}`,
								title: `Thermal Management Paper ${i}`,
								content:
									i === 1
										? "Repeated finding: temperature dropped by 4.2 K. Repeated finding: temperature dropped by 4.2 K."
										: `Paper ${i} detailed thermal analysis text. `.repeat(15),
								error: null,
							},
						],
					},
				});
			}

			const prep = await h.call({ islem: "kaynak_hazirla", documentPath: docPath });
			assert.notEqual(prep.isError, true);
			const text = prep.content[0]!.text;
			assert.equal(text.length < 3000, true, `kaynak_hazirla output should be compact, got ${text.length} chars`);
			assert.match(text, /Kaynak: 8 · Snapshot: 8/);
			assert.match(text, /kanit_paketi_kur/);
			assert.match(text, new RegExp(`${slug}-draft\\.md\\.claims\\.proposed\\.json`));
			assert.equal(text.includes("kendiniz eklemelisiniz"), false);
			assert.equal(text.includes('"contentHash"'), false, "must not dump full raw snapshot JSON inline");
			assert.equal(String(prep.details.note).includes("kendiniz eklemelisiniz"), false);

			const snapshots = prep.details.snapshots as EvidenceSnapshot[];
			const snap1 = snapshots.find((s) => {
				const art = JSON.parse(readFileSync(join(workspace, s.artifactPath), "utf8")) as { text?: string };
				return art.text?.includes("4.2 K");
			})!;
			const snap2 = snapshots.find((s) => s.id !== snap1.id)!;

			// Call kanit_paketi_kur with { quote, occurrence: 1 }, stray disallowed integrity field, and unassessable without explicit verdict.
			const bundleRes = await h.call({
				islem: "kanit_paketi_kur",
				documentPath: docPath,
				evidenceJudgment: {
					schemaVersion: 1,
					claims: [{ id: "c1", text: "Sicaklik 4.2 K dustu", critical: true }],
					evidence: [
						{
							claimId: "c1",
							snapshotId: snap1.id,
							quotes: [{ quote: "temperature dropped by 4.2 K.", occurrence: 1 }],
							assessment: "assessed",
							verdict: "supports",
							rationale: "Ikinci eslesme ile birebir dogrulandi.",
							integrity: "clean",
							integrityEvidenceRef: "n-000000000000",
						},
						{
							claimId: "c1",
							snapshotId: snap2.id,
							assessment: "unassessable",
							rationale: "Erisim sinirli.",
						},
					],
				},
			});
			assert.notEqual(bundleRes.isError, true, bundleRes.content[0]?.text);

			// Calling inceleme_kaydet omitting strengths, questions, and revisionPlan must pass both tool validation and runtime validator.
			const revRes = await h.call({
				islem: "inceleme_kaydet",
				slug,
				review: {
					schemaVersion: 1,
					summary: "Yapisal inceleme tamamlandi.",
					findings: [],
					decision: "Yayinlanabilir.",
				},
			});
			assert.notEqual(revRes.isError, true, revRes.content[0]?.text);
			const propPath = String(revRes.details.proposalPath);
			const savedReview = JSON.parse(readFileSync(join(workspace, propPath), "utf8")) as {
				review: { strengths: unknown[]; questions: unknown[]; revisionPlan: unknown[] };
			};
			assert.deepEqual(savedReview.review.strengths, []);
			assert.deepEqual(savedReview.review.questions, []);
			assert.deepEqual(savedReview.review.revisionPlan, []);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("3. auto-links integrityEvidenceRef from observed source:integrity snapshots and reconciled inventory without W_INTEGRITY_UNRESOLVED", async () => {
		const wsObserved = makeTempWorkspace("katip-w2-int-obs-");
		const wsInventory = makeTempWorkspace("katip-w2-int-inv-");
		try {
			// Path A: observed katip_science_database_search(source: "integrity") snapshot, no inventory.
			const docA = "outputs/.drafts/obs-doc.md";
			writeFileAtomicSync(join(wsObserved, docA), "# Observed Integrity\n\nBulgular.\n");
			const hA = makeEngineHarness(wsObserved, "sess-obs");
			const quoteA = "Forced-air baffle design reduced hotspot temperature by 5.8 K.";
			await hA.emit({
				toolCallId: "tc-fetch-a",
				toolName: "fetch_content",
				isError: false,
				structuredContent: {
					urls: [
						{
							url: "https://doi.org/10.1000/ev.clean.1",
							title: "EV Baffle Cooling",
							content: `Introduction. ${quoteA} Conclusion.`,
							error: null,
						},
					],
				},
			});
			await hA.emit({
				toolCallId: "tc-int-a",
				toolName: "katip_science_database_search",
				isError: false,
				details: {
					schema: "katip.scienceDatabaseSearch.v1",
					source: "integrity",
					mode: "integrity",
					query: "10.1000/ev.clean.1",
					results: [{ doi: "10.1000/ev.clean.1", status: "clean", isRetracted: false, notices: [], url: "https://doi.org/10.1000/ev.clean.1" }],
				},
			});
			const prepA = await hA.call({ islem: "kaynak_hazirla", documentPath: docA });
			const fetchSnapA = (prepA.details.snapshots as EvidenceSnapshot[]).find((s) => s.scope === "full_text")!;
			const intSnapA = (prepA.details.snapshots as EvidenceSnapshot[]).find((s) => s.id !== fetchSnapA.id)!;

			const resA = await hA.call({
				islem: "kanit_paketi_kur",
				documentPath: docA,
				evidenceJudgment: {
					schemaVersion: 1,
					claims: [{ id: "c1", text: "Hotspot 5.8 K azaldi", critical: true }],
					evidence: [{ claimId: "c1", snapshotId: fetchSnapA.id, quotes: [quoteA], assessment: "assessed", verdict: "supports", rationale: "Tam metin kaniti." }],
				},
			});
			assert.notEqual(resA.isError, true, resA.content[0]?.text);
			assert.equal(resA.details.verdict, "PASS");
			assert.deepEqual(resA.details.warnings, []);
			const valA = JSON.parse(readFileSync(join(wsObserved, (resA.details.written as { validatedPath: string }).validatedPath), "utf8")) as {
				bundle: { sources: EvidenceSource[] };
			};
			const cleanSrcA = valA.bundle.sources.find((s) => s.url === "https://doi.org/10.1000/ev.clean.1")!;
			assert.equal(cleanSrcA.integrity, "clean");
			assert.equal(cleanSrcA.integrityEvidenceRef, intSnapA.id);

			// Path B: reconciled inventory integrity records (clean + corrected), no separate source:integrity call.
			const slugB = "inv-int-test";
			const inv: ResearchInventory = {
				schemaVersion: 1,
				slug: slugB,
				topic: "Envanter Butunluk",
				createdAt: "2026-11-28T10:00:00.000Z",
				updatedAt: "2026-11-28T10:05:00.000Z",
				queries: { englishQuery: "battery", turkishDirect: "batarya", turkishSynonym: null, extraEnglishQueries: [] },
				channelStats: [{ channel: "openalex", status: "ok", returned: 2, detail: "" }],
				queryLog: [],
				rawCount: 2,
				duplicates: 0,
				records: [
					{
						...extractCanonicalRow({ title: "Clean Study", doi: "10.1000/inv.clean", url: "https://example.org/inv-clean", year: 2025 }, "openalex"),
						recordId: "R1",
						integrity: "clean",
					},
					{
						...extractCanonicalRow({ title: "Corrected Study", doi: "10.1000/inv.corr", url: "https://example.org/inv-corr", year: 2024 }, "openalex"),
						recordId: "R2",
						integrity: "corrected",
					},
				],
			};
			writeFileAtomicSync(join(wsInventory, `outputs/.drafts/${slugB}-inventory.json`), JSON.stringify(inv, null, 2));
			const docB = `outputs/.drafts/${slugB}-draft.md`;
			writeFileAtomicSync(join(wsInventory, docB), "# Envanter Butunluk\n\nBulgular.\n");
			const q1 = "Battery pack achieved uniform temperature within 2.5 K.";
			const q2 = "Erratum confirmed inlet airflow rate of 0.04 m3/s.";
			const receiptsB: CapturedReceipt[] = [
				{
					toolCallId: "tc-b1",
					toolName: "fetch_content",
					capturedAt: "2026-11-28T10:10:00.000Z",
					url: "https://example.org/inv-clean",
					title: "Clean Study",
					localLabel: null,
					scope: "full_text",
					complete: true,
					completenessEvidence: "tam metin",
					artifact: { kind: "text", text: `Start. ${q1} End.` },
					raw: {},
				},
				{
					toolCallId: "tc-b2",
					toolName: "fetch_content",
					capturedAt: "2026-11-28T10:11:00.000Z",
					url: "https://example.org/inv-corr",
					title: "Corrected Study",
					localLabel: null,
					scope: "full_text",
					complete: true,
					completenessEvidence: "tam metin",
					artifact: { kind: "text", text: `Start. ${q2} End.` },
					raw: {},
				},
			];
			const wsRootB = resolveWorkspaceRoot(wsInventory);
			const resB = handleBuildEvidenceBundle({
				workspaceRoot: wsRootB,
				workspace: wsInventory,
				documentPath: docB,
				receipts: receiptsB,
				evidenceJudgment: {
					schemaVersion: 1,
					claims: [
						{ id: "c1", text: "Sicaklik 2.5 K icinde dengelendi", critical: true },
						{ id: "c2", text: "Hava debisi 0.04 m3/s olarak duzeltildi", critical: false },
					],
					evidence: [
						{ claimId: "c1", snapshotId: `n-${sha256(`${JSON.stringify(receiptsB[0]!.artifact)}\n`).slice(7, 19)}`, quotes: [q1], assessment: "assessed", verdict: "supports", rationale: "Clean DOI." },
						{ claimId: "c2", snapshotId: `n-${sha256(`${JSON.stringify(receiptsB[1]!.artifact)}\n`).slice(7, 19)}`, quotes: [q2], assessment: "assessed", verdict: "supports", rationale: "Corrected DOI." },
					],
				},
			});
			assert.equal(resB.ok, true, resB.text);
			assert.equal(resB.details.verdict, "PASS");
			assert.deepEqual(resB.details.warnings, []);
			const valB = JSON.parse(readFileSync(join(wsInventory, (resB.details.written as { validatedPath: string }).validatedPath), "utf8")) as {
				bundle: { sources: EvidenceSource[]; snapshots: EvidenceSnapshot[] };
			};
			assert.equal(valB.bundle.sources.length, 2, "must not add extra dummy sources to bundle.sources");
			const sClean = valB.bundle.sources.find((s) => s.doi === "10.1000/inv.clean")!;
			const sCorr = valB.bundle.sources.find((s) => s.doi === "10.1000/inv.corr")!;
			assert.equal(sClean.integrity, "clean");
			assert.ok(sClean.integrityEvidenceRef);
			assert.equal(sCorr.integrity, "corrected");
			assert.ok(sCorr.integrityEvidenceRef);
			assert.equal(valB.bundle.snapshots.some((sn) => sn.id === sClean.integrityEvidenceRef && sn.origin === "tool_output"), true);
			assert.equal(valB.bundle.snapshots.some((sn) => sn.id === sCorr.integrityEvidenceRef && sn.origin === "tool_output"), true);
		} finally {
			rmSync(wsObserved, { recursive: true, force: true });
			rmSync(wsInventory, { recursive: true, force: true });
		}
	});

	it("4. branches buildResearchDirective cleanly for literatur and activates subagent in before_agent_start", () => {
		const directive = buildResearchDirective({
			slug: "ev-batarya",
			workflow: "literatur",
			mode: "kapsam",
			attempt: 1,
			stage: "plan",
			next: "plan",
			statePath: "outputs/.plans/ev-batarya.state.json",
		});
		assert.match(directive, /rapor_uret/);
		assert.match(directive, /draft-a1\.proposed\.json/);
		assert.match(directive, /verify-a1\.proposed\.json/);
		assert.equal(directive.includes('markdown: "outputs/.drafts/<slug>-cited.md"'), false, "must not show contradictory free-Markdown verify snippet for literatur");
		assert.match(directive, /block\.kind: "claim"/);
		assert.match(directive, /kind: "context"/);
		assert.match(directive, /## Kapsam Tablosu/);
		assert.match(directive, /## Kanıt Boşlukları/);
		assert.match(directive, /## Açık Sorular/);
		assert.match(directive, /## Kaynakça/);
		assert.match(directive, /\[@R30\]/);
		assert.match(directive, /includedRecordIds/);
		assert.match(directive, /citedRecordIds/);
		for (const op of ["asama_once", "asama_kaydet", "kaynak_hazirla", "kanit_paketi_kur", "rapor_uret", "inceleme_kaydet", "revize", "teslim"]) {
			assert.equal(directive.includes(op), true, `literatur directive must include ${op}`);
		}
		assert.equal(directive.includes("katip arastirma asama"), false, "literatur directive should not push bash CLI");

		// Check before_agent_start tool activation includes subagent alongside web tools.
		const ws = makeTempWorkspace("katip-w2-run-");
		try {
			const handlers = new Map<string, (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown>();
			let activeTools = ["read", "write", "katip_arastirma"];
			const allTools = [
				{ name: "read" },
				{ name: "write" },
				{ name: "katip_arastirma" },
				{ name: "web_search" },
				{ name: "fetch_content" },
				{ name: "source_check" },
				{ name: "get_search_content" },
				{ name: "subagent" },
				{ name: "subagent_status" },
			];
			const fakePi = {
				on(name: string, fn: (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown) {
					handlers.set(name, fn);
				},
				appendEntry() {},
				registerTool() {},
				getAllTools: () => allTools,
				getActiveTools: () => activeTools,
				setActiveTools: (names: string[]) => {
					activeTools = names;
				},
			};
			registerResearchRun(fakePi as unknown as ExtensionAPI);
			const ctx = { cwd: ws, ui: { notify() {} }, sessionManager: { getSessionId: () => "sess-sub" } };
			handlers.get("input")!({ type: "input", text: "/literatur kapsam EV batarya", source: "user" }, ctx);
			const beforeEvent: Record<string, unknown> = {
				type: "before_agent_start",
				messageType: "user",
				prompt: "/literatur kapsam EV batarya",
				systemPrompt: "",
				systemPromptOptions: { sections: {} },
			};
			handlers.get("before_agent_start")!(beforeEvent, ctx);
			assert.equal(activeTools.includes("web_search"), true);
			assert.equal(activeTools.includes("fetch_content"), true);
			assert.equal(activeTools.includes("subagent"), true);
			assert.equal(activeTools.includes("subagent_status"), true);
			const sections = (beforeEvent.systemPromptOptions as { sections: Record<string, string> }).sections;
			assert.match(sections.katip_research ?? "", /Literatür sentez ve rapor sözleşmesi/);
		} finally {
			rmSync(ws, { recursive: true, force: true });
		}
	});

	it("5. handleReviseRun supports revising directly from verify stage on activeAttempt", async () => {
		const workspace = makeTempWorkspace("katip-w2-rev-");
		try {
			const run = createRun({ workspace, workflow: "literatur", mode: "kapsam", topic: "Revize Verify Testi" });
			const slug = run.slug;
			const commit = async (stage: "plan" | "evidence" | "draft" | "verify", payload: Record<string, unknown>) => {
				const rel = `outputs/.drafts/${slug}-${stage}-a1.proposed.json`;
				writeFileAtomicSync(join(workspace, rel), JSON.stringify({ schemaVersion: 1, stage, attempt: 1, ...payload }));
				return submitStage({ workspace, slug, stage, attempt: 1, proposalPath: rel, inputDigest: computeInputDigest(readRun(workspace, slug), stage, 1) });
			};
			const syn = {
				schemaVersion: 1,
				title: "Revize Verify Testi",
				sections: [{ title: "Bulgular", blocks: [{ kind: "context", text: "Baglam metni." }] }],
			};
			await commit("plan", {});
			await commit("evidence", {});
			const afterDraft = await commit("draft", { synthesis: syn });
			const draftHash = afterDraft.steps.at(-1)!.commitHash;
			await commit("verify", { candidateDigest: draftHash, synthesis: syn });

			const revised = await handleReviseRun({ workspace, slug, reason: "PRISMA aritmetigi duzeltilecek" });
			assert.equal(revised.ok, true, revised.text);
			assert.equal(revised.details.attempt, 2);
			assert.equal(revised.details.next, "draft");
			assert.equal(existsSync(join(workspace, `outputs/.plans/${slug}.state.json`)), true);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});
});
