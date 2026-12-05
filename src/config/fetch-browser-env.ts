import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, posix, resolve, win32 } from "node:path";

import { BROWSER_FALLBACK_PATHS } from "../system/executables.js";
import { createEnvFallbackReader } from "./env-file.js";
import { expandHomePath } from "./paths.js";

// Shared with SciDB: both optional opt-in browser features read the same
// explicit Chrome/Edge path overrides (no CAPTCHA/WAF bypass).
const CHROME_PATH_KEYS = ["KATIP_CHROME_PATH", "PUPPETEER_EXECUTABLE_PATH"] as const;

const PATH_CHROME_COMMANDS: Partial<Record<NodeJS.Platform, string[]>> = {
	win32: ["chrome.exe", "msedge.exe", "brave.exe"],
	darwin: [],
	linux: ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "brave-browser"],
};

export const DEFAULT_FETCH_BROWSER_PROFILE = "fetch-browser/profile";
export const DEFAULT_FETCH_BROWSER_TIMEOUT_MS = 60_000;
export const MIN_FETCH_BROWSER_TIMEOUT_MS = 5_000;
export const MAX_FETCH_BROWSER_TIMEOUT_MS = 180_000;
export const DEFAULT_FETCH_BROWSER_MAX_PDF_MB = 25;
const RESERVED_CDP_PORT = 9222;

export type FetchBrowserConfig = {
	enabled: boolean;
	headless: boolean;
	chromePath: string | undefined;
	profileDir: string;
	port: number;
	timeoutMs: number;
	maxPdfMb: number;
};

export type FetchBrowserEnvSource = NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv);

export type ResolveChromeOptions = {
	readKey?: (key: string) => string | undefined;
	platform?: NodeJS.Platform;
	fallbackPaths?: readonly string[];
	pathDelimiter?: string;
};

function readEnvValue(env: NodeJS.ProcessEnv, key: string, caseInsensitive = process.platform === "win32"): string | undefined {
	if (Object.hasOwn(env, key) && env[key] !== undefined) return env[key];
	if (!caseInsensitive || (env === process.env && process.platform === "win32")) return undefined;
	const target = key.toUpperCase();
	for (const [entryKey, value] of Object.entries(env)) {
		if (value !== undefined && entryKey.toUpperCase() === target) return value;
	}
	return undefined;
}

function makeConfigEnvReader(env: NodeJS.ProcessEnv, caseInsensitive = process.platform === "win32"): (key: string) => string | undefined {
	if (env !== process.env) {
		return (key: string) => readEnvValue(env, key, caseInsensitive);
	}
	const fallbackReader = createEnvFallbackReader(env);
	let fallbackBroken = false;
	return (key: string) => {
		if (fallbackBroken) return readEnvValue(env, key, caseInsensitive);
		try {
			return fallbackReader(key);
		} catch {
			fallbackBroken = true;
			return readEnvValue(env, key, caseInsensitive);
		}
	};
}

function parseClampedNumber(raw: string | undefined, fallback: number, min: number, max: number): number {
	const value = raw?.trim();
	if (!value) return fallback;
	const parsed = Number(value);
	if (!Number.isFinite(parsed)) return fallback;
	return Math.min(max, Math.max(min, Math.round(parsed)));
}

export function parseFetchBrowserPort(raw?: string): number | undefined {
	const value = raw?.trim();
	if (!value || !/^\d+$/.test(value)) return undefined;
	const parsed = Number(value);
	if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65_535 || parsed === RESERVED_CDP_PORT) return undefined;
	return parsed;
}

export function parseFetchBrowserTimeoutMs(raw?: string): number {
	return parseClampedNumber(raw, DEFAULT_FETCH_BROWSER_TIMEOUT_MS, MIN_FETCH_BROWSER_TIMEOUT_MS, MAX_FETCH_BROWSER_TIMEOUT_MS);
}

export function parseFetchBrowserMaxPdfMb(raw?: string): number {
	return parseClampedNumber(raw, DEFAULT_FETCH_BROWSER_MAX_PDF_MB, 1, 1_024);
}

export function splitPathDirs(
	rawPath: string | undefined,
	pathDelimiter: string = delimiter,
	stripQuotes = process.platform === "win32",
): string[] {
	if (!rawPath) return [];
	return rawPath
		.split(pathDelimiter)
		.map((dir) => {
			const trimmed = dir.trim();
			return stripQuotes ? trimmed.replace(/^"(.*)"$/, "$1").trim() : trimmed;
		})
		.filter(Boolean);
}

export function resolveChromeExecutablePath(
	env: NodeJS.ProcessEnv = process.env,
	exists: (path: string) => boolean = existsSync,
	options: ResolveChromeOptions = {},
): string | undefined {
	const platform = options.platform ?? process.platform;
	const isWin = platform === "win32";
	const lookup = options.readKey ?? makeConfigEnvReader(env, isWin);
	for (const key of CHROME_PATH_KEYS) {
		const configured = lookup(key)?.trim();
		if (configured && exists(configured)) return configured;
	}
	const fallbacks = options.fallbackPaths ?? BROWSER_FALLBACK_PATHS;
	const known = fallbacks.find((candidate) => candidate && exists(candidate));
	if (known) return known;
	const rawPath = readEnvValue(env, "PATH", isWin);
	const pathDelimiter = options.pathDelimiter ?? (isWin ? ";" : ":");
	const dirs = splitPathDirs(rawPath, pathDelimiter, isWin);
	const joinDir = isWin ? win32.join : posix.join;
	for (const name of PATH_CHROME_COMMANDS[platform] ?? []) {
		for (const dir of dirs) {
			const candidate = joinDir(dir, name);
			if (exists(candidate)) return candidate;
		}
	}
	return undefined;
}

export function getFetchBrowserConfig(
	readEnv: FetchBrowserEnvSource = () => process.env,
	exists: (path: string) => boolean = existsSync,
	options: { platform?: NodeJS.Platform; fallbackPaths?: readonly string[]; pathDelimiter?: string } = {},
): FetchBrowserConfig {
	const env = typeof readEnv === "function" ? readEnv() : readEnv;
	const platform = options.platform ?? process.platform;
	const isWin = platform === "win32";
	const read = makeConfigEnvReader(env, isWin);
	const configuredProfile = read("KATIP_FETCH_BROWSER_PROFILE")?.trim();
	const katipHome = resolve(expandHomePath(read("KATIP_HOME")?.trim() || homedir()), ".katip");
	const profileDir = resolve(
		expandHomePath(configuredProfile || join(katipHome, ".state", DEFAULT_FETCH_BROWSER_PROFILE)),
	);
	const rawEnabled = read("KATIP_FETCH_BROWSER")?.trim().toLowerCase();
	return {
		enabled: rawEnabled === "1" || rawEnabled === "true",
		headless: read("KATIP_FETCH_BROWSER_HEADLESS")?.trim() === "1",
		chromePath: resolveChromeExecutablePath(env, exists, { ...options, readKey: read }),
		profileDir,
		port: parseFetchBrowserPort(read("KATIP_FETCH_BROWSER_PORT")) ?? 0,
		timeoutMs: parseFetchBrowserTimeoutMs(read("KATIP_FETCH_BROWSER_TIMEOUT_MS")),
		maxPdfMb: parseFetchBrowserMaxPdfMb(read("KATIP_FETCH_BROWSER_MAX_PDF_MB")),
	};
}

export function formatFetchBrowserStatus(config: FetchBrowserConfig = getFetchBrowserConfig()): string {
	const chrome = config.chromePath
		? "Chrome bulundu"
		: "Chrome bulunamadı (KATIP_CHROME_PATH ile verilebilir)";
	const mode = config.headless ? "başsız" : "ekran dışı pencere";
	const detail = `${chrome} | ${mode} | zaman aşımı: ${Math.round(config.timeoutMs / 1_000)} sn | en çok: ${config.maxPdfMb} MB`;
	return `fetch_content tarayıcı yedeği: ${config.enabled ? "etkin (yalnız korumasız JS/PDF)" : "devre dışı (isteğe bağlı: KATIP_FETCH_BROWSER=1)"} | ${detail}`;
}
