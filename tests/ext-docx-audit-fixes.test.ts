import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { loadZip } from "./helpers/zip-test.js";

import { registerHelpCommand } from "../extensions/research-tools/commands/help.js";
import { registerInitCommand, registerOutputsCommand } from "../extensions/research-tools/commands/project.js";
import { KAYNAK_USAGE, registerReferenceCommand } from "../extensions/research-tools/commands/reference-command.js";
import { registerResearchCommand } from "../extensions/research-tools/commands/research-command.js";
import { registerSearchCommand } from "../extensions/research-tools/commands/search-command.js";
import { registerSetupCommand } from "../extensions/research-tools/commands/setup-command.js";
import { registerDiscoveryCommands } from "../extensions/research-tools/providers/discovery.js";
import {
	buildNextStepActions,
	extractWorkflowOutcomeFromToolResult,
	publishNextSteps,
	registerNextStepsWidget,
} from "../extensions/research-tools/ui/next-steps-widget.js";
import { registerServiceTierControls } from "../extensions/research-tools/ui/service-tier.js";
import {
	collectSessionSummary,
	formatSessionSummaryLines,
} from "../extensions/research-tools/ui/session-summary-overlay.js";
import { canUseTuiOverlay } from "../extensions/research-tools/ui/tui-guard.js";
import {
	restoreThesisInventoryIntegrity,
	snapshotThesisInventoryIntegrity,
} from "../extensions/docx-export/plugins/thesis-integrity.js";
import { parseKatipWorkspace } from "../src/docx/parser.js";
import { checkDergiparkRuntime, exportDergiparkDocx } from "../src/docx/plugins/dergipark/index.js";
import {
	formatIntegrityCountsLine,
	parseProvenanceSummary,
	parseVerificationSummary,
	stripLeadingHeadingNumber,
} from "../src/docx/plugins/yok-tez/helpers.js";
import { exportYokTezDocx } from "../src/docx/plugins/yok-tez/index.js";
import { loadDocxProfile } from "../src/docx/profiles.js";
import { exportLiteraturDocx } from "../src/docx/registry.js";

const APP_ROOT = resolve(process.cwd());

function makeTempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

async function readDocxPlainText(docxPath: string): Promise<string> {
	const zip = loadZip(readFileSync(docxPath));
	const xml = await zip.file("word/document.xml")!.async("string");
	return xml
		.replace(/<[^>]+>/gu, " ")
		.replace(/&amp;/gu, "&")
		.replace(/&lt;/gu, "<")
		.replace(/&gt;/gu, ">")
		.replace(/&quot;/gu, '"')
		.replace(/\s+/gu, " ")
		.trim();
}

test("BUG-EXT-01: canUseTuiOverlay rejects RPC/print/headless even when ui.custom is defined", () => {
	const customFn = async () => undefined;
	assert.equal(canUseTuiOverlay({ mode: "tui", hasUI: true, ui: { custom: customFn } }), true);
	assert.equal(canUseTuiOverlay({ mode: "tui", ui: { custom: customFn } }), true);
	assert.equal(canUseTuiOverlay({ mode: "tui", hasUI: false, ui: { custom: customFn } }), false);
	assert.equal(canUseTuiOverlay({ mode: "rpc", hasUI: true, ui: { custom: customFn } }), false);
	assert.equal(canUseTuiOverlay({ mode: "print", hasUI: false, ui: { custom: customFn } }), false);
	assert.equal(canUseTuiOverlay({ hasUI: true, ui: { custom: customFn } }), false);
});

test("BUG-EXT-01: /araclar falls back to select and supports filter arg in RPC mode", async () => {
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const sent: Array<{ content?: string; details?: unknown }> = [];
	const pi = {
		getAllTools: () => [
			{
				name: "katip_science_search",
				description: "Akademik arama",
				parameters: { properties: { query: {} } },
				sourceInfo: { source: "local", path: "/repo/extensions/research-tools.ts" },
			},
			{
				name: "katip_docx_yok_tez",
				description: "YÖK Tez DOCX",
				parameters: { properties: { slug: {} } },
				sourceInfo: { source: "local", path: "/repo/extensions/docx-export.ts" },
			},
		],
		registerCommand: (name: string, spec: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
			commands.set(name, spec);
		},
		sendMessage: (msg: { content?: string; details?: unknown }) => {
			sent.push(msg);
		},
	};
	registerDiscoveryCommands(pi as never);

	let customCalls = 0;
	const selectLists: string[][] = [];
	const notes: string[] = [];
	const rpcCtx = {
		mode: "rpc",
		hasUI: true,
		ui: {
			custom: async () => {
				customCalls += 1;
				return undefined;
			},
			select: async (_title: string, items: string[]) => {
				selectLists.push(items);
				return items[0];
			},
			notify: (msg: string) => notes.push(msg),
		},
	};

	await commands.get("araclar")!.handler("science", rpcCtx);
	assert.equal(customCalls, 0, "RPC mode must not call ctx.ui.custom");
	assert.equal(selectLists.length, 1);
	assert.equal(selectLists[0]!.length, 1);
	assert.match(selectLists[0]![0]!, /^katip_science_search /);
	assert.equal(sent.length, 1);

	await commands.get("araclar")!.handler("olmayan_arac_xyz", rpcCtx);
	assert.match(notes.at(-1) ?? "", /eşleşen araştırma aracı bulunamadı/u);
});

test("BUG-EXT-01, 02, 05 & BUG-LAB-08: next-steps global publisher, kapat clearing, invalid arg warnings, RPC select, and slugless deney_kaydet", async () => {
	let sonrakiHandler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
	const pi = {
		on: () => {},
		registerShortcut: () => {},
		registerCommand: (name: string, spec: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
			if (name === "sonraki") sonrakiHandler = spec.handler;
		},
	};
	registerNextStepsWidget(pi as never);
	assert.ok(sonrakiHandler);

	// BUG-EXT-02: Symbol.for publisher exists on globalThis and works across module instances
	const sym = Symbol.for("katip.nextStepsPublisher");
	const globalPub = (globalThis as Record<symbol, unknown>)[sym];
	assert.equal(typeof globalPub, "function");

	const editor: string[] = [];
	const notes: Array<{ msg: string; type?: string }> = [];
	let customCalls = 0;
	let selectCalls = 0;
	const rpcCtx = {
		mode: "rpc",
		hasUI: true,
		cwd: process.cwd(),
		ui: {
			setWidget: () => {},
			setEditorText: (t: string) => editor.push(t),
			notify: (msg: string, type?: string) => notes.push({ msg, type }),
			custom: async () => {
				customCalls += 1;
				return undefined;
			},
			select: async (_title: string, items: string[]) => {
				selectCalls += 1;
				return items[0];
			},
		},
	};

	publishNextSteps(rpcCtx as never, { kind: "docx", slug: "ornek-rapor" });

	// BUG-EXT-05: out-of-range and invalid args warn cleanly instead of silent no-op
	await sonrakiHandler!("9", rpcCtx);
	assert.equal(notes.at(-1)?.type, "warning");
	assert.match(notes.at(-1)?.msg ?? "", /1–2/u);

	await sonrakiHandler!("gecersiz", rpcCtx);
	assert.equal(notes.at(-1)?.type, "warning");
	assert.match(notes.at(-1)?.msg ?? "", /Geçersiz \/sonraki argümanı/u);

	// BUG-EXT-01: bare /sonraki in RPC uses select fallback (not ui.custom)
	await sonrakiHandler!("", rpcCtx);
	assert.equal(customCalls, 0);
	assert.equal(selectCalls, 1);
	assert.equal(editor.at(-1), "/ciktilar");

	// BUG-EXT-05: /sonraki kapat clears BOTH activeState and lastState
	await sonrakiHandler!("kapat", rpcCtx);
	editor.length = 0;
	await sonrakiHandler!("1", rpcCtx);
	assert.equal(editor.length, 0, "dismissed action must not fire after /sonraki kapat");
	assert.match(notes.at(-1)?.msg ?? "", /Etkin bir sonraki adım önerisi yok/u);

	// BUG-LAB-08: deney_kaydet without slug produces valid actions without nonexistent outputs/<slug>.md
	const extracted = extractWorkflowOutcomeFromToolResult({
		toolName: "katip_arastirma",
		input: { islem: "deney_kaydet" },
		details: { ledgerPath: "autoresearch.jsonl", entry: { iteration: 1 }, totalExperiments: 1 },
	});
	assert.deepEqual(extracted, { kind: "deney_kaydet", ledgerPath: "autoresearch.jsonl" });
	const actionsNoSlug = buildNextStepActions(extracted!);
	assert.ok(actionsNoSlug.actions.length >= 2);
	assert.equal(actionsNoSlug.actions.some((a) => a.command.includes("outputs/")), false);
	const actionsWithSlug = buildNextStepActions({ kind: "deney_kaydet", slug: "opt-f1" });
	assert.equal(actionsWithSlug.actions.some((a) => a.command.includes("outputs/opt-f1.md")), false);
});

test("BUG-EXT-04 & BUG-EXT-11: /arama --oku --kaydet saves record; unknown site warns in RPC", async (t) => {
	const ws = makeTempDir("katip-ext-arama-");
	t.after(() => rmSync(ws, { recursive: true, force: true }));

	let aramaHandler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
	const pi = {
		registerCommand: (name: string, spec: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
			if (name === "arama") aramaHandler = spec.handler;
		},
		sendMessage: () => {},
		sendUserMessage: () => {},
	};
	const fakeRow = {
		title: "Attention Is All You Need",
		year: 2017,
		doi: "10.48550/arXiv.1706.03762",
		authors: [{ name: "Ashish Vaswani" }],
		venue: "NeurIPS",
		url: "https://arxiv.org/abs/1706.03762",
	};
	registerSearchCommand(pi as never, {
		search: async () => ({
			source: "openalex",
			query: "transformer",
			total: 1,
			results: [fakeRow],
		}),
	});

	const notes: Array<{ msg: string; type?: string }> = [];
	const rpcCtx = {
		mode: "rpc",
		hasUI: true,
		cwd: ws,
		ui: {
			custom: async () => {
				throw new Error("custom must not be called in RPC");
			},
			select: async () => undefined,
			setEditorText: () => {},
			setWidget: () => {},
			notify: (msg: string, type?: string) => notes.push({ msg, type }),
		},
	};

	await aramaHandler!("openalex --oku 1 --kaydet transformer", rpcCtx);
	const libPath = join(ws, "outputs", ".library", "references.json");
	const lib = JSON.parse(readFileSync(libPath, "utf8")) as { entries: Array<{ title: string }> };
	assert.equal(lib.entries.length, 1);
	assert.equal(lib.entries[0]!.title, "Attention Is All You Need");

	notes.length = 0;
	await aramaHandler!("gecersizkaynak test", rpcCtx);
	assert.ok(notes.some((n) => n.type === "warning" && n.msg.includes("gecersizkaynak")));
});

test("BUG-EXT-01, 06 & 13: /kaynak usage lists panel, panel falls back in RPC, default liste uses CSL APA", async (t) => {
	const ws = makeTempDir("katip-ext-kaynak-");
	t.after(() => rmSync(ws, { recursive: true, force: true }));

	assert.match(KAYNAK_USAGE, /\bpanel\b/u);
	writeFileSync(
		join(ws, "refs.bib"),
		`@article{vaswani2017,\n  author = {Vaswani, Ashish and Shazeer, Noam},\n  title = {Attention Is All You Need},\n  journal = {NeurIPS},\n  year = {2017},\n  pages = {101--124}\n}\n`,
		"utf8",
	);

	let kaynakHandler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
	const sent: Array<{ content?: string }> = [];
	const pi = {
		on: () => {},
		registerCommand: (name: string, spec: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
			if (name === "kaynak") kaynakHandler = spec.handler;
		},
		sendMessage: (m: { content?: string }) => sent.push(m),
	};
	registerReferenceCommand(pi as never);

	const editor: string[] = [];
	const rpcCtx = {
		mode: "rpc",
		hasUI: true,
		cwd: ws,
		ui: {
			custom: async () => {
				throw new Error("custom must not be called in RPC");
			},
			select: async (_title: string, items: string[]) => items[0],
			input: async () => undefined,
			setEditorText: (txt: string) => editor.push(txt),
			notify: () => {},
		},
	};

	await kaynakHandler!("ice-aktar refs.bib", rpcCtx);
	await kaynakHandler!("liste", rpcCtx);
	const listText = sent.at(-1)?.content ?? "";
	assert.equal(listText.includes("101--124"), false, "CSL APA must normalize BibTeX '--' page range");

	await kaynakHandler!("panel", rpcCtx);
	assert.equal(editor.at(-1), "[@vaswani2017]");
});

test("BUG-EXT-09: /oturum-ozeti includes cacheRead and cacheWrite tokens", () => {
	const ctx = {
		cwd: "",
		model: { provider: "magpie", id: "deepseek-v4" },
		sessionManager: {
			getSessionName: () => "test-sess",
			getSessionId: () => "id-1",
			getBranch: () => [
				{
					type: "message",
					message: {
						role: "assistant",
						content: [{ type: "toolCall" }],
						usage: { input: 25535, output: 123, cacheRead: 25472, cacheWrite: 100, cost: { total: 0.01 } },
					},
				},
			],
		},
	};
	const snap = collectSessionSummary(ctx as never);
	assert.equal(snap.cacheReadTokens, 25472);
	assert.equal(snap.cacheWriteTokens, 100);
	assert.equal(snap.totalTokens, 51230);
	const text = formatSessionSummaryLines(snap).join("\n");
	assert.match(text, /önbellek okuma/u);
	assert.match(text, /önbellek yazma/u);
	assert.match(text, /51[.,]230/u);
});

test("BUG-EXT-01, 12 & 13: /yardim, /baslat, /ciktilar, /kurulum, /hizmet-katmani, /arastirma RPC fixes", async (t) => {
	const ws = makeTempDir("katip-ext-polish-");
	t.after(() => rmSync(ws, { recursive: true, force: true }));

	const cmds = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const pi = {
		on: () => {},
		getCommands: () => [{ name: "derinarastir", description: "Derin araştırma" }],
		registerCommand: (name: string, spec: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
			cmds.set(name, spec);
		},
		sendMessage: () => {},
	};
	registerHelpCommand(pi as never);
	registerInitCommand(pi as never);
	registerOutputsCommand(pi as never);
	registerSetupCommand(pi as never);
	registerServiceTierControls(pi as never);
	registerResearchCommand(pi as never);

	const notes: Array<{ msg: string; type?: string }> = [];
	const editor: string[] = [];
	let lastSelectItems: string[] = [];
	const rpcCtx = {
		mode: "rpc",
		hasUI: true,
		cwd: ws,
		ui: {
			custom: async () => {
				throw new Error("custom must not be called in RPC");
			},
			select: async (_title: string, items: string[]) => {
				lastSelectItems = items;
				return items[0];
			},
			setEditorText: (s: string) => editor.push(s),
			setStatus: () => {},
			notify: (msg: string, type?: string) => notes.push({ msg, type }),
		},
	};

	// /yardim omits `---` separator items & filters query / warns on unknown arg
	await cmds.get("yardim")!.handler("derinarastir", rpcCtx);
	assert.equal(lastSelectItems.some((s) => s.startsWith("---")), false);
	assert.ok(lastSelectItems.some((s) => s.includes("/derinarastir")));
	await cmds.get("yardim")!.handler("olmayan_komut_xyz", rpcCtx);
	assert.equal(notes.at(-1)?.type, "warning");

	// /baslat avoids `.;` double punctuation on second run
	await cmds.get("baslat")!.handler("", rpcCtx);
	await cmds.get("baslat")!.handler("", rpcCtx);
	assert.equal((notes.at(-1)?.msg ?? "").includes(".;"), false);

	// /ciktilar normalizes relative paths with forward slashes
	mkdirSync(join(ws, "outputs", ".plans"), { recursive: true });
	writeFileSync(join(ws, "outputs", ".plans", "test-slug.md"), "# Plan\n", "utf8");
	await cmds.get("ciktilar")!.handler("", rpcCtx);
	assert.equal(lastSelectItems.some((item) => item.includes("\\")), false);
	assert.equal((editor.at(-1) ?? "").includes("\\"), false);

	// /kurulum <arg> gives helpful CLI hint
	await cmds.get("kurulum")!.handler("docx", rpcCtx);
	assert.match(notes.at(-1)?.msg ?? "", /\/docx-ayar/u);
	assert.match(notes.at(-1)?.msg ?? "", /katip kurulum/u);

	// /hizmet-katmani respects ctx.mode === "rpc" without inspecting process.argv
	await cmds.get("hizmet-katmani")!.handler("", rpcCtx);
	assert.match(notes.at(-1)?.msg ?? "", /Mevcut hizmet katmanı:/u);
});

test("BUG-EXT-03, BUG-EXT-07, BUG-DEEP-12, BUG-WRT-10 & BUG-WRT-11: DOCX Öz parsing, heading dedup, generic YÖK cover, thesis branding, integrity snapshot, DergiPark banner", async (t) => {
	const ws = makeTempDir("katip-ext-docx-");
	t.after(() => rmSync(ws, { recursive: true, force: true }));

	// 1. Report with `## Öz` and pre-numbered headings (`## 1. Giriş`, `## 2. Bulgular`) and `konu` mode
	mkdirSync(join(ws, "outputs"), { recursive: true });
	writeFileSync(
		join(ws, "outputs", "iklim-oz.md"),
		[
			"# İklim Modelleri İncelemesi",
			"",
			"- **İş Akışı:** literatur (konu)",
			"- **Yazar:** Dr. Deniz Kaya",
			"- **Kurum:** Ankara Üniversitesi",
			"",
			"## Öz",
			"",
			"Bu özgün Türkçe özet metni kesinlikle korunmalıdır.",
			"",
			"**Anahtar Kelimeler:** iklim modeli, sıcaklık tahmini, veri asimilasyonu",
			"",
			"## Abstract",
			"",
			"This original English abstract tests fallback keyword behavior.",
			"",
			"## 1. Giriş",
			"",
			"### 1.1. Arka Plan",
			"",
			"İklim modelleri atmosfer dinamiğini çözer [1].",
			"",
			"## 2. Bulgular",
			"",
			"Temel bulgular burada özetlenmektedir [1].",
			"",
			"## Kaynakça",
			"",
			"1. Kaya, D. (2024). İklim Tahmini. Atmosfer Dergisi. https://doi.org/10.1000/iklim.1",
			"",
		].join("\n"),
		"utf8",
	);

	const ir = parseKatipWorkspace({ workspace: ws, slug: "iklim-oz" });
	assert.match(ir.abstractTr ?? "", /özgün Türkçe özet metni/u);
	assert.deepEqual(ir.keywordsTr, ["iklim modeli", "sıcaklık tahmini", "veri asimilasyonu"]);

	// BUG-DEEP-12: implicit `profile: "kaeu"` on `yok-tez` must use generic YÖK Tez cover, NOT KAEÜ cover
	const yokRun = await exportLiteraturDocx({
		workspace: ws,
		slug: "iklim-oz",
		formats: ["yok-tez"],
		profile: "kaeu",
		appRoot: APP_ROOT,
	});
	assert.equal(yokRun.ok, true, JSON.stringify(yokRun.errors));
	const yokText = await readDocxPlainText(yokRun.results[0]!.outputPath);
	assert.equal(yokText.includes("KIRŞEHİR AHİ EVRAN ÜNİVERSİTESİ"), false, "implicit default must not stamp KAEÜ cover on yok-tez");
	assert.equal(yokText.includes("large language models, Turkish academic literature"), false, "hardcoded LLM keywords must be removed");
	assert.match(yokText, /özgün Türkçe özet metni/u);
	assert.equal(yokText.includes("1. 1. Giriş"), false, "BUG-WRT-10: no double numbering on H1");
	assert.equal(yokText.includes("1.1. 1.1. Arka Plan"), false, "BUG-WRT-10: no double numbering on H2");

	// BUG-EXT-03, 07 & BUG-DEEP-12: DergiPark (when Python renderer is available)
	if (checkDergiparkRuntime(APP_ROOT).ok) {
		const dpOut = join(ws, "outputs", "iklim-oz-dergipark.docx");
		const dpRes = await exportDergiparkDocx({
			ir,
			outPath: dpOut,
			prismaImgPath: join(ws, "outputs", "iklim-oz-prisma.png"),
			appRoot: APP_ROOT,
		});
		assert.equal(dpRes.validation.ok, true);
		const dpText = await readDocxPlainText(dpOut);
		assert.match(dpText, /DERLEME\s+\|\s+NARRATIVE REVIEW/u);
		assert.equal(dpText.includes("SİSTEMATİK DERLEME  |  SYSTEMATIC REVIEW"), false);
		assert.match(dpText, /özgün Türkçe özet metni/u);
		assert.equal(dpText.includes("1. Öz"), false);
		assert.equal(dpText.includes("1. 1. Giriş"), false);
		assert.equal(dpText.includes("2. 2. Bulgular"), false);
	}

	// BUG-WRT-11: thesisMode cover branding & live integrityReport + inventory preservation
	assert.equal(stripLeadingHeadingNumber("1.2. Yöntem"), "Yöntem");
	mkdirSync(join(ws, "outputs", ".tez", "tez-ornek"), { recursive: true });
	mkdirSync(join(ws, "outputs", ".drafts"), { recursive: true });
	writeFileSync(
		join(ws, "outputs", ".tez", "tez-ornek", "tez.json"),
		JSON.stringify({
			slug: "tez-ornek",
			title: "Akıllı Tarım Sistemleri",
			university: "Orta Doğu Teknik Üniversitesi",
			institute: "Fen Bilimleri Enstitüsü",
			department: "Bilgisayar Mühendisliği",
			degree: "Yüksek Lisans",
			author: "Ayşe Demir",
			advisor: "Prof. Dr. Ali Veli",
			date: "2026-12-03",
		}),
		"utf8",
	);
	writeFileSync(
		join(ws, "outputs", "tez-ornek-tez.md"),
		"# Akıllı Tarım Sistemleri\n\n## Özet\n\nTez özeti.\n\n# 1. Giriş\n\nGiriş metni.\n\n## Kaynakça\n\n1. Demir, A. (2024). Tarım. https://doi.org/10.1000/tarim.1\n",
		"utf8",
	);
	const invPath = join(ws, "outputs", ".drafts", "tez-ornek-tez-inventory.json");
	writeFileSync(
		invPath,
		JSON.stringify({
			sources: [{ citekey: "demir2024", doi: "10.1000/tarim.1", title: "Tarım", integrity: "clean" }],
			records: [{ citekey: "demir2024", doi: "10.1000/tarim.1", title: "Tarım", integrity: "clean" }],
		}),
		"utf8",
	);
	const snap = snapshotThesisInventoryIntegrity(ws, "tez-ornek");
	// Simulate assembleThesis resetting integrity to unknown
	writeFileSync(
		invPath,
		JSON.stringify({
			sources: [{ citekey: "demir2024", doi: "10.1000/tarim.1", title: "Tarım", integrity: "unknown" }],
			records: [{ citekey: "demir2024", doi: "10.1000/tarim.1", title: "Tarım", integrity: "unknown" }],
		}),
		"utf8",
	);
	const restoredCount = restoreThesisInventoryIntegrity(ws, "tez-ornek", snap);
	assert.equal(restoredCount, 2);

	const thesisIr = parseKatipWorkspace({
		workspace: ws,
		slug: "tez-ornek",
		reportPath: "outputs/tez-ornek-tez.md",
	});
	const liveReport = {
		summary: { total: 21, verified: 20, corrected: 1, unverified: 0, retracted: 0, notFound: 0, metadataMismatch: 0 },
		results: [{ citekey: "demir2024", doi: "10.1000/tarim.1", status: "verified" }],
	};
	thesisIr.integrityReport = liveReport;
	const prov = parseProvenanceSummary("# Tez Kaynak Kökeni\n\n## Birleştirilen Bölümler\n", thesisIr.sources, liveReport);
	assert.equal(formatIntegrityCountsLine(prov.integrityCounts), "Kaynak Bütünlüğü: 20 clean, 0 unknown, 1 corrected");
	const ver = parseVerificationSummary(null, liveReport);
	assert.equal(ver.verdict, "PASS WITH NOTES");

	const thesisDocx = join(ws, "outputs", "tez-ornek-yok-tez.docx");
	const thesisRes = await exportYokTezDocx({
		ir: thesisIr,
		outPath: thesisDocx,
		profile: loadDocxProfile({ profile: "yok-varsayilan", appRoot: APP_ROOT }),
		thesisMode: true,
	});
	assert.equal(thesisRes.validation.ok, true);
	const thesisText = await readDocxPlainText(thesisDocx);
	assert.match(thesisText, /ORTA DOĞU TEKNİK ÜNİVERSİTESİ/u);
	assert.match(thesisText, /Fen Bilimleri Enstitüsü/u);
	assert.match(thesisText, /Yüksek Lisans Tezi/u);
	assert.equal(thesisText.includes("KATIP AKADEMİK ARAŞTIRMA SENTEZİ"), false);
	assert.equal(thesisText.includes("Otomatik Literatür Taraması ve Kanıt Sentezi"), false);
	assert.match(thesisText, /20 clean, 0 unknown, 1 corrected/u);
	assert.equal(thesisText.includes("1. 1. Giriş"), false);
});

test("BUG-EXT-01 & BUG-EXT-08: /docx-ayar RPC select fallback and preflight warning deduplication", async (t) => {
	const ws = makeTempDir("katip-ext-docx-cmd-");
	t.after(() => rmSync(ws, { recursive: true, force: true }));
	const { registerDocxCommands } = await import("../extensions/docx-export/commands/docx-commands.js");

	const cmds = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const sent: Array<{ content?: string }> = [];
	const pi = {
		on: () => {},
		registerCommand: (name: string, spec: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
			cmds.set(name, spec);
		},
		sendMessage: (m: { content?: string }) => sent.push(m),
	};
	registerDocxCommands(pi as never);

	let selectCalls = 0;
	const rpcCtx = {
		mode: "rpc",
		hasUI: true,
		cwd: ws,
		ui: {
			custom: async () => {
				throw new Error("custom must not be called in RPC");
			},
			select: async () => {
				selectCalls += 1;
				return undefined;
			},
			setStatus: () => {},
			setWidget: () => {},
			notify: () => {},
		},
	};

	await cmds.get("docx-ayar")!.handler("stil", rpcCtx);
	assert.equal(selectCalls, 1, "bare /docx-ayar stil must fall back to ctx.ui.select in RPC");

	mkdirSync(join(ws, "outputs"), { recursive: true });
	writeFileSync(
		join(ws, "outputs", "kisa-rapor.md"),
		"# Kısa Rapor\n\n## Giriş\n\nDeneme metni.\n",
		"utf8",
	);
	await cmds.get("docx")!.handler("kisa-rapor kaeu --on-kontrol", rpcCtx);
	const reportText = sent.at(-1)?.content ?? "";
	const warnLines = reportText.split(/\r?\n/u).filter((l) => l.includes("Uyarı (kaeu):"));
	assert.equal(warnLines.length, 0, `preflight warnings already shown in report must not repeat as Uyarı (kaeu): ${warnLines.join(" | ")}`);
});

test("BUG-EXT-14, BUG-EXT-15 & thesis inventory genre/publisher forwarding (#57)", async (t) => {
	const ws = makeTempDir("katip-ext-micro-");
	t.after(() => rmSync(ws, { recursive: true, force: true }));

	// 1. BUG-EXT-14: /araclar includes KATIP tools when Pi 1.4 loads KATIP as a package
	const cmds = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const pi = {
		getAllTools: () => [
			{
				name: "katip_science_search",
				description: "Akademik arama",
				parameters: { properties: { query: {} } },
				sourceInfo: {
					source: "c:\\Users\\ozi_t\\Desktop\\feynmanproje",
					path: "c:\\Users\\ozi_t\\Desktop\\feynmanproje\\extensions\\research-tools.ts",
					scope: "user",
					origin: "package",
				},
			},
			{
				name: "katip_docx_yok_tez",
				description: "YÖK Tez DOCX",
				parameters: { properties: { slug: {} } },
				sourceInfo: {
					source: "npm:@hypsunk/katip",
					path: "/usr/lib/node_modules/@hypsunk/katip/extensions/docx-export.ts",
					scope: "user",
					origin: "package",
				},
			},
			{
				name: "schedule_prompt",
				description: "Hidden third-party tool",
				parameters: { properties: {} },
				sourceInfo: {
					source: "npm:pi-schedule-prompt",
					path: "/repo/node_modules/pi-schedule-prompt/extensions/research-tools.ts",
					scope: "project",
					origin: "package",
				},
			},
		],
		on: () => {},
		registerCommand: (name: string, spec: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
			cmds.set(name, spec);
		},
		sendMessage: () => {},
	};
	registerDiscoveryCommands(pi as never);
	registerResearchCommand(pi as never);

	let seenTools: string[] = [];
	let seenTitle = "";
	const rpcCtx = {
		mode: "rpc",
		hasUI: true,
		cwd: ws,
		ui: {
			custom: async () => undefined,
			select: async (title: string, items: string[]) => {
				seenTitle = title;
				seenTools = items;
				return undefined;
			},
			notify: () => {},
		},
	};
	await cmds.get("araclar")!.handler("", rpcCtx);
	assert.equal(seenTools.length, 2);
	assert.ok(seenTools.some((l) => l.startsWith("katip_science_search ") && l.endsWith("[eklenti]")));
	assert.ok(seenTools.some((l) => l.startsWith("katip_docx_yok_tez ") && l.endsWith("[eklenti]")));
	assert.equal(seenTools.some((l) => l.startsWith("schedule_prompt ")), false);

	// 2. BUG-EXT-15: slugless `/arastirma durum` select title says `/arastirma durum`
	const { createRun } = await import("../scripts/lib/research/index.mjs");
	createRun({ workspace: ws, workflow: "derinarastir", topic: "Test baslik kontrolu" });
	await cmds.get("arastirma")!.handler("durum", rpcCtx);
	assert.match(seenTitle, /^\/arastirma durum için araştırma koşusu seçin$/u);

	// 3. #54 minor: inventory genre/publisher/type forwarded to DocxIr.sources + APA 7 DOCX bibliography
	mkdirSync(join(ws, "outputs", ".drafts"), { recursive: true });
	writeFileSync(
		join(ws, "outputs", "tez-genre-tez.md"),
		[
			"# Tez Kaynakça Denemesi",
			"",
			"## Özet",
			"",
			"Kısa özet.",
			"",
			"# 1. Giriş",
			"",
			"Klinik çalışma bulguları (Demir, 2024).",
			"",
			"## Kaynakça",
			"",
			"1. Demir, A. (2024). Klinik Karar Destek Sistemleri [Doktora Tezi, Hacettepe Üniversitesi Sağlık Bilimleri Enstitüsü].",
			"",
		].join("\n"),
		"utf8",
	);
	const invRecord = {
		recordId: "R1",
		citekey: "demir2024",
		type: "thesis",
		title: "Klinik Karar Destek Sistemleri",
		authors: ["Demir, Ayşe"],
		year: 2024,
		genre: "Doktora Tezi",
		publisher: "Hacettepe Üniversitesi Sağlık Bilimleri Enstitüsü",
		venue: "Hacettepe Üniversitesi Sağlık Bilimleri Enstitüsü",
		integrity: "unknown",
	};
	writeFileSync(
		join(ws, "outputs", ".drafts", "tez-genre-tez-inventory.json"),
		JSON.stringify({ sources: [invRecord], records: [invRecord] }),
		"utf8",
	);
	const ir = parseKatipWorkspace({
		workspace: ws,
		slug: "tez-genre",
		reportPath: "outputs/tez-genre-tez.md",
	});
	assert.equal(ir.sources[0]?.type, "thesis");
	assert.equal(ir.sources[0]?.genre, "Doktora Tezi");
	assert.equal(ir.sources[0]?.publisher, "Hacettepe Üniversitesi Sağlık Bilimleri Enstitüsü");
	assert.equal(ir.cslJson[0]?.genre, "Doktora Tezi");
	assert.equal(ir.cslJson[0]?.publisher, "Hacettepe Üniversitesi Sağlık Bilimleri Enstitüsü");

	const outDocx = join(ws, "outputs", "tez-genre-yok-tez.docx");
	const expRes = await exportLiteraturDocx({
		workspace: ws,
		slug: "tez-genre",
		reportPath: "outputs/tez-genre-tez.md",
		formats: ["yok-tez"],
		citationStyle: "apa",
		locale: "tr-TR",
		appRoot: APP_ROOT,
	});
	assert.equal(expRes.ok, true, JSON.stringify(expRes.errors));
	const docxText = await readDocxPlainText(expRes.results[0]!.outputPath ?? outDocx);
	assert.match(docxText, /Doktora Tezi/u);
	assert.match(docxText, /Hacettepe Üniversitesi Sağlık Bilimleri Enstitüsü/u);
});
