import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";

import researchTools from "../extensions/research-tools.js";
import { collectArtifacts, registerOutputsCommand } from "../extensions/research-tools/commands/project.js";
import { registerReferenceCommand } from "../extensions/research-tools/commands/reference-command.js";
import { registerResearchCommand } from "../extensions/research-tools/commands/research-command.js";
import { setSessionResearchBinding } from "../extensions/research-tools/engine/research-session-state.js";
import { createStatFileCache, runWithBoundedConcurrency } from "../extensions/research-tools/shared.js";
import { renderCitationPreview } from "../extensions/research-tools/ui/citation-preview.js";
import {
	invalidateWorkspaceGuideLists,
	listWorkspaceDocuments,
	listWorkspaceOutputSlugs,
	listWorkspaceRunSlugs,
	listWorkspaceThesisSlugs,
} from "../extensions/research-tools/ui/command-guide-catalog.js";
import { installKatipHeader } from "../extensions/research-tools/ui/header.js";
import { registerPipelineWidget, syncWorkspaceStatusBadges } from "../extensions/research-tools/ui/pipeline-widget.js";
import { collectResearchRunItems } from "../extensions/research-tools/ui/research-inspector.js";
import { installKatipStatusLine, readStatusLineForWidth } from "../extensions/research-tools/ui/statusline.js";
import { resolveKatipToolRenderer } from "../extensions/research-tools/ui/tool-renderers.js";
import { createWebDocToolRenderer, wrapUpstreamToolRenderer } from "../extensions/research-tools/ui/web-doc-tool-renderers.js";
import { createRun } from "../scripts/lib/research/store.mjs";

const plainTheme = {
	fg: (_c: unknown, text: string) => text,
	bg: (_c: unknown, text: string) => text,
	bold: (text: string) => text,
	italic: (text: string) => text,
	dim: (text: string) => text,
	getBgAnsi: () => "",
	getColorMode: () => "256",
	appearance: "dark",
} as unknown as Theme;

function withTempDir<T>(prefix: string, fn: (dir: string) => T | Promise<T>): Promise<T> {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	return Promise.resolve()
		.then(() => fn(dir))
		.finally(() => rmSync(dir, { recursive: true, force: true }));
}

function makeEventPi() {
	const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
	const commands = new Map<string, { getArgumentCompletions?: (p: string) => unknown; handler: (a: string, c: unknown) => Promise<void> }>();
	const tools = new Map<string, { name: string }>();
	const pi = {
		on(event: string, fn: (...args: unknown[]) => unknown) {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
		},
		registerTool(tool: { name: string }) { tools.set(tool.name, tool); },
		registerCommand(name: string, spec: { getArgumentCompletions?: (p: string) => unknown; handler: (a: string, c: unknown) => Promise<void> }) {
			commands.set(name, spec);
		},
		registerMessageRenderer() {},
		registerToolRenderer() {},
		registerProvider() {},
		registerMarkdownTransformer() {},
		getCommands: () => [...commands.keys()].map((name) => ({ name, description: "", source: "extension" })),
		getAllTools: () => [...tools.values()],
		getThinkingLevel: () => "medium",
		sendMessage() {},
		sendUserMessage() {},
		appendEntry() {},
		registerFlag() {},
		registerShortcut() {},
	} as unknown as ExtensionAPI;
	const emit = async (event: string, ...args: unknown[]) => {
		for (const fn of handlers.get(event) ?? []) await fn(...args);
	};
	return { pi, handlers, commands, tools, emit };
}

describe("v1.0.0 TUI/UI/Commands bugfix regressions", () => {
	it("BUG-UI-2: collapsed web-doc and upstream result cards preserve Ctrl+O hint and exact hidden line count", () => {
		const lines12 = Array.from({ length: 12 }, (_, i) => `Satır ${i + 1}: akademik metin`).join("\n");
		const lines25 = Array.from({ length: 25 }, (_, i) => `Satır ${i + 1}: uzun içerik`).join("\n");

		const cases: Array<{
			name: string;
			renderer: ReturnType<typeof createWebDocToolRenderer>;
			result: { content: Array<{ type: "text"; text: string }>; details?: Record<string, unknown>; isError?: boolean };
			ctx: { isError: boolean; durationMs: number };
			expectedHidden: number;
		}> = [
			{
				name: "error_branch_12",
				renderer: createWebDocToolRenderer("source_check"),
				result: { isError: true, content: [{ type: "text", text: lines12 }] },
				ctx: { isError: true, durationMs: 50 },
				expectedHidden: 10, // 12 - 2 preview
			},
			{
				name: "error_branch_overflow_25",
				renderer: createWebDocToolRenderer("source_check"),
				result: { isError: true, content: [{ type: "text", text: lines25 }] },
				ctx: { isError: true, durationMs: 50 },
				expectedHidden: 11, // (12 + 1 overflow) - 2 preview
			},
			{
				name: "get_search_content_12",
				renderer: createWebDocToolRenderer("get_search_content"),
				result: { content: [{ type: "text", text: lines12 }], details: { title: "Deneme" } },
				ctx: { isError: false, durationMs: 120 },
				expectedHidden: 9, // 12 - 3 preview
			},
			{
				name: "get_search_content_overflow_25",
				renderer: createWebDocToolRenderer("get_search_content"),
				result: { content: [{ type: "text", text: lines25 }], details: { title: "Deneme" } },
				ctx: { isError: false, durationMs: 120 },
				expectedHidden: 14, // (16 + 1) - 3 preview
			},
			{
				name: "document_parse_with_outputPath",
				renderer: createWebDocToolRenderer("document_parse"),
				result: { content: [{ type: "text", text: lines12 }], details: { pageCount: 4, outputPath: "outputs/doc.md" } },
				ctx: { isError: false, durationMs: 200 },
				expectedHidden: 10, // (1 + 12) - (1 + 2)
			},
			{
				name: "document_parse_without_outputPath",
				renderer: createWebDocToolRenderer("document_parse"),
				result: { content: [{ type: "text", text: lines12 }], details: { pageCount: 4 } },
				ctx: { isError: false, durationMs: 200 },
				expectedHidden: 10, // 12 - 2
			},
			{
				name: "source_check_12",
				renderer: createWebDocToolRenderer("source_check"),
				result: { content: [{ type: "text", text: lines12 }] },
				ctx: { isError: false, durationMs: 80 },
				expectedHidden: 9, // 12 - 3
			},
			{
				name: "web_enable_12",
				renderer: createWebDocToolRenderer("web_enable"),
				result: { content: [{ type: "text", text: lines12 }] },
				ctx: { isError: false, durationMs: 80 },
				expectedHidden: 10, // 12 - 2
			},
			{
				name: "wrapUpstream_12",
				renderer: wrapUpstreamToolRenderer("custom_ext_tool", undefined),
				result: { content: [{ type: "text", text: lines12 }] },
				ctx: { isError: false, durationMs: 90 },
				expectedHidden: 10, // 12 - 2
			},
			{
				name: "wrapUpstream_overflow_25",
				renderer: wrapUpstreamToolRenderer("custom_ext_tool", undefined),
				result: { content: [{ type: "text", text: lines25 }] },
				ctx: { isError: false, durationMs: 90 },
				expectedHidden: 14, // (15 + 1) - 2
			},
		];

		for (const c of cases) {
			const comp = c.renderer.renderResult!(c.result as never, { expanded: false, isPartial: false }, plainTheme, c.ctx as never);
			const out = comp.render(110).join("\n");
			assert.match(out, /Ctrl\+O/, `${c.name}: missing Ctrl+O hint`);
			assert.match(out, new RegExp(`… \\+${c.expectedHidden} satır daha`), `${c.name}: unexpected hidden count in:\n${out}`);
		}

		const emptyComp = createWebDocToolRenderer("source_check").renderResult!(
			{ content: [{ type: "text", text: "   \n  " }] } as never,
			{ expanded: false, isPartial: false },
			plainTheme,
			{ isError: false } as never,
		);
		assert.equal(emptyComp.render(100).join("\n").includes("Ctrl+O"), false);
	});

	it("BUG-UI-8: wrapInnerComponent detects in-place mutations on reused inner string[] arrays", () => {
		const buf = ["step 1", "progress: 10%"];
		const wrapped = wrapUpstreamToolRenderer("live_tool", {
			renderResult: () => ({
				invalidate() {},
				render: () => buf,
			}),
		});
		const comp = wrapped.renderResult!({ content: [] } as never, { expanded: false, isPartial: true }, plainTheme, {} as never);
		const first = comp.render(80);
		assert.ok(first.join("\n").includes("step 1"));
		// Unchanged array elements should still hit the cache.
		const cached = comp.render(80);
		assert.equal(cached, first);
		// In-place mutation with identical reference & length must invalidate cache.
		buf[0] = "step 2";
		const updated = comp.render(80);
		assert.notEqual(updated, first);
		assert.ok(updated.join("\n").includes("step 2"));
		assert.equal(updated.join("\n").includes("step 1"), false);
	});

	it("BUG-UI-3 & BUG-UI-12: header never caches decode frames, stops leaked timer on animate true->false, and reflects settings.json immediately", async () => {
		await withTempDir("katip-hdr-agent-", async (agentDir) => {
			await withTempDir("katip-hdr-ws-", async (wsDir) => {
				const origNow = Date.now;
				const origAgent = process.env.PI_CODING_AGENT_DIR;
				const origLoop = process.env.KATIP_HEADER_LOOP;
				const origNoAnim = process.env.KATIP_NO_ANIM;
				const origNoColor = process.env.NO_COLOR;
				const origTerm = process.env.TERM;
				const origDocx = process.env.KATIP_DOCX_FORMAT;
				try {
					process.env.PI_CODING_AGENT_DIR = agentDir;
					process.env.KATIP_HEADER_LOOP = "1";
					process.env.TERM = "xterm-256color";
					delete process.env.KATIP_NO_ANIM;
					delete process.env.NO_COLOR;
					delete process.env.KATIP_DOCX_FORMAT;

					mkdirSync(join(wsDir, "outputs"), { recursive: true });
					writeFileSync(join(wsDir, "outputs", "sample.md"), "# Sample\n");
					const settingsPath = join(agentDir, "settings.json");
					writeFileSync(settingsPath, JSON.stringify({ katipUi: { animations: true }, docxExport: { format: "kaeu" } }));

					let fakeNow = 2_000_000;
					Date.now = () => fakeNow;
					const { pi, handlers } = makeEventPi();
					let headerFactory: ((tui: unknown, theme: Theme) => { render: (w: number) => string[]; invalidate: () => void; dispose?: () => void }) | undefined;
					const ctx = {
						hasUI: true,
						mode: "tui",
						cwd: wsDir,
						model: { id: "test-model", provider: "openai" },
						sessionManager: { getSessionId: () => "sess-1", getSessionName: () => undefined, getBranch: () => [] },
						ui: { theme: plainTheme, setHeader(fn: typeof headerFactory) { headerFactory = fn; } },
					} as unknown as ExtensionContext;

					await installKatipHeader(pi, ctx, { agentSummaryPromise: Promise.resolve({ agents: ["researcher"], chains: [] }) });
					const h = headerFactory!({ terminal: { columns: 120, rows: 45, setTitle() {} }, requestRender() {} }, plainTheme);

					fakeNow = 2_001_200; // phase = "decode", decodeWave ~ 0.286
					const d1 = h.render(120);
					assert.ok(d1.some((l) => /[░▒▓]/.test(l)), "expected decode glyphs during first decode frame");
					fakeNow = 2_001_600; // phase = "decode", decodeWave ~ 0.667
					const d2 = h.render(120);
					assert.notEqual(d1, d2, "decode frames must not reuse cached idle lines");
					assert.notDeepEqual(d1, d2, "decode wave must advance across frames");

					fakeNow = 2_003_000; // phase = "idle"
					const idle1 = h.render(120);
					assert.equal(idle1.some((l) => /[░▒▓]/.test(l)), false, "idle frame must not retain decode glyphs");
					assert.ok(idle1.join("\n").includes("KAEÜ"));
					const idle2 = h.render(120);
					assert.equal(idle2, idle1, "consecutive identical idle renders should reuse cachedIdleLines");

					// BUG-UI-12(b): settings.json docxExport edit reflects immediately within 2s TTL & after invalidate().
					writeFileSync(settingsPath, JSON.stringify({ katipUi: { animations: true }, docxExport: { format: "dergipark" } }));
					const idleAfterEdit = h.render(120);
					assert.ok(idleAfterEdit.join("\n").includes("DergiPark"), "docxLabel should update immediately from stat-cached settings");
					h.invalidate();
					assert.ok(h.render(120).join("\n").includes("DergiPark"));
					h.dispose?.();

					// BUG-UI-12(a): re-installing header with animate: true -> false stops previous timer without dispose(),
					// and animate: true again does not register duplicate pi.on listeners.
					Date.now = origNow;
					let leakedRenders = 0;
					await installKatipHeader(pi, ctx, { agentSummaryPromise: Promise.resolve({ agents: [], chains: [] }) });
					const h1 = headerFactory!({ terminal: { columns: 120, rows: 45, setTitle() {} }, requestRender() { leakedRenders += 1; } }, plainTheme);
					process.env.KATIP_NO_ANIM = "1";
					await installKatipHeader(pi, ctx, { agentSummaryPromise: Promise.resolve({ agents: [], chains: [] }) });
					const h2 = headerFactory!({ terminal: { columns: 120, rows: 45, setTitle() {} }, requestRender() {} }, plainTheme);
					await new Promise((r) => setTimeout(r, 180));
					assert.equal(leakedRenders, 0, "previous animation timer must stop when animate turns false");

					delete process.env.KATIP_NO_ANIM;
					await installKatipHeader(pi, ctx, { agentSummaryPromise: Promise.resolve({ agents: [], chains: [] }) });
					const h3 = headerFactory!({ terminal: { columns: 120, rows: 45, setTitle() {} }, requestRender() {} }, plainTheme);
					assert.equal(handlers.get("agent_start")?.length, 1);
					assert.equal(handlers.get("agent_settled")?.length, 1);
					assert.equal(handlers.get("session_shutdown")?.length, 1);
					h1.dispose?.();
					h2.dispose?.();
					h3.dispose?.();
				} finally {
					Date.now = origNow;
					if (origAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = origAgent;
					if (origLoop === undefined) delete process.env.KATIP_HEADER_LOOP; else process.env.KATIP_HEADER_LOOP = origLoop;
					if (origNoAnim === undefined) delete process.env.KATIP_NO_ANIM; else process.env.KATIP_NO_ANIM = origNoAnim;
					if (origNoColor === undefined) delete process.env.NO_COLOR; else process.env.NO_COLOR = origNoColor;
					if (origTerm === undefined) delete process.env.TERM; else process.env.TERM = origTerm;
					if (origDocx === undefined) delete process.env.KATIP_DOCX_FORMAT; else process.env.KATIP_DOCX_FORMAT = origDocx;
				}
			});
		});
	});

	it("BUG-UI-4: statusline readUsage tracks in-place tail usage mutation, middle entry replacement, and shrink", () => {
		const { pi } = makeEventPi();
		const entries: Array<Record<string, unknown>> = [];
		let leafId: string | null = null;
		let footerFactory: ((tui: unknown, theme: Theme, data: unknown) => { dispose?: () => void }) | undefined;
		const ctx = {
			hasUI: true,
			mode: "tui",
			cwd: process.cwd(),
			model: { id: "gpt-5", provider: "openai", reasoning: false },
			thinkingLevel: "off",
			sessionManager: {
				getEntries: () => entries.slice(),
				getLeafId: () => leafId,
			},
			ui: { setFooter(fn: typeof footerFactory) { footerFactory = fn; } },
		} as unknown as ExtensionContext;

		installKatipStatusLine(pi, ctx, { embeddedInEditor: true });
		const footer = footerFactory!(
			{ requestRender() {} },
			plainTheme,
			{ getGitBranch: () => null, getAvailableProviderCount: () => 1, getExtensionStatuses: () => new Map(), onBranchChange: () => () => {} },
		);
		try {
			const e0: { type: string; message: { role: string; usage: { input: number; output: number; cost: { total: number } } } } = {
				type: "message",
				message: { role: "assistant", usage: { input: 0, output: 0, cost: { total: 0 } } },
			};
			entries.push(e0);
			leafId = "l0";
			assert.equal(readStatusLineForWidth(ctx, plainTheme, 160).includes("$"), false);

			// In-place numeric mutation on SAME usage object reference (same length & leafId)
			e0.message.usage.input = 500;
			e0.message.usage.cost.total = 0.15;
			assert.ok(readStatusLineForWidth(ctx, plainTheme, 160).includes("$0.150"));

			// Replacing usage object on tail + appending a new entry before next read
			e0.message.usage = { input: 1000, output: 500, cost: { total: 0.25 } };
			entries.push({ type: "message", message: { role: "assistant", usage: { input: 200, output: 100, cost: { total: 0.05 } } } });
			leafId = "l1";
			assert.ok(readStatusLineForWidth(ctx, plainTheme, 160).includes("$0.300"));

			// Pure append fast path
			entries.push({ type: "usage", usage: { input: 100, output: 0, cost: { total: 0.20 } } });
			leafId = "l2";
			assert.ok(readStatusLineForWidth(ctx, plainTheme, 160).includes("$0.500"));

			// Same-length middle entry replacement (unchanged leafId)
			entries[1] = { type: "usage", usage: { input: 200, output: 100, cost: { total: 1.05 } } };
			assert.ok(readStatusLineForWidth(ctx, plainTheme, 160).includes("$1.500"));

			// Middle entry replacement combined with append
			entries[1] = { type: "usage", usage: { input: 200, output: 100, cost: { total: 1.25 } } };
			entries.push({ type: "usage", usage: { input: 50, output: 0, cost: { total: 0.30 } } });
			leafId = "l3";
			assert.ok(readStatusLineForWidth(ctx, plainTheme, 160).includes("$2.000"));

			// Compaction / shrink
			entries.splice(1);
			leafId = "l0";
			assert.ok(readStatusLineForWidth(ctx, plainTheme, 160).includes("$0.250"));
		} finally {
			footer.dispose?.();
		}
	});

	it("BUG-UI-5 & BUG-UI-6: pipeline-widget mounts without setStatus and shares status tracking with syncWorkspaceStatusBadges", async () => {
		await withTempDir("katip-pipe-fix-", async (tmp) => {
			const run = createRun({ workspace: tmp, workflow: "derinarastir", topic: "pipeline regression test" });
			setSessionResearchBinding(tmp, { slug: run.slug, runId: run.runId, workflow: run.workflow });
			const { pi, emit } = makeEventPi();
			registerPipelineWidget(pi);

			// BUG-UI-5: setWidget-only context
			let mounted = 0;
			await emit("agent_start", {}, {
				hasUI: true,
				mode: "tui",
				cwd: tmp,
				ui: { setWidget(_k: string, v: unknown) { if (v) mounted += 1; } },
			});
			assert.equal(mounted, 1);

			// BUG-UI-6: external syncWorkspaceStatusBadges stays synchronized with lifecycle hooks
			const libDir = join(tmp, "outputs", ".library");
			mkdirSync(libDir, { recursive: true });
			const libPath = join(libDir, "references.json");
			const statusMap = new Map<string, string | undefined>();
			let setCalls = 0;
			const ctx = {
				hasUI: true,
				mode: "tui",
				cwd: tmp,
				ui: {
					setStatus(k: string, v: string | undefined) { statusMap.set(k, v); setCalls += 1; },
					setWidget() {},
				},
			} as unknown as ExtensionContext;

			writeFileSync(libPath, JSON.stringify({ version: 1, entries: [{ citekey: "a", title: "A" }] }));
			await emit("session_start", {}, ctx);
			assert.equal(statusMap.get("katip-lib"), "Kütüphane: 1");

			writeFileSync(libPath, JSON.stringify({ version: 1, entries: [{ citekey: "a", title: "A" }, { citekey: "b", title: "B" }] }));
			syncWorkspaceStatusBadges(ctx);
			assert.equal(statusMap.get("katip-lib"), "Kütüphane: 2");

			writeFileSync(libPath, JSON.stringify({ version: 1, entries: [{ citekey: "a", title: "A" }] }));
			await emit("agent_end", {}, ctx);
			assert.equal(statusMap.get("katip-lib"), "Kütüphane: 1");

			// session_shutdown resets per-UI status cache so next agent_end repaints even if count matches
			await emit("session_shutdown", {}, ctx);
			const beforeRepaint = setCalls;
			statusMap.clear();
			await emit("agent_end", {}, ctx);
			assert.ok(setCalls > beforeRepaint);
			assert.equal(statusMap.get("katip-lib"), "Kütüphane: 1");
		});
	});

	it("BUG-UI-7: research-tools FETCH_BROWSER_TRIGGER_TOOLS drops stale non-existent tool names and shuts down cleanly", async () => {
		const source = readFileSync(new URL("../extensions/research-tools.ts", import.meta.url), "utf8");
		assert.equal(source.includes('"katip_scrape"'), false);
		assert.equal(source.includes('"katip_kesif"'), false);
		assert.ok(source.includes('"fetch_content"'));

		const { pi, emit } = makeEventPi();
		researchTools(pi);
		await emit("session_shutdown", {}, {});
		await emit("tool_call", { toolName: "fetch_content" }, {});
		await emit("session_shutdown", {}, {});
	});

	it("BUG-UI-9: research-inspector returns null channelSummary for foreign or invalid state files even with runId", async () => {
		await withTempDir("katip-insp-fix-", (tmp) => {
			const validRun = createRun({ workspace: tmp, workflow: "derinarastir", topic: "valid inspector run" });
			const draftsDir = join(tmp, "outputs", ".drafts");
			mkdirSync(draftsDir, { recursive: true });
			writeFileSync(
				join(draftsDir, "channel-ledger.jsonl"),
				`${JSON.stringify({ ts: new Date().toISOString(), run: validRun.slug, runId: validRun.runId, tool: "web_search", source: "web", status: "ok", channels: ["web_search"] })}\n`
				+ `${JSON.stringify({ ts: new Date().toISOString(), run: "foreign", runId: "rid-foreign", tool: "web_search", source: "web", status: "ok", channels: ["web_search"] })}\n`,
			);
			const plansDir = join(tmp, "outputs", ".plans");
			// Schema-invalid state with runId
			writeFileSync(
				join(plansDir, "broken-shape.state.json"),
				JSON.stringify({ slug: "broken-shape", runId: "rid-foreign", workspace: tmp, workflow: "derinarastir", stage: "plan", status: "active" }),
			);
			// Foreign workspace state matching valid shape
			const validJson = JSON.parse(readFileSync(join(plansDir, `${validRun.slug}.state.json`), "utf8")) as Record<string, unknown>;
			writeFileSync(
				join(plansDir, "foreign.state.json"),
				JSON.stringify({ ...validJson, slug: "foreign", runId: "rid-foreign", workspace: join(tmp, "other-ws") }),
			);
			// Mismatched slug pointing to missing file
			writeFileSync(
				join(plansDir, "alias.state.json"),
				JSON.stringify({ ...validJson, slug: "nonexistent-target", runId: "rid-foreign" }),
			);

			const items = collectResearchRunItems(tmp);
			const byFile = new Map(items.map((item) => [item.file, item]));
			assert.equal(byFile.get(`${validRun.slug}.state.json`)?.channelSummary?.receipts, 1);
			assert.equal(byFile.get("broken-shape.state.json")?.channelSummary, null);
			assert.equal(byFile.get("foreign.state.json")?.channelSummary, null);
			assert.equal(byFile.get("alias.state.json")?.channelSummary, null);
		});
	});

	it("BUG-UI-10: workspace/reference/research completion caches isolate mutations, bypass on interactive pickers, and invalidate on events", async () => {
		await withTempDir("katip-cache-fix-", async (tmp) => {
			mkdirSync(join(tmp, "outputs", ".plans"), { recursive: true });
			mkdirSync(join(tmp, "outputs", ".tez", "tez-a"), { recursive: true });
			writeFileSync(join(tmp, "outputs", "alpha.md"), "# Alpha\n");
			writeFileSync(join(tmp, "outputs", ".plans", "run-a.state.json"), JSON.stringify({ slug: "run-a", workflow: "derinarastir", status: "active" }));
			writeFileSync(join(tmp, "outputs", ".tez", "tez-a", "tez.json"), JSON.stringify({ title: "Tez A" }));

			const outs = listWorkspaceOutputSlugs(tmp);
			outs.push("POISON");
			assert.deepEqual(listWorkspaceOutputSlugs(tmp), ["alpha"]);
			const runs = listWorkspaceRunSlugs(tmp);
			runs.push("POISON");
			assert.deepEqual(listWorkspaceRunSlugs(tmp), ["run-a"]);
			const theses = listWorkspaceThesisSlugs(tmp);
			theses.push("POISON");
			assert.deepEqual(listWorkspaceThesisSlugs(tmp), ["tez-a"]);
			const docs = listWorkspaceDocuments(tmp);
			docs.push("POISON");
			assert.deepEqual(listWorkspaceDocuments(tmp), ["outputs/alpha.md"]);

			writeFileSync(join(tmp, "outputs", "beta.md"), "# Beta\n");
			assert.deepEqual(listWorkspaceOutputSlugs(tmp, { fresh: true }), ["alpha", "beta"]);
			writeFileSync(join(tmp, "outputs", "gamma.md"), "# Gamma\n");
			invalidateWorkspaceGuideLists(tmp);
			assert.deepEqual(listWorkspaceOutputSlugs(tmp), ["alpha", "beta", "gamma"]);

			// reference-command: interactive picker sees newly added .bib immediately after autocomplete populated cache
			const refHarness = makeEventPi();
			registerReferenceCommand(refHarness.pi);
			await refHarness.emit("session_start", {}, { cwd: tmp });
			const refSpec = refHarness.commands.get("kaynak")!;
			const beforeComp = refSpec.getArgumentCompletions!("ice-aktar ") as Array<{ value: string }>;
			assert.equal(beforeComp.some((x) => x.value === "yeni.bib"), false);

			writeFileSync(join(tmp, "yeni.bib"), "@article{k2026, title={Yeni}}\n");
			let pickerOptions: string[] | undefined;
			await refSpec.handler("ice-aktar", {
				hasUI: true,
				mode: "tui",
				cwd: tmp,
				ui: {
					async select(_title: string, opts: string[]) { pickerOptions = opts; return undefined; },
					async input() { return undefined; },
					notify() {},
				},
			});
			assert.ok(pickerOptions?.includes("yeni.bib"), "interactive /kaynak ice-aktar picker must bypass TTL cache");

			await refHarness.emit("tool_result", {}, { cwd: tmp });
			const afterComp = refSpec.getArgumentCompletions!("ice-aktar ") as Array<{ value: string }>;
			assert.ok(afterComp.some((x) => x.value === "yeni.bib"), "autocomplete must refresh after tool_result");

			// research-command: completion invalidates on agent_end & isolates array mutation
			const resHarness = makeEventPi();
			registerResearchCommand(resHarness.pi);
			await resHarness.emit("session_start", {}, { cwd: tmp });
			const resSpec = resHarness.commands.get("arastirma")!;
			const r1 = resSpec.getArgumentCompletions!("durum ") as Array<{ value: string }>;
			assert.deepEqual(r1.map((x) => x.value), ["run-a"]);
			r1.push({ value: "POISON" });
			const r1Again = resSpec.getArgumentCompletions!("durum ") as Array<{ value: string }>;
			assert.deepEqual(r1Again.map((x) => x.value), ["run-a"]);

			writeFileSync(join(tmp, "outputs", ".plans", "run-b.state.json"), JSON.stringify({ slug: "run-b", workflow: "literatur", status: "active" }));
			await resHarness.emit("agent_end", {}, { cwd: tmp });
			const r2 = resSpec.getArgumentCompletions!("durum ") as Array<{ value: string }>;
			assert.deepEqual(r2.map((x) => x.value), ["run-a", "run-b"]);
		});
	});

	it("BUG-UI-11 & BUG-ENG-4: runWithBoundedConcurrency sanitizes limits and stops pulling on error; createStatFileCache(0) disables caching", async () => {
		assert.deepEqual(await runWithBoundedConcurrency([1, 2, 3], Number.NaN, async (x) => x * 2), [2, 4, 6]);
		assert.deepEqual(await runWithBoundedConcurrency([1, 2, 3], 0, async (x) => x + 1), [2, 3, 4]);
		assert.deepEqual(await runWithBoundedConcurrency([1, 2, 3], -5, async (x) => x + 2), [3, 4, 5]);
		assert.deepEqual(await runWithBoundedConcurrency([1, 2, 3], Number.POSITIVE_INFINITY, async (x) => x * 3), [3, 6, 9]);
		assert.deepEqual(await runWithBoundedConcurrency([], 4, async () => 1), []);

		// BUG-ENG-4: abort pulling new items immediately once a worker rejects
		let started = 0;
		const items = Array.from({ length: 10 }, (_, i) => i);
		await assert.rejects(
			() => runWithBoundedConcurrency(items, 3, async (item) => {
				started += 1;
				if (item === 0) throw new Error("boom-0");
				await new Promise((r) => setTimeout(r, 25));
				return item;
			}),
			/boom-0/,
		);
		await new Promise((r) => setTimeout(r, 60));
		assert.ok(started <= 3, `expected at most 3 items started after failure, got ${started}`);

		// createStatFileCache(0) and negative maxEntries never retain entries and honor onMissing
		await withTempDir("katip-sfc0-", (tmp) => {
			const f = join(tmp, "a.txt");
			writeFileSync(f, "hello");
			for (const cap of [0, -2]) {
				const cache = createStatFileCache<string>(cap);
				let loads = 0;
				assert.equal(cache.get(f, () => `v${++loads}`), "v1");
				assert.equal(cache.get(f, () => `v${++loads}`), "v2");
				assert.equal(cache.get(join(tmp, "nope.txt"), () => "bad", () => "missing"), "missing");
			}
		});
	});

	it("BUG-UI-13: collectArtifacts walks wide nested subdirs with bounded queue and detects mixed-case DOCX on win32/darwin", async () => {
		await withTempDir("katip-proj-fix-", async (tmp) => {
			for (let i = 0; i < 24; i += 1) {
				const sub = join(tmp, "experiments", `dir-${i}`, "nested");
				mkdirSync(sub, { recursive: true });
				writeFileSync(join(sub, `note-${i}.md`), `# Başlık ${i}\nİçerik\n`);
			}
			mkdirSync(join(tmp, "outputs"), { recursive: true });
			writeFileSync(join(tmp, "outputs", "rapor.md"), "# Ana Rapor\n");
			writeFileSync(join(tmp, "outputs", "Rapor-KAEU.DOCX"), "PK");

			const artifacts = await collectArtifacts(tmp);
			assert.equal(artifacts.length, 26);
			assert.ok(artifacts.some((a) => a.path === "experiments/dir-23/nested/note-23.md" && a.title === "Başlık 23"));

			if (process.platform === "win32" || process.platform === "darwin") {
				const { pi, commands } = makeEventPi();
				registerOutputsCommand(pi);
				let renderedOverlay = "";
				await commands.get("ciktilar")!.handler("", {
					hasUI: true,
					mode: "tui",
					cwd: tmp,
					ui: {
						theme: plainTheme,
						async custom(factory: (tui: unknown, theme: Theme, kb: unknown, done: (v: undefined) => void) => { render: (w: number) => string[] }) {
							const comp = factory({ terminal: { rows: 40 }, requestRender() {} }, plainTheme, { matches: () => false }, () => {});
							renderedOverlay = comp.render(120).join("\n");
							return undefined;
						},
						notify() {},
					},
				});
				assert.match(renderedOverlay, /\[DOCX\]/);
			}
		});
	});

	it("BUG-UI-14: renderCitationPreview and resolveKatipToolRenderer reject Object.prototype keys", () => {
		for (const protoKey of ["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__"]) {
			const preview = renderCitationPreview(protoKey);
			assert.match(preview[0]!, /^Stil: APA — /, `protoKey=${protoKey}`);
			assert.equal(preview.join("\n").includes("undefined"), false, `protoKey=${protoKey}`);
			assert.equal(resolveKatipToolRenderer(protoKey), undefined, `tool protoKey=${protoKey}`);
		}
	});
});
