import { isAbsolute, join, relative, resolve } from "node:path";

import {
	formatBibliography,
	normalizeCitationStyle,
	normalizeCslLocale,
} from "../../scripts/lib/research/csl-formatter.mjs";
import { parseKatipWorkspace } from "./parser.js";
import { assertSafeDocxSlug } from "./report-paths.js";
import {
	checkDergiparkRuntime,
	exportDergiparkDocx,
	type DergiparkRuntimeStatus,
} from "./plugins/dergipark/index.js";
import { exportYokTezDocx } from "./plugins/yok-tez/index.js";
import { exportKaeuDocx } from "./plugins/yok-tez/kaeu.js";
import { loadDocxProfile } from "./profiles.js";
import type {
	DocxEngineStatus,
	DocxExportFormat,
	DocxExportRunResult,
	DocxIr,
	DocxPluginExportResult,
	DocxPluginId,
	ExportLiteraturDocxOptions,
} from "./types.js";

export type { ExportLiteraturDocxOptions } from "./types.js";

export interface DetectDocxEnginesResult {
	kaeu: DocxEngineStatus;
	yokTez: DocxEngineStatus;
	dergipark: DergiparkRuntimeStatus;
}

/**
 * Tüm DOCX dışa aktarma motorlarının (KAEÜ Tez Node `docx`, YÖK Tez Node `docx` ve
 * DergiPark Python + matplotlib) çalışma zamanı durumunu döndürür.
 */
export function detectDocxEngines(appRoot: string): DetectDocxEnginesResult {
	const kaeu: DocxEngineStatus = {
		docxJsAvailable: true,
		activeEngine: "docx-js",
	};
	const yokTez: DocxEngineStatus = {
		docxJsAvailable: true,
		activeEngine: "docx-js",
	};
	const dergipark = checkDergiparkRuntime(appRoot);
	return { kaeu, yokTez, dergipark };
}

function resolveRunFormat(formats: DocxPluginId[]): DocxExportFormat {
	const hasKaeu = formats.includes("kaeu");
	const hasYok = formats.includes("yok-tez");
	const hasDergi = formats.includes("dergipark");
	if (hasKaeu && hasYok && hasDergi) return "all";
	if (hasYok && hasDergi) return "both";
	if (hasKaeu && (hasYok || hasDergi)) return "all";
	if (hasKaeu) return "kaeu";
	if (hasYok) return "yok-tez";
	if (hasDergi) return "dergipark";
	return "off";
}

function buildFormattedBibliography(
	sources: DocxIr["sources"],
	style: string,
	locale: string,
): DocxIr["formattedBibliography"] {
	if (sources.length === 0) return undefined;
	const formatted = formatBibliography(sources, { style, locale });
	const sourceById = new Map(sources.map((s) => [s.citekey || s.id, s]));
	return formatted.entries.map((entry) => ({
		index: entry.index,
		citekey: sourceById.get(entry.id)?.citekey ?? entry.id,
		text: entry.text,
	}));
}

/**
 * KATIP çalışma alanındaki literatür/araştırma çıktısını seçilen DOCX eklentileriyle
 * (`kaeu`, `yok-tez` ve/veya `dergipark`) dışa aktarır. Her eklenti kendi çıktı dosyasını üretir.
 */
export async function exportLiteraturDocx(
	options: ExportLiteraturDocxOptions,
): Promise<DocxExportRunResult> {
	const workspaceRoot = resolve(options.workspace);
	const format = resolveRunFormat(options.formats);

	if (options.formats.length === 0) {
		return {
			slug: options.slug ?? "",
			format: "off",
			results: [],
			errors: [],
			ok: true,
		};
	}

	const ir = parseKatipWorkspace({
		workspace: workspaceRoot,
		slug: options.slug,
		reportPath: options.reportPath,
	});
	if (options.thesisMode) ir.thesisMode = true;
	if (options.integrityReport) {
		ir.integrityReport = options.integrityReport;
		const items = Array.isArray(options.integrityReport.results) ? options.integrityReport.results : [];
		if (items.length > 0) {
			const byDoi = new Map<string, string>();
			const byKey = new Map<string, string>();
			const byUrl = new Map<string, string>();
			const byTitle = new Map<string, string>();
			const mapStatus = (item: { status?: string; integrity?: string }): string | undefined => {
				const raw = (item.integrity ?? item.status ?? "").trim().toLowerCase();
				if (!raw) return undefined;
				if (raw === "verified" || raw === "ok" || raw === "clean") return "clean";
				if (raw === "unverified") return "unknown";
				return raw;
			};
			for (const entry of items) {
				const st = mapStatus(entry);
				if (!st) continue;
				if (entry.doi) byDoi.set(entry.doi.trim().toLowerCase().replace(/^https?:\/\/(?:dx\.)?doi\.org\//iu, ""), st);
				if (entry.citekey) byKey.set(entry.citekey.trim().toLowerCase(), st);
				if (entry.url) byUrl.set(entry.url.trim().toLowerCase(), st);
				if (entry.title) byTitle.set(entry.title.trim().toLowerCase(), st);
			}
			for (const src of ir.sources) {
				const normDoi = src.doi?.trim().toLowerCase().replace(/^https?:\/\/(?:dx\.)?doi\.org\//iu, "");
				const hit =
					(normDoi ? byDoi.get(normDoi) : undefined) ??
					(src.citekey ? byKey.get(src.citekey.trim().toLowerCase()) : undefined) ??
					(src.url ? byUrl.get(src.url.trim().toLowerCase()) : undefined) ??
					(src.title ? byTitle.get(src.title.trim().toLowerCase()) : undefined);
				if (hit) src.integrity = hit;
			}
		}
	}

	const loadedProfile = loadDocxProfile({
		profile: options.profile,
		appRoot: options.appRoot,
		workspace: workspaceRoot,
	});
	const citationStyle = normalizeCitationStyle(
		options.citationStyle ?? loadedProfile.citationStyle ?? "apa",
	);
	const locale = normalizeCslLocale(options.locale ?? "tr-TR");

	ir.citationStyle = citationStyle;
	ir.locale = locale;
	const defaultBib = buildFormattedBibliography(ir.sources, citationStyle, locale);
	if (defaultBib) {
		ir.formattedBibliography = defaultBib;
	}

	const targetOutDir = options.outDir
		? resolve(workspaceRoot, options.outDir)
		: join(workspaceRoot, "outputs");
	const safeSlug = assertSafeDocxSlug(ir.slug);
	const resolveSafeOutputPath = (fileName: string): string => {
		const candidate = resolve(targetOutDir, fileName);
		const rel = relative(targetOutDir, candidate);
		if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
			throw new Error(`DOCX çıktı yolu hedef dizin dışına çıkamaz: ${fileName}`);
		}
		return candidate;
	};

	const results: DocxPluginExportResult[] = [];
	const errors: Array<{ pluginId: DocxPluginId; error: string }> = [];

	for (const pluginId of options.formats) {
		try {
			if (pluginId === "kaeu") {
				const kaeuProfile = loadDocxProfile({
					profile: "kaeu",
					appRoot: options.appRoot,
					workspace: workspaceRoot,
				});
				const kaeuStyle = normalizeCitationStyle(
					options.citationStyle ?? kaeuProfile.citationStyle ?? "vancouver",
				);
				const kaeuBib = buildFormattedBibliography(ir.sources, kaeuStyle, locale);
				const kaeuIr: DocxIr = {
					...ir,
					citationStyle: kaeuStyle,
					locale,
					...(kaeuBib ? { formattedBibliography: kaeuBib } : {}),
				};
				const outPath = resolveSafeOutputPath(`${safeSlug}-kaeu.docx`);
				const res = await exportKaeuDocx({
					ir: kaeuIr,
					outPath,
					profile: kaeuProfile,
					citationStyle: kaeuStyle,
					locale,
					workspace: workspaceRoot,
					preflight: options.preflight,
					pluginId: "kaeu",
				});
				if (options.blindReview) {
					const blindWarn =
						"KAEÜ Tez biçimi kör hakemlik (--kor-hakem) çıktısını desteklemez; kör hakemlik kopyası yalnızca DergiPark biçiminde üretilir.";
					res.warnings = [...new Set([...(res.warnings ?? []), blindWarn])];
				}
				results.push(res);
			} else if (pluginId === "yok-tez") {
				const useGenericYok = loadedProfile.templateMode === "kaeu" && !options.explicitProfile;
				const yokProfile = useGenericYok
					? loadDocxProfile({
							profile: "yok-varsayilan",
							appRoot: options.appRoot,
							workspace: workspaceRoot,
						})
					: loadedProfile;
				const yokStyle = normalizeCitationStyle(
					options.citationStyle ?? yokProfile.citationStyle ?? "apa",
				);
				const yokBib =
					yokStyle !== citationStyle
						? buildFormattedBibliography(ir.sources, yokStyle, locale)
						: ir.formattedBibliography;
				const yokIr: DocxIr =
					yokStyle !== citationStyle
						? { ...ir, citationStyle: yokStyle, locale, ...(yokBib ? { formattedBibliography: yokBib } : {}) }
						: ir;
				const outPath = resolveSafeOutputPath(`${safeSlug}-yok-tez.docx`);
				const res = await exportYokTezDocx({
					ir: yokIr,
					outPath,
					profile: yokProfile,
					explicitProfile: Boolean(options.explicitProfile),
					thesisMode: Boolean(options.thesisMode || ir.thesisMode),
					citationStyle: yokStyle,
					locale,
					workspace: workspaceRoot,
					preflight: options.preflight,
				});
				if (options.blindReview) {
					const blindWarn =
						"YÖK Tez biçimi kör hakemlik (--kor-hakem) çıktısını desteklemez; kör hakemlik kopyası yalnızca DergiPark biçiminde üretilir.";
					res.warnings = [...new Set([...(res.warnings ?? []), blindWarn])];
				}
				results.push(res);
			} else if (pluginId === "dergipark") {
				const outPath = resolveSafeOutputPath(`${safeSlug}-dergipark.docx`);
				const prismaImgPath = resolveSafeOutputPath(`${safeSlug}-prisma.png`);
				const res = await exportDergiparkDocx({
					ir,
					outPath,
					prismaImgPath,
					appRoot: options.appRoot,
					blindReview: options.blindReview,
					preflight: options.preflight,
					citationStyle,
					locale,
					...(options.profile ? { profile: loadedProfile } : {}),
				});
				results.push(res);
			}
		} catch (error) {
			errors.push({
				pluginId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	return {
		slug: ir.slug,
		format,
		results,
		errors,
		ok: errors.length === 0 && results.every((r) => r.validation.ok),
	};
}
