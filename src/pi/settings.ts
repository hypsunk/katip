import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { resolveCliModel, SettingsManager, type ModelRuntime, type PackageSource } from "@earendil-works/pi-coding-agent";

import { parseJsonText } from "../config/json-file.js";
import { BUNDLED_PI_PACKAGES, getKatipPackageSources, resolvePackageRoot } from "./runtime.js";
import { choosePreferredModelRecord, getAvailableModelRecords } from "../model/catalog.js";
import { migrateBareEnvApiKeys } from "../model/models-json.js";
import { getModelsJsonPath } from "../model/registry.js";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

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

export function normalizeThinkingLevel(value: string | undefined): ThinkingLevel | undefined {
	if (!value) {
		return undefined;
	}

	const normalized = value.toLowerCase();
	if (
		normalized === "off" ||
		normalized === "minimal" ||
		normalized === "low" ||
		normalized === "medium" ||
		normalized === "high" ||
		normalized === "xhigh" ||
		normalized === "max"
	) {
		return normalized;
	}

	return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readConfigObject(path: string, label: string): { source: string; value: Record<string, unknown> } {
	const source = readFileSync(path, "utf8");
	let value: unknown;
	try {
		value = parseJsonText(source);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw new Error(`${path} konumundaki ${label} geçersiz: ${reason}. JSON'u düzeltin veya dosyayı silin. Dosya değiştirilmedi.`);
	}
	if (!isRecord(value)) {
		throw new Error(`${path} konumundaki ${label} geçersiz: bir JSON nesnesi bekleniyordu. Dosya değiştirilmedi.`);
	}
	return { source, value };
}

function prepareSubagentDefaults(settingsPath: string) {
	// cli.ts passes <agentDir>/settings.json. Do not derive this from
	// HOME, authPath, the project cwd, or a potentially unrelated Pi env var.
	const path = join(dirname(settingsPath), "extensions", "subagent", "config.json");
	const existing = existsSync(path) ? readConfigObject(path, "alt ajan yapılandırması") : undefined;
	const config = existing?.value ?? {};
	if (config.missions !== undefined && !isRecord(config.missions)) {
		throw new Error(`${path} konumundaki alt ajan yapılandırması geçersiz: missions bir nesne olmalıdır. Dosya değiştirilmedi.`);
	}
	const missions = config.missions ?? {};
	for (const [key, value] of [
		["missions.enabled", missions.enabled],
		["fleetView", config.fleetView],
		["asyncByDefault", config.asyncByDefault],
	] as const) {
		if (value !== undefined && typeof value !== "boolean") {
			throw new Error(`${path} konumundaki alt ajan yapılandırması geçersiz: ${key} bir boolean olmalıdır. Dosya değiştirilmedi.`);
		}
	}
	if (config.singleRunOutputBaseDir !== undefined && typeof config.singleRunOutputBaseDir !== "string") {
		throw new Error(`${path} konumundaki alt ajan yapılandırması geçersiz: singleRunOutputBaseDir bir metin olmalıdır. Dosya değiştirilmedi.`);
	}
	if (
		missions.enabled !== undefined &&
		config.fleetView !== undefined &&
		config.asyncByDefault !== undefined &&
		config.singleRunOutputBaseDir !== undefined
	) {
		return undefined;
	}
	const next = {
		...config,
		missions: { ...missions, enabled: missions.enabled ?? false },
		fleetView: config.fleetView ?? false,
		asyncByDefault: config.asyncByDefault ?? true,
		// pi-subagents otherwise saves a relative `output` such as
		// outputs/.drafts/x.md under the session's subagent-artifacts folder, where
		// the lead agent never looks. "." resolves against Pi's cwd, the workspace.
		singleRunOutputBaseDir: config.singleRunOutputBaseDir ?? ".",
	};
	return { path, original: existing?.source, content: `${JSON.stringify(next, null, 2)}\n` };
}

function packageSourceName(source: string): string | undefined {
	if (source.startsWith("npm:")) {
		return source.slice("npm:".length).match(/^(@?[^@]+)/)?.[1];
	}
	const manifestPath = join(source, "package.json");
	if (existsSync(manifestPath)) {
		try {
			return (JSON.parse(readFileSync(manifestPath, "utf8")) as { name?: string }).name;
		} catch {
			return undefined;
		}
	}
	return source.match(/[\\/]node_modules[\\/](pi-btw)[\\/]?$/)?.[1];
}

// KATIP and its bundled Pi packages load as local-path packages so child
// sessions see the same resources as the main session. Replace duplicate
// managed entries and omit incompatible retired package presets.
export function reconcileKatipPackages(packages: unknown, appRoot: string): PackageSource[] {
	const katipName = (JSON.parse(readFileSync(join(appRoot, "package.json"), "utf8")) as { name: string }).name;
	const managedNames = new Set<string>([
		katipName,
		"@companion-ai/alpha-hub",
		"pi-otel",
		"pi-btw",
		"@kaiserlich-dev/pi-session-search",
		...BUNDLED_PI_PACKAGES,
	]);
	const configured = Array.isArray(packages) ? (packages as PackageSource[]) : [];
	const userPackages = configured.filter((entry) => {
		const source = typeof entry === "string" ? entry : entry.source;
		const name = typeof source === "string" ? packageSourceName(source) : undefined;
		return !name || !managedNames.has(name);
	});
	return [...getKatipPackageSources(appRoot), ...userPackages];
}

// Foreground subagents run inside the parent process and never load its
// extensions, so researcher and verifier lost web and paper search there.
// pi-subagents loads these paths in every child session; they are rewritten on
// each launch because the install path changes between versions.
export function katipSubagentExtensions(appRoot: string): string[] {
	const webAccess = resolvePackageRoot(appRoot, "pi-web-access");
	// pi-docparser's tools live in its own extension entry; the child needs the
	// file, not the package root, so document_parse/document_search stay callable.
	const docparser = resolvePackageRoot(appRoot, "pi-docparser");
	const docparserExtensions = docparser ? readPiExtensionEntries(docparser) : [];
	return [
		join(appRoot, "extensions", "research-tools.ts"),
		...(webAccess ? [webAccess] : []),
		...docparserExtensions,
	];
}

/** Reads a bundled package's own `pi.extensions` entries, resolved to absolute paths. */
function readPiExtensionEntries(packageRoot: string): string[] {
	const manifestPath = join(packageRoot, "package.json");
	if (!existsSync(manifestPath)) return [];
	try {
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { pi?: { extensions?: unknown } };
		const entries = Array.isArray(manifest.pi?.extensions) ? manifest.pi.extensions : [];
		return entries
			.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
			.map((entry) => resolve(packageRoot, entry));
	} catch {
		return [];
	}
}

function isKatipSubagentExtension(path: unknown): boolean {
	return typeof path === "string" && (
		/[\\/]extensions[\\/]research-tools\.ts$/.test(path) ||
		/[\\/]pi-web-access$/.test(path) ||
		/[\\/]pi-docparser[\\/]extensions[\\/]docparser[\\/]index\.ts$/.test(path)
	);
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
function updateSettingsWithoutPiSetter(settingsPath: string, appRoot: string, defaults: Record<string, unknown>): void {
	const existing = existsSync(settingsPath) ? readConfigObject(settingsPath, "KATIP ayarları").value : {};
	const settings = structuredClone(existing);
	for (const [key, value] of Object.entries(defaults)) {
		if (key === "terminal" || key in PI_SETTING_SETTERS) continue;
		if (settings[key] === undefined) settings[key] = value;
	}
	// A ~/.agents/<name>.md would otherwise silently replace KATIP's agents.
	if (settings.subagents === undefined) settings.subagents = {};
	if (isRecord(settings.subagents) && settings.subagents.agentExcludeDirs === undefined) {
		settings.subagents.agentExcludeDirs = ["~/.agents"];
	}
	if (isRecord(settings.subagents)) {
		const current = settings.subagents.defaultSubagentOnlyExtensions;
		if (current === undefined || (Array.isArray(current) && current.every(isKatipSubagentExtension))) {
			settings.subagents.defaultSubagentOnlyExtensions = katipSubagentExtensions(appRoot);
		}
	}
	if (JSON.stringify(settings) === JSON.stringify(existing)) return;
	mkdirSync(dirname(settingsPath), { recursive: true });
	writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n", "utf8");
}

export async function ensureKatipSettings(
	settingsPath: string,
	bundledSettingsPath: string,
	appRoot: string,
	defaultThinkingLevel: ThinkingLevel,
	authPath: string,
): Promise<void> {
	// Validate before model discovery or either settings write. Invalid custom
	// configuration must not silently turn into an empty/default configuration.
	const subagentDefaults = prepareSubagentDefaults(settingsPath);
	// KATIP's agent settings are global; an untrusted project's .pi/settings.json stays out.
	const settings = SettingsManager.create(process.cwd(), dirname(settingsPath), { projectTrusted: false });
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

	if (!settings.getDefaultProvider() || !settings.getDefaultModel()) {
		const preferredModel = choosePreferredModelRecord(await getAvailableModelRecords(authPath));
		if (preferredModel) {
			settings.setDefaultModelAndProvider(preferredModel.provider, preferredModel.id);
		}
	}

	// If another process wrote the subagent config while models were being
	// discovered, keep its version instead of overwriting it or failing startup.
	const subagentCurrent = subagentDefaults && existsSync(subagentDefaults.path) ? readFileSync(subagentDefaults.path, "utf8") : undefined;
	if (subagentDefaults && subagentCurrent === subagentDefaults.original) {
		mkdirSync(dirname(subagentDefaults.path), { recursive: true });
		try {
			writeFileSync(subagentDefaults.path, subagentDefaults.content, {
				encoding: "utf8", mode: 0o600, flag: subagentDefaults.original === undefined ? "wx" : "w",
			});
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
	await settings.flush();
	const [writeError] = settings.drainErrors();
	if (writeError) throw writeError.error;
	updateSettingsWithoutPiSetter(settingsPath, appRoot, defaults);
}
