import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { normalizeCslLocale } from "../../../../scripts/lib/research/csl-formatter.mjs";
import { postProcessDocx, postProcessDocxBuffer, validateDocxBuffer } from "../../ooxml.js";
import {
	createBlindReviewIr,
	runDergiparkPreflight,
	stripDocxCoreMetadata,
	type DergiparkPreflightReport,
} from "../../preflight.js";
import type { DocxProfile } from "../../profiles.js";
import type { DocxIr, DocxPluginExportResult } from "../../types.js";
import {
	checkDergiparkRuntime,
	DERGIPARK_INSTALL_HINT,
	resolveDergiparkScriptPath,
	type DergiparkRuntimeStatus,
} from "./runtime.js";

export {
	checkDergiparkRuntime,
	DERGIPARK_INSTALL_HINT,
	resolveDergiparkScriptPath,
	type DergiparkRuntimeStatus,
};

export interface ExportDergiparkDocxOptions {
	ir: DocxIr;
	outPath: string;
	prismaImgPath: string;
	appRoot: string;
	blindReview?: boolean;
	preflight?: boolean;
	preflightStrict?: boolean;
	citationStyle?: string;
	locale?: string;
	profile?: DocxProfile;
}

export interface DergiparkExportResult extends DocxPluginExportResult {
	auxiliaryFiles: string[];
}

function runPythonRenderer(
	pythonCommand: string,
	scriptPath: string,
	irJsonPath: string,
	outPath: string,
	prismaImgPath: string,
	blind?: { irPath: string; outPath: string },
): Promise<{ stdout: string; stderr: string }> {
	return new Promise((resolvePromise, rejectPromise) => {
		const args = [
			scriptPath,
			"--ir",
			irJsonPath,
			"--out",
			outPath,
			"--prisma-img",
			prismaImgPath,
			...(blind ? ["--blind-ir", blind.irPath, "--blind-out", blind.outPath] : []),
		];
		const child = spawn(pythonCommand, args, {
			env: {
				...process.env,
				PYTHONUTF8: "1",
			},
			stdio: ["ignore", "pipe", "pipe"],
		});

		let stdout = "";
		let stderr = "";

		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk: string) => {
			stderr += chunk;
		});

		child.on("error", (err) => {
			rejectPromise(err);
		});

		child.on("close", (code) => {
			if (code === 0) {
				resolvePromise({ stdout, stderr });
			} else {
				const detail = stderr.trim() || stdout.trim() || `Çıkış kodu: ${code}`;
				rejectPromise(
					new Error(`DergiPark Python dönüştürücüsü başarısız oldu (${code}): ${detail}`),
				);
			}
		});
	});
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

function hasPrismaCounts(prisma: DocxIr["prisma"]): boolean {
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

function deriveBlindReviewOutPath(resolvedOutPath: string): string {
	return /\.docx$/iu.test(resolvedOutPath)
		? resolvedOutPath.replace(/\.docx$/iu, "-kor-hakem.docx")
		: `${resolvedOutPath}-kor-hakem.docx`;
}

/**
 * KATIP IR verisinden DergiPark / TR Dizin uyumlu DOCX, isteğe bağlı kör hakemlik kopyası
 * (`-kor-hakem.docx`), gönderim öncesi ön kontrol raporu ve (PRISMA verisi varsa) 300 DPI PRISMA 2020 PNG üretir.
 */
export async function exportDergiparkDocx({
	ir,
	outPath,
	prismaImgPath,
	appRoot,
	blindReview = false,
	preflight = false,
	preflightStrict = false,
	citationStyle,
	locale,
	profile,
}: ExportDergiparkDocxOptions): Promise<DergiparkExportResult> {
	const runtime = checkDergiparkRuntime(appRoot);
	if (!runtime.ok || !runtime.pythonCommand) {
		throw new Error(
			runtime.installHint ??
				`DergiPark çalışma zamanı hazır değil. Kurulum için: ${DERGIPARK_INSTALL_HINT}`,
		);
	}

	const activeLocale = normalizeCslLocale(locale ?? ir.locale ?? "tr-TR");
	const preflightReport: DergiparkPreflightReport | undefined =
		preflight || blindReview || preflightStrict ? runDergiparkPreflight(ir, { blindReview }) : undefined;

	const resolvedOutPath = resolve(outPath);
	// Block before creating directories, spawning Python, or writing any DOCX/PNG artifacts.
	if (preflightStrict && preflightReport && !preflightReport.ok) {
		const warningsList = [...new Set([...preflightReport.errors, ...preflightReport.warnings])];
		return {
			pluginId: "dergipark",
			outputPath: resolvedOutPath,
			engine: "python-docx",
			...(profile ? { profileId: profile.id } : {}),
			...(citationStyle ?? ir.citationStyle ? { citationStyle: citationStyle ?? ir.citationStyle } : {}),
			validation: {
				ok: false,
				sizeBytes: 0,
				hasUpdateFields: false,
				turkishCharsPresent: false,
				tableCount: 0,
				headingCount: 0,
				imageCount: 0,
				landscapeSections: 0,
				pageNumberFormats: [],
				errors: [...preflightReport.errors],
			},
			auxiliaryFiles: [],
			preflight: preflightReport,
			...(warningsList.length > 0 ? { warnings: warningsList } : {}),
		};
	}
	const resolvedPrismaPath = resolve(prismaImgPath);
	const prismaPresent = hasPrismaCounts(ir.prisma);
	mkdirSync(dirname(resolvedOutPath), { recursive: true });
	if (prismaPresent) {
		mkdirSync(dirname(resolvedPrismaPath), { recursive: true });
	}

	const profilePayload = profile
		? {
				id: profile.id,
				name: profile.name,
				fontBody: profile.font.body,
				bodySizePt: profile.font.bodySizePt,
				marginsMm: profile.marginsMm,
				pageSize: profile.pageSize,
			}
		: undefined;

	// Only ship fields consumed by render_dergipark.py (omits markdownRaw/provenanceRaw/verificationRaw/cslJson/integrityReport).
	const serializeIr = (targetIr: DocxIr) => ({
		slug: targetIr.slug,
		title: targetIr.title,
		metadata: targetIr.metadata,
		abstractTr: targetIr.abstractTr,
		keywordsTr: targetIr.keywordsTr,
		abstractEn: targetIr.abstractEn,
		keywordsEn: targetIr.keywordsEn,
		sections: targetIr.sections,
		figures: targetIr.figures,
		tables: targetIr.tables,
		prisma: targetIr.prisma,
		sources: targetIr.sources,
		...(targetIr.formattedBibliography ? { formattedBibliography: targetIr.formattedBibliography } : {}),
		...(targetIr.paths?.final ? { paths: { final: targetIr.paths.final } } : {}),
		locale: activeLocale,
		...(profilePayload ? { profile: profilePayload } : {}),
	});

	const tempDir = mkdtempSync(join(tmpdir(), "katip-dergipark-"));
	const tempIrPath = join(tempDir, "ir.json");
	let blindReviewPath: string | undefined;

	try {
		writeFileSync(tempIrPath, JSON.stringify(serializeIr(ir)), "utf8");
		let blindArgs: { irPath: string; outPath: string } | undefined;
		if (blindReview) {
			const { ir: blindIr } = createBlindReviewIr(ir);
			const blindIrPath = join(tempDir, "ir-blind.json");
			blindReviewPath = deriveBlindReviewOutPath(resolvedOutPath);
			writeFileSync(blindIrPath, JSON.stringify(serializeIr(blindIr)), "utf8");
			blindArgs = { irPath: blindIrPath, outPath: blindReviewPath };
		}
		await runPythonRenderer(
			runtime.pythonCommand,
			runtime.scriptPath,
			tempIrPath,
			resolvedOutPath,
			resolvedPrismaPath,
			blindArgs,
		);
	} finally {
		try {
			rmSync(tempDir, { recursive: true, force: true });
		} catch {
			// Geçici klasör temizleme hatası ana sonucu bozmaz.
		}
	}

	// Safety verification/no-op guard: render_dergipark.py sets updateFields/lang and strips blind core/app tags in memory.
	const rawPrimary = readFileSync(resolvedOutPath);
	const { buffer: finalPrimary, changed: primaryChanged } = await postProcessDocxBuffer(rawPrimary, {
		updateFields: true,
		lang: activeLocale,
	});
	if (primaryChanged) writeFileSync(resolvedOutPath, finalPrimary);
	const [validation] = await Promise.all([
		validateDocxBuffer(finalPrimary),
		blindReviewPath
			? (async () => {
					await stripDocxCoreMetadata(blindReviewPath!);
					await postProcessDocx(blindReviewPath!, { updateFields: true, lang: activeLocale });
				})()
			: Promise.resolve(),
	]);

	const auxiliaryFiles: string[] = [];
	if (prismaPresent && existsSync(resolvedPrismaPath)) auxiliaryFiles.push(resolvedPrismaPath);
	if (blindReviewPath && existsSync(blindReviewPath)) auxiliaryFiles.push(blindReviewPath);

	const warningsSet = new Set<string>(validation.errors);
	if (!ir.metadata?.etikBeyani?.trim()) {
		warningsSet.add(
			"Etik kurul onayı / etik beyanı belirtilmedi; DergiPark belgesine yazar tarafından doldurulacak yer tutucu eklendi.",
		);
	}
	if (!prismaPresent) {
		warningsSet.add(
			"PRISMA akış sayıları bulunamadığı için PRISMA 2020 akış şeması (PNG) üretilmedi.",
		);
	}
	if (preflightReport) {
		for (const err of preflightReport.errors) warningsSet.add(err);
		for (const warn of preflightReport.warnings) warningsSet.add(warn);
	}
	const warningsList = [...warningsSet];

	return {
		pluginId: "dergipark",
		outputPath: resolvedOutPath,
		engine: "python-docx",
		...(profile ? { profileId: profile.id } : {}),
		...(citationStyle ?? ir.citationStyle ? { citationStyle: citationStyle ?? ir.citationStyle } : {}),
		validation,
		auxiliaryFiles,
		...(blindReviewPath ? { blindReviewPath } : {}),
		...(preflightReport ? { preflight: preflightReport } : {}),
		...(warningsList.length > 0 ? { warnings: warningsList } : {}),
	};
}
