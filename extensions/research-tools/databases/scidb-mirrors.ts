import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";

import { getKatipStateDir } from "../../../dist/config/paths.js";
import { writeFileAtomicSync } from "../../../scripts/lib/research/workspace.mjs";
import { readDatabaseEnv } from "./database-env.js";
import { readBoundedUtf8Text, validateUrlHostnameSync } from "./fetch-content-helpers.js";

export const SCIDB_OFFICIAL_MIRRORS = [
	"https://annas-archive.gl",
	"https://annas-archive.pk",
	"https://annas-archive.gd",
] as const;

export const SCIDB_BASE_ENV = "ANNAS_ARCHIVE_MIRROR";
export const SCIDB_MIRRORS_ENV = "ANNAS_ARCHIVE_MIRRORS";
export const SCIDB_PROBE_ENV = "KATIP_SCIDB_PROBE";
export const SCIDB_MIRROR_PROBE_TIMEOUT_MS = 5_000;
export const SCIDB_MIRROR_CACHE_TTL_MS = 30 * 60 * 1000;

const CHALLENGE_MARKERS = [/DDoS-Guard/i, /Checking your browser before accessing/i, /\.well-known\/ddos-guard/i];
const AUTHENTIC_MARKERS = [
	/Anna['’`]?s\s+Archive/i,
	/annas-archive\./i,
	/\/scidb\b/i,
	/SciDB/i,
];
const ISP_BLOCK_MARKERS = [
	/btk\.gov\.tr/i,
	/5651\s+sayılı/i,
	/erişim(?:e)?\s+engellenmiştir/i,
	/mahkeme\s+kararı(?:yla)?/i,
	/bilgi\s+teknolojileri\s+ve\s+iletişim\s+kurumu/i,
	/internet\s+sitesine\s+erişim/i,
];

export interface MirrorProbeResult {
	mirror: string;
	ok: boolean;
	status?: number;
	latencyMs: number;
	reason: string;
}

interface MirrorCacheRecord {
	mirror: string;
	checkedAt: number;
	poolKey: string;
}

let memoryCache: MirrorCacheRecord | null = null;
const inflightProbes = new Map<string, Promise<string | null>>();

function mirrorCachePath(): string {
	return join(getKatipStateDir(), "scidb-mirror.json");
}

function normalizeMirrorUrl(raw: string): string | null {
	const trimmed = raw.trim().replace(/\/+$/, "");
	if (!trimmed) return null;
	const check = validateUrlHostnameSync(trimmed, { requireHttps: true });
	return check.ok ? check.url.origin : null;
}

export function parseCustomSciDbMirrors(raw?: string): string[] {
	const value = raw ?? readDatabaseEnv(SCIDB_MIRRORS_ENV) ?? "";
	if (!value.trim()) return [];
	const out: string[] = [];
	for (const part of value.split(/[\s,;]+/u)) {
		const norm = normalizeMirrorUrl(part);
		if (norm && !out.includes(norm)) out.push(norm);
	}
	return out;
}

export function getSciDbMirrorPool(): string[] {
	const custom = parseCustomSciDbMirrors();
	const pool: string[] = [];
	for (const item of [...custom, ...SCIDB_OFFICIAL_MIRRORS]) {
		if (!pool.includes(item)) pool.push(item);
	}
	return pool;
}

export function scidbMirrorProbeEnabled(): boolean {
	const flag = readDatabaseEnv(SCIDB_PROBE_ENV)?.trim().toLowerCase();
	if (flag === "0" || flag === "false" || flag === "off") return false;
	if (flag === "1" || flag === "true" || flag === "on") return true;
	return !process.env.NODE_TEST_CONTEXT;
}

export function isIspBlockPage(status: number, body: string): boolean {
	if (status === 451) return true;
	if (!body) return false;
	return ISP_BLOCK_MARKERS.some((re) => re.test(body));
}

export function isAuthenticSciDbProbeResponse(status: number, body: string, location?: string | null): boolean {
	if (status >= 500 || isIspBlockPage(status, body)) return false;
	if (status === 403 && CHALLENGE_MARKERS.some((re) => re.test(body))) return true;
	if (status >= 300 && status < 400) {
		if (!location) return false;
		const loc = location.trim();
		if (loc.startsWith("//")) return false;
		if (loc.startsWith("/")) {
			return /^\/(?:$|scidb(?:\/|\?|$)|search(?:\/|\?|$)|\?)/i.test(loc);
		}
		try {
			const parsed = new URL(loc);
			if (parsed.protocol !== "https:") return false;
			return /(?:^|\.)annas-archive\.[a-z]+$|(?:^|\.)ddos-guard\.(?:net|org|com)$/i.test(parsed.hostname);
		} catch {
			return false;
		}
	}
	if (status >= 200 && status < 300) {
		return AUTHENTIC_MARKERS.some((re) => re.test(body)) || CHALLENGE_MARKERS.some((re) => re.test(body));
	}
	return false;
}

function readDiskMirrorCache(poolKey: string, now: number): { mirror: string; checkedAt: number } | null {
	try {
		const path = mirrorCachePath();
		if (!existsSync(path)) return null;
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<MirrorCacheRecord>;
		if (
			typeof parsed.mirror === "string" &&
			typeof parsed.checkedAt === "number" &&
			Number.isFinite(parsed.checkedAt) &&
			parsed.checkedAt <= now &&
			parsed.poolKey === poolKey &&
			now - parsed.checkedAt < SCIDB_MIRROR_CACHE_TTL_MS
		) {
			return { mirror: parsed.mirror, checkedAt: parsed.checkedAt };
		}
	} catch {}
	return null;
}

function writeDiskMirrorCache(record: MirrorCacheRecord): void {
	try {
		const path = mirrorCachePath();
		mkdirSync(dirname(path), { recursive: true });
		writeFileAtomicSync(path, `${JSON.stringify(record, null, 2)}\n`);
	} catch {}
}

export function invalidateSciDbMirrorCache(mirror?: string): void {
	if (!mirror || memoryCache?.mirror === mirror) memoryCache = null;
	try {
		const path = mirrorCachePath();
		if (!existsSync(path)) return;
		if (!mirror) {
			unlinkSync(path);
			return;
		}
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<MirrorCacheRecord>;
		if (parsed.mirror === mirror) unlinkSync(path);
	} catch {}
}

export function resetSciDbMirrorProbeForTests(): void {
	memoryCache = null;
	inflightProbes.clear();
}

export async function probeSciDbMirrors(options: {
	mirrors?: readonly string[];
	timeoutMs?: number;
	signal?: AbortSignal;
	userAgent?: string;
	fetchFn?: typeof fetch;
	persist?: boolean;
} = {}): Promise<{ winner: string | null; results: MirrorProbeResult[] }> {
	const mirrors = [...(options.mirrors ?? getSciDbMirrorPool())];
	if (mirrors.length === 0) return { winner: null, results: [] };
	const timeoutMs = options.timeoutMs ?? SCIDB_MIRROR_PROBE_TIMEOUT_MS;
	const fetchImpl = options.fetchFn ?? globalThis.fetch;
	const ua =
		options.userAgent ??
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

	const controllers = mirrors.map(() => new AbortController());
	const onParentAbort = () => {
		for (const c of controllers) c.abort();
	};
	if (options.signal?.aborted) {
		return { winner: null, results: mirrors.map((mirror) => ({ mirror, ok: false, latencyMs: 0, reason: "iptal edildi" })) };
	}
	options.signal?.addEventListener("abort", onParentAbort, { once: true });

	const results: MirrorProbeResult[] = [];
	let winner: string | null = null;

	const probeOne = async (mirror: string, idx: number): Promise<MirrorProbeResult> => {
		const startedAt = Date.now();
		const ctrl = controllers[idx]!;
		const timer = setTimeout(() => ctrl.abort(), timeoutMs);
		timer.unref?.();
		try {
			const res = await fetchImpl(`${mirror}/scidb`, {
				method: "GET",
				redirect: "manual",
				signal: ctrl.signal,
				headers: {
					accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
					"accept-language": "tr-TR,tr;q=0.9,en-US;q=0.8",
					"user-agent": ua,
				},
			});
			const body = (await readBoundedUtf8Text(res, 16_384, { truncate: true }).catch(() => "")) ?? "";
			const location = res.headers?.get?.("location") ?? null;
			const ok = isAuthenticSciDbProbeResponse(res.status, body, location);
			const reason = ok
				? `HTTP ${res.status}`
				: isIspBlockPage(res.status, body)
					? `ISS/erişim engeli (HTTP ${res.status})`
					: `geçersiz yanıt (HTTP ${res.status})`;
			return { mirror, ok, status: res.status, latencyMs: Date.now() - startedAt, reason };
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			const aborted = ctrl.signal.aborted && !options.signal?.aborted;
			return {
				mirror,
				ok: false,
				latencyMs: Date.now() - startedAt,
				reason: aborted ? `zaman aşımı (${Math.round(timeoutMs / 1000)} sn)` : msg.slice(0, 100),
			};
		} finally {
			clearTimeout(timer);
		}
	};

	let done = false;
	try {
		await new Promise<void>((resolveDone) => {
			let remaining = mirrors.length;
			for (let i = 0; i < mirrors.length; i += 1) {
				const mirror = mirrors[i]!;
				void probeOne(mirror, i).then((result) => {
					if (!done) results.push(result);
					remaining -= 1;
					if (result.ok && !winner) {
						winner = result.mirror;
						done = true;
						for (let j = 0; j < controllers.length; j += 1) {
							if (j !== i) controllers[j]!.abort();
						}
						resolveDone();
						return;
					}
					if (remaining === 0 && !done) {
						done = true;
						resolveDone();
					}
				});
			}
		});
	} finally {
		done = true;
		options.signal?.removeEventListener("abort", onParentAbort);
	}

	if (winner && options.persist !== false) {
		const record: MirrorCacheRecord = {
			mirror: winner,
			checkedAt: Date.now(),
			poolKey: mirrors.join("|"),
		};
		memoryCache = record;
		writeDiskMirrorCache(record);
	}

	return { winner, results: [...results] };
}

export async function resolvePreferredSciDbMirror(options: {
	signal?: AbortSignal;
	userAgent?: string;
	forceProbe?: boolean;
} = {}): Promise<string | null> {
	if (readDatabaseEnv(SCIDB_BASE_ENV)) return null;
	if (!options.forceProbe && !scidbMirrorProbeEnabled()) return null;
	if (options.signal?.aborted) return null;

	const pool = getSciDbMirrorPool();
	const poolKey = pool.join("|");
	const now = Date.now();

	if (!options.forceProbe) {
		if (memoryCache && memoryCache.poolKey === poolKey && memoryCache.checkedAt <= now && now - memoryCache.checkedAt < SCIDB_MIRROR_CACHE_TTL_MS) {
			return memoryCache.mirror;
		}
		const fromDisk = readDiskMirrorCache(poolKey, now);
		if (fromDisk && pool.includes(fromDisk.mirror)) {
			memoryCache = { mirror: fromDisk.mirror, checkedAt: fromDisk.checkedAt, poolKey };
			return fromDisk.mirror;
		}
	}

	let shared = options.forceProbe ? undefined : inflightProbes.get(poolKey);
	if (!shared) {
		shared = probeSciDbMirrors({
			mirrors: pool,
			userAgent: options.userAgent,
		})
			.then((res) => res.winner)
			.finally(() => {
				if (inflightProbes.get(poolKey) === shared) inflightProbes.delete(poolKey);
			});
		inflightProbes.set(poolKey, shared);
	}
	if (!options.signal) return await shared;
	return await new Promise<string | null>((resolvePromise) => {
		if (options.signal!.aborted) {
			resolvePromise(null);
			return;
		}
		const onAbort = () => resolvePromise(null);
		options.signal!.addEventListener("abort", onAbort, { once: true });
		void shared!.then(
			(value) => {
				options.signal!.removeEventListener("abort", onAbort);
				resolvePromise(value);
			},
			() => {
				options.signal!.removeEventListener("abort", onAbort);
				resolvePromise(null);
			},
		);
	});
}
