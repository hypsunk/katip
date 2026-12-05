import {
	getUserName as getAlphaUserName,
	getValidToken as getValidAlphaToken,
	isLoggedIn as isAlphaLoggedIn,
} from "@companion-ai/alpha-hub/lib/auth";

import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

import {
	defaultRetractionWatchCachePath,
	retractionWatchCacheFresh,
} from "../../scripts/lib/research/doi-integrity.mjs";
import { verifyAlphaAuthStatus } from "../alpha-auth-status.js";
import { GLOBAL_RESEARCH_ENV_KEYS, type ProjectEnvContext } from "../config/env-file.js";
import { formatFetchBrowserStatus, getFetchBrowserConfig } from "../config/fetch-browser-env.js";
import {
	formatPiWebAccessDoctorLines,
	formatScraplingDoctorLine,
	getPiWebAccessStatus,
	probeScraplingRuntimeAsync,
	type PiWebAccessStatus,
} from "../pi/web-access.js";
import { PANDOC_FALLBACK_PATHS, resolveBrowser, resolveExecutable } from "../system/executables.js";
import { findWindowsBash, validatePiInstallation, WINDOWS_BASH_MISSING_NOTICE } from "../pi/runtime.js";
import { cliBox, cliIntro, cliLog, cliNote, cliOutro, cliTasks, withCliSpinner } from "./prompts.js";
import { envStatus, type EnvKeyStatus } from "./research.js";
import { getCurrentModelSpec } from "../model/commands.js";
import {
	buildModelStatusSnapshotFromRecords,
	getModelRecordsPair,
	getModelRecordsPairFromRuntime,
} from "../model/catalog.js";
import { MAGPIE_PROVIDER_ID } from "../model/magpie.js";
import { createModelRuntime, getModelsJsonPath } from "../model/registry.js";
import { getConfiguredServiceTier } from "../model/service-tier.js";
import { listBuiltinDocxProfiles, loadDocxProfile } from "../docx/profiles.js";
import { detectDocxEngines } from "../docx/registry.js";
import { formatDocxExportLabel, resolveActiveDocxExport } from "../docx/settings.js";

// Custom providers (in models.json, not Pi's built-in catalog) that list models
// but have no credential Pi can resolve, so none of their models are available.
async function findProvidersMissingApiKey(modelRuntime: ModelRuntime, authPath: string): Promise<string[]> {
	if (!existsSync(getModelsJsonPath(authPath))) {
		return modelRuntime.getProvider(MAGPIE_PROVIDER_ID) &&
			modelRuntime.getModels(MAGPIE_PROVIDER_ID).length > 0 &&
			!modelRuntime.getProviderAuthStatus(MAGPIE_PROVIDER_ID).configured
			? [MAGPIE_PROVIDER_ID]
			: [];
	}
	const builtIn = await ModelRuntime.create({ authPath, modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
	return modelRuntime
		.getProviders()
		.filter((provider) => !builtIn.getProvider(provider.id) && modelRuntime.getModels(provider.id).length > 0)
		.filter((provider) => !modelRuntime.getProviderAuthStatus(provider.id).configured)
		.map((provider) => provider.id);
}

const REQUIRED_CSL_STYLES = ["apa", "isnad", "ieee", "vancouver"] as const;
const REQUIRED_CSL_LOCALES = ["tr-TR", "en-US"] as const;

export interface ResearchAssetHealth {
	retractionWatch: { path: string; exists: boolean; sizeBytes: number; ageDays?: number; fresh: boolean };
	profiles: { total: number; validIds: string[]; errors: string[] };
	csl: { ok: boolean; presentStyles: string[]; missingStyles: string[]; presentLocales: string[]; missingLocales: string[] };
}

/** Retraction Watch yerel önbelleği, yerleşik YAML profilleri ve CSL XML dosyalarını ağa çıkmadan denetler. */
export function collectResearchAssetHealth(
	appRoot: string,
	options: { retractionWatchCachePath?: string } = {},
): ResearchAssetHealth {
	const rwPath = options.retractionWatchCachePath ?? defaultRetractionWatchCachePath();
	let rw: ResearchAssetHealth["retractionWatch"] = { path: rwPath, exists: false, sizeBytes: 0, fresh: false };
	if (existsSync(rwPath)) {
		try {
			const stat = statSync(rwPath);
			if (stat.isFile()) {
				rw = {
					path: rwPath, exists: true, sizeBytes: stat.size,
					ageDays: Math.max(0, Math.floor((Date.now() - stat.mtimeMs) / 86_400_000)),
					fresh: retractionWatchCacheFresh(rwPath),
				};
			}
		} catch { /* dosya istatistiği alınamazsa yok say */ }
	}

	const validIds: string[] = [];
	const errors: string[] = [];
	let total = 0;
	try {
		const listed = listBuiltinDocxProfiles(appRoot);
		total = listed.length;
		for (const item of listed) {
			try { loadDocxProfile({ profile: item.id, appRoot }); validIds.push(item.id); }
			catch (error) { errors.push(`${item.id}: ${error instanceof Error ? error.message : String(error)}`); }
		}
	} catch (error) {
		errors.push(error instanceof Error ? error.message : String(error));
	}

	const cslDir = join(appRoot, "scripts", "lib", "research", "csl");
	const presentStyles: string[] = [];
	const missingStyles: string[] = [];
	for (const style of REQUIRED_CSL_STYLES) {
		if (existsSync(join(cslDir, `${style}.csl`))) presentStyles.push(style);
		else missingStyles.push(style);
	}
	const presentLocales: string[] = [];
	const missingLocales: string[] = [];
	for (const locale of REQUIRED_CSL_LOCALES) {
		if (existsSync(join(cslDir, `locales-${locale}.xml`))) presentLocales.push(locale);
		else missingLocales.push(locale);
	}

	return {
		retractionWatch: rw,
		profiles: { total, validIds, errors },
		csl: { ok: missingStyles.length === 0 && missingLocales.length === 0, presentStyles, missingStyles, presentLocales, missingLocales },
	};
}

function formatRetractionWatchLine(rw: ResearchAssetHealth["retractionWatch"]): string {
	if (!rw.exists) return `Retraction Watch önbelleği: yok (${rw.path})`;
	return `Retraction Watch önbelleği: mevcut (${(rw.sizeBytes / 1_048_576).toFixed(1)} MB, ${rw.ageDays ?? 0} gün, ${rw.fresh ? "taze" : "eski"})`;
}

export type DoctorOptions = {
	settingsPath: string;
	authPath: string;
	sessionDir: string;
	workingDir: string;
	appRoot: string;
	projectEnv?: ProjectEnvContext;
};

function formatEnvKeySource(status: EnvKeyStatus): string {
	switch (status) {
		case "shell":
			return "ortam değişkeni";
		case "file":
			return "proje .env";
		case "fallback":
			return "~/.katip/.env yedeği";
		default:
			return "ayarlanmadı";
	}
}

function logResearchEnvStatus(projectEnv: ProjectEnvContext): void {
	cliLog.step("Araştırma Anahtarları");
	cliLog.info(`Proje .env: ${projectEnv.path}`);
	const fallbackCount = Object.values(projectEnv.fallbackValues ?? {}).filter((v) => v !== "").length;
	const fallbackLabel = projectEnv.fallbackPath
		? `${projectEnv.fallbackPath} (${fallbackCount > 0 ? `${fallbackCount} anahtar` : "boş/yok"})`
		: "devre dışı";
	cliLog.info(`~/.katip/.env yedeği: ${fallbackLabel}`);
	for (const key of GLOBAL_RESEARCH_ENV_KEYS) {
		const status = envStatus(projectEnv, key);
		const logFn = status === "none" ? cliLog.warn : cliLog.success;
		logFn(`${key}: ${formatEnvKeySource(status)}`);
	}
}

export type KatipStatusSnapshot = {
	model?: string;
	modelValid: boolean;
	recommendedModel?: string;
	recommendedModelReason?: string;
	availableModels: string[];
	authenticatedModelCount: number;
	authenticatedProviderCount: number;
	modelGuidance: string[];
	alphaLoggedIn: boolean;
	alphaUser?: string;
	webRouteLabel: string;
	previewConfigured: boolean;
	sessionDir: string;
	pandocReady: boolean;
	browserReady: boolean;
	piReady: boolean;
	missingPiBits: string[];
};

type PreloadedStatusInputs = {
	pandocPath?: string;
	browserPath?: string;
	missingPiBits?: string[];
	webStatus?: PiWebAccessStatus;
	modelRecords?: Awaited<ReturnType<typeof getModelRecordsPair>>;
	currentModel?: string;
	hasCurrentModel?: boolean;
	alphaLoggedIn?: boolean;
};

async function collectStatusSnapshotInternal(
	options: DoctorOptions,
	preloaded: PreloadedStatusInputs = {},
): Promise<KatipStatusSnapshot> {
	const pandocPath = "pandocPath" in preloaded ? preloaded.pandocPath : resolveExecutable("pandoc", PANDOC_FALLBACK_PATHS);
	const browserPath = "browserPath" in preloaded ? preloaded.browserPath : getFetchBrowserConfig().chromePath ?? resolveBrowser();
	const missingPiBits = preloaded.missingPiBits ?? validatePiInstallation(options.appRoot);
	const webStatus = preloaded.webStatus ?? getPiWebAccessStatus();
	const { supported, authenticated } = preloaded.modelRecords ?? (await getModelRecordsPair(options.authPath));
	const currentModel = preloaded.hasCurrentModel ? preloaded.currentModel : getCurrentModelSpec(options.settingsPath);
	const modelStatus = buildModelStatusSnapshotFromRecords(supported, authenticated, currentModel);
	const alphaLoggedIn = preloaded.alphaLoggedIn ?? isAlphaLoggedIn();

	return {
		model: modelStatus.current,
		modelValid: modelStatus.currentValid,
		recommendedModel: modelStatus.recommended,
		recommendedModelReason: modelStatus.recommendationReason,
		availableModels: modelStatus.availableModels,
		authenticatedModelCount: modelStatus.availableModels.length,
		authenticatedProviderCount: modelStatus.providers.filter((provider) => provider.configured).length,
		modelGuidance: modelStatus.guidance,
		alphaLoggedIn,
		alphaUser: alphaLoggedIn ? getAlphaUserName() ?? undefined : undefined,
		webRouteLabel: webStatus.routeLabel,
		previewConfigured: Boolean(pandocPath),
		sessionDir: options.sessionDir,
		pandocReady: Boolean(pandocPath),
		browserReady: Boolean(browserPath),
		piReady: missingPiBits.length === 0,
		missingPiBits,
	};
}

export async function collectStatusSnapshot(options: DoctorOptions): Promise<KatipStatusSnapshot> {
	return collectStatusSnapshotInternal(options);
}

export async function runStatus(options: DoctorOptions): Promise<void> {
	const snapshot = await collectStatusSnapshot(options);
	const docxSettings = resolveActiveDocxExport(options.settingsPath);
	const docxEngines = detectDocxEngines(options.appRoot);
	const assets = collectResearchAssetHealth(options.appRoot);
	const serviceTier = getConfiguredServiceTier(options.settingsPath) ?? "ayarlanmadı";
	const configuredResearchKeys = options.projectEnv
		? GLOBAL_RESEARCH_ENV_KEYS.filter((key) => envStatus(options.projectEnv!, key) !== "none").length
		: undefined;

	cliIntro("KATIP Durumu");

	await cliTasks([
		{
			title: "Pi çalışma ortamı ve uzantılar denetleniyor",
			task: () =>
				snapshot.piReady
					? "Pi çalışma ortamı ve uzantılar: hazır"
					: `Pi çalışma ortamı: ${snapshot.missingPiBits.length} eksik dosya`,
		},
		{
			title: "Model, kimlik doğrulama ve alphaXiv denetleniyor",
			task: () => {
				const modelPart = snapshot.model
					? `${snapshot.model} (${snapshot.modelValid ? "geçerli" : "geçersiz/eksik"})`
					: "yapılandırılmadı";
				const alphaPart = snapshot.alphaLoggedIn
					? `alphaXiv: ${snapshot.alphaUser ?? "bağlı"}`
					: "alphaXiv: yapılandırılmadı";
				return `Model: ${modelPart} | ${snapshot.authenticatedModelCount} doğrulanmış model | ${alphaPart}`;
			},
		},
		{
			title: "Belge, DOCX ve tarayıcı önizleme denetleniyor",
			task: () => {
				const parts = [
					`Pandoc: ${snapshot.pandocReady ? "hazır" : "eksik"}`,
					`KAEÜ Tez: ${docxEngines.kaeu.docxJsAvailable ? "hazır" : "eksik"}`,
					`YÖK Tez: ${docxEngines.yokTez.docxJsAvailable ? "hazır" : "eksik"}`,
					`DergiPark: ${docxEngines.dergipark.ok ? "hazır" : "eksik"}`,
					`Tarayıcı önizlemesi: ${snapshot.browserReady ? "hazır" : "eksik"}`,
				];
				return parts.join(" | ");
			},
		},
		{
			title: "Web erişimi ve araştırma anahtarları denetleniyor",
			task: () => {
				const webPart = `Web erişimi: pi-web-access (${snapshot.webRouteLabel})`;
				if (configuredResearchKeys === undefined) return webPart;
				return `${webPart} | Araştırma anahtarları: ${configuredResearchKeys}/${GLOBAL_RESEARCH_ENV_KEYS.length}`;
			},
		},
	]);

	const summaryLines = [
		`Model: ${snapshot.model ?? "yapılandırılmadı"} (${snapshot.modelValid ? "geçerli" : "geçersiz/eksik"})`,
		`Kimliği doğrulanmış modeller: ${snapshot.authenticatedModelCount} (${snapshot.authenticatedProviderCount} sağlayıcı)`,
		`Önerilen model: ${snapshot.recommendedModel ?? "yok"} | Hizmet katmanı: ${serviceTier}`,
		`Web erişimi: pi-web-access (${snapshot.webRouteLabel}) | alphaXiv: ${snapshot.alphaLoggedIn ? snapshot.alphaUser ?? "yapılandırıldı" : "yapılandırılmadı"}`,
		...(configuredResearchKeys !== undefined
			? [`Araştırma anahtarları: ${configuredResearchKeys}/${GLOBAL_RESEARCH_ENV_KEYS.length} yapılandırıldı`]
			: []),
		`DOCX dışa aktarma: ${formatDocxExportLabel(docxSettings.format)} · Profil: ${docxSettings.profile} (teslimde otomatik: ${docxSettings.autoOnDeliver ? "evet" : "hayır"})`,
		`YAML profilleri: ${assets.profiles.validIds.length}/${assets.profiles.total} geçerli | CSL: ${assets.csl.ok ? `hazır (${assets.csl.presentStyles.join(", ")})` : `eksik (${[...assets.csl.missingStyles, ...assets.csl.missingLocales].join(", ")})`} | ${formatRetractionWatchLine(assets.retractionWatch)}`,
		`Pandoc: ${snapshot.pandocReady ? "hazır" : "eksik"} | KAEÜ Tez: ${docxEngines.kaeu.docxJsAvailable ? "hazır" : "eksik"} | YÖK Tez: ${docxEngines.yokTez.docxJsAvailable ? "hazır" : "eksik"} | DergiPark: ${docxEngines.dergipark.ok ? `hazır (Python ${docxEngines.dergipark.pythonVersion ?? "?"})` : "eksik"} | Tarayıcı: ${snapshot.browserReady ? "hazır" : "eksik"}`,
		`Oturumlar: ${snapshot.sessionDir}`,
	];

	cliBox(summaryLines.join("\n"), "Hazırlık Özeti");

	if (snapshot.missingPiBits.length > 0) {
		for (const entry of snapshot.missingPiBits) {
			cliLog.warn(`eksik: ${entry}`);
		}
	}
	if (snapshot.modelGuidance.length > 0) {
		cliNote(snapshot.modelGuidance.join("\n"), "Sonraki adımlar");
	}
	cliOutro("Durum özeti tamamlandı.");
}

export async function runDoctor(options: DoctorOptions): Promise<void> {
	// Launch async subprocess/network probes early so they overlap with local sync checks.
	const scraplingPromise = probeScraplingRuntimeAsync();
	scraplingPromise.catch(() => {});
	const alphaPromise = verifyAlphaAuthStatus({ getValidToken: getValidAlphaToken }).catch(
		(error: unknown) => ({ authenticated: false as const, error: error instanceof Error ? error.message : String(error) }),
	);
	const settings = SettingsManager.create(options.workingDir, dirname(options.settingsPath), { projectTrusted: false });
	const modelRuntime = await createModelRuntime(options.authPath);
	const missingKeysPromise = modelRuntime.getError()
		? Promise.resolve<string[]>([])
		: findProvidersMissingApiKey(modelRuntime, options.authPath);
	missingKeysPromise.catch(() => {});
	const modelRecords = await getModelRecordsPairFromRuntime(modelRuntime, options.authPath);
	const supportedModels = modelRecords.supported;
	const pandocPath = resolveExecutable("pandoc", PANDOC_FALLBACK_PATHS);
	const fetchBrowserConfig = getFetchBrowserConfig();
	const browserPath = fetchBrowserConfig.chromePath ?? resolveBrowser();
	const missingPiBits = validatePiInstallation(options.appRoot);
	const webStatus = getPiWebAccessStatus();
	const alphaLoggedIn = isAlphaLoggedIn();
	const modelStatus = await collectStatusSnapshotInternal(options, {
		pandocPath,
		browserPath,
		missingPiBits,
		webStatus,
		modelRecords,
		alphaLoggedIn,
	});
	const doctorDocxSettings = resolveActiveDocxExport(options.settingsPath);
	const doctorDocxEngines = detectDocxEngines(options.appRoot);
	const assets = collectResearchAssetHealth(options.appRoot);

	cliIntro("KATIP Tanısı");
	cliLog.info(`Çalışma dizini: ${options.workingDir}`);
	cliLog.info(`Oturum dizini: ${options.sessionDir}`);

	// Same online check as `katip alpha status`: a stored token can be expired.
	const { alphaStatus, missingApiKeyProviders } = await withCliSpinner(
		"alphaXiv ve model yapılandırması denetleniyor...",
		async () => {
			const [alpha, missingKeys] = await Promise.all([alphaPromise, missingKeysPromise]);
			return { alphaStatus: alpha, missingApiKeyProviders: missingKeys };
		},
		"Çevrimiçi ve model kontrolleri tamamlandı.",
	);

	cliLog.step("Kimlik Doğrulama & Modeller");
	if (alphaStatus.authenticated) {
		const name = ("name" in alphaStatus ? alphaStatus.name : undefined) ?? getAlphaUserName();
		cliLog.success(`alphaXiv kimlik doğrulaması: tamam${name ? ` (${name})` : ""}`);
	} else if ("error" in alphaStatus) {
		cliLog.warn(`alphaXiv kimlik doğrulaması: doğrulanamadı (${alphaStatus.error})`);
	} else {
		cliLog.info(`alphaXiv kimlik doğrulaması: ${alphaLoggedIn ? "süresi dolmuş; katip alpha login çalıştırın" : "yok"}`);
	}
	cliLog.info(`Desteklenen modeller: ${supportedModels.length}`);
	if (modelStatus.availableModels.length > 0) {
		const sample = modelStatus.availableModels.slice(0, 6).join(", ");
		cliLog.info(`Kimliği doğrulanmış model örnekleri: ${sample}`);
	}
	const defaultProvider = settings.getDefaultProvider();
	const defaultModel = settings.getDefaultModel();
	cliLog.info(`Varsayılan model: ${defaultProvider && defaultModel ? `${defaultProvider}/${defaultModel}` : "ayarlanmadı"}`);
	(modelStatus.modelValid ? cliLog.success : cliLog.warn)(`Varsayılan model geçerli: ${modelStatus.modelValid ? "evet" : "hayır"}`);
	cliLog.info(`Kimliği doğrulanmış sağlayıcılar: ${modelStatus.authenticatedProviderCount}`);
	cliLog.info(`Kimliği doğrulanmış modeller: ${modelStatus.authenticatedModelCount}`);
	cliLog.info(`Hizmet katmanı: ${getConfiguredServiceTier(options.settingsPath) ?? "ayarlanmadı"}`);
	cliLog.info(`Önerilen model: ${modelStatus.recommendedModel ?? "yok"}`);
	if (modelStatus.recommendedModelReason) {
		cliLog.info(`Gerekçe: ${modelStatus.recommendedModelReason}`);
	}

	const modelsError = modelRuntime.getError();
	if (modelsError) {
		cliLog.error("models.json: hata");
		for (const line of modelsError.split("\n")) {
			cliLog.info(line);
		}
	} else {
		const modelsJsonPath = getModelsJsonPath(options.authPath);
		cliLog.info(`models.json: ${modelsJsonPath}`);
		if (missingApiKeyProviders.length > 0) {
			cliLog.warn(`apiKey eksik olan sağlayıcılar: ${missingApiKeyProviders.join(", ")}`);
			cliLog.info("not: models[] listesi olan özel sağlayıcıların kullanılabilmesi için models.json içinde apiKey veya kayıtlı bir anahtar gerekir.");
		}
	}

	cliLog.step("Çalışma Ortamı & Görünüm");
	(pandocPath ? cliLog.success : cliLog.warn)(`Pandoc: ${pandocPath ?? "eksik"}`);
	cliLog.info(`DOCX dışa aktarma: ${formatDocxExportLabel(doctorDocxSettings.format)} · Profil: ${doctorDocxSettings.profile} (teslimde otomatik: ${doctorDocxSettings.autoOnDeliver ? "evet" : "hayır"})`);
	(doctorDocxEngines.kaeu.docxJsAvailable ? cliLog.success : cliLog.warn)(
		`KAEÜ Tez (Node docx): ${doctorDocxEngines.kaeu.docxJsAvailable ? "hazır (yerleşik)" : "eksik"}`,
	);
	(doctorDocxEngines.yokTez.docxJsAvailable ? cliLog.success : cliLog.warn)(
		`YÖK Tez (Node docx): ${doctorDocxEngines.yokTez.docxJsAvailable ? "hazır" : "eksik"}`,
	);
	(doctorDocxEngines.dergipark.ok ? cliLog.success : cliLog.warn)(
		`DergiPark (Python + matplotlib): ${doctorDocxEngines.dergipark.ok ? `hazır (Python ${doctorDocxEngines.dergipark.pythonVersion ?? "?"})` : `eksik (${doctorDocxEngines.dergipark.installHint ?? "pip install python-docx lxml matplotlib"})`}`,
	);
	(assets.profiles.errors.length === 0 && assets.profiles.total > 0 ? cliLog.success : cliLog.warn)(
		`Yerleşik DOCX YAML profilleri: ${assets.profiles.validIds.length}/${assets.profiles.total} (${assets.profiles.validIds.join(", ") || "yok"})${assets.profiles.errors.length ? ` — hata: ${assets.profiles.errors.join("; ")}` : ""}`,
	);
	(assets.csl.ok ? cliLog.success : cliLog.warn)(
		`Yerleşik CSL stilleri ve yerelleri: ${assets.csl.ok ? `tamam (${assets.csl.presentStyles.join(", ")}; ${assets.csl.presentLocales.join(", ")})` : `eksik (${[...assets.csl.missingStyles, ...assets.csl.missingLocales].join(", ")})`}`,
	);
	(assets.retractionWatch.exists && assets.retractionWatch.fresh ? cliLog.success : cliLog.info)(
		formatRetractionWatchLine(assets.retractionWatch),
	);
	if (process.platform === "win32") {
		const shellPath = settings.getShellPath();
		const detectedBashPath = shellPath ? undefined : findWindowsBash()?.path;
		const bashInfo = shellPath ? `${shellPath} (shellPath)` : detectedBashPath ?? `eksik. ${WINDOWS_BASH_MISSING_NOTICE}`;
		(shellPath || detectedBashPath ? cliLog.success : cliLog.warn)(`Bash: ${bashInfo}`);
	}
	(browserPath ? cliLog.success : cliLog.warn)(`Tarayıcı önizleme ortamı: ${browserPath ?? "eksik"}`);
	cliLog.info(formatFetchBrowserStatus(fetchBrowserConfig));
	for (const line of formatPiWebAccessDoctorLines(webStatus)) {
		cliLog.info(line);
	}
	const scraplingStatus = await scraplingPromise;
	(scraplingStatus.available ? cliLog.success : cliLog.info)(formatScraplingDoctorLine(scraplingStatus));
	const quietStartup = settings.getQuietStartup();
	cliLog.info(`Sessiz başlangıç: ${quietStartup === "header" ? "yalnızca başlık" : quietStartup === true ? "etkin" : "devre dışı"}`);
	cliLog.info(`Tema: ${settings.getThemeSetting() ?? "ayarlanmadı"}`);
	if (missingPiBits.length > 0) {
		cliLog.error("Pi çalışma ortamı: eksik dosyalar var");
		for (const entry of missingPiBits) {
			cliLog.warn(entry);
		}
	} else {
		cliLog.success("Pi çalışma ortamı: tamam");
	}

	if (options.projectEnv) {
		logResearchEnvStatus(options.projectEnv);
	}

	const nextSteps = [...modelStatus.modelGuidance, "Kurulum sihirbazı: katip kurulum"];
	cliNote(nextSteps.join("\n"), "Sonraki adımlar");
	cliOutro("Tanı tamamlandı.");
}
