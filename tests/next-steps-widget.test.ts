import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

import { visibleWidth } from "@earendil-works/pi-tui";

import {
	buildNextStepActions,
	extractWorkflowOutcomeFromToolResult,
	NEXT_STEPS_WIDGET_KEY,
	registerNextStepsWidget,
	renderNextStepsWidgetLines,
	type WorkflowOutcome,
} from "../extensions/research-tools/ui/next-steps-widget.js";

const mockTheme = {
	fg: (_token: string, text: string) => text,
	bg: (_token: string, text: string) => text,
	bold: (text: string) => text,
	getBgAnsi: () => "",
} as never;

test("extractWorkflowOutcomeFromToolResult recognizes all KATIP artifact-producing tools and ignores errors", () => {
	assert.deepEqual(
		extractWorkflowOutcomeFromToolResult({
			toolName: "katip_arastirma",
			input: { islem: "hizli_yayinla", slug: "ginkgo-biloba-migren" },
			details: { slug: "ginkgo-biloba-migren" },
		}),
		{ kind: "hizli_yayinla", slug: "ginkgo-biloba-migren" },
	);
	assert.deepEqual(
		extractWorkflowOutcomeFromToolResult({
			toolName: "katip_arastirma",
			input: { islem: "teslim", slug: "ginkgo-biloba-migren" },
			details: { slug: "ginkgo-biloba-migren", docxWritten: ["outputs/ginkgo-biloba-migren-kaeu.docx"] },
		}),
		{ kind: "teslim", slug: "ginkgo-biloba-migren", hasDocx: true },
	);
	assert.deepEqual(
		extractWorkflowOutcomeFromToolResult({
			toolName: "katip_arastirma",
			input: { islem: "belge_uret", docKind: "taslak", slug: "migren-calismasi" },
			details: { slug: "migren-calismasi", docKind: "taslak", outputPath: "papers/migren-calismasi.md" },
		}),
		{ kind: "belge_uret", slug: "migren-calismasi", docKind: "taslak", outputPath: "papers/migren-calismasi.md" },
	);
	assert.deepEqual(
		extractWorkflowOutcomeFromToolResult({
			toolName: "katip_tez",
			input: { islem: "birlestir", slug: "tez-slug" },
			details: { slug: "tez-slug" },
		}),
		{ kind: "tez_birlestir", slug: "tez-slug" },
	);
	assert.deepEqual(
		extractWorkflowOutcomeFromToolResult({
			toolName: "katip_kaynak_tara",
			input: { slug: "tarama-slug" },
			details: { slug: "tarama-slug" },
		}),
		{ kind: "scrape", slug: "tarama-slug" },
	);
	assert.equal(
		extractWorkflowOutcomeFromToolResult({
			toolName: "katip_arastirma",
			input: { islem: "hizli_yayinla", slug: "x" },
			details: { error: "E_QUICK_SCAN_INVALID" },
			isError: true,
		}),
		undefined,
	);
});

test("buildNextStepActions produces concise Turkish descriptions and valid commands for every workflow outcome", () => {
	const outcomes: WorkflowOutcome[] = [
		{ kind: "hizli_yayinla", slug: "ginkgo-biloba-migren" },
		{ kind: "teslim", slug: "ginkgo-biloba-migren", hasDocx: false },
		{ kind: "teslim", slug: "ginkgo-biloba-migren", hasDocx: true },
		{ kind: "belge_uret", slug: "tez-oneri", docKind: "oneri" },
		{ kind: "belge_uret", slug: "makale-taslak", docKind: "taslak", outputPath: "papers/makale-taslak.md" },
		{ kind: "belge_uret", slug: "makale-incele", docKind: "incele" },
		{ kind: "belge_uret", slug: "makale-ozet", docKind: "ozet" },
		{ kind: "belge_uret", slug: "karsilastirma", docKind: "karsilastir" },
		{ kind: "belge_uret", slug: "kod-denetim", docKind: "denetle" },
		{ kind: "belge_uret", slug: "tekrarlama", docKind: "tekrarla" },
		{ kind: "belge_uret", slug: "tarif-slug", docKind: "tarif" },
		{ kind: "tez_baslat", slug: "doktora-tezi" },
		{ kind: "tez_birlestir", slug: "doktora-tezi" },
		{ kind: "scrape", slug: "tarama-havuzu" },
		{ kind: "docx", slug: "ginkgo-biloba-migren" },
	];

	for (const outcome of outcomes) {
		const state = buildNextStepActions(outcome);
		assert.ok(state.actions.length >= 2 && state.actions.length <= 5, `unexpected count for ${outcome.kind}`);
		for (const action of state.actions) {
			assert.match(action.key, /^[1-5]$/);
			assert.ok(action.label.length >= 4, "action label must be readable");
			assert.ok(action.description.length >= 20, `action "${action.label}" must briefly explain what the step does`);
			assert.ok(action.command.startsWith("/"), `command must start with /: ${action.command}`);
		}
	}

	const teslimWithDocx = buildNextStepActions({ kind: "teslim", slug: "s", hasDocx: true });
	assert.equal(teslimWithDocx.actions.some((a) => a.command.startsWith("/docx ")), false, "already-exported DOCX should not duplicate /docx");
});

test("renderNextStepsWidgetLines fits within terminal width bounds and displays brief explanations", () => {
	const state = buildNextStepActions({ kind: "hizli_yayinla", slug: "ginkgo-biloba-migren" });
	for (const width of [48, 84, 110, 140]) {
		const lines = renderNextStepsWidgetLines(state, mockTheme, width);
		assert.equal(lines.length, 1 + state.actions.length);
		for (const line of lines) {
			assert.ok(visibleWidth(line) <= width, `line exceeded width ${width}: ${visibleWidth(line)}`);
		}
	}
	const wide = renderNextStepsWidgetLines(state, mockTheme, 120).join("\n");
	assert.match(wide, /SONRAKİ ADIMLAR · ginkgo-biloba-migren/);
	assert.match(wide, /\/docx ginkgo-biloba-migren/);
	assert.match(wide, /Word belgesine dönüştürür/);
	assert.match(wide, /\/derinarastir ginkgo-biloba-migren/);
});

test("registerNextStepsWidget mounts aboveEditor widget on agent_end, activates via Alt+1 & /sonraki, and auto-clears", async () => {
	const eventHandlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
	const shortcuts = new Map<string, (ctx: unknown) => void>();
	let sonrakiHandler: ((args: string, ctx: unknown) => Promise<void>) | undefined;

	const pi = {
		on(name: string, fn: (event: unknown, ctx: unknown) => unknown) {
			const list = eventHandlers.get(name) ?? [];
			list.push(fn);
			eventHandlers.set(name, list);
		},
		registerShortcut(key: string, opts: { handler: (ctx: unknown) => void }) {
			shortcuts.set(key, opts.handler);
		},
		registerCommand(name: string, opts: { handler: (args: string, ctx: unknown) => Promise<void> }) {
			if (name === "sonraki") sonrakiHandler = opts.handler;
		},
	} as never;

	registerNextStepsWidget(pi);
	assert.ok(sonrakiHandler, "/sonraki must be registered");
	assert.ok(shortcuts.has("alt+1") && shortcuts.has("alt+4"));

	const widgetCalls: Array<{ key: string; mounted: boolean; placement?: string }> = [];
	const editorTexts: string[] = [];
	const notices: string[] = [];
	const ctx = {
		hasUI: true,
		ui: {
			setWidget(key: string, factory: unknown, opts?: { placement?: string }) {
				widgetCalls.push({ key, mounted: factory !== undefined, placement: opts?.placement });
			},
			setEditorText(text: string) {
				editorTexts.push(text);
			},
			notify(msg: string) {
				notices.push(msg);
			},
		},
	};

	const emit = (name: string, event: unknown) => {
		for (const fn of eventHandlers.get(name) ?? []) fn(event, ctx);
	};

	emit("agent_start", {});
	emit("tool_result", {
		toolName: "katip_arastirma",
		input: { islem: "hizli_yayinla", slug: "ginkgo-biloba-migren" },
		details: { slug: "ginkgo-biloba-migren" },
	});
	emit("agent_end", {});

	const mounted = widgetCalls.at(-1);
	assert.deepEqual(mounted, { key: NEXT_STEPS_WIDGET_KEY, mounted: true, placement: "aboveEditor" });

	shortcuts.get("alt+1")!(ctx);
	assert.equal(editorTexts.at(-1), "/docx ginkgo-biloba-migren");
	assert.equal(widgetCalls.at(-1)?.mounted, false, "shortcut activation clears widget");
	assert.match(notices.at(-1) ?? "", /\/docx ginkgo-biloba-migren/);

	// Re-mount and test /sonraki 2 + input auto-clear
	emit("tool_result", {
		toolName: "katip_arastirma",
		input: { islem: "hizli_yayinla", slug: "ginkgo-biloba-migren" },
		details: { slug: "ginkgo-biloba-migren" },
	});
	emit("agent_end", {});
	await sonrakiHandler!("2", ctx);
	assert.equal(editorTexts.at(-1), "/derinarastir ginkgo-biloba-migren");

	emit("tool_result", {
		toolName: "katip_kaynak_tara",
		input: { slug: "havuz" },
		details: { slug: "havuz" },
	});
	emit("agent_end", {});
	emit("input", { text: "yeni soru" });
	assert.equal(widgetCalls.at(-1)?.mounted, false, "next user input clears widget");
});

test("prompts and quickscan publisher prohibit LLM trailing next-step command prose", () => {
	const root = process.cwd();
	const arastir = readFileSync(resolve(root, "prompts/arastir.md"), "utf8");
	const systemMd = readFileSync(resolve(root, ".katip/SYSTEM.md"), "utf8");
	const quickscan = readFileSync(resolve(root, "extensions/research-tools/engine/research-quickscan-publish.ts"), "utf8");

	assert.match(arastir, /Sonraki Adımlar çubuğunda otomatik gösterir/);
	assert.match(systemMd, /Sonraki Adımlar çubuğunda otomatik gösterir/);
	assert.doesNotMatch(quickscan, /- DOCX dışa aktarma: `\/docx /);
	assert.match(quickscan, /KATIP arayüzü bunları otomatik gösterir/);
});
