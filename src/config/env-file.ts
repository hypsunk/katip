import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, type BigIntStats } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { parseEnv } from "node:util";

import { expandHomePath, getKatipHome } from "./paths.js";

// The project `.env` is the primary workspace credential store, with
// `<getKatipHome()>/.env` as global fallback. Files are read once per launch and
// written only through `updateEnvText`, which keeps every unrelated byte intact.

export const GLOBAL_RESEARCH_ENV_KEYS = [
	"UNPAYWALL_EMAIL",
	"OPENALEX_API_KEY",
	"SEMANTIC_SCHOLAR_API_KEY",
	"CORE_API_KEY",
] as const;

export type ProjectEnvContext = {
	path: string;
	source: string;
	values: Record<string, string>;
	inheritedKeys: ReadonlySet<string>;
	fallbackPath?: string;
	fallbackValues?: Record<string, string>;
	fallbackKeys?: ReadonlySet<string>;
};

export type LoadProjectEnvOptions = {
	fallbackPath?: string | null;
};

const BOM = "\uFEFF";
const KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ASSIGNMENT_START = /^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=/;
const QUOTES = new Set(['"', "'", "`"]);
const UNSAFE_STRUCTURE_MESSAGE = "Mevcut .env tırnak yapısı güvenle düzenlenemedi; dosya değiştirilmedi.";
const GIT_CHECK_MESSAGE = ".env dosyasının Git durumu denetlenemedi; kimlik bilgileri yazılmadı.";
const TRACKED_MESSAGE = ".env Git tarafından izleniyor; kimlik bilgileri yazılmadı.";

/** Windows environment names are case-insensitive; the shell's copy wins. */
export function normalizeEnvKey(key: string): string {
	return process.platform === "win32" ? key.toUpperCase() : key;
}

function isEnoent(error: unknown): boolean {
	return typeof error === "object" && error !== null && (error as { code?: string }).code === "ENOENT";
}

function readEnvSource(path: string): string {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if (isEnoent(error)) return "";
		throw new Error(`.env dosyası okunamadı: ${path}`);
	}
}

function stripBom(source: string): string {
	return source.startsWith(BOM) ? source.slice(BOM.length) : source;
}

function getEnvValueCaseAware(env: NodeJS.ProcessEnv, key: string): string | undefined {
	if (Object.hasOwn(env, key) && env[key] !== undefined) return env[key];
	// Node's `process.env` is already natively case-insensitive on Windows.
	if (process.platform !== "win32" || env === process.env) return undefined;
	const target = normalizeEnvKey(key);
	for (const [entryKey, value] of Object.entries(env)) {
		if (value !== undefined && normalizeEnvKey(entryKey) === target) return value;
	}
	return undefined;
}

const RACY_MTIME_WINDOW_NS = 50_000_000n;

type ValidEnvCacheEntry = {
	mtimeNs: bigint;
	ctimeNs: bigint;
	size: bigint;
	ino: bigint;
	cachedAtNs: bigint;
	cachedRawText?: string;
	values: Record<string, string>;
	upperMap?: Map<string, string>;
};

const VALID_FALLBACK_ENV_CACHE_MAX = 16;
const validFallbackEnvCache = new Map<string, ValidEnvCacheEntry>();

function envCacheKey(path: string): string {
	return process.platform === "win32" ? path.toLowerCase() : path;
}

function isRacyStat(atNs: bigint, mtimeNs: bigint, ctimeNs: bigint): boolean {
	return atNs - mtimeNs < RACY_MTIME_WINDOW_NS || atNs - ctimeNs < RACY_MTIME_WINDOW_NS;
}

function readValidatedFallbackEnvCached(
	path: string,
	needSource = false,
): {
	source: string;
	values: Record<string, string>;
	upperMap?: Map<string, string>;
} {
	const cacheKey = envCacheKey(path);
	const nowNs = BigInt(Date.now()) * 1_000_000n;
	let st: BigIntStats;
	try {
		st = statSync(path, { bigint: true });
	} catch (error) {
		validFallbackEnvCache.delete(cacheKey);
		if (isEnoent(error)) return { source: "", values: {} };
		throw new Error(`.env dosyası okunamadı: ${path}`);
	}
	const prev = validFallbackEnvCache.get(cacheKey);
	let source: string | undefined;
	if (
		prev &&
		prev.mtimeNs === st.mtimeNs &&
		prev.ctimeNs === st.ctimeNs &&
		prev.size === st.size &&
		prev.ino === st.ino
	) {
		// Git-style racy-mtime guard: when cached within ~50ms of mtime/ctime (or skewed future clock),
		// verify raw text matches before skipping parse; release cachedRawText once settled outside the window.
		const racy = isRacyStat(prev.cachedAtNs, prev.mtimeNs, prev.ctimeNs);
		if (!racy && !needSource) {
			return { source: "", values: prev.values, upperMap: prev.upperMap };
		}
		try {
			source = readFileSync(path, "utf8");
		} catch (error) {
			validFallbackEnvCache.delete(cacheKey);
			if (isEnoent(error)) return { source: "", values: {} };
			throw new Error(`.env dosyası okunamadı: ${path}`);
		}
		if (!racy) {
			return { source, values: prev.values, upperMap: prev.upperMap };
		}
		if (prev.cachedRawText !== undefined && source === prev.cachedRawText) {
			if (!isRacyStat(nowNs, st.mtimeNs, st.ctimeNs)) {
				prev.cachedAtNs = nowNs;
				prev.cachedRawText = undefined;
			}
			return { source, values: prev.values, upperMap: prev.upperMap };
		}
	}
	if (source === undefined) {
		try {
			source = readFileSync(path, "utf8");
		} catch (error) {
			validFallbackEnvCache.delete(cacheKey);
			if (isEnoent(error)) return { source: "", values: {} };
			throw new Error(`.env dosyası okunamadı: ${path}`);
		}
	}
	const body = stripBom(source);
	try {
		// Never cache malformed `.env` files so transient errors always throw and recover immediately.
		assertValidEnvSource(body, path);
	} catch (error) {
		validFallbackEnvCache.delete(cacheKey);
		throw error;
	}
	const values = parseEnvText(body);
	let upperMap: Map<string, string> | undefined;
	if (process.platform === "win32") {
		upperMap = new Map<string, string>();
		for (const [entryKey, value] of Object.entries(values)) {
			const norm = normalizeEnvKey(entryKey);
			if (!upperMap.has(norm)) upperMap.set(norm, value);
		}
	}
	if (validFallbackEnvCache.size >= VALID_FALLBACK_ENV_CACHE_MAX) {
		const oldest = validFallbackEnvCache.keys().next().value;
		if (oldest !== undefined) validFallbackEnvCache.delete(oldest);
	}
	const entry: ValidEnvCacheEntry = {
		mtimeNs: st.mtimeNs,
		ctimeNs: st.ctimeNs,
		size: st.size,
		ino: st.ino,
		cachedAtNs: nowNs,
		cachedRawText: isRacyStat(nowNs, st.mtimeNs, st.ctimeNs) ? source : undefined,
		values,
		upperMap,
	};
	validFallbackEnvCache.set(cacheKey, entry);
	return { source, values, upperMap };
}

function collectDefinedEnvKeys(env: NodeJS.ProcessEnv): Set<string> {
	const keys = new Set<string>();
	for (const key in env) {
		if (Object.hasOwn(env, key) && env[key] !== undefined) {
			keys.add(normalizeEnvKey(key));
		}
	}
	return keys;
}

function resolveBaseHomeForEnv(env: NodeJS.ProcessEnv): string {
	const userHome = process.platform === "win32"
		? getEnvValueCaseAware(env, "USERPROFILE") ?? getEnvValueCaseAware(env, "HOME")
		: getEnvValueCaseAware(env, "HOME");
	return userHome && userHome.length > 0 ? userHome : homedir();
}

function resolveKatipHomeForEnv(env: NodeJS.ProcessEnv = process.env): string {
	if (env === process.env) return getKatipHome();
	const baseHome = resolveBaseHomeForEnv(env);
	const rawKatipHome = getEnvValueCaseAware(env, "KATIP_HOME");
	const effective = rawKatipHome && rawKatipHome.length > 0 ? rawKatipHome : baseHome;
	return resolve(expandHomePath(effective, baseHome), ".katip");
}

function isSameEnvPath(left: string, right: string): boolean {
	const resolvedLeft = resolve(left);
	const resolvedRight = resolve(right);
	return process.platform === "win32"
		? resolvedLeft.toLowerCase() === resolvedRight.toLowerCase()
		: resolvedLeft === resolvedRight;
}

export function resolveGlobalEnvPath(env: NodeJS.ProcessEnv = process.env, fallbackPath?: string): string {
	return fallbackPath ? resolve(fallbackPath) : resolve(resolveKatipHomeForEnv(env), ".env");
}

// Node's parser keeps a byte-order mark as part of the first key, so it is cut
// before parsing and restored on write.
function parseEnvText(body: string): Record<string, string> {
	if (body.trim() === "") return {};
	// Node types the result as possibly-undefined values; a parsed assignment
	// always has a value, and `undefined` is treated as absent below.
	return parseEnv(body) as Record<string, string>;
}

function assertValidEnvSource(body: string, filePath: string): void {
	if (body.trim() === "") return;
	let lineStart = 0;
	while (lineStart < body.length) {
		const contentEnd = lineContentEnd(body, lineStart);
		const line = body.slice(lineStart, contentEnd);
		const match = ASSIGNMENT_START.exec(line);
		if (!match) {
			if (!/^[ \t]*(?:#.*)?$/.test(line)) {
				throw new Error(`.env dosyası geçersiz biçimde: ${filePath}`);
			}
			lineStart = nextLineStart(body, contentEnd);
			continue;
		}
		let valueStart = lineStart + match[0].length;
		while (valueStart < contentEnd && (body[valueStart] === " " || body[valueStart] === "\t")) {
			valueStart += 1;
		}
		const quote = body[valueStart];
		if (quote === undefined || !QUOTES.has(quote)) {
			lineStart = nextLineStart(body, contentEnd);
			continue;
		}
		const close = body.indexOf(quote, valueStart + 1);
		if (close === -1) throw new Error(`.env dosyası geçersiz biçimde: ${filePath}`);
		const spanEnd = lineContentEnd(body, close + 1);
		if (!/^[ \t]*(#.*)?$/.test(body.slice(close + 1, spanEnd))) {
			throw new Error(`.env dosyası geçersiz biçimde: ${filePath}`);
		}
		lineStart = nextLineStart(body, spanEnd);
	}
}

export function loadProjectEnv(
	workingDir: string,
	env: NodeJS.ProcessEnv = process.env,
	options?: LoadProjectEnvOptions,
): ProjectEnvContext {
	const path = resolve(workingDir, ".env");
	const inheritedKeys = collectDefinedEnvKeys(env);
	const source = readEnvSource(path);
	const values = parseEnvText(stripBom(source));
	const projectKeys = new Set<string>();
	for (const [key, value] of Object.entries(values)) {
		const normalized = normalizeEnvKey(key);
		projectKeys.add(normalized);
		// A shell value — even an empty one — outranks the file.
		if (!inheritedKeys.has(normalized)) env[key] = value;
	}

	const fallbackPath =
		options?.fallbackPath === null ? undefined : resolveGlobalEnvPath(env, options?.fallbackPath);
	if (!fallbackPath || isSameEnvPath(path, fallbackPath)) {
		return fallbackPath
			? { path, source, values, inheritedKeys, fallbackPath, fallbackValues: {}, fallbackKeys: new Set<string>() }
			: { path, source, values, inheritedKeys };
	}

	const { values: parsedFallback } = readValidatedFallbackEnvCached(fallbackPath);
	const fallbackValues: Record<string, string> = {};
	const fallbackKeys = new Set<string>();
	for (const [key, value] of Object.entries(parsedFallback)) {
		const normalized = normalizeEnvKey(key);
		if (inheritedKeys.has(normalized) || projectKeys.has(normalized)) continue;
		env[key] = value;
		fallbackValues[key] = value;
		fallbackKeys.add(normalized);
	}
	return { path, source, values, inheritedKeys, fallbackPath, fallbackValues, fallbackKeys };
}

export function loadCliEnv(
	workingDir: string,
	env: NodeJS.ProcessEnv = process.env,
	options?: LoadProjectEnvOptions,
): ProjectEnvContext {
	return loadProjectEnv(workingDir, env, options);
}

export function loadGlobalFallbackEnv(
	env: NodeJS.ProcessEnv = process.env,
	options?: { fallbackPath?: string },
): { path: string; source: string; values: Record<string, string>; appliedKeys: string[] } {
	const path = resolveGlobalEnvPath(env, options?.fallbackPath);
	const { source, values } = readValidatedFallbackEnvCached(path, true);
	const existingKeys = collectDefinedEnvKeys(env);
	const appliedKeys: string[] = [];
	for (const [key, value] of Object.entries(values)) {
		const normalized = normalizeEnvKey(key);
		if (existingKeys.has(normalized)) continue;
		env[key] = value;
		existingKeys.add(normalized);
		appliedKeys.push(key);
	}
	return { path, source, values: { ...values }, appliedKeys };
}

export function createEnvFallbackReader(
	env: NodeJS.ProcessEnv = process.env,
	options?: { fallbackPath?: string },
): (key: string) => string | undefined {
	let loaded: { values: Record<string, string>; upperMap?: Map<string, string> } | undefined;
	return (key: string): string | undefined => {
		const existing = getEnvValueCaseAware(env, key);
		if (existing !== undefined) return existing;
		if (!loaded) {
			loaded = readValidatedFallbackEnvCached(resolveGlobalEnvPath(env, options?.fallbackPath));
		}
		if (Object.hasOwn(loaded.values, key)) return loaded.values[key];
		if (process.platform !== "win32") return undefined;
		return loaded.upperMap?.get(normalizeEnvKey(key));
	};
}

export function readEnvFallbackValue(
	key: string,
	env: NodeJS.ProcessEnv = process.env,
	options?: { fallbackPath?: string },
): string | undefined {
	const existing = getEnvValueCaseAware(env, key);
	if (existing !== undefined) return existing;
	const { values, upperMap } = readValidatedFallbackEnvCached(resolveGlobalEnvPath(env, options?.fallbackPath));
	if (Object.hasOwn(values, key)) return values[key];
	if (process.platform !== "win32") return undefined;
	return upperMap?.get(normalizeEnvKey(key));
}

type AssignmentSpan = { key: string; start: number; end: number };

function lineContentEnd(source: string, from: number): number {
	let index = from;
	while (index < source.length && source[index] !== "\n" && source[index] !== "\r") index += 1;
	return index;
}

function nextLineStart(source: string, contentEnd: number): number {
	if (contentEnd >= source.length) return source.length;
	return source[contentEnd] === "\r" && source[contentEnd + 1] === "\n" ? contentEnd + 2 : contentEnd + 1;
}

// Recognizes assignments the way Node's parser does: a quoted value runs to the
// first matching quote (a backslash does not escape it) and may span lines.
function scanAssignments(body: string): AssignmentSpan[] {
	const spans: AssignmentSpan[] = [];
	let lineStart = 0;
	while (lineStart < body.length) {
		const contentEnd = lineContentEnd(body, lineStart);
		const match = ASSIGNMENT_START.exec(body.slice(lineStart, contentEnd));
		if (!match) {
			lineStart = nextLineStart(body, contentEnd);
			continue;
		}
		const key = match[1]!;
		let valueStart = lineStart + match[0].length;
		while (valueStart < contentEnd && (body[valueStart] === " " || body[valueStart] === "\t")) {
			valueStart += 1;
		}
		const quote = body[valueStart];
		if (quote === undefined || !QUOTES.has(quote)) {
			spans.push({ key, start: lineStart, end: contentEnd });
			lineStart = nextLineStart(body, contentEnd);
			continue;
		}
		const close = body.indexOf(quote, valueStart + 1);
		if (close === -1) throw new Error(UNSAFE_STRUCTURE_MESSAGE);
		const spanEnd = lineContentEnd(body, close + 1);
		if (!/^[ \t]*(#.*)?$/.test(body.slice(close + 1, spanEnd))) throw new Error(UNSAFE_STRUCTURE_MESSAGE);
		spans.push({ key, start: lineStart, end: spanEnd });
		lineStart = nextLineStart(body, spanEnd);
	}
	return spans;
}

// The first candidate Node's parser reads back as the exact value wins; the
// double-quoted form is the only one that unescapes anything (`\n`).
function serializeEnvValue(key: string, value: string): string {
	const raw = value.length > 0 && value === value.trim() && !value.includes("#") && !QUOTES.has(value[0]!);
	const candidates = [...(raw ? [value] : []), `"${value}"`, `'${value}'`, `\`${value}\``];
	for (const candidate of candidates) {
		let parsed: Record<string, string>;
		try {
			parsed = parseEnvText(`${key}=${candidate}`);
		} catch {
			continue;
		}
		if (parsed[key] === value) return candidate;
	}
	throw new Error(`${key} değeri .env biçiminde kaydedilemedi.`);
}

function applyEdits(body: string, edits: { start: number; end: number; text: string }[]): string {
	const ordered = [...edits].sort((left, right) => right.start - left.start);
	let result = body;
	for (const edit of ordered) {
		result = `${result.slice(0, edit.start)}${edit.text}${result.slice(edit.end)}`;
	}
	return result;
}

/**
 * Rewrites only the assignments in `updates`; every other byte of the file is
 * preserved. Fail-closed: any structure the scanner cannot reproduce exactly
 * leaves the file untouched.
 */
export function updateEnvText(source: string, updates: Readonly<Record<string, string>>): string {
	const entries = Object.entries(updates).filter(([, value]) => value !== "");
	for (const [key, value] of entries) {
		if (!KEY_PATTERN.test(key)) throw new Error(`${key} geçerli bir .env değişken adı değil.`);
		if (/[\r\n\0]/.test(value)) throw new Error(`${key} değeri .env biçiminde kaydedilemedi.`);
	}
	if (entries.length === 0) return source;

	const bom = source.startsWith(BOM) ? BOM : "";
	const body = source.slice(bom.length);
	const spans = scanAssignments(body);
	const before = parseEnvText(body);
	const eol = body.includes("\r\n") ? "\r\n" : "\n";

	const firstByKey = new Map<string, AssignmentSpan>();
	const duplicates: AssignmentSpan[] = [];
	for (const span of spans) {
		if (firstByKey.has(span.key)) duplicates.push(span);
		else firstByKey.set(span.key, span);
	}

	const updatedKeys = new Set(entries.map(([key]) => key));
	const edits: { start: number; end: number; text: string }[] = [];
	const appended: string[] = [];
	for (const [key, value] of entries) {
		const canonical = `${key}=${serializeEnvValue(key, value)}`;
		const span = firstByKey.get(key);
		if (span) edits.push({ start: span.start, end: span.end, text: canonical });
		else appended.push(canonical);
	}
	for (const span of duplicates) {
		if (!updatedKeys.has(span.key)) continue;
		edits.push({ start: span.start, end: nextLineStart(body, span.end), text: "" });
	}

	let result = applyEdits(body, edits);
	if (appended.length > 0) {
		if (result.length > 0 && !result.endsWith("\n")) result += eol;
		result += `${appended.join(eol)}${eol}`;
	}

	const after = parseEnvText(result);
	for (const [key, value] of entries) {
		if (after[key] !== value) throw new Error(`${key} değeri .env biçiminde kaydedilemedi.`);
	}
	for (const [key, value] of Object.entries(before)) {
		if (updatedKeys.has(key)) continue;
		if (after[key] !== value) throw new Error(UNSAFE_STRUCTURE_MESSAGE);
	}
	for (const key of Object.keys(after)) {
		if (updatedKeys.has(key)) continue;
		if (!Object.hasOwn(before, key)) throw new Error(UNSAFE_STRUCTURE_MESSAGE);
	}
	return `${bom}${result}`;
}

type GitResult = { available: boolean; status: number | null };

function runGit(workingDir: string, args: string[]): GitResult {
	const result = spawnSync("git", args, { cwd: workingDir, encoding: "utf8", windowsHide: true });
	if (result.error) return { available: false, status: null };
	return { available: true, status: result.status };
}

function ensureGitignoreRule(workingDir: string): void {
	const gitignorePath = resolve(workingDir, ".gitignore");
	let text = "";
	try {
		text = readFileSync(gitignorePath, "utf8");
	} catch (error) {
		if (!isEnoent(error)) throw new Error(GIT_CHECK_MESSAGE);
	}
	const hasRule = text
		.split(/\r?\n/)
		.some((line) => line.trim() === ".env" || line.trim() === "/.env");
	if (hasRule) return;
	const eol = text.includes("\r\n") ? "\r\n" : "\n";
	const prefix = text.length === 0 || text.endsWith("\n") ? "" : eol;
	try {
		writeFileSync(gitignorePath, `${text}${prefix}.env${eol}`, "utf8");
	} catch {
		throw new Error(GIT_CHECK_MESSAGE);
	}
}

// Credentials must never land in a tracked file. A repository that cannot be
// inspected stops the write instead of guessing.
function ensureEnvIgnored(workingDir: string, options: { allowOutsideGitRepo?: boolean } = {}): void {
	const inside = runGit(workingDir, ["rev-parse", "--is-inside-work-tree"]);
	if (!inside.available) {
		if (existsSync(resolve(workingDir, ".git"))) throw new Error(GIT_CHECK_MESSAGE);
		if (options.allowOutsideGitRepo) return;
		ensureGitignoreRule(workingDir);
		return;
	}
	if (inside.status !== 0) {
		if (options.allowOutsideGitRepo) return;
		ensureGitignoreRule(workingDir);
		return;
	}
	const tracked = runGit(workingDir, ["ls-files", "--error-unmatch", "--", ".env"]);
	if (!tracked.available) throw new Error(GIT_CHECK_MESSAGE);
	if (tracked.status === 0) throw new Error(TRACKED_MESSAGE);
	const ignored = runGit(workingDir, ["check-ignore", "--quiet", "--", ".env"]);
	if (!ignored.available) throw new Error(GIT_CHECK_MESSAGE);
	if (ignored.status === 0) return;
	ensureGitignoreRule(workingDir);
	const verified = runGit(workingDir, ["check-ignore", "--quiet", "--", ".env"]);
	if (!verified.available || verified.status !== 0) throw new Error(GIT_CHECK_MESSAGE);
}

function writeEnvAtomically(path: string, content: string): void {
	const temp = resolve(dirname(path), `.env.${process.pid}.${randomUUID()}.tmp`);
	try {
		writeFileSync(temp, content, { encoding: "utf8", mode: 0o600 });
		try {
			chmodSync(temp, 0o600);
		} catch {
			// Windows has no POSIX mode bits; the file is still user-owned.
		}
		renameSync(temp, path);
		validFallbackEnvCache.delete(envCacheKey(path));
	} catch {
		try {
			rmSync(temp, { force: true });
		} catch {
			// The temp file is already gone or unreachable.
		}
		throw new Error(`.env dosyası yazılamadı: ${path}`);
	}
}

/**
 * Syncs non-empty updates to `<getKatipHome()>/.env` (or `options.globalPath`)
 * atomically without creating `.gitignore` outside git repositories.
 */
export function syncGlobalEnvKeys(
	updates: Readonly<Record<string, string | undefined>>,
	options?: { globalPath?: string; keys?: readonly string[]; env?: NodeJS.ProcessEnv },
): string[] {
	const allowedKeys = options?.keys ? new Set(options.keys) : undefined;
	const filtered = Object.entries(updates).filter(
		(entry): entry is [string, string] =>
			entry[1] !== undefined && entry[1] !== "" && (!allowedKeys || allowedKeys.has(entry[0])),
	);
	if (filtered.length === 0) return [];

	const targetPath = resolveGlobalEnvPath(options?.env ?? process.env, options?.globalPath);
	const current = readEnvSource(targetPath);
	const currentValues = parseEnvText(stripBom(current));
	const changed = filtered.filter(([key, value]) => currentValues[key] !== value);
	if (changed.length === 0) return [];

	const next = updateEnvText(current, Object.fromEntries(changed));
	if (next === current) return [];

	const targetDir = dirname(targetPath);
	mkdirSync(targetDir, { recursive: true, mode: 0o700 });
	ensureEnvIgnored(targetDir, { allowOutsideGitRepo: true });
	writeEnvAtomically(targetPath, next);
	return changed.map(([key]) => key);
}

/**
 * Writes the pending research values and returns the changed variable names.
 * Values already in the file are skipped, so a re-run that keeps everything
 * leaves the file and its mtime untouched.
 */
export function saveProjectEnv(
	context: ProjectEnvContext,
	updates: Readonly<Record<string, string>>,
	env: NodeJS.ProcessEnv = process.env,
): string[] {
	const changed = Object.entries(updates).filter(
		([key, value]) => value !== "" && context.values[key] !== value,
	);
	if (changed.length === 0) return [];

	const current = readEnvSource(context.path);
	if (current !== context.source) throw new Error("Kurulum sırasında .env değişti; ayarları yeniden açın.");
	const next = updateEnvText(current, Object.fromEntries(changed));
	if (next === current) return [];

	ensureEnvIgnored(dirname(context.path));
	writeEnvAtomically(context.path, next);

	context.source = next;
	const updatedNormalized = new Set<string>();
	for (const [key, value] of changed) {
		const normalized = normalizeEnvKey(key);
		updatedNormalized.add(normalized);
		context.values[key] = value;
		if (context.fallbackValues) {
			for (const fallbackKey of Object.keys(context.fallbackValues)) {
				if (normalizeEnvKey(fallbackKey) === normalized) delete context.fallbackValues[fallbackKey];
			}
		}
		// A real shell variable keeps its value for this process; only the file
		// copy this run loaded is refreshed.
		if (!context.inheritedKeys.has(normalized)) env[key] = value;
	}
	if (context.fallbackKeys) {
		context.fallbackKeys = new Set([...context.fallbackKeys].filter((entry) => !updatedNormalized.has(entry)));
	}
	return changed.map(([key]) => key);
}
