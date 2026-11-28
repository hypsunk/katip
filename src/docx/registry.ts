import { join, resolve } from "node:path";

import {
	formatBibliography,
	normalizeCitationStyle,
	normalizeCslLocale,
} from "../../scripts/lib/research/csl-formatter.mjs";
import { parseKatipWorkspace } from "./parser.js";
import {
	checkDergiparkRuntime,
	exportDergiparkDocx,
	type DergiparkRuntimeStatus,
} from "./plugins/dergipark/index.js";
import { exportYokTezDocx } from "./plugins/yok-tez/index.js";
import { loadDocxProfile } from "./profiles.js";
import type {
	DocxEngineStatus,
	DocxExportFormat,
	DocxExportRunResult,
	DocxPluginExportResult,
	DocxPluginId,
	ExportLiteraturDocxOptions,
} from "./types.js";

export type { ExportLiteraturDocxOptions } from "./types.js";

export interface DetectDocxEnginesResult {
	yokTez: DocxEngineStatus;
	dergipark: DergiparkRuntimeStatus;
}

/**
 * Her iki DOCX dışa aktarma motorunun (YÖK Tez Node `docx` ve DergiPark Python + matplotlib)
 * çalışma zamanı durumunu döndürür.
 */
export function detectDocxEngines(appRoot: string): DetectDocxEnginesResult {
	const yokTez: DocxEngineStatus = {
		docxJsAvailable: true,
		activeEngine: "docx-js",
	};
	const dergipark = checkDergiparkRuntime(appRoot);
	return { yokTez, dergipark };
}

function resolveRunFormat(formats: DocxPluginId[]): DocxExportFormat {
	const hasYok = formats.includes("yok-tez");
	const hasDergi = formats.includes("dergipark");
	if (hasYok && hasDergi) return "both";
	if (hasYok) return "yok-tez";
	if (hasDergi) return "dergipark";
	return "off";
}

/**
 * KATIP çalışma alanındaki literatür/araştırma çıktısını seçilen DOCX eklentileriyle
 * (`yok-tez` ve/veya `dergipark`) dışa aktarır. Her eklenti kendi çıktı dosyasını üretir.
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
	if (ir.sources.length > 0) {
		const formatted = formatBibliography(ir.sources, { style: citationStyle, locale });
		const sourceById = new Map(ir.sources.map((s) => [s.citekey || s.id, s]));
		ir.formattedBibliography = formatted.entries.map((entry) => ({
			index: entry.index,
			citekey: sourceById.get(entry.id)?.citekey ?? entry.id,
			text: entry.text,
		}));
	}

	const targetOutDir = options.outDir
		? resolve(workspaceRoot, options.outDir)
		: join(workspaceRoot, "outputs");

	const results: DocxPluginExportResult[] = [];
	const errors: Array<{ pluginId: DocxPluginId; error: string }> = [];

	for (const pluginId of options.formats) {
		try {
			if (pluginId === "yok-tez") {
				const outPath = join(targetOutDir, `${ir.slug}-yok-tez.docx`);
				const res = await exportYokTezDocx({
					ir,
					outPath,
					profile: loadedProfile,
					citationStyle,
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
				const outPath = join(targetOutDir, `${ir.slug}-dergipark.docx`);
				const prismaImgPath = join(targetOutDir, `${ir.slug}-prisma.png`);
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
