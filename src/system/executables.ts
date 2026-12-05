import { accessSync, constants as fsConstants, existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";

const isWindows = process.platform === "win32";
const isLinux = process.platform === "linux";
const programFiles = process.env.PROGRAMFILES ?? "C:\\Program Files";
const localAppData = process.env.LOCALAPPDATA ?? "";

export const PANDOC_FALLBACK_PATHS = isWindows
	? [`${programFiles}\\Pandoc\\pandoc.exe`]
	: ["/opt/homebrew/bin/pandoc", "/usr/local/bin/pandoc"];

export const BREW_FALLBACK_PATHS = isWindows
	? []
	: ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"];

export const BROWSER_FALLBACK_PATHS = isWindows
	? [
			`${programFiles}\\Google\\Chrome\\Application\\chrome.exe`,
			`${programFiles} (x86)\\Google\\Chrome\\Application\\chrome.exe`,
			`${localAppData}\\Google\\Chrome\\Application\\chrome.exe`,
			`${programFiles}\\Microsoft\\Edge\\Application\\msedge.exe`,
			`${programFiles} (x86)\\Microsoft\\Edge\\Application\\msedge.exe`,
			`${programFiles}\\BraveSoftware\\Brave-Browser\\Application\\brave.exe`,
			`${localAppData}\\BraveSoftware\\Brave-Browser\\Application\\brave.exe`,
		]
	: isLinux
		? [
				"/usr/bin/google-chrome",
				"/usr/bin/google-chrome-stable",
				"/usr/bin/chromium",
				"/usr/bin/chromium-browser",
				"/snap/bin/chromium",
				"/usr/bin/microsoft-edge",
				"/usr/bin/brave-browser",
				"/opt/google/chrome/chrome",
			]
		: ["/Applications", `${homedir()}/Applications`].flatMap((dir) => [
				`${dir}/Google Chrome.app/Contents/MacOS/Google Chrome`,
				`${dir}/Chromium.app/Contents/MacOS/Chromium`,
				`${dir}/Brave Browser.app/Contents/MacOS/Brave Browser`,
				`${dir}/Microsoft Edge.app/Contents/MacOS/Microsoft Edge`,
			]);

export const BROWSER_COMMANDS = [
	"google-chrome",
	"google-chrome-stable",
	"chromium",
	"chromium-browser",
	"microsoft-edge",
	"brave-browser",
];

export const MERMAID_FALLBACK_PATHS = isWindows
	? []
	: ["/opt/homebrew/bin/mmdc", "/usr/local/bin/mmdc"];

function findInFallbackPaths(fallbackPaths: string[]): string | undefined {
	for (const candidate of fallbackPaths) {
		if (existsSync(candidate)) {
			return candidate;
		}
	}
	return undefined;
}

function isFileSync(candidate: string): boolean {
	try {
		return statSync(candidate).isFile();
	} catch {
		return false;
	}
}

function isExecutableFilePosixSync(candidate: string): boolean {
	try {
		accessSync(candidate, fsConstants.X_OK);
		return statSync(candidate).isFile();
	} catch {
		return false;
	}
}

type WindowsDirIndexEntry = Set<string> | "fallback" | null;
type WindowsDirIndex = Map<string, WindowsDirIndexEntry>;

function readEnvCaseInsensitive(env: NodeJS.ProcessEnv, key: string): string | undefined {
	if (Object.hasOwn(env, key) && env[key] !== undefined) return env[key];
	if (isWindows && env === process.env) return undefined;
	const lower = key.toLowerCase();
	for (const entryKey of Object.keys(env)) {
		if (entryKey.toLowerCase() === lower && env[entryKey] !== undefined) return env[entryKey];
	}
	return undefined;
}

function getWindowsDirEntries(
	dir: string,
	dirIndex: WindowsDirIndex,
	readDir: (path: string) => string[] = readdirSync,
): WindowsDirIndexEntry {
	const cached = dirIndex.get(dir);
	if (cached !== undefined) return cached;
	try {
		const entries = readDir(dir);
		const set = new Set<string>();
		for (let i = 0; i < entries.length; i += 1) {
			set.add(entries[i]!.toLowerCase());
		}
		dirIndex.set(dir, set);
		return set;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		// Only cache definite absence on ENOENT/ENOTDIR; traverse-only dirs (EACCES/EPERM)
		// can still serve executables when probed directly via statSync.
		const entry: WindowsDirIndexEntry = code === "ENOENT" || code === "ENOTDIR" ? null : "fallback";
		dirIndex.set(dir, entry);
		return entry;
	}
}

export type WindowsPathLookupOptions = {
	env?: NodeJS.ProcessEnv;
	fileExists?: (path: string) => boolean;
	dirIndex?: WindowsDirIndex;
	readDir?: (dir: string) => string[];
};

/**
 * Pure-JS Windows executable lookup across PATH + PATHEXT without spawning
 * `cmd /c where` (~64ms saved per lookup). Uses a lazy per-directory `readdirSync`
 * index when no custom `fileExists` predicate is injected (~5-12x fewer syscalls).
 */
export function resolveWindowsExecutableOnPath(
	name: string,
	options: WindowsPathLookupOptions = {},
): string | undefined {
	const trimmed = name.trim();
	if (!trimmed) return undefined;

	const env = options.env ?? process.env;
	const customExists = options.fileExists;
	const fileExists = customExists ?? isFileSync;
	const rawPathext = readEnvCaseInsensitive(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD";
	const pathext = rawPathext
		.split(";")
		.map((ext) => ext.trim().toLowerCase())
		.filter(Boolean)
		.map((ext) => (ext.startsWith(".") ? ext : `.${ext}`));
	const lowerName = trimmed.toLowerCase();
	const hasKnownExt = pathext.some((ext) => lowerName.endsWith(ext));
	const candidateNames = hasKnownExt
		? [trimmed]
		: [...pathext.map((ext) => `${trimmed}${ext}`), trimmed];

	if (trimmed.includes("\\") || trimmed.includes("/")) {
		for (const candidate of candidateNames) {
			if (fileExists(candidate)) return candidate;
		}
		return undefined;
	}

	const rawPath = readEnvCaseInsensitive(env, "PATH") ?? "";
	const pathDirs = rawPath
		.split(";")
		.map((dir) => dir.trim().replace(/^"(.*)"$/, "$1").trim())
		.filter(Boolean);

	if (customExists && !options.readDir) {
		for (const dir of pathDirs) {
			for (const entryName of candidateNames) {
				const candidate = win32.join(dir, entryName);
				if (customExists(candidate)) return candidate;
			}
		}
		return undefined;
	}

	const lowerCandidateNames = candidateNames.map((entryName) => entryName.toLowerCase());
	const dirIndex = options.dirIndex ?? new Map<string, WindowsDirIndexEntry>();
	const probeFile = customExists ?? isFileSync;
	for (const dir of pathDirs) {
		const entries = getWindowsDirEntries(dir, dirIndex, options.readDir);
		if (entries === null) continue;
		if (entries === "fallback") {
			for (let i = 0; i < candidateNames.length; i += 1) {
				const candidate = win32.join(dir, candidateNames[i]!);
				if (probeFile(candidate)) return candidate;
			}
			continue;
		}
		for (let i = 0; i < lowerCandidateNames.length; i += 1) {
			if (!entries.has(lowerCandidateNames[i]!)) continue;
			const candidate = win32.join(dir, candidateNames[i]!);
			if (probeFile(candidate)) return candidate;
		}
	}
	return undefined;
}

function resolvePosixExecutableOnPath(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
	const trimmed = name.trim();
	if (!trimmed) return undefined;
	if (trimmed.includes("/")) {
		return isExecutableFilePosixSync(trimmed) ? trimmed : undefined;
	}
	const rawPath = env.PATH;
	if (!rawPath) return undefined;
	for (const rawDir of rawPath.split(":")) {
		const candidate = rawDir === "" ? `./${trimmed}` : posix.join(rawDir, trimmed);
		if (isExecutableFilePosixSync(candidate)) return candidate;
	}
	return undefined;
}

function resolveExecutableWithIndex(
	name: string,
	fallbackPaths: string[],
	dirIndex?: WindowsDirIndex,
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	const fallback = findInFallbackPaths(fallbackPaths);
	if (fallback) return fallback;
	if (isWindows) {
		return resolveWindowsExecutableOnPath(name, { env, dirIndex });
	}
	return resolvePosixExecutableOnPath(name, env);
}

export function resolveExecutable(name: string, fallbackPaths: string[] = []): string | undefined {
	return resolveExecutableWithIndex(name, fallbackPaths);
}

export async function resolveExecutableAsync(name: string, fallbackPaths: string[] = []): Promise<string | undefined> {
	return resolveExecutableWithIndex(name, fallbackPaths);
}

export type BrowserLookupOptions = {
	fallbackPaths?: string[];
	fileExists?: (path: string) => boolean;
	resolveCommand?: (name: string) => string | undefined;
};

export function resolveBrowser({
	fallbackPaths = BROWSER_FALLBACK_PATHS,
	fileExists = existsSync,
	resolveCommand,
}: BrowserLookupOptions = {}): string | undefined {
	const fallback = fallbackPaths.find((candidate) => fileExists(candidate));
	if (fallback) {
		return fallback;
	}
	const dirIndex: WindowsDirIndex | undefined = resolveCommand ? undefined : new Map();
	const lookup = resolveCommand ?? ((name: string) => resolveExecutableWithIndex(name, [], dirIndex));
	for (const name of BROWSER_COMMANDS) {
		const resolved = lookup(name);
		if (resolved) {
			return resolved;
		}
	}
	return undefined;
}

export async function resolveBrowserAsync(): Promise<string | undefined> {
	return resolveBrowser();
}

export type ResolvedExecutables = {
	pandoc: string | undefined;
	mermaid: string | undefined;
	browser: string | undefined;
};

export type ResolveAllExecutablesOptions = {
	skipFromEnv?: boolean;
	env?: NodeJS.ProcessEnv;
};

export async function resolveAllExecutables(options: ResolveAllExecutablesOptions = {}): Promise<ResolvedExecutables> {
	const env = options.env ?? process.env;
	const skipFromEnv = options.skipFromEnv === true;
	const dirIndex: WindowsDirIndex = new Map();
	const envPandoc = isWindows ? readEnvCaseInsensitive(env, "PANDOC_PATH") : env.PANDOC_PATH;
	const envMermaid = isWindows ? readEnvCaseInsensitive(env, "MERMAID_CLI_PATH") : env.MERMAID_CLI_PATH;
	const envBrowser = isWindows ? readEnvCaseInsensitive(env, "PUPPETEER_EXECUTABLE_PATH") : env.PUPPETEER_EXECUTABLE_PATH;
	const pandoc = skipFromEnv && envPandoc !== undefined
		? envPandoc
		: resolveExecutableWithIndex("pandoc", PANDOC_FALLBACK_PATHS, dirIndex, env);
	const mermaid = skipFromEnv && envMermaid !== undefined
		? envMermaid
		: resolveExecutableWithIndex("mmdc", MERMAID_FALLBACK_PATHS, dirIndex, env);
	let browser: string | undefined;
	if (skipFromEnv && envBrowser !== undefined) {
		browser = envBrowser;
	} else {
		browser = findInFallbackPaths(BROWSER_FALLBACK_PATHS);
		if (!browser) {
			for (const name of BROWSER_COMMANDS) {
				const resolved = resolveExecutableWithIndex(name, [], dirIndex, env);
				if (resolved) {
					browser = resolved;
					break;
				}
			}
		}
	}
	return { pandoc, mermaid, browser };
}
