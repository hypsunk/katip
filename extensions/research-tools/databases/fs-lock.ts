// Pure node:fs atomic directory lock (<filePath>.lock) for cross-process coordination:
// atomic mkdir (POSIX + Windows NTFS), guarded stale-lock recovery with clock-skew safety,
// unref'd utimes heartbeats, compromise detection, and AbortSignal-aware jittered retries.
import { rmSync, statSync } from "node:fs";
import { mkdir, rm, stat, utimes } from "node:fs/promises";

export interface FileLockOptions {
	staleMs?: number;
	updateMs?: number;
	maxRetries?: number;
	retryMinMs?: number;
	retryMaxMs?: number;
	signal?: AbortSignal;
	onCompromised?: (error: Error) => void;
}

export type ReleaseLock = () => Promise<void>;
type LockIdentity = { ino: bigint; mtimeNs: bigint };
type ActiveLock = LockIdentity & { lockPath: string };

const activeLocks = new Set<ActiveLock>();
let exitHookRegistered = false;

const errorCode = (err: unknown): string | undefined =>
	err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string"
		? (err as { code: string }).code
		: undefined;

const abortError = (signal: AbortSignal): Error =>
	signal.reason instanceof Error ? signal.reason : Object.assign(new Error("This operation was aborted"), { name: "AbortError" });

const lockError = (message: string, code: string): NodeJS.ErrnoException => Object.assign(new Error(message), { code });

const finiteInt = (value: number | undefined, fallback: number, min: number): number =>
	typeof value === "number" && Number.isFinite(value) ? Math.max(min, Math.floor(value)) : fallback;

const sameLock = (st: LockIdentity, expected: LockIdentity): boolean =>
	st.mtimeNs === expected.mtimeNs && (expected.ino === 0n || st.ino === expected.ino);

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.reject(abortError(signal));
	if (ms <= 0) return Promise.resolve();
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const onAbort = () => { clearTimeout(timer); reject(abortError(signal!)); };
	const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
	signal?.addEventListener("abort", onAbort, { once: true });
	return promise;
}

async function removeLockDirSafe(dirPath: string): Promise<void> {
	try {
		await rm(dirPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
	} catch (error) {
		const code = errorCode(error);
		if (code !== "ENOENT" && code !== "EBUSY" && code !== "EPERM") throw error;
	}
}

function ensureExitHook(): void {
	if (exitHookRegistered) return;
	exitHookRegistered = true;
	process.on("exit", () => {
		for (const lock of activeLocks) {
			try {
				if (sameLock(statSync(lock.lockPath, { bigint: true }), lock)) {
					rmSync(lock.lockPath, { recursive: true, force: true });
				}
			} catch { /* best-effort exit cleanup */ }
		}
		activeLocks.clear();
	});
}

async function touchMtime(lockPath: string, nowMs = Date.now()): Promise<LockIdentity> {
	const now = new Date(nowMs);
	await utimes(lockPath, now, now);
	const st = await stat(lockPath, { bigint: true });
	return { ino: st.ino, mtimeNs: st.mtimeNs };
}

// Exclusive <lockPath>.recover guard prevents concurrent stale-lock detectors
// from deleting a fresh lock acquired by the first recovery winner.
async function tryRecoverStaleLock(lockPath: string, observed: LockIdentity, staleMs: number): Promise<boolean> {
	const recoverPath = `${lockPath}.recover`;
	try {
		await mkdir(recoverPath);
	} catch (error) {
		if (errorCode(error) === "EEXIST") {
			const rst = await stat(recoverPath, { bigint: true }).catch(() => undefined);
			if (rst && Date.now() - Number(rst.mtimeNs / 1_000_000n) > staleMs) await removeLockDirSafe(recoverPath).catch(() => {});
		}
		return false;
	}
	try {
		const current = await stat(lockPath, { bigint: true }).catch(() => undefined);
		if (!current) return true;
		if (sameLock(current, observed)) {
			await removeLockDirSafe(lockPath);
			return true;
		}
		return false;
	} finally {
		await removeLockDirSafe(recoverPath).catch(() => {});
	}
}

export async function acquireFileLock(filePath: string, options: FileLockOptions = {}): Promise<ReleaseLock> {
	const { signal, onCompromised } = options;
	if (signal?.aborted) throw abortError(signal);
	const staleMs = finiteInt(options.staleMs, 15_000, 20);
	const defaultUpdate = Math.max(20, Math.min(5_000, Math.floor(staleMs / 3)));
	const updateMs = Math.min(finiteInt(options.updateMs, defaultUpdate, 20), Math.max(20, Math.floor(staleMs / 2)));
	const maxRetries = finiteInt(options.maxRetries, 0, 0);
	const retryMinMs = finiteInt(options.retryMinMs, 100, 5);
	const retryMaxMs = Math.max(retryMinMs, finiteInt(options.retryMaxMs, 500, 5));
	const lockPath = `${filePath}.lock`;

	let seenLock: LockIdentity | undefined;
	let seenSinceMono = 0;
	let immediateRetries = 0;
	let winPermRetries = 0;

	for (let attempt = 0; ; ) {
		if (signal?.aborted) throw abortError(signal);
		try {
			await mkdir(lockPath);
			break;
		} catch (error) {
			const code = errorCode(error);
			if (process.platform === "win32" && (code === "EPERM" || code === "EACCES" || code === "EBUSY") && winPermRetries < 5) {
				winPermRetries += 1;
				await sleepWithAbort(15, signal);
				continue;
			}
			if (code !== "EEXIST") throw error;
			winPermRetries = 0;
			const st = await stat(lockPath, { bigint: true }).catch((err) => (errorCode(err) === "ENOENT" ? null : undefined));
			if (st === null && immediateRetries < 2) { immediateRetries += 1; continue; }
			if (st) {
				const nowMs = Date.now();
				const nowMono = performance.now();
				const mtimeMs = Number(st.mtimeNs / 1_000_000n);
				let stale = nowMs - mtimeMs > staleMs;
				if (!stale && mtimeMs > nowMs) {
					if (!seenLock || !sameLock(st, seenLock)) {
						seenLock = { ino: st.ino, mtimeNs: st.mtimeNs };
						seenSinceMono = nowMono;
					} else if (nowMono - seenSinceMono > staleMs) {
						stale = true;
					}
				} else {
					seenLock = undefined;
				}
				if (stale && immediateRetries < 2) {
					immediateRetries += 1;
					if (await tryRecoverStaleLock(lockPath, { ino: st.ino, mtimeNs: st.mtimeNs }, staleMs)) continue;
				}
			}
			if (attempt >= maxRetries) throw lockError(`Lock file is already held: ${lockPath}`, "ELOCKED");
			const cap = Math.min(retryMaxMs, retryMinMs * (1.5 ** Math.min(attempt, 10)));
			const delayMs = Math.max(5, Math.round(retryMinMs + Math.random() * Math.max(0, cap - retryMinMs)));
			attempt += 1;
			immediateRetries = 0;
			await sleepWithAbort(delayMs, signal);
		}
	}

	let identity: LockIdentity;
	try {
		if (signal?.aborted) throw abortError(signal);
		const st = await stat(lockPath, { bigint: true });
		const nowMs = Date.now();
		const mtimeMs = Number(st.mtimeNs / 1_000_000n);
		identity = Math.abs(mtimeMs - nowMs) > 500 ? await touchMtime(lockPath, nowMs) : { ino: st.ino, mtimeNs: st.mtimeNs };
		if (signal?.aborted) throw abortError(signal);
	} catch (error) {
		await removeLockDirSafe(lockPath).catch(() => {});
		throw error;
	}

	const state: ActiveLock = { lockPath, ino: identity.ino, mtimeNs: identity.mtimeNs };
	activeLocks.add(state);
	ensureExitHook();

	let released = false;
	let compromised = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let beatInFlight: Promise<void> | undefined;
	let lastBeatMono = performance.now();

	const markCompromised = (reason: string) => {
		if (released || compromised) return;
		compromised = true;
		activeLocks.delete(state);
		if (timer) { clearTimeout(timer); timer = undefined; }
		onCompromised?.(lockError(reason, "ECOMPROMISED"));
	};

	const runBeat = async () => {
		if (released || compromised) return;
		try {
			const current = await stat(lockPath, { bigint: true });
			if (released || compromised) return;
			if (!sameLock(current, state)) {
				markCompromised(`Lock file was modified externally: ${lockPath}`);
				return;
			}
			const next = await touchMtime(lockPath);
			if (!compromised) {
				state.ino = next.ino;
				state.mtimeNs = next.mtimeNs;
				lastBeatMono = performance.now();
			}
			if (released || compromised) return;
		} catch (error) {
			if (released || compromised) return;
			const code = errorCode(error);
			if ((code === "EBUSY" || code === "EPERM") && performance.now() - lastBeatMono < staleMs - updateMs) return;
			markCompromised(`Lock heartbeat failed (${code ?? "unknown"}): ${lockPath}`);
		}
	};

	const scheduleBeat = () => {
		if (released || compromised) return;
		timer = setTimeout(() => {
			timer = undefined;
			if (released || compromised) return;
			beatInFlight = runBeat().finally(() => {
				beatInFlight = undefined;
				if (!released && !compromised) scheduleBeat();
			});
		}, updateMs);
		(timer as { unref?: () => void }).unref?.();
	};
	scheduleBeat();

	let releasePromise: Promise<void> | undefined;
	return () => {
		if (releasePromise) return releasePromise;
		released = true;
		activeLocks.delete(state);
		if (timer) { clearTimeout(timer); timer = undefined; }
		releasePromise = (async () => {
			if (beatInFlight) await beatInFlight.catch(() => {});
			if (compromised) return;
			try {
				const current = await stat(lockPath, { bigint: true });
				if (!sameLock(current, state)) return;
			} catch (error) {
				const code = errorCode(error);
				if (code !== "EBUSY" && code !== "EPERM") return;
			}
			await removeLockDirSafe(lockPath);
		})();
		return releasePromise;
	};
}
