import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
	buildSearchRowActionItems,
	buildSummarizeCommand,
	registerSearchCommand,
	resolveSummarizeTarget,
	saveSingleSearchRecordToLibrary,
	type SiteSearchRunner,
} from "../extensions/research-tools/commands/search-command.js";
import { readReferenceLibrary } from "../scripts/lib/research/reference-library.mjs";

const SAMPLE_ROWS = [
	{
		title: "Türkçe Doğal Dil İşlemede Transformer Modelleri",
		authors: [{ name: "Yılmaz, Ahmet" }, { name: "Kaya, Zeynep" }],
		year: 2025,
		doi: "10.1000/tr.nlp.2025",
		pdfUrl: "https://example.org/tr-nlp-2025.pdf",
		journal: { name: "Yapay Zeka Dergisi" },
		abstract: "Türkçe metinler için kapsamlı değerlendirme.",
	},
	{
		title: "Klinik Karar Destek Sistemlerinde Doğrulama",
		authors: ["Demir, Selin"],
		year: 2024,
		doi: "10.1000/klinik.2024",
		venue: "Tıp Bilişimi",
		abstract: "Klinik doğrulama protokolleri.",
	},
];

type Handler = (args: string, ctx: unknown) => Promise<void>;

function createSearchHarness(rows = SAMPLE_ROWS) {
	let handler: Handler | undefined;
	const messages: Array<{ content: string; details?: unknown }> = [];
	const userMessages: string[] = [];
	const pi = {
		registerCommand: (name: string, spec: { handler: Handler }) => {
			if (name === "arama") handler = spec.handler;
		},
		sendMessage: (msg: { content: string; details?: unknown }) => messages.push(msg),
		sendUserMessage: (msg: string) => userMessages.push(msg),
	};
	const runner: SiteSearchRunner = async (params) => ({
		source: params.source,
		mode: "search",
		query: params.query,
		totalCount: rows.length,
		returned: rows.length,
		results: rows,
	});
	registerSearchCommand(pi as never, { search: runner, limit: 10 });
	return {
		messages,
		userMessages,
		run: async (args: string, ctx: unknown) => {
			assert.ok(handler, "/arama kaydedilmedi");
			await handler(args, ctx);
		},
	};
}

test("resolveSummarizeTarget, buildSummarizeCommand and saveSingleSearchRecordToLibrary handle PDF, DOI, and citekeys", (t) => {
	assert.equal(resolveSummarizeTarget(SAMPLE_ROWS[0]!), "https://example.org/tr-nlp-2025.pdf");
	assert.equal(buildSummarizeCommand(SAMPLE_ROWS[0]!), "/ozetle https://example.org/tr-nlp-2025.pdf");
	assert.equal(resolveSummarizeTarget(SAMPLE_ROWS[1]!), "10.1000/klinik.2024");
	assert.equal(buildSummarizeCommand(SAMPLE_ROWS[1]!), "/ozetle 10.1000/klinik.2024");
	assert.equal(buildSummarizeCommand({ title: "Sadece Başlık" }), undefined);

	const actionsWithTarget = buildSearchRowActionItems(SAMPLE_ROWS[0]!);
	assert.deepEqual(actionsWithTarget.map((item) => item.value), ["save", "summarize", "read"]);
	const actionsNoTarget = buildSearchRowActionItems({ title: "Bağlantısız" });
	assert.deepEqual(actionsNoTarget.map((item) => item.value), ["save", "read"]);

	const workspace = mkdtempSync(join(tmpdir(), "katip-p2-arama-single-"));
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	const first = saveSingleSearchRecordToLibrary(workspace, SAMPLE_ROWS[0]!);
	assert.equal(first.added, 1);
	assert.ok(first.citekey, "citekey dönmeli");
	const second = saveSingleSearchRecordToLibrary(workspace, SAMPLE_ROWS[0]!);
	assert.equal(second.added, 0);
	assert.equal(second.updated, 1);
	assert.equal(second.citekey, first.citekey);

	const lib = readReferenceLibrary(workspace);
	assert.equal(lib.entries.length, 1);
	assert.equal(lib.entries[0]?.title, SAMPLE_ROWS[0]!.title);
	assert.equal(lib.entries[0]?.venue, "Yapay Zeka Dergisi");
	assert.equal(lib.entries[0]?.url, "https://example.org/tr-nlp-2025.pdf");
});

test("TUI overlay: single result 'Kütüphaneye ekle' saves paper and notifies [@citekey]", async (t) => {
	const workspace = mkdtempSync(join(tmpdir(), "katip-p2-arama-tui-save-"));
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	const h = createSearchHarness();
	const notes: Array<{ message: string; type?: string }> = [];
	const overlayAnswers: unknown[] = [
		{ kind: "row", index: 1, row: SAMPLE_ROWS[0]! },
		"save",
	];
	let customCalls = 0;

	await h.run("trdizin transformer", {
		hasUI: true,
		mode: "tui",
		cwd: workspace,
		ui: {
			custom: async () => overlayAnswers[customCalls++],
			select: async () => {
				throw new Error("overlay varken select çağrılmamalı");
			},
			setEditorText: () => {},
			notify: (message: string, type?: string) => notes.push({ message, type }),
		},
	});

	assert.equal(customCalls, 2);
	const lib = readReferenceLibrary(workspace);
	assert.equal(lib.entries.length, 1);
	const savedKey = lib.entries[0]!.citekey;
	assert.ok(savedKey);
	assert.ok(notes.some((n) => n.message.includes(`[@${savedKey}]`)), `[@citekey] bildirimi eksik: ${JSON.stringify(notes)}`);
});

test("TUI overlay: single result 'Özetle (/ozetle)' places /ozetle <url-or-doi> into editor", async (t) => {
	const workspace = mkdtempSync(join(tmpdir(), "katip-p2-arama-tui-ozetle-"));
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	const h = createSearchHarness();
	let editorText = "";
	const notes: string[] = [];
	const overlayAnswers: unknown[] = [
		{ kind: "row", index: 2, row: SAMPLE_ROWS[1]! },
		"summarize",
	];
	let customCalls = 0;

	await h.run("openalex klinik", {
		hasUI: true,
		mode: "tui",
		cwd: workspace,
		ui: {
			custom: async () => overlayAnswers[customCalls++],
			select: async () => undefined,
			setEditorText: (text: string) => { editorText = text; },
			notify: (message: string) => notes.push(message),
		},
	});

	assert.equal(editorText, "/ozetle 10.1000/klinik.2024");
	assert.ok(notes.some((n) => n.includes("/ozetle 10.1000/klinik.2024")));
	assert.equal(readReferenceLibrary(workspace).entries.length, 0);
});

test("TUI overlay: 'Tüm sayfayı kütüphaneye ekle' batch-saves entire page with counts", async (t) => {
	const workspace = mkdtempSync(join(tmpdir(), "katip-p2-arama-tui-batch-"));
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	const h = createSearchHarness();
	const notes: string[] = [];

	await h.run("openalex klinik", {
		hasUI: true,
		mode: "tui",
		cwd: workspace,
		ui: {
			custom: async () => ({ kind: "save_all" }),
			select: async () => undefined,
			setEditorText: () => {},
			notify: (message: string) => notes.push(message),
		},
	});

	const lib = readReferenceLibrary(workspace);
	assert.equal(lib.entries.length, 2);
	assert.ok(notes.some((n) => n.includes("+2 yeni") && n.includes("toplam 2")));
});

test("select-only fallback supports batch page save, single --oku save, and /ozetle handoff", async (t) => {
	const workspace = mkdtempSync(join(tmpdir(), "katip-p2-arama-select-"));
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	const h = createSearchHarness();
	let editorText = "";
	const notes: string[] = [];

	// 1) --oku 1 -> Kütüphaneye ekle
	await h.run("trdizin --oku 1 transformer", {
		hasUI: true,
		mode: "tui",
		cwd: workspace,
		ui: {
			select: async (_title: string, options: string[]) => options.find((o) => o.startsWith("Kütüphaneye ekle")),
			setEditorText: (text: string) => { editorText = text; },
			notify: (message: string) => notes.push(message),
		},
	});
	assert.equal(readReferenceLibrary(workspace).entries.length, 1);
	const savedKey = readReferenceLibrary(workspace).entries[0]!.citekey;
	assert.ok(notes.some((n) => n.includes(`[@${savedKey}]`)));

	// 2) --oku 1 -> Özetle (/ozetle)
	await h.run("trdizin --oku 1 transformer", {
		hasUI: true,
		mode: "tui",
		cwd: workspace,
		ui: {
			select: async (_title: string, options: string[]) => options.find((o) => o.startsWith("Özetle (/ozetle)")),
			setEditorText: (text: string) => { editorText = text; },
			notify: (message: string) => notes.push(message),
		},
	});
	assert.equal(editorText, "/ozetle https://example.org/tr-nlp-2025.pdf");

	// 3) browse -> ★ Tüm sayfayı kütüphaneye ekle
	await h.run("trdizin transformer", {
		hasUI: true,
		mode: "tui",
		cwd: workspace,
		ui: {
			select: async () => "★ Tüm sayfayı kütüphaneye ekle",
			setEditorText: () => {},
			notify: (message: string) => notes.push(message),
		},
	});
	assert.equal(readReferenceLibrary(workspace).entries.length, 2);
	assert.ok(notes.some((n) => n.includes("+1 yeni, 1 güncel (toplam 2)")));
});
