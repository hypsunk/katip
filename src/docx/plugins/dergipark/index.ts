import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { normalizeCslLocale } from "../../../../scripts/lib/research/csl-formatter.mjs";
import { postProcessDocx, validateDocx } from "../../ooxml.js";
import {
	createBlindReviewIr,
	runDergiparkPreflight,
	stripDocxCoreMetadata,
	type DergiparkPreflightReport,
} from "../../preflight.js";
import type { DocxProfile } from "../../profiles.js";
import type {
	DocxEngineStatus,
	DocxIr,
	DocxPluginExportResult,
} from "../../types.js";

export const DERGIPARK_INSTALL_HINT = "pip install python-docx lxml matplotlib";

export interface DergiparkRuntimeStatus extends DocxEngineStatus {
	ok: boolean;
	pythonAvailable: boolean;
	pythonCommand: string | null;
	pythonVersion: string | null;
	scriptPath: string;
	scriptExists: boolean;
	missingPackages: string[];
	installHint: string | null;
}

export interface ExportDergiparkDocxOptions {
	ir: DocxIr;
	outPath: string;
	prismaImgPath: string;
	appRoot: string;
	blindReview?: boolean;
	preflight?: boolean;
	citationStyle?: string;
	locale?: string;
	profile?: DocxProfile;
}

export interface DergiparkExportResult extends DocxPluginExportResult {
	auxiliaryFiles: string[];
}

const REQUIRED_PYTHON_PACKAGES = [
	{ importName: "docx", pipName: "python-docx" },
	{ importName: "lxml", pipName: "lxml" },
	{ importName: "matplotlib", pipName: "matplotlib" },
] as const;

export function resolveDergiparkScriptPath(appRoot: string): string {
	return resolve(
		appRoot,
		"extensions",
		"docx-export",
		"plugins",
		"dergipark",
		"render_dergipark.py",
	);
}

function probePythonCommand(command: string): {
	available: boolean;
	version: string | null;
	missingPackages: string[];
} {
	const env = { ...process.env, PYTHONUTF8: "1" };
	const versionProbe = spawnSync(command, ["--version"], {
		encoding: "utf8",
		env,
		timeout: 5_000,
	});
	if (versionProbe.error || versionProbe.status !== 0) {
		return { available: false, version: null, missingPackages: [] };
	}

	const rawVersion = `${versionProbe.stdout ?? ""}\n${versionProbe.stderr ?? ""}`.trim();
	const versionMatch = /Python\s+([^\s]+)/iu.exec(rawVersion);
	const version = versionMatch?.[1] ?? (rawVersion || null);

	const probeScript = [
		"import importlib.util, json",
		"pkgs = ['docx', 'lxml', 'matplotlib']",
		"missing = [p for p in pkgs if importlib.util.find_spec(p) is None]",
		"print(json.dumps(missing))",
	].join("; ");

	const pkgProbe = spawnSync(command, ["-c", probeScript], {
		encoding: "utf8",
		env,
		timeout: 10_000,
	});

	if (pkgProbe.error || pkgProbe.status !== 0) {
		return {
			available: true,
			version,
			missingPackages: REQUIRED_PYTHON_PACKAGES.map((p) => p.pipName),
		};
	}

	let missingImports: string[] = [];
	try {
		const parsed: unknown = JSON.parse((pkgProbe.stdout ?? "").trim());
		if (Array.isArray(parsed)) {
			missingImports = parsed.filter((item): item is string => typeof item === "string");
		}
	} catch {
		missingImports = REQUIRED_PYTHON_PACKAGES.map((p) => p.importName);
	}

	const missingPackages = REQUIRED_PYTHON_PACKAGES.filter((p) =>
		missingImports.includes(p.importName),
	).map((p) => p.pipName);

	return {
		available: true,
		version,
		missingPackages,
	};
}

/**
 * DergiPark eklentisi için Python çalışma zamanını ve gerekli paketleri
 * (`python-docx`, `lxml`, `matplotlib`) denetler.
 */
export function checkDergiparkRuntime(appRoot: string): DergiparkRuntimeStatus {
	const scriptPath = resolveDergiparkScriptPath(appRoot);
	const scriptExists = existsSync(scriptPath);

	const candidates = process.platform === "win32" ? ["python", "python3"] : ["python3", "python"];
	let chosenCommand: string | null = null;
	let chosenVersion: string | null = null;
	let missingPackages: string[] = REQUIRED_PYTHON_PACKAGES.map((p) => p.pipName);
	let pythonAvailable = false;

	for (const candidate of candidates) {
		const probe = probePythonCommand(candidate);
		if (!probe.available) continue;
		pythonAvailable = true;
		chosenCommand = candidate;
		chosenVersion = probe.version;
		missingPackages = probe.missingPackages;
		if (probe.missingPackages.length === 0) {
			break;
		}
	}

	const ok = pythonAvailable && missingPackages.length === 0 && scriptExists;
	let installHint: string | null = null;
	if (!pythonAvailable) {
		installHint = `Python 3 bulunamadı. Python 3 kurduktan sonra şu komutu çalıştırın: ${DERGIPARK_INSTALL_HINT}`;
	} else if (missingPackages.length > 0) {
		installHint = `Eksik Python paketleri (${missingPackages.join(", ")}). Kurmak için: ${DERGIPARK_INSTALL_HINT}`;
	} else if (!scriptExists) {
		installHint = `DergiPark işleyici betiği bulunamadı: ${scriptPath}`;
	}

	return {
		ok,
		docxJsAvailable: ok,
		activeEngine: "python-docx",
		pythonAvailable,
		pythonCommand: chosenCommand,
		pythonVersion: chosenVersion,
		scriptPath,
		scriptExists,
		missingPackages,
		installHint,
	};
}

function runPythonRenderer(
	pythonCommand: string,
	scriptPath: string,
	irJsonPath: string,
	outPath: string,
	prismaImgPath: string,
): Promise<{ stdout: string; stderr: string }> {
	return new Promise((resolvePromise, rejectPromise) => {
		const child = spawn(
			pythonCommand,
			[
				scriptPath,
				"--ir",
				irJsonPath,
				"--out",
				outPath,
				"--prisma-img",
				prismaImgPath,
			],
			{
				env: {
					...process.env,
					PYTHONUTF8: "1",
				},
				stdio: ["ignore", "pipe", "pipe"],
			},
		);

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
		preflight || blindReview ? runDergiparkPreflight(ir, { blindReview }) : undefined;

	const resolvedOutPath = resolve(outPath);
	const resolvedPrismaPath = resolve(prismaImgPath);
	const prismaPresent = hasPrismaCounts(ir.prisma);
	mkdirSync(dirname(resolvedOutPath), { recursive: true });
	if (prismaPresent) {
		mkdirSync(dirname(resolvedPrismaPath), { recursive: true });
	}

	const serializeIr = (targetIr: DocxIr) => ({
		...targetIr,
		locale: activeLocale,
		...(profile
			? {
					profile: {
						id: profile.id,
						name: profile.name,
						fontBody: profile.font.body,
						bodySizePt: profile.font.bodySizePt,
						marginsMm: profile.marginsMm,
						pageSize: profile.pageSize,
					},
				}
			: {}),
	});

	const tempDir = mkdtempSync(join(tmpdir(), "katip-dergipark-"));
	const tempIrPath = join(tempDir, "ir.json");
	let blindReviewPath: string | undefined;

	try {
		writeFileSync(tempIrPath, JSON.stringify(serializeIr(ir), null, 2), "utf8");
		await runPythonRenderer(
			runtime.pythonCommand,
			runtime.scriptPath,
			tempIrPath,
			resolvedOutPath,
			resolvedPrismaPath,
		);

		if (blindReview) {
			const { ir: blindIr } = createBlindReviewIr(ir);
			const blindIrPath = join(tempDir, "ir-blind.json");
			blindReviewPath = deriveBlindReviewOutPath(resolvedOutPath);
			writeFileSync(blindIrPath, JSON.stringify(serializeIr(blindIr), null, 2), "utf8");
			await runPythonRenderer(
				runtime.pythonCommand,
				runtime.scriptPath,
				blindIrPath,
				blindReviewPath,
				resolvedPrismaPath,
			);
			await stripDocxCoreMetadata(blindReviewPath);
			await postProcessDocx(blindReviewPath, { updateFields: true, lang: activeLocale });
		}
	} finally {
		try {
			rmSync(tempDir, { recursive: true, force: true });
		} catch {
			// Geçici klasör temizleme hatası ana sonucu bozmaz.
		}
	}

	await postProcessDocx(resolvedOutPath, { updateFields: true, lang: activeLocale });
	const validation = await validateDocx(resolvedOutPath);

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
