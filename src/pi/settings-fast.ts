import { existsSync, readFileSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { parseJsonText } from "../config/json-file.js";
import { getKatipStateDir } from "../config/paths.js";
import { PI_PROVIDER_ENV_HINTS } from "../model/api-key-providers.js";
import { MAGPIE_FALLBACK_MODELS, MAGPIE_PROVIDER_ID, magpieBaseUrl } from "../model/magpie.js";
import { migrateBareEnvApiKeys } from "../model/models-json.js";
import {
	BUNDLED_PI_PACKAGES,
	getKatipPackageSources,
	resolvePackageRoot,
	resolveSplashGateExtensionPath,
} from "./runtime.js";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type KatipPackageSource = string | { source: string; [key: string]: unknown };

const PI_SETTING_KEYS = new Set([
	"theme",
	"quietStartup",
	"collapseChangelog",
	"hideThinkingBlock",
	"editorPaddingX",
	"showHardwareCursor",
	"defaultThinkingLevel",
]);

const LEGACY_RESEARCH_TOOLS_PATTERN = /[\\/]extensions[\\/]research-tools\.ts$/;
const LEGACY_DOCX_EXPORT_PATTERN = /[\\/]extensions[\\/]docx-export\.ts$/;
const MANAGED_RESEARCH_TOOLS_PATTERN = /[\\/](?:dist[\\/])?extensions[\\/]research-tools\.(?:ts|js)$/;
const MANAGED_DOCX_EXPORT_PATTERN = /[\\/](?:dist[\\/])?extensions[\\/]docx-export\.(?:ts|js)$/;
const MANAGED_SPLASH_GATE_PATTERN = /[\\/](?:dist|src)[\\/]pi[\\/]splash-gate\.(?:js|ts)$/;

const TRUST_REQUIRING_PROJECT_CONFIG_RESOURCES = [
	"settings.json",
	"mcp.json",
	"extensions",
	"skills",
	"prompts",
	"themes",
	"SYSTEM.md",
	"APPEND_SYSTEM.md",
] as const;

export function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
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

export function readConfigObject(path: string, label: string): { source: string; value: Record<string, unknown> } {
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

export function readSettingsJsonFast(settingsPath: string): Record<string, unknown> | undefined {
	try {
		const parsed = parseJsonText(readFileSync(settingsPath, "utf8"));
		return isRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

export function getCurrentModelSpecFromSettings(settings: Record<string, unknown> | undefined): string | undefined {
	const provider = typeof settings?.defaultProvider === "string" ? settings.defaultProvider : undefined;
	const model = typeof settings?.defaultModel === "string" ? settings.defaultModel : undefined;
	return provider && model ? `${provider}/${model}` : undefined;
}

export function getCurrentModelSpecFast(settingsPath: string): string | undefined {
	return getCurrentModelSpecFromSettings(readSettingsJsonFast(settingsPath));
}

export function hasCompletedSetupFast(authPath: string): boolean {
	try {
		const markerPath = resolve(getKatipStateDir(resolve(dirname(authPath), "..")), "setup.json");
		const parsed = parseJsonText(readFileSync(markerPath, "utf8"));
		return isRecord(parsed) && parsed.completed === true;
	} catch {
		return false;
	}
}

export function getModelsJsonPathFast(authPath: string): string {
	return resolve(dirname(authPath), "models.json");
}

const MANIFEST_RACY_WINDOW_NS = 50_000_000n;
const MANIFEST_CACHE_MAX = 64;
type ManifestCacheEntry = {
	mtimeNs: bigint;
	ctimeNs: bigint;
	size: bigint;
	ino: bigint;
	cachedAtNs: bigint;
	cachedRawText?: string;
	name?: string;
	piExtensions: string[];
};
const manifestCache = new Map<string, ManifestCacheEntry>();

function manifestCacheKey(manifestPath: string): string {
	return process.platform === "win32" ? manifestPath.toLowerCase() : manifestPath;
}

function isRacyManifestStat(atNs: bigint, mtimeNs: bigint, ctimeNs: bigint): boolean {
	return atNs - mtimeNs < MANIFEST_RACY_WINDOW_NS || atNs - ctimeNs < MANIFEST_RACY_WINDOW_NS;
}

function readManifestCached(manifestPath: string): ManifestCacheEntry | undefined {
	const key = manifestCacheKey(manifestPath);
	const nowNs = BigInt(Date.now()) * 1_000_000n;
	try {
		const st: BigIntStats = statSync(manifestPath, { bigint: true });
		const prev = manifestCache.get(key);
		let rawText: string | undefined;
		if (
			prev &&
			prev.mtimeNs === st.mtimeNs &&
			prev.ctimeNs === st.ctimeNs &&
			prev.size === st.size &&
			prev.ino === st.ino
		) {
			const racy = isRacyManifestStat(prev.cachedAtNs, prev.mtimeNs, prev.ctimeNs);
			if (!racy) return prev;
			rawText = readFileSync(manifestPath, "utf8");
			if (prev.cachedRawText !== undefined && rawText === prev.cachedRawText) {
				if (!isRacyManifestStat(nowNs, st.mtimeNs, st.ctimeNs)) {
					prev.cachedAtNs = nowNs;
					prev.cachedRawText = undefined;
				}
				return prev;
			}
		}
		const source = rawText ?? readFileSync(manifestPath, "utf8");
		const manifest = parseJsonText(source) as {
			name?: unknown;
			pi?: { extensions?: unknown };
		};
		const rawEntries = Array.isArray(manifest?.pi?.extensions) ? manifest.pi.extensions : [];
		const entry: ManifestCacheEntry = {
			mtimeNs: st.mtimeNs,
			ctimeNs: st.ctimeNs,
			size: st.size,
			ino: st.ino,
			cachedAtNs: nowNs,
			cachedRawText: isRacyManifestStat(nowNs, st.mtimeNs, st.ctimeNs) ? source : undefined,
			name: typeof manifest?.name === "string" ? manifest.name : undefined,
			piExtensions: rawEntries.filter((item): item is string => typeof item === "string" && item.length > 0),
		};
		if (manifestCache.size >= MANIFEST_CACHE_MAX) {
			const oldest = manifestCache.keys().next().value;
			if (oldest !== undefined) manifestCache.delete(oldest);
		}
		manifestCache.set(key, entry);
		return entry;
	} catch {
		manifestCache.delete(key);
		return undefined;
	}
}

function packageSourceName(source: string): string | undefined {
	if (source.startsWith("npm:")) {
		return source.slice("npm:".length).match(/^(@?[^@]+)/)?.[1];
	}
	const manifest = readManifestCached(join(source, "package.json"));
	if (manifest) return manifest.name;
	return source.match(/[\\/]node_modules[\\/](pi-btw)[\\/]?$/)?.[1];
}

// KATIP and its bundled Pi packages load as local-path packages so child
// sessions see the same resources as the main session. Replace duplicate
// managed entries and omit incompatible retired package presets.
export function reconcileKatipPackages(packages: unknown, appRoot: string): KatipPackageSource[] {
	const katipName = readManifestCached(join(appRoot, "package.json"))?.name
		?? (JSON.parse(readFileSync(join(appRoot, "package.json"), "utf8")) as { name: string }).name;
	const managedNames = new Set<string>([
		katipName,
		"@companion-ai/alpha-hub",
		"pi-otel",
		"pi-btw",
		"@kaiserlich-dev/pi-session-search",
		...BUNDLED_PI_PACKAGES,
	]);
	const configured = Array.isArray(packages) ? (packages as KatipPackageSource[]) : [];
	const userPackages = configured.filter((entry) => {
		const source = typeof entry === "string" ? entry : entry.source;
		if (isManagedSplashGateExtension(source)) return false;
		const name = typeof source === "string" ? packageSourceName(source) : undefined;
		return !name || !managedNames.has(name);
	});
	// Append splash-gate LAST among packages (Pi rank 4, stable sort order) so
	// every package extension (research-tools, docx-export, pi-subagents,
	// pi-web-access, pi-docparser, user packages) loads during the splash before
	// splash-gate pauses right ahead of InteractiveMode.init().
	const splashGate = resolveSplashGateExtensionPath(appRoot);
	return [...getKatipPackageSources(appRoot), ...userPackages, ...(splashGate ? [splashGate] : [])];
}

/** Reads a bundled package's own `pi.extensions` entries, resolved to absolute paths. */
function readPiExtensionEntries(packageRoot: string): string[] {
	const manifest = readManifestCached(join(packageRoot, "package.json"));
	if (!manifest) return [];
	return manifest.piExtensions.map((entry) => resolve(packageRoot, entry));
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
		join(appRoot, "dist", "extensions", "research-tools.js"),
		join(appRoot, "dist", "extensions", "docx-export.js"),
		...(webAccess ? [webAccess] : []),
		...docparserExtensions,
	];
}

export function isKatipSubagentExtension(path: unknown): boolean {
	return typeof path === "string" && (
		MANAGED_RESEARCH_TOOLS_PATTERN.test(path) ||
		MANAGED_DOCX_EXPORT_PATTERN.test(path) ||
		/[\\/]pi-web-access$/.test(path) ||
		/[\\/]pi-docparser[\\/]extensions[\\/]docparser[\\/]index\.ts$/.test(path)
	);
}

export function migrateLegacyKatipExtensionEntry(entry: unknown, appRoot: string): unknown {
	if (typeof entry !== "string") return entry;
	if (LEGACY_RESEARCH_TOOLS_PATTERN.test(entry)) {
		return join(appRoot, "dist", "extensions", "research-tools.js");
	}
	if (LEGACY_DOCX_EXPORT_PATTERN.test(entry)) {
		return join(appRoot, "dist", "extensions", "docx-export.js");
	}
	return entry;
}

export function isManagedSplashGateExtension(entry: unknown): boolean {
	return typeof entry === "string" && MANAGED_SPLASH_GATE_PATTERN.test(entry);
}

/**
 * Migrates any legacy `.ts` KATIP extension entries in top-level
 * `settings.extensions` and strips any stale splash-gate entries (splash-gate
 * lives at the end of `packages` so it loads after all package extensions).
 */
export function reconcileKatipExtensions(extensions: unknown, appRoot: string): string[] {
	const configured = Array.isArray(extensions)
		? extensions.filter((entry): entry is string => typeof entry === "string")
		: [];
	return configured
		.filter((entry) => !isManagedSplashGateExtension(entry))
		.map((entry) => migrateLegacyKatipExtensionEntry(entry, appRoot) as string);
}

export function prepareSubagentDefaults(settingsPath: string) {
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

export function applyNonPiSetterUpdates(
	existing: Record<string, unknown>,
	appRoot: string,
	defaults: Record<string, unknown>,
): { changed: boolean; next: Record<string, unknown> } {
	const settings = structuredClone(existing);
	for (const [key, value] of Object.entries(defaults)) {
		if (key === "terminal" || PI_SETTING_KEYS.has(key)) continue;
		if (settings[key] === undefined) settings[key] = value;
	}
	if (isRecord(settings.katipUi) && "autoMaximize" in settings.katipUi) {
		delete settings.katipUi.autoMaximize;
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
		} else if (Array.isArray(current)) {
			settings.subagents.defaultSubagentOnlyExtensions = current.map((entry) =>
				migrateLegacyKatipExtensionEntry(entry, appRoot),
			);
		}
		if (isRecord(settings.subagents.agentOverrides)) {
			for (const override of Object.values(settings.subagents.agentOverrides)) {
				if (isRecord(override) && Array.isArray(override.subagentOnlyExtensions)) {
					override.subagentOnlyExtensions = override.subagentOnlyExtensions.map((entry) =>
						migrateLegacyKatipExtensionEntry(entry, appRoot),
					);
				}
			}
		}
	}
	const changed = JSON.stringify(settings) !== JSON.stringify(existing);
	return { changed, next: settings };
}

/**
 * Pure-JSON fast-path check for warm `katip` launches: validates that
 * `settings.json`, `extensions/subagent/config.json`, and `models.json` are
 * already completely reconciled and carry a configured default model.
 * When true, `cli.ts` can skip importing `@earendil-works/pi-coding-agent`
 * (~629ms saved on Windows).
 */
export function isKatipSettingsUpToDateFast(
	settingsPath: string,
	bundledSettingsPath: string,
	appRoot: string,
	defaultThinkingLevel: ThinkingLevel,
	authPath: string,
	preloadedCurrent?: Record<string, unknown>,
): boolean {
	if (!preloadedCurrent && !existsSync(settingsPath)) return false;
	// Validates subagent config (throws on invalid config just like ensureKatipSettings).
	if (prepareSubagentDefaults(settingsPath) !== undefined) return false;
	const current = preloadedCurrent ?? readConfigObject(settingsPath, "KATIP ayarları").value;
	const defaults = readConfigObject(bundledSettingsPath, "paketle gelen KATIP ayarları").value;
	migrateBareEnvApiKeys(getModelsJsonPathFast(authPath));

	for (const key of Object.keys({ ...defaults, defaultThinkingLevel })) {
		if (PI_SETTING_KEYS.has(key) && current[key] === undefined) return false;
	}
	if (isRecord(defaults.terminal) && typeof defaults.terminal.showTerminalProgress === "boolean") {
		const currentTerminal = isRecord(current.terminal) ? current.terminal : undefined;
		if (currentTerminal?.showTerminalProgress === undefined) return false;
	}
	if (!current.defaultProvider || !current.defaultModel) return false;

	const expectedPackages = reconcileKatipPackages(current.packages, appRoot);
	if (JSON.stringify(expectedPackages) !== JSON.stringify(current.packages)) return false;

	const expectedExtensions = reconcileKatipExtensions(current.extensions, appRoot);
	const currentExtensions = Array.isArray(current.extensions) ? current.extensions : [];
	if (expectedExtensions.length > 0 || current.extensions !== undefined) {
		if (JSON.stringify(expectedExtensions) !== JSON.stringify(currentExtensions)) return false;
	}

	if (applyNonPiSetterUpdates(current, appRoot, defaults).changed) return false;
	return true;
}

function canonicalizeDir(dir: string): string {
	const resolved = resolve(dir);
	try {
		return realpathSync(resolved);
	} catch {
		return resolved;
	}
}

/**
 * Mirrors Pi's `hasTrustRequiringProjectResources` + `ProjectTrustStore.get`
 * without importing `@earendil-works/pi-coding-agent`. Returns true only when
 * Pi would need to show an interactive project-trust prompt on stdin/stdout
 * before starting the TUI.
 */
export function hasUntrustedProjectResources(cwd: string, agentDir: string): boolean {
	const homeDir = canonicalizeDir(process.env.HOME || homedir());
	const userAgentsSkillsDir = join(homeDir, ".agents", "skills");
	const normalizedCwd = canonicalizeDir(cwd);
	const configDir = join(normalizedCwd, ".pi");

	let requiresTrust = TRUST_REQUIRING_PROJECT_CONFIG_RESOURCES.some((entry) => existsSync(join(configDir, entry)));
	if (!requiresTrust) {
		let currentDir = normalizedCwd;
		while (true) {
			const agentsSkillsDir = join(currentDir, ".agents", "skills");
			if (agentsSkillsDir !== userAgentsSkillsDir && existsSync(agentsSkillsDir)) {
				requiresTrust = true;
				break;
			}
			const parentDir = dirname(currentDir);
			if (parentDir === currentDir) break;
			currentDir = parentDir;
		}
	}
	if (!requiresTrust) return false;

	// If Pi's trust.json already has a decision for cwd or an ancestor, Pi won't prompt.
	const trustPath = join(resolve(agentDir), "trust.json");
	if (!existsSync(trustPath)) return true;
	try {
		const parsed = parseJsonText(readFileSync(trustPath, "utf8"));
		if (!isRecord(parsed)) return true;
		let currentDir = normalizedCwd;
		while (true) {
			const value = parsed[currentDir];
			if (value === true || value === false) return false;
			const parentDir = dirname(currentDir);
			if (parentDir === currentDir) return true;
			currentDir = parentDir;
		}
	} catch {
		return true;
	}
}

export function isSplashGateConfiguredInSettings(
	settingsPath: string,
	preloadedSettings?: Record<string, unknown>,
): boolean {
	const settings = preloadedSettings ?? readSettingsJsonFast(settingsPath);
	const packages = settings?.packages;
	if (!Array.isArray(packages)) return false;
	return packages.some((entry) => {
		const source = typeof entry === "string" ? entry : isRecord(entry) ? entry.source : undefined;
		return isManagedSplashGateExtension(source);
	});
}

const LOCAL_PROVIDER_IDS_FAST = new Set(["ollama", "lm-studio", "vllm", "llama.cpp", "llama-cpp", "llamacpp"]);
const LOCAL_BASE_URL_RE = /^(https?:\/\/)?(localhost|127\.0\.0\.1|0\.0\.0\.0)(:|\/|$)/i;

/**
 * Pure-JSON fast path mirroring `isLocalModelProvider` without importing
 * `@earendil-works/pi-coding-agent` (~700ms saved on interactive workflow launches).
 * Returns `undefined` when `models.json` fails strict JSON parsing (e.g. JSONC comments)
 * so callers fall back to full `ModelRuntime` parsing.
 */
export function isLocalModelProviderFast(
	authPath: string,
	providerId: string,
	preloadedModels?: Record<string, unknown> | null,
): boolean | undefined {
	if (!providerId) return false;
	if (LOCAL_PROVIDER_IDS_FAST.has(providerId)) return true;
	if (providerId === "magpie") {
		if (LOCAL_BASE_URL_RE.test(magpieBaseUrl())) return true;
	}
	let parsed: unknown;
	if (preloadedModels !== undefined) {
		if (preloadedModels === null) return false;
		parsed = preloadedModels;
	} else {
		const modelsPath = getModelsJsonPathFast(authPath);
		let raw: string;
		try {
			raw = readFileSync(modelsPath, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false;
			return undefined;
		}
		if (!raw.trim()) return false;
		try {
			parsed = parseJsonText(raw);
		} catch {
			return undefined;
		}
	}
	if (!isRecord(parsed)) return undefined;
	const provider = isRecord(parsed.providers) ? parsed.providers[providerId] : undefined;
	if (!isRecord(provider)) return false;
	if (typeof provider.baseUrl === "string" && LOCAL_BASE_URL_RE.test(provider.baseUrl)) return true;
	if (Array.isArray(provider.models)) {
		return provider.models.some(
			(model) => isRecord(model) && typeof model.baseUrl === "string" && LOCAL_BASE_URL_RE.test(model.baseUrl),
		);
	}
	return false;
}

/**
 * Reads `models.json` once under strict JSON parsing. Returns `null` when absent
 * or empty, and `undefined` when unreadable or non-strict (e.g. JSONC comments).
 */
export function readModelsJsonFast(authPath: string): Record<string, unknown> | null | undefined {
	let raw: string;
	try {
		raw = readFileSync(getModelsJsonPathFast(authPath), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
		return undefined;
	}
	if (!raw.trim()) return null;
	try {
		const parsed = parseJsonText(raw);
		return isRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

export const stripThinkingSuffix = (spec: string): string => spec.replace(/:(off|minimal|low|medium|high|xhigh|max)$/i, "");
const PRO_CLASS_MODEL_PATTERN = /(?:^|[-_.:/])pro(?:$|[-_.:/])/i;
const NON_PREMIUM_PRO_MODEL_LEAVES = new Set([
	"deepseek-v4-pro", "deepseek-v4-pro-0813",
	"k3.1-pro", "k3.1-pro-highspeed", "kimi-k3.1-pro", "kimi-k3.1-pro-highspeed", "kimi-k3.1-pro:batch",
	"kimi-k3p1-pro", "kimi-k3p1-pro-us", "kimi-k3p1-pro-ultrafast",
	"mimo-v2.6-pro", "mimo-v2.6-pro-rl", "mimo-v2.6-pro-ultraspeed",
]);

export function isProClassModelSpecFast(spec: string | undefined): boolean {
	// Strip a trailing :<thinking> suffix before allowlist matching so :high/:low do not turn non-premium Pro leaves into matches.
	const normalized = spec ? stripThinkingSuffix(spec.trim()).replace(/^([^/:]+):(.+)$/, "$1/$2") : "";
	if (!normalized) return false;
	const separatorIndex = normalized.indexOf("/");
	const provider = separatorIndex === -1 ? "" : normalized.slice(0, separatorIndex);
	const modelId = (separatorIndex === -1 ? normalized : normalized.slice(separatorIndex + 1)).toLowerCase();
	const leafIndex = modelId.lastIndexOf("/");
	const prefix = leafIndex === -1 ? "" : modelId.slice(0, leafIndex);
	const leaf = leafIndex === -1 ? modelId : modelId.slice(leafIndex + 1);
	if (!PRO_CLASS_MODEL_PATTERN.test(provider) && !PRO_CLASS_MODEL_PATTERN.test(prefix) && NON_PREMIUM_PRO_MODEL_LEAVES.has(leaf)) return false;
	return PRO_CLASS_MODEL_PATTERN.test(normalized);
}

const CONFIG_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CONFIG_ENV_PREFIX_RE = /^[A-Za-z_][A-Za-z0-9_]*/;

function readEnvVarCaseAware(env: NodeJS.ProcessEnv, name: string): string | undefined {
	if (Object.hasOwn(env, name) && env[name] !== undefined) return env[name];
	if (process.platform !== "win32" || env === process.env) return undefined;
	const lower = name.toLowerCase();
	for (const key of Object.keys(env)) {
		if (key.toLowerCase() === lower && env[key] !== undefined) return env[key];
	}
	return undefined;
}

/**
 * Mirrors Pi's `resolve-config-value.js` conservatively without executing shell commands.
 * Returns `false` for `!command` values or any unescaped `$VAR`/`${VAR}` template
 * referencing an unset/empty variable (respecting `$$` and `$!` escapes) so callers
 * fall back to full `ModelRuntime` validation.
 */
function resolveInlineApiKey(raw: unknown, env: NodeJS.ProcessEnv): boolean {
	if (typeof raw !== "string") return false;
	const trimmed = raw.trim();
	if (!trimmed) return false;
	if (raw.startsWith("!") || trimmed.startsWith("!")) return false;

	let resolved = "";
	let index = 0;
	while (index < trimmed.length) {
		const dollarIndex = trimmed.indexOf("$", index);
		if (dollarIndex < 0) {
			resolved += trimmed.slice(index);
			break;
		}
		resolved += trimmed.slice(index, dollarIndex);
		const nextChar = trimmed[dollarIndex + 1];
		if (nextChar === "$" || nextChar === "!") {
			resolved += nextChar;
			index = dollarIndex + 2;
			continue;
		}
		if (nextChar === "{") {
			const endIndex = trimmed.indexOf("}", dollarIndex + 2);
			if (endIndex < 0) {
				resolved += "$";
				index = dollarIndex + 1;
				continue;
			}
			const name = trimmed.slice(dollarIndex + 2, endIndex);
			if (CONFIG_ENV_NAME_RE.test(name)) {
				const value = readEnvVarCaseAware(env, name);
				if (typeof value !== "string" || value.length === 0) return false;
				resolved += value;
			} else {
				resolved += trimmed.slice(dollarIndex, endIndex + 1);
			}
			index = endIndex + 1;
			continue;
		}
		const match = CONFIG_ENV_PREFIX_RE.exec(trimmed.slice(dollarIndex + 1));
		if (match) {
			const value = readEnvVarCaseAware(env, match[0]!);
			if (typeof value !== "string" || value.length === 0) return false;
			resolved += value;
			index = dollarIndex + 1 + match[0]!.length;
			continue;
		}
		resolved += "$";
		index = dollarIndex + 1;
	}
	return resolved.trim().length > 0;
}

function hasValidAuthEntry(entry: unknown, env: NodeJS.ProcessEnv): boolean {
	if (!isRecord(entry)) return false;
	if (entry.type === "api_key") {
		return resolveInlineApiKey(entry.key, env);
	}
	if (entry.type === "oauth") {
		return (
			(typeof entry.access === "string" && entry.access.trim().length > 0) ||
			(typeof entry.refresh === "string" && entry.refresh.trim().length > 0)
		);
	}
	return false;
}

// Pi 1.8.0 built-in providers shipping >=1 model (plus KATIP-registered `magpie`).
// Unknown/deleted custom providers without an explicit `models[]` entry in `models.json`
// must fall back to full `ModelRuntime` validation instead of skipping fail-closed gates.
const KNOWN_BUILTIN_MODEL_PROVIDERS = new Set<string>([
	"amazon-bedrock",
	"ant-ling",
	"anthropic",
	"azure",
	"baseten",
	"cerebras",
	"cloudflare-ai-gateway",
	"cloudflare-workers-ai",
	"deepseek",
	"fireworks",
	"github-copilot",
	"google",
	"google-vertex",
	"groq",
	"huggingface",
	"kimi-coding",
	"meta",
	"minimax",
	"minimax-cn",
	"mistral",
	"moonshotai",
	"moonshotai-cn",
	"nvidia",
	"openai",
	"openai-codex",
	"opencode",
	"opencode-go",
	"openrouter",
	"qwen-token-plan",
	"qwen-token-plan-cn",
	"qwen-token-plan-individual",
	"qwen-token-plan-individual-cn",
	"radius",
	"together",
	"vercel-ai-gateway",
	"xai",
	"xiaomi",
	"xiaomi-token-plan-ams",
	"xiaomi-token-plan-cn",
	"xiaomi-token-plan-sgp",
	"zai",
	"zai-coding-cn",
	...(MAGPIE_FALLBACK_MODELS.length > 0 ? [MAGPIE_PROVIDER_ID] : []),
]);

/**
 * Lightweight JSON check for warm launches: returns true only when setup has
 * already been completed, `currentModelSpec` is non-Pro, `auth.json` is valid
 * JSON, the configured provider is either listed with `modelId` in `models.json`
 * or a known built-in provider, and it has valid credentials. Any uncertainty
 * returns false so callers fall back to full `ModelRuntime` validation.
 */
export function canSkipModelRuntimeValidationFast(
	currentModelSpec: string | undefined,
	authPath: string,
	env: NodeJS.ProcessEnv = process.env,
	options?: { setupCompleted?: boolean; modelsJson?: Record<string, unknown> | null | undefined },
): boolean {
	const setupCompleted = options?.setupCompleted ?? hasCompletedSetupFast(authPath);
	if (!currentModelSpec || !setupCompleted) return false;
	if (isProClassModelSpecFast(currentModelSpec)) return false;
	const baseSpec = stripThinkingSuffix(currentModelSpec.trim()), slashIndex = baseSpec.indexOf("/");
	if (slashIndex <= 0 || slashIndex === baseSpec.length - 1) return false;
	const provider = baseSpec.slice(0, slashIndex);
	const modelId = baseSpec.slice(slashIndex + 1);

	let authData: Record<string, unknown> = {};
	try {
		const parsed = parseJsonText(readFileSync(authPath, "utf8"));
		if (!isRecord(parsed)) return false;
		authData = parsed;
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
			// Malformed auth.json must fall through to ModelRuntime so the exact error is reported.
			return false;
		}
	}

	let modelsProvider: Record<string, unknown> | undefined;
	if (options && "modelsJson" in options) {
		if (options.modelsJson === undefined) return false;
		if (options.modelsJson && isRecord(options.modelsJson.providers) && isRecord(options.modelsJson.providers[provider])) {
			modelsProvider = options.modelsJson.providers[provider];
		}
	} else {
		const modelsParsed = readModelsJsonFast(authPath);
		if (modelsParsed === undefined) return false;
		if (modelsParsed && isRecord(modelsParsed.providers) && isRecord(modelsParsed.providers[provider])) {
			modelsProvider = modelsParsed.providers[provider];
		}
	}

	let listedInModelsJson = false;
	if (modelsProvider && Array.isArray(modelsProvider.models)) {
		listedInModelsJson = modelsProvider.models.some((entry) => isRecord(entry) && entry.id === modelId);
		if (!listedInModelsJson) return false;
	}
	if (!listedInModelsJson && !KNOWN_BUILTIN_MODEL_PROVIDERS.has(provider)) {
		return false;
	}

	if (hasValidAuthEntry(authData[provider], env)) return true;
	if (modelsProvider && resolveInlineApiKey(modelsProvider.apiKey, env)) return true;

	if (provider === MAGPIE_PROVIDER_ID) {
		const magpieKey = readEnvVarCaseAware(env, "MAGPIE_API_KEY");
		if (typeof magpieKey === "string" && magpieKey.trim().length > 0) return true;
	}

	const envHint = PI_PROVIDER_ENV_HINTS[provider];
	if (envHint) {
		const candidateVars = envHint.split("/").map((part) => part.trim()).filter(Boolean);
		if (candidateVars.some((varName) => {
			const val = readEnvVarCaseAware(env, varName);
			return typeof val === "string" && val.trim().length > 0;
		})) {
			return true;
		}
	}

	return false;
}
