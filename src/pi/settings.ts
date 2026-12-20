import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { resolveCliModel, SettingsManager, type ModelRuntime, type PackageSource } from "@earendil-works/pi-coding-agent";

import { withFileLockSync, writeFileAtomicallySync } from "../config/json-file.js";
import { choosePreferredModelRecord, getAvailableModelRecords } from "../model/catalog.js";
import { migrateBareEnvApiKeys } from "../model/models-json.js";
import { getModelsJsonPath } from "../model/registry.js";
import {
	applyNonPiSetterUpdates,
	isRecord,
	katipSubagentExtensions,
	normalizeThinkingLevel,
	prepareSubagentDefaults,
	readConfigObject,
	reconcileKatipExtensions,
	reconcileKatipPackages as reconcileKatipPackagesFast,
	type ThinkingLevel,
} from "./settings-fast.js";

export type { ThinkingLevel };
export { katipSubagentExtensions, normalizeThinkingLevel, reconcileKatipExtensions };

export function reconcileKatipPackages(packages: unknown, appRoot: string): PackageSource[] {
	return reconcileKatipPackagesFast(packages, appRoot) as PackageSource[];
}

export {
	DEFAULT_KATIP_UI_SETTINGS,
	readKatipUiSettings,
	updateKatipUiSettings,
	type KatipUiSettings,
} from "./ui-settings.js";

type ModelLookup = Pick<ModelRuntime, "getModel">;

export function parseModelSpec(spec: string, modelLookup: ModelLookup) {
	const trimmed = spec.trim();
	for (const separator of ["/", ":"] as const) {
		const separatorIndex = trimmed.indexOf(separator);
		if (separatorIndex <= 0 || separatorIndex === trimmed.length - 1) {
			continue;
		}

		const provider = trimmed.slice(0, separatorIndex);
		const id = trimmed.slice(separatorIndex + 1);
		const model = modelLookup.getModel(provider, id);
		if (model) {
			return model;
		}
	}

	return undefined;
}

export function canonicalizeModelSpec(spec: string, modelLookup: ModelLookup): string | undefined {
	const model = parseModelSpec(spec, modelLookup);
	return model ? `${model.provider}/${model.id}` : undefined;
}

// `--model` input, resolved the way Pi resolves it (bare ids, fuzzy names, a
// `:<thinking>` suffix) after KATIP's exact provider/id and provider:id
// forms. Pi's fuzzy match ignores sign-ins, so the same model id on a provider
// you are signed in to wins.
export function resolveExplicitModelSpec(spec: string, modelRuntime: ModelRuntime): string | undefined {
	const exact = canonicalizeModelSpec(spec, modelRuntime);
	if (exact) return exact;
	let result = resolveCliModel({ cliModel: spec.trim(), modelRuntime });
	if (!result.model) return undefined;
	if (!modelRuntime.hasConfiguredAuth(result.model.provider)) {
		for (const provider of new Set(modelRuntime.getAvailableSnapshot().map((model) => model.provider))) {
			const signedIn = resolveCliModel({ cliProvider: provider, cliModel: spec.trim(), modelRuntime });
			if (signedIn.model && !signedIn.warning) {
				result = signedIn;
				break;
			}
		}
	}
	const model = result.model!;
	return `${model.provider}/${model.id}${result.thinkingLevel ? `:${result.thinkingLevel}` : ""}`;
}

// Bundled defaults (.katip/settings.json) and the thinking level, seeded
// through Pi's SettingsManager setters.
const PI_SETTING_SETTERS: Record<string, (settings: SettingsManager, value: never) => void> = {
	theme: (settings, value: string) => settings.setTheme(value),
	quietStartup: (settings, value: Parameters<SettingsManager["setQuietStartup"]>[0]) => settings.setQuietStartup(value),
	collapseChangelog: (settings, value: boolean) => settings.setCollapseChangelog(value),
	hideThinkingBlock: (settings, value: boolean) => settings.setHideThinkingBlock(value),
	editorPaddingX: (settings, value: number) => settings.setEditorPaddingX(value),
	showHardwareCursor: (settings, value: boolean) => settings.setShowHardwareCursor(value),
	defaultThinkingLevel: (settings, value: ThinkingLevel) => settings.setDefaultThinkingLevel(value),
};

// SettingsManager has no setter for `subagents` (pi-subagents' key) or bundled
// defaults outside PI_SETTING_SETTERS, so those are edited in the file directly.
function updateSettingsWithoutPiSetter(
	settingsPath: string,
	appRoot: string,
	defaults: Record<string, unknown>,
	knownGlobalSettings?: Record<string, unknown>,
): void {
	// Skip re-reading disk when the in-memory settings already satisfy every
	// non-Pi-setter rule (common warm-launch no-op).
	if (knownGlobalSettings && !applyNonPiSetterUpdates(knownGlobalSettings, appRoot, defaults).changed) {
		return;
	}
	withFileLockSync(settingsPath, () => {
		const existing = existsSync(settingsPath) ? readConfigObject(settingsPath, "KATIP ayarları").value : {};
		const { changed, next } = applyNonPiSetterUpdates(existing, appRoot, defaults);
		if (!changed) return;
		writeFileAtomicallySync(settingsPath, JSON.stringify(next, null, 2) + "\n");
	});
}

export async function ensureKatipSettings(
	settingsPath: string,
	bundledSettingsPath: string,
	appRoot: string,
	defaultThinkingLevel: ThinkingLevel,
	authPath: string,
	existingSettingsManager?: SettingsManager,
): Promise<SettingsManager> {
	// Validate before model discovery or either settings write. Invalid custom
	// configuration must not silently turn into an empty/default configuration.
	const subagentDefaults = prepareSubagentDefaults(settingsPath);
	// KATIP's agent settings are global; an untrusted project's .pi/settings.json stays out.
	const settings =
		existingSettingsManager ??
		SettingsManager.create(process.cwd(), dirname(settingsPath), { projectTrusted: false });
	const loadError = settings.drainErrors().find((error) => error.scope === "global")?.error;
	const current: unknown = settings.getGlobalSettings();
	if (loadError || !isRecord(current)) {
		throw new Error(`${settingsPath} konumundaki KATIP ayarları geçersiz: ${loadError?.message ?? "bir JSON nesnesi bekleniyordu"}. JSON'u düzeltin veya dosyayı silin. Dosya değiştirilmedi.`);
	}
	const defaults = readConfigObject(bundledSettingsPath, "paketle gelen KATIP ayarları").value;
	migrateBareEnvApiKeys(getModelsJsonPath(authPath));

	for (const [key, value] of Object.entries({ ...defaults, defaultThinkingLevel })) {
		if (current[key] === undefined) PI_SETTING_SETTERS[key]?.(settings, value as never);
	}
	if (isRecord(defaults.terminal) && typeof defaults.terminal.showTerminalProgress === "boolean") {
		const currentTerminal = isRecord(current.terminal) ? current.terminal : undefined;
		if (currentTerminal?.showTerminalProgress === undefined) {
			settings.setShowTerminalProgress(defaults.terminal.showTerminalProgress);
		}
	}
	const packages = reconcileKatipPackages(current.packages, appRoot);
	if (JSON.stringify(packages) !== JSON.stringify(current.packages)) settings.setPackages(packages);

	const extensions = reconcileKatipExtensions(current.extensions, appRoot);
	const currentExtensions = Array.isArray(current.extensions) ? current.extensions : [];
	if (extensions.length > 0 || current.extensions !== undefined) {
		if (JSON.stringify(extensions) !== JSON.stringify(currentExtensions)) {
			settings.setExtensionPaths(extensions);
		}
	}

	if (!settings.getDefaultProvider() || !settings.getDefaultModel()) {
		const preferredModel = choosePreferredModelRecord(await getAvailableModelRecords(authPath));
		if (preferredModel) {
			settings.setDefaultModelAndProvider(preferredModel.provider, preferredModel.id);
		}
	}

	// If another process wrote the subagent config while models were being
	// discovered, keep its version instead of overwriting it or failing startup.
	if (subagentDefaults) {
		withFileLockSync(subagentDefaults.path, () => {
			const subagentCurrent = existsSync(subagentDefaults.path) ? readFileSync(subagentDefaults.path, "utf8") : undefined;
			if (subagentCurrent !== subagentDefaults.original) return;
			if (subagentDefaults.original === undefined) {
				// Keep wx create-if-absent atomic against non-locking writers.
				mkdirSync(dirname(subagentDefaults.path), { recursive: true });
				try {
					writeFileSync(subagentDefaults.path, subagentDefaults.content, {
						encoding: "utf8", mode: 0o600, flag: "wx",
					});
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				}
			} else {
				writeFileAtomicallySync(subagentDefaults.path, subagentDefaults.content);
			}
		});
	}
	await settings.flush();
	const [writeError] = settings.drainErrors();
	if (writeError) throw writeError.error;
	updateSettingsWithoutPiSetter(settingsPath, appRoot, defaults, settings.getGlobalSettings() as Record<string, unknown>);
	return settings;
}
