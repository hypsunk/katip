// Çok bölümlü tez çalışma alanı, global kaynak tekilleştirme, sayısal atıf
// yeniden eşleme ve birleşik tez Markdown/köken/envanter üreticisi.
import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";

import { checkDocumentConsistency } from "./consistency-check.mjs";
import { formatBibliography, formatCitationCluster, normalizeCitationStyle, normalizeCslLocale } from "./csl-formatter.mjs";
import { normalizeDoi, normalizeTitle } from "./identity.mjs";
import { collectPublishedLibraryRecords, formatReferenceEntry, readReferenceLibrary, resolveCitekeysInMarkdown, upsertRecordsToLibrary } from "./reference-library.mjs";
import { normalizeResearchSlug, readRun } from "./store.mjs";
import {
	ResearchError, ensureDir, readJsonFile, readTextFile,
	resolveWorkspacePath, resolveWorkspaceRoot, toWorkspaceRelative, writeFileAtomicSync,
} from "./workspace.mjs";

export const THESIS_SCHEMA_VERSION = 1;
export const DEFAULT_THESIS_CHAPTERS = [
	{ file: "bolum-01-giris.md", title: "1. Giriş" },
	{ file: "bolum-02-literatur.md", title: "2. Literatür Taraması" },
	{ file: "bolum-03-yontem.md", title: "3. Yöntem" },
	{ file: "bolum-04-bulgular.md", title: "4. Bulgular" },
	{ file: "bolum-05-tartisma-sonuc.md", title: "5. Tartışma ve Sonuç" },
];

const BIB_HEADING_RE = /^(#{2,3})\s+(?:\d+\.\s*)?(?:kaynakça|kaynaklar|references)(?:\s*\([^)]*\))?\s*$/iu;
const CITATION_SEG_RE = /^(?:çelişki\s*:\s*)?\d+(?:\s*[-–]\s*\d+)?(?:\s*,\s*\d+(?:\s*[-–]\s*\d+)?)*$/iu;
const FENCE_RE = /^\s{0,3}(`{3,}|~{3,})/;
const MANIFEST_STRINGS = [
	"author", "advisor", "university", "institute", "department", "degree",
	"ethicsStatement", "conflictStatement", "authorContributions", "abstractTr", "abstractEn",
];
const OPTIONAL_PUB_FIELDS = ["publisher", "publisherPlace", "genre", "edition"];
const MERGE_FIELDS = ["citekey", "year", "venue", "volume", "issue", "pages", "pmid", "pmcid", "type", ...OPTIONAL_PUB_FIELDS];
const BUILTIN_THESIS_PROFILES = ["kaeu", "yok-varsayilan", "itu", "odtu", "hacettepe"];
const BUILTIN_THESIS_PROFILE_SET = new Set(BUILTIN_THESIS_PROFILES);
const BUILTIN_THESIS_PROFILE_ALIASES = new Map([
	["kaeu-sbe", "kaeu"],
	["ahievran", "kaeu"],
	["ahi-evran", "kaeu"],
	["kirsehir", "kaeu"],
]);
const THESIS_PROFILE_FILE_EXT_RE = /\.(?:ya?ml|json)$/iu;

function validateThesisProfile(workspaceRoot, rawProfile) {
	const trimmed = rawProfile.trim();
	const lower = trimmed.toLowerCase();
	if (BUILTIN_THESIS_PROFILE_SET.has(lower)) return lower;
	const aliased = BUILTIN_THESIS_PROFILE_ALIASES.get(lower);
	if (aliased) return aliased;
	if (THESIS_PROFILE_FILE_EXT_RE.test(trimmed)) {
		const target = wsPath(workspaceRoot, trimmed, "tez profil dosyası");
		if (existsSync(target.absolute)) return trimmed;
		throw new ResearchError(
			"E_THESIS_PROFILE_INVALID",
			`Tez profil dosyası bulunamadı: "${trimmed}". Yerleşik profiller: ${BUILTIN_THESIS_PROFILES.join(", ")}.`,
		);
	}
	const hint = lower === "yok-tez"
		? " Not: \"yok-tez\" bir DOCX çıktı biçimidir; genel YÖK tez profili için \"yok-varsayilan\" kullanın."
		: "";
	throw new ResearchError(
		"E_THESIS_PROFILE_INVALID",
		`Geçersiz tez profili "${trimmed}". Geçerli yerleşik profiller: ${BUILTIN_THESIS_PROFILES.join(", ")} (veya çalışma alanı içinde var olan bir .yml/.yaml/.json dosya yolu).${hint}`,
	);
}
const INTEGRITY_RANK = { unknown: 0, unverified: 1, verified: 2, corrected: 3, concern: 4, not_found: 5, retracted: 6 };
const cleanIntegrity = (v) => cleanOpt(v)?.toLowerCase();
function pickIntegrity(existing, incoming) {
	const cur = cleanIntegrity(existing);
	const next = cleanIntegrity(incoming);
	if (!next) return cur;
	if (!cur) return next;
	if (next === "unknown" && cur !== "unknown") return cur;
	return (INTEGRITY_RANK[next] ?? 1) >= (INTEGRITY_RANK[cur] ?? 1) ? next : cur;
}

const cleanOpt = (v) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const wsPath = (workspaceRoot, target, label) => resolveWorkspacePath({ workspaceRoot, target, label });
const fallbackTitle = (file) =>
	basename(file, ".md").replace(/^bolum-\d+-/iu, "").replace(/[-_]+/gu, " ").replace(/^\p{L}/u, (c) => c.toUpperCase());
const countWords = (text) => { const s = text.replace(/<!--[\s\S]*?-->/gu, " ").trim(); return s ? s.split(/\s+/u).length : 0; };
const parseAuthors = (raw) => {
	const s = cleanOpt(raw)?.replace(/\.$/u, "").trim();
	return s ? s.split(/\s*;\s*|\s*,?\s*&\s*|\s+ve\s+/u).map((x) => x.trim()).filter(Boolean) : [];
};

function requireSlug(raw) {
	const rawStr = String(raw ?? "").trim();
	if (!rawStr || rawStr.includes("/") || rawStr.includes("\\") || rawStr.includes("..") || rawStr.includes("\0")) {
		throw new ResearchError("E_THESIS_SLUG_INVALID", `Geçersiz tez çalışma adı (slug): ${String(raw ?? "")}`);
	}
	const slug = normalizeResearchSlug(rawStr);
	if (!slug) throw new ResearchError("E_THESIS_SLUG_INVALID", `Geçersiz tez çalışma adı (slug): ${String(raw ?? "")}`);
	return slug;
}

function normalizeUrl(value) {
	const raw = cleanOpt(value)?.replace(/[.,;)\]>]+$/u, "");
	if (!raw || !/^https?:\/\//iu.test(raw)) return undefined;
	try { const u = new URL(raw); return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/u, "")}${u.search}`; }
	catch { return raw.toLowerCase().replace(/\/+$/u, ""); }
}

function splitByFences(markdown) {
	const chunks = [];
	let cur = { fenced: false, lines: [] };
	let closeRe = null;
	for (const line of markdown.replace(/\r\n?/gu, "\n").split("\n")) {
		const m = !cur.fenced ? FENCE_RE.exec(line) : null;
		if (m) {
			if (cur.lines.length) chunks.push(cur);
			closeRe = new RegExp(`^\\s{0,3}${m[1][0]}{${m[1].length},}\\s*$`);
			cur = { fenced: true, lines: [line] };
		} else if (cur.fenced) {
			cur.lines.push(line);
			if (closeRe.test(line)) { chunks.push(cur); cur = { fenced: false, lines: [] }; }
		} else cur.lines.push(line);
	}
	if (cur.lines.length) chunks.push(cur);
	return chunks;
}

function prepareChapterBody(rawMarkdown) {
	const cleaned = splitByFences(rawMarkdown)
		.map((c) => (c.fenced ? c.lines.join("\n") : c.lines.join("\n").replace(/<!--[\s\S]*?-->/gu, ""))).join("\n");
	const lines = cleaned.split("\n");
	const first = lines.findIndex((l) => l.trim().length > 0);
	let heading;
	if (first !== -1) {
		const h1 = /^#\s+(.+?)\s*$/u.exec(lines[first]);
		if (h1) { heading = h1[1].trim(); lines.splice(first, 1); }
	}
	return { heading, body: lines.join("\n").trim() };
}

function parseBibliographyItem(rawText) {
	const text = rawText.replace(/\s+/gu, " ").trim();
	const doiHit = /https?:\/\/(?:dx\.)?doi\.org\/(10\.\d{4,9}\/[^\s,;)\]>]+)/iu.exec(text)
		?? /\bdoi\s*:\s*(10\.\d{4,9}\/[^\s,;)\]>]+)/iu.exec(text)
		?? /\b(10\.\d{4,9}\/[^\s,;)\]>]+)/u.exec(text);
	const doi = normalizeDoi(doiHit?.[1]) ?? null;
	const urls = [...text.matchAll(/https?:\/\/[^\s<>)\]]+/giu)].map((m) => m[0].replace(/[.,;)\]]+$/u, ""));
	const url = urls.find((u) => !/^https?:\/\/(?:dx\.)?doi\.org\//iu.test(u)) ?? urls[0] ?? (doi ? `https://doi.org/${doi}` : null);
	const clean = text
		.replace(/\s*\(bütünlük\s*:[^)]*\)\s*/giu, " ")
		.replace(/https?:\/\/[^\s<>)\]]+/giu, " ")
		.replace(/\bdoi\s*:\s*\S+/giu, " ")
		.replace(/\s+/gu, " ")
		.trim();
	const yearHit = /\((\d{4})[a-z]?\)/iu.exec(clean) ?? /,\s*((?:19|20)\d{2})\.?\s*$/u.exec(clean) ?? /\b((?:19|20)\d{2})\b/u.exec(clean);
	const year = yearHit ? Number.parseInt(yearHit[1], 10) : null;
	let [title, authors, venue] = ["", [], null];
	if (text.includes(" — ")) {
		const [t, ...rest] = text.split(" — ").map((s) => s.trim()).filter(Boolean);
		const meta = rest.filter((s) => !/^(?:doi:|https?:\/\/|\d{4}$|bütünlük:)/iu.test(s));
		title = (t ?? "").replace(/[.]+$/u, "").trim();
		if (meta[0]) authors = parseAuthors(meta[0]);
		if (meta[1]) venue = meta[1];
	} else {
		const apa = /^(.*?)\s*\((?:\d{4}[a-z]?|t\.y\.|n\.d\.)\)\.?\s*(.+)$/iu.exec(clean);
		if (apa) {
			authors = parseAuthors(apa[1]);
			const after = apa[2].trim();
			const dot = /(?<=[.!?])\s+/u.exec(after);
			title = (dot ? after.slice(0, dot.index) : after).replace(/[.]+$/u, "").replace(/^["“*]+|["”*]+$/gu, "").trim();
			venue = dot ? (cleanOpt(after.slice(dot.index + dot[0].length).replace(/[.]+$/u, "")) ?? null) : null;
		} else {
			// Quick-scan format: "Author [ve ark.]. Title. Venue, YYYY."
			const qs = /^(.+?(?:\s+(?:ve ark\.|vd\.|et al\.))?)\.\s+(.+?)\.\s+([^.]+?),\s*(?:19|20)\d{2}\.?\s*$/u.exec(clean);
			if (qs) {
				authors = parseAuthors(qs[1].replace(/\s+(?:ve ark\.|vd\.|et al\.)$/iu, ""));
				title = qs[2].replace(/[.]+$/u, "").trim();
				venue = cleanOpt(qs[3]) ?? null;
			} else {
				title = clean.replace(/[.,;]+$/u, "").trim();
			}
		}
	}
	return { title: title || text, authors, year, venue, doi, url, rawText: text, fromLibrary: false };
}

function extractLocalBibliography(markdown) {
	const kept = [];
	const rawEntries = new Map();
	let [inBib, bibLevel, curNum] = [false, 2, null];

	for (const chunk of splitByFences(markdown)) {
		if (chunk.fenced) { if (!inBib) kept.push(...chunk.lines); continue; }
		for (const line of chunk.lines) {
			const bh = BIB_HEADING_RE.exec(line);
			if (bh) { inBib = true; bibLevel = bh[1].length; curNum = null; continue; }
			if (inBib) {
				const nh = /^(#{1,6})\s+/.exec(line);
				if (nh && nh[1].length <= bibLevel) { inBib = false; curNum = null; }
				else {
					const m = /^\s*(\d+)\.\s+(.+)$/u.exec(line) ?? /^\s*(?:[-*+]\s+)?(?:\*\*)?\[(\d+)\](?:\*\*)?\.?\s+(.+)$/u.exec(line);
					if (m) { curNum = Number.parseInt(m[1], 10); rawEntries.set(curNum, m[2].trim()); }
					else if (!line.trim()) curNum = null;
					else if (curNum !== null) rawEntries.set(curNum, `${rawEntries.get(curNum)} ${line.trim()}`);
					continue;
				}
			}
			kept.push(line);
		}
	}
	const localSources = new Map();
	for (const [num, raw] of rawEntries.entries()) localSources.set(num, parseBibliographyItem(raw));
	return { body: kept.join("\n").trim(), localSources };
}

function createGlobalSourceRegistry(enrichPool = []) {
	const sources = [];
	const [byDoi, byUrl, byTitle, byRaw] = [new Map(), new Map(), new Map(), new Map()];
	const [enrichByDoi, enrichByTitle, enrichByUrl] = [new Map(), new Map(), new Map()];
	for (const item of enrichPool) {
		if (!item || typeof item !== "object") continue;
		const d = normalizeDoi(item.doi);
		const t = normalizeTitle(item.title);
		const u = normalizeUrl(item.url);
		if (d && !enrichByDoi.has(d)) enrichByDoi.set(d, item);
		if (t && !enrichByTitle.has(t)) enrichByTitle.set(t, item);
		if (u && !enrichByUrl.has(u)) enrichByUrl.set(u, item);
	}
	const normRaw = (v) => cleanOpt(v)?.toLowerCase().replace(/\s+/gu, " ");
	const indexRecord = (rec, idx) => {
		if (rec.doi) byDoi.set(rec.doi, idx);
		for (const [map, key] of [[byUrl, normalizeUrl(rec.url)], [byTitle, normalizeTitle(rec.title)], [byRaw, normRaw(rec.rawText)]]) {
			if (key) map.set(key, idx);
		}
	};

	function register(rawCand) {
		const rawDoi = normalizeDoi(rawCand.doi) ?? null;
		const extra = (rawDoi ? enrichByDoi.get(rawDoi) : undefined)
			?? enrichByUrl.get(normalizeUrl(rawCand.url))
			?? enrichByTitle.get(normalizeTitle(rawCand.title));
		const cand = extra ? { ...rawCand } : rawCand;
		if (extra) {
			const extraAuthors = Array.isArray(extra.authors) ? extra.authors.filter((a) => typeof a === "string" && a.trim()) : [];
			if (extraAuthors.length > 0 && (!Array.isArray(cand.authors) || cand.authors.length === 0 || !cand.fromLibrary)) {
				cand.authors = [...extraAuthors];
			}
			if (cleanOpt(extra.title) && (!cand.fromLibrary || !cleanOpt(cand.title) || cand.title === cand.rawText || /\(bütünlük\s*:/iu.test(cand.title ?? ""))) {
				cand.title = extra.title.trim();
			}
			for (const f of [...MERGE_FIELDS, "doi", "url"]) if (!cand[f] && extra[f]) cand[f] = extra[f];
			cand.integrity = pickIntegrity(cand.integrity, extra.integrity);
		}
		const doi = normalizeDoi(cand.doi) ?? null;
		const url = cleanOpt(cand.url) ?? (doi ? `https://doi.org/${doi}` : null);
		const compat = (hit) => hit !== undefined && !(sources[hit - 1].doi && doi && sources[hit - 1].doi !== doi);
		const hit = (doi ? byDoi.get(doi) : undefined)
			?? [byUrl.get(normalizeUrl(url)), byTitle.get(normalizeTitle(cand.title)), byRaw.get(normRaw(cand.rawText))].find(compat);
		if (hit !== undefined) {
			const ex = sources[hit - 1];
			if (!ex.doi && doi) ex.doi = doi;
			if (!ex.url && url) ex.url = url;
			if (Array.isArray(cand.authors) && cand.authors.length && (cand.fromLibrary || !ex.authors.length)) ex.authors = [...cand.authors];
			for (const f of MERGE_FIELDS) if (cand[f] && (!ex[f] || (cand.fromLibrary && (f === "venue" || f === "year")))) ex[f] = cand[f];
			ex.integrity = pickIntegrity(ex.integrity, cand.integrity) ?? "unknown";
			if (cand.fromLibrary) {
				ex.fromLibrary = true;
				if (cleanOpt(cand.title)) ex.title = cand.title.trim();
			}
			indexRecord(ex, hit);
			return hit;
		}
		const rec = {
			citekey: cleanOpt(cand.citekey) ?? null,
			title: cleanOpt(cand.title) ?? cleanOpt(cand.rawText) ?? "(Başlıksız kaynak)",
			authors: Array.isArray(cand.authors) ? [...cand.authors] : [],
			year: typeof cand.year === "number" ? cand.year : null,
			venue: cleanOpt(cand.venue) ?? null, volume: cleanOpt(cand.volume) ?? null, issue: cleanOpt(cand.issue) ?? null,
			pages: cleanOpt(cand.pages) ?? null, doi, url, pmid: cleanOpt(cand.pmid) ?? null, pmcid: cleanOpt(cand.pmcid) ?? null,
			type: cleanOpt(cand.type) ?? null,
			integrity: pickIntegrity(null, cand.integrity) ?? "unknown",
			rawText: cleanOpt(cand.rawText) ?? null, fromLibrary: Boolean(cand.fromLibrary),
		};
		for (const f of OPTIONAL_PUB_FIELDS) {
			const val = cleanOpt(cand[f]);
			if (val) rec[f] = val;
		}
		sources.push(rec);
		indexRecord(rec, sources.length);
		return sources.length;
	}
	return { sources, register, formatItem: (r) => (r.fromLibrary || !r.rawText ? formatReferenceEntry(r) : r.rawText) };
}

function remapSegment(segment, localToGlobal) {
	const cm = /^(\s*çelişki\s*:\s*)(.+)$/iu.exec(segment);
	const out = [];
	const seen = new Set();
	let changed = false;
	const add = (v) => { if (!seen.has(v)) { seen.add(v); out.push(v); } };
	for (const piece of (cm ? cm[2] : segment).split(",")) {
		const t = piece.trim();
		const rm = /^(\d+)\s*([-–])\s*(\d+)$/u.exec(t);
		if (rm && +rm[1] < +rm[3] && +rm[3] - +rm[1] <= 50) {
			const vals = Array.from({ length: +rm[3] - +rm[1] + 1 }, (_, i) => {
				const n = +rm[1] + i;
				if (localToGlobal.has(n)) changed = true;
				return localToGlobal.get(n) ?? n;
			});
			if (vals.length > 1 && vals.every((v, i) => i === 0 || v === vals[i - 1] + 1)) add(`${vals[0]}${rm[2]}${vals[vals.length - 1]}`);
			else vals.forEach((v) => add(String(v)));
			continue;
		}
		const n = Number.parseInt(t, 10);
		if (localToGlobal.has(n)) changed = true;
		add(String(localToGlobal.get(n) ?? n));
	}
	return { text: `${cm ? cm[1] : ""}${out.join(", ")}`, changed };
}

function rewriteNumericCitations(markdown, localToGlobal, cslCtx = null) {
	if (localToGlobal.size === 0) return markdown;
	const authorDate = cslCtx && (cslCtx.style === "apa" || cslCtx.style === "isnad");
	const collectGlobalNums = (seg) => {
		const cm = /^(\s*çelişki\s*:\s*)(.+)$/iu.exec(seg);
		const nums = [], seen = new Set();
		for (const piece of (cm ? cm[2] : seg).split(",")) {
			const t = piece.trim();
			const rm = /^(\d+)\s*([-–])\s*(\d+)$/u.exec(t);
			if (rm && +rm[1] < +rm[3] && +rm[3] - +rm[1] <= 50) {
				for (let k = +rm[1]; k <= +rm[3]; k += 1) {
					const g = localToGlobal.get(k);
					if (g !== undefined && !seen.has(g)) { seen.add(g); nums.push(g); }
				}
			} else {
				const g = localToGlobal.get(Number.parseInt(t, 10));
				if (g !== undefined && !seen.has(g)) { seen.add(g); nums.push(g); }
			}
		}
		return nums;
	};
	return splitByFences(markdown).map((chunk) => (chunk.fenced ? chunk.lines.join("\n") : chunk.lines.map((line) => {
		if (/^\s*\[\d+\]:\s+\S/u.test(line)) return line;
		const masked = [];
		const stash = (m) => { masked.push(m); return `\u0000M${masked.length - 1}\u0000`; };
		let work = line.replace(/(`+)([\s\S]*?)\1/gu, stash).replace(/\[[^\[\]]*\]\([^)]*\)/gu, stash).replace(/\]\([^)]*\)/gu, stash);
		work = work.replace(/\[([^\[\]]+)\]/gu, (full, inner) => {
			const segs = inner.split(";").map((s) => s.trim()).filter(Boolean);
			if (!segs.length || !segs.every((s) => CITATION_SEG_RE.test(s))) return full;
			if (authorDate) {
				const records = [];
				const seen = new Set();
				for (const s of segs) {
					for (const g of collectGlobalNums(s)) {
						if (!seen.has(g) && cslCtx.sources[g - 1]) { seen.add(g); records.push(cslCtx.sources[g - 1]); }
					}
				}
				return records.length > 0 ? formatCitationCluster(records, { style: cslCtx.style, locale: cslCtx.locale }) : full;
			}
			let any = false;
			const mapped = segs.map((s) => { const r = remapSegment(s, localToGlobal); any ||= r.changed; return r.text; });
			return any ? `[${mapped.join("; ")}]` : full;
		});
		// Quick-scan (#1, #2) parenthetical citations → global numeric or author-date
		work = work.replace(/\((#\d+(?:\s*,\s*#\d+)*)\)/gu, (full, inner) => {
			const nums = [...inner.matchAll(/#(\d+)/gu)].map((m) => Number.parseInt(m[1], 10));
			const globals = [];
			const seen = new Set();
			for (const n of nums) {
				const g = localToGlobal.get(n);
				if (g !== undefined && !seen.has(g)) { seen.add(g); globals.push(g); }
			}
			if (globals.length === 0) return full;
			if (authorDate) {
				const records = globals.map((g) => cslCtx.sources[g - 1]).filter(Boolean);
				return records.length > 0 ? formatCitationCluster(records, { style: cslCtx.style, locale: cslCtx.locale }) : full;
			}
			return `[${globals.join(", ")}]`;
		});
		for (let i = masked.length - 1; i >= 0; i -= 1) work = work.replace(`\u0000M${i}\u0000`, () => masked[i]);
		return work;
	}).join("\n"))).join("\n");
}

function resolveChapterSpecs(dir, manifest) {
	if (Array.isArray(manifest.chapters) && manifest.chapters.length > 0) {
		return manifest.chapters.filter((c) => c && typeof c.file === "string" && c.file.trim())
			.map((c) => ({ file: c.file.trim(), title: cleanOpt(c.title) }));
	}
	return existsSync(dir)
		? readdirSync(dir).filter((f) => /^bolum-.*\.md$/iu.test(f)).sort((a, b) => a.localeCompare(b, "en")).map((file) => ({ file, title: undefined }))
		: [];
}

export function thesisWorkspaceDir(workspace, slug) {
	return wsPath(resolveWorkspaceRoot(workspace), join("outputs", ".tez", requireSlug(slug)), "tez çalışma alanı").absolute;
}

export function readThesisManifest(workspace, slug) {
	const root = resolveWorkspaceRoot(workspace);
	const manifestPath = join(thesisWorkspaceDir(root, slug), "tez.json");
	if (!existsSync(manifestPath)) {
		throw new ResearchError("E_THESIS_MANIFEST_MISSING", `Tez manifesti bulunamadı: ${toWorkspaceRelative(root, manifestPath)}`);
	}
	const parsed = readJsonFile(manifestPath, { code: "E_THESIS_MANIFEST_INVALID", label: "tez manifesti" });
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || parsed.schemaVersion !== THESIS_SCHEMA_VERSION || !cleanOpt(parsed.title)) {
		throw new ResearchError("E_THESIS_MANIFEST_INVALID", `Tez manifesti geçersiz: ${manifestPath}`);
	}
	return parsed;
}

export function thesisStatus({ workspace, slug }) {
	const root = resolveWorkspaceRoot(workspace);
	const norm = requireSlug(slug);
	const dir = thesisWorkspaceDir(root, norm);
	const manifest = readThesisManifest(root, norm);
	const outTarget = wsPath(root, join("outputs", `${norm}-tez.md`), "tez çıktısı");
	let totalWords = 0;
	const chapters = resolveChapterSpecs(dir, manifest).map((spec) => {
		const target = wsPath(root, join(dir, spec.file), "tez bölümü");
		const exists = existsSync(target.absolute);
		const prepared = exists ? prepareChapterBody(readTextFile(target.absolute)) : { heading: undefined, body: "" };
		const wordCount = exists ? countWords(prepared.body) : 0;
		totalWords += wordCount;
		return { file: spec.file, title: spec.title ?? prepared.heading ?? fallbackTitle(spec.file), exists, wordCount, status: wordCount > 0 ? "taslak" : "bos" };
	});
	return {
		slug: norm, title: manifest.title, dir: toWorkspaceRelative(root, dir),
		manifestPath: toWorkspaceRelative(root, join(dir, "tez.json")),
		outputPath: outTarget.relative, assembled: existsSync(outTarget.absolute), totalWords, chapters,
	};
}

function parseProposalBibliography(bibText) {
	if (!bibText) return [];
	const records = [];
	const lines = bibText.split("\n").map((l) => l.trim()).filter(Boolean);
	for (const line of lines) {
		const item = line.replace(/^(?:\d+\.\s+|[-*]\s+|\[\d+\]\s+)/u, "").trim();
		if (!item || item.length < 8) continue;
		const doi = /(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)(10\.\d{4,9}\/[^\s),;>\]]+)/iu.exec(item)?.[1]?.replace(/[.,;]+$/u, "");
		const url = /https?:\/\/[^\s)>\]]+/iu.exec(item)?.[0]?.replace(/[.,;]+$/u, "");
		const yearMatch = /\((\d{4})[a-z]?\)|\b((?:19|20)\d{2})\b/u.exec(item);
		const year = yearMatch ? Number.parseInt(yearMatch[1] ?? yearMatch[2], 10) : null;
		const cleaned = item.replace(/\s*https?:\/\/\S+/gu, "").replace(/\s*doi:\s*\S+/giu, "").trim();
		const parts = cleaned.split(/\.\s+/u).map((p) => p.trim()).filter(Boolean);
		const title = parts.length >= 2 ? parts[1] : cleaned;
		const authorPart = parts.length >= 2 ? parts[0].replace(/\s*\(\d{4}[a-z]?\)\s*$/u, "").trim() : "";
		const authors = authorPart ? authorPart.split(/\s*(?:;|&|\bve\b)\s*/iu).map((a) => a.trim()).filter(Boolean) : [];
		records.push({
			title,
			authors,
			year,
			venue: parts.length >= 3 ? parts[2] : null,
			...(doi ? { doi, doiUrl: `https://doi.org/${doi}` } : {}),
			...(url ? { url } : {}),
		});
	}
	return records;
}

function parseProposalMarkdown(markdown) {
	const text = markdown.replace(/\r\n?/gu, "\n");
	const sections = new Map();
	let cur = null;
	for (const line of text.split("\n")) {
		const m = /^##\s+(.+?)\s*$/u.exec(line);
		if (m) { cur = m[1].trim().toLowerCase(); sections.set(cur, []); }
		else if (cur) sections.get(cur).push(line);
	}
	const sec = (...keys) => {
		for (const k of keys) {
			const val = (sections.get(k) ?? []).join("\n").trim();
			if (val) return val;
		}
		return undefined;
	};
	const ethicsRaw = sec("etik kurul ve kvkk kontrol listesi", "etik kurul ve kvkk");
	const ethicsStatement = ethicsRaw
		? ethicsRaw.split("\n").filter((l) => l.startsWith("|") && !/^\|[\s:-]+\|$/u.test(l) && !/Kontrol Maddesi/iu.test(l))
			.map((l) => l.split("|").map((c) => c.trim()).filter(Boolean).join(": ")).filter(Boolean).join(" · ") || ethicsRaw
		: undefined;
	const bibliography = sec("kaynakça", "kaynakca", "references");
	return {
		title: /^#\s+(.+)$/mu.exec(text)?.[1]?.replace(/^Tez ve Araştırma Önerisi:\s*/iu, "").trim(),
		degree: /^-\s+\*\*Düzey:\*\*\s*(.+)$/mu.exec(text)?.[1]?.trim(),
		ethicsStatement,
		problem: sec("problem durumu"),
		purpose: sec("amaç ve önem", "amac ve onem"),
		questions: sec("araştırma soruları", "arastirma sorulari"),
		hypotheses: sec("hipotezler / varsayımlar", "hipotezler", "varsayımlar", "hipotezler ve varsayımlar"),
		literatureGap: sec("literatür boşluğu", "literatur boslugu"),
		method: sec("yöntem planı", "yontem plani"),
		contributions: sec("beklenen katkılar", "beklenen katkilar"),
		limitations: sec("sınırlılıklar", "sinirliliklar"),
		ethicsSection: ethicsRaw,
		bibliography,
		bibliographyRecords: parseProposalBibliography(bibliography),
	};
}

function loadInventoryItems(absPath) {
	if (!existsSync(absPath)) return [];
	try {
		const data = readJsonFile(absPath);
		return Array.isArray(data?.records) && data.records.length ? data.records : Array.isArray(data?.sources) ? data.sources : [];
	} catch { return []; }
}

function resolveLiteratureMarkdownPath(workspace, slug) {
	const candidates = [`outputs/${slug}.md`, `outputs/${slug}-guncel.md`, `outputs/${slug}-hizli.md`];
	for (const rel of candidates) {
		const resolved = wsPath(workspace, rel, "literatür çıktısı");
		if (existsSync(resolved.absolute)) return resolved.absolute;
	}
	return null;
}

function loadLiteratureRecords(workspace, slug) {
	const invCandidates = [`${slug}-inventory.json`, `${slug}-guncel-inventory.json`];
	for (const file of invCandidates) {
		const inventory = loadInventoryItems(wsPath(workspace, join("outputs", ".drafts", file), "literatür envanteri").absolute);
		if (inventory.length) return { source: "inventory", records: inventory };
	}
	for (const candSlug of [slug, `${slug}-guncel`]) {
		try {
			const state = readRun(workspace, candSlug);
			if ((state.workflow === "literatur" || state.workflow === "derinarastir") && state.published) {
				const records = collectPublishedLibraryRecords(workspace, state, { publishedOnly: true });
				if (records.length) return { source: "publication", records };
			}
		} catch (error) {
			if (!(error instanceof ResearchError)) throw error;
		}
	}
	return { source: "none", records: [] };
}

export function initThesisWorkspace(input) {
	const root = resolveWorkspaceRoot(input.workspace);
	const norm = requireSlug(input.slug);
	const specs = Array.isArray(input.chapters) && input.chapters.length > 0
		? input.chapters.map((c) => ({ file: String(c.file).trim(), ...(cleanOpt(c.title) ? { title: c.title.trim() } : {}) }))
		: DEFAULT_THESIS_CHAPTERS.map((c) => ({ ...c }));

	const chapterSeeds = new Map();
	const proposalSlug = cleanOpt(input.fromProposalSlug) ? requireSlug(input.fromProposalSlug) : undefined;
	const propPrimary = proposalSlug ? wsPath(root, join("outputs", `${proposalSlug}-oneri.md`), "tez önerisi").absolute : undefined;
	const propFallback = proposalSlug && proposalSlug.toLowerCase().endsWith("-oneri")
		? wsPath(root, join("outputs", `${proposalSlug}.md`), "tez önerisi").absolute
		: undefined;
	const propPath = propPrimary && existsSync(propPrimary)
		? propPrimary
		: (propFallback && existsSync(propFallback) ? propFallback : propPrimary);
	if (proposalSlug && (!propPath || !existsSync(propPath))) {
		const expected = propFallback ? `outputs/${proposalSlug}.md (veya outputs/${proposalSlug}-oneri.md)` : `outputs/${proposalSlug}-oneri.md`;
		throw new ResearchError("E_SEED_MISSING", `Tez önerisi bulunamadı: ${expected}`);
	}
	const proposalSeed = propPath && existsSync(propPath) ? parseProposalMarkdown(readTextFile(propPath)) : null;

	const literatureSlug = cleanOpt(input.fromLiteratureSlug) ? requireSlug(input.fromLiteratureSlug) : undefined;
	const litPath = literatureSlug ? resolveLiteratureMarkdownPath(root, literatureSlug) : null;
	const litLoaded = literatureSlug ? loadLiteratureRecords(root, literatureSlug) : null;
	const litStateExists = literatureSlug
		? existsSync(wsPath(root, join("outputs", ".plans", `${literatureSlug}.state.json`), "literatür durumu").absolute)
		: false;
	if (literatureSlug && !litPath && !litStateExists && (!litLoaded || litLoaded.records.length === 0)) {
		throw new ResearchError(
			"E_SEED_MISSING",
			`Literatür tohumu bulunamadı (slug: ${literatureSlug}). Beklenen: outputs/${literatureSlug}.md, -guncel.md, -hizli.md veya envanter.`,
		);
	}

	const dir = thesisWorkspaceDir(root, norm);
	ensureDir(dir);
	const pendingLibraryRecords = [];

	if (proposalSeed) {
		const intro = [
			["Problem Durumu", proposalSeed.problem],
			["Amaç ve Önem", proposalSeed.purpose],
			["Araştırma Soruları", proposalSeed.questions],
			["Hipotezler / Varsayımlar", proposalSeed.hypotheses],
			["Beklenen Katkılar", proposalSeed.contributions],
			["Sınırlılıklar", proposalSeed.limitations],
		]
			.filter(([, v]) => v)
			.map(([h, v]) => `## ${h}\n\n${v}`)
			.join("\n\n");
		const method = [["Yöntem Planı", proposalSeed.method], ["Etik Kurul ve KVKK Kontrol Listesi", proposalSeed.ethicsSection]]
			.filter(([, v]) => v).map(([h, v]) => `## ${h}\n\n${v}`).join("\n\n");
		const bibBlock = proposalSeed.bibliography ? `\n\n## Kaynakça\n\n${proposalSeed.bibliography}` : "";
		const hasNumCite = (text) => Boolean(text && /\[\d+(?:\s*[-–,;]\s*\d+)*\]/u.test(text));
		if (intro) chapterSeeds.set("bolum-01-giris.md", `${intro}${bibBlock}`);
		if (proposalSeed.literatureGap) {
			const gapText = `## Literatür Boşluğu\n\n${proposalSeed.literatureGap}`;
			chapterSeeds.set("bolum-02-literatur.md", `${gapText}${hasNumCite(proposalSeed.literatureGap) ? bibBlock : ""}`);
		}
		if (method) chapterSeeds.set("bolum-03-yontem.md", `${method}${(!intro || hasNumCite(method)) ? bibBlock : ""}`);
		if (proposalSeed.bibliographyRecords.length > 0) {
			pendingLibraryRecords.push(...proposalSeed.bibliographyRecords);
		}
	}

	let literatureImport;
	if (literatureSlug) {
		if (litPath) {
			const body = prepareChapterBody(readTextFile(litPath)).body;
			if (body) {
				const existingLit = chapterSeeds.get("bolum-02-literatur.md");
				chapterSeeds.set("bolum-02-literatur.md", existingLit ? `${existingLit}\n\n${body}` : body);
			}
		}
		const { source, records } = litLoaded ?? { source: "none", records: [] };
		if (records.length) pendingLibraryRecords.push(...records);
		literatureImport = { source, recordCount: records.length };
	}
	if (pendingLibraryRecords.length) {
		upsertRecordsToLibrary({ workspace: root, records: pendingLibraryRecords, libraryPath: input.libraryPath });
	}

	const manifest = {
		schemaVersion: THESIS_SCHEMA_VERSION, slug: norm, title: cleanOpt(input.title) ?? cleanOpt(proposalSeed?.title) ?? norm,
		date: cleanOpt(input.date) ?? new Date().toISOString().slice(0, 10), chapters: specs,
	};
	for (const k of MANIFEST_STRINGS) if (cleanOpt(input[k])) manifest[k] = input[k].trim();
	if (!manifest.degree && cleanOpt(proposalSeed?.degree)) manifest.degree = proposalSeed.degree;
	if (!manifest.ethicsStatement && cleanOpt(proposalSeed?.ethicsStatement)) manifest.ethicsStatement = proposalSeed.ethicsStatement;
	if (proposalSlug) manifest.sourceProposalSlug = proposalSlug;
	if (literatureSlug) manifest.sourceLiteratureSlug = literatureSlug;
	if (cleanOpt(input.citationStyle)) manifest.citationStyle = normalizeCitationStyle(input.citationStyle);
	if (cleanOpt(input.locale)) manifest.locale = normalizeCslLocale(input.locale);
	if (cleanOpt(input.profile)) manifest.profile = validateThesisProfile(root, input.profile);
	if (Array.isArray(input.keywordsTr) && input.keywordsTr.length) manifest.keywordsTr = input.keywordsTr;
	if (Array.isArray(input.keywordsEn) && input.keywordsEn.length) manifest.keywordsEn = input.keywordsEn;

	const manifestPath = join(dir, "tez.json");
	writeFileAtomicSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
	const chapters = specs.map((spec) => {
		const target = wsPath(root, join(dir, spec.file), "tez bölümü");
		const title = spec.title ?? fallbackTitle(spec.file);
		if (!existsSync(target.absolute) || !readTextFile(target.absolute).trim()) {
			const seed = chapterSeeds.get(spec.file);
			writeFileAtomicSync(target.absolute, seed ? `# ${title}\n\n${seed}\n` : `# ${title}\n\n<!-- Bu bölümün içeriğini buraya yazın. -->\n`);
		}
		return { file: spec.file, title, path: target.relative };
	});
	return { slug: norm, dir: toWorkspaceRelative(root, dir), manifestPath: toWorkspaceRelative(root, manifestPath), chapters, ...(literatureImport ? { literatureImport } : {}) };
}

function buildThesisMarkdown(manifest, chapters, registry, generatedAt, options = {}) {
	const style = options.citationStyle ?? "numeric";
	const locale = options.locale ?? "tr-TR";
	const institution = [manifest.university, manifest.institute, manifest.department].map(cleanOpt).filter(Boolean).join(" / ");
	const md = [`# ${manifest.title}`, "", `- **Tarih:** ${cleanOpt(manifest.date) ?? generatedAt.slice(0, 10)}`];
	for (const [label, val] of [
		["Yazar", manifest.author], ["Danışman", manifest.advisor], ["Kurum", institution], ["Derece", manifest.degree],
		["Etik Kurul Onayı", manifest.ethicsStatement], ["Çıkar Çatışması", manifest.conflictStatement], ["Yazar Katkı Oranı", manifest.authorContributions],
	]) if (cleanOpt(val)) md.push(`- **${label}:** ${val.trim()}`);
	md.push("");
	for (const [head, kwLabel, text, kws] of [
		["Özet", "Anahtar Sözcükler", manifest.abstractTr, manifest.keywordsTr],
		["Abstract", "Keywords", manifest.abstractEn, manifest.keywordsEn],
	]) {
		if (!cleanOpt(text) && !kws?.length) continue;
		md.push(`## ${head}`, "", ...(cleanOpt(text) ? [text.trim(), ""] : []), ...(kws?.length ? [`**${kwLabel}:** ${kws.join(", ")}`, ""] : []));
	}
	for (const ch of chapters) md.push(`# ${ch.title}`, "", ch.body, "");
	if (registry.sources.length) {
		if (style === "numeric") {
			md.push("## Kaynakça", "", ...registry.sources.map((r, i) => `${i + 1}. ${registry.formatItem(r)}`), "");
		} else {
			const bib = formatBibliography(registry.sources, { style, locale });
			md.push("## Kaynakça", "", ...bib.entries.map((e) => e.text), "");
		}
	}
	return `${md.join("\n").trimEnd()}\n`;
}

export function assembleThesis({ workspace, slug, libraryPath, outPath, citationStyle, locale }) {
	const root = resolveWorkspaceRoot(workspace);
	const norm = requireSlug(slug);
	const dir = thesisWorkspaceDir(root, norm);
	const manifest = readThesisManifest(root, norm);
	const rawStyle = cleanOpt(citationStyle) ?? cleanOpt(manifest.citationStyle);
	const effectiveStyle = rawStyle ? normalizeCitationStyle(rawStyle, "numeric") : "numeric";
	const effectiveLocale = normalizeCslLocale(cleanOpt(locale) ?? cleanOpt(manifest.locale));
	const libEntries = readReferenceLibrary(root, libraryPath)?.entries ?? [];
	const chapterSpecs = resolveChapterSpecs(dir, manifest);
	const sidecarPool = [
		...libEntries,
		...(cleanOpt(manifest.sourceLiteratureSlug)
			? loadLiteratureRecords(root, requireSlug(manifest.sourceLiteratureSlug)).records
			: []),
		...loadInventoryItems(wsPath(root, join("outputs", ".drafts", `${norm}-inventory.json`), "tez ön envanteri").absolute),
		...chapterSpecs.flatMap((s) => loadInventoryItems(join(dir, `${basename(s.file, ".md")}-inventory.json`))),
	];
	const registry = createGlobalSourceRegistry(sidecarPool);
	const unresolvedSet = new Set();
	const chapters = [];
	let totalSources = 0;

	for (const spec of chapterSpecs) {
		const target = wsPath(root, join(dir, spec.file), "tez bölümü");
		if (!existsSync(target.absolute)) continue;
		const { heading, body: rawBody } = prepareChapterBody(readTextFile(target.absolute));
		const { body: noBib, localSources } = rawBody ? extractLocalBibliography(rawBody) : { body: "", localSources: new Map() };
		if (!noBib) continue;

		const localToGlobal = new Map();
		for (const [n, src] of localSources.entries()) { localToGlobal.set(n, registry.register(src)); totalSources += 1; }
		let body = rewriteNumericCitations(noBib, localToGlobal, { style: effectiveStyle, locale: effectiveLocale, sources: registry.sources });
		const probe = resolveCitekeysInMarkdown(body, libEntries, { appendBibliography: false, style: "numeric", probeOnly: true });
		for (const k of probe.unresolvedCitekeys ?? []) unresolvedSet.add(k);

		const resolvedList = probe.resolvedSources ?? [];
		if (resolvedList.length) {
			const exactMap = {};
			for (const item of resolvedList) {
				const entry = item.entry ?? item;
				const gIdx = registry.register({ ...entry, fromLibrary: true });
				const key = item.citekey ?? entry.citekey;
				if (key) exactMap[key] = gIdx;
			}
			totalSources += resolvedList.length;
			body = resolveCitekeysInMarkdown(body, libEntries, {
				appendBibliography: false,
				skipSourceCitations: true,
				startingIndex: registry.sources.length + 1,
				existingCitekeyToIndex: exactMap,
				style: effectiveStyle,
				locale: effectiveLocale,
			}).markdown;
		}
		chapters.push({ file: spec.file, title: spec.title ?? heading ?? fallbackTitle(spec.file), wordCount: countWords(body), localSourceCount: localSources.size, citekeyCount: resolvedList.length, body });
	}
	if (!chapters.length) throw new ResearchError("E_THESIS_EMPTY", `Birleştirilecek dolu bölüm bulunamadı (${toWorkspaceRelative(root, dir)}).`);

	const generatedAt = new Date().toISOString();
	const outputTarget = wsPath(root, outPath ?? join("outputs", `${norm}-tez.md`), "tez çıktısı");
	const provenanceTarget = wsPath(root, join("outputs", `${norm}-tez.provenance.md`), "tez kaynak kökeni");
	const inventoryTarget = wsPath(root, join("outputs", ".drafts", `${norm}-tez-inventory.json`), "tez kaynak envanteri");
	const unresolvedCitekeys = [...unresolvedSet];
	const dedupedSources = registry.sources.length;
	const finalMarkdown = buildThesisMarkdown(manifest, chapters, registry, generatedAt, {
		citationStyle: effectiveStyle,
		locale: effectiveLocale,
	});
	const consistency = checkDocumentConsistency(finalMarkdown, {
		knownCitekeys: libEntries.length > 0 ? libEntries.map((e) => e.citekey).filter(Boolean) : undefined,
		expectedCitationCount: dedupedSources,
	});
	const prov = [
		`# Tez Kaynak Kökeni: ${manifest.title}`, "",
		`- **Slug:** ${norm}`, `- **Tarih:** ${generatedAt}`, `- **Çıktı:** ${outputTarget.relative}`,
		`- **Atıf stili:** ${effectiveStyle} (${effectiveLocale})`,
		`- **Birleştirilen bölüm:** ${chapters.length}`, `- **Toplam kaynak girdisi:** ${totalSources}`,
		`- **Tekil kaynak:** ${dedupedSources}`, `- **Tekilleştirilen kopya:** ${Math.max(0, totalSources - dedupedSources)}`,
		`- **Çözülemeyen atıf anahtarı:** ${unresolvedCitekeys.length}`, "",
		"## Birleştirilen Bölümler", "", "| Bölüm | Dosya | Sözcük | Yerel Kaynak | Kütüphane Atfı |", "| --- | --- | --- | --- | --- |",
		...chapters.map((c) => `| ${c.title} | ${c.file} | ${c.wordCount} | ${c.localSourceCount} | ${c.citekeyCount} |`), "",
		...(unresolvedCitekeys.length ? ["## Çözülemeyen Atıf Anahtarları", "", ...unresolvedCitekeys.map((k) => `- \`@${k}\``), ""] : []),
		...(dedupedSources ? ["## Kaynak Dökümü", "", ...registry.sources.map((r, i) => {
			const meta = [r.doi ? `doi:${r.doi}` : null, r.citekey ? `@${r.citekey}` : null, r.url].filter(Boolean).join(" · ");
			return `${i + 1}. ${r.title}${meta ? ` (${meta})` : ""}`;
		}), ""] : []),
	];
	const invSources = registry.sources.map((r, i) => {
		const out = {
			recordId: `R${i + 1}`, index: i + 1, citekey: r.citekey ?? `ref${i + 1}`,
			title: r.title, authors: r.authors, year: r.year, venue: r.venue,
			volume: r.volume, issue: r.issue, pages: r.pages,
			doi: r.doi, url: r.url, pmid: r.pmid, pmcid: r.pmcid, integrity: r.integrity ?? "unknown",
		};
		if (r.type) out.type = r.type;
		for (const f of OPTIONAL_PUB_FIELDS) {
			if (r[f]) out[f] = r[f];
		}
		return out;
	});
	const manifestProfile = cleanOpt(manifest.profile);
	writeFileAtomicSync(outputTarget.absolute, finalMarkdown);
	writeFileAtomicSync(provenanceTarget.absolute, `${prov.join("\n").trimEnd()}\n`);
	writeFileAtomicSync(
		inventoryTarget.absolute,
		`${JSON.stringify({ schemaVersion: THESIS_SCHEMA_VERSION, slug: norm, generatedAt, ...(manifestProfile ? { profile: manifestProfile } : {}), citationStyle: effectiveStyle, locale: effectiveLocale, sources: invSources, records: invSources }, null, 2)}\n`,
	);

	return {
		slug: norm, outputPath: outputTarget.relative, provenancePath: provenanceTarget.relative,
		inventoryPath: inventoryTarget.relative, chapterCount: chapters.length, totalSources, dedupedSources,
		unresolvedCitekeys, profile: manifestProfile, citationStyle: effectiveStyle, locale: effectiveLocale, consistency,
		chapters: chapters.map(({ body: _b, ...summary }) => summary),
	};
}
