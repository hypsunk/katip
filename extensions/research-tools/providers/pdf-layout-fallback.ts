import { randomBytes } from "node:crypto";
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { APP_ROOT } from "../shared.js";

const DOCPARSER_TOOL_NAME = "document_parse";
const ALLOWED_TEMP_DOCPARSER_PREFIX = "pi-document-parse-";
const DEFAULT_MAX_TRACKED_CALLS = 64;
const DEFAULT_MAX_JSON_BYTES = 64 * 1024 * 1024;
const PREVIEW_MAX_LINES = 20;
const PREVIEW_MAX_BYTES = 2 * 1024;
const MAX_SIBLING_WRITE_ATTEMPTS = 8;
const READ_CHUNK_BYTES = 256 * 1024;

const UNICODE_SPACES_RE = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/gu;
const EMPTY_FENCE_RE = /^```(?:text)?\n\s*```$/u;
const OUTPUT_PATH_LINE_RE = /^Parsed output saved to:\s*(.+)$/mu;
const SOURCE_PATH_LINE_RE = /^Parsed document:\s*(.+)$/mu;
const RESOLVED_PATH_LINE_RE = /^Resolved path:\s*(.+)$/mu;
const PAGES_PARSED_LINE_RE = /^Pages parsed:\s*(\d+)\s*$/mu;

export interface LiteParseTextItemInput {
	text: string;
	x: number;
	y: number;
	width: number;
	height: number;
	fontName?: string;
	fontSize?: number;
	confidence?: number;
	// Required at runtime by @llamaindex/liteparse native N-API binding despite optional .d.ts typing.
	words: never[];
}

export interface LiteParsePageInput {
	pageNumber: number;
	pageWidth: number;
	pageHeight: number;
	textItems: LiteParseTextItemInput[];
}

export interface LiteParsePageOutput {
	pageNum?: number;
	markdown?: string;
	text?: string;
}

export interface LiteParseInstance {
	parsePages(pages: LiteParsePageInput[]): { pages: LiteParsePageOutput[]; text?: string };
}

export interface LiteParseMarkdownConfig {
	outputFormat: "markdown";
	keepHeadersFooters: false;
	quiet: true;
}

export type LiteParseFactory = (config: LiteParseMarkdownConfig) => LiteParseInstance;

export interface PdfLayoutFallbackOptions {
	loadLiteParse?: () => Promise<LiteParseFactory | null> | LiteParseFactory | null;
	maxJsonBytes?: number;
	maxTrackedCalls?: number;
	getTmpDir?: () => string;
}

export type PdfLayoutConversionResult =
	| { kind: "markdown"; content: string; pageCount: number }
	| { kind: "text-fallback"; content: string; pageCount: number; reason: string }
	| { kind: "unusable"; reason: string };

interface TrackedPdfCall {
	requestedFormat: "text" | "default";
	normalizedPath: string;
}

interface ParsedPageRecord {
	pageNumber: number;
	pageWidth: number;
	pageHeight: number;
	text: string;
	hasNonEmptyTextItem: boolean;
	textItems: LiteParseTextItemInput[];
}

interface ExtractedJsonDocument {
	pages: ParsedPageRecord[];
	projectionValid: boolean;
	pageCount: number;
	fallbackText: string | null;
}

let cachedLiteParseFactory: LiteParseFactory | null = null;

function asRecord(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function isFiniteNum(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function sanitizeText(value: string): string {
	return value.toWellFormed().replace(/\r\n?/gu, "\n");
}

function normalizeDocumentPath(raw: string): string {
	return raw.trim().replace(/^@/u, "").replace(UNICODE_SPACES_RE, " ").trim();
}

export function isPdfInputPath(rawPath: string): boolean {
	if (typeof rawPath !== "string" || rawPath.includes("\0")) return false;
	const normalized = normalizeDocumentPath(rawPath);
	if (!normalized || /[\\/]$/u.test(normalized)) return false;
	return extname(normalized).toLowerCase() === ".pdf";
}

function isStrictlyInside(parentDir: string, childPath: string): boolean {
	const rel = relative(parentDir, childPath);
	return Boolean(rel) && !isAbsolute(rel) && !rel.split(/[\\/]/u).includes("..");
}

function hasNoSymlinkBetween(rootDir: string, leafDir: string): boolean {
	if (rootDir !== leafDir && !isStrictlyInside(rootDir, leafDir)) return false;
	const rel = relative(rootDir, leafDir);
	let current = rootDir;
	for (const part of rel ? rel.split(/[\\/]/u).filter(Boolean) : []) {
		current = join(current, part);
		const st = lstatSync(current);
		if (st.isSymbolicLink() || !st.isDirectory()) return false;
	}
	return true;
}

/**
 * Verifies `rawPath` is a non-symlink `.json` regular file under
 * `<realpath(tmpdir())>/pi-document-parse-*` with no `..` traversal or
 * symlinked parent/intermediate directories (matching `belge_parcala`).
 */
export function resolveSafeDocparserJsonPath(rawPath: string, tmpRoot = tmpdir()): string | null {
	if (typeof rawPath !== "string") return null;
	const target = rawPath.trim();
	if (!target || target.includes("\0") || !isAbsolute(target)) return null;
	if (target.split(/[\\/]/u).includes("..")) return null;
	if (extname(target).toLowerCase() !== ".json") return null;
	if (!tmpRoot || !existsSync(tmpRoot)) return null;

	try {
		const tmpRootReal = realpathSync.native(tmpRoot);
		const candidate = resolve(target);
		const candidateLstat = lstatSync(candidate);
		if (candidateLstat.isSymbolicLink() || !candidateLstat.isFile()) return null;

		const candidateParent = dirname(candidate);
		const parentLstat = lstatSync(candidateParent);
		if (parentLstat.isSymbolicLink() || !parentLstat.isDirectory()) return null;

		const realFile = realpathSync.native(candidate);
		const realParent = realpathSync.native(candidateParent);
		if (dirname(realFile) !== realParent || extname(realFile).toLowerCase() !== ".json") return null;
		if (!isStrictlyInside(tmpRootReal, realFile)) return null;

		const segments = relative(tmpRootReal, realFile).split(/[\\/]/u).filter(Boolean);
		const rootFolder = segments[0];
		if (
			segments.length < 2 ||
			!rootFolder ||
			!rootFolder.startsWith(ALLOWED_TEMP_DOCPARSER_PREFIX) ||
			rootFolder.length <= ALLOWED_TEMP_DOCPARSER_PREFIX.length
		) {
			return null;
		}

		const parseRoot = join(tmpRootReal, rootFolder);
		const parseRootStat = lstatSync(parseRoot);
		if (parseRootStat.isSymbolicLink() || !parseRootStat.isDirectory()) return null;
		const parseRootReal = realpathSync.native(parseRoot);
		if (!isStrictlyInside(parseRootReal, realFile) || !hasNoSymlinkBetween(parseRootReal, realParent)) return null;

		const rawTmpResolved = resolve(tmpRoot);
		if (isStrictlyInside(rawTmpResolved, candidateParent) && !hasNoSymlinkBetween(rawTmpResolved, candidateParent)) {
			return null;
		}
		return realFile;
	} catch {
		return null;
	}
}

function readBoundedUtf8File(filePath: string, maxBytes: number): string | null {
	if (!Number.isFinite(maxBytes) || maxBytes < 0) return null;
	const limit = Math.floor(maxBytes);
	const noFollow = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
	let fd: number;
	try {
		fd = openSync(filePath, fsConstants.O_RDONLY | noFollow);
	} catch {
		return null;
	}
	try {
		const st = fstatSync(fd);
		if (!st.isFile() || st.size > limit) return null;
		const chunks: Buffer[] = [];
		let total = 0;
		const probe = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, Math.max(1, limit + 1)));
		while (true) {
			const bytesRead = readSync(fd, probe, 0, Math.min(probe.length, limit - total + 1), null);
			if (bytesRead <= 0) break;
			total += bytesRead;
			if (total > limit) return null;
			chunks.push(Buffer.from(probe.subarray(0, bytesRead)));
		}
		const text = Buffer.concat(chunks, total).toString("utf8");
		return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
	} catch {
		return null;
	} finally {
		try { closeSync(fd); } catch {}
	}
}

function resolveLiteParseEntryFromPackage(pkgPath: string): string | null {
	const pkgDir = dirname(pkgPath);
	const rawPkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { main?: unknown; exports?: Record<string, unknown> };
	const dotExport = rawPkg.exports?.["."];
	const dotRec = asRecord(dotExport);
	const entryRel =
		(typeof dotExport === "string" ? dotExport : undefined) ??
		(typeof dotRec?.import === "string" ? dotRec.import : undefined) ??
		(typeof dotRec?.default === "string" ? dotRec.default : undefined) ??
		(typeof rawPkg.main === "string" ? rawPkg.main : undefined) ??
		"./dist/lib.js";
	const candidate = resolve(pkgDir, entryRel);
	return isStrictlyInside(pkgDir, candidate) ? candidate : null;
}

/**
 * Lazily resolves `@llamaindex/liteparse` anchored to `pi-docparser/package.json`
 * so flat hoisting is never assumed and esbuild keeps it external.
 */
export async function loadDefaultLiteParseFactory(): Promise<LiteParseFactory | null> {
	if (cachedLiteParseFactory) return cachedLiteParseFactory;
	try {
		let docparserPkg: string | null = null;
		for (const anchor of [import.meta.url, join(APP_ROOT, "package.json")]) {
			try {
				docparserPkg = createRequire(anchor).resolve("pi-docparser/package.json");
				break;
			} catch {}
		}
		if (!docparserPkg) return null;
		const liteParsePkg = createRequire(docparserPkg).resolve("@llamaindex/liteparse/package.json");
		const entryPath = resolveLiteParseEntryFromPackage(liteParsePkg);
		if (!entryPath) return null;
		const mod = (await import(pathToFileURL(entryPath).href)) as {
			LiteParse?: new (config: LiteParseMarkdownConfig) => LiteParseInstance;
			default?: new (config: LiteParseMarkdownConfig) => LiteParseInstance;
		};
		const Ctor = typeof mod.LiteParse === "function" ? mod.LiteParse : mod.default;
		if (typeof Ctor !== "function") return null;
		cachedLiteParseFactory = (config) => new Ctor(config);
		return cachedLiteParseFactory;
	} catch {
		return null;
	}
}

function projectTextItem(raw: unknown): LiteParseTextItemInput | null {
	const item = asRecord(raw);
	if (!item || typeof item.text !== "string") return null;
	if (!isFiniteNum(item.x) || !isFiniteNum(item.y) || !isFiniteNum(item.width) || !isFiniteNum(item.height)) {
		return null;
	}
	const projected: LiteParseTextItemInput = {
		text: sanitizeText(item.text),
		x: item.x,
		y: item.y,
		width: item.width,
		height: item.height,
		words: [],
	};
	if (typeof item.fontName === "string") projected.fontName = item.fontName.toWellFormed();
	if (isFiniteNum(item.fontSize)) projected.fontSize = item.fontSize;
	if (isFiniteNum(item.confidence)) projected.confidence = item.confidence;
	return projected;
}

function extractJsonDocument(parsed: unknown): ExtractedJsonDocument | null {
	const root = asRecord(parsed);
	if (!root || !Array.isArray(root.pages)) return null;

	const rawPages = root.pages;
	const pageTexts: string[] = [];
	const pages: ParsedPageRecord[] = [];
	let allHaveStringText = true;
	let hasNonEmptyPageText = false;
	let projectionValid = true;

	for (let i = 0; i < rawPages.length; i += 1) {
		const rawPage = asRecord(rawPages[i]);
		if (!rawPage) {
			allHaveStringText = false;
			projectionValid = false;
			continue;
		}
		const pageText = typeof rawPage.text === "string" ? sanitizeText(rawPage.text) : null;
		if (pageText !== null) {
			pageTexts.push(pageText);
			if (pageText.trim().length > 0) hasNonEmptyPageText = true;
		} else {
			allHaveStringText = false;
		}
		if (!projectionValid) continue;

		const pageNum = typeof rawPage.pageNum === "number" && Number.isInteger(rawPage.pageNum) && rawPage.pageNum >= 1
			? rawPage.pageNum
			: i + 1;
		if (!isFiniteNum(rawPage.width) || rawPage.width <= 0 || !isFiniteNum(rawPage.height) || rawPage.height <= 0 || !Array.isArray(rawPage.textItems)) {
			projectionValid = false;
			continue;
		}
		const projectedItems: LiteParseTextItemInput[] = [];
		let hasNonEmptyTextItem = false;
		for (const rawItem of rawPage.textItems) {
			const item = projectTextItem(rawItem);
			if (!item) {
				projectionValid = false;
				break;
			}
			if (!hasNonEmptyTextItem && item.text.trim().length > 0) hasNonEmptyTextItem = true;
			projectedItems.push(item);
		}
		if (projectionValid) {
			pages.push({
				pageNumber: pageNum,
				pageWidth: rawPage.width,
				pageHeight: rawPage.height,
				text: pageText ?? "",
				hasNonEmptyTextItem,
				textItems: projectedItems,
			});
		}
	}

	const rootText = typeof root.text === "string" ? sanitizeText(root.text) : null;
	let fallbackText: string | null = null;
	if (rootText !== null && (rootText.trim().length > 0 || !hasNonEmptyPageText)) {
		fallbackText = rootText;
	} else if (hasNonEmptyPageText || (rawPages.length > 0 && allHaveStringText)) {
		fallbackText = pageTexts.join("\n\n");
	} else if (rawPages.length === 0) {
		fallbackText = "";
	}
	return { pages, projectionValid, pageCount: rawPages.length, fallbackText };
}

function extractPageMarkdown(rawMarkdown: string | undefined, sourcePage: ParsedPageRecord): string {
	const cleaned = typeof rawMarkdown === "string" ? sanitizeText(rawMarkdown).trim() : "";
	return !cleaned || (!sourcePage.hasNonEmptyTextItem && EMPTY_FENCE_RE.test(cleaned)) ? "" : cleaned;
}

function withTrailingNewline(text: string): string {
	return !text ? "" : text.endsWith("\n") ? text : `${text}\n`;
}

export function convertParsedJsonToMarkdown(
	parsed: unknown,
	createLiteParse: LiteParseFactory | null,
): PdfLayoutConversionResult {
	const doc = extractJsonDocument(parsed);
	if (!doc) return { kind: "unusable", reason: "invalid parsed.json structure" };

	const fallback = (reason: string): PdfLayoutConversionResult =>
		doc.fallbackText !== null
			? { kind: "text-fallback", content: withTrailingNewline(doc.fallbackText), pageCount: doc.pageCount, reason }
			: { kind: "unusable", reason };

	if (doc.pageCount === 0) return fallback("empty PDF (0 pages)");
	if (!createLiteParse) return fallback("LiteParse unavailable");
	if (!doc.projectionValid) return fallback("invalid page or textItem geometry");

	let layoutResult: { pages: LiteParsePageOutput[]; text?: string };
	try {
		const parser = createLiteParse({ outputFormat: "markdown", keepHeadersFooters: false, quiet: true });
		layoutResult = parser.parsePages(
			doc.pages.map((p) => ({
				pageNumber: p.pageNumber,
				pageWidth: p.pageWidth,
				pageHeight: p.pageHeight,
				textItems: p.textItems,
			})),
		);
	} catch (error) {
		return fallback(`LiteParse.parsePages failed: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!layoutResult || !Array.isArray(layoutResult.pages)) {
		return fallback("LiteParse.parsePages returned invalid output");
	}

	const sections: string[] = [];
	let markdownPages = 0;
	for (let i = 0; i < doc.pages.length; i += 1) {
		const sourcePage = doc.pages[i]!;
		const outPage = layoutResult.pages[i];
		const pageNum = typeof outPage?.pageNum === "number" && Number.isInteger(outPage.pageNum) && outPage.pageNum >= 1
			? outPage.pageNum
			: sourcePage.pageNumber;
		const mdBody = extractPageMarkdown(outPage?.markdown, sourcePage);
		if (mdBody.length > 0) {
			markdownPages += 1;
			sections.push(`<!-- Page ${pageNum} -->\n\n${mdBody}`);
		} else if (sourcePage.text.trim().length > 0) {
			sections.push(`<!-- Page ${pageNum} -->\n\n${sourcePage.text.trim()}`);
		}
	}
	if (markdownPages === 0 || sections.length === 0) return fallback("LiteParse produced empty markdown");
	return { kind: "markdown", content: `${sections.join("\n\n")}\n`, pageCount: doc.pageCount };
}

function writeSiblingFileExclusive(
	dir: string,
	primaryName: string,
	uniquePrefix: string,
	ext: ".md" | ".txt",
	content: string,
): string | null {
	for (let attempt = 0; attempt < MAX_SIBLING_WRITE_ATTEMPTS; attempt += 1) {
		const name = attempt === 0 ? primaryName : `${uniquePrefix}-${randomBytes(4).toString("hex")}${ext}`;
		const candidate = join(dir, name);
		try {
			writeFileSync(candidate, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
			return candidate;
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code === "EEXIST") continue;
			try { unlinkSync(candidate); } catch {}
			return null;
		}
	}
	return null;
}

function sliceUtf8ByCodePoints(text: string, maxBytes: number): string {
	let bytes = 0;
	let end = 0;
	while (end < text.length) {
		const cp = text.codePointAt(end)!;
		const cpBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
		if (bytes + cpBytes > maxBytes) break;
		bytes += cpBytes;
		end += cp > 0xffff ? 2 : 1;
	}
	return text.slice(0, end);
}

export function buildBoundedPreview(
	text: string,
	maxLines = PREVIEW_MAX_LINES,
	maxBytes = PREVIEW_MAX_BYTES,
): { preview: string; truncated: boolean } {
	if (!text) return { preview: "", truncated: false };
	const lines = sanitizeText(text).split("\n");
	const kept: string[] = [];
	let usedBytes = 0;
	let truncated = false;

	for (let i = 0; i < lines.length; i += 1) {
		if (kept.length >= maxLines) {
			if (lines.slice(i).some((line) => line.length > 0)) truncated = true;
			break;
		}
		const line = lines[i]!;
		const addedBytes = (kept.length > 0 ? 1 : 0) + Buffer.byteLength(line, "utf8");
		if (usedBytes + addedBytes <= maxBytes) {
			kept.push(line);
			usedBytes += addedBytes;
			continue;
		}
		truncated = true;
		if (kept.length === 0) kept.push(sliceUtf8ByCodePoints(line, maxBytes));
		break;
	}
	return { preview: kept.join("\n").trim(), truncated };
}

function matchHeaderLine(text: string, pattern: RegExp): string | undefined {
	const value = pattern.exec(text)?.[1]?.trim();
	return value || undefined;
}

function buildDocumentParseSummary(options: {
	sourcePath: string;
	resolvedPath: string;
	outputFormat: "markdown" | "text";
	outputPath: string;
	pageCount: number;
	layoutNote: string;
	screenshotCount: number;
	screenshotDir?: string;
	screenshotPathsPreview?: string[];
	warnings: string[];
	preview: string;
	truncated: boolean;
}): string {
	const lines = [
		`Parsed document: ${options.sourcePath}`,
		`Resolved path: ${options.resolvedPath}`,
		`Output format: ${options.outputFormat}`,
		`Layout extraction: ${options.layoutNote}`,
		`Pages parsed: ${options.pageCount}`,
		`Parsed output saved to: ${options.outputPath}`,
	];
	if (options.screenshotDir) {
		lines.push(`Screenshots saved to: ${options.screenshotDir}`, `Screenshot count: ${options.screenshotCount}`);
		if (options.screenshotPathsPreview?.length) {
			lines.push("Screenshot files:", ...options.screenshotPathsPreview.map((p) => `- ${p}`));
		}
	}
	if (options.warnings.length > 0) {
		lines.push("Warnings:", ...options.warnings.map((w) => `- ${w}`));
	}
	if (options.preview.length > 0) {
		lines.push("Preview:", options.preview);
		if (options.truncated) {
			lines.push("", `Preview truncated. Use read on ${options.outputPath} for the full parsed output.`);
		}
	}
	return lines.join("\n");
}

function countOutputLines(content: string): number {
	const trimmedEnd = content.endsWith("\n") ? content.slice(0, -1) : content;
	return trimmedEnd.length === 0 ? 0 : trimmedEnd.split("\n").length;
}

/**
 * Intercepts default/`text` PDF calls to `document_parse`, executes `pi-docparser`
 * once in `json` mode inside its crash-isolated worker, and converts `parsed.json`
 * into layout-aware de-interleaved Markdown (`parsed.md`) via `LiteParse.parsePages`.
 * Explicit `format: "json"` calls and all non-PDF inputs pass through untouched.
 */
export function registerPdfLayoutFallback(pi: ExtensionAPI, options: PdfLayoutFallbackOptions = {}): void {
	const loadLiteParse = options.loadLiteParse ?? loadDefaultLiteParseFactory;
	const maxJsonBytes = options.maxJsonBytes ?? DEFAULT_MAX_JSON_BYTES;
	const maxTrackedCalls = Math.max(1, Math.floor(options.maxTrackedCalls ?? DEFAULT_MAX_TRACKED_CALLS));
	const getTmpDir = options.getTmpDir ?? tmpdir;
	const tracked = new Map<string, TrackedPdfCall>();

	pi.on("tool_call", (event) => {
		if (event.toolName !== DOCPARSER_TOOL_NAME || typeof event.toolCallId !== "string" || !event.toolCallId) {
			return undefined;
		}
		const input = asRecord(event.input);
		if (!input || typeof input.path !== "string" || !isPdfInputPath(input.path)) return undefined;
		if (input.format !== undefined && input.format !== "text") return undefined;

		const requestedFormat = input.format === "text" ? "text" : "default";
		const normalizedPath = normalizeDocumentPath(input.path);
		try {
			input.format = "json";
		} catch {
			return undefined;
		}
		if (tracked.has(event.toolCallId)) tracked.delete(event.toolCallId);
		while (tracked.size >= maxTrackedCalls) {
			const oldest = tracked.keys().next().value;
			if (oldest === undefined) break;
			tracked.delete(oldest);
		}
		tracked.set(event.toolCallId, { requestedFormat, normalizedPath });
		return undefined;
	});

	pi.on("tool_result", async (event) => {
		if (event.toolName !== DOCPARSER_TOOL_NAME || typeof event.toolCallId !== "string" || !tracked.has(event.toolCallId)) {
			return undefined;
		}
		const call = tracked.get(event.toolCallId)!;
		try {
			if (event.isError) return undefined;
			const baseDetails = asRecord(event.details) ?? {};
			const contentBlocks = Array.isArray(event.content) ? event.content : [];
			const originalText = contentBlocks
				.filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
				.map((b) => b.text)
				.join("\n");
			const rawOutputPath =
				(typeof baseDetails.outputPath === "string" && baseDetails.outputPath.trim()) ||
				matchHeaderLine(originalText, OUTPUT_PATH_LINE_RE);
			if (!rawOutputPath) return undefined;

			const safeJsonPath = resolveSafeDocparserJsonPath(rawOutputPath, getTmpDir());
			if (!safeJsonPath) return undefined;
			const rawJson = readBoundedUtf8File(safeJsonPath, maxJsonBytes);
			if (rawJson === null) return undefined;

			let parsed: unknown;
			try { parsed = JSON.parse(rawJson); } catch { return undefined; }

			let factory: LiteParseFactory | null = null;
			try { factory = await loadLiteParse(); } catch { factory = null; }

			const conversion = convertParsedJsonToMarkdown(parsed, factory);
			if (conversion.kind === "unusable") return undefined;

			const isMarkdown = conversion.kind === "markdown";
			const outputDir = dirname(safeJsonPath);
			const writtenPath = writeSiblingFileExclusive(
				outputDir,
				isMarkdown ? "parsed.md" : "parsed.txt",
				isMarkdown ? "parsed-layout" : "parsed-text",
				isMarkdown ? ".md" : ".txt",
				conversion.content,
			);
			if (!writtenPath) return undefined;

			const outputFormat: "markdown" | "text" = isMarkdown ? "markdown" : "text";
			const sourcePath =
				(typeof baseDetails.sourcePath === "string" && baseDetails.sourcePath) ||
				matchHeaderLine(originalText, SOURCE_PATH_LINE_RE) ||
				call.normalizedPath;
			const resolvedPath =
				(typeof baseDetails.resolvedPath === "string" && baseDetails.resolvedPath) ||
				matchHeaderLine(originalText, RESOLVED_PATH_LINE_RE) ||
				sourcePath;
			const parsedPageHeader = matchHeaderLine(originalText, PAGES_PARSED_LINE_RE);
			const pageCount = isFiniteNum(baseDetails.pageCount)
				? baseDetails.pageCount
				: parsedPageHeader
					? Number.parseInt(parsedPageHeader, 10)
					: conversion.pageCount;
			const screenshotCount = isFiniteNum(baseDetails.screenshotCount) ? baseDetails.screenshotCount : 0;
			const screenshotDir = typeof baseDetails.screenshotDir === "string" && baseDetails.screenshotDir ? baseDetails.screenshotDir : undefined;
			const screenshotPathsPreview = Array.isArray(baseDetails.screenshotPathsPreview)
				? baseDetails.screenshotPathsPreview.filter((item): item is string => typeof item === "string")
				: undefined;
			const warnings = Array.isArray(baseDetails.warnings)
				? baseDetails.warnings.filter((item): item is string => typeof item === "string")
				: [];

			const { preview, truncated } = buildBoundedPreview(conversion.content);
			const writtenName = basename(writtenPath);
			const summary = buildDocumentParseSummary({
				sourcePath,
				resolvedPath,
				outputFormat,
				outputPath: writtenPath,
				pageCount,
				layoutNote: isMarkdown
					? `layout-aware Markdown (${writtenName}, de-interleaved reading order)`
					: `plain text fallback (${writtenName})`,
				screenshotCount,
				screenshotDir,
				screenshotPathsPreview,
				warnings,
				preview,
				truncated,
			});

			const nonTextBlocks = contentBlocks.filter((block) => block.type !== "text");
			return {
				content: [{ type: "text" as const, text: summary }, ...nonTextBlocks],
				details: {
					...baseDetails,
					sourcePath,
					resolvedPath,
					outputFormat,
					outputPath: writtenPath,
					outputDir: typeof baseDetails.outputDir === "string" && baseDetails.outputDir ? baseDetails.outputDir : outputDir,
					pageCount,
					totalChars: conversion.content.length,
					lineCount: countOutputLines(conversion.content),
				},
			};
		} catch {
			return undefined;
		} finally {
			tracked.delete(event.toolCallId);
		}
	});

	pi.on("tool_execution_end", (event) => {
		if (event.toolName === DOCPARSER_TOOL_NAME && typeof event.toolCallId === "string") {
			tracked.delete(event.toolCallId);
		}
	});

	pi.on("session_shutdown", () => {
		tracked.clear();
	});
}
