import { existsSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";

import { foldTurkish } from "../../scripts/lib/research/identity.mjs";
import { normalizeIntegrityStatus } from "../../scripts/lib/research/inventory-biblio.mjs";
import type { DocxMetadata, DocxSection, DocxSource, DocxWorkspacePaths } from "./types.js";

const QUICK_SCAN_SUFFIX_RE = /-h[iİıI]zl[iİıI](?:-\d+)?$/iu;
const QUICK_SCAN_HEADER_RE = /^#\s+H[iİıI]zl[iİıI]\s+Kaynak\s+Taramas[iİıI]\s*:/imu;
const BIB_TITLE_RE = /^kaynak(?:ça|ca|lar)$/iu;

const INTEGRITY_MAP = new Map<string, string>([
	["dogrulandi", "clean"], ["clean", "clean"], ["verified", "clean"],
	["geri_cekilmis", "retracted"], ["retracted", "retracted"],
	["yayin_ici_uyari", "expression_of_concern"], ["expression_of_concern", "expression_of_concern"], ["concern", "expression_of_concern"],
	["duzeltilmis", "corrected"], ["corrected", "corrected"],
	["yeniden_gecerli", "reinstated"], ["reinstated", "reinstated"],
	["bulunamadi", "not_found"], ["not_found", "not_found"],
	["ustveri_uyusmazligi", "metadata_mismatch"], ["metadata_mismatch", "metadata_mismatch"],
	["dogrulama_hatasi", "error"], ["error", "error"],
	["beklemede", "pending"], ["pending", "pending"],
	["unverified", "unknown"], ["unchecked", "unknown"],
	["denetlenmedi", "unknown"], ["unknown", "unknown"],
]);

interface QuickScanInventoryRecord {
	recordId?: unknown; title?: unknown; authors?: unknown; year?: unknown; venue?: unknown;
	doi?: unknown; doiUrl?: unknown; arxivId?: unknown; pmid?: unknown; url?: unknown;
	integrity?: unknown; sources?: unknown;
}

interface TableRowHint {
	title: string; year: number | null; venue: string | null; channel: string | null;
	doi: string | null; pmid: string | null; arxivId: string | null; url: string | null;
}

const firstExisting = (candidates: string[]): string => {
	const unique = [...new Set(candidates)];
	return unique.find((p) => existsSync(p)) ?? unique[0];
};
const normTitle = (raw: string): string => foldTurkish(raw).replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/gu, " ").trim();
const normUrl = (raw: string): string => raw.trim().replace(/\/+$/u, "").toLowerCase();
const nonEmptyStr = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/** `-hizli` veya `-hizli-N` sonekini kaldırır. */
export const stripQuickScanSuffix = (name: string): string => name.replace(QUICK_SCAN_SUFFIX_RE, "");

/** Dosya yolu veya `# Hızlı Kaynak Taraması:` başlığına göre hızlı tarama raporunu tanır. */
export const isQuickScanReport = (filePath: string, markdownRaw: string): boolean =>
	QUICK_SCAN_SUFFIX_RE.test(basename(filePath, extname(filePath))) || QUICK_SCAN_HEADER_RE.test(markdownRaw);

/** Hızlı tarama raporu için `-hizli` sonekini temizleyerek yan dosya yollarını çözer. */
export function resolveQuickScanPaths(workspaceRoot: string, slug: string, finalPath: string): DocxWorkspacePaths | null {
	const stem = basename(finalPath, extname(finalPath));
	if (!QUICK_SCAN_SUFFIX_RE.test(stem) && !QUICK_SCAN_SUFFIX_RE.test(slug)) return null;
	const dir = dirname(finalPath), drafts = join(workspaceRoot, "outputs", ".drafts");
	const baseStem = stripQuickScanSuffix(stem), baseSlug = stripQuickScanSuffix(slug);
	return {
		final: finalPath,
		provenance: firstExisting([
			join(dir, `${stem}.provenance.md`), join(workspaceRoot, `outputs/${baseStem}-hizli.provenance.md`),
			join(workspaceRoot, `outputs/${slug}.provenance.md`), join(workspaceRoot, `outputs/${baseSlug}-hizli.provenance.md`),
			join(workspaceRoot, `outputs/${baseSlug}.provenance.md`),
		]),
		verification: firstExisting([
			join(dir, `${stem}-verification.md`), join(workspaceRoot, `outputs/${baseStem}-verification.md`),
			join(workspaceRoot, `outputs/${slug}-verification.md`), join(workspaceRoot, `outputs/${baseSlug}-verification.md`),
		]),
		inventory: firstExisting([
			`${stem}-inventory.json`, `${baseStem}-inventory.json`, `${slug}-inventory.json`,
			`${baseSlug}-inventory.json`, `${baseSlug}-tez-inventory.json`,
		].map((f) => join(drafts, f))),
	};
}

function extractResultTableHints(sections: DocxSection[]): Map<number, TableRowHint> {
	const hints = new Map<number, TableRowHint>();
	const table = sections.find((s) => /^sonuc listesi/u.test(foldTurkish(s.title.trim())))?.blocks.find((b) => b.type === "table");
	if (!table || table.type !== "table") return hints;
	for (const row of table.rows) {
		const numMatch = /^(\d+)\b/u.exec((row[0] ?? "").trim());
		if (!numMatch) continue;
		const idCol = row[5] ?? "", venueVal = (row[3] ?? "").trim(), chanVal = (row[4] ?? "").trim();
		hints.set(Number.parseInt(numMatch[1], 10), {
			title: (row[1] ?? "").replace(/\\\|/gu, "|").trim(),
			year: /^\d{4}$/u.test((row[2] ?? "").trim()) ? Number.parseInt(row[2].trim(), 10) : null,
			venue: venueVal && venueVal !== "—" ? venueVal.replace(/\\\|/gu, "|") : null,
			channel: chanVal && chanVal !== "—" ? chanVal : null,
			doi: /(?:doi\.org\/|doi:\s*)(10\.[^\s)\]]+)/iu.exec(idCol)?.[1] ?? null,
			pmid: /(?:pubmed\.ncbi\.nlm\.nih\.gov\/|PMID:)(\d+)/iu.exec(idCol)?.[1] ?? null,
			arxivId: /(?:arxiv\.org\/(?:abs|pdf|html)\/|arXiv:)([^\s)\]]+)/iu.exec(idCol)?.[1] ?? null,
			url: /https?:\/\/[^\s)\]]+/iu.exec(idCol)?.[0] ?? null,
		});
	}
	return hints;
}

function splitQuickScanAuthor(rest: string): { authors: string[]; afterAuthor: string } {
	const unknown = /^Yazar b[iİıI]l[iİıI]nm[iİıI]yor\.\s+(.+)$/iu.exec(rest);
	if (unknown) return { authors: [], afterAuthor: unknown[1] };
	const etAl = /^(.+?\bve ark\.)\s+(.+)$/iu.exec(rest);
	if (etAl) return { authors: [etAl[1].trim()], afterAuthor: etAl[2] };
	const commaInit = /^([^.]+,\s*(?:[\p{L}]{1,2}(?:-[\p{L}]{1,2})?\.\s*)+)(.+)$/u.exec(rest);
	if (commaInit) return { authors: [commaInit[1].trim()], afterAuthor: commaInit[2] };
	const leadInit = /^((?:[\p{L}]\.\s*){1,3}[\p{L}\p{M}'-]{2,}\.)\s+(.+)$/u.exec(rest);
	if (leadInit) return { authors: [leadInit[1].replace(/\.$/u, "").trim()], afterAuthor: leadInit[2] };
	const general = /^(.*?(?:[\p{L}\p{N}]{2,}|\s[\p{L}]))(?<!\b(?:Dr|Prof|Doç))\.\s+(.+)$/u.exec(rest);
	return general ? { authors: [general[1].trim()], afterAuthor: general[2] } : { authors: [], afterAuthor: rest };
}

function parseLinkFields(link: string | null): { url: string | null; doi: string | null; pmid: string | null; arxivId: string | null } {
	if (!link || /^URL yok$/iu.test(link)) return { url: null, doi: null, pmid: null, arxivId: null };
	return {
		url: link,
		doi: /^https?:\/\/(?:dx\.)?doi\.org\/(10\.\S+)$/iu.exec(link)?.[1] ?? null,
		pmid: /^https?:\/\/pubmed\.ncbi\.nlm\.nih\.gov\/(\d+)\/?$/iu.exec(link)?.[1] ?? null,
		arxivId: /^https?:\/\/(?:export\.)?arxiv\.org\/(?:abs|pdf|html)\/([^\s?#]+?)(?:\.pdf)?$/iu.exec(link)?.[1] ?? null,
	};
}

function parseQuickScanBibLine(rawItem: string, idx: number, hint?: TableRowHint): DocxSource {
	let text = rawItem.trim().replace(/^\d+\.\s+/u, "");
	const intMatch = /\s*\(bütünlük:\s*([^)]+)\)\s*$/iu.exec(text);
	const rawFolded = intMatch ? foldTurkish(intMatch[1].trim()) : "unknown";
	const normInt = normalizeIntegrityStatus(rawFolded) ?? rawFolded;
	const integrity = INTEGRITY_MAP.get(normInt) ?? normInt;
	if (intMatch) text = text.slice(0, intMatch.index).trim();

	const urlMatch = /\s+(https?:\/\/\S+|URL yok)\s*$/iu.exec(text);
	const ids = parseLinkFields(urlMatch ? urlMatch[1].trim() : null);
	if (urlMatch) text = text.slice(0, urlMatch.index).trim();

	let year: number | null = hint?.year ?? null, hasVenue = false;
	const venueYear = /,\s*(\d{4})\.?$/u.exec(text);
	const dotYear = !venueYear ? /\.\s*(\d{4})\.?$/u.exec(text) : null;
	if (venueYear) { year = Number.parseInt(venueYear[1], 10); text = text.slice(0, venueYear.index).trim(); hasVenue = true; }
	else if (dotYear) { year = Number.parseInt(dotYear[1], 10); text = text.slice(0, dotYear.index + 1).trim(); }
	else if (/,\s*$/u.test(text)) { text = text.replace(/,\s*$/u, "").trim(); hasVenue = true; }

	const { authors, afterAuthor } = splitQuickScanAuthor(text);
	const dotIdx = afterAuthor.indexOf(". ");
	let title = afterAuthor.replace(/\.+$/u, "").trim(), venue: string | null = hint?.venue ?? null;
	if (hasVenue) {
		if (hint?.title && normTitle(afterAuthor).startsWith(normTitle(hint.title))) title = hint.title;
		else if (dotIdx !== -1) title = afterAuthor.slice(0, dotIdx).replace(/\.+$/u, "").trim();
		if (!venue && dotIdx !== -1) venue = afterAuthor.slice(dotIdx + 2).trim() || null;
	} else if (hint?.title) title = hint.title;

	return {
		index: idx + 1, id: `R${idx + 1}`, citekey: `ref${idx + 1}`, title, authors, year, venue,
		doi: ids.doi ?? hint?.doi ?? null, arxivId: ids.arxivId ?? hint?.arxivId ?? null,
		pmid: ids.pmid ?? hint?.pmid ?? null, url: ids.url ?? hint?.url ?? null,
		integrity, channel: hint?.channel ?? null,
	};
}

interface QuickScanInventoryIndex {
	byDoi: Map<string, QuickScanInventoryRecord>;
	byPmid: Map<unknown, QuickScanInventoryRecord>;
	byArxiv: Map<string, QuickScanInventoryRecord>;
	byUrl: Map<string, QuickScanInventoryRecord>;
	byTitle: Map<string, QuickScanInventoryRecord[]>;
}

function buildInventoryIndex(records: QuickScanInventoryRecord[]): QuickScanInventoryIndex {
	const byDoi = new Map<string, QuickScanInventoryRecord>();
	const byPmid = new Map<unknown, QuickScanInventoryRecord>();
	const byArxiv = new Map<string, QuickScanInventoryRecord>();
	const byUrl = new Map<string, QuickScanInventoryRecord>();
	const byTitle = new Map<string, QuickScanInventoryRecord[]>();
	for (const r of records) {
		if (typeof r.doi === "string") {
			const k = r.doi.toLowerCase();
			if (k && !byDoi.has(k)) byDoi.set(k, r);
		}
		if (r.pmid && !byPmid.has(r.pmid)) byPmid.set(r.pmid, r);
		if (typeof r.arxivId === "string") {
			const k = r.arxivId.toLowerCase();
			if (k && !byArxiv.has(k)) byArxiv.set(k, r);
		}
		if (typeof r.doiUrl === "string") {
			const k = normUrl(r.doiUrl);
			if (k && !byUrl.has(k)) byUrl.set(k, r);
		}
		if (typeof r.url === "string") {
			const k = normUrl(r.url);
			if (k && !byUrl.has(k)) byUrl.set(k, r);
		}
		if (typeof r.title === "string") {
			const k = normTitle(r.title);
			if (k) {
				const bucket = byTitle.get(k);
				if (bucket) bucket.push(r);
				else byTitle.set(k, [r]);
			}
		}
	}
	return { byDoi, byPmid, byArxiv, byUrl, byTitle };
}

function findInventoryMatchIndexed(src: DocxSource, index: QuickScanInventoryIndex): QuickScanInventoryRecord | undefined {
	if (src.doi) {
		const hit = index.byDoi.get(src.doi.toLowerCase());
		if (hit) return hit;
	}
	if (src.pmid) {
		const hit = index.byPmid.get(src.pmid);
		if (hit) return hit;
	}
	if (src.arxivId) {
		const hit = index.byArxiv.get(src.arxivId.toLowerCase());
		if (hit) return hit;
	}
	if (src.url) {
		const hit = index.byUrl.get(normUrl(src.url));
		if (hit) return hit;
	}
	const key = normTitle(src.title);
	if (!key) return undefined;
	const bucket = index.byTitle.get(key);
	if (!bucket) return undefined;
	for (const r of bucket) {
		if (src.year === null || r.year === src.year) return r;
	}
	return undefined;
}

/** Hızlı tarama `## Kaynakça` girdilerini ayrıştırır ve envanterdeki tüm elenmemiş kayıtları yığmaz. */
export function parseQuickScanSources(sections: DocxSection[], inventoryRecords?: unknown): DocxSource[] {
	const bibSec = sections.find((s) => BIB_TITLE_RE.test(s.title.trim()));
	const listBlock = bibSec?.blocks.find((b) => b.type === "list" && b.ordered) ?? bibSec?.blocks.find((b) => b.type === "list");
	if (!listBlock || listBlock.type !== "list") return [];
	const hints = extractResultTableHints(sections);
	const recs = Array.isArray(inventoryRecords) ? (inventoryRecords as QuickScanInventoryRecord[]) : [];
	const index = recs.length > 0 ? buildInventoryIndex(recs) : null;
	return listBlock.items.map((item, idx) => {
		const parsed = parseQuickScanBibLine(item, idx, hints.get(idx + 1));
		const rec = index ? findInventoryMatchIndexed(parsed, index) : undefined;
		if (!rec) return parsed;
		const authors = Array.isArray(rec.authors) ? rec.authors.filter((a): a is string => typeof a === "string" && a.trim().length > 0) : [];
		return {
			...parsed,
			id: nonEmptyStr(rec.recordId) ?? parsed.id, title: nonEmptyStr(rec.title) ?? parsed.title,
			authors: authors.length > 0 ? authors : parsed.authors, year: typeof rec.year === "number" ? rec.year : parsed.year,
			venue: nonEmptyStr(rec.venue) ?? parsed.venue, doi: nonEmptyStr(rec.doi) ?? parsed.doi,
			arxivId: nonEmptyStr(rec.arxivId) ?? parsed.arxivId, pmid: nonEmptyStr(rec.pmid) ?? parsed.pmid,
			url: nonEmptyStr(rec.doiUrl) ?? nonEmptyStr(rec.url) ?? parsed.url,
			integrity: nonEmptyStr(rec.integrity) ?? parsed.integrity,
			channel: Array.isArray(rec.sources) && rec.sources.length > 0 ? rec.sources.filter((s): s is string => typeof s === "string").join(", ") : parsed.channel,
		};
	});
}

/** `-verification.md` yoksa `provenanceRaw` içindeki `Verification:` durumunu sentezler. */
export function synthesizeQuickScanVerification(provenanceRaw: string | null): string | null {
	if (!provenanceRaw) return null;
	const verMatch = /^(?:[-*]\s*)?(?:\*\*)?Verification(?:\*\*)?:\s*(?:\*\*)?([^\n*]+?)(?:\*\*)?\s*$/imu.exec(provenanceRaw);
	if (!verMatch) return null;
	const lines = ["# Doğrulama Özeti (Hızlı Tarama)", "", `Motor hükmü: **${verMatch[1].trim()}**`];
	const foundMatch = /^(?:[-*]\s*)?(?:\*\*)?Bulunan\s*\/\s*e[şs][iİıI][ğg][iİıI]\s+ge[çc]en(?:\*\*)?:\s*(.+)$/imu.exec(provenanceRaw);
	if (foundMatch) lines.push("", `- Kaynak: ${foundMatch[1].trim()}`);
	const notesMatch = /^(?:[-*]\s*)?(?:\*\*)?Doğrulama notları(?:\*\*)?:\s*(.+)$/imu.exec(provenanceRaw);
	if (notesMatch) {
		const notes = notesMatch[1].split("|").map((n) => n.trim()).filter(Boolean);
		if (notes.length > 0) lines.push("", "## Notlar", ...notes.map((n) => `- ${n}`));
	}
	return `${lines.join("\n")}\n`;
}

/** Hızlı tarama raporu için eksik iş akışı/profil/konu üstverisini tamamlar. */
export function applyQuickScanMetadata(metadata: DocxMetadata): void {
	if (!metadata.isAkisi) metadata.isAkisi = "arastir";
	if (!metadata.profil) metadata.profil = "hizli";
	if (!metadata.konu && metadata["araştırma sorusu"]) metadata.konu = metadata["araştırma sorusu"];
}

/** `(#1, #2)` hızlı tarama atıf işaretçilerini `[1, 2]` biçimine normalleştirir. */
export function rewriteQuickScanCitations(maskedText: string): string {
	return maskedText.replace(
		/\(\s*((?:çel[iİıI]şk[iİıI]\s*:\s*)?#\d+(?:\s*[,;]\s*(?:çel[iİıI]şk[iİıI]\s*:\s*)?#\d+)*)\s*\)/giu,
		(_, inner: string) => `[${inner.replace(/#/gu, "")}]`,
	);
}
