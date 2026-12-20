import { isAbsolute, join, relative, resolve } from "node:path";

import {
	checkDergiparkRuntime,
	type DergiparkRuntimeStatus,
} from "./plugins/dergipark/runtime.js";
import { assertSafeDocxSlug } from "./report-paths.js";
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

const PRISMA_COUNT_KEYS = [
	"identified",
	"duplicates",
	"screened",
	"excluded_title_abstract",
	"reports_sought",
	"not_retrieved",
	"assessed_fulltext",
	"excluded_fulltext",
	"included_reports",
	"included_studies",
	"awaiting",
	"pending_retrieval",
] as const;

function hasAnyPrismaCount(prisma: DocxIr["prisma"]): boolean {
	if (!prisma) return false;
	for (const key of PRISMA_COUNT_KEYS) {
		const raw = prisma[key];
		if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return true;
		if (typeof raw === "string") {
			const match = /-?\d+/u.exec(raw);
			if (match && Number.parseInt(match[0], 10) > 0) return true;
		}
	}
	return false;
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

function applyIntegrityReportToIr(ir: DocxIr, integrityReport: NonNullable<ExportLiteraturDocxOptions["integrityReport"]>): void {
	ir.integrityReport = integrityReport;
	const items = Array.isArray(integrityReport.results) ? integrityReport.results : [];
	if (items.length === 0) return;

	const byDoi = new Map<string, string>();
	const byKey = new Map<string, string>();
	const byUrl = new Map<string, string>();
	const byTitle = new Map<string, string>();
	const doiPrefixRe = /^https?:\/\/(?:dx\.)?doi\.org\//iu;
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
		if (entry.doi) byDoi.set(entry.doi.trim().toLowerCase().replace(doiPrefixRe, ""), st);
		if (entry.citekey) byKey.set(entry.citekey.trim().toLowerCase(), st);
		if (entry.url) byUrl.set(entry.url.trim().toLowerCase(), st);
		if (entry.title) byTitle.set(entry.title.trim().toLowerCase(), st);
	}
	for (const src of ir.sources) {
		const normDoi = src.doi?.trim().toLowerCase().replace(doiPrefixRe, "");
		const hit =
			(normDoi ? byDoi.get(normDoi) : undefined) ??
			(src.citekey ? byKey.get(src.citekey.trim().toLowerCase()) : undefined) ??
			(src.url ? byUrl.get(src.url.trim().toLowerCase()) : undefined) ??
			(src.title ? byTitle.get(src.title.trim().toLowerCase()) : undefined);
		if (hit) src.integrity = hit;
	}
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

	const needsKaeu = options.formats.includes("kaeu");
	const needsYok = options.formats.includes("yok-tez");
	const needsDergi = options.formats.includes("dergipark");

	const [cslMod, profilesMod, parserMod, kaeuMod, yokMod, dergiMod] = await Promise.all([
		import("../../scripts/lib/research/csl-formatter.mjs"),
		import("./profiles.js"),
		options.ir ? Promise.resolve(null) : import("./parser.js"),
		needsKaeu ? import("./plugins/yok-tez/kaeu.js") : Promise.resolve(null),
		needsYok ? import("./plugins/yok-tez/index.js") : Promise.resolve(null),
		needsDergi ? import("./plugins/dergipark/index.js") : Promise.resolve(null),
	]);

	const { formatBibliography, normalizeCitationStyle, normalizeCslLocale } = cslMod;
	const { loadDocxProfile } = profilesMod;

	const ir = options.ir
		? options.ir
		: parserMod!.parseKatipWorkspace({
				workspace: workspaceRoot,
				slug: options.slug,
				reportPath: options.reportPath,
			});
	if (options.thesisMode) ir.thesisMode = true;
	if (options.integrityReport) {
		applyIntegrityReportToIr(ir, options.integrityReport);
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

	// Lazy memoized bibliography formatter keyed by style|locale (avoids wasted APA run on kaeu-only exports
	// and avoids duplicate formatting when multiple plugins share the same citation style).
	const sourceById = ir.sources.length > 0 ? new Map(ir.sources.map((s) => [s.citekey || s.id, s])) : null;
	const bibCache = new Map<string, DocxIr["formattedBibliography"]>();
	const getFormattedBib = (style: string, loc: string): DocxIr["formattedBibliography"] => {
		if (ir.sources.length === 0) return undefined;
		const key = `${style}|${loc}`;
		if (bibCache.has(key)) return bibCache.get(key);
		const formatted = formatBibliography(ir.sources, { style, locale: loc });
		const entries = formatted.entries.map((entry) => ({
			index: entry.index,
			citekey: sourceById?.get(entry.id)?.citekey ?? entry.id,
			text: entry.text,
		}));
		bibCache.set(key, entries);
		return entries;
	};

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

	const prismaImgPath = resolveSafeOutputPath(`${safeSlug}-prisma.png`);

	type SlotOutcome =
		| { ok: true; result: DocxPluginExportResult }
		| { ok: false; error: { pluginId: DocxPluginId; error: string } };

	const builtinKaeuPath = resolve(options.appRoot, "metadata", "docx-profiles", "kaeu.yaml");

	const runPlugin = async (pluginId: DocxPluginId): Promise<SlotOutcome> => {
		try {
			if (pluginId === "kaeu") {
				const kaeuProfile =
					loadedProfile.sourcePath === builtinKaeuPath
						? loadedProfile
						: loadDocxProfile({
								profile: "kaeu",
								appRoot: options.appRoot,
								workspace: workspaceRoot,
							});
				const kaeuStyle = normalizeCitationStyle(
					options.citationStyle ?? kaeuProfile.citationStyle ?? "vancouver",
				);
				const kaeuBib = getFormattedBib(kaeuStyle, locale);
				const kaeuIr: DocxIr = {
					...ir,
					citationStyle: kaeuStyle,
					locale,
					...(kaeuBib ? { formattedBibliography: kaeuBib } : {}),
				};
				const outPath = resolveSafeOutputPath(`${safeSlug}-kaeu.docx`);
				const res = await kaeuMod!.exportKaeuDocx({
					ir: kaeuIr,
					outPath,
					profile: kaeuProfile,
					citationStyle: kaeuStyle,
					locale,
					workspace: workspaceRoot,
					preflight: options.preflight,
					preflightStrict: options.preflightStrict,
					pluginId: "kaeu",
				});
				if (options.blindReview) {
					const blindWarn =
						"KAEÜ Tez biçimi kör hakemlik (--kor-hakem) çıktısını desteklemez; kör hakemlik kopyası yalnızca DergiPark biçiminde üretilir.";
					res.warnings = [...new Set([...(res.warnings ?? []), blindWarn])];
				}
				return { ok: true, result: res };
			}
			if (pluginId === "yok-tez") {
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
				const yokBib = getFormattedBib(yokStyle, locale);
				const yokIr: DocxIr = {
					...ir,
					citationStyle: yokStyle,
					locale,
					...(yokBib ? { formattedBibliography: yokBib } : {}),
				};
				const outPath = resolveSafeOutputPath(`${safeSlug}-yok-tez.docx`);
				const res = await yokMod!.exportYokTezDocx({
					ir: yokIr,
					outPath,
					profile: yokProfile,
					explicitProfile: Boolean(options.explicitProfile),
					thesisMode: Boolean(options.thesisMode || ir.thesisMode),
					citationStyle: yokStyle,
					locale,
					workspace: workspaceRoot,
					preflight: options.preflight,
					preflightStrict: options.preflightStrict,
				});
				if (options.blindReview) {
					const blindWarn =
						"YÖK Tez biçimi kör hakemlik (--kor-hakem) çıktısını desteklemez; kör hakemlik kopyası yalnızca DergiPark biçiminde üretilir.";
					res.warnings = [...new Set([...(res.warnings ?? []), blindWarn])];
				}
				return { ok: true, result: res };
			}
			const dergiBib = getFormattedBib(citationStyle, locale);
			const dergiIr: DocxIr = dergiBib ? { ...ir, formattedBibliography: dergiBib } : ir;
			const outPath = resolveSafeOutputPath(`${safeSlug}-dergipark.docx`);
			const res = await dergiMod!.exportDergiparkDocx({
				ir: dergiIr,
				outPath,
				prismaImgPath,
				appRoot: options.appRoot,
				blindReview: options.blindReview,
				preflight: options.preflight,
				preflightStrict: options.preflightStrict,
				citationStyle,
				locale,
				...(options.profile ? { profile: loadedProfile } : {}),
			});
			return { ok: true, result: res };
		} catch (error) {
			return {
				ok: false,
				error: {
					pluginId,
					error: error instanceof Error ? error.message : String(error),
				},
			};
		}
	};

	const hasDergipark = options.formats.includes("dergipark");
	const mustIsolateDergiparkPrisma =
		hasDergipark &&
		options.formats.length > 1 &&
		hasAnyPrismaCount(ir.prisma);

	let outcomes: SlotOutcome[];
	if (options.formats.length === 1) {
		outcomes = [await runPlugin(options.formats[0])];
	} else if (mustIsolateDergiparkPrisma) {
		// Always isolate each `dergipark` invocation when PRISMA counts exist so sibling plugins
		// never read a stale/partially replaced `<slug>-prisma.png` (and duplicate `dergipark` runs never collide).
		outcomes = [];
		let batch: DocxPluginId[] = [];
		for (const fmt of options.formats) {
			if (fmt === "dergipark") {
				if (batch.length > 0) {
					outcomes.push(...(await Promise.all(batch.map(runPlugin))));
					batch = [];
				}
				outcomes.push(await runPlugin("dergipark"));
			} else {
				batch.push(fmt);
			}
		}
		if (batch.length > 0) {
			outcomes.push(...(await Promise.all(batch.map(runPlugin))));
		}
	} else {
		outcomes = await Promise.all(options.formats.map(runPlugin));
	}

	const results: DocxPluginExportResult[] = [];
	const errors: Array<{ pluginId: DocxPluginId; error: string }> = [];
	for (const outcome of outcomes) {
		if (outcome.ok) results.push(outcome.result);
		else errors.push(outcome.error);
	}

	return {
		slug: ir.slug,
		format,
		results,
		errors,
		ok:
			errors.length === 0 &&
			results.every((r) => r.validation.ok && (!options.preflightStrict || !r.preflight || r.preflight.ok)),
	};
}
