import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { describe, it } from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { registerResearchEngine } from "../extensions/research-tools/engine/research-engine.js";
import { handleChunkDocument } from "../extensions/research-tools/engine/research-utility-tools.js";
import {
	buildBoundedPreview,
	convertParsedJsonToMarkdown,
	isPdfInputPath,
	loadDefaultLiteParseFactory,
	registerPdfLayoutFallback,
	resolveSafeDocparserJsonPath,
	type LiteParseFactory,
	type LiteParseMarkdownConfig,
	type LiteParsePageInput,
	type PdfLayoutFallbackOptions,
} from "../extensions/research-tools/providers/pdf-layout-fallback.js";
import { createWebDocToolRenderer } from "../extensions/research-tools/ui/web-doc-tool-renderers.js";

type Handler = (event: unknown, ctx: unknown) => unknown;

function createHarness(options?: PdfLayoutFallbackOptions, withEngine = false) {
	const handlers = new Map<string, Handler[]>();
	const tools = new Map<string, Parameters<ExtensionAPI["registerTool"]>[0]>();
	const pi = {
		on(name: string, fn: Handler) {
			const list = handlers.get(name) ?? [];
			list.push(fn);
			handlers.set(name, list);
			return () => {};
		},
		registerTool(tool: Parameters<ExtensionAPI["registerTool"]>[0]) {
			tools.set(tool.name, tool);
		},
		events: { emit() {}, on: () => () => {} },
	} as unknown as ExtensionAPI;

	registerPdfLayoutFallback(pi, options);
	if (withEngine) registerResearchEngine(pi);

	return {
		tools,
		async emitCall(event: Record<string, unknown>, cwd = process.cwd()) {
			for (const fn of handlers.get("tool_call") ?? []) await fn(event, { cwd });
		},
		async emitResult(event: Record<string, unknown>, cwd = process.cwd()) {
			const current = { ...event };
			for (const fn of handlers.get("tool_result") ?? []) {
				const res = (await fn(current, { cwd })) as
					| { content?: unknown; details?: unknown; structuredContent?: unknown; isError?: boolean }
					| undefined;
				if (!res) continue;
				if (res.content !== undefined) current.content = res.content;
				if (res.details !== undefined) current.details = res.details;
				if (res.structuredContent !== undefined) current.structuredContent = res.structuredContent;
				if (res.isError !== undefined) current.isError = res.isError;
			}
			return current;
		},
		async emitExecutionEnd(event: Record<string, unknown>, cwd = process.cwd()) {
			for (const fn of handlers.get("tool_execution_end") ?? []) await fn(event, { cwd });
		},
		async emitShutdown() {
			for (const fn of handlers.get("session_shutdown") ?? []) {
				await fn({ type: "session_shutdown", reason: "quit" }, { cwd: process.cwd() });
			}
		},
	};
}

function makeDocparserDir(root = tmpdir()): string {
	return mkdtempSync(join(root, "pi-document-parse-"));
}

function buildTwoColumnTextItems(lineCount = 12): Array<Record<string, unknown>> {
	const items: Array<Record<string, unknown>> = [];
	for (let i = 0; i < lineCount; i += 1) {
		const y = 100 + i * 16;
		items.push(
			{ text: `Left column sentence number ${i + 1} with realistic prose width.`, x: 48, y, width: 220, height: 11, fontName: "Times-Roman", fontSize: 10 },
			{ text: `Right column sentence number ${i + 1} with distinct prose width.`, x: 324, y, width: 220, height: 11, fontName: "Times-Roman", fontSize: 10 },
		);
	}
	return items;
}

function buildBorderlessTableItems(): Array<Record<string, unknown>> {
	const rows = [
		["Intervention", "Hip RR", "Vertebral RR", "Grade"],
		["Alendronate", "0.60", "0.55", "High"],
		["Risedronate", "0.74", "0.61", "High"],
		["Zoledronate", "0.59", "0.30", "High"],
		["Denosumab", "0.60", "0.32", "High"],
		["Romosozumab", "0.64", "0.27", "High"],
	];
	const xs = [48, 210, 320, 440];
	const widths = [120, 65, 85, 50];
	const items: Array<Record<string, unknown>> = [
		{ text: "Antifracture efficacy summary", x: 48, y: 60, width: 260, height: 14, fontName: "Helvetica-Bold", fontSize: 13 },
	];
	rows.forEach((row, r) => {
		row.forEach((cell, c) => {
			items.push({ text: cell, x: xs[c]!, y: 100 + r * 18, width: widths[c]!, height: 10, fontName: r === 0 ? "Helvetica-Bold" : "Helvetica", fontSize: 10 });
		});
	});
	return items;
}

function fakeSummary(outputPath: string, sourcePath = "paper.pdf", pageCount = 1, format = "json"): string {
	return [
		`Parsed document: ${sourcePath}`,
		`Resolved path: ${sourcePath}`,
		`Output format: ${format}`,
		`Pages parsed: ${pageCount}`,
		`Parsed output saved to: ${outputPath}`,
		"Preview:",
		'{"pages":[...]}',
	].join("\n");
}

const plainTheme = {
	fg: (_token: string, text: string) => text,
	bg: (_token: string, text: string) => text,
	bold: (text: string) => text,
};

describe("pdf-layout-fallback", () => {
	it("isPdfInputPath matches PDFs case-insensitively and ignores non-PDF paths", () => {
		for (const yes of ["paper.pdf", "REPORT.PDF", "@nested/guideline.Pdf", "  C:\\docs\\study\u00A0v2.pdf  "]) {
			assert.equal(isPdfInputPath(yes), true, yes);
		}
		for (const no of ["draft.docx", "macro.docm", "slides.pptx", "sheet.xlsx", "paper.pdf.txt", ".pdf", "folder.pdf/", "folder.pdf\\", "paper.pdf\0.txt", ""]) {
			assert.equal(isPdfInputPath(no), false, no);
		}
	});

	it("tool_call mutates format to json only for default/text PDF calls and leaves json/non-PDF untouched", async () => {
		const harness = createHarness({ loadLiteParse: () => null });

		const defaultPdf: Record<string, unknown> = { path: "@paper.PDF" };
		await harness.emitCall({ type: "tool_call", toolCallId: "tc-def", toolName: "document_parse", input: defaultPdf });
		assert.equal(defaultPdf.format, "json");

		const explicitUndef: Record<string, unknown> = { path: "paper.pdf", format: undefined };
		await harness.emitCall({ type: "tool_call", toolCallId: "tc-undef", toolName: "document_parse", input: explicitUndef });
		assert.equal(explicitUndef.format, "json");

		const explicitText: Record<string, unknown> = { path: "paper.pdf", format: "text" };
		await harness.emitCall({ type: "tool_call", toolCallId: "tc-text", toolName: "document_parse", input: explicitText });
		assert.equal(explicitText.format, "json");

		const explicitJson: Record<string, unknown> = { path: "paper.pdf", format: "json" };
		await harness.emitCall({ type: "tool_call", toolCallId: "tc-json", toolName: "document_parse", input: explicitJson });
		assert.equal(explicitJson.format, "json");

		const docxInput: Record<string, unknown> = { path: "thesis.docx" };
		const pptxInput: Record<string, unknown> = { path: "deck.pptx", format: "text" };
		const xlsxInput: Record<string, unknown> = { path: "data.xlsx" };
		const otherTool: Record<string, unknown> = { path: "paper.pdf" };
		await harness.emitCall({ type: "tool_call", toolCallId: "tc-docx", toolName: "document_parse", input: docxInput });
		await harness.emitCall({ type: "tool_call", toolCallId: "tc-pptx", toolName: "document_parse", input: pptxInput });
		await harness.emitCall({ type: "tool_call", toolCallId: "tc-xlsx", toolName: "document_parse", input: xlsxInput });
		await harness.emitCall({ type: "tool_call", toolCallId: "tc-other", toolName: "read", input: otherTool });
		assert.equal(docxInput.format, undefined);
		assert.equal(pptxInput.format, "text");
		assert.equal(xlsxInput.format, undefined);
		assert.equal(otherTool.format, undefined);

		const frozen = Object.freeze({ path: "frozen.pdf" });
		await harness.emitCall({ type: "tool_call", toolCallId: "tc-frozen", toolName: "document_parse", input: frozen });
		assert.equal((frozen as Record<string, unknown>).format, undefined);

		const dir = makeDocparserDir();
		try {
			const jsonPath = join(dir, "parsed.json");
			writeFileSync(jsonPath, JSON.stringify({ pages: [{ pageNum: 1, width: 612, height: 792, text: "raw", textItems: [] }], text: "raw" }), "utf8");
			const res = await harness.emitResult({
				type: "tool_result",
				toolCallId: "tc-json",
				toolName: "document_parse",
				input: explicitJson,
				isError: false,
				content: [{ type: "text", text: fakeSummary(jsonPath) }],
				details: { sourcePath: "paper.pdf", outputFormat: "json", outputPath: jsonPath, pageCount: 1 },
			});
			assert.equal((res.details as { outputPath: string }).outputPath, jsonPath);
			assert.equal((res.details as { outputFormat: string }).outputFormat, "json");
			assert.equal(existsSync(join(dir, "parsed.md")), false);
			assert.equal(existsSync(join(dir, "parsed.txt")), false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("bounds tracked Map entries and prunes on tool_result, tool_execution_end, and session_shutdown", async () => {
		const spyFactory: LiteParseFactory = () => ({
			parsePages: (pages) => ({ pages: pages.map((p) => ({ pageNum: p.pageNumber, markdown: `Page ${p.pageNumber} ok` })) }),
		});
		const harness = createHarness({ loadLiteParse: () => spyFactory, maxTrackedCalls: 2 });
		const dir = makeDocparserDir();
		try {
			const jsonPath = join(dir, "parsed.json");
			writeFileSync(jsonPath, JSON.stringify({ pages: [{ pageNum: 1, width: 612, height: 792, text: "hi", textItems: [{ text: "hi", x: 10, y: 10, width: 20, height: 10 }] }], text: "hi" }), "utf8");
			const makeResult = (id: string, isError = false) => ({
				type: "tool_result",
				toolCallId: id,
				toolName: "document_parse",
				input: { path: "a.pdf", format: "json" },
				isError,
				content: [{ type: "text", text: fakeSummary(jsonPath) }],
				details: { outputPath: jsonPath, outputFormat: "json", pageCount: 1 },
			});

			await harness.emitCall({ type: "tool_call", toolCallId: "c1", toolName: "document_parse", input: { path: "a.pdf" } });
			await harness.emitCall({ type: "tool_call", toolCallId: "c2", toolName: "document_parse", input: { path: "a.pdf" } });
			await harness.emitCall({ type: "tool_call", toolCallId: "c3", toolName: "document_parse", input: { path: "a.pdf" } });

			assert.equal(((await harness.emitResult(makeResult("c1"))).details as { outputFormat: string }).outputFormat, "json");

			await harness.emitExecutionEnd({ type: "tool_execution_end", toolCallId: "c2", toolName: "document_parse" });
			assert.equal(((await harness.emitResult(makeResult("c2"))).details as { outputFormat: string }).outputFormat, "json");

			const r3Err = await harness.emitResult(makeResult("c3", true));
			assert.equal(r3Err.isError, true);
			assert.equal(((await harness.emitResult(makeResult("c3", false))).details as { outputFormat: string }).outputFormat, "json");

			await harness.emitCall({ type: "tool_call", toolCallId: "c4", toolName: "document_parse", input: { path: "a.pdf" } });
			await harness.emitShutdown();
			assert.equal(((await harness.emitResult(makeResult("c4"))).details as { outputFormat: string }).outputFormat, "json");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("passes words: [] on every textItem and required LiteParse markdown config", () => {
		let seenConfig: LiteParseMarkdownConfig | undefined;
		let seenPages: LiteParsePageInput[] = [];
		const factory: LiteParseFactory = (config) => {
			seenConfig = config;
			return {
				parsePages(pages) {
					seenPages = pages;
					return { pages: pages.map((p) => ({ pageNum: p.pageNumber, markdown: `# P${p.pageNumber}\n\nConverted` })) };
				},
			};
		};

		const result = convertParsedJsonToMarkdown(
			{
				pages: [
					{ pageNum: 5, width: 612, height: 792, text: "raw 5", textItems: [{ text: "Hello\r\nOCR \uD800", x: 10, y: 20, width: 100, height: 12, fontName: "Times", fontSize: 10, confidence: 0.91 }] },
					{ pageNum: 6, width: 612, height: 792, text: "raw 6", textItems: [{ text: "Native", x: 10, y: 20, width: 80, height: 12 }] },
				],
				text: "raw 5\nraw 6",
			},
			factory,
		);

		assert.deepEqual(seenConfig, { outputFormat: "markdown", keepHeadersFooters: false, quiet: true });
		assert.deepEqual(seenPages[0]!.textItems[0]!.words, []);
		assert.equal(seenPages[0]!.textItems[0]!.confidence, 0.91);
		assert.equal(seenPages[0]!.textItems[0]!.text, "Hello\nOCR \uFFFD");
		assert.deepEqual(seenPages[1]!.textItems[0]!.words, []);
		assert.equal(result.kind, "markdown");
		if (result.kind === "markdown") {
			assert.equal(result.content, "<!-- Page 5 -->\n\n# P5\n\nConverted\n\n<!-- Page 6 -->\n\n# P6\n\nConverted\n");
			assert.equal(result.content.includes("\r"), false);
		}
	});

	it("real LiteParse.parsePages de-interleaves 2-column page, preserves 1-column, table, OCR, UTF-8/surrogates, and skips blank fence", async () => {
		const factory = await loadDefaultLiteParseFactory();
		assert.ok(factory, "real @llamaindex/liteparse should resolve via pi-docparser/package.json");

		const converted = convertParsedJsonToMarkdown(
			{
				pages: [
					{
						pageNum: 1, width: 612, height: 792, text: "Single col",
						textItems: [
							{ text: "Türkçe Özet: şğıöüçİ 😀 \uD800 testi", x: 48, y: 80, width: 280, height: 14, fontName: "Helvetica-Bold", fontSize: 13 },
							{ text: "OCR satırı doğrulandı.", x: 48, y: 110, width: 180, height: 11, confidence: 0.89 },
						],
					},
					{ pageNum: 2, width: 612, height: 792, text: "Left    Right", textItems: buildTwoColumnTextItems(12) },
					{ pageNum: 3, width: 612, height: 792, text: "", textItems: [] },
					{ pageNum: 4, width: 612, height: 792, text: "table raw", textItems: buildBorderlessTableItems() },
				],
				text: "combined raw text",
			},
			factory,
		);
		assert.equal(converted.kind, "markdown");
		if (converted.kind !== "markdown") return;

		assert.equal(converted.pageCount, 4);
		assert.equal(converted.content.includes("\r"), false);
		assert.equal(converted.content.startsWith("\uFEFF"), false);
		assert.match(converted.content, /<!-- Page 1 -->/u);
		assert.match(converted.content, /Türkçe Özet: şğıöüçİ 😀 \uFFFD testi/u);
		assert.match(converted.content, /OCR satırı doğrulandı\./u);

		const lastLeft = converted.content.indexOf("Left column sentence number 12");
		const firstRight = converted.content.indexOf("Right column sentence number 1");
		assert.ok(lastLeft > 0 && firstRight > lastLeft, "all left column lines precede right column");
		assert.equal((converted.content.match(/\S {4,}\S/gu) ?? []).length, 0, "zero inline wide gaps");
		assert.equal(converted.content.includes("```text\n\n```"), false);
		assert.equal(converted.content.includes("<!-- Page 3 -->"), false);
		assert.match(converted.content, /\|\s*Alendronate\s*\|/u);
		assert.match(converted.content, /\|[\s-]+\|/u);
	});

	it("writes parsed.md atomically, preserves screenshots/warnings, and creates unique sibling on collision", async () => {
		const factory: LiteParseFactory = () => ({ parsePages: () => ({ pages: [{ pageNum: 1, markdown: "# Clean\n\nBody text." }] }) });
		const harness = createHarness({ loadLiteParse: () => factory });
		const dir = makeDocparserDir();
		try {
			const jsonPath = join(dir, "parsed.json");
			writeFileSync(jsonPath, JSON.stringify({ pages: [{ pageNum: 1, width: 612, height: 792, text: "raw", textItems: [{ text: "Body", x: 10, y: 10, width: 50, height: 10 }] }], text: "raw" }), "utf8");

			await harness.emitCall({ type: "tool_call", toolCallId: "tc-1", toolName: "document_parse", input: { path: "doc.pdf" } });
			const first = await harness.emitResult({
				type: "tool_result",
				toolCallId: "tc-1",
				toolName: "document_parse",
				input: { path: "doc.pdf", format: "json" },
				isError: false,
				content: [{ type: "text", text: fakeSummary(jsonPath, "doc.pdf", 1) }],
				details: {
					sourcePath: "doc.pdf",
					resolvedPath: "C:\\docs\\doc.pdf",
					outputFormat: "json",
					outputPath: jsonPath,
					outputDir: dir,
					pageCount: 1,
					screenshotCount: 1,
					screenshotDir: join(dir, "screenshots"),
					screenshotPathsPreview: [join(dir, "screenshots", "page_1.png")],
					warnings: ["existing warning"],
				},
			});
			const canonicalDir = realpathSync.native(dir);
			const expectedOutputPath = join(canonicalDir, "parsed.md");
			const firstDetails = first.details as Record<string, unknown>;
			assert.equal(firstDetails.outputFormat, "markdown");
			assert.equal(firstDetails.outputPath, expectedOutputPath);
			assert.equal(firstDetails.screenshotCount, 1);
			assert.deepEqual(firstDetails.warnings, ["existing warning"]);
			assert.equal(typeof firstDetails.totalChars, "number");
			assert.equal(typeof firstDetails.lineCount, "number");
			const firstText = (first.content as Array<{ text: string }>)[0]!.text;
			assert.match(firstText, /Output format: markdown/u);
			assert.match(firstText, /layout-aware Markdown \(parsed\.md/u);
			assert.match(firstText, /Screenshots saved to:/u);
			assert.match(firstText, /- existing warning/u);
			assert.equal(readFileSync(join(dir, "parsed.md"), "utf8"), "<!-- Page 1 -->\n\n# Clean\n\nBody text.\n");

			// Collision + text-fallback outputPath extraction.
			await harness.emitCall({ type: "tool_call", toolCallId: "tc-2", toolName: "document_parse", input: { path: "doc.pdf", format: "text" } });
			const second = await harness.emitResult({
				type: "tool_result",
				toolCallId: "tc-2",
				toolName: "document_parse",
				input: { path: "doc.pdf", format: "json" },
				isError: false,
				content: [{ type: "text", text: fakeSummary(jsonPath, "doc.pdf", 1) }],
				details: {},
			});
			const secondPath = (second.details as { outputPath: string }).outputPath;
			assert.equal(dirname(secondPath), canonicalDir);
			assert.notEqual(secondPath, expectedOutputPath);
			assert.match(basename(secondPath), /^parsed-layout-[0-9a-f]{8}\.md$/u);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("enforces strict path safety, symlink/junction rejection, and JSON size cap", async () => {
		const customTmp = mkdtempSync(join(tmpdir(), "katip-pdf-tmp-"));
		const outsideDir = mkdtempSync(join(tmpdir(), "katip-pdf-out-"));
		const validDir = mkdtempSync(join(customTmp, "pi-document-parse-"));
		const spoofNoDash = join(customTmp, "pi-document-parse");
		const spoofEmptySuffix = join(customTmp, "pi-document-parse-");
		const webPdfDir = join(customTmp, "pi-web-pdf");
		const nestedFake = join(outsideDir, "pi-document-parse-nested");
		for (const d of [spoofNoDash, spoofEmptySuffix, webPdfDir, nestedFake]) mkdirSync(d, { recursive: true });

		const validJson = join(validDir, "parsed.json");
		const validTxt = join(validDir, "parsed.txt");
		const outsideJson = join(outsideDir, "secret.json");
		for (const f of [validJson, validTxt, outsideJson, join(spoofNoDash, "parsed.json"), join(spoofEmptySuffix, "parsed.json"), join(webPdfDir, "parsed.json"), join(nestedFake, "parsed.json"), join(customTmp, "parsed.json")]) {
			writeFileSync(f, "{}", "utf8");
		}

		const aliasHolder = mkdtempSync(join(tmpdir(), "katip-pdf-alias-"));
		const tmpAlias = join(aliasHolder, "tmp-link");
		const junctionDir = join(customTmp, "pi-document-parse-link");
		const linkSubdir = join(validDir, "escape-sub");
		const fileLink = join(validDir, "linked.json");
		let hasTmpAlias = false;
		let hasJunction = false;
		let hasSubLink = false;
		let hasFileLink = false;
		try { symlinkSync(customTmp, tmpAlias, process.platform === "win32" ? "junction" : "dir"); hasTmpAlias = true; } catch {}
		try { symlinkSync(outsideDir, junctionDir, process.platform === "win32" ? "junction" : "dir"); hasJunction = true; } catch {}
		try { symlinkSync(outsideDir, linkSubdir, process.platform === "win32" ? "junction" : "dir"); hasSubLink = true; } catch {}
		try { symlinkSync(outsideJson, fileLink, "file"); hasFileLink = true; } catch {}

		try {
			const canonicalValidJson = realpathSync.native(validJson);
			assert.equal(resolveSafeDocparserJsonPath(validJson, customTmp), canonicalValidJson);
			if (hasTmpAlias) {
				const aliasedJson = join(tmpAlias, basename(validDir), "parsed.json");
				assert.notEqual(aliasedJson, canonicalValidJson);
				assert.equal(resolveSafeDocparserJsonPath(aliasedJson, tmpAlias), canonicalValidJson);
			}
			for (const bad of [
				"relative/parsed.json",
				`${validDir}/../${basename(validDir)}/parsed.json`,
				`${validJson}\0`,
				validTxt,
				outsideJson,
				join(customTmp, "parsed.json"),
				join(spoofNoDash, "parsed.json"),
				join(spoofEmptySuffix, "parsed.json"),
				join(webPdfDir, "parsed.json"),
				join(nestedFake, "parsed.json"),
			]) {
				assert.equal(resolveSafeDocparserJsonPath(bad, customTmp), null, bad);
			}
			if (hasJunction) assert.equal(resolveSafeDocparserJsonPath(join(junctionDir, "secret.json"), customTmp), null);
			if (hasSubLink) assert.equal(resolveSafeDocparserJsonPath(join(linkSubdir, "secret.json"), customTmp), null);
			if (hasFileLink) assert.equal(resolveSafeDocparserJsonPath(fileLink, customTmp), null);

			const bigJson = join(validDir, "big.json");
			writeFileSync(bigJson, JSON.stringify({ pages: [], text: "x".repeat(512) }), "utf8");
			let loaderCalled = false;
			const harness = createHarness({
				getTmpDir: () => customTmp,
				maxJsonBytes: 128,
				loadLiteParse: () => { loaderCalled = true; return null; },
			});
			await harness.emitCall({ type: "tool_call", toolCallId: "tc-big", toolName: "document_parse", input: { path: "big.pdf" } });
			const res = await harness.emitResult({
				type: "tool_result",
				toolCallId: "tc-big",
				toolName: "document_parse",
				input: { path: "big.pdf", format: "json" },
				isError: false,
				content: [{ type: "text", text: fakeSummary(bigJson) }],
				details: { outputPath: bigJson, outputFormat: "json", pageCount: 1 },
			});
			assert.equal(loaderCalled, false);
			assert.equal((res.details as { outputPath: string }).outputPath, bigJson);
			assert.equal((res.details as { outputFormat: string }).outputFormat, "json");
		} finally {
			rmSync(aliasHolder, { recursive: true, force: true });
			rmSync(customTmp, { recursive: true, force: true });
			rmSync(outsideDir, { recursive: true, force: true });
		}
	});

	it("fails soft to parsed.txt when LiteParse is missing, throws, returns empty, or PDF has 0 pages; stays untouched on corrupt JSON", async () => {
		const samplePayload = JSON.stringify({
			pages: [
				{ pageNum: 1, width: 612, height: 792, text: "Page 1 fallback", textItems: [{ text: "Page 1", x: 10, y: 10, width: 40, height: 10 }] },
				{ pageNum: 2, width: 612, height: 792, text: "Page 2 fallback", textItems: [{ text: "Page 2", x: 10, y: 10, width: 40, height: 10 }] },
			],
		});
		const runCase = async (id: string, payload: string, loadLiteParse: PdfLayoutFallbackOptions["loadLiteParse"], preCreateTxt = false) => {
			const dir = makeDocparserDir();
			try {
				const jsonPath = join(dir, "parsed.json");
				writeFileSync(jsonPath, payload, "utf8");
				if (preCreateTxt) writeFileSync(join(dir, "parsed.txt"), "existing", "utf8");
				const harness = createHarness({ loadLiteParse });
				await harness.emitCall({ type: "tool_call", toolCallId: id, toolName: "document_parse", input: { path: "a.pdf" } });
				const res = await harness.emitResult({
					type: "tool_result",
					toolCallId: id,
					toolName: "document_parse",
					input: { path: "a.pdf", format: "json" },
					isError: false,
					content: [{ type: "text", text: fakeSummary(jsonPath) }],
					details: { sourcePath: "a.pdf", outputPath: jsonPath, outputFormat: "json", pageCount: 2 },
				});
				const details = res.details as Record<string, unknown>;
				const written = typeof details.outputPath === "string" && existsSync(details.outputPath) ? readFileSync(details.outputPath, "utf8") : "";
				return { details, text: (res.content as Array<{ text: string }>)[0]!.text, written };
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		};

		const missing = await runCase("missing", samplePayload, () => null);
		assert.equal(missing.details.outputFormat, "text");
		assert.equal(basename(missing.details.outputPath as string), "parsed.txt");
		assert.equal(missing.details.warnings, undefined);
		assert.equal(missing.written, "Page 1 fallback\n\nPage 2 fallback\n");

		const boom = await runCase("boom", samplePayload, () => () => ({ parsePages() { throw new Error("native boom"); } }), true);
		assert.equal(boom.details.outputFormat, "text");
		assert.match(basename(boom.details.outputPath as string), /^parsed-text-[0-9a-f]{8}\.txt$/u);
		assert.equal(boom.written, "Page 1 fallback\n\nPage 2 fallback\n");

		const emptyMd = await runCase("empty-md", samplePayload, () => () => ({ parsePages: (pages) => ({ pages: pages.map((p) => ({ pageNum: p.pageNumber, markdown: "   " })) }) }));
		assert.equal(emptyMd.details.outputFormat, "text");
		assert.equal(basename(emptyMd.details.outputPath as string), "parsed.txt");
		assert.equal(emptyMd.written, "Page 1 fallback\n\nPage 2 fallback\n");

		const emptyPdf = await runCase("empty-pdf", JSON.stringify({ pages: [], text: "" }), () => () => ({ parsePages: () => ({ pages: [], text: "" }) }));
		assert.equal(emptyPdf.details.outputFormat, "text");
		assert.equal(emptyPdf.written, "");
		assert.equal(emptyPdf.details.totalChars, 0);
		assert.equal(emptyPdf.details.lineCount, 0);
		assert.equal(emptyPdf.text.includes("Preview:"), false);

		const corrupt = await runCase("corrupt", "{not-json", () => null);
		assert.equal(corrupt.details.outputFormat, "json");
		assert.equal(basename(corrupt.details.outputPath as string), "parsed.json");
	});

	it("bounds preview to 20 lines and 2048 UTF-8 bytes without splitting multi-byte code points", () => {
		const byLines = buildBoundedPreview(Array.from({ length: 30 }, (_, i) => `Line ${i + 1}`).join("\n"));
		assert.equal(byLines.truncated, true);
		assert.equal(byLines.preview.split("\n").length, 20);
		assert.equal(byLines.preview.endsWith("Line 20"), true);

		const byBytes = buildBoundedPreview("🧬".repeat(600));
		assert.equal(byBytes.truncated, true);
		assert.equal(Buffer.byteLength(byBytes.preview, "utf8"), 2048);
		assert.equal(byBytes.preview.isWellFormed(), true);
		assert.equal(byBytes.preview.includes("\uFFFD"), false);

		const untruncated = buildBoundedPreview("<!-- Page 1 -->\n\nShort summary.\n");
		assert.equal(untruncated.truncated, false);
		assert.equal(untruncated.preview, "<!-- Page 1 -->\n\nShort summary.");
	});

	it("integrates with research-engine receipt capture, belge_parcala, TUI renderer, and registration order", async () => {
		const factory = await loadDefaultLiteParseFactory();
		assert.ok(factory);
		const workspace = mkdtempSync(join(tmpdir(), "katip-pdf-ws-"));
		const docDir = makeDocparserDir();
		try {
			writeFileSync(join(workspace, "draft.md"), "Draft thesis.", "utf8");
			mkdirSync(join(workspace, "outputs"), { recursive: true });
			const jsonPath = join(docDir, "parsed.json");
			writeFileSync(
				jsonPath,
				JSON.stringify({
					pages: [{
						pageNum: 1, width: 612, height: 792, text: "interleaved",
						textItems: [
							{ text: "Methods", x: 48, y: 60, width: 120, height: 15, fontName: "Helvetica-Bold", fontSize: 14 },
							...buildTwoColumnTextItems(10),
						],
					}],
					text: "interleaved",
				}),
				"utf8",
			);

			const harness = createHarness({ loadLiteParse: () => factory }, true);
			const input: Record<string, unknown> = { path: "nogg-synth.pdf" };
			await harness.emitCall({ type: "tool_call", toolCallId: "tc-e2e", toolName: "document_parse", input }, workspace);
			assert.equal(input.format, "json");

			const finalEvent = await harness.emitResult(
				{
					type: "tool_result",
					toolCallId: "tc-e2e",
					toolName: "document_parse",
					input,
					isError: false,
					content: [{ type: "text", text: fakeSummary(jsonPath, "nogg-synth.pdf", 1) }],
					details: { sourcePath: "nogg-synth.pdf", resolvedPath: join(workspace, "nogg-synth.pdf"), outputFormat: "json", outputPath: jsonPath, outputDir: docDir, pageCount: 1, screenshotCount: 0 },
				},
				workspace,
			);
			const details = finalEvent.details as { outputPath: string; outputFormat: string; pageCount: number };
			assert.equal(details.outputFormat, "markdown");
			assert.equal(basename(details.outputPath), "parsed.md");

			const engineTool = harness.tools.get("katip_arastirma")!;
			const prep = (await engineTool.execute!("tc-prep", { islem: "kaynak_hazirla", documentPath: "draft.md" }, undefined, undefined, { cwd: workspace } as never)) as {
				details: { snapshots: Array<{ scope: string; complete: boolean; artifactPath: string }> };
			};
			assert.equal(prep.details.snapshots.length, 1);
			assert.equal(prep.details.snapshots[0]!.scope, "full_text");
			assert.equal(prep.details.snapshots[0]!.complete, true);
			const stored = JSON.parse(readFileSync(join(workspace, prep.details.snapshots[0]!.artifactPath), "utf8")) as { kind: string; text: string };
			assert.equal(stored.kind, "text");
			assert.ok(stored.text.indexOf("Left column sentence number 10") < stored.text.indexOf("Right column sentence number 1"));

			const chunked = handleChunkDocument({ workspaceRoot: workspace, slug: "nogg-synth", sourcePath: details.outputPath, maxChunkChars: 4000 });
			assert.equal(chunked.ok, true, chunked.text);

			const renderer = createWebDocToolRenderer("document_parse");
			const collapsed = renderer.renderResult!(
				{ content: finalEvent.content, details: finalEvent.details } as never,
				{ expanded: false, isPartial: false },
				plainTheme as never,
				{ isError: false, durationMs: 120 } as never,
			).render(120).join("\n");
			assert.match(collapsed, /1 sayfa/u);
			assert.match(collapsed, /\(markdown\)/u);
			assert.match(collapsed, /▸ Çıktı:/u);
			const expanded = renderer.renderResult!(
				{ content: finalEvent.content, details: finalEvent.details } as never,
				{ expanded: true, isPartial: false },
				plainTheme as never,
				{ isError: false, durationMs: 120 } as never,
			).render(160).join("\n");
			assert.match(expanded, /parsed\.md/u);

			const entrySrc = readFileSync(join(import.meta.dirname, "..", "extensions", "research-tools.ts"), "utf8");
			const pdfPos = entrySrc.indexOf("registerPdfLayoutFallback(pi)");
			const enginePos = entrySrc.indexOf("registerResearchEngine(pi)");
			assert.ok(pdfPos > 0 && enginePos > pdfPos);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
			rmSync(docDir, { recursive: true, force: true });
		}
	});
});
