import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { visibleWidth } from "@earendil-works/pi-tui";

import { writeFileAtomicSync, type ResearchInventory } from "../scripts/lib/research/index.mjs";
import { runBatchDiscovery } from "../extensions/research-tools/engine/batch-discovery.js";
import { runBatchReconcile } from "../extensions/research-tools/engine/batch-reconcile.js";
import { runBatchScrape } from "../extensions/research-tools/engine/batch-scrape.js";
import { formatDuration } from "../extensions/research-tools/ui/builtin-tool-renderers.js";
import { installKatipEditor, KatipEditor } from "../extensions/research-tools/ui/editor.js";
import {
	buildProgressCardRows,
	createToolProgressReporter,
	extractToolProgress,
	TOOL_PROGRESS_KIND,
} from "../extensions/research-tools/ui/tool-progress.js";
import { resolveKatipToolRenderer } from "../extensions/research-tools/ui/tool-renderers.js";

const mockTheme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
	getBgAnsi: () => "",
} as any;

function makeTempWorkspace(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

describe("live tool progress & TUI feedback", () => {
	it("formatDuration formats ms, seconds, and minutes cleanly", () => {
		assert.equal(formatDuration(84), "84 ms");
		assert.equal(formatDuration(1240), "1.2 sn");
		assert.equal(formatDuration(120_000), "2 dk");
		assert.equal(formatDuration(356_600), "5 dk 57 sn");
	});

	it("createToolProgressReporter emits initial, throttled, forced, stage, chip, and heartbeat updates cleanly", async () => {
		const emitted: Array<{ text: string; details: unknown }> = [];
		const reporter = createToolProgressReporter(
			(partial) => {
				emitted.push({
					text: partial.content[0]?.text ?? "",
					details: partial.details,
				});
			},
			{
				initialPhase: "Başlangıç",
				detail: "hazırlık",
				heartbeatMs: 50,
				minEmitIntervalMs: 80,
				stages: [{ id: "s1", label: "Adım 1", status: "running", completed: 0, total: 2 }],
			},
		);

		try {
			assert.equal(emitted.length, 1);
			const first = extractToolProgress(emitted[0]!.details)!;
			assert.equal(first.kind, TOOL_PROGRESS_KIND);
			assert.equal(first.phase, "Başlangıç");
			assert.equal(first.tick, 0);

			reporter.setChip("openalex", "ok", 8);
			reporter.setStage("s1", { status: "done", completed: 2, total: 2 }, { force: true });
			reporter.update({ phase: "İkinci Aşama", completed: 2, total: 2 });

			const latest = extractToolProgress(emitted[emitted.length - 1]!.details)!;
			assert.equal(latest.phase, "İkinci Aşama");
			assert.equal(latest.chips?.[0]?.status, "ok");
			assert.equal(latest.chips?.[0]?.count, 8);
			assert.equal(latest.stages?.[0]?.status, "done");

			await new Promise((r) => setTimeout(r, 130));
			const afterHeartbeat = extractToolProgress(emitted[emitted.length - 1]!.details)!;
			assert.ok(afterHeartbeat.tick >= 1, `expected heartbeat tick >= 1, got ${afterHeartbeat.tick}`);
		} finally {
			reporter.stop();
		}

		const countAfterStop = emitted.length;
		reporter.update({ phase: "Yoksayılmalı" }, { force: true });
		await new Promise((r) => setTimeout(r, 70));
		assert.equal(emitted.length, countAfterStop);

		// No-op reporter without onUpdate
		const silent = createToolProgressReporter(undefined, { initialPhase: "Sessiz" });
		silent.setChip("pubmed", "ok", 3);
		assert.equal(silent.snapshot().chips?.[0]?.count, 3);
		silent.stop();
	});

	it("renders rich partial progress cards within terminal width and avoids duplicate renderCall working text", () => {
		const snap = {
			kind: TOOL_PROGRESS_KIND,
			phase: "DOI erişimi ve bütünlük denetleniyor",
			detail: "arXiv 3/10 · SciDB 2/10 · Unpaywall 4/10",
			completed: 9,
			total: 30,
			startedAt: Date.now() - 12_500,
			elapsedMs: 12_500,
			tick: 2,
			stages: [
				{ id: "a", label: "arXiv kimlik", status: "done" as const },
				{ id: "b", label: "Künye→DOI", status: "skipped" as const },
				{ id: "c", label: "DOI erişim", status: "running" as const, completed: 9, total: 30 },
				{ id: "d", label: "Bütünlük", status: "pending" as const },
			],
			chips: [
				{ label: "openalex", status: "ok" as const, count: 8 },
				{ label: "core", status: "error" as const },
				{ label: "trdizin", status: "running" as const },
			],
			stats: ["SciDB: 2", "OA: 4"],
		};

		const compactRows = buildProgressCardRows(snap, mockTheme, { expanded: false });
		assert.ok(compactRows[0]!.left.includes("█"));
		assert.ok(compactRows[0]!.left.includes("%30"));
		assert.equal(compactRows[0]!.right, "12.5 sn");
		assert.ok(compactRows.some((r) => r.left.includes("✓ arXiv kimlik")));
		assert.ok(compactRows.some((r) => r.left.includes("bekliyor: trdizin")));

		for (const toolName of [
			"katip_kesif_yurut",
			"katip_kimlik_uzlastir",
			"katip_kaynak_tara",
			"katip_arastirma",
			"katip_science_database_search",
		]) {
			const renderer = resolveKatipToolRenderer(toolName)!;
			assert.ok(renderer);
			const state: Record<string, unknown> = {};
			const partial = renderer.renderResult!(
				{ content: [{ type: "text", text: "progress" }], details: { progress: snap } } as any,
				{ expanded: false, isPartial: true },
				mockTheme,
				{ args: {}, toolCallId: toolName, cwd: ".", outputPad: 1, state } as any,
			);
			assert.equal(state.hasLiveProgress, true);
			const callComp = renderer.renderCall!(
				{ slug: "test-slug", source: "openalex", query: "test", islem: "baslat" },
				mockTheme,
				{ isPartial: true, expanded: false, outputPad: 1, state } as any,
			);
			assert.equal(callComp.render(80).join("\n").includes("◔ çalışıyor..."), false);

			for (const width of [36, 60, 80, 120]) {
				for (const line of [...callComp.render(width), ...partial.render(width)]) {
					assert.ok(visibleWidth(line) <= width, `${toolName} exceeds width=${width}: ${visibleWidth(line)}`);
				}
			}

			// Fallback when details has no structured progress
			const fallbackPartial = renderer.renderResult!(
				{ content: [{ type: "text", text: "" }], details: undefined } as any,
				{ expanded: false, isPartial: true },
				mockTheme,
				{ args: {}, toolCallId: toolName, cwd: ".", outputPad: 1 } as any,
			);
			assert.ok(fallbackPartial.render(80).join("\n").includes("çalışıyor"));
		}
	});

	it("runBatchDiscovery, runBatchReconcile, and runBatchScrape emit live progress and respect AbortSignal", async () => {
		const workspace = makeTempWorkspace("katip-progress-batch-");
		try {
			const discoveryUpdates: number[] = [];
			const discReporter = createToolProgressReporter(
				(p) => {
					const snap = extractToolProgress(p.details);
					if (snap && typeof snap.completed === "number") discoveryUpdates.push(snap.completed);
				},
				{ initialPhase: "Keşif", minEmitIntervalMs: 0 },
			);
			try {
				await runBatchDiscovery(
					{
						workspace,
						slug: "kedi-tuy",
						englishQuery: "cat coat health",
						turkishDirect: "kedi tüy sağlığı",
						channels: ["openalex", "pubmed"],
					},
					{
						progress: discReporter,
						searchFn: async () => ({
							results: [{ title: "Cat Coat Nutrition", authors: ["Doe, J."], year: 2024, doi: "10.1000/cat.1" }],
						}),
					},
				);
			} finally {
				discReporter.stop();
			}
			assert.ok(discoveryUpdates.some((n) => n > 0));

			const reconcileUpdates: string[] = [];
			const recReporter = createToolProgressReporter(
				(p) => {
					const snap = extractToolProgress(p.details);
					if (snap) reconcileUpdates.push(snap.phase);
				},
				{ initialPhase: "Uzlaştırma", minEmitIntervalMs: 0 },
			);
			try {
				await runBatchReconcile(
					{ workspace, slug: "kedi-tuy" },
					{
						progress: recReporter,
						unpaywallEmail: "test@example.com",
						searchFn: async (params) => {
							if (params.source === "scidb") return { mode: "doi", results: [], doiNotInSciDb: true };
							if (params.source === "unpaywall") return { results: [{ isOpenAccess: true, pdfUrl: "https://oa.example/cat.pdf" }] };
							if (params.source === "integrity") return { results: [{ doi: "10.1000/cat.1", status: "clean" }] };
							return { results: [] };
						},
					},
				);
			} finally {
				recReporter.stop();
			}
			assert.ok(reconcileUpdates.some((p) => p.includes("DOI erişimi")));
			assert.ok(reconcileUpdates.some((p) => p.includes("tekilleştirilip kaydediliyor")));

			const scrapeUpdates: string[] = [];
			const scrapeReporter = createToolProgressReporter(
				(p) => {
					const snap = extractToolProgress(p.details);
					if (snap) scrapeUpdates.push(snap.phase);
				},
				{ initialPhase: "Scrape", minEmitIntervalMs: 0 },
			);
			try {
				await runBatchScrape(
					{
						workspace,
						slug: "kedi-scrape",
						turkishDirect: "kedi tüy",
						englishDirect: "cat coat",
						skipSciDb: true,
					},
					{
						progress: scrapeReporter,
						unpaywallEmail: null,
						searchFn: async (params) => {
							if (params.source === "openalex" && params.query.startsWith("cat coat")) {
								return { results: [{ title: "Cat Coat Study", authors: ["Doe, J."], year: 2024, doi: "10.1000/cat.scrape" }] };
							}
							return { results: [] };
						},
					},
				);
			} finally {
				scrapeReporter.stop();
			}
			assert.ok(scrapeUpdates.some((p) => p.includes("26 keşif kanalı") || p.includes("20 keşif kanalı")));
			assert.ok(scrapeUpdates.some((p) => p.includes("DOI matrisi")));

			// AbortSignal stops before network calls
			const ac = new AbortController();
			ac.abort();
			let called = 0;
			const seedInv: ResearchInventory = {
				schemaVersion: 1,
				slug: "abort-test",
				topic: "t",
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
				rawCount: 0,
				duplicates: 0,
				queries: { englishQuery: "a", turkishDirect: "b", turkishSynonym: null, extraEnglishQueries: [] },
				channelStats: [],
				queryLog: [],
				records: [],
			};
			writeFileAtomicSync(join(workspace, "outputs", ".drafts", "abort-test-inventory.json"), `${JSON.stringify(seedInv)}\n`);
			await assert.rejects(
				() => runBatchReconcile({ workspace, slug: "abort-test" }, { signal: ac.signal, searchFn: async () => { called += 1; return {}; } }),
				/iptal edildi/,
			);
			assert.equal(called, 0);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("KatipEditor tracks parallel tools via tool_execution_update without premature 'Yanıt sentezleniyor...'", () => {
		const handlers = new Map<string, Array<(event?: unknown) => void>>();
		const fakePi = {
			on(event: string, cb: (event?: unknown) => void) {
				const list = handlers.get(event) ?? [];
				list.push(cb);
				handlers.set(event, list);
			},
		} as any;

		let editorFactory: ((tui: any, theme: any, kb: any) => KatipEditor) | undefined;
		const fakeTui = { requestRender: () => undefined, terminal: { rows: 24, columns: 100 } } as any;
		const fakeCtx = {
			hasUI: true,
			mode: "tui",
			cwd: process.cwd(),
			model: { provider: "openai", id: "gpt-5" },
			ui: {
				theme: mockTheme,
				setEditorComponent: (fn: any) => { editorFactory = fn; },
				setWorkingVisible: () => undefined,
				setWorkingMessage: () => undefined,
				setWorkingIndicator: () => undefined,
				setHiddenThinkingLabel: () => undefined,
			},
		} as any;

		assert.equal(installKatipEditor(fakePi, fakeCtx), true);
		const editorTheme = {
			borderColor: (s: string) => s,
			selectList: {
				selectedPrefix: (s: string) => s,
				selectedText: (s: string) => s,
				description: (s: string) => s,
				scrollInfo: (s: string) => s,
				noMatch: (s: string) => s,
			},
		};
		const editor = editorFactory!(fakeTui, editorTheme, { matches: () => false } as any);

		try {
			for (const cb of handlers.get("agent_start") ?? []) cb();
			for (const cb of handlers.get("tool_execution_start") ?? []) {
				cb({ toolCallId: "t1", toolName: "web_search" });
				cb({ toolCallId: "t2", toolName: "katip_kimlik_uzlastir" });
			}
			for (const cb of handlers.get("tool_execution_update") ?? []) {
				cb({
					toolCallId: "t2",
					toolName: "katip_kimlik_uzlastir",
					partialResult: {
						details: {
							progress: {
								kind: TOOL_PROGRESS_KIND,
								phase: "DOI erişimi",
								completed: 5,
								total: 10,
								startedAt: Date.now(),
								elapsedMs: 0,
								tick: 1,
							},
						},
					},
				});
			}

			// First tool finishes while t2 is still running
			for (const cb of handlers.get("tool_execution_end") ?? []) {
				cb({ toolCallId: "t1", toolName: "web_search" });
			}
			const midBorder = editor.render(100)[0]!;
			assert.ok(midBorder.includes("DOI erişimi (5/10 · %50)"), `got: ${midBorder}`);
			assert.equal(midBorder.includes("Yanıt sentezleniyor"), false);

			// Second tool finishes
			for (const cb of handlers.get("tool_execution_end") ?? []) {
				cb({ toolCallId: "t2", toolName: "katip_kimlik_uzlastir" });
			}
			const endBorder = editor.render(100)[0]!;
			assert.ok(endBorder.includes("Yanıt sentezleniyor..."), `got: ${endBorder}`);
		} finally {
			for (const cb of handlers.get("agent_settled") ?? []) cb();
			editor.dispose();
		}
	});

	it("renders blocked progress chips and blocked science database results with warning glyph", () => {
		const snap = {
			kind: TOOL_PROGRESS_KIND,
			phase: "Kanallar taranıyor",
			completed: 2,
			total: 3,
			startedAt: Date.now() - 1000,
			elapsedMs: 1000,
			tick: 1,
			chips: [
				{ label: "openalex", status: "ok" as const, count: 4 },
				{ label: "trdizin", status: "blocked" as const },
				{ label: "harman", status: "running" as const },
			],
		};

		const rows = buildProgressCardRows(snap, mockTheme, { expanded: true });
		assert.ok(rows.some((r) => r.left.includes("⚠ trdizin")));
		assert.ok(rows.some((r) => r.left.includes("✓ openalex(4)")));

		const renderer = resolveKatipToolRenderer("katip_science_database_search")!;
		assert.ok(renderer);
		const blockedComp = renderer.renderResult!(
			{
				content: [{ type: "text", text: JSON.stringify({ source: "trdizin", blocked: true, status: "blocked", error: "HTTP 403", results: [] }) }],
				details: { source: "trdizin", blocked: true, status: "blocked", error: "HTTP 403", results: [] },
			} as any,
			{ expanded: false, isPartial: false },
			mockTheme,
			{ args: { source: "trdizin" }, toolCallId: "sb1", cwd: ".", outputPad: 1, state: {} } as any,
		);
		const rendered = blockedComp.render(100).join("\n");
		assert.ok(rendered.includes("⚠ trdizin · erişim engeli"), `got: ${rendered}`);
		assert.equal(rendered.includes("✓ trdizin"), false);
		assert.ok(rendered.includes("HTTP 403"), `got: ${rendered}`);
	});

	it("renderEngineResult renders hizli_yayinla verificationStatus badge, stats, and finalPath/provenancePath cleanly", () => {
		const renderer = resolveKatipToolRenderer("katip_arastirma")!;
		assert.ok(renderer);

		const passNotesComp = renderer.renderResult!(
			{
				content: [{ type: "text", text: "Hızlı tarama yayınlandı (PASS WITH NOTES)" }],
				details: {
					action: "hizli_yayinla",
					verificationStatus: "PASS WITH NOTES",
					finalPath: "outputs/migren-hizli.md",
					provenancePath: "outputs/migren-hizli.provenance.md",
					stats: { uniqueCount: 42, passingCount: 6, fullTextCount: 4 },
				},
			} as any,
			{ expanded: false, isPartial: false },
			mockTheme,
			{ args: { islem: "hizli_yayinla", slug: "migren" }, toolCallId: "hy-1", cwd: ".", outputPad: 1, state: {} } as any,
		);
		const compact = passNotesComp.render(110).join("\n");
		assert.ok(compact.includes("◆ PASS WITH NOTES"), `got: ${compact}`);
		assert.ok(compact.includes("42 tekil"), `got: ${compact}`);
		assert.ok(compact.includes("6 eşik üstü"), `got: ${compact}`);
		assert.ok(compact.includes("4 tam metin"), `got: ${compact}`);
		assert.ok(compact.includes("outputs/migren-hizli.md"), `got: ${compact}`);
		assert.ok(compact.includes("outputs/migren-hizli.provenance.md"), `got: ${compact}`);

		for (const width of [36, 60, 100]) {
			for (const line of passNotesComp.render(width)) {
				assert.ok(visibleWidth(line) <= width, `hizli_yayinla card exceeds width=${width}: ${visibleWidth(line)}`);
			}
		}

		for (const status of ["PASS", "BLOCKED"] as const) {
			const comp = renderer.renderResult!(
				{
					content: [{ type: "text", text: `Durum: ${status}` }],
					details: {
						verificationStatus: status,
						finalPath: "outputs/test-hizli.md",
						provenancePath: "outputs/test-hizli.provenance.md",
						stats: { uniqueCount: 10, passingCount: status === "BLOCKED" ? 0 : 3, fullTextCount: 1 },
					},
				} as any,
				{ expanded: true, isPartial: false },
				mockTheme,
				{ args: {}, toolCallId: `hy-${status}`, cwd: ".", outputPad: 1, state: {} } as any,
			);
			const out = comp.render(100).join("\n");
			assert.ok(out.includes(`◆ ${status}`), `missing badge ${status}: ${out}`);
			assert.ok(out.includes("outputs/test-hizli.md"), `missing finalPath: ${out}`);
			assert.ok(out.includes("outputs/test-hizli.provenance.md"), `missing provenancePath: ${out}`);
		}
	});
});
