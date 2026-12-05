import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

import type { DocxEngineStatus } from "../../types.js";

export const DERGIPARK_INSTALL_HINT = "pip install python-docx lxml matplotlib";

export interface DergiparkRuntimeStatus extends DocxEngineStatus {
	ok: boolean;
	pythonAvailable: boolean;
	pythonCommand: string | null;
	pythonVersion: string | null;
	scriptPath: string;
	scriptExists: boolean;
	missingPackages: string[];
	installHint: string | null;
}

const REQUIRED_PYTHON_PACKAGES = [
	{ importName: "docx", pipName: "python-docx" },
	{ importName: "lxml", pipName: "lxml" },
	{ importName: "matplotlib", pipName: "matplotlib" },
] as const;

const FUSED_PROBE_SCRIPT = [
	"import importlib.util, json, sys",
	"pkgs = ['docx', 'lxml', 'matplotlib']",
	"missing = [p for p in pkgs if importlib.util.find_spec(p) is None]",
	"print(json.dumps({'v': '.'.join(map(str, sys.version_info[:3])), 'm': missing}))",
].join("; ");

interface CachedPythonProbe {
	pythonAvailable: boolean;
	pythonCommand: string | null;
	pythonVersion: string | null;
	missingPackages: string[];
}

const MAX_PROBE_CACHE = 16;
const pythonProbeCache = new Map<string, CachedPythonProbe>();

function probeEnvKey(): string {
	return [
		process.platform,
		process.env.PATH ?? "",
		process.env.PATHEXT ?? "",
		process.env.VIRTUAL_ENV ?? "",
		process.env.CONDA_PREFIX ?? "",
		process.env.PYTHONPATH ?? "",
		process.env.PYTHONHOME ?? "",
		process.env.PYTHONUSERBASE ?? "",
		process.env.PYTHONNOUSERSITE ?? "",
	].join("\0");
}

export function resolveDergiparkScriptPath(appRoot: string): string {
	return resolve(
		appRoot,
		"extensions",
		"docx-export",
		"plugins",
		"dergipark",
		"render_dergipark.py",
	);
}

function probePythonCommand(command: string): {
	available: boolean;
	version: string | null;
	missingPackages: string[];
} {
	const env = { ...process.env, PYTHONUTF8: "1" };
	const fused = spawnSync(command, ["-c", FUSED_PROBE_SCRIPT], {
		encoding: "utf8",
		env,
		timeout: 10_000,
	});
	if (!fused.error && fused.status === 0) {
		try {
			const parsed = JSON.parse((fused.stdout ?? "").trim()) as { v?: unknown; m?: unknown };
			const version = typeof parsed.v === "string" && parsed.v.trim() ? parsed.v.trim() : null;
			const missingImports = Array.isArray(parsed.m)
				? parsed.m.filter((item): item is string => typeof item === "string")
				: REQUIRED_PYTHON_PACKAGES.map((p) => p.importName);
			const missingPackages = REQUIRED_PYTHON_PACKAGES
				.filter((p) => missingImports.includes(p.importName))
				.map((p) => p.pipName);
			return { available: true, version, missingPackages };
		} catch {
			return {
				available: true,
				version: null,
				missingPackages: REQUIRED_PYTHON_PACKAGES.map((p) => p.pipName),
			};
		}
	}

	// If executable itself failed to launch (e.g. ENOENT), skip fallback spawn.
	if (fused.error) {
		return { available: false, version: null, missingPackages: [] };
	}

	// Fallback: check --version only if `-c` exited non-zero on an existing binary (e.g. broken stdlib).
	const versionProbe = spawnSync(command, ["--version"], {
		encoding: "utf8",
		env,
		timeout: 5_000,
	});
	if (versionProbe.error || versionProbe.status !== 0) {
		return { available: false, version: null, missingPackages: [] };
	}
	const rawVersion = `${versionProbe.stdout ?? ""}\n${versionProbe.stderr ?? ""}`.trim();
	const versionMatch = /Python\s+([^\s]+)/iu.exec(rawVersion);
	return {
		available: true,
		version: versionMatch?.[1] ?? (rawVersion || null),
		missingPackages: REQUIRED_PYTHON_PACKAGES.map((p) => p.pipName),
	};
}

function resolveCachedPythonProbe(): CachedPythonProbe {
	const key = probeEnvKey();
	const cached = pythonProbeCache.get(key);
	if (cached) return cached;

	const candidates = process.platform === "win32" ? ["python", "python3"] : ["python3", "python"];
	let pythonCommand: string | null = null;
	let pythonVersion: string | null = null;
	let missingPackages: string[] = REQUIRED_PYTHON_PACKAGES.map((p) => p.pipName);
	let pythonAvailable = false;

	for (const candidate of candidates) {
		const probe = probePythonCommand(candidate);
		if (!probe.available) continue;
		pythonAvailable = true;
		pythonCommand = candidate;
		pythonVersion = probe.version;
		missingPackages = probe.missingPackages;
		if (probe.missingPackages.length === 0) break;
	}

	const result: CachedPythonProbe = {
		pythonAvailable,
		pythonCommand,
		pythonVersion,
		missingPackages,
	};
	// Only cache healthy probes so installing Python or missing packages takes effect immediately.
	if (result.pythonAvailable && result.missingPackages.length === 0) {
		if (pythonProbeCache.size >= MAX_PROBE_CACHE) pythonProbeCache.clear();
		pythonProbeCache.set(key, result);
	}
	return result;
}

/**
 * DergiPark eklentisi için Python çalışma zamanını ve gerekli paketleri
 * (`python-docx`, `lxml`, `matplotlib`) denetler.
 */
export function checkDergiparkRuntime(appRoot: string): DergiparkRuntimeStatus {
	const scriptPath = resolveDergiparkScriptPath(appRoot);
	const scriptExists = existsSync(scriptPath);
	const probe = resolveCachedPythonProbe();
	const missingPackages = [...probe.missingPackages];

	const ok = probe.pythonAvailable && missingPackages.length === 0 && scriptExists;
	let installHint: string | null = null;
	if (!probe.pythonAvailable) {
		installHint = `Python 3 bulunamadı. Python 3 kurduktan sonra şu komutu çalıştırın: ${DERGIPARK_INSTALL_HINT}`;
	} else if (missingPackages.length > 0) {
		installHint = `Eksik Python paketleri (${missingPackages.join(", ")}). Kurmak için: ${DERGIPARK_INSTALL_HINT}`;
	} else if (!scriptExists) {
		installHint = `DergiPark işleyici betiği bulunamadı: ${scriptPath}`;
	}

	return {
		ok,
		docxJsAvailable: ok,
		activeEngine: "python-docx",
		pythonAvailable: probe.pythonAvailable,
		pythonCommand: probe.pythonCommand,
		pythonVersion: probe.pythonVersion,
		scriptPath,
		scriptExists,
		missingPackages,
		installHint,
	};
}
