// `/arastir`, `/derinarastir` ve `/literatur` için ortak tohum envanter/tarama okuyucusu.
// Çakışma sonekli (`-<8hex>`) veya `-guncel` slug'larda temel slug tohumunu da bulur ve
// CSL-JSON `custom.katip` zengin erişim alanlarını korur.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import {
	extractCanonicalRow,
	parseCslJson,
	readJsonFile,
	resolveWorkspacePath,
	stripSlugRunSuffix,
	type CanonicalRecord,
	type ResearchInventory,
} from "../../../scripts/lib/research/index.mjs";

export interface SeedInventoryInfo {
	path: string;
	kind: "inventory" | "scrape";
	recordCount: number;
}

function candidateSlugs(slug: string, options?: { explicitSeedSlug?: string | null; parentSlug?: string | null }): string[] {
	const raw = [
		options?.explicitSeedSlug?.trim() || "",
		slug.trim(),
		options?.parentSlug?.trim() || "",
		stripSlugRunSuffix(slug),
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
		const abs = resolve(cwd, candidate.rel);
		if (!existsSync(abs)) continue;
		try {
			const parsed = JSON.parse(readFileSync(abs, "utf8")) as unknown;
			const records =
				candidate.kind === "inventory"
					? (parsed && typeof parsed === "object" && !Array.isArray(parsed) && Array.isArray((parsed as { records?: unknown[] }).records)
						? (parsed as { records: unknown[] }).records
						: null)
					: (Array.isArray(parsed) ? parsed : null);
			if (records && records.length > 0) {
				return { path: candidate.rel, kind: candidate.kind, recordCount: records.length };
			}
		} catch {
			// Bozuk veya yarım tohum dosyası yoksayılır.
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
	if (pdfs.length > 0) out.pdfUrls = pdfs;
	const fullTexts = mergeUrls(out.fullTextUrls, katip.fullTextUrls);
	if (fullTexts.length > 0) out.fullTextUrls = fullTexts;
	const repos = mergeUrls(out.repositoryUrls, katip.repositoryUrls);
	if (repos.length > 0) out.repositoryUrls = repos;
	const sources = mergeUrls(out.sources, katip.sources);
	if (sources.length > 0) out.sources = sources;

	for (const key of ["arxivId", "oaStatus", "license", "preprintOfDoi", "publishedVersionDoi", "integrity"] as const) {
		if (!out[key] && typeof katip[key] === "string" && (katip[key] as string).trim()) {
			out[key] = (katip[key] as string).trim();
		}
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

	if (managed) {
		const invPaths = [
			inventoryPath,
			...slugs.map((s) => resolve(workspaceRoot, "outputs", ".drafts", `${s}-inventory.json`)),
		];
		for (const absPath of [...new Set(invPaths)]) {
			if (!existsSync(absPath)) continue;
			try {
				const inventory = readJsonFile(absPath) as ResearchInventory;
				if (Array.isArray(inventory?.records) && inventory.records.length > 0) {
					return inventory.records;
				}
			} catch {
				// Bozuk tohum dosyası yeni keşfi durdurmaz.
			}
		}
	}

	for (const s of slugs) {
		const records = readScrapeSeedFile(workspaceRoot, join("outputs", `${s}-scrape.json`));
		if (records.length > 0) return records;
	}
	return [];
}
