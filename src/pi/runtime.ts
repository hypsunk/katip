import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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

export function resolvePackageRoot(appRoot: string, packageName: string): string | undefined {
	const lookupPaths = createRequire(resolve(appRoot, "package.json")).resolve.paths(packageName) ?? [];
	return lookupPaths
		.map((nodeModulesPath) => resolve(nodeModulesPath, packageName))
		.find((packageRoot) => existsSync(resolve(packageRoot, "package.json")));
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

	mkdirSync(shimDir, { recursive: true });
	writeFileSync(shimPath, script, { encoding: "utf8", mode: 0o755 });
	chmodSync(shimPath, 0o755);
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

export function validatePiInstallation(appRoot: string): string[] {
	const missing: string[] = [];
	const piCliPath = resolvePiCliPath(appRoot);
	if (!piCliPath || !existsSync(piCliPath)) missing.push("@earendil-works/pi-coding-agent");
	for (const packageName of BUNDLED_PI_PACKAGES) {
		if (!resolvePackageRoot(appRoot, packageName)) missing.push(packageName);
	}
	for (const path of [
		resolve(appRoot, "extensions", "research-tools.ts"),
		resolve(appRoot, "extensions", "docx-export.ts"),
		resolve(appRoot, "prompts"),
	]) {
		if (!existsSync(path)) missing.push(path);
	}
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

export function buildPiEnv(options: PiRuntimeOptions, executables?: ResolvedExecutables): NodeJS.ProcessEnv {
	const binPath = [getKatipCommandShimDir(options.katipAgentDir), resolve(options.appRoot, "node_modules", ".bin")].join(delimiter);
	const pandocPath = process.env.PANDOC_PATH ?? executables?.pandoc ?? resolveExecutable("pandoc", PANDOC_FALLBACK_PATHS);
	const mermaidPath = process.env.MERMAID_CLI_PATH ?? executables?.mermaid ?? resolveExecutable("mmdc", MERMAID_FALLBACK_PATHS);
	const browserPath =
		process.env.PUPPETEER_EXECUTABLE_PATH ?? executables?.browser ?? resolveBrowser();
	// Names and a path only: the values stay in this process.
	const projectEnvMetadata = options.projectEnv
		? {
			KATIP_PROJECT_ENV_PATH: options.projectEnv.path,
			KATIP_PROJECT_ENV_KEYS: JSON.stringify(collectLoadedProjectEnvKeys(options.projectEnv)),
		}
		: {};
	return {
		...process.env,
		PATH: [binPath, process.env.PATH ?? "", process.platform === "win32" ? findWindowsBash()?.addDir : undefined]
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
