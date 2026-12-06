// Pure page/HTML helpers for SciDB: mirror base resolution, URL normalisation and
// record/search parsing. The transport and browser-fallback code lives in
// science-database-scidb.ts.
import { readDatabaseEnv } from "./database-env.js";
import { safeDecodeURIComponent, safeFromCodePoint, validateUrlHostnameSync } from "./fetch-content-helpers.js";
import { SCIDB_BASE_ENV } from "./scidb-mirrors.js";

export const SCIDB_DEFAULT_BASE = "https://annas-archive.gl";
const ABSTRACT_CHARS = 600;

export function scidbBase(): string {
	const raw = readDatabaseEnv(SCIDB_BASE_ENV) || SCIDB_DEFAULT_BASE;
	const base = raw.replace(/\/+$/, "");
	const check = validateUrlHostnameSync(base, { requireHttps: true });
	if (!check.ok) {
		throw new Error(`${SCIDB_BASE_ENV} geçerli ve herkese açık bir https adresi olmalı (örneğin ${SCIDB_DEFAULT_BASE}).`);
	}
	return check.url.toString().replace(/\/+$/, "");
}

export function pageOrigin(pageUrl: string): string {
	try {
		return new URL(pageUrl).origin;
	} catch {
		return scidbBase();
	}
}

const NAMED_ENTITIES: Record<string, string> = { nbsp: " ", quot: "\"", apos: "'", lt: "<", gt: ">", amp: "&" };

function decodeEntities(text: string): string {
	return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
		const lower = entity.toLowerCase();
		if (Object.hasOwn(NAMED_ENTITIES, lower)) return NAMED_ENTITIES[lower]!;
		if (lower.startsWith("#x")) return safeFromCodePoint(Number.parseInt(lower.slice(2), 16), match);
		if (lower.startsWith("#")) return safeFromCodePoint(Number.parseInt(lower.slice(1), 10), match);
		return match;
	});
}

function textOf(html: string | undefined): string | undefined {
	if (html === undefined) return undefined;
	const text = decodeEntities(html.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
	return text || undefined;
}

// Page text carries search-link glyphs ("Deep learning 🔍") and content-type
// emoji ("📄 Journal article") that are interface chrome, not metadata.
function stripLeadingSymbols(text: string): string {
	return text.replace(/^[^\p{L}\p{N}]+/u, "").replace(/\s*[🔍]+\s*$/u, "").trim();
}

function truncate(text: string | undefined, max: number): string | undefined {
	if (!text) return text;
	if (text.length <= max) return text;
	const cut = text.slice(0, max);
	const space = cut.lastIndexOf(" ");
	return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

// "https://doi.org/10.1038/nature14539", "/scidb/10.1038/nature14539/", and
// "10.1038/nature14539" all name the same DOI.
export function scidbDoi(input: string): string | undefined {
	let clean = input.trim();
	clean = clean.replace(/^https?:\/\/[^/]+/i, "");
	clean = clean.replace(/^\/+/, "");
	clean = clean.replace(/^scidb\//i, "");
	clean = clean.replace(/^doi:\s*/i, "");
	clean = clean.replace(/[?#].*$/, "").replace(/\/+$/, "");
	clean = safeDecodeURIComponent(clean).replace(/\/+$/, "").trim();
	if (!/^10\.\d{4,9}\/\S+$/.test(clean)) return undefined;
	return clean;
}

export function scidbDoiPath(doi: string): string {
	return doi.split("/").map((segment) => encodeURIComponent(segment)).join("/");
}

type ParsedRecord = Record<string, unknown>;

function recordSection(html: string): string {
	const startMatch = /id=["']left-side-menu["']/i.exec(html);
	if (!startMatch || startMatch.index === undefined) return html;
	const rest = html.slice(startMatch.index);
	const endMatch = /id=["']toggled-menu["']/i.exec(rest);
	return endMatch && endMatch.index !== undefined ? rest.slice(0, endMatch.index) : rest;
}

const META_LABELS: Array<[keyof ParsedRecord, RegExp]> = [
	["recordUrl", /^Record in Anna['’]s Archive$/i],
	["downloadUrl", /^Download$/i],
	["sciHubUrl", /^Sci-Hub$/i],
];

function sciDbLinks(section: string): Record<string, string> {
	const links: Record<string, string> = {};
	for (const match of section.matchAll(/<a\b[^>]*href=(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi)) {
		const href = decodeEntities(match[1] ?? match[2] ?? "");
		const label = textOf(match[3]);
		if (!href || !label) continue;
		for (const [key, pattern] of META_LABELS) {
			if (pattern.test(label) && !links[key]) links[key] = href;
		}
	}
	return links;
}

// "English [en], .pdf, 🧬/🚀/lgli/scihub, 0.4MB, 📄 Journal article, lgli/z:\..."
function parseRecordMetaLine(line: string | undefined): ParsedRecord {
	if (!line) return {};
	const parts = line.split(/\s*,\s*/);
	const [languagePart, format, collections, size, contentType] = parts;
	const language = languagePart?.match(/^(.*?)\s*\[([a-z-]+)\]$/i);
	const path = parts.length > 5 ? parts.slice(5).join(", ") : undefined;
	return {
		...(language?.[1] ? { language: language[1].trim() } : {}),
		...(language?.[2] ? { languageCode: language[2] } : {}),
		...(format ? { format: format.replace(/^\./, "") } : {}),
		...(collections && /\//.test(collections) ? { collections: collections.split("/").filter(Boolean) } : {}),
		...(size ? { size } : {}),
		...(contentType ? { contentType: stripLeadingSymbols(contentType) } : {}),
		...(path ? { path } : {}),
	};
}

// "Nature Publishing Group, Nature, #7553, 521, pages 436-444, 2015 may 27"
function parseBibliographicLine(line: string | undefined): ParsedRecord {
	if (!line) return {};
	const parts = line.split(/\s*,\s*/);
	const datePart = parts.find((part) => /^(?:[a-z]+ )?\d{4}(?: [a-z]+ ?\d{1,2})?$/i.test(part));
	const year = datePart?.match(/\d{4}/)?.[0];
	const venueParts = parts.filter((part) => part !== datePart);
	return {
		...(venueParts[0] ? { publisher: venueParts[0] } : {}),
		...(venueParts.length > 1 ? { venue: venueParts.slice(1).join(", ") } : {}),
		...(datePart ? { date: datePart } : {}),
		...(year ? { year: Number(year) } : {}),
	};
}

// "Yann Lecun , Yoshua Bengio , Geoffrey Hinton ;1 FAIR - Facebook AI Research ..."
function parseAuthorLine(line: string | undefined): string[] {
	if (!line) return [];
	const names = line.split(";")[0] ?? "";
	return names
		.split(",")
		.map((name) => name.trim())
		.filter((name) => name.length > 1)
		.slice(0, 10);
}

function pdfFileUrl(html: string): string | undefined {
	const match = html.match(/<iframe\b[^>]*\bsrc=(?:"([^"]*)"|'([^']*)')/i);
	const src = match?.[1] ?? match?.[2];
	if (!src) return undefined;
	const file = decodeEntities(src).match(/[?&]file=([^&]+)/)?.[1];
	return file ? safeDecodeURIComponent(file) : undefined;
}

export function parseSciDbRecordHtml(html: string, pageUrl: string): ParsedRecord {
	const origin = pageOrigin(pageUrl);
	const section = recordSection(html);
	const doi = textOf(section.match(/DOI:\s*([^<\s]+)/)?.[1]);
	const metaLine = textOf(
		section.match(/class=["'][^"']*(?:\btext-xs\b[^"']*\btext-gray-500\b|\btext-gray-500\b[^"']*\btext-xs\b)[^"']*["'][^>]*>([\s\S]*?)<\/div>/i)?.[1],
	);
	const titleMatch = section.match(/<div\b[^>]*class=["'][^"']*\bfont-bold\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
	const titleRaw = titleMatch?.[1] ?? section.match(/class=["'][^"']*\bfont-bold\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i)?.[1];
	const title = stripLeadingSymbols(textOf(titleRaw) ?? "");
	const afterTitle = titleMatch && titleMatch.index !== undefined ? section.slice(titleMatch.index + titleMatch[0].length) : "";
	const bibliographic = textOf(
		afterTitle.match(/^\s*<div\b(?![^>]*class=["'][^"']*\bitalic\b[^"']*["'])[^>]*>([\s\S]*?)<\/div>/i)?.[1] ??
			section.match(/<\/div>\s*<div>([\s\S]*?)<\/div>/i)?.[1],
	);
	const authorLine = textOf(section.match(/class=["'][^"']*\bitalic\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i)?.[1]);
	const links = sciDbLinks(section);
	// Relative links belong to the mirror that served this page, not to the
	// configured default: the page may have come from a failover mirror.
	const absolute = (href: string | undefined): string | undefined =>
		href === undefined ? undefined : href.startsWith("//") ? `https:${href}` : href.startsWith("/") ? `${origin}${href}` : href;
	const meta = parseRecordMetaLine(metaLine);
	const pdfUrl = pdfFileUrl(html);
	return {
		...(doi ? { doi } : {}),
		...(title ? { title } : {}),
		...meta,
		...parseBibliographicLine(bibliographic),
		...(authorLine ? { authors: parseAuthorLine(authorLine) } : {}),
		...Object.fromEntries(Object.entries(links).map(([key, href]) => [key, absolute(href)])),
		...(pdfUrl ? { pdfUrl } : {}),
		recordUrl: absolute(links.recordUrl) ?? (doi ? `${origin}/scidb/${scidbDoiPath(doi)}/` : pageUrl),
		sciDbUrl: pageUrl,
	};
}

const SEARCH_ROW_SPLIT = /<div class="flex\s+pt-3 pb-3 border-b[^"]*">/i;

function searchResultRows(html: string): string[] {
	const listStart = html.indexOf("js-aarecord-list-outer");
	const list = listStart < 0 ? html : html.slice(listStart);
	return list.split(SEARCH_ROW_SPLIT).slice(1);
}

function parseSearchRow(row: string, baseUrl: string): ParsedRecord | undefined {
	const md5 = row.match(/\/md5\/([a-f0-9]{32})/i)?.[1];
	const title = textOf(row.match(/js-vim-focus[^"]*"[^>]*>([\s\S]*?)<\/a>/i)?.[1]);
	if (!md5 || !title) return undefined;
	// Anna's Archive files without metadata are titled by their own hash.
	if (/^[a-z0-9]{16,}\.(?:pdf|epub|djvu|zip)$/i.test(title)) return undefined;
	const authors = textOf(row.match(/mdi--user-edit[^>]*><\/span>\s*([\s\S]*?)<\/a>/i)?.[1]);
	const venue = textOf(row.match(/mdi--company[^>]*><\/span>\s*([\s\S]*?)<\/a>/i)?.[1]);
	const description = textOf(row.match(/text-gray-600[^>]*>([\s\S]*?)<\/div>/i)?.[1]);
	const metaLine = textOf(row.match(/font-semibold text-sm leading-\[1\.2\][^>]*>([\s\S]*?)<a\b/i)?.[1]);
	const meta = metaLine?.split(/\s*·\s*/) ?? [];
	const format = meta[1];
	const size = meta[2];
	const year = meta[3]?.match(/^\d{4}$/)?.[0];
	const contentType = meta[4];
	const collections = meta[5];
	return {
		md5,
		title,
		...(authors ? { authors: authors.split(";").map((name) => name.trim()).filter(Boolean) } : {}),
		...(venue ? { publisher: venue.split(/\s*,\s*/)[0], venue: venue.split(/\s*,\s*/).slice(1, -1).join(", ") || undefined } : {}),
		...(year ? { year: Number(year) } : {}),
		...(meta[0]?.includes("[") ? { language: meta[0].replace(/\s*\[[a-z-]+\]$/i, "").trim() } : {}),
		...(format && !format.includes("·") ? { format: format.toLowerCase() } : {}),
		...(size ? { size } : {}),
		...(contentType ? { contentType: stripLeadingSymbols(contentType) } : {}),
		...(collections ? { collections: collections.replace(/^·\s*/, "").split("/").filter(Boolean) } : {}),
		...(description ? { abstract: truncate(description, ABSTRACT_CHARS) } : {}),
		recordUrl: `${baseUrl}/md5/${md5}`,
	};
}

export function parseSciDbSearchHtml(html: string, baseUrl = scidbBase()): {
	notFound: boolean;
	records: ParsedRecord[];
	total?: number;
} {
	const noFiles = /No files found|Hiçbir dosya bulunamadı/i.test(html);
	const span = html.match(/Results\s+\d+\s*-\s*\d+\s*\(([\d,]+)\+?\s*total\)/i);
	const total = noFiles ? 0 : span?.[1] ? Number(span[1].replace(/,/g, "")) : undefined;
	// A page without the "Results 1-N (M total)" header lists no hits; rows found
	// after the container belong to other sections of the page.
	const records = noFiles || !span
		? []
		: searchResultRows(html)
			.map((row) => parseSearchRow(row, baseUrl))
			.filter((record): record is ParsedRecord => record !== undefined);
	const notFound = noFiles || (!records.length && total === 0);
	return { notFound, records, ...(total === undefined ? {} : { total }) };
}
