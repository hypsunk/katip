import { accessSync, constants as fsConstants, existsSync, readFileSync, statSync } from "node:fs";
import { access as accessAsync } from "node:fs/promises";
import { delimiter, dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";

const PATH_LOOKUP_CACHE = new Map<string, { found: boolean; at: number }>();
const PATH_LOOKUP_CACHE_MAX = 64;
const PATH_LOOKUP_TTL_MS = 30_000;

function pathCandidates(name: string, env: NodeJS.ProcessEnv): { dirs: string[]; candidates: string[]; cacheKey: string } {
	const rawPath = env.PATH ?? env.Path ?? "";
	const rawPathExt = process.platform === "win32" ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM") : "";
	const cacheKey = `${name}\0${rawPath}\0${rawPathExt}`;
	if (!rawPath) return { dirs: [], candidates: [], cacheKey };
	const dirs = rawPath.split(delimiter).map((dir) => dir.trim().replace(/^"+|"+$/gu, "")).filter(Boolean);
	if (process.platform === "win32") {
		const exts = rawPathExt.split(";").map((ext) => ext.trim()).filter(Boolean);
		const lower = name.toLowerCase();
		const hasExt = exts.some((ext) => lower.endsWith(ext.toLowerCase()));
		return { dirs, candidates: hasExt ? [name] : exts.map((ext) => `${name}${ext.toLowerCase()}`), cacheKey };
	}
	return { dirs, candidates: [name], cacheKey };
}

function writePathCache(cacheKey: string, found: boolean, now: number): void {
	if (PATH_LOOKUP_CACHE.size >= PATH_LOOKUP_CACHE_MAX) {
		const oldest = PATH_LOOKUP_CACHE.keys().next().value;
		if (oldest !== undefined) PATH_LOOKUP_CACHE.delete(oldest);
	}
	PATH_LOOKUP_CACHE.set(cacheKey, { found, at: now });
}

export function hasExecutableOnPath(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
	const { dirs, candidates, cacheKey } = pathCandidates(name, env);
	if (dirs.length === 0) return false;
	const useCache = env === process.env;
	const now = useCache ? Date.now() : 0;
	if (useCache) {
		const hit = PATH_LOOKUP_CACHE.get(cacheKey);
		if (hit && now - hit.at < PATH_LOOKUP_TTL_MS) return hit.found;
	}
	let found = false;
	if (process.platform === "win32") {
		outer: for (const dir of dirs) {
			for (const candidate of candidates) {
				if (existsSync(join(dir, candidate))) {
					found = true;
					break outer;
				}
			}
		}
	} else {
		for (const dir of dirs) {
			try {
				accessSync(join(dir, name), fsConstants.X_OK);
				found = true;
				break;
			} catch {
				// not found or not executable
			}
		}
	}
	if (useCache) writePathCache(cacheKey, found, now);
	return found;
}

export async function hasExecutableOnPathAsync(name: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
	const { dirs, candidates, cacheKey } = pathCandidates(name, env);
	if (dirs.length === 0) return false;
	const useCache = env === process.env;
	const now = useCache ? Date.now() : 0;
	if (useCache) {
		const hit = PATH_LOOKUP_CACHE.get(cacheKey);
		if (hit && now - hit.at < PATH_LOOKUP_TTL_MS) return hit.found;
	}
	const mode = process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK;
	let found = false;
	outer: for (const dir of dirs) {
		const checks = await Promise.all(
			candidates.map((candidate) => accessAsync(join(dir, candidate), mode).then(() => true, () => false)),
		);
		if (checks.some(Boolean)) {
			found = true;
			break outer;
		}
	}
	if (useCache) writePathCache(cacheKey, found, now);
	return found;
}

export interface StatFileCache<T> {
	get(absPath: string, loader: () => T): T;
	invalidate(absPath?: string): void;
}

/** `(absPath, mtimeMs, size, ino)` tabanlı hafif dosya önbelleği (atomik yeniden adlandırmaları anında algılar). */
export function createStatFileCache<T>(maxEntries = 32): StatFileCache<T> {
	const cache = new Map<string, { mtimeMs: number; size: number; ino: number; value: T }>();
	return {
		get(absPath: string, loader: () => T): T {
			let mtimeMs = -1;
			let size = -1;
			let ino = -1;
			try {
				const st = statSync(absPath);
				mtimeMs = st.mtimeMs;
				size = st.size;
				ino = st.ino;
			} catch {
				cache.delete(absPath);
				return loader();
			}
			const hit = cache.get(absPath);
			if (hit && hit.mtimeMs === mtimeMs && hit.size === size && hit.ino === ino) {
				return hit.value;
			}
			const value = loader();
			if (cache.size >= maxEntries) {
				const oldest = cache.keys().next().value;
				if (oldest !== undefined) cache.delete(oldest);
			}
			cache.set(absPath, { mtimeMs, size, ino, value });
			return value;
		},
		invalidate(absPath?: string): void {
			if (absPath === undefined) cache.clear();
			else cache.delete(absPath);
		},
	};
}

export async function runWithBoundedConcurrency<T, R>(
	items: readonly T[],
	concurrency: number,
	worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	if (items.length === 0) return [];
	const limit = Math.max(1, Math.min(Math.floor(concurrency), items.length));
	const results = new Array<R>(items.length);
	let cursor = 0;
	await Promise.all(
		Array.from({ length: limit }, async () => {
			while (true) {
				const idx = cursor;
				if (idx >= items.length) return;
				cursor += 1;
				results[idx] = await worker(items[idx]!, idx);
			}
		}),
	);
	return results;
}

export function resolveKatipAppRoot(fromUrl: string): string {
	let current = dirname(fileURLToPath(fromUrl));
	for (let depth = 0; depth < 6; depth += 1) {
		if (
			existsSync(join(current, "package.json")) &&
			(existsSync(join(current, "prompts")) || existsSync(join(current, ".katip")))
		) {
			return current;
		}
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return resolvePath(dirname(fileURLToPath(fromUrl)), "..", "..");
}

export const APP_ROOT = resolveKatipAppRoot(import.meta.url);

export const KATIP_VERSION = (() => {
	try {
		const pkg = JSON.parse(readFileSync(resolvePath(APP_ROOT, "package.json"), "utf8")) as { version?: string };
		return pkg.version ?? "dev";
	} catch {
		return "dev";
	}
})();

export { KATIP_ASCII_LOGO as KATIP_AGENT_LOGO } from "../../logo.mjs";
