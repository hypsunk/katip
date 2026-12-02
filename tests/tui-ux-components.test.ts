import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
	buildRichArtifactActions,
	formatRelativeMtime,
	parseOutputArtifactKind,
} from "../extensions/research-tools/commands/output-actions.js";
import { renderCitationPreview, type CitationPreviewStyle } from "../extensions/research-tools/ui/citation-preview.js";
import { createFilePreviewComponent, isPreviewableFile } from "../extensions/research-tools/ui/file-preview-overlay.js";
import {
	formatAttemptLabel,
	labelBuiltinToolTr,
	labelDocxModeTr,
	labelStageTr,
	labelStatusTr,
	labelVerdictTr,
} from "../extensions/research-tools/ui/labels-tr.js";
import { renderPipelineWidgetLines } from "../extensions/research-tools/ui/pipeline-widget.js";
import { createReferenceBrowserComponent } from "../extensions/research-tools/ui/reference-browser-overlay.js";
import {
	collectResearchRunItems,
	createResearchInspectorComponent,
} from "../extensions/research-tools/ui/research-inspector.js";
import { formatSessionSummaryLines } from "../extensions/research-tools/ui/session-summary-overlay.js";
import { createThesisPanelComponent } from "../extensions/research-tools/ui/thesis-panel-overlay.js";
import { createRun } from "../scripts/lib/research/store.mjs";
import { initThesisWorkspace, thesisStatus } from "../scripts/lib/research/thesis-assembler.mjs";
import { parseKatipArgs } from "../src/cli-args.js";
import { readKatipUiSettings, updateKatipUiSettings } from "../src/pi/settings.js";
import { detectTerminalAppearance, getCliPalette } from "../src/ui/terminal.js";

const mockTheme = {
	fg: (_token: string, text: string) => text,
	bg: (_token: string, text: string) => text,
	bold: (text: string) => text,
	italic: (text: string) => text,
	underline: (text: string) => text,
	strikethrough: (text: string) => text,
} as never;

const mockTui = {
	terminal: { rows: 32, columns: 100 },
	requestRender: () => {},
} as never;

const mockKeybindings = {
	matches: () => false,
} as never;

function makeTempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

test("U20: labels-tr maps verdicts, stages, statuses, builtin tools, and DOCX modes to Turkish", () => {
	assert.equal(labelVerdictTr("PASS"), "GEÇTİ");
	assert.equal(labelVerdictTr("BLOCKED"), "ENGELLENDİ");
	assert.equal(labelStageTr("evidence"), "Kanıt");
	assert.equal(labelStatusTr("completed"), "tamamlandı");
	assert.equal(labelBuiltinToolTr("bash"), "Komut");
	assert.equal(labelDocxModeTr("both"), "Tez + DergiPark (İkisi)");
	assert.equal(formatAttemptLabel(2), "Deneme: 2");
});

test("U8 & W14: output-actions parses all 12 output artifact suffixes and formats relative mtime", () => {
	const cases: Array<[string, string, string]> = [
		["outputs/ai-hizli.md", "hizli", "ai"],
		["outputs/ai-scrape.md", "scrape", "ai"],
		["outputs/ai-oneri.md", "oneri", "ai"],
		["outputs/ai-tez.md", "tez", "ai"],
		["outputs/ai-guncel.md", "guncel", "ai"],
		["outputs/ai-comparison.md", "comparison", "ai"],
		["outputs/ai-summary.md", "summary", "ai"],
		["outputs/ai-review.md", "review", "ai"],
		["outputs/ai-audit.md", "audit", "ai"],
		["outputs/ai-reproduction.md", "reproduction", "ai"],
		["outputs/ai-recipe.md", "recipe", "ai"],
		["papers/ai.md", "paper", "ai"],
	];
	for (const [filePath, expectedKind, expectedSlug] of cases) {
		const parsed = parseOutputArtifactKind(filePath);
		assert.equal(parsed.kind, expectedKind, `${filePath} kind mismatch`);
		assert.equal(parsed.slug, expectedSlug, `${filePath} slug mismatch`);
		const actions = buildRichArtifactActions(filePath);
		assert.ok(actions.length >= 2, `${filePath} should expose rich actions`);
	}
	assert.ok(formatRelativeMtime(Date.now() - 120_000).length > 0);
	assert.equal(isPreviewableFile("outputs/ai.md"), true);
	assert.equal(isPreviewableFile("outputs/ai-kaeu.docx"), false);
});

test("U22: citation-preview renders all 5 styles in tr-TR and en-US", () => {
	const styles: CitationPreviewStyle[] = ["apa", "isnad", "ieee", "vancouver", "numeric"];
	for (const style of styles) {
		const trLines = renderCitationPreview(style, "tr-TR");
		const enLines = renderCitationPreview(style, "en-US");
		assert.ok(trLines.length >= 3, `${style} tr-TR should render lines`);
		assert.ok(enLines.length >= 3, `${style} en-US should render lines`);
	}
});

test("U7: pipeline-widget renders 6-stage stepper with active and completed indicators", () => {
	const lines = renderPipelineWidgetLines(
		{
			slug: "klinik-ai",
			workflow: "literatur",
			activeStepIndex: 4,
			completedStages: new Set(["plan", "discovery", "evidence", "draft"]),
		},
		mockTheme,
		100,
	);
	const joined = lines.join("\n");
	assert.ok(joined.includes("klinik-ai"));
	assert.ok(joined.includes("Plan"));
	assert.ok(joined.includes("Doğrulama"));
	assert.ok(joined.includes("Teslim"));
});

test("U6 & U19: terminal appearance detection, katipUi settings persistence, and CLI flags", (t) => {
	assert.equal(detectTerminalAppearance({ COLORFGBG: "0;15" }), "light");
	assert.equal(detectTerminalAppearance({ COLORFGBG: "15;0" }), "dark");
	const lightPalette = getCliPalette({ COLORFGBG: "0;15" });
	const darkPalette = getCliPalette({ COLORFGBG: "15;0" });
	assert.notEqual(lightPalette.ink, darkPalette.ink);

	const parsed = parseKatipArgs(["--no-splash", "--no-anim", "--no-maximize"]);
	assert.equal(parsed.values["no-splash"], true);
	assert.equal(parsed.values["no-anim"], true);
	assert.equal(parsed.values["no-maximize"], true);

	const dir = makeTempDir("katip-ui-settings-");
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const settingsPath = join(dir, "settings.json");
	const defaults = readKatipUiSettings(settingsPath);
	assert.equal(defaults.autoMaximize, true);
	assert.equal(defaults.splash, true);
	const updated = updateKatipUiSettings(settingsPath, { splash: false, autoMaximize: false });
	assert.equal(updated.splash, false);
	assert.equal(updated.autoMaximize, false);
	assert.equal(readKatipUiSettings(settingsPath).splash, false);
});

test("U8, U10, U13, U21, U24, W13: interactive overlay components render cleanly without throwing", (t) => {
	const workspace = makeTempDir("katip-overlays-");
	t.after(() => rmSync(workspace, { recursive: true, force: true }));
	mkdirSync(join(workspace, "outputs"), { recursive: true });

	const mdPath = join(workspace, "outputs", "sample.md");
	const content = "# Başlık\n\nÖrnek paragraf.\nİkinci satır.\n";
	writeFileSync(mdPath, content, "utf8");
	const preview = createFilePreviewComponent(
		{ filePath: mdPath, title: "sample.md", content },
		mockTui,
		mockTheme,
		mockKeybindings,
		() => {},
	);
	assert.ok(preview.render(80).some((l) => l.includes("Başlık")));

	const run = createRun({ workspace, workflow: "literatur", topic: "Test", mode: "konu" });
	initThesisWorkspace({ workspace, slug: "test-tez", title: "Örnek Tez" });
	const status = thesisStatus({ workspace, slug: "test-tez" });
	const items = collectResearchRunItems(workspace);
	assert.ok(items.some((i) => i.kind === "run" && i.slug === run.slug));
	assert.ok(items.some((i) => i.kind === "thesis" && i.slug === "test-tez"));

	const inspector = createResearchInspectorComponent(items, mockTui, mockTheme, mockKeybindings, () => {});
	const inspectorLines = inspector.render(100);
	assert.ok(inspectorLines.some((l) => l.includes(run.slug)));
	assert.ok(inspectorLines.some((l) => l.includes("test-tez")));

	const refBrowser = createReferenceBrowserComponent(
		[
			{
				citekey: "yilmaz2025",
				title: "Klinik Yapay Zekâ",
				authors: ["Ayşe Yılmaz"],
				year: 2025,
				doi: "10.1000/yilmaz.2025",
				integrity: "clean",
			} as never,
		],
		mockTui,
		mockTheme,
		mockKeybindings,
		() => {},
	);
	assert.ok(refBrowser.render(100).some((l) => l.includes("yilmaz2025")));

	const thesisPanel = createThesisPanelComponent(status, mockTui, mockTheme, mockKeybindings, () => {});
	assert.ok(thesisPanel.render(100).some((l) => l.includes("test-tez")));

	const summaryLines = formatSessionSummaryLines({
		sessionId: "sess-001",
		model: "openai/gpt-5",
		messages: 6,
		toolCalls: 4,
		inputTokens: 1000,
		outputTokens: 500,
		costUsd: 0.012,
		libraryCount: 1,
		activeRunSlug: run.slug,
	});
	assert.ok(summaryLines.some((l) => l.includes("openai/gpt-5")));
});
