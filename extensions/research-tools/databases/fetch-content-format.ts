// `fetch_content` çıktı biçimlendirme, satır içi bağlam sınırı, özet kipindeki
// PDF yollarının görünürleştirilmesi ve genel PDF `.md` dosya adı çakışma koruması.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";

/** Onarılan `fetch_content` yanıtlarının satır içi karakter/bayt üst sınırları (pi-web-access 30K varsayılanıyla uyumlu). */
export const MAX_REPAIRED_INLINE_CHARS = 30_000;
export const MAX_REPAIRED_INLINE_BYTES = 40_000;
const WEB_SEARCH_CACHE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_WEB_SEARCH_CACHE_READ_BYTES = 32 * 1024 * 1024;
const PDF_HEADER_SCAN_CHARS = 8_192;
const PDF_HEADER_MAX_LINES = 20;
const URL_HASH_SUFFIX_RE = /-[0-9a-f]{8}$/;

const GENERIC_PDF_STEMS = new Set([
	"powerpoint-presentation", "presentation", "document", "untitled", "slide", "slides",
	"microsoft-word", "word-document", "download", "file", "article", "paper", "report",
	"manuscript", "pdf", "index", "fulltext", "default", "output", "temp", "tmp", "book", "draft",
]);

export type FetchEntry = Record<string, unknown>;

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function stringField(record: Record<string, unknown> | undefined, key: string): string | undefined {
	const value = record?.[key];
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function sameDir(a: string, b: string): boolean {
	return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isHttpUrl(rawUrl: string): boolean {
	try {
		const parsed = new URL(rawUrl);
		return parsed.protocol === "http:" || parsed.protocol === "https:";
	} catch {
		return false;
	}
}

function extractPdfMarkdownSource(markdown: string): string | undefined {
	const head = markdown.slice(0, PDF_HEADER_SCAN_CHARS);
	const lines = head.split(/\r?\n/, PDF_HEADER_MAX_LINES);
	for (const line of lines) {
		if (line.trim() === "---") break;
		const match = /^>\s*Source:\s*(\S[^\r\n]*)$/i.exec(line.trim());
		if (match?.[1]) return match[1].trim();
	}
	return undefined;
}

export type ExtractedPdfStubInfo = { path: string; basename: string; pages?: number; chars?: number; genericFilename: boolean };

function isGenericPdfBasename(base: string): boolean {
	const normalized = base.replace(/\.[^.]+$/, "").toLowerCase().replace(/[_\s]+/g, "-");
	const stem = URL_HASH_SUFFIX_RE.test(normalized) ? normalized : normalized.replace(/-\d+$/, "");
	return GENERIC_PDF_STEMS.has(stem);
}

export function parseExtractedPdfStub(content: string): ExtractedPdfStubInfo | undefined {
	if (!content) return undefined;
	const rawPath = (/^PDF extracted(?: and)? saved to:\s*([^\r\n]+)/im.exec(content) ?? /^PDF (?:extracted|saved) to:\s*([^\r\n]+)/im.exec(content))?.[1]?.trim();
	if (!rawPath) return undefined;
	const base = rawPath.split(/[\\/]/).pop()?.trim() || rawPath;
	const pages = Number(/^Pages:\s*(\d+)/im.exec(content)?.[1]);
	const chars = Number(/^Characters:\s*(\d+)/im.exec(content)?.[1]);
	return {
		path: rawPath,
		basename: base,
		...(Number.isFinite(pages) ? { pages } : {}),
		...(Number.isFinite(chars) ? { chars } : {}),
		genericFilename: isGenericPdfBasename(base),
	};
}

export type GuardedPdfCopyResult = { path: string; basename: string; copied: boolean; reused: boolean };

/**
 * `tmpdir()/pi-web-pdf/` altındaki genel adlı PDF `.md` çıktısını (`powerpoint-presentation.md`,
 * `document.md`, `untitled.md` vb.) sonraki `fetch_content` çağrılarının üzerine yazmasını
 * önlemek için URL özetli `<stem>-<sha256(url).slice(0,8)>.md` dosyasına güvenli kopyalar.
 * Sembolik bağ, dizin dışı yol, `> Source:` uyuşmazlığı veya herhangi bir FS hatasında sessizce `undefined` döner.
 */
export function guardGenericPdfFilename(
	rawPath: string,
	entryUrl: string,
	options: { pdfDir?: string } = {},
): GuardedPdfCopyResult | undefined {
	const normalizedUrl = entryUrl.trim();
	if (!rawPath || !normalizedUrl || !isHttpUrl(normalizedUrl)) return undefined;
	const pdfDir = resolve(options.pdfDir ?? join(tmpdir(), "pi-web-pdf"));
	const resolvedFile = resolve(rawPath);
	if (!sameDir(dirname(resolvedFile), pdfDir)) return undefined;
	const ext = extname(resolvedFile);
	if (ext.toLowerCase() !== ".md") return undefined;
	const fileBase = basename(resolvedFile);
	if (!isGenericPdfBasename(fileBase)) return undefined;

	try {
		const dirStat = lstatSync(pdfDir);
		if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return undefined;
		const fileStat = lstatSync(resolvedFile);
		if (fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.size > MAX_WEB_SEARCH_CACHE_READ_BYTES) return undefined;
		const raw = readFileSync(resolvedFile, "utf8");
		if (extractPdfMarkdownSource(raw) !== normalizedUrl) return undefined;

		const rawStem = basename(resolvedFile, ext);
		const hash = createHash("sha256").update(normalizedUrl, "utf8").digest("hex").slice(0, 8);
		if (rawStem.toLowerCase().endsWith(`-${hash}`)) {
			return { path: resolvedFile, basename: fileBase, copied: false, reused: true };
		}
		const targetName = `${rawStem}-${hash}.md`;
		const targetPath = join(pdfDir, targetName);
		try {
			writeFileSync(targetPath, raw, { flag: "wx", mode: 0o600, encoding: "utf8" });
			return { path: targetPath, basename: targetName, copied: true, reused: false };
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") return undefined;
			const targetStat = lstatSync(targetPath);
			if (targetStat.isSymbolicLink() || !targetStat.isFile() || targetStat.size > MAX_WEB_SEARCH_CACHE_READ_BYTES) return undefined;
			const existing = readFileSync(targetPath, "utf8");
			if (extractPdfMarkdownSource(existing) !== normalizedUrl) return undefined;
			return { path: targetPath, basename: targetName, copied: false, reused: true };
		}
	} catch {
		return undefined;
	}
}

const formatGenericPdfWarning = (base: string): string =>
	`Genel PDF dosya adı (${base}); aynı oturumdaki başka bir PDF bu dosyanın üzerine yazabilir — okumadan önce ilk satırdaki Source URL'sini doğrulayın.`;

const formatGenericPdfCopiedNote = (originalBase: string, targetBase: string): string =>
	`Genel PDF dosya adı (${originalBase}) sonraki çağrılarda üzerine yazılmaması için ${targetBase} konumuna kopyalandı.`;

function resolvePiWebCacheDir(readEnv?: (key: string) => string | undefined): string {
	const getEnv = (key: string): string | undefined => (readEnv ? (readEnv(key) ?? process.env[key]) : process.env[key])?.trim() || undefined;
	const direct = getEnv("PI_WEB_ACCESS_CACHE_ROOT") ?? getEnv("PI_CODING_AGENT_DIR");
	if (direct) return join(direct, "web-search-cache");
	const legacy = join(homedir(), ".pi");
	const primary = getEnv("XDG_CONFIG_HOME") ? join(getEnv("XDG_CONFIG_HOME")!, "pi") : join(homedir(), ".pi", "agent");
	return join(!existsSync(join(primary, "web-search.json")) && existsSync(join(legacy, "web-search.json")) ? legacy : primary, "web-search-cache");
}

export function readCachedFetchEntries(responseId: string, readEnv?: (key: string) => string | undefined): FetchEntry[] | undefined {
	if (!WEB_SEARCH_CACHE_ID_RE.test(responseId)) return undefined;
	const dir = resolvePiWebCacheDir(readEnv);
	const filePath = join(dir, `${responseId}.json`);
	try {
		const dirStat = lstatSync(dir);
		if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return undefined;
		const fileStat = lstatSync(filePath);
		if (fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.size > MAX_WEB_SEARCH_CACHE_READ_BYTES) return undefined;
		const parsed = asRecord(JSON.parse(readFileSync(filePath, "utf8")));
		if (!parsed || parsed.id !== responseId || parsed.type !== "fetch" || !Array.isArray(parsed.urls)) return undefined;
		return parsed.urls.map((raw) => ({ ...(asRecord(raw) ?? {}) }));
	} catch { return undefined; }
}

/** Kayıt listesindeki genel adlı PDF `.md` yollarını doğrulayarak güvenli kopya yoluna yeniden yazar. */
export function applyGenericPdfGuards(
	entries: readonly FetchEntry[],
	options: { pdfDir?: string } = {},
): { entries: FetchEntry[]; changed: boolean } {
	let changed = false;
	const next = entries.map((entry) => {
		if (stringField(entry, "error")) return entry;
		const content = typeof entry.content === "string" ? entry.content : "";
		const url = stringField(entry, "url") ?? "";
		const stub = parseExtractedPdfStub(content);
		if (!stub?.genericFilename || !url) return entry;
		const guarded = guardGenericPdfFilename(stub.path, url, options);
		if (!guarded || guarded.path === stub.path) return entry;
		changed = true;
		return { ...entry, content: content.replaceAll(stub.path, guarded.path) };
	});
	return { entries: next, changed };
}

/** `pi-web-access` özet kipinde gizlenen PDF yollarını, güvenli kopya yollarını ve genel dosya adı uyarılarını satır içine ekler. */
export function annotateSummaryPdfStubs<T extends { type: string; text?: string }>(
	contentParts: readonly T[],
	entries: readonly FetchEntry[],
	details: Record<string, unknown> | undefined,
	readEnv?: (key: string) => string | undefined,
	options: { pdfDir?: string; inputUrls?: readonly string[] } = {},
): T[] | undefined {
	const textIdx = contentParts.findIndex((p) => p.type === "text" && typeof p.text === "string");
	const rawText = textIdx >= 0 ? (contentParts[textIdx]!.text ?? "") : "";
	if (!rawText) return undefined;
	const responseId = stringField(details, "responseId");
	if (responseId && rawText.includes("## Fetched URLs") && rawText.includes("get_search_content")) {
		const allInline = entries.length > 0 && entries.every((e) => Boolean(stringField(e, "error")) || (typeof e.content === "string" && e.content.length > 0));
		const cached = allInline ? undefined : readCachedFetchEntries(responseId, readEnv);
		const effective = cached ? (entries.length === cached.length ? entries.map((e, i) => ((typeof e.content === "string" && e.content.length > 0) ? e : cached[i]!)) : cached) : entries;
		const stubs = new Map<number, { title: string; stub: ExtractedPdfStubInfo; guarded?: GuardedPdfCopyResult }>();
		effective.forEach((entry, index) => {
			if (stringField(entry, "error")) return;
			const stub = parseExtractedPdfStub(typeof entry.content === "string" ? entry.content : "");
			if (!stub) return;
			const url = stringField(entry, "url") ?? "";
			const guarded = stub.genericFilename && url ? guardGenericPdfFilename(stub.path, url, options) : undefined;
			const displayPath = guarded?.path ?? stub.path;
			if (!rawText.includes(displayPath)) {
				stubs.set(index, { title: stringField(entry, "title") ?? (url || `URL #${index}`), stub, guarded });
			}
		});
		if (stubs.size === 0) return undefined;
		const formatNote = (index: number, stub: ExtractedPdfStubInfo, guarded?: GuardedPdfCopyResult): string => {
			const stats = [stub.pages ? `${stub.pages} sayfa` : "", stub.chars ? `${stub.chars} karakter` : ""].filter(Boolean).join(", ");
			const displayPath = guarded?.path ?? stub.path;
			const suffix = guarded
				? ` Not: ${formatGenericPdfCopiedNote(stub.basename, guarded.basename)}`
				: stub.genericFilename
				? ` Uyarı: ${formatGenericPdfWarning(stub.basename)}`
				: "";
			return `  - PDF extracted and saved to: ${displayPath}${stats ? ` (${stats})` : ""} — doğrudan \`read\` / \`document_search\` ile okuyun (urlIndex: ${index}); HTML'i yeniden getirmeye gerek yok.${suffix}`;
		};
		const eol = rawText.includes("\r\n") ? "\r\n" : "\n";
		const out: string[] = [];
		let inList = false;
		let bulletIndex = 0;
		const placed = new Set<number>();
		for (const line of rawText.split(/\r?\n/)) {
			if (line.trim() === "## Fetched URLs") { inList = true; out.push(line); continue; }
			if (inList && line.trim() === "---") inList = false;
			out.push(line);
			if (inList && line.startsWith("- ") && bulletIndex < effective.length) {
				let matched = -1;
				for (let p = bulletIndex; p < effective.length; p += 1) {
					const cur = effective[p]!;
					const u = stringField(cur, "url");
					const t = stringField(cur, "title");
					if ((t && line.startsWith(`- ${t} (`)) || (u && (line.startsWith(`- ${u} (`) || line.startsWith(`- ${u}: Error - `)))) { matched = p; break; }
				}
				if (matched >= 0) {
					const found = stubs.get(matched);
					if (found) { out.push(formatNote(matched, found.stub, found.guarded)); placed.add(matched); }
					bulletIndex = matched + 1;
				}
			}
		}
		const unplaced = [...stubs.entries()].filter(([idx]) => !placed.has(idx));
		let nextText = out.join(eol);
		if (unplaced.length > 0) {
			const block = ["### Kaydedilen PDF Çıktıları", ...unplaced.map(([idx, item]) => `- [${idx}] ${item.title}${eol}${formatNote(idx, item.stub, item.guarded)}`)].join(eol);
			const sep = nextText.lastIndexOf(`${eol}---`);
			nextText = sep >= 0 ? `${nextText.slice(0, sep)}${eol}${eol}${block}${nextText.slice(sep)}` : `${nextText.trimEnd()}${eol}${eol}${block}`;
		}
		return contentParts.map((p, i) => (i === textIdx ? { ...p, text: nextText } : p));
	}

	let nextText = rawText;
	const notes: string[] = [];
	const handledPaths = new Set<string>();
	for (const entry of entries) {
		if (stringField(entry, "error")) continue;
		const entryUrl = stringField(entry, "url") ?? "";
		const stub = parseExtractedPdfStub(typeof entry.content === "string" ? entry.content : "");
		if (!stub?.genericFilename || handledPaths.has(stub.path) || !nextText.includes(stub.path)) continue;
		handledPaths.add(stub.path);
		const guarded = entryUrl ? guardGenericPdfFilename(stub.path, entryUrl, options) : undefined;
		if (guarded && guarded.path !== stub.path) {
			nextText = nextText.replaceAll(stub.path, guarded.path);
			const note = formatGenericPdfCopiedNote(stub.basename, guarded.basename);
			if (!nextText.includes(note)) notes.push(`> Not: ${note}`);
		} else if (!nextText.includes(`Genel PDF dosya adı (${stub.basename})`)) {
			notes.push(`> Uyarı: ${formatGenericPdfWarning(stub.basename)}`);
		}
	}
	if (handledPaths.size === 0) {
		const inlineStub = parseExtractedPdfStub(nextText);
		if (inlineStub?.genericFilename) {
			const onlyUrl = entries.length === 1
				? (stringField(entries[0], "url") ?? "")
				: (options.inputUrls?.length === 1 ? options.inputUrls[0]! : "");
			const guarded = onlyUrl ? guardGenericPdfFilename(inlineStub.path, onlyUrl, options) : undefined;
			if (guarded && guarded.path !== inlineStub.path) {
				nextText = nextText.replaceAll(inlineStub.path, guarded.path);
				const note = formatGenericPdfCopiedNote(inlineStub.basename, guarded.basename);
				if (!nextText.includes(note)) notes.push(`> Not: ${note}`);
			} else if (!nextText.includes("Genel PDF dosya adı (")) {
				notes.push(`> Uyarı: ${formatGenericPdfWarning(inlineStub.basename)}`);
			}
		}
	}
	if (nextText === rawText && notes.length === 0) return undefined;
	if (notes.length > 0) nextText = `${nextText.trimEnd()}\n\n${notes.join("\n")}`;
	return contentParts.map((p, i) => (i === textIdx ? { ...p, text: nextText } : p));
}

const countTextLines = (text: string): number => (text ? text.split("\n").length : 0);

const stripTrailingHighSurrogate = (text: string): string => {
	const code = text.length > 0 ? text.charCodeAt(text.length - 1) : 0;
	return code >= 0xd800 && code <= 0xdbff ? text.slice(0, -1) : text;
};

function clipAtCleanBoundary(text: string, limit: number): string {
	if (limit <= 0) return "";
	if (text.length <= limit) return text;
	const slice = text.slice(0, limit);
	const nextChar = text.charAt(limit);
	if (nextChar && !/[\s.,;:!?)\]}]/.test(nextChar)) {
		const lastNl = slice.lastIndexOf("\n");
		if (lastNl >= Math.floor(limit * 0.7)) return stripTrailingHighSurrogate(slice.slice(0, lastNl).trimEnd());
		const lastSpace = slice.lastIndexOf(" ");
		if (lastSpace >= Math.floor(limit * 0.6)) return stripTrailingHighSurrogate(slice.slice(0, lastSpace).trimEnd());
	}
	return stripTrailingHighSurrogate(slice.trimEnd());
}

function trimToUtf8Bytes(text: string, maxBytes: number): string {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	let lo = 0;
	let hi = text.length;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		if (Buffer.byteLength(text.slice(0, mid), "utf8") <= maxBytes) lo = mid;
		else hi = mid - 1;
	}
	return stripTrailingHighSurrogate(text.slice(0, lo));
}

function persistRepairedFetchText(fullText: string, cacheDir?: string): string | undefined {
	const dir = cacheDir ?? join(tmpdir(), "katip-fetch-cache");
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const stat = lstatSync(dir);
		if (stat.isSymbolicLink() || !stat.isDirectory()) return undefined;
		const filePath = join(dir, `katip-fetch-${randomUUID()}.md`);
		writeFileSync(filePath, fullText, { flag: "wx", mode: 0o600, encoding: "utf8" });
		return filePath;
	} catch { return undefined; }
}

export type BoundedFetchTextResult = {
	text: string;
	truncated: boolean;
	totalBytes: number;
	shownBytes: number;
	totalLines: number;
	shownLines: number;
	fullTextPath?: string;
};

/** Onarılmış `fetch_content` çıktısını güvenli satır içi sınırla oluşturur; aşılırsa tam metni diske yazar. */
export function rebuildBoundedFetchText(
	entries: readonly FetchEntry[],
	options: { maxChars?: number; maxBytes?: number; cacheDir?: string; persist?: boolean; pdfDir?: string } = {},
): BoundedFetchTextResult {
	const maxChars = Math.max(256, Math.floor(options.maxChars ?? MAX_REPAIRED_INLINE_CHARS));
	const maxBytes = Math.max(256, Math.floor(options.maxBytes ?? MAX_REPAIRED_INLINE_BYTES));
	const bulletLines = entries.map((entry) => {
		const url = stringField(entry, "url") ?? "";
		const error = stringField(entry, "error");
		if (error) return `- ${url}: Error - ${error}`;
		return `- ${stringField(entry, "title") ?? url} (${(typeof entry.content === "string" ? entry.content : "").length} chars)`;
	});
	const bodyItems: Array<{ heading: string; content: string }> = [];
	for (const entry of entries) {
		if (stringField(entry, "error")) continue;
		const url = stringField(entry, "url") ?? "";
		const raw = typeof entry.content === "string" ? entry.content : "";
		const stub = parseExtractedPdfStub(raw);
		let body = raw;
		if (stub?.genericFilename) {
			const guarded = url ? guardGenericPdfFilename(stub.path, url, { pdfDir: options.pdfDir }) : undefined;
			if (guarded && guarded.path !== stub.path) {
				const note = formatGenericPdfCopiedNote(stub.basename, guarded.basename);
				const rewritten = raw.replaceAll(stub.path, guarded.path);
				body = rewritten.includes(note) ? rewritten : `${rewritten.trimEnd()}\n\n> Not: ${note}`;
			} else if (!raw.includes("Genel PDF dosya adı (")) {
				body = `${raw.trimEnd()}\n\n> Uyarı: ${formatGenericPdfWarning(stub.basename)}`;
			}
		}
		bodyItems.push({ heading: stringField(entry, "title") ?? (url || "İçerik"), content: body });
	}
	const fullLines: string[] = ["## Fetched URLs", "", ...bulletLines, "", "---", ""];
	for (const item of bodyItems) fullLines.push(`## ${item.heading}`, "", item.content, "");
	const fullText = fullLines.join("\n");
	const totalBytes = Buffer.byteLength(fullText, "utf8");
	const totalLines = countTextLines(fullText);
	if (fullText.length <= maxChars && totalBytes <= maxBytes) {
		return { text: fullText, truncated: false, totalBytes, shownBytes: totalBytes, totalLines, shownLines: totalLines };
	}
	const fullTextPath = options.persist === false ? undefined : persistRepairedFetchText(fullText, options.cacheDir);
	const notice = fullTextPath
		? `> Satır içi çıktı bağlam bütçesi için kısaltıldı (${fullText.length} karakter / ${totalBytes} bayt). Tam metin: ${fullTextPath}\n> Kalan içeriği \`read\` (\`offset\`/\`limit\`) veya \`document_search\` ile okuyun; gerekirse URL'leri tek tek \`fetch_content\` ile getirin.`
		: `> Satır içi çıktı bağlam bütçesi için kısaltıldı (${fullText.length} karakter / ${totalBytes} bayt). Tam içerik için URL'leri tek tek \`fetch_content\` ile getirin.`;
	const headerCap = Math.min(Math.floor(maxChars * 0.35), 8_000);
	const keptBullets: string[] = [];
	let headerChars = "## Fetched URLs\n\n".length;
	for (let i = 0; i < bulletLines.length; i += 1) {
		const rawLine = bulletLines[i]!;
		const line = rawLine.length > 320 ? `${stripTrailingHighSurrogate(rawLine.slice(0, 317))}...` : rawLine;
		if (keptBullets.length > 0 && headerChars + line.length + 1 > headerCap) { keptBullets.push(`- ... (+${bulletLines.length - i} URL daha)`); break; }
		keptBullets.push(line);
		headerChars += line.length + 1;
	}
	const prefix = ["## Fetched URLs", "", ...keptBullets, "", notice, "", "---", ""].join("\n");
	const suffixTemplateLen = (fullTextPath ? fullTextPath.length : 0) + 64;
	const overhead = bodyItems.reduce((sum, item) => sum + Math.min(item.heading.length, 160) + 12 + suffixTemplateLen, 0);
	const allowances = new Array<number>(bodyItems.length).fill(0);
	const order = bodyItems.map((item, i) => ({ i, len: item.content.length })).sort((a, b) => a.len - b.len);
	const avgBpc = Math.max(1, totalBytes / Math.max(1, fullText.length));
	const charBudget = Math.min(maxChars, Math.floor(maxBytes / avgBpc));
	let rem = Math.max(0, charBudget - prefix.length - overhead - 32);
	for (let k = 0; k < order.length; k += 1) {
		const grant = Math.min(order[k]!.len, Math.floor(rem / (order.length - k)));
		allowances[order[k]!.i] = grant;
		rem -= grant;
	}
	const loc = fullTextPath ? `; tam metin: ${fullTextPath}` : "";
	const parts: string[] = [prefix];
	for (let i = 0; i < bodyItems.length; i += 1) {
		const item = bodyItems[i]!;
		const heading = item.heading.length > 160 ? `${stripTrailingHighSurrogate(item.heading.slice(0, 157))}...` : item.heading;
		const allow = allowances[i]!;
		if (allow >= item.content.length) parts.push(`## ${heading}\n\n${item.content}\n`);
		else if (allow < 80) parts.push(`## ${heading}\n\n*[İçerik satır içi bütçe nedeniyle atlandı (${item.content.length} karakter)${loc}]*\n`);
		else {
			const clipped = clipAtCleanBoundary(item.content, allow);
			parts.push(`## ${heading}\n\n${clipped}\n\n*[... +${Math.max(0, item.content.length - clipped.length)} karakter kırpıldı${loc}]*\n`);
		}
	}
	let text = parts.join("\n").trimEnd();
	const footer = fullTextPath ? `\n\n[kırpıldı; tam metin: ${fullTextPath}]` : "\n\n[kırpıldı]";
	if (text.length > maxChars || Buffer.byteLength(text, "utf8") > maxBytes) {
		const keepChars = maxChars - footer.length;
		const keepBytes = maxBytes - Buffer.byteLength(footer, "utf8");
		if (keepChars > 0 && keepBytes > 0) {
			let head = clipAtCleanBoundary(text, keepChars);
			if (Buffer.byteLength(head, "utf8") > keepBytes) head = trimToUtf8Bytes(head, keepBytes).trimEnd();
			text = `${stripTrailingHighSurrogate(head)}${footer}`;
		} else {
			text = stripTrailingHighSurrogate(trimToUtf8Bytes(text.slice(0, maxChars), maxBytes));
		}
	}
	return { text, truncated: true, totalBytes, shownBytes: Buffer.byteLength(text, "utf8"), totalLines, shownLines: countTextLines(text), ...(fullTextPath ? { fullTextPath } : {}) };
}

export function buildRepairedFetchDetails(
	prevDetails: unknown,
	entries: readonly FetchEntry[],
	built: BoundedFetchTextResult,
	options: { includeUrlErrors?: boolean } = {},
): { details: Record<string, unknown>; successful: number } {
	const successful = entries.filter((entry) => !stringField(entry, "error")).length;
	const totalChars = entries.reduce((sum, entry) => sum + (typeof entry.content === "string" ? entry.content.length : 0), 0);
	const details: Record<string, unknown> = { ...(asRecord(prevDetails) ?? {}) };
	for (const k of ["responseId", "title", "error", "truncated", "totalBytes", "totalLines", "shownBytes", "shownLines", "fullTextPath"]) delete details[k];
	details.urls = entries.map((entry) => stringField(entry, "url") ?? "");
	if (options.includeUrlErrors) details.urlErrors = entries.map((entry) => stringField(entry, "error") ?? null);
	details.urlCount = entries.length;
	details.successful = successful;
	details.totalChars = totalChars;
	if (built.truncated) {
		Object.assign(details, { truncated: true, totalBytes: built.totalBytes, totalLines: built.totalLines, shownBytes: built.shownBytes, shownLines: built.shownLines, ...(built.fullTextPath ? { fullTextPath: built.fullTextPath } : {}) });
	}
	if (entries.length === 1) {
		const only = entries[0]!;
		details.title = stringField(only, "title") ?? "";
		const onlyErr = stringField(only, "error");
		if (onlyErr) details.error = onlyErr;
	}
	return { details, successful };
}
