export type EuropePmcFullTextSearchParams = { limit?: number; query: string; signal?: AbortSignal };

import { XMLParser } from "fast-xml-parser";

import { extractDirectChildXmlBlocks, mapWithConcurrency } from "./database-utils.js";
import { EUROPE_PMC_DOCS, EUROPE_PMC_REST_BASE, fetchEuropePmcJson, fetchEuropePmcText } from "./science-database-europepmc-http.js";
import { ScienceDatabaseRequestError } from "./science-database-http.js";

const DEFAULT_LIMIT = 2;
const MAX_LIMIT = 5;
const DEADLINE_MS = 40_000;
const SECTION_TEXT_SNIPPET_CHARS = 3_000;
const ABSTRACT_SNIPPET_CHARS = 2_500;
const MAX_SECTIONS_RETURNED = 10;
const MAX_CAPTIONS_RETURNED = 8;

const xmlParser = new XMLParser({
	ignoreAttributes: false,
	removeNSPrefix: true,
	htmlEntities: true,
	parseTagValue: false,
});

const orderedXmlParser = new XMLParser({
	ignoreAttributes: false,
	preserveOrder: true,
	removeNSPrefix: true,
	trimValues: false,
	htmlEntities: true,
	parseTagValue: false,
});

const BLOCK_TAGS = new Set(["p", "title", "sec", "tr", "td", "th", "li", "list-item", "caption", "label", "def", "term", "break", "br"]);

type InputId = { inputId: string; type: "pmcid" | "pmid" | "unknown" };

export function isEuropePmcFullTextQuery(query: string): boolean {
	const clean = query.trim();
	if (/^(?:fulltext|full-text|jats|sections)(?::|\s+)/i.test(clean)) return true;
	if (/^PMC\d+$/i.test(clean)) return true;
	if (/^pmcid\s*:\s*(?:PMC)?\d+$/i.test(clean)) return true;
	if (/^pmid\s*:\s*\d+$/i.test(clean)) return true;
	return false;
}

function recordValue(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function arrayValue(value: unknown): unknown[] {
	if (value === undefined || value === null) return [];
	return Array.isArray(value) ? value : [value];
}

function stringValue(value: unknown): string | undefined {
	if (typeof value === "string" && value.trim()) return value.trim();
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	return undefined;
}

function numberValue(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
	return undefined;
}

function safeLimit(value: number | undefined): number {
	if (!Number.isFinite(value) || value === undefined) return DEFAULT_LIMIT;
	return Math.max(1, Math.min(Math.floor(value), MAX_LIMIT));
}

function stripTrailingHighSurrogate(text: string): string {
	const last = text.length > 0 ? text.charCodeAt(text.length - 1) : 0;
	return last >= 0xd800 && last <= 0xdbff ? text.slice(0, -1) : text;
}

function truncateText(value: string | undefined, limit: number): string | undefined {
	if (!value) return undefined;
	const clean = value.replace(/\s+/g, " ").trim();
	if (clean.length <= limit) return clean;
	const slice = clean.slice(0, limit);
	const nextChar = clean.charAt(limit);
	if (nextChar && !/[\s.,;:!?)\]}]/.test(nextChar)) {
		const lastSpace = slice.lastIndexOf(" ");
		if (lastSpace >= Math.floor(limit * 0.6)) {
			return `${stripTrailingHighSurrogate(slice.slice(0, lastSpace).trimEnd())}...`;
		}
	}
	return `${stripTrailingHighSurrogate(slice.trimEnd())}...`;
}

function findXmlTagEnd(xml: string, openIndex: number): number {
	let quote = 0;
	for (let i = openIndex + 1; i < xml.length; i += 1) {
		const code = xml.charCodeAt(i);
		if (quote !== 0) { if (code === quote) quote = 0; continue; }
		if (code === 34 || code === 39) quote = code;
		else if (code === 62) return i;
	}
	return -1;
}

function skipWsAndComments(xml: string, start: number): number {
	let pos = start;
	while (pos < xml.length) {
		const c = xml.charCodeAt(pos);
		if (c === 32 || c === 9 || c === 10 || c === 13) { pos += 1; continue; }
		if (xml.startsWith("<!--", pos)) {
			const end = xml.indexOf("-->", pos + 4);
			if (end < 0) return xml.length;
			pos = end + 3;
			continue;
		}
		break;
	}
	return pos;
}

function consumeLeadingXmlElement(xml: string, start: number, targetLocal: string): { inner: string; nextPos: number } | undefined {
	if (xml.charCodeAt(start) !== 60 || xml.charCodeAt(start + 1) === 47 || xml.charCodeAt(start + 1) === 33) return undefined;
	const openEnd = findXmlTagEnd(xml, start);
	if (openEnd < 0) return undefined;
	const nameMatch = /^<(?:[a-zA-Z_][\w.-]*:)?([a-zA-Z_][\w.-]*)(?=[\s/>])/.exec(xml.slice(start, openEnd + 1));
	if (!nameMatch || nameMatch[1]!.toLowerCase() !== targetLocal) return undefined;
	if (xml.charCodeAt(openEnd - 1) === 47) return { inner: "", nextPos: openEnd + 1 };
	let depth = 1;
	let pos = openEnd + 1;
	while (pos < xml.length) {
		const lt = xml.indexOf("<", pos);
		if (lt < 0) return undefined;
		if (xml.startsWith("<!--", lt)) { const end = xml.indexOf("-->", lt + 4); if (end < 0) return undefined; pos = end + 3; continue; }
		if (xml.startsWith("<![CDATA[", lt)) { const end = xml.indexOf("]]>", lt + 9); if (end < 0) return undefined; pos = end + 3; continue; }
		const tagEnd = findXmlTagEnd(xml, lt);
		if (tagEnd < 0) return undefined;
		const m = /^<(\/?)(?:[a-zA-Z_][\w.-]*:)?([a-zA-Z_][\w.-]*)(?=[\s/>])/.exec(xml.slice(lt, tagEnd + 1));
		if (m && m[2]!.toLowerCase() === targetLocal && xml.charCodeAt(tagEnd - 1) !== 47) {
			depth += m[1] === "/" ? -1 : 1;
			if (depth === 0) return { inner: xml.slice(openEnd + 1, lt), nextPos: tagEnd + 1 };
		}
		pos = tagEnd + 1;
	}
	return undefined;
}

function combineLabelAndTitle(label: string | undefined, title: string | undefined): string | undefined {
	const cleanLabel = label?.trim() || undefined;
	const cleanTitle = title?.trim() || undefined;
	if (!cleanLabel) return cleanTitle;
	if (!cleanTitle) return cleanLabel;
	if (cleanTitle.toLowerCase().startsWith(cleanLabel.toLowerCase())) {
		const after = cleanTitle.charAt(cleanLabel.length);
		if (!after || /[\s.):]/.test(after)) return cleanTitle;
	}
	return `${cleanLabel} ${cleanTitle}`;
}

/** `<sec>` başındaki doğrudan `<label>` ve `<title>` düğümlerini ayıklar ve gövdeden çıkarır. */
function stripLeadingSectionHeader(rawBlock: string): { label?: string; title?: string; bodyFragment: string } {
	const openEnd = rawBlock.startsWith("<") ? findXmlTagEnd(rawBlock, 0) : -1;
	if (openEnd < 0 || rawBlock.charCodeAt(openEnd - 1) === 47) return { bodyFragment: "" };
	let cursor = skipWsAndComments(rawBlock, openEnd + 1);
	let label: string | undefined;
	for (;;) {
		const lbl = consumeLeadingXmlElement(rawBlock, cursor, "label");
		if (!lbl) break;
		if (!label) label = stripJatsMarkup(lbl.inner) || undefined;
		cursor = skipWsAndComments(rawBlock, lbl.nextPos);
	}
	const ttl = consumeLeadingXmlElement(rawBlock, cursor, "title");
	const title = ttl ? (stripJatsMarkup(ttl.inner) || undefined) : undefined;
	if (ttl) cursor = ttl.nextPos;
	return { label, title, bodyFragment: rawBlock.slice(cursor) };
}

function stripPrefix(query: string): string {
	return query.replace(/^(?:fulltext|full-text|jats|sections)(?::|\s+)\s*/i, "").trim();
}

function queryOptions(query: string): Record<string, string> {
	const options: Record<string, string> = {};
	for (const match of query.matchAll(/(?:^|\s)([a-zA-Z_][\w-]*)=([^\s]+)/g)) {
		options[match[1]!.toLowerCase()] = match[2]!;
	}
	return options;
}

function removeOptions(query: string): string {
	return query.replace(/(?:^|\s)[a-zA-Z_][\w-]*=[^\s]+/g, " ").replace(/\s+/g, " ").trim();
}

function normalizeInputId(raw: string): InputId | undefined {
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	try {
		const url = new URL(trimmed);
		const parts = url.pathname.split("/").filter(Boolean);
		if (/^(?:www\.)?ncbi\.nlm\.nih\.gov$/i.test(url.hostname) && parts[0] === "pmc" && parts[1] === "articles" && parts[2]) {
			return normalizeInputId(parts[2]);
		}
		if (/^pmc\.ncbi\.nlm\.nih\.gov$/i.test(url.hostname) && parts[0] === "articles" && parts[1]) {
			return normalizeInputId(parts[1]);
		}
		if (/^(?:www\.)?europepmc\.org$/i.test(url.hostname)) {
			if (parts[0] === "articles" && parts[1]) return normalizeInputId(parts[1]);
			if (parts[0] === "article" && parts[2]) return normalizeInputId(parts[2]);
		}
	} catch {
		// Not a URL; continue with plain ID normalization.
	}
	const explicitPmc = /^pmcid\s*:\s*/i.test(trimmed);
	const clean = trimmed
		.replace(/^pmcid\s*:\s*/i, "")
		.replace(/^pmid\s*:\s*/i, "")
		.replace(/^https?:\/\/(?:www\.)?ncbi\.nlm\.nih\.gov\/pmc\/articles\//i, "")
		.replace(/^https?:\/\/pmc\.ncbi\.nlm\.nih\.gov\/articles\//i, "")
		.replace(/^https?:\/\/europepmc\.org\/articles\//i, "")
		.replace(/[/?#].*$/, "");
	if (/^PMC\d+$/i.test(clean)) return { inputId: clean.toUpperCase(), type: "pmcid" };
	if (/^\d+$/.test(clean)) {
		return explicitPmc ? { inputId: `PMC${clean}`, type: "pmcid" } : { inputId: clean, type: "pmid" };
	}
	return { inputId: trimmed, type: "unknown" };
}

function parseInputIds(query: string, limit: number): InputId[] {
	const raw = stripPrefix(query);
	const options = queryOptions(raw);
	const splitOpt = (val: string | undefined, prefix: string): string[] =>
		(val ? val.split(/[\s,;]+/).map((t) => t.trim()).filter(Boolean).map((t) => (/^\d+$/.test(t) ? `${prefix}${t}` : t)) : []);
	const tokens = [
		...splitOpt(options.pmcid, "pmcid:"),
		...splitOpt(options.pmid, "pmid:"),
		...removeOptions(raw).split(/[\s,;]+/),
	].filter((value): value is string => Boolean(value));
	const ids: InputId[] = [];
	const seen = new Set<string>();
	for (const token of tokens) {
		const normalized = normalizeInputId(token);
		if (!normalized) continue;
		const key = `${normalized.type}:${normalized.inputId}`;
		if (seen.has(key)) continue;
		seen.add(key);
		ids.push(normalized);
		if (ids.length >= limit) break;
	}
	if (!ids.length) throw new Error("Europe PMC tam metin sorgusu için PMCID veya PMID gerekir; örneğin fulltext:PMC5815332.");
	return ids;
}

function flagValue(value: unknown): boolean {
	return String(value ?? "").trim().toUpperCase() === "Y";
}

function articleUrl(source: string | undefined, id: string | undefined, pmcid: string | undefined): string | undefined {
	if (pmcid) return `https://europepmc.org/articles/${encodeURIComponent(pmcid)}`;
	if (source && id) return `https://europepmc.org/article/${encodeURIComponent(source)}/${encodeURIComponent(id)}`;
	return undefined;
}

async function availabilityFor(input: InputId, signal?: AbortSignal): Promise<{ endpoint: string; record: Record<string, unknown> }> {
	const url = new URL(`${EUROPE_PMC_REST_BASE}/search`);
	url.searchParams.set("query", input.type === "pmid" ? `EXT_ID:${input.inputId} AND SRC:MED` : `PMCID:${input.inputId}`);
	url.searchParams.set("format", "json");
	url.searchParams.set("resultType", "core");
	url.searchParams.set("pageSize", "1");
	const payload = await fetchEuropePmcJson(url, signal);
	const hit = recordValue(arrayValue(recordValue(payload.resultList).result)[0]);
	const source = stringValue(hit.source);
	const id = stringValue(hit.id);
	const pmid = stringValue(hit.pmid) ?? (source?.toUpperCase() === "MED" && id && /^\d+$/.test(id) ? id : undefined);
	const pmcid = stringValue(hit.pmcid)?.toUpperCase();
	const exact = input.type === "pmid" ? pmid === input.inputId : pmcid === input.inputId;
	if (!exact) {
		return {
			endpoint: url.toString(),
			record: {
				inputId: input.inputId,
				inputIdType: input.type,
				found: false,
				fullTextAvailable: false,
				fullTextStatus: "not_found",
				detail: "Kimlik, Europe PMC arama uç noktasında çözümlenemedi.",
			},
		};
	}
	return {
		endpoint: url.toString(),
		record: {
			inputId: input.inputId,
			inputIdType: input.type,
			found: true,
			id,
			source,
			pmid,
			pmcid,
			doi: stringValue(hit.doi),
			title: stringValue(hit.title),
			authors: stringValue(hit.authorString),
			journal: stringValue(hit.journalTitle) ?? stringValue(recordValue(recordValue(hit.journalInfo).journal).title),
			publicationYear: numberValue(hit.pubYear),
			isOpenAccess: flagValue(hit.isOpenAccess),
			inEuropePmc: flagValue(hit.inEPMC),
			inPmc: flagValue(hit.inPMC),
			license: stringValue(hit.license),
			citedByCount: numberValue(hit.citedByCount),
			abstract: truncateText(stringValue(hit.abstractText), ABSTRACT_SNIPPET_CHARS),
			url: articleUrl(source, id, pmcid),
		},
	};
}

function nodeText(value: unknown, excludedKeys = new Set<string>()): string {
	if (typeof value === "string" || typeof value === "number") return String(value);
	if (Array.isArray(value)) return value.map((item) => nodeText(item, excludedKeys)).join(" ");
	const record = recordValue(value);
	return Object.entries(record)
		.filter(([key]) => key === "#text" || (!key.startsWith("@_") && key !== "#text"))
		.filter(([key]) => !excludedKeys.has(key))
		.map(([, item]) => nodeText(item, excludedKeys))
		.join(" ")
		.replace(/\s+/g, " ")
		.trim();
}

function findFirst(value: unknown, key: string): unknown {
	const record = recordValue(value);
	if (Object.prototype.hasOwnProperty.call(record, key)) return record[key];
	for (const item of Object.values(record)) {
		if (Array.isArray(item)) {
			for (const child of item) {
				const found = findFirst(child, key);
				if (found !== undefined) return found;
			}
			continue;
		}
		if (item && typeof item === "object") {
			const found = findFirst(item, key);
			if (found !== undefined) return found;
		}
	}
	return undefined;
}

const SECTION_BY_TYPE: Record<string, string> = Object.assign(Object.create(null) as Record<string, string>, {
	conclusion: "conclusion",
	conclusions: "conclusion",
	discussion: "discussion",
	intro: "introduction",
	introduction: "introduction",
	methods: "methods",
	results: "results",
});

const TAG_TOKEN_RE_CACHE = new Map<string, RegExp>();
const EXCLUDED_JATS_TAGS = ["fig", "table-wrap", "ref-list"] as const;
const EXCLUDED_JATS_TAG_SET = new Set<string>(EXCLUDED_JATS_TAGS);

function getTagTokenRe(tagName: string): RegExp {
	let re = TAG_TOKEN_RE_CACHE.get(tagName);
	if (!re) {
		re = new RegExp(`<!--[\\s\\S]*?-->|<!\\[CDATA\\[[\\s\\S]*?\\]\\]>|<(\\/?)(?:[a-zA-Z_][\\w.-]*:)?${tagName}(?=[\\s/>])(?:"[^"]*"|'[^']*'|[^>"'])*?(\\/?)>`, "g");
		TAG_TOKEN_RE_CACHE.set(tagName, re);
	}
	re.lastIndex = 0;
	return re;
}

function countJatsElements(root: unknown): { nFigures: number; nTables: number; nReferences: number } {
	let nFigures = 0;
	let nTables = 0;
	let nReferences = 0;
	const walk = (value: unknown, parentKey?: string): void => {
		if (!value || typeof value !== "object") return;
		if (Array.isArray(value)) {
			for (let i = 0; i < value.length; i += 1) walk(value[i], parentKey);
			return;
		}
		for (const [key, childValue] of Object.entries(value as Record<string, unknown>)) {
			if (key === "fig") nFigures += Array.isArray(childValue) ? childValue.length : 1;
			else if (key === "table-wrap") nTables += Array.isArray(childValue) ? childValue.length : 1;
			else if (key === "ref" && parentKey === "ref-list") nReferences += Array.isArray(childValue) ? childValue.length : 1;
			if (childValue && typeof childValue === "object") walk(childValue, key);
		}
	};
	walk(root);
	return { nFigures, nTables, nReferences };
}

function classifySection(title: string | undefined, secType: string | undefined): string {
	const typeMatch = secType ? SECTION_BY_TYPE[secType.trim().toLowerCase()] : undefined;
	if (typeMatch) return typeMatch;
	const normalized = (title ?? "").trim().toLowerCase().replace(/^[0-9ivx]+[.):\s]+/, "");
	if (/^(introduction|background)\b/.test(normalized)) return "introduction";
	if (/^(materials?\s+and\s+methods?|methods?|methodology|experimental procedures?|online methods)\b/.test(normalized)) return "methods";
	if (/^results?\s+and\s+discussion\b/.test(normalized)) return "results_and_discussion";
	if (/^(results?|findings)\b/.test(normalized)) return "results";
	if (/^discussion\b/.test(normalized)) return "discussion";
	if (/^(conclusions?|summary)\b/.test(normalized)) return "conclusion";
	return "other";
}

function decodeXmlEntities(text: string): string {
	if (!text.includes("&")) return text;
	return text.replace(/&#x([0-9a-f]+);|&#(\d+);|&(nbsp|quot|apos|lt|gt|amp);/gi, (m, hex?: string, dec?: string, named?: string) => {
		if (hex) {
			const cp = Number.parseInt(hex, 16);
			return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff) ? String.fromCodePoint(cp) : m;
		}
		if (dec) {
			const cp = Number.parseInt(dec, 10);
			return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff) ? String.fromCodePoint(cp) : m;
		}
		switch (named?.toLowerCase()) {
			case "nbsp": return " ";
			case "quot": return "\"";
			case "apos": return "'";
			case "lt": return "<";
			case "gt": return ">";
			case "amp": return "&";
			default: return m;
		}
	});
}

function removeXmlTagBlocks(fragment: string, tagName: string): string {
	if (!fragment.includes("<")) return fragment;
	const tokenRe = getTagTokenRe(tagName);
	let out = "";
	let last = 0;
	let depth = 0;
	let changed = false;
	let m: RegExpExecArray | null;
	while ((m = tokenRe.exec(fragment)) !== null) {
		const idx = m.index;
		const full = m[0];
		if (full.charCodeAt(1) === 33) continue;
		const isClose = m[1] === "/";
		const isSelfClosing = m[2] === "/";
		if (isSelfClosing) {
			if (depth === 0) {
				out += `${fragment.slice(last, idx)} `;
				last = idx + full.length;
				changed = true;
			}
			continue;
		}
		if (!isClose) {
			if (depth === 0) out += fragment.slice(last, idx);
			depth += 1;
			changed = true;
		} else if (depth > 0) {
			depth -= 1;
			if (depth === 0) {
				out += " ";
				last = idx + full.length;
			}
		}
	}
	if (!changed) return fragment;
	if (depth === 0) out += fragment.slice(last);
	return out;
}

function stripJatsMarkup(fragment: string, excludedTags: readonly string[] = []): string {
	let cleaned = fragment;
	for (const tag of excludedTags) cleaned = removeXmlTagBlocks(cleaned, tag);
	const cdata: string[] = [];
	cleaned = cleaned
		.replace(/<!--[\s\S]*?-->/g, " ")
		.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_m, body: string) => {
			const token = `\uE000CDATA${cdata.length}\uE001`;
			cdata.push(body);
			return token;
		});
	const stripped = decodeXmlEntities(
		cleaned
			.replace(/<\/(?:p|title|sec|tr|td|th|li|list-item|caption|label|def|term)>/gi, " ")
			.replace(/<(?:br|break)\b[^>]*\/?>/gi, " ")
			.replace(/<[^>]+>/g, ""),
	);
	return stripped
		.replace(/\uE000CDATA(\d+)\uE001/g, (_m, idx: string) => cdata[Number(idx)] ?? "")
		.replace(/\s+/g, " ")
		.trim();
}

function extractTopLevelXmlBlocks(
	xml: string,
	tagName: string,
	maxBlocks = Number.POSITIVE_INFINITY,
	keepSelfClosing = false,
): string[] {
	const blocks: string[] = [];
	const tokenRe = getTagTokenRe(tagName);
	let depth = 0;
	let start = -1;
	let m: RegExpExecArray | null;
	while ((m = tokenRe.exec(xml)) !== null) {
		const full = m[0];
		if (full.charCodeAt(1) === 33) continue;
		const isClose = m[1] === "/";
		const isSelfClosing = m[2] === "/";
		if (isSelfClosing) {
			if (depth === 0) {
				blocks.push(keepSelfClosing ? full : "");
				if (blocks.length >= maxBlocks) break;
			}
			continue;
		}
		if (!isClose) {
			if (depth === 0) start = m.index;
			depth += 1;
		} else if (depth > 0) {
			depth -= 1;
			if (depth === 0 && start >= 0) {
				blocks.push(xml.slice(start, m.index + full.length));
				start = -1;
				if (blocks.length >= maxBlocks) break;
			}
		}
	}
	return blocks;
}

function orderedNodeText(value: unknown): string {
	if (typeof value === "string" || typeof value === "number") return String(value);
	if (Array.isArray(value)) return value.map((item) => orderedNodeText(item)).join("");
	let out = "";
	for (const [key, children] of Object.entries(recordValue(value))) {
		if (key === ":@" || key.startsWith("?")) continue;
		const inner = orderedNodeText(children);
		out += BLOCK_TAGS.has(key.toLowerCase()) ? ` ${inner} ` : inner;
	}
	return out;
}

function collectOrderedCaptions(orderedRoot: unknown, tag: "fig" | "table-wrap"): Array<{ caption?: string; id?: string; label?: string }> {
	const out: Array<{ caption?: string; id?: string; label?: string }> = [];
	const walk = (nodes: unknown): void => {
		if (out.length >= MAX_CAPTIONS_RETURNED) return;
		for (const item of arrayValue(nodes)) {
			if (out.length >= MAX_CAPTIONS_RETURNED) return;
			const rec = recordValue(item);
			for (const [key, children] of Object.entries(rec)) {
				if (out.length >= MAX_CAPTIONS_RETURNED) return;
				if (key === ":@" || key.startsWith("?")) continue;
				if (key === tag) {
					const attrs = recordValue(rec[":@"]);
					const childList = arrayValue(children);
					const labelNode = childList.find((c) => Object.prototype.hasOwnProperty.call(recordValue(c), "label"));
					const capNode = childList.find((c) => Object.prototype.hasOwnProperty.call(recordValue(c), "caption"));
					out.push({
						id: stringValue(attrs["@_id"]),
						label: labelNode ? truncateText(orderedNodeText(recordValue(labelNode).label), 80) : undefined,
						caption: capNode ? truncateText(orderedNodeText(recordValue(capNode).caption), 600) : undefined,
					});
					if (out.length >= MAX_CAPTIONS_RETURNED) return;
				}
				walk(children);
			}
		}
	};
	walk(orderedRoot);
	return out;
}

function extractOrderedCaptions(xml: string, tag: "fig" | "table-wrap", totalInArticle: number): Array<{ caption?: string; id?: string; label?: string }> {
	if (totalInArticle === 0) return [];
	const fragments = extractTopLevelXmlBlocks(xml, tag, MAX_CAPTIONS_RETURNED, true);
	if (!fragments.length) return [];
	return collectOrderedCaptions(orderedXmlParser.parse(`<r>${fragments.join("")}</r>`), tag);
}

function parseJats(xml: string): Record<string, unknown> {
	const trimmed = xml.trimStart();
	if (/^<!doctype\s+html\b|^<html[\s>]/i.test(trimmed)) {
		throw new ScienceDatabaseRequestError("Europe PMC fullTextXML yerine HTML sayfası döndürdü.", 200);
	}
	const parsed = recordValue(xmlParser.parse(trimmed));
	const rawArticle = parsed.article ?? recordValue(parsed["pmc-articleset"]).article;
	const article = recordValue(Array.isArray(rawArticle) ? rawArticle[0] : rawArticle);
	if (!Object.keys(article).length) {
		throw new ScienceDatabaseRequestError("Europe PMC fullTextXML beklenen article yapısını içermiyor.", 200);
	}
	const counts = countJatsElements(article);
	const body = recordValue(findFirst(article, "body"));
	const articleSetXml = extractTopLevelXmlBlocks(trimmed, "pmc-articleset", 1)[0];
	const articleXml = (articleSetXml ? extractDirectChildXmlBlocks(articleSetXml, "article", 1, false)[0] : undefined)
		?? extractTopLevelXmlBlocks(trimmed, "article", 1)[0]
		?? trimmed;
	const bodyXml = extractDirectChildXmlBlocks(articleXml, "body", 1, false)[0]
		?? extractTopLevelXmlBlocks(articleXml, "body", 1)[0]
		?? "";
	const rawSecBlocks = bodyXml ? extractDirectChildXmlBlocks(bodyXml, "sec", Number.POSITIVE_INFINITY, false) : [];
	const sectionNodes = arrayValue(body.sec);
	const sections = sectionNodes.length
		? sectionNodes.map((section, index) => {
			const record = recordValue(section);
			const hasRaw = index < rawSecBlocks.length;
			const rawBlock = hasRaw ? rawSecBlocks[index]! : undefined;
			const header = rawBlock ? stripLeadingSectionHeader(rawBlock) : undefined;
			const rawHeading = rawBlock !== undefined
				? (rawBlock ? combineLabelAndTitle(header?.label, header?.title) : undefined)
				: combineLabelAndTitle(nodeText(record.label), nodeText(record.title));
			const title = truncateText(rawHeading, 240);
			const text = rawBlock !== undefined
				? (header?.bodyFragment ? stripJatsMarkup(header.bodyFragment, EXCLUDED_JATS_TAGS) : "")
				: nodeText(
					Object.fromEntries(Object.entries(record).filter(([key]) => key !== "label" && key !== "title")),
					EXCLUDED_JATS_TAG_SET,
				);
			const truncated = text.length > SECTION_TEXT_SNIPPET_CHARS;
			return {
				index,
				title,
				secType: stringValue(record["@_sec-type"]),
				imrad: classifySection(title, stringValue(record["@_sec-type"])),
				charCount: text.length,
				truncated,
				textSnippet: text ? truncateText(text, SECTION_TEXT_SNIPPET_CHARS) : undefined,
			};
		})
		: (() => {
			const bodyText = bodyXml ? stripJatsMarkup(bodyXml, EXCLUDED_JATS_TAGS) : nodeText(body, EXCLUDED_JATS_TAG_SET);
			if (!bodyText) return [];
			return [{
				index: 0,
				title: undefined,
				secType: undefined,
				imrad: "other",
				charCount: bodyText.length,
				truncated: bodyText.length > SECTION_TEXT_SNIPPET_CHARS,
				textSnippet: truncateText(bodyText, SECTION_TEXT_SNIPPET_CHARS),
			}];
		})();
	const figureCaptions = extractOrderedCaptions(articleXml, "fig", counts.nFigures);
	const tableCaptions = extractOrderedCaptions(articleXml, "table-wrap", counts.nTables);
	const frontXml = extractDirectChildXmlBlocks(articleXml, "front", 1, false)[0]
		?? extractTopLevelXmlBlocks(articleXml, "front", 1)[0]
		?? "";
	const rawAbstractBlock = frontXml ? extractTopLevelXmlBlocks(frontXml, "abstract", 1)[0] : undefined;
	const abstractCandidates = arrayValue(findFirst(article.front, "abstract"));
	const abstract = truncateText(
		rawAbstractBlock ? stripJatsMarkup(rawAbstractBlock) : nodeText(abstractCandidates[0]),
		ABSTRACT_SNIPPET_CHARS,
	);
	const rawTitleMatch = frontXml ? /<(?:[a-z_][\w.-]*:)?article-title\b[^>]*>([\s\S]*?)<\/(?:[a-z_][\w.-]*:)?article-title>/i.exec(frontXml) : null;
	return {
		title: truncateText(rawTitleMatch ? stripJatsMarkup(rawTitleMatch[1]!) : nodeText(findFirst(article.front, "article-title")), 500),
		abstract,
		sectionCount: sections.length,
		sectionInventory: sections.map((section) => ({
			index: section.index,
			title: section.title,
			imrad: section.imrad,
			charCount: section.charCount,
			truncated: section.truncated,
		})),
		sections: sections.slice(0, MAX_SECTIONS_RETURNED),
		figureCaptions,
		tableCaptions,
		nFigures: counts.nFigures,
		nTables: counts.nTables,
		nReferences: counts.nReferences,
	};
}

async function fetchArticle(input: InputId, deadlineMs: number, signal?: AbortSignal): Promise<{ endpoints: string[]; result: Record<string, unknown> }> {
	if (input.type === "unknown") {
		return {
			endpoints: [],
			result: {
				inputId: input.inputId,
				inputIdType: "unknown",
				found: false,
				fullTextAvailable: false,
				fullTextStatus: "invalid_id",
				detail: "Kimlik biçimi tanınmadı. PMID, PMCID veya desteklenen bir PubMed Central/Europe PMC URL'si bekleniyor.",
			},
		};
	}
	const availability = await availabilityFor(input, signal);
	const result = { ...availability.record };
	const pmcid = stringValue(result.pmcid);
	if (!result.found) return { endpoints: [availability.endpoint], result };
	if (!result.isOpenAccess) {
		return {
			endpoints: [availability.endpoint],
			result: {
				...result,
				fullTextAvailable: false,
				fullTextStatus: "not_open_access",
				detail: "isOpenAccess=N: Europe PMC açık erişimli tam metin alt kümesinde değil.",
			},
		};
	}
	if (!pmcid) {
		return {
			endpoints: [availability.endpoint],
			result: {
				...result,
				fullTextAvailable: false,
				fullTextStatus: "no_pmcid",
				detail: "PMCID atanmamış; fullTextXML için PMCID gerekir.",
			},
		};
	}
	if (Date.now() >= deadlineMs) {
		return {
			endpoints: [availability.endpoint],
			result: {
				...result,
				fullTextAvailable: false,
				fullTextStatus: "not_processed",
				detail: "fullTextXML alınmadan önce süre doldu; daha az kimlikle yeniden deneyin.",
			},
		};
	}
	const xmlUrl = new URL(`${EUROPE_PMC_REST_BASE}/${encodeURIComponent(pmcid)}/fullTextXML`);
	const fetched = await fetchEuropePmcText(xmlUrl, signal);
	if (fetched.status !== 200 || !fetched.text) {
		return {
			endpoints: [availability.endpoint, xmlUrl.toString()],
			result: {
				...result,
				fullTextAvailable: false,
				fullTextStatus: "xml_not_available",
				detail: `fullTextXML, ${pmcid} için HTTP ${fetched.status} döndürdü.`,
			},
		};
	}
	const parsed = parseJats(fetched.text);
	const hasFullText = typeof parsed.sectionCount === "number" && parsed.sectionCount > 0;
	return {
		endpoints: [availability.endpoint, xmlUrl.toString()],
		result: {
			...result,
			fullTextAvailable: hasFullText,
			fullTextStatus: hasFullText ? "retrieved" : "not_retrieved",
			rawXmlBytes: Buffer.byteLength(fetched.text, "utf8"),
			title: stringValue(parsed.title) ?? result.title,
			abstract: stringValue(parsed.abstract) ?? result.abstract,
			sectionCount: parsed.sectionCount,
			sectionInventory: parsed.sectionInventory,
			sections: parsed.sections,
			figureCaptions: parsed.figureCaptions,
			tableCaptions: parsed.tableCaptions,
			nFigures: parsed.nFigures,
			nTables: parsed.nTables,
			nReferences: parsed.nReferences,
			contentPolicy: "Döndürülen bölüm alıntıları sınırlıdır; ham fullTextXML araç çıktısına dahil edilmez.",
		},
	};
}

export async function searchEuropePmcFullText(params: EuropePmcFullTextSearchParams): Promise<Record<string, unknown>> {
	const query = params.query.trim();
	if (!query) throw new Error("Europe PMC tam metin sorgusu için boş olmayan bir sorgu gerekir.");
	const limit = safeLimit(params.limit);
	const inputs = parseInputIds(query, limit);
	const deadlineMs = Date.now() + DEADLINE_MS;
	const fetched = await mapWithConcurrency(inputs, 3, (input) => fetchArticle(input, deadlineMs, params.signal));
	const results = fetched.map((item) => item.result);
	const endpoints = fetched.flatMap((item) => item.endpoints);
	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "europepmc",
		query,
		mode: "fulltext",
		totalCount: results.length,
		returned: results.length,
		results,
		provenance: {
			docs: EUROPE_PMC_DOCS,
			endpoints,
		},
	};
}
