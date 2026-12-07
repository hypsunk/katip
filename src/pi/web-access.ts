import { execFile, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { parseJsonText, readJsonFile } from "../config/json-file.js";
import { getKatipAgentDir, getKatipHome } from "../config/paths.js";
import { findWindowsPython } from "./runtime.js";

// pi-web-access's search providers (SEARCH_PROVIDERS in its gemini-search.ts;
// a test keeps this list in step with the installed package).
export const PI_WEB_SEARCH_PROVIDERS = [
	"auto", "all", "openai", "brave", "parallel", "parallel-mcp", "tinyfish", "search1api", "searchinfinity", "querit",
	"tavily", "you", "firecrawl", "jina", "searxng", "degoog", "duckduckgo", "perplexity", "gemini", "kimi", "exa",
	"serpdive", "kagi", "ollama", "anysearch", "xai", "mistral", "brightdata", "serpbase", "serpapi", "serper", "serply",
	"valyu", "bocha", "xcrawl", "baizhi", "zai", "keenable", "ceramic", "deepseek", "linkup", "ninerouter",
	"cloudflare", "searchapi", "outcrawl", "sofya", "cloro", "autom", "specstream", "tabstack",
] as const;
export type PiWebSearchProvider = (typeof PI_WEB_SEARCH_PROVIDERS)[number];

// The web-search.json field holding a provider's key (searxng and ninerouter take their base URL);
// undefined for providers with nothing to set.
export function searchProviderKeyField(provider: PiWebSearchProvider): string | undefined {
	if (provider === "auto" || provider === "all" || provider === "duckduckgo" || provider === "kimi") return undefined;
	if (provider === "parallel-mcp") return "parallelApiKey";
	if (provider === "searxng") return "searxngBaseUrl";
	if (provider === "ninerouter") return "ninerouterBaseUrl";
	return `${provider}ApiKey`;
}

const ROUTE_LABELS: Partial<Record<PiWebSearchProvider, string>> = { auto: "Otomatik", all: "Tümü", perplexity: "Perplexity", exa: "Exa", gemini: "Gemini" };
export type PiWebSearchWorkflow = "none" | "summary-review";

// pi-web-access sends `OpenAI File Downloader, XaiImageApiFetch/1.0` unless
// web-search.json sets fetchContent.userAgent. Many sites answer that UA with
// 403, so KATIP recommends a regular Chromium UA in docs and in `katip ara durum`.
export const KATIP_RECOMMENDED_FETCH_USER_AGENT =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
// pi-web-access builds this header itself (no config key); the browser branch
// ends in */*;q=0.8 so content-negotiating servers do not answer with 406.
// The test pins this contract against the installed package.
export const PI_WEB_FETCH_ACCEPT =
	"text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
// fetchRouting.providers default in pi-web-access; jina is present but stays
// inactive for http(s) URLs until allowRemoteHostedProviders is true.
export const PI_WEB_DEFAULT_FETCH_PROVIDERS = [
	"http", "firecrawl", "crawl4ai", "jina", "tinyfish", "search1api", "querit",
	"kagi", "ollama", "parallel", "brightdata", "gemini",
] as const;

export type PiWebAccessConfig = Record<string, unknown> & {
	route?: PiWebSearchProvider;
	provider?: PiWebSearchProvider;
	searchProvider?: PiWebSearchProvider;
	workflow?: PiWebSearchWorkflow;
	perplexityApiKey?: string;
	exaApiKey?: string;
	geminiApiKey?: string;
	allowBrowserCookies?: boolean;
	browserCookies?: { profile?: string };
	fetchContent?: { userAgent?: string; redirects?: string; domainPolicy?: { allow?: string[]; deny?: string[] } };
	fetchRouting?: { providers?: string[]; allowRemoteHostedProviders?: boolean };
};

export type PiWebAccessStatus = {
	configPath: string;
	configExists: boolean;
	searchProvider: PiWebSearchProvider;
	requestProvider: PiWebSearchProvider;
	workflow: PiWebSearchWorkflow;
	perplexityConfigured: boolean;
	exaConfigured: boolean;
	geminiApiConfigured: boolean;
	chromeProfile?: string;
	geminiBrowserEnabled: boolean;
	routeLabel: string;
	// Search providers with a saved API key in web-search.json.
	configuredKeys: string[];
	// Effective fetch_content settings. `null` means the package default (not a browser UA).
	fetchUserAgent: string | null;
	fetchProviders: string[];
	remoteHostedFetchEnabled: boolean;
	note: string;
};

// pi-web-access reads web-search.json from PI_CODING_AGENT_DIR.
export function getPiWebSearchConfigPath(home?: string): string {
	const katipHome = home ? resolve(home, ".katip") : getKatipHome();
	return resolve(getKatipAgentDir(katipHome), "web-search.json");
}

function normalizeProvider(value: unknown): PiWebSearchProvider | undefined {
	return (PI_WEB_SEARCH_PROVIDERS as readonly unknown[]).includes(value) ? (value as PiWebSearchProvider) : undefined;
}

function normalizeWorkflow(value: unknown): PiWebSearchWorkflow | undefined {
	return value === "none" || value === "summary-review" ? value : undefined;
}

function normalizeNonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export function loadPiWebAccessConfig(configPath = getPiWebSearchConfigPath()): PiWebAccessConfig {
	if (!existsSync(configPath)) {
		return {};
	}

	try {
		const parsed = readJsonFile(configPath) as PiWebAccessConfig;
		return parsed && typeof parsed === "object" ? parsed : {};
	} catch {
		return {};
	}
}

export function savePiWebAccessConfig(
	updates: Partial<Record<keyof PiWebAccessConfig, unknown>>,
	configPath = getPiWebSearchConfigPath(),
): void {
	const merged: Record<string, unknown> = { ...loadPiWebAccessConfig(configPath) };
	for (const [key, value] of Object.entries(updates)) {
		if (value === undefined) {
			delete merged[key];
		} else {
			merged[key] = value;
		}
	}

	mkdirSync(dirname(configPath), { recursive: true });
	writeFileSync(configPath, JSON.stringify(merged, null, 2) + "\n", "utf8");
	// web-search.json can contain provider API keys; default to user-only permissions.
	try {
		chmodSync(configPath, 0o600);
	} catch {
		// ignore permission errors (best-effort)
	}
}

/**
 * Seeds `~/.katip/agent/web-search.json` with KATIP's recommended browser
 * User-Agent when the file does not exist yet. Existing user configs are never
 * overwritten or modified, and remote hosted fallback providers stay opt-in
 * (`allowRemoteHostedProviders: false`).
 */
export function ensureKatipWebSearchConfig(
	configPath = getPiWebSearchConfigPath(),
): { created: boolean; configPath: string } {
	if (existsSync(configPath)) {
		return { created: false, configPath };
	}

	const seeded: PiWebAccessConfig = {
		fetchContent: {
			userAgent: KATIP_RECOMMENDED_FETCH_USER_AGENT,
		},
		fetchRouting: {
			allowRemoteHostedProviders: false,
		},
	};

	mkdirSync(dirname(configPath), { recursive: true });
	try {
		writeFileSync(configPath, JSON.stringify(seeded, null, 2) + "\n", {
			encoding: "utf8",
			mode: 0o600,
			flag: "wx",
		});
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") {
			return { created: false, configPath };
		}
		throw error;
	}
	try {
		chmodSync(configPath, 0o600);
	} catch {
		// ignore permission errors (best-effort)
	}
	return { created: true, configPath };
}

/**
 * Rewrites only the approved credential fields to their canonical `$ENV`
 * references. The file must still be the exact text the wizard read; a changed
 * or broken file is left untouched instead of being merged from a tolerant read.
 */
export function savePiWebAccessCredentialReferences(
	updates: Readonly<Record<string, string>>,
	expectedSource: string | undefined,
	configPath = getPiWebSearchConfigPath(),
): boolean {
	const entries = Object.entries(updates);
	if (entries.length === 0) return true;
	if (expectedSource === undefined) return false;

	let current: string;
	try {
		current = readFileSync(configPath, "utf8");
	} catch {
		return false;
	}
	if (current !== expectedSource) return false;

	let parsed: unknown;
	try {
		parsed = parseJsonText(current);
	} catch {
		return false;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;

	const merged: Record<string, unknown> = { ...(parsed as Record<string, unknown>) };
	for (const [field, reference] of entries) {
		if (!/^\$[A-Za-z_][A-Za-z0-9_]*$/.test(reference)) return false;
		merged[field] = reference;
	}

	const directory = dirname(configPath);
	const temp = resolve(directory, `.web-search.${process.pid}.${randomUUID()}.tmp`);
	try {
		mkdirSync(directory, { recursive: true });
		writeFileSync(temp, JSON.stringify(merged, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
		try {
			chmodSync(temp, 0o600);
		} catch {
			// Windows has no POSIX mode bits; the file is still user-owned.
		}
		renameSync(temp, configPath);
		return true;
	} catch {
		try {
			rmSync(temp, { force: true });
		} catch {
			// The temp file is already gone or unreachable.
		}
		return false;
	}
}

function formatRouteNote(provider: PiWebSearchProvider): string {
	if (provider === "auto") return "Pi web-access, anahtarınızın veya oturumunuzun bulunduğu arama sağlayıcıları arasından seçim yapar. Tarayıcı çerezleriyle yedek erişim yalnızca açıkça etkinleştirilirse kullanılır.";
	if (provider === "all") return "Pi web-access, uygun tüm sağlayıcılarda aynı anda arama yapar.";
	return `Pi web-access, arama için ${ROUTE_LABELS[provider] ?? provider} kullanacak.`;
}

export function getPiWebAccessStatus(
	config: PiWebAccessConfig = loadPiWebAccessConfig(),
	configPath = getPiWebSearchConfigPath(),
): PiWebAccessStatus {
	const searchProvider =
		normalizeProvider(config.searchProvider) ?? normalizeProvider(config.route) ?? normalizeProvider(config.provider) ?? "auto";
	const requestProvider = normalizeProvider(config.provider) ?? normalizeProvider(config.route) ?? searchProvider;
	const workflow = normalizeWorkflow(config.workflow) ?? "none";
	const perplexityConfigured = Boolean(normalizeNonEmptyString(config.perplexityApiKey));
	const exaConfigured = Boolean(normalizeNonEmptyString(config.exaApiKey));
	const geminiApiConfigured = Boolean(normalizeNonEmptyString(config.geminiApiKey));
	const chromeProfile = normalizeNonEmptyString(config.browserCookies?.profile);
	const geminiBrowserEnabled = config.allowBrowserCookies === true;
	const effectiveProvider = searchProvider;
	const configuredFetchProviders = Array.isArray(config.fetchRouting?.providers)
		? config.fetchRouting.providers.filter((provider): provider is string => typeof provider === "string" && provider.trim().length > 0)
		: [];
	const fetchProviders = configuredFetchProviders.length > 0 ? configuredFetchProviders : [...PI_WEB_DEFAULT_FETCH_PROVIDERS];
	const configuredKeys = PI_WEB_SEARCH_PROVIDERS.filter((provider) => {
		const field = searchProviderKeyField(provider);
		return field !== undefined && field.endsWith("ApiKey") && Boolean(normalizeNonEmptyString(config[field]));
	}).filter((provider) => provider !== "parallel-mcp");

	return {
		configPath,
		configExists: existsSync(configPath),
		searchProvider,
		requestProvider,
		workflow,
		perplexityConfigured,
		exaConfigured,
		geminiApiConfigured,
		chromeProfile,
		geminiBrowserEnabled,
		configuredKeys,
		fetchUserAgent: normalizeNonEmptyString(config.fetchContent?.userAgent) ?? null,
		fetchProviders,
		remoteHostedFetchEnabled: config.fetchRouting?.allowRemoteHostedProviders === true,
		routeLabel: ROUTE_LABELS[effectiveProvider] ?? effectiveProvider,
		note: formatRouteNote(effectiveProvider),
	};
}

/**
 * One-line, value-free guidance for the two fetch_content settings KATIP ships
 * recommendations for. Returned only while something is missing, so `katip ara
 * durum` and `katip tani` stay quiet once the user applied the example.
 */
export function fetchContentSetupHint(status: PiWebAccessStatus): string | undefined {
	if (status.fetchUserAgent && status.remoteHostedFetchEnabled) return undefined;
	const fields: string[] = [];
	if (!status.fetchUserAgent) fields.push(`"fetchContent": { "userAgent": "${KATIP_RECOMMENDED_FETCH_USER_AGENT}" }`);
	if (!status.remoteHostedFetchEnabled) fields.push(`"fetchRouting": { "allowRemoteHostedProviders": true }`);
	return `fetch_content için ${status.configPath} içine ekleyin: ${fields.join(", ")} (Jina/uzak yedek URL'leri üçüncü tarafa iletir; istemiyorsanız yalnız UA alanını ekleyin)`;
}

export function formatPiWebAccessDoctorLines(
	status: PiWebAccessStatus = getPiWebAccessStatus(),
): string[] {
	const configPathSuffix = status.configExists ? "" : " (henüz oluşturulmadı)";
	const lines = [
		"web erişimi: pi-web-access",
		`  arama yolu: ${status.routeLabel}`,
		`  istek yolu: ${ROUTE_LABELS[status.requestProvider] ?? status.requestProvider}`,
		`  arama iş akışı: ${status.workflow === "summary-review" ? "özet incelemesi" : "yok"}`,
		`  kayıtlı API anahtarları: ${status.configuredKeys.join(", ") || "yok"}`,
		`  Gemini tarayıcı yedeği: ${status.geminiBrowserEnabled ? "etkin" : "devre dışı"}`,
		`  fetch_content UA: ${status.fetchUserAgent ? "tarayıcı UA ayarlı" : "paket varsayılanı (403 riski)"}`,
		`  fetch_content yedeği: ${status.remoteHostedFetchEnabled ? "uzak sağlayıcılar açık" : "yalnız yerel HTTP"}`,
		`  yapılandırma yolu: ${status.configPath}${configPathSuffix}`,
		`  not: ${status.note}`,
	];
	if (status.geminiBrowserEnabled && status.chromeProfile) {
		lines.splice(6, 0, `  Gemini tarayıcı profili: ${status.chromeProfile}`);
	}
	const fetchHint = fetchContentSetupHint(status);
	if (fetchHint) lines.push(`  ipucu: ${fetchHint}`);
	if (!status.configExists) {
		lines.push("  ipucu: web aramasını yapılandırmak için `katip ara ayarla <saglayici> [api-anahtari]` çalıştırın (`katip ara ayarla` sağlayıcıları listeler)");
	}
	return lines;
}

export const SCRAPLING_INSTALL_HINT = "pip install scrapling curl_cffi";

export type ScraplingRuntimeStatus = {
	available: boolean;
	pythonCommand: string | null;
	missingPackages: string[];
	installHint: string;
};

const SCRAPLING_PROBE_CODE =
	"import importlib.util, json; pkgs = ['scrapling', 'curl_cffi']; print(json.dumps([p for p in pkgs if importlib.util.find_spec(p) is None]))";

function resolveScraplingCandidates(platform: NodeJS.Platform, explicit?: string[]): string[] {
	return explicit ?? (platform === "win32" ? [findWindowsPython() ?? "python"] : ["python3", "python"]);
}

function parseScraplingMissingPackages(stdout: string): string[] | undefined {
	try {
		const parsed = JSON.parse(stdout.trim()) as unknown;
		if (Array.isArray(parsed)) {
			return parsed.filter((item): item is string => typeof item === "string");
		}
	} catch {
		// Bir sonraki adaya geç
	}
	return undefined;
}

/**
 * İsteğe bağlı yerel Scrapling HTTP/TLS (`scrapling` + `curl_cffi`) yedek
 * ortamını denetler. Eksik olması asla hata değildir.
 */
export function probeScraplingRuntime(options: {
	platform?: NodeJS.Platform;
	candidates?: string[];
	runProbe?: (command: string) => { ok: boolean; stdout: string };
} = {}): ScraplingRuntimeStatus {
	const platform = options.platform ?? process.platform;
	const candidates = resolveScraplingCandidates(platform, options.candidates);
	const runProbe = options.runProbe ?? ((command: string) => {
		const res = spawnSync(command, ["-c", SCRAPLING_PROBE_CODE], {
			encoding: "utf8",
			env: { ...process.env, PYTHONUTF8: "1" },
			timeout: 5_000,
			windowsHide: true,
		});
		return { ok: !res.error && res.status === 0, stdout: res.stdout ?? "" };
	});

	let foundPython: string | null = null;
	let missingPackages = ["scrapling", "curl_cffi"];

	for (const candidate of candidates) {
		const res = runProbe(candidate);
		if (!res.ok) continue;
		foundPython = candidate;
		const parsed = parseScraplingMissingPackages(res.stdout);
		if (parsed) {
			missingPackages = parsed;
			if (missingPackages.length === 0) {
				return {
					available: true,
					pythonCommand: candidate,
					missingPackages: [],
					installHint: SCRAPLING_INSTALL_HINT,
				};
			}
		}
	}

	return {
		available: false,
		pythonCommand: foundPython,
		missingPackages,
		installHint: SCRAPLING_INSTALL_HINT,
	};
}

/** Asynchronous variant of `probeScraplingRuntime` so `katip tani` can overlap probes. */
export async function probeScraplingRuntimeAsync(options: {
	platform?: NodeJS.Platform;
	candidates?: string[];
} = {}): Promise<ScraplingRuntimeStatus> {
	const platform = options.platform ?? process.platform;
	const candidates = resolveScraplingCandidates(platform, options.candidates);
	const env = { ...process.env, PYTHONUTF8: "1" };

	let foundPython: string | null = null;
	let missingPackages = ["scrapling", "curl_cffi"];

	for (const candidate of candidates) {
		const res = await new Promise<{ ok: boolean; stdout: string }>((resolvePromise) => {
			execFile(candidate, ["-c", SCRAPLING_PROBE_CODE], { encoding: "utf8", env, timeout: 5_000, windowsHide: true }, (error, stdout) => {
				resolvePromise({ ok: !error, stdout: stdout ?? "" });
			});
		});
		if (!res.ok) continue;
		foundPython = candidate;
		const parsed = parseScraplingMissingPackages(res.stdout);
		if (parsed) {
			missingPackages = parsed;
			if (missingPackages.length === 0) {
				return {
					available: true,
					pythonCommand: candidate,
					missingPackages: [],
					installHint: SCRAPLING_INSTALL_HINT,
				};
			}
		}
	}

	return {
		available: false,
		pythonCommand: foundPython,
		missingPackages,
		installHint: SCRAPLING_INSTALL_HINT,
	};
}

export function formatScraplingDoctorLine(status: ScraplingRuntimeStatus): string {
	if (status.available) {
		return `Scrapling TLS web yedeği (isteğe bağlı): hazır (${status.pythonCommand ?? "python"})`;
	}
	const detail = status.pythonCommand
		? `eksik paketler: ${status.missingPackages.join(", ")}`
		: "Python/scrapling bulunamadı";
	return `Scrapling TLS web yedeği (isteğe bağlı): kurulu değil (${detail}; kurmak için: ${status.installHint})`;
}
