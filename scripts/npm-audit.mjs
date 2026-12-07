// `npm audit --omit=dev` that fails closed on every error and every advisory
// except the ones below. Each exception names why it cannot be fixed here, what
// removes it, and the only install paths where it may appear.
// Usage: node scripts/npm-audit.mjs [--prefix <dir>]
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { resolveChildProcessCommand } from "./lib/child-process-command.mjs";

export const MAX_AUDIT_BUFFER_BYTES = 16 * 1024 * 1024;

// Advisories that cannot be fixed here, with why and what removes each.
// Keep empty unless an upstream pinned dependency has no patched release yet.
export const ALLOWED_ADVISORIES = Object.create(null);

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

export function extractAdvisoryId(url) {
	const trimmed = String(url ?? "").trim().replace(/\/+$/, "");
	if (!trimmed) return "";
	const slash = trimmed.lastIndexOf("/");
	return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

export function resolveNpmCliPath(options = {}) {
	const env = options.env ?? process.env;
	const execPath = options.execPath ?? process.execPath;
	const fileExists = options.fileExists ?? existsSync;

	const envExecPath = env.npm_execpath;
	if (envExecPath && /npm-cli\.[cm]?js$/i.test(envExecPath) && fileExists(envExecPath)) {
		return envExecPath;
	}

	const execDir = dirname(execPath);
	const candidates = [
		join(execDir, "node_modules", "npm", "bin", "npm-cli.js"),
		resolve(execDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
	];

	const pathVar = env.PATH ?? env.Path ?? "";
	for (const rawDir of pathVar.split(delimiter)) {
		const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
		if (!dir) continue;
		candidates.push(
			join(dir, "node_modules", "npm", "bin", "npm-cli.js"),
			resolve(dir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
		);
	}

	for (const candidate of candidates) {
		if (fileExists(candidate)) return candidate;
	}
	return undefined;
}

export function resolveNpmAuditCommand(extraArgs = [], options = {}) {
	const env = options.env ?? process.env;
	const execPath = options.execPath ?? process.execPath;
	const platform = options.platform ?? process.platform;
	const fileExists = options.fileExists ?? existsSync;
	const auditArgs = ["audit", "--omit=dev", "--json", ...extraArgs];

	const npmCliPath = resolveNpmCliPath({ env, execPath, fileExists });
	if (npmCliPath) {
		return {
			command: execPath,
			args: [npmCliPath, ...auditArgs],
			shell: false,
			windowsVerbatimArguments: false,
		};
	}

	if (platform === "win32") {
		const searchDirs = [dirname(execPath)];
		const pathVar = env.PATH ?? env.Path ?? "";
		for (const rawDir of pathVar.split(delimiter)) {
			const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
			if (dir) searchDirs.push(dir);
		}
		const npmCmd = searchDirs.map((dir) => join(dir, "npm.cmd")).find((p) => fileExists(p)) ?? "npm.cmd";
		return resolveChildProcessCommand(npmCmd, auditArgs, {
			platform,
			fileExists,
			comSpec: env.ComSpec,
		});
	}

	return {
		command: "npm",
		args: auditArgs,
		shell: false,
		windowsVerbatimArguments: false,
	};
}

function readMetadataVulnerabilityTotal(report) {
	const metaVulns = isPlainObject(report.metadata) ? report.metadata.vulnerabilities : undefined;
	if (!isPlainObject(metaVulns)) return undefined;
	if (typeof metaVulns.total === "number" && Number.isFinite(metaVulns.total)) return metaVulns.total;
	let sum = 0;
	let sawCount = false;
	for (const key of ["info", "low", "moderate", "high", "critical"]) {
		const value = metaVulns[key];
		if (typeof value === "number" && Number.isFinite(value)) {
			sum += value;
			sawCount = true;
		}
	}
	return sawCount ? sum : undefined;
}

function formatReportError(reportError) {
	if (typeof reportError === "string") return reportError;
	if (!isPlainObject(reportError)) return String(reportError);
	const code = typeof reportError.code === "string" && reportError.code ? reportError.code : "ERROR";
	const summary = typeof reportError.summary === "string" && reportError.summary ? reportError.summary : "";
	const message = typeof reportError.message === "string" && reportError.message ? reportError.message : "";
	const detail = summary || message || JSON.stringify(reportError);
	return `${code}: ${detail}`;
}

export function evaluateAuditReport(report, options = {}) {
	const allowedAdvisories = options.allowedAdvisories ?? ALLOWED_ADVISORIES;
	const status = options.status ?? 0;

	if (!isPlainObject(report)) {
		return { ok: false, allowed: [], blocking: [], error: `npm audit geçerli JSON nesnesi döndürmedi (çıkış ${status}).` };
	}
	if (Object.hasOwn(report, "error") && report.error) {
		return { ok: false, allowed: [], blocking: [], error: `npm audit hata döndürdü (${formatReportError(report.error)}).` };
	}
	if (!Object.hasOwn(report, "vulnerabilities") || !isPlainObject(report.vulnerabilities)) {
		return { ok: false, allowed: [], blocking: [], error: `npm audit raporu geçerli 'vulnerabilities' nesnesi içermiyor (çıkış ${status}).` };
	}

	const vulns = report.vulnerabilities;
	const resolvesToAdvisory = (pkgName, seen) => {
		if (seen.has(pkgName) || !Object.hasOwn(vulns, pkgName)) return false;
		const target = vulns[pkgName];
		if (!isPlainObject(target) || !Array.isArray(target.via)) return false;
		if (target.via.some(isPlainObject)) return true;
		const refs = target.via.filter((entry) => typeof entry === "string" && entry.length > 0);
		if (refs.length === 0) return false;
		const nextSeen = new Set(seen);
		nextSeen.add(pkgName);
		return refs.every((ref) => resolvesToAdvisory(ref, nextSeen));
	};

	const blocking = [];
	const allowed = new Set();
	let resolvedVulnCount = 0;

	for (const [name, vulnerability] of Object.entries(vulns)) {
		if (!isPlainObject(vulnerability)) {
			blocking.push(`${name}: geçersiz güvenlik açığı kaydı`);
			continue;
		}
		const nodes = Array.isArray(vulnerability.nodes) ? vulnerability.nodes : [];
		if (!Array.isArray(vulnerability.via)) {
			blocking.push(`${name}: geçersiz 'via' alanı [${vulnerability.severity ?? "unknown"}] at ${nodes.join(", ")}`);
			continue;
		}

		const viaObjects = [];
		const viaStrings = [];
		let entryBlocked = false;
		for (const entry of vulnerability.via) {
			if (isPlainObject(entry)) {
				viaObjects.push(entry);
			} else if (typeof entry === "string" && entry.length > 0) {
				viaStrings.push(entry);
			} else {
				entryBlocked = true;
				blocking.push(`${name}: geçersiz 'via' girdisi [${vulnerability.severity ?? "unknown"}] at ${nodes.join(", ")}`);
			}
		}

		for (const via of viaObjects) {
			const id = extractAdvisoryId(via.url);
			const exception = id && Object.hasOwn(allowedAdvisories, id) ? allowedAdvisories[id] : undefined;
			if (exception && nodes.length > 0 && nodes.every((node) => typeof node === "string" && exception.nodes.test(node))) {
				allowed.add(`${id} (${exception.reason})`);
			} else {
				entryBlocked = true;
				blocking.push(`${name}: ${via.title ?? "bilinmeyen bildirim"} ${via.url ?? ""} [${via.severity ?? "unknown"}] at ${nodes.join(", ")}`);
			}
		}

		if (viaObjects.length === 0) {
			const resolved = viaStrings.length > 0 && viaStrings.every((ref) => resolvesToAdvisory(ref, new Set([name])));
			if (!resolved) {
				entryBlocked = true;
				const viaDesc = viaStrings.length > 0 ? viaStrings.join(", ") : "yok";
				blocking.push(`${name}: çözümlenemeyen güvenlik bildirimi (via: ${viaDesc}) [${vulnerability.severity ?? "unknown"}] at ${nodes.join(", ")}`);
			}
		}

		if (!entryBlocked) resolvedVulnCount += 1;
	}

	const allowedList = [...allowed];
	if (blocking.length > 0) {
		return { ok: false, allowed: allowedList, blocking };
	}

	const metadataTotal = readMetadataVulnerabilityTotal(report);
	if (metadataTotal !== undefined && metadataTotal > resolvedVulnCount) {
		return {
			ok: false,
			allowed: allowedList,
			blocking: [],
			error: `npm audit metadata ${metadataTotal} güvenlik açığı bildiriyor ancak yalnızca ${resolvedVulnCount} kayıt çözümlendi (çıkış ${status}).`,
		};
	}

	if (status !== 0 && !(status === 1 && allowedList.length > 0)) {
		return {
			ok: false,
			allowed: allowedList,
			blocking: [],
			error: `npm audit başarısız çıkış kodu döndürdü (çıkış ${status}).`,
		};
	}

	return { ok: true, allowed: allowedList, blocking: [] };
}

export function runNpmAudit(extraArgs = process.argv.slice(2), options = {}) {
	const invocation = resolveNpmAuditCommand(extraArgs, options);
	const spawnOptions = {
		encoding: "utf8",
		shell: false,
		maxBuffer: options.maxBuffer ?? MAX_AUDIT_BUFFER_BYTES,
		stdio: ["ignore", "pipe", options.stderr ?? "inherit"],
	};
	if (invocation.windowsVerbatimArguments) {
		spawnOptions.windowsVerbatimArguments = true;
	}
	if (options.cwd) spawnOptions.cwd = options.cwd;
	if (options.env) spawnOptions.env = options.env;

	const result = spawnSync(invocation.command, invocation.args, spawnOptions);
	if (result.error) {
		const code = result.error.code ?? "ERROR";
		return { ok: false, allowed: [], blocking: [], error: `npm audit çalıştırılamadı (${code}): ${result.error.message}` };
	}
	if (result.signal) {
		return { ok: false, allowed: [], blocking: [], error: `npm audit sinyalle sonlandı (${result.signal}).` };
	}

	let report;
	try {
		report = JSON.parse(result.stdout ?? "");
	} catch {
		return { ok: false, allowed: [], blocking: [], error: `npm audit JSON döndürmedi (çıkış ${result.status}).` };
	}

	return evaluateAuditReport(report, {
		status: result.status,
		allowedAdvisories: options.allowedAdvisories,
	});
}

function isExecutedDirectly() {
	if (!process.argv[1]) return false;
	const selfPath = fileURLToPath(import.meta.url);
	try {
		const a = realpathSync(process.argv[1]);
		const b = realpathSync(selfPath);
		return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
	} catch {
		const a = resolve(process.argv[1]);
		return process.platform === "win32" ? a.toLowerCase() === selfPath.toLowerCase() : a === selfPath;
	}
}

if (isExecutedDirectly()) {
	const outcome = runNpmAudit(process.argv.slice(2));
	for (const entry of outcome.allowed) console.log(`izin verilen: ${entry}`);
	if (!outcome.ok) {
		if (outcome.blocking.length > 0) {
			console.error(`npm audit ${outcome.blocking.length} engelleyici güvenlik bildirimi buldu:\n${outcome.blocking.join("\n")}`);
		} else if (outcome.error) {
			console.error(outcome.error);
		}
		process.exit(1);
	}
	console.log("npm audit: engelleyici güvenlik bildirimi yok");
}
