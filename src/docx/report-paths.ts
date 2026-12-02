import { existsSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";

import { resolveQuickScanPaths } from "./quick-scan-adapter.js";
import type { DocxWorkspacePaths } from "./types.js";

export interface ResolveDocxReportPathOptions {
	reportPath?: string | null;
	preferThesis?: boolean;
}

const HELPER_SUFFIX_RE = /-(?:guncel(?:-\d+)?|tez|oneri|comparison|hizli(?:-\d+)?|scrape(?:-\d+)?)$/iu;
const SAFE_DOCX_SLUG_RE = /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,127}$/u;

function isInsideDir(baseDir: string, candidatePath: string): boolean {
	const rel = relative(resolve(baseDir), resolve(candidatePath));
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** DOCX slug parametresini path traversal ve geçersiz yol karakterlerine karşı doğrular. */
export function assertSafeDocxSlug(slug: string): string {
	const trimmed = slug.trim();
	if (
		!trimmed
		|| trimmed.includes("/")
		|| trimmed.includes("\\")
		|| trimmed.includes("..")
		|| trimmed.includes("\0")
		|| !SAFE_DOCX_SLUG_RE.test(trimmed)
	) {
		throw new Error(`Geçersiz DOCX çalışma adı (slug): "${slug}". Yol ayırıcı (/ veya \\) ve ".." kullanılamaz.`);
	}
	return trimmed;
}

function firstExisting(candidates: string[]): string {
	const unique = [...new Set(candidates)];
	return unique.find((p) => existsSync(p)) ?? unique[0]!;
}

/** Verilen slug için aday Markdown rapor yollarını tek ortak öncelik sırasıyla döndürür. */
export function getDocxReportCandidates(slug: string, options: { preferThesis?: boolean } = {}): string[] {
	const trimmed = slug.trim();
	if (!trimmed) return [];
	const safe = assertSafeDocxSlug(trimmed);
	if (options.preferThesis) {
		return [
			`outputs/${safe}-tez.md`,
			`outputs/${safe}.md`,
			`outputs/${safe}-guncel.md`,
			`papers/${safe}.md`,
			`outputs/${safe}-hizli.md`,
			`outputs/${safe}-oneri.md`,
			`outputs/${safe}-comparison.md`,
			`outputs/${safe}-scrape.md`,
		];
	}
	return [
		`outputs/${safe}.md`,
		`outputs/${safe}-guncel.md`,
		`outputs/${safe}-tez.md`,
		`papers/${safe}.md`,
		`outputs/${safe}-hizli.md`,
		`outputs/${safe}-oneri.md`,
		`outputs/${safe}-comparison.md`,
		`outputs/${safe}-scrape.md`,
	];
}

/** Rapor yolunu çözer; bulunamazsa null döndürür. */
export function tryResolveDocxReportPath(
	workspaceRoot: string,
	slug: string,
	options: ResolveDocxReportPathOptions = {},
): string | null {
	const root = resolve(workspaceRoot);
	const explicit = options.reportPath?.trim();
	if (explicit) {
		return isAbsolute(explicit) ? explicit : resolve(root, explicit);
	}
	const candidates = getDocxReportCandidates(slug, options);
	for (const rel of candidates) {
		const abs = resolve(root, rel);
		if (!isInsideDir(root, abs)) {
			throw new Error(`DOCX rapor yolu çalışma alanı dışına çıkamaz: ${rel}`);
		}
		if (existsSync(abs)) return abs;
	}
	return null;
}

/** Rapor yolunu tek ortak öncelik sırasıyla çözer; bulunamazsa açıklayıcı hata fırlatır. */
export function resolveDocxReportPath(
	workspaceRoot: string,
	slug: string,
	options: ResolveDocxReportPathOptions = {},
): string {
	const found = tryResolveDocxReportPath(workspaceRoot, slug, options);
	if (found) return found;
	const candidates = getDocxReportCandidates(slug, options);
	throw new Error(
		`KATIP final markdown bulunamadı (slug: ${slug}). Denenen yollar: ${candidates.join(", ")}. Farklı bir dosya için --rapor <yol> kullanın.`,
	);
}

/** Rapor dosyası ve eşlik eden provenance/verification/inventory yollarını çözer. */
export function resolveWorkspaceDocxArtifacts(
	workspaceRoot: string,
	slug: string,
	options: ResolveDocxReportPathOptions = {},
): DocxWorkspacePaths {
	const root = resolve(workspaceRoot);
	const final = resolveDocxReportPath(root, slug, options);
	const quickPaths = resolveQuickScanPaths(root, slug, final);
	if (quickPaths) return quickPaths;
	const dir = dirname(final);
	const stem = basename(final, extname(final));
	const baseStem = stem.replace(HELPER_SUFFIX_RE, "");
	const baseSlug = slug.replace(HELPER_SUFFIX_RE, "");
	const drafts = join(root, "outputs", ".drafts");
	return {
		final,
		provenance: firstExisting([
			join(dir, `${stem}.provenance.md`),
			join(root, `outputs/${slug}.provenance.md`),
			...(baseStem && baseStem !== stem ? [join(dir, `${baseStem}.provenance.md`)] : []),
			...(baseSlug && baseSlug !== slug ? [join(root, `outputs/${baseSlug}.provenance.md`)] : []),
		]),
		verification: firstExisting([
			join(dir, `${stem}-verification.md`),
			join(root, `outputs/${slug}-verification.md`),
			...(baseStem && baseStem !== stem ? [join(dir, `${baseStem}-verification.md`)] : []),
			...(baseSlug && baseSlug !== slug ? [join(root, `outputs/${baseSlug}-verification.md`)] : []),
		]),
		inventory: firstExisting(
			[
				`${stem}-inventory.json`,
				`${slug}-tez-inventory.json`,
				`${slug}-inventory.json`,
				...(baseStem && baseStem !== stem ? [`${baseStem}-inventory.json`] : []),
				...(baseSlug && baseSlug !== slug ? [`${baseSlug}-inventory.json`] : []),
			].map((f) => join(drafts, f)),
		),
	};
}
