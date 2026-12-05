import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, resolve, win32 } from "node:path";

import {
	MERMAID_FALLBACK_PATHS,
	PANDOC_FALLBACK_PATHS,
	resolveBrowser,
	resolveExecutable,
	type ResolvedExecutables,
} from "../system/executables.js";
import { normalizeEnvKey, type ProjectEnvContext } from "../config/env-file.js";

// Pi packages shipped as KATIP dependencies and loaded from their install
// paths through settings.json `packages` (Pi's documented local-path source).
export const BUNDLED_PI_PACKAGES = ["pi-subagents", "pi-web-access", "pi-docparser"] as const;

export type PiRuntimeOptions = {
	appRoot: string;
	workingDir: string;
	sessionDir: string;
	katipAgentDir: string;
	katipVersion?: string;
	mode?: "text" | "json" | "rpc";
	thinkingLevel?: string;
	explicitModelSpec?: string;
	piArgs?: string[];
	oneShotPrompt?: string;
	initialPrompt?: string;
	preLaunchNotice?: string;
	// The project `.env` (and global fallback `.env`) this launch loaded; its
	// key names (never values) are handed to Pi so `/kurulum` can drop the file
	// copies it re-reads itself.
	projectEnv?: ProjectEnvContext;
};

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function collectLoadedProjectEnvKeys(projectEnv: ProjectEnvContext): string[] {
	const seen = new Set<string>();
	const loaded: string[] = [];
	const pushIfLoaded = (key: string): void => {
		if (!ENV_KEY_PATTERN.test(key)) return;
		const normalized = normalizeEnvKey(key);
		if (projectEnv.inheritedKeys.has(normalized) || seen.has(normalized)) return;
		seen.add(normalized);
		loaded.push(key);
	};
	for (const key of Object.keys(projectEnv.values)) pushIfLoaded(key);
	if (projectEnv.fallbackValues) {
		for (const key of Object.keys(projectEnv.fallbackValues)) pushIfLoaded(key);
	} else if (projectEnv.fallbackKeys) {
		for (const key of projectEnv.fallbackKeys) pushIfLoaded(key);
	}
	return loaded;
}

const requireCacheByAppRoot = new Map<string, NodeRequire>();
const packageRootHitCache = new Map<string, string>();

function getAppRequire(appRoot: string): NodeRequire {
	let req = requireCacheByAppRoot.get(appRoot);
	if (!req) {
		req = createRequire(resolve(appRoot, "package.json"));
		requireCacheByAppRoot.set(appRoot, req);
	}
	return req;
}

export function resolvePackageRoot(appRoot: string, packageName: string): string | undefined {
	const cacheKey = `${appRoot}\0${packageName}`;
	const cached = packageRootHitCache.get(cacheKey);
	if (cached !== undefined) {
		if (existsSync(resolve(cached, "package.json"))) return cached;
		packageRootHitCache.delete(cacheKey);
	}
	const lookupPaths = getAppRequire(appRoot).resolve.paths(packageName) ?? [];
	const found = lookupPaths
		.map((nodeModulesPath) => resolve(nodeModulesPath, packageName))
		.find((packageRoot) => existsSync(resolve(packageRoot, "package.json")));
	if (found) packageRootHitCache.set(cacheKey, found);
	return found;
}

export function resolvePiCliPath(appRoot: string): string | undefined {
	const piRoot = resolvePackageRoot(appRoot, "@earendil-works/pi-coding-agent");
	if (!piRoot) return undefined;
	const bin = (JSON.parse(readFileSync(resolve(piRoot, "package.json"), "utf8")) as { bin?: Record<string, string> }).bin?.pi;
	return bin ? resolve(piRoot, bin) : undefined;
}

export function getKatipPackageSources(appRoot: string): string[] {
	return [
		appRoot,
		...BUNDLED_PI_PACKAGES.map((packageName) => resolvePackageRoot(appRoot, packageName))
			.filter((packageRoot): packageRoot is string => Boolean(packageRoot)),
	];
}

export function getKatipCommandShimDir(katipAgentDir: string): string {
	return resolve(dirname(katipAgentDir), "bin");
}

export function getKatipCliBinPath(appRoot: string): string {
	return resolve(appRoot, "bin", "katip.js");
}

function shellSingleQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

function writeTextIfChanged(filePath: string, content: string, mode?: number): boolean {
	if (existsSync(filePath)) {
		try {
			if (readFileSync(filePath, "utf8") === content) return false;
		} catch {
			// Rewrite if unreadable
		}
	}
	mkdirSync(dirname(filePath), { recursive: true });
	writeFileSync(filePath, content, mode !== undefined ? { encoding: "utf8", mode } : "utf8");
	if (mode !== undefined) {
		chmodSync(filePath, mode);
	}
	return true;
}

export function isWindowsStorePythonStub(candidatePath: string): boolean {
	return /[\\/]microsoft[\\/]windowsapps(?:[\\/]|$)/iu.test(candidatePath);
}

function python3DirRank(name: string): number {
	const match = /^python3(\d*)$/iu.exec(name);
	if (!match) return -1;
	return match[1] ? Number.parseInt(match[1], 10) : 0;
}

export function findWindowsPython(
	env: NodeJS.ProcessEnv = process.env,
	exists: (path: string) => boolean = existsSync,
	readDir: (path: string) => string[] = (dir) => {
		try {
			return readdirSync(dir);
		} catch {
			return [];
		}
	},
): string | undefined {
	const pathDirs = (env.PATH ?? env.Path ?? "")
		.split(";")
		.map((dir) => dir.trim())
		.filter((dir) => Boolean(dir) && !isWindowsStorePythonStub(dir));

	for (const exeName of ["python.exe", "python3.exe"] as const) {
		for (const dir of pathDirs) {
			const candidate = win32.join(dir, exeName);
			if (!isWindowsStorePythonStub(candidate) && exists(candidate)) {
				return candidate;
			}
		}
	}

	const systemDrive = (env.SystemDrive ?? "C:").replace(/[\\/]+$/u, "");
	const roots = [
		env.LOCALAPPDATA ? win32.join(env.LOCALAPPDATA, "Programs", "Python") : undefined,
		env.ProgramFiles,
		env["ProgramFiles(x86)"],
		`${systemDrive}\\`,
	].filter((dir): dir is string => Boolean(dir));

	for (const root of roots) {
		const subdirs = readDir(root)
			.filter((name) => /^python3\d*$/iu.test(name))
			.sort((a, b) => python3DirRank(b) - python3DirRank(a));
		for (const sub of subdirs) {
			const candidate = win32.join(root, sub, "python.exe");
			if (!isWindowsStorePythonStub(candidate) && exists(candidate)) {
				return candidate;
			}
		}
	}

	return undefined;
}

export type WindowsPythonShimOptions = {
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
	exists?: (path: string) => boolean;
	readDir?: (path: string) => string[];
};

export type WindowsPythonShimResult = {
	pythonPath: string;
	posixShimPath: string;
	cmdShimPath: string;
	written: boolean;
};

// On Windows, `python3` commonly resolves to Microsoft's WindowsApps Store stub
// (which exits 9009 / 49 in Git Bash). When a real `python.exe` exists, place
// idempotent `python3` (Git Bash/MSYS2) and `python3.cmd` shims in `~/.katip/bin`.
export function ensureWindowsPython3Shim(
	shimDir: string,
	options: WindowsPythonShimOptions = {},
): WindowsPythonShimResult | undefined {
	if ((options.platform ?? process.platform) !== "win32") return undefined;
	const pythonPath = findWindowsPython(options.env, options.exists, options.readDir);
	if (!pythonPath) return undefined;

	const posixShimPath = resolve(shimDir, "python3");
	const cmdShimPath = resolve(shimDir, "python3.cmd");
	const posixTarget = pythonPath.replaceAll("\\", "/");
	const posixScript = [
		"#!/bin/sh",
		"export PYTHONUTF8=1",
		`exec ${shellSingleQuote(posixTarget)} "$@"`,
		"",
	].join("\n");
	const cmdTarget = pythonPath.replaceAll('"', "");
	const cmdScript = [
		"@echo off",
		"setlocal",
		'set "PYTHONUTF8=1"',
		`"${cmdTarget}" %*`,
		"",
	].join("\r\n");

	const posixWritten = writeTextIfChanged(posixShimPath, posixScript, 0o755);
	const cmdWritten = writeTextIfChanged(cmdShimPath, cmdScript);
	return { pythonPath, posixShimPath, cmdShimPath, written: posixWritten || cmdWritten };
}

export function ensureKatipCommandShim(appRoot: string, katipAgentDir: string): string {
	const shimDir = getKatipCommandShimDir(katipAgentDir);
	const shimPath = resolve(shimDir, "katip");
	const katipBinPath = getKatipCliBinPath(appRoot);
	const script = [
		"#!/bin/sh",
		'KATIP_NODE="${KATIP_NODE_EXECUTABLE:-node}"',
		'KATIP_BIN="${KATIP_BIN_PATH:-}"',
		'if [ -z "$KATIP_BIN" ]; then',
		`\tKATIP_BIN=${shellSingleQuote(katipBinPath)}`,
		"fi",
		'exec "$KATIP_NODE" "$KATIP_BIN" "$@"',
		"",
	].join("\n");

	writeTextIfChanged(shimPath, script, 0o755);
	if (process.platform === "win32") {
		ensureWindowsPython3Shim(shimDir);
	}
	return shimPath;
}

export function ensureKatipWorkspaceScaffold(
	workingDir: string,
	createDirectory: typeof mkdirSync = mkdirSync,
): boolean {
	for (const relPath of [
		"outputs/.plans",
		"outputs/.drafts",
		"papers",
		"notes",
	]) {
		try {
			createDirectory(resolve(workingDir, relPath), { recursive: true });
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
				return false;
			}
			throw error;
		}
	}
	return true;
}

export function resolveKatipExtensionPath(appRoot: string, name: "research-tools" | "docx-export"): string {
	const compiled = resolve(appRoot, "dist", "extensions", `${name}.js`);
	if (existsSync(compiled)) return compiled;
	const source = resolve(appRoot, "extensions", `${name}.ts`);
	if (existsSync(source)) return source;
	return compiled;
}

export function resolveSplashGateExtensionPath(appRoot: string): string | undefined {
	const compiled = resolve(appRoot, "dist", "pi", "splash-gate.js");
	if (existsSync(compiled)) return compiled;
	const source = resolve(appRoot, "src", "pi", "splash-gate.ts");
	if (existsSync(source)) return source;
	return undefined;
}

export function validatePiInstallation(appRoot: string): string[] {
	const missing: string[] = [];
	const piCliPath = resolvePiCliPath(appRoot);
	if (!piCliPath || !existsSync(piCliPath)) missing.push("@earendil-works/pi-coding-agent");
	for (const packageName of BUNDLED_PI_PACKAGES) {
		if (!resolvePackageRoot(appRoot, packageName)) missing.push(packageName);
	}
	for (const name of ["research-tools", "docx-export"] as const) {
		const compiled = resolve(appRoot, "dist", "extensions", `${name}.js`);
		const source = resolve(appRoot, "extensions", `${name}.ts`);
		if (!existsSync(compiled) && !existsSync(source)) missing.push(compiled);
	}
	const promptsPath = resolve(appRoot, "prompts");
	if (!existsSync(promptsPath)) missing.push(promptsPath);
	return missing;
}

export function buildPiArgs(options: PiRuntimeOptions): string[] {
	const args = ["--session-dir", options.sessionDir];
	const systemPromptPath = resolve(options.appRoot, ".katip", "SYSTEM.md");
	if (existsSync(systemPromptPath)) {
		args.push("--system-prompt", systemPromptPath);
	}
	if (options.mode) {
		args.push("--mode", options.mode);
	}
	if (options.explicitModelSpec) {
		args.push("--model", options.explicitModelSpec);
	}
	if (options.thinkingLevel) {
		args.push("--thinking", options.thinkingLevel);
	}
	args.push(...(options.piArgs ?? []));
	if (options.oneShotPrompt) {
		args.push("-p", "--", options.oneShotPrompt);
	} else if (options.initialPrompt) {
		args.push("--", options.initialPrompt);
	}
	return args;
}

// Pi looks for Git Bash only under Program Files and for bash.exe on PATH. A
// per-user Git for Windows install (%LOCALAPPDATA%\Programs\Git) puts only
// Git\cmd on PATH, so Pi reports "No bash shell found" although Git Bash is
// installed. `addDir` is the Git\bin directory to add to Pi's PATH in that case.
export function findWindowsBash(
	env: NodeJS.ProcessEnv = process.env,
	exists: (path: string) => boolean = existsSync,
): { path: string; addDir?: string } | undefined {
	const pathDirs = (env.PATH ?? env.Path ?? "").split(";").filter(Boolean);
	const known = [env.ProgramFiles, env["ProgramFiles(x86)"]]
		.filter((dir): dir is string => Boolean(dir))
		.map((dir) => win32.join(dir, "Git", "bin", "bash.exe"));
	const found = [...known, ...pathDirs.map((dir) => win32.join(dir, "bash.exe"))].find(exists);
	if (found) return { path: found };
	const gitRoots = [
		// git.exe lives in Git\cmd or Git\mingw64\bin.
		...pathDirs.filter((dir) => exists(win32.join(dir, "git.exe"))).flatMap((dir) => [win32.dirname(dir), win32.dirname(win32.dirname(dir))]),
		...(env.LOCALAPPDATA ? [win32.join(env.LOCALAPPDATA, "Programs", "Git")] : []),
	];
	for (const root of gitRoots) {
		const bash = win32.join(root, "bin", "bash.exe");
		if (exists(bash)) return { path: bash, addDir: win32.join(root, "bin") };
	}
	return undefined;
}

export const WINDOWS_BASH_MISSING_NOTICE =
	"Bash bulunamadı: KATIP kabuk komutlarını Bash ile çalıştırır; bu komutlar başarısız olacaktır. Git for Windows'u yükleyin (https://git-scm.com/download/win) veya ~/.katip/agent/settings.json içindeki shellPath değerini başka bir bash.exe yolu olarak ayarlayın.";

export function buildPiEnv(
	options: PiRuntimeOptions,
	executables?: ResolvedExecutables,
	windowsBash?: { path: string; addDir?: string } | null,
): NodeJS.ProcessEnv {
	const binPath = [getKatipCommandShimDir(options.katipAgentDir), resolve(options.appRoot, "node_modules", ".bin")].join(delimiter);
	const pandocPath =
		process.env.PANDOC_PATH ??
		(executables ? executables.pandoc : resolveExecutable("pandoc", PANDOC_FALLBACK_PATHS));
	const mermaidPath =
		process.env.MERMAID_CLI_PATH ??
		(executables ? executables.mermaid : resolveExecutable("mmdc", MERMAID_FALLBACK_PATHS));
	const browserPath =
		process.env.PUPPETEER_EXECUTABLE_PATH ??
		(executables ? executables.browser : resolveBrowser());
	const resolvedBash =
		process.platform !== "win32"
			? undefined
			: windowsBash === undefined
				? findWindowsBash()
				: (windowsBash ?? undefined);
	// Names and a path only: the values stay in this process.
	const projectEnvMetadata = options.projectEnv
		? {
			KATIP_PROJECT_ENV_PATH: options.projectEnv.path,
			KATIP_PROJECT_ENV_KEYS: JSON.stringify(collectLoadedProjectEnvKeys(options.projectEnv)),
		}
		: {};
	return {
		...process.env,
		PATH: [binPath, process.env.PATH ?? "", resolvedBash?.addDir]
			.filter(Boolean)
			.join(delimiter),
		KATIP_VERSION: options.katipVersion,
		KATIP_NODE_EXECUTABLE: process.execPath,
		KATIP_BIN_PATH: getKatipCliBinPath(options.appRoot),
		PI_CODING_AGENT_DIR: options.katipAgentDir,
		PANDOC_PATH: pandocPath,
		PI_SKIP_VERSION_CHECK: process.env.PI_SKIP_VERSION_CHECK ?? "1",
		PI_ALLOW_BROWSER_COOKIES: process.env.KATIP_ALLOW_BROWSER_COOKIES ?? process.env.PI_ALLOW_BROWSER_COOKIES,
		// KATIP disables upstream Pi telemetry unconditionally.
		PI_TELEMETRY: "0",
		MERMAID_CLI_PATH: mermaidPath,
		PUPPETEER_EXECUTABLE_PATH: browserPath,
		...projectEnvMetadata,
	};
}
