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
	get(absPath: string, loader: () => T, onMissing?: () => T): T;
	invalidate(absPath?: string): void;
}

const RACY_STAT_WINDOW_NS = 50_000_000n;
const RACY_RAW_MAX_BYTES = 4n * 1024n * 1024n;

type StatCacheEntry<T> = {
	mtimeNs: bigint;
	ctimeNs: bigint;
	size: bigint;
	ino: bigint;
	racy: boolean;
	raw?: Buffer;
	value: T;
};

/** `(absPath, mtimeNs, ctimeNs, size, ino)` tabanlı hafif dosya önbelleği (racy-mtime doğrulamalı; aynı tick/boyut yerinde yazmaları ve atomik yeniden adlandırmaları algılar). */
export function createStatFileCache<T>(maxEntries = 32): StatFileCache<T> {
	const cache = new Map<string, StatCacheEntry<T>>();
	const readRawIfSmall = (absPath: string, size: bigint): Buffer | undefined => {
		if (size < 0n || size > RACY_RAW_MAX_BYTES) return undefined;
		try {
			return readFileSync(absPath);
		} catch {
			return undefined;
		}
	};
	return {
		get(absPath: string, loader: () => T, onMissing?: () => T): T {
			if (maxEntries <= 0) {
				if (onMissing) {
					try { statSync(absPath); } catch { return onMissing(); }
				}
				return loader();
			}
			let mtimeNs: bigint;
			let ctimeNs: bigint;
			let size: bigint;
			let ino: bigint;
			try {
				const st = statSync(absPath, { bigint: true });
				mtimeNs = st.mtimeNs;
				ctimeNs = st.ctimeNs;
				size = st.size;
				ino = st.ino;
			} catch {
				cache.delete(absPath);
				return onMissing ? onMissing() : loader();
			}
			const nowNs = BigInt(Date.now()) * 1_000_000n;
			const isCurrentlyRacy = nowNs - mtimeNs < RACY_STAT_WINDOW_NS || nowNs - ctimeNs < RACY_STAT_WINDOW_NS;
			const hit = cache.get(absPath);
			if (hit && hit.mtimeNs === mtimeNs && hit.ctimeNs === ctimeNs && hit.size === size && hit.ino === ino) {
				if (!hit.racy && !isCurrentlyRacy) return hit.value;
				if (hit.raw !== undefined) {
					const cur = readRawIfSmall(absPath, size);
					if (cur !== undefined && cur.equals(hit.raw)) {
						if (!isCurrentlyRacy) {
							hit.racy = false;
							hit.raw = undefined;
						}
						return hit.value;
					}
					cache.delete(absPath);
					const value = loader();
					cache.set(absPath, { mtimeNs, ctimeNs, size, ino, racy: isCurrentlyRacy, raw: isCurrentlyRacy ? cur : undefined, value });
					return value;
				}
			}
			cache.delete(absPath);
			const raw = isCurrentlyRacy ? readRawIfSmall(absPath, size) : undefined;
			const value = loader();
			if (cache.size >= maxEntries) {
				const oldest = cache.keys().next().value;
				if (oldest !== undefined) cache.delete(oldest);
			}
			cache.set(absPath, { mtimeNs, ctimeNs, size, ino, racy: isCurrentlyRacy, raw, value });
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
	const rawLimit = Number.isFinite(concurrency)
		? Math.floor(concurrency)
		: concurrency === Number.POSITIVE_INFINITY
			? items.length
			: 1;
	const limit = Math.max(1, Math.min(rawLimit, items.length));
	const results = new Array<R>(items.length);
	let cursor = 0;
	let failed = false;
	await Promise.all(
		Array.from({ length: limit }, async () => {
			while (!failed) {
				const idx = cursor;
				if (idx >= items.length) return;
				cursor += 1;
				try {
					results[idx] = await worker(items[idx]!, idx);
				} catch (error) {
					failed = true;
					throw error;
				}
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
