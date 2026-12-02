import { isLoggedIn as isAlphaLoggedIn, login as loginAlpha } from "@companion-ai/alpha-hub/lib";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import type { ProjectEnvContext } from "../config/env-file.js";
import { readJsonFile } from "../config/json-file.js";
import { getKatipStateDir } from "../config/paths.js";
import { ensureKatipWebSearchConfig, getPiWebAccessStatus, loadPiWebAccessConfig } from "../pi/web-access.js";
import { ensureKatipSettings, readKatipUiSettings, updateKatipUiSettings } from "../pi/settings.js";
import type { ThinkingLevel } from "../pi/settings.js";
import { installPiPackage, listOptionalPackagePresets } from "../pi/packages.js";
import { getCurrentModelSpec, runModelSetup } from "../model/commands.js";
import { buildModelStatusSnapshotFromRecords, getAvailableModelRecords, getSupportedModelRecords } from "../model/catalog.js";
import { PANDOC_FALLBACK_PATHS, resolveExecutable } from "../system/executables.js";
import { setupPreviewDependencies } from "./preview.js";
import { configureDocxExport } from "./docx.js";
import { configureModelProviders } from "./model-providers.js";
import { getConfiguredDocxExport } from "../docx/settings.js";
import { configureResearchAccess } from "./research.js";
import { printInfo, printSection, printSetupHeader, printSuccess, printWarning } from "../ui/terminal.js";
import {
	cliLog,
	cliNote,
	isInteractiveTerminal,
	noModelMessage,
	promptConfirm,
	promptIntro,
	promptMultiSelect,
	promptOutro,
	SetupCancelledError,
} from "./prompts.js";

type SetupOptions = {
	settingsPath: string;
	bundledSettingsPath: string;
	authPath: string;
	workingDir: string;
	sessionDir: string;
	appRoot: string;
	defaultThinkingLevel?: ThinkingLevel;
	// The project `.env` this launch loaded; research credentials are written
	// through it so the file keeps every unrelated byte.
	projectEnv: ProjectEnvContext;
	// The automatic first launch asks only for a model; packages, alphaXiv and
	// preview stay in `katip kurulum`.
	modelOnly?: boolean;
};

type SetupSectionId = "research" | "model" | "alpha" | "packages" | "preview" | "docx" | "ui";
type SectionStatus = "saved" | "kept" | "skipped" | "failed";

const SECTION_LABELS: Record<SetupSectionId, string> = {
	research: "Araştırma erişimi",
	model: "Model sağlayıcıları",
	alpha: "alphaXiv",
	packages: "İsteğe bağlı paketler",
	preview: "Önizleme/dışa aktarma",
	docx: "DOCX dışa aktarma (Tez / DergiPark)",
	ui: "Görünüm, animasyon ve açılış",
};
const MENU_ORDER: SetupSectionId[] = ["model", "research", "docx", "ui", "alpha", "packages", "preview"];
// Research first: model sign-in can take minutes in a browser.
const RUN_ORDER: SetupSectionId[] = ["research", "model", "alpha", "packages", "preview", "docx", "ui"];
const DEFAULT_SECTIONS: SetupSectionId[] = ["model", "research"];
const STATUS_LABELS: Record<SectionStatus, string> = {
	saved: "kaydedildi",
	kept: "korundu",
	skipped: "atlandı",
	failed: "tamamlanamadı",
};

// One review per user, not per project: project settings are reached with
// `katip --cwd <proje> kurulum`.
function setupMarkerPath(authPath: string): string {
	return resolve(getKatipStateDir(resolve(dirname(authPath), "..")), "setup.json");
}

export function hasCompletedSetup(authPath: string): boolean {
	try {
		const marker = readJsonFile(setupMarkerPath(authPath)) as { completed?: unknown };
		return marker?.completed === true;
	} catch {
		return false;
	}
}

function markSetupCompleted(authPath: string): boolean {
	const path = setupMarkerPath(authPath);
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `${JSON.stringify({ completed: true }, null, 2)}\n`, "utf8");
		return true;
	} catch {
		return false;
	}
}

function printNonInteractiveSetupGuidance(options: SetupOptions): void {
	printInfo("Etkileşimli olmayan terminal. Açık komutları kullanın:");
	printInfo("  katip model giris <saglayici>");
	printInfo("  katip model sec <saglayici/model>");
	printInfo("  # veya API anahtarlarını ortam değişkenleri/auth.json ile ayarlayıp `katip model liste` çalıştırın");
	printInfo("  katip alpha login");
	printInfo("  katip docx ayarla <off|yok-tez|dergipark|both> [--otomatik|--elle] [--profil <id|yol>] [--stil <stil>] [--dil <dil>]");
	printInfo("  katip tani");
	printInfo(`Araştırma anahtarları proje .env dosyasına yazılır: ${options.projectEnv.path}`);
	printInfo("  Bilimsel kaynaklar: OPENALEX_API_KEY, SEMANTIC_SCHOLAR_API_KEY, NCBI_EMAIL, NCBI_API_KEY, CROSSREF_MAILTO, UNPAYWALL_EMAIL, CORE_API_KEY, HF_TOKEN, OPENAIRE_API_TOKEN, DATACITE_MAILTO, ZENODO_TOKEN, OSF_TOKEN, OPENCITATIONS_TOKEN");
	printInfo("  Web araması: OPENAI_API_KEY, BRAVE_API_KEY, TAVILY_API_KEY, EXA_API_KEY ve diğer sağlayıcı anahtarları");
	printInfo("Soruları yanıtlamak için `katip kurulum` komutunu doğrudan bir terminal penceresinde çalıştırın.");
}

async function currentModelStatus(options: SetupOptions) {
	return buildModelStatusSnapshotFromRecords(
		await getSupportedModelRecords(options.authPath),
		await getAvailableModelRecords(options.authPath),
		getCurrentModelSpec(options.settingsPath),
	);
}

async function maybeInstallOptionalPackages(options: SetupOptions): Promise<SectionStatus> {
	const presets = listOptionalPackagePresets();
	if (presets.length === 0) {
		return "skipped";
	}

	const selectedPresets = await promptMultiSelect(
		"İsteğe bağlı paketler",
		presets.map((preset) => ({
			value: preset.name,
			label: preset.name,
			hint: preset.description,
		})),
		[],
	);

	if (selectedPresets.length === 0) {
		printInfo("İsteğe bağlı paket seçilmedi.");
		return "skipped";
	}

	let installed = false;
	let failed = false;
	for (const presetName of selectedPresets) {
		const preset = presets.find((entry) => entry.name === presetName);
		if (!preset) continue;
		const exitCode = await installPiPackage({ ...options, katipAgentDir: dirname(options.authPath) }, preset.source);
		if (exitCode === 0) {
			printSuccess(`İsteğe bağlı paket kuruldu: ${preset.name}`);
			installed = true;
		} else {
			printInfo(`${preset.name} adlı isteğe bağlı paket atlandı: kurulum ${exitCode} koduyla sonlandı.`);
			failed = true;
		}
	}
	return failed ? "failed" : installed ? "saved" : "skipped";
}

async function maybeLoginAlpha(): Promise<SectionStatus> {
	if (isAlphaLoggedIn()) {
		printInfo("alphaXiv zaten yapılandırılmış.");
		return "kept";
	}

	const shouldLogin = await promptConfirm("alphaXiv'e şimdi bağlanılsın mı?", false);
	if (!shouldLogin) {
		printInfo("alphaXiv oturumu şimdilik açılmıyor.");
		return "skipped";
	}

	try {
		await loginAlpha();
		printSuccess("alphaXiv oturumu açıldı");
		return "saved";
	} catch (error) {
		// A cancelled prompt belongs to the section boundary, not to a login failure.
		if (error instanceof SetupCancelledError) throw error;
		printInfo(`alphaXiv oturumu açılmadı: ${error instanceof Error ? error.message : String(error)}`);
		return "failed";
	}
}

async function maybeInstallPreviewDependencies(): Promise<SectionStatus> {
	if (resolveExecutable("pandoc", PANDOC_FALLBACK_PATHS)) {
		printInfo("Önizleme desteği zaten yapılandırılmış.");
		return "kept";
	}

	const shouldInstall = await promptConfirm("Önizleme/dışa aktarma desteği için pandoc kurulsun mu?", false);
	if (!shouldInstall) {
		printInfo("Önizleme bağımlılığı kurulumu atlanıyor.");
		return "skipped";
	}

	try {
		const result = setupPreviewDependencies();
		printSuccess(result.message);
		return "saved";
	} catch (error) {
		if (error instanceof SetupCancelledError) throw error;
		printInfo(`Önizleme kurulumu atlandı: ${error instanceof Error ? error.message : String(error)}`);
		return "failed";
	}
}

async function runResearchSection(options: SetupOptions): Promise<{ status: SectionStatus; keys: string[] }> {
	const before = new Set(Object.keys(options.projectEnv.values));
	await configureResearchAccess(options.projectEnv, options.authPath);
	const keys = Object.keys(options.projectEnv.values).filter((key) => !before.has(key));
	return { status: keys.length > 0 ? "saved" : "kept", keys };
}

async function runModelSection(options: SetupOptions, hadValidModel: boolean): Promise<SectionStatus> {
	await configureModelProviders(options.settingsPath, options.authPath);
	const status = await currentModelStatus(options);
	if (!status.currentValid) return "failed";
	return hadValidModel ? "kept" : "saved";
}

async function runModelOnlySetup(options: SetupOptions): Promise<{ completed: boolean }> {
	try {
		await promptIntro("KATIP kurulumu");
		await runModelSetup(options.settingsPath, options.authPath);

		await ensureKatipSettings(
			options.settingsPath,
			options.bundledSettingsPath,
			options.appRoot,
			options.defaultThinkingLevel ?? "medium",
			options.authPath,
		);
		const webSearchConfigPath = resolve(dirname(options.settingsPath), "web-search.json");
		ensureKatipWebSearchConfig(webSearchConfigPath);

		const modelStatus = await currentModelStatus(options);
		printSection("Hazır");
		printInfo(`Model: ${getCurrentModelSpec(options.settingsPath) ?? "ayarlanmadı"}`);
		printInfo(`alphaXiv: ${isAlphaLoggedIn() ? "yapılandırıldı" : "yapılandırılmadı"}`);
		printInfo(`Önizleme: ${resolveExecutable("pandoc", PANDOC_FALLBACK_PATHS) ? "yapılandırıldı" : "yapılandırılmadı"}`);
		printInfo(`Web: ${getPiWebAccessStatus(loadPiWebAccessConfig(webSearchConfigPath), webSearchConfigPath).routeLabel}`);
		if (modelStatus.recommended && !modelStatus.currentValid) {
			printInfo(`Önerilen model: ${modelStatus.recommended}`);
		}

		await promptOutro("KATIP hazır");
		return { completed: true };
	} catch (error) {
		if (!(error instanceof SetupCancelledError)) throw error;
		// The first launch reports the missing model itself.
		printInfo("Kurulum iptal edildi.");
		if (!getCurrentModelSpec(options.settingsPath)) printInfo(noModelMessage());
		return { completed: false };
	}
}

async function configureUiPreferences(settingsPath: string): Promise<SectionStatus> {
	const current = readKatipUiSettings(settingsPath);
	const splash = await promptConfirm("Açılış animasyonu (splash) gösterilsin mi?", current.splash);
	const animations = await promptConfirm("Başlık ve arayüz animasyonları açık olsun mu?", current.animations);
	const autoMaximize = await promptConfirm("Windows'ta terminal açılışta otomatik büyütülsün mü?", current.autoMaximize);
	const compactAlways = await promptConfirm("Kompakt başlık her zaman kullanılsın mı? (Hayır = otomatik yükseklik)", current.compactHeader === "always");
	updateKatipUiSettings(settingsPath, {
		splash,
		animations,
		autoMaximize,
		compactHeader: compactAlways ? "always" : "auto",
	});
	printSuccess(`Görünüm ayarları kaydedildi (splash: ${splash ? "açık" : "kapalı"}, animasyon: ${animations ? "açık" : "kapalı"}).`);
	return "saved";
}

function buildSectionHints(options: SetupOptions): Record<SetupSectionId, string> {
	const modelSpec = getCurrentModelSpec(options.settingsPath);
	const envCount = Object.keys(options.projectEnv.values).length;
	const docx = getConfiguredDocxExport(options.settingsPath);
	const ui = readKatipUiSettings(options.settingsPath);
	return {
		model: modelSpec ? `mevcut: ${modelSpec}` : "ayarlanmadı",
		research: envCount > 0 ? `${envCount} anahtar kayıtlı` : "anahtar yok (ücretsiz dizinler açık)",
		docx: `${docx.format} · profil: ${docx.profile}`,
		ui: `splash: ${ui.splash ? "açık" : "kapalı"} · anim: ${ui.animations ? "açık" : "kapalı"}`,
		alpha: isAlphaLoggedIn() ? "bağlı" : "bağlı değil",
		packages: "isteğe bağlı Pi paketleri",
		preview: resolveExecutable("pandoc", PANDOC_FALLBACK_PATHS) ? "pandoc hazır" : "pandoc eksik",
	};
}

async function runFullSetup(options: SetupOptions): Promise<{ completed: boolean }> {
	printSetupHeader();
	let sections: SetupSectionId[];
	try {
		await promptIntro("KATIP kurulumu");
		printInfo("Araştırma ayarları proje .env dosyasına, model girişleri Pi kimlik deposuna kaydedilir.");
		const hints = buildSectionHints(options);
		sections = await promptMultiSelect(
			"Hangi bölümleri yapılandırmak istersiniz?",
			MENU_ORDER.map((id) => ({ value: id, label: SECTION_LABELS[id], hint: hints[id] })),
			DEFAULT_SECTIONS,
		);
	} catch (error) {
		if (!(error instanceof SetupCancelledError)) throw error;
		// Cancelling the section menu cancels the whole review, and writes no marker.
		printInfo("Kurulum iptal edildi.");
		if (!getCurrentModelSpec(options.settingsPath)) printInfo(noModelMessage());
		return { completed: false };
	}

	const statuses: Partial<Record<SetupSectionId, SectionStatus>> = {};
	const researchKeys: string[] = [];
	const hadValidModel = (await currentModelStatus(options)).currentValid;
	const activeSections = RUN_ORDER.filter((id) => sections.includes(id));
	let stepIndex = 0;

	for (const id of RUN_ORDER) {
		if (!sections.includes(id)) {
			statuses[id] = "skipped";
			continue;
		}
		stepIndex += 1;
		cliLog.step(`[${stepIndex}/${activeSections.length}] ${SECTION_LABELS[id]}`);
		try {
			if (id === "research") {
				const research = await runResearchSection(options);
				researchKeys.push(...research.keys);
				statuses[id] = research.status;
			} else if (id === "model") {
				statuses[id] = await runModelSection(options, hadValidModel);
			} else if (id === "alpha") {
				statuses[id] = await maybeLoginAlpha();
			} else if (id === "packages") {
				statuses[id] = await maybeInstallOptionalPackages(options);
			} else if (id === "docx") {
				await configureDocxExport(options.settingsPath, options.appRoot);
				statuses[id] = "saved";
			} else if (id === "ui") {
				statuses[id] = await configureUiPreferences(options.settingsPath);
			} else {
				statuses[id] = await maybeInstallPreviewDependencies();
			}
		} catch (error) {
			// A section's own menu cancel skips that section only.
			if (!(error instanceof SetupCancelledError)) throw error;
			statuses[id] = "skipped";
		}
	}

	await ensureKatipSettings(
		options.settingsPath,
		options.bundledSettingsPath,
		options.appRoot,
		options.defaultThinkingLevel ?? "medium",
		options.authPath,
	);
	const webSearchConfigPath = resolve(dirname(options.settingsPath), "web-search.json");
	ensureKatipWebSearchConfig(webSearchConfigPath);

	const modelStatus = await currentModelStatus(options);
	const summaryLines: string[] = [];
	for (const id of MENU_ORDER) {
		const status = statuses[id] ?? "skipped";
		const detail = id === "research" && researchKeys.length > 0 ? ` (${researchKeys.join(", ")})` : "";
		summaryLines.push(`${SECTION_LABELS[id]}: ${STATUS_LABELS[status]}${detail}`);
	}
	const docxConfig = getConfiguredDocxExport(options.settingsPath);
	summaryLines.push(`Model: ${getCurrentModelSpec(options.settingsPath) ?? "ayarlanmadı"}`);
	summaryLines.push(`DOCX dışa aktarma: ${docxConfig.format} · Profil: ${docxConfig.profile}${docxConfig.autoOnDeliver ? " (teslimde otomatik)" : ""}`);
	summaryLines.push(`Web: ${getPiWebAccessStatus(loadPiWebAccessConfig(webSearchConfigPath), webSearchConfigPath).routeLabel}`);
	cliNote(summaryLines.join("\n"), "Kurulum özeti");

	if (!markSetupCompleted(options.authPath)) {
		printWarning("Kurulum durumu kaydedilemedi; sonraki açılışta yeniden sorulabilir.");
	}
	if (modelStatus.currentValid) {
		await promptOutro("Kurulum tamamlandı.");
	} else {
		printInfo(noModelMessage());
		await promptOutro("Kurulum tamamlandı; model erişimi henüz ayarlanmadı.");
	}
	return { completed: true };
}

/**
 * Runs the setup wizard. `completed` is true only when the full review reached
 * its summary; a cancelled menu, the non-interactive guidance and the
 * model-only repair path never claim a completed review.
 */
export async function runSetup(options: SetupOptions): Promise<{ completed: boolean }> {
	if (!isInteractiveTerminal()) {
		printNonInteractiveSetupGuidance(options);
		return { completed: false };
	}
	if (options.modelOnly) {
		return await runModelOnlySetup(options);
	}
	return await runFullSetup(options);
}
