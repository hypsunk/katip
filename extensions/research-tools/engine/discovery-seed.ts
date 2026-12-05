// `/arastir`, `/derinarastir` ve `/literatur` için ortak tohum envanter/tarama okuyucusu.
// Çakışma sonekli (`-<8hex>`) veya `-guncel` slug'larda temel slug tohumunu da bulur ve
// CSL-JSON `custom.katip` zengin erişim alanlarını korur.
import { join, normalize } from "node:path";

import {
	extractCanonicalRow,
	parseCslJson,
	readJsonFile,
	resolveWorkspacePath,
	stripSlugRunSuffix,
	type CanonicalRecord,
	type ResearchInventory,
} from "../../../scripts/lib/research/index.mjs";
import { createStatFileCache } from "../shared.js";

const INVENTORY_COUNT_CACHE = createStatFileCache<number | null>(32);
const SCRAPE_COUNT_CACHE = createStatFileCache<number | null>(32);

export interface SeedInventoryInfo {
	path: string;
	kind: "inventory" | "scrape";
	recordCount: number;
}

const SAFE_SEED_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,79}$/iu;

function sanitizeSeedSlug(raw: string | null | undefined): string {
	const trimmed = typeof raw === "string" ? raw.trim() : "";
	return SAFE_SEED_SLUG_RE.test(trimmed) ? trimmed : "";
}

function candidateSlugs(slug: string, options?: { explicitSeedSlug?: string | null; parentSlug?: string | null }): string[] {
	const cleanSlug = sanitizeSeedSlug(slug);
	const raw = [
		sanitizeSeedSlug(options?.explicitSeedSlug),
		cleanSlug,
		sanitizeSeedSlug(options?.parentSlug),
		cleanSlug ? sanitizeSeedSlug(stripSlugRunSuffix(cleanSlug)) : "",
	].filter(Boolean);
	return [...new Set(raw)];
}

/** Aynı veya temel slug için önceki envanter veya `/scrape` CSL-JSON çıktısı varsa saptar. */
export function detectSeedInventory(
	cwd: string,
	slug: string,
	options?: { explicitSeedSlug?: string | null; parentSlug?: string | null },
): SeedInventoryInfo | null {
	const slugs = candidateSlugs(slug, options);
	const candidates: Array<{ rel: string; kind: "inventory" | "scrape" }> = [];
	for (const s of slugs) {
		candidates.push({ rel: `outputs/.drafts/${s}-inventory.json`, kind: "inventory" });
		candidates.push({ rel: `outputs/${s}-scrape.json`, kind: "scrape" });
	}
	for (const candidate of candidates) {
		try {
			const resolved = resolveWorkspacePath({ workspaceRoot: cwd, target: candidate.rel, mustExist: true, label: "tohum envanteri" });
			const cache = candidate.kind === "inventory" ? INVENTORY_COUNT_CACHE : SCRAPE_COUNT_CACHE;
			const count = cache.get(resolved.absolute, () => {
				const parsed = readJsonFile(resolved.absolute) as unknown;
				const records =
					candidate.kind === "inventory"
						? (parsed && typeof parsed === "object" && !Array.isArray(parsed) && Array.isArray((parsed as { records?: unknown[] }).records)
							? (parsed as { records: unknown[] }).records
							: null)
						: (Array.isArray(parsed) ? parsed : null);
				return records ? records.length : null;
			});
			if (count !== null && count > 0) {
				return { path: resolved.relative, kind: candidate.kind, recordCount: count };
			}
		} catch {
			// Eksik, kaçışlı, symlink veya bozuk tohum dosyası yoksayılır.
		}
	}
	return null;
}

function enrichCanonicalFromKatipCustom(canonical: CanonicalRecord, rawCsl: unknown): CanonicalRecord {
	if (!rawCsl || typeof rawCsl !== "object" || Array.isArray(rawCsl)) return canonical;
	const custom = (rawCsl as { custom?: unknown }).custom;
	const katip = custom && typeof custom === "object" && !Array.isArray(custom)
		? (custom as { katip?: Record<string, unknown> }).katip
		: undefined;
	if (!katip || typeof katip !== "object") return canonical;

	const out: Record<string, unknown> = { ...(canonical as unknown as Record<string, unknown>) };
	const strArr = (v: unknown): string[] =>
		Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : [];
	const mergeUrls = (existing: unknown, incoming: unknown): string[] => [
		...new Set([...strArr(existing), ...strArr(incoming)]),
	];

	const pdfs = mergeUrls(out.pdfUrls, katip.pdfUrls);
	if (pdfs.length > 0) {
		out.pdfUrls = pdfs;
		if (!out.openAccessPdf) out.openAccessPdf = pdfs[0];
	}
	const fullTexts = mergeUrls(out.fullTextUrls, katip.fullTextUrls);
	if (fullTexts.length > 0) {
		out.fullTextUrls = fullTexts;
		if (!out.oaLandingUrl) out.oaLandingUrl = fullTexts[0];
	}
	const repos = mergeUrls(out.repositoryUrls, katip.repositoryUrls);
	if (repos.length > 0) out.repositoryUrls = repos;
	const sources = mergeUrls(out.sources, katip.sources);
	if (sources.length > 0) out.sources = sources;

	for (const key of ["arxivId", "oaStatus", "license", "preprintOfDoi", "publishedVersionDoi"] as const) {
		if (!out[key] && typeof katip[key] === "string" && (katip[key] as string).trim()) {
			out[key] = (katip[key] as string).trim();
		}
	}
	if ((!out.integrity || out.integrity === "unknown") && typeof katip.integrity === "string" && katip.integrity.trim()) {
		const rawIntegrity = katip.integrity.trim().toLowerCase();
		out.integrity = rawIntegrity === "concern" ? "expression_of_concern" : rawIntegrity;
	}
	return out as unknown as CanonicalRecord;
}

function readScrapeSeedFile(workspaceRoot: string, relPath: string): CanonicalRecord[] {
	try {
		const scrape = resolveWorkspacePath({ workspaceRoot, target: relPath, mustExist: true, label: "tarama tohumu" });
		const rawItems = readJsonFile(scrape.absolute);
		if (!Array.isArray(rawItems) || rawItems.length === 0) return [];
		const parsed = parseCslJson(rawItems);
		return parsed.map((record, idx) =>
			enrichCanonicalFromKatipCustom(extractCanonicalRow(record, "scrape_seed"), rawItems[idx]),
		);
	} catch {
		return [];
	}
}

function readInventorySeedFile(workspaceRoot: string, target: string): CanonicalRecord[] {
	try {
		const resolved = resolveWorkspacePath({ workspaceRoot, target, mustExist: true, label: "tohum envanteri" });
		const inventory = readJsonFile(resolved.absolute) as ResearchInventory;
		return Array.isArray(inventory?.records) && inventory.records.length > 0 ? inventory.records : [];
	} catch {
		return [];
	}
}

/**
 * Yönetilen koşularda (`derinarastir`/`literatur`) hem envanter hem `-scrape.json`,
 * hızlı taramada (`/arastir`, `managed: false`) eşleşen `-scrape.json` tohumunu okur.
 */
export function readDiscoverySeed(
	workspaceRoot: string,
	slug: string,
	inventoryPath: string,
	options: { managed?: boolean; explicitSeedSlug?: string | null; parentSlug?: string | null } = {},
): CanonicalRecord[] {
	const slugs = candidateSlugs(slug, options);
	const managed = options.managed !== false;
	const explicit = sanitizeSeedSlug(options.explicitSeedSlug);
	const triedInv = new Set<string>();
	const tryInv = (target: string): CanonicalRecord[] => {
		const normKey = normalize(target).replace(/\\/gu, "/");
		if (triedInv.has(normKey)) return [];
		triedInv.add(normKey);
		return readInventorySeedFile(workspaceRoot, target);
	};
	const trySlug = (s: string): CanonicalRecord[] => {
		if (managed) {
			const inv = tryInv(join("outputs", ".drafts", `${s}-inventory.json`));
			if (inv.length > 0) return inv;
		}
		return readScrapeSeedFile(workspaceRoot, join("outputs", `${s}-scrape.json`));
	};

	if (explicit) {
		const fromExplicit = trySlug(explicit);
		if (fromExplicit.length > 0) return fromExplicit;
	}
	if (managed && inventoryPath) {
		const fromDirect = tryInv(inventoryPath);
		if (fromDirect.length > 0) return fromDirect;
	}
	for (const s of slugs) {
		if (s === explicit) continue;
		const records = trySlug(s);
		if (records.length > 0) return records;
	}
	return [];
}
