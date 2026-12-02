import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { Key, visibleWidth } from "@earendil-works/pi-tui";

import {
	formatCommandProgressText,
	formatElapsedTurkish,
	withCommandSpinner,
} from "../extensions/research-tools/ui/command-progress.js";
import {
	formatAttemptLabel,
	formatWebSearchLabel,
	labelBuiltinToolTr,
	labelDocxModeTr,
	labelStageTr,
	labelStatusTr,
	labelVerdictTr,
} from "../extensions/research-tools/ui/labels-tr.js";
import {
	registerKatipMessageRenderers,
	renderKatipMessageCardLines,
	sendKatipReport,
} from "../extensions/research-tools/ui/message-renderers.js";
import {
	createOverlayInputComponent,
	createOverlayMultiPickerComponent,
	createOverlayPickerComponent,
} from "../extensions/research-tools/ui/overlay-picker.js";
import {
	evaluateStrictGate,
	normalizeIntegrityInput,
	verifySourcesGate,
} from "../scripts/lib/research/index.mjs";
import {
	getDocxReportCandidates,
	resolveDocxReportPath,
	resolveWorkspaceDocxArtifacts,
	tryResolveDocxReportPath,
} from "../src/docx/report-paths.js";
import {
	getOpenLocalPathCommand,
	getRevealInFolderCommand,
	openLocalPath,
	revealInFolder,
} from "../src/system/open-url.js";

const mockTheme = {
	fg: (_token: string, text: string) => text,
	bg: (_token: string, text: string) => text,
	bold: (text: string) => text,
	getBgAnsi: () => "",
} as any;

const mockKeybindings = {
	matches: (data: string, action: string) => {
		if (action === "tui.select.up") return data === Key.up;
		if (action === "tui.select.down") return data === Key.down;
		if (action === "tui.select.confirm") return data === "\r";
		if (action === "tui.select.cancel") return data === "\x1b";
		return false;
	},
} as any;

test("report-paths resolves unified priority order, preferThesis, and helper suffixes", () => {
	const dir = mkdtempSync(join(tmpdir(), "katip-report-paths-"));
	try {
		mkdirSync(join(dir, "outputs"), { recursive: true });
		mkdirSync(join(dir, "papers"), { recursive: true });
		const slug = "klinik-llm";

		assert.equal(tryResolveDocxReportPath(dir, slug), null);
		assert.deepEqual(getDocxReportCandidates(slug), [
			"outputs/klinik-llm.md",
			"outputs/klinik-llm-guncel.md",
			"outputs/klinik-llm-tez.md",
			"papers/klinik-llm.md",
			"outputs/klinik-llm-hizli.md",
			"outputs/klinik-llm-oneri.md",
			"outputs/klinik-llm-comparison.md",
			"outputs/klinik-llm-scrape.md",
		]);

		const oneri = join(dir, "outputs", `${slug}-oneri.md`);
		writeFileSync(oneri, "# Öneri\n", "utf8");
		assert.equal(resolveDocxReportPath(dir, slug), oneri);

		const tez = join(dir, "outputs", `${slug}-tez.md`);
		const paper = join(dir, "papers", `${slug}.md`);
		const guncel = join(dir, "outputs", `${slug}-guncel.md`);
		writeFileSync(paper, "# Makale\n", "utf8");
		assert.equal(resolveDocxReportPath(dir, slug), paper);
		writeFileSync(tez, "# Tez\n", "utf8");
		assert.equal(resolveDocxReportPath(dir, slug), tez);
		assert.equal(resolveDocxReportPath(dir, slug, { preferThesis: true }), tez);

		writeFileSync(guncel, "# Güncel\n", "utf8");
		assert.equal(resolveDocxReportPath(dir, slug), guncel);

		const artifacts = resolveWorkspaceDocxArtifacts(dir, slug);
		assert.equal(artifacts.final, guncel);
		assert.ok(artifacts.provenance.endsWith("klinik-llm-guncel.provenance.md"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("open-url local path and reveal helpers build safe OS commands and reject invalid paths", () => {
	const winOpen = getOpenLocalPathCommand("C:\\docs\\rapor.docx", "win32");
	assert.equal(winOpen?.command, "explorer");
	assert.equal(winOpen?.args.length, 1);

	const winReveal = getRevealInFolderCommand("C:\\docs\\rapor.docx", "win32");
	assert.equal(winReveal?.command, "explorer");
	assert.ok(winReveal?.args[0]?.startsWith("/select,"));

	const macReveal = getRevealInFolderCommand("/tmp/rapor.docx", "darwin", (cmd) => `/usr/bin/${cmd}`);
	assert.equal(macReveal?.command, "/usr/bin/open");
	assert.equal(macReveal?.args[0], "-R");

	const linuxReveal = getRevealInFolderCommand("/tmp/rapor.docx", "linux", (cmd) => `/usr/bin/${cmd}`);
	assert.equal(linuxReveal?.command, "/usr/bin/xdg-open");
	assert.equal(linuxReveal?.args[0]?.endsWith("tmp"), true);

	assert.equal(getOpenLocalPathCommand("bad\npath.docx", "win32"), undefined);
	assert.equal(openLocalPath("nonexistent-katip-file-12345.docx"), false);
	assert.equal(revealInFolder("nonexistent-katip-file-12345.docx"), false);
});

test("verifySourcesGate preserves full metadata, enforces strict gate, and warns when offline cache is absent", async () => {
	const normalized = normalizeIntegrityInput({
		citekey: "yilmaz2024",
		title: "Örnek Makale",
		authors: ["Yılmaz, A."],
		year: 2024,
		journal: "Tıp Dergisi",
		ISSN: "1234-5678",
		DOI: "10.1000/test",
		pmid: 987654,
		pmcid: "PMC12345",
		integrity: "retracted",
	});
	assert.deepEqual(normalized.authors, ["Yılmaz, A."]);
	assert.equal(normalized.year, 2024);
	assert.equal(normalized.venue, "Tıp Dergisi");
	assert.equal(normalized.issn, "1234-5678");
	assert.equal(normalized.pmid, "987654");
	assert.equal(normalized.pmcid, "PMC12345");
	assert.equal(normalized.isRetracted, true);

	const offlineGate = await verifySourcesGate(
		[{ title: "Test", doi: "10.1000/test", authors: ["A. Yazar"], year: 2024 }],
		{
			offlineOnly: true,
			strict: false,
			verifyFn: async (entries) => {
				assert.equal(entries[0]?.year, 2024);
				assert.deepEqual(entries[0]?.authors, ["A. Yazar"]);
				return {
					summary: { total: 1, verified: 0, retracted: 0, concern: 0, corrected: 0, notFound: 0, unverified: 1, metadataMismatch: 0, journalWarnings: 0 },
					results: [{ doi: "10.1000/test", status: "unverified", isRetracted: false, notices: [], sourcesChecked: [] }],
					notes: [],
					retractionWatchLoaded: false,
					retractionWatchCount: 0,
				};
			},
		},
	);
	assert.match(offlineGate.summaryLine, /taranamadı/iu);
	assert.ok(offlineGate.warnings.some((w) => /Retraction Watch/iu.test(w)));

	const strictEval = evaluateStrictGate({
		summary: { total: 2, verified: 0, retracted: 0, concern: 0, corrected: 0, notFound: 0, unverified: 0, metadataMismatch: 1, journalWarnings: 0 },
		results: [
			{ status: "metadata_mismatch", isRetracted: false, notices: [], sourcesChecked: ["crossref"] },
			{ status: "not_found", isRetracted: false, notices: [], sourcesChecked: ["crossref"], suspectedHallucination: true },
		],
		notes: [],
		retractionWatchLoaded: true,
		retractionWatchCount: 10,
	});
	assert.equal(strictEval.passed, false);
	assert.equal(strictEval.counts.metadataMismatch, 1);
	assert.equal(strictEval.counts.suspectedHallucination, 1);

	const ac = new AbortController();
	ac.abort();
	await assert.rejects(() => verifySourcesGate([], { signal: ac.signal }), { name: "AbortError" });
});

test("labels-tr, command-progress, and message-renderers satisfy Wave 0 contracts", async () => {
	assert.equal(labelStatusTr("published"), "yayınlandı");
	assert.equal(labelVerdictTr("PASS"), "GEÇTİ");
	assert.equal(labelStageTr("verify"), "Doğrulama");
	assert.equal(labelBuiltinToolTr("read"), "Oku");
	assert.equal(labelDocxModeTr("both"), "Tez + DergiPark (İkisi)");
	assert.equal(formatAttemptLabel(2), "Deneme: 2");
	assert.equal(formatWebSearchLabel(true), "web araması: var");

	assert.equal(formatElapsedTurkish(65_000), "1 dk 05 sn");
	const progressText = formatCommandProgressText({
		title: "Doğrulanıyor",
		completed: 12,
		total: 45,
		detail: "Crossref",
		elapsedMs: 8_000,
		cancellable: true,
	});
	assert.equal(progressText, "Doğrulanıyor · 12/45 · Crossref · 8 sn · Esc ile iptal");

	const widgetCalls: unknown[] = [];
	const val = await withCommandSpinner(
		{
			mode: "rpc",
			hasUI: true,
			ui: {
				setWidget: (key: string, factory: unknown) => widgetCalls.push([key, Boolean(factory)]),
			},
		} as any,
		{ title: "Test", cancellable: false },
		async ({ update }) => {
			update({ completed: 1, total: 2 });
			return 42;
		},
	);
	assert.equal(val, 42);
	assert.deepEqual(widgetCalls, [["katip-cmd-progress", true], ["katip-cmd-progress", false]]);

	const registered: string[] = [];
	const sent: unknown[] = [];
	const notified: unknown[] = [];
	const fakePi = {
		registerMessageRenderer: (type: string) => registered.push(type),
		sendMessage: (msg: unknown) => sent.push(msg),
	} as any;
	const fakeCtx = { ui: { notify: (msg: string, level: string) => notified.push([msg, level]) } } as any;

	registerKatipMessageRenderers(fakePi);
	assert.deepEqual(registered, ["katip-rapor", "katip-arama", "katip-kaynak"]);

	assert.equal(sendKatipReport(fakePi, fakeCtx, { title: "Kısa", lines: ["Tek satır"] }), "notify");
	assert.equal(notified.length, 1);

	assert.equal(
		sendKatipReport(fakePi, fakeCtx, {
			title: "DOI Raporu",
			lines: Array.from({ length: 14 }, (_, i) => `Satır ${i + 1}`),
			severity: "warning",
			warningBanner: "1 geri çekilmiş makale",
		}),
		"message",
	);
	assert.equal(sent.length, 1);

	const collapsed = renderKatipMessageCardLines(
		{
			customType: "katip-rapor",
			content: Array.from({ length: 14 }, (_, i) => `Satır ${i + 1}`).join("\n"),
			details: { title: "DOI Raporu", badge: "dogrula", count: 14, warningBanner: "1 geri çekilmiş" },
		},
		{ expanded: false },
		mockTheme,
		60,
	);
	const expanded = renderKatipMessageCardLines(
		{
			customType: "katip-rapor",
			content: Array.from({ length: 14 }, (_, i) => `Satır ${i + 1}`).join("\n"),
			details: { title: "DOI Raporu" },
		},
		{ expanded: true },
		mockTheme,
		60,
	);
	assert.ok(collapsed.some((l) => l.includes("Ctrl+O")));
	assert.ok(expanded.length > collapsed.length);
	for (const line of [...collapsed, ...expanded]) {
		assert.ok(visibleWidth(line) <= 60);
	}
});

test("overlay-picker supports detail strip, Home/End, Ctrl+U, double-click, multiSelect, and live input validation", () => {
	const fakeTui = { requestRender: () => undefined, terminal: { rows: 24, columns: 80 } } as any;
	let singleResult: string | undefined;
	const single = createOverlayPickerComponent(
		{
			title: "Seçici",
			items: [
				{ value: "a", label: "Alfa", description: "Uzun açıklama metni alfa öğesi için", category: "Grup" },
				{ value: "b", label: "Beta", description: "Uzun açıklama metni beta öğesi için", category: "Grup" },
			],
			renderPreview: (item) => [`Önizleme: ${item.label}`],
		},
		fakeTui,
		mockTheme,
		mockKeybindings,
		(v) => { singleResult = v; },
	);
	assert.ok(single.render(70).join("\n").includes("Önizleme: Alfa"));
	single.handleInput!("\x1b[F"); // End
	assert.ok(single.render(70).join("\n").includes("Önizleme: Beta"));
	single.handleInput!("\x1b[H"); // Home
	assert.ok(single.render(70).join("\n").includes("Önizleme: Alfa"));

	// Filter then Ctrl+U clears query
	single.handleInput!("b");
	single.handleInput!("e");
	assert.ok(single.render(70).join("\n").includes("Önizleme: Beta"));
	single.handleInput!("\x15"); // Ctrl+U
	assert.ok(single.render(70).join("\n").includes("2 öğe"));

	// First click highlights Beta (row offset 2: 0=category, 1=Alfa, 2=Beta -> y=3+2=5), does not confirm yet.
	single.handleMouse!({ type: "click", button: "left", x: 5, y: 5 } as any);
	assert.equal(singleResult, undefined);
	// Second click on same row confirms Beta.
	single.handleMouse!({ type: "click", button: "left", x: 5, y: 5 } as any);
	assert.equal(singleResult, "b");

	let multiResult: string[] | undefined;
	const multi = createOverlayMultiPickerComponent(
		{
			title: "Çoklu",
			items: [
				{ value: "k1", label: "Makale 1", category: "Sonuçlar" },
				{ value: "k2", label: "Makale 2", category: "Sonuçlar" },
			],
		},
		fakeTui,
		mockTheme,
		mockKeybindings,
		(v) => { multiResult = v; },
	);
	multi.handleInput!(" ");
	multi.handleInput!(Key.down);
	multi.handleInput!(" ");
	assert.ok(multi.render(70).join("\n").includes("2 seçili"));
	multi.handleInput!("\r");
	assert.deepEqual(multiResult, ["k1", "k2"]);

	let inputResult: string | undefined;
	const inputComp = createOverlayInputComponent(
		{
			title: "Slug",
			exampleValue: "klinik-llm",
			validate: (v) => (/^[a-z0-9-]+$/u.test(v) ? null : "Geçersiz slug"),
		},
		fakeTui,
		mockTheme,
		mockKeybindings,
		(v) => { inputResult = v; },
	);
	// Invalid empty Enter blocked
	inputComp.handleInput!("\r");
	assert.equal(inputResult, undefined);
	assert.ok(inputComp.render(60).join("\n").includes("Geçersiz slug"));
	// Tab fills exampleValue, then Enter confirms
	inputComp.handleInput!("\t");
	inputComp.handleInput!("\r");
	assert.equal(inputResult, "klinik-llm");
});
