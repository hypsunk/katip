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
type LockIdentity = { readonly ino: bigint; mtimeNs: bigint };
type ActiveLock = { readonly lockPath: string; readonly ino: bigint; mtimeNs: bigint };
type SkewTracker = { seen?: LockIdentity; sinceMono: number };

const MAX_TIMER_MS = 2_147_483_647;
const MIN_STALE_MS = 80;
const MIN_UPDATE_MS = 20;

const activeLocks = new Set<ActiveLock>();
let exitHookRegistered = false;

const errorCode = (err: unknown): string | undefined =>
	err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string"
		? (err as { code: string }).code
		: undefined;

const abortError = (signal: AbortSignal): Error =>
	signal.reason instanceof Error ? signal.reason : Object.assign(new Error("This operation was aborted"), { name: "AbortError" });

const lockError = (message: string, code: string): NodeJS.ErrnoException => Object.assign(new Error(message), { code });

const finiteInt = (value: number | undefined, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER): number =>
	typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback;

const sameLock = (st: LockIdentity, expected: LockIdentity): boolean =>
	st.mtimeNs === expected.mtimeNs && (expected.ino === 0n || st.ino === expected.ino);

const computeBackoffMs = (attempt: number, retryMinMs: number, retryMaxMs: number): number => {
	const cap = Math.min(retryMaxMs, retryMinMs * (1.5 ** Math.min(attempt, 10)));
	const raw = Math.round(retryMinMs + Math.random() * Math.max(0, cap - retryMinMs));
	return Math.min(MAX_TIMER_MS, Math.max(5, raw));
};

function isStaleWithSkew(st: LockIdentity, staleMs: number, tracker: SkewTracker): boolean {
	const nowMs = Date.now();
	const nowMono = performance.now();
	const mtimeMs = Number(st.mtimeNs / 1_000_000n);
	if (nowMs - mtimeMs > staleMs) {
		tracker.seen = undefined;
		return true;
	}
	if (mtimeMs > nowMs) {
		if (!tracker.seen || !sameLock(st, tracker.seen)) {
			tracker.seen = { ino: st.ino, mtimeNs: st.mtimeNs };
			tracker.sinceMono = nowMono;
			return false;
		}
		return nowMono - tracker.sinceMono > staleMs;
	}
	tracker.seen = undefined;
	return false;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.reject(abortError(signal));
	const delay = Math.min(MAX_TIMER_MS, Math.max(0, Math.floor(ms)));
	if (delay <= 0) return Promise.resolve();
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const onAbort = () => { clearTimeout(timer); reject(abortError(signal!)); };
	const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, delay);
	signal?.addEventListener("abort", onAbort, { once: true });
	return promise;
}

async function removeLockDirSafe(dirPath: string): Promise<boolean> {
	try {
		await rm(dirPath, { recursive: true, force: true, maxRetries: 4, retryDelay: 25 });
		return true;
	} catch (error) {
		const code = errorCode(error);
		if (code === "ENOENT") return true;
		if (code === "EBUSY" || code === "EPERM" || code === "ENOTEMPTY") return false;
		throw error;
	}
}

async function removeOwnedDir(dirPath: string, expected: LockIdentity): Promise<boolean> {
	const current = await stat(dirPath, { bigint: true }).catch((err) => (errorCode(err) === "ENOENT" ? null : undefined));
	if (current === null) return true;
	if (!current || !sameLock(current, expected)) return false;
	return await removeLockDirSafe(dirPath);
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

async function acquireRecoverGuard(
	recoverPath: string,
	staleMs: number,
	recoverTracker: SkewTracker,
	cleanTracker: SkewTracker,
	signal?: AbortSignal,
): Promise<LockIdentity | undefined> {
	const claimFresh = async (): Promise<LockIdentity | undefined> => {
		for (let i = 0; i < 4; i += 1) {
			if (signal?.aborted) return undefined;
			try {
				await mkdir(recoverPath);
				break;
			} catch (error) {
				const code = errorCode(error);
				if (code === "EEXIST") return undefined;
				if (process.platform === "win32" && (code === "EPERM" || code === "EACCES" || code === "EBUSY") && i < 3) {
					await sleepWithAbort(15, signal).catch(() => {});
					continue;
				}
				throw error;
			}
		}
		recoverTracker.seen = undefined;
		const st = await stat(recoverPath, { bigint: true }).catch(() => undefined);
		if (!st) return undefined;
		return { ino: st.ino, mtimeNs: st.mtimeNs };
	};

	if (signal?.aborted) return undefined;
	try {
		const fresh = await claimFresh();
		if (fresh) return fresh;
	} catch {
		return undefined;
	}

	const rst = await stat(recoverPath, { bigint: true }).catch((err) => (errorCode(err) === "ENOENT" ? null : undefined));
	if (signal?.aborted) return undefined;
	if (rst === null) return await claimFresh().catch(() => undefined);
	if (!rst) return undefined;
	const staleRecover: LockIdentity = { ino: rst.ino, mtimeNs: rst.mtimeNs };
	if (!isStaleWithSkew(staleRecover, staleMs, recoverTracker)) return undefined;

	// Serialize stale .recover cleanup via <recoverPath>.clean + identity check so
	// concurrent detectors cannot delete a winner's freshly re-created .recover guard.
	const cleanPath = `${recoverPath}.clean`;
	let cleanId: LockIdentity | undefined;
	for (let attempt = 0; attempt < 2; attempt += 1) {
		if (signal?.aborted) return undefined;
		try {
			await mkdir(cleanPath);
			cleanTracker.seen = undefined;
			const cst = await stat(cleanPath, { bigint: true }).catch(() => undefined);
			if (!cst) return undefined;
			cleanId = { ino: cst.ino, mtimeNs: cst.mtimeNs };
			break;
		} catch (error) {
			if (errorCode(error) !== "EEXIST" || attempt > 0) return undefined;
			const cst = await stat(cleanPath, { bigint: true }).catch((err) => (errorCode(err) === "ENOENT" ? null : undefined));
			if (cst === null) continue;
			if (!cst) return undefined;
			const staleClean: LockIdentity = { ino: cst.ino, mtimeNs: cst.mtimeNs };
			if (!isStaleWithSkew(staleClean, staleMs, cleanTracker)) return undefined;
			if (!(await removeOwnedDir(cleanPath, staleClean).catch(() => false))) return undefined;
		}
	}
	if (!cleanId) return undefined;

	try {
		if (signal?.aborted) return undefined;
		const cur = await stat(recoverPath, { bigint: true }).catch((err) => (errorCode(err) === "ENOENT" ? null : undefined));
		if (cur === undefined) return undefined;
		if (cur !== null) {
			if (!sameLock(cur, staleRecover)) return undefined;
			const removed = await removeLockDirSafe(recoverPath).catch(() => false);
			if (!removed) return undefined;
		}
		recoverTracker.seen = undefined;
		if (signal?.aborted) return undefined;
		return await claimFresh().catch(() => undefined);
	} finally {
		await removeOwnedDir(cleanPath, cleanId).catch(() => {});
	}
}

// Exclusive <lockPath>.recover guard prevents concurrent stale-lock detectors
// from deleting a fresh lock acquired by the first recovery winner.
async function tryRecoverStaleLock(
	lockPath: string,
	observed: LockIdentity,
	staleMs: number,
	recoverTracker: SkewTracker,
	cleanTracker: SkewTracker,
	signal?: AbortSignal,
): Promise<boolean> {
	const recoverPath = `${lockPath}.recover`;
	const recoverId = await acquireRecoverGuard(recoverPath, staleMs, recoverTracker, cleanTracker, signal);
	if (!recoverId) return false;
	try {
		if (signal?.aborted) return false;
		return await removeOwnedDir(lockPath, observed);
	} finally {
		await removeOwnedDir(recoverPath, recoverId).catch(() => {});
	}
}

export async function acquireFileLock(filePath: string, options: FileLockOptions = {}): Promise<ReleaseLock> {
	const { signal, onCompromised } = options;
	if (signal?.aborted) throw abortError(signal);
	const staleMs = finiteInt(options.staleMs, 15_000, MIN_STALE_MS, MAX_TIMER_MS);
	const maxUpdateMs = Math.floor((staleMs - 1) / 2);
	const defaultUpdate = Math.max(MIN_UPDATE_MS, Math.min(5_000, Math.floor(staleMs / 3)));
	const updateMs = finiteInt(options.updateMs, defaultUpdate, MIN_UPDATE_MS, maxUpdateMs);
	const maxRetries = finiteInt(options.maxRetries, 0, 0);
	const retryMinMs = finiteInt(options.retryMinMs, 100, 5, MAX_TIMER_MS);
	const retryMaxMs = Math.max(retryMinMs, finiteInt(options.retryMaxMs, 500, 5, MAX_TIMER_MS));
	const lockPath = `${filePath}.lock`;

	const lockTracker: SkewTracker = { sinceMono: 0 };
	const recoverTracker: SkewTracker = { sinceMono: 0 };
	const cleanTracker: SkewTracker = { sinceMono: 0 };
	let immediateRetries = 0;
	let winPermRetries = 0;

	for (let attempt = 0; ; ) {
		if (signal?.aborted) throw abortError(signal);
		try {
			await mkdir(lockPath);
			break;
		} catch (error) {
			const code = errorCode(error);
			if (signal?.aborted) throw abortError(signal);
			if (process.platform === "win32" && (code === "EPERM" || code === "EACCES" || code === "EBUSY")) {
				if (winPermRetries < 5) {
					winPermRetries += 1;
					const quickDelay = Math.max(5, Math.min(retryMaxMs, 15 * winPermRetries));
					await sleepWithAbort(quickDelay, signal);
					continue;
				}
				if (attempt < maxRetries) {
					const delayMs = computeBackoffMs(attempt, retryMinMs, retryMaxMs);
					attempt += 1;
					immediateRetries = 0;
					await sleepWithAbort(delayMs, signal);
					continue;
				}
				throw error;
			}
			if (code !== "EEXIST") throw error;
			winPermRetries = 0;
			const st = await stat(lockPath, { bigint: true }).catch((err) => (errorCode(err) === "ENOENT" ? null : undefined));
			if (signal?.aborted) throw abortError(signal);
			if (st === null && immediateRetries < 2) { immediateRetries += 1; continue; }
			if (st) {
				const stale = isStaleWithSkew({ ino: st.ino, mtimeNs: st.mtimeNs }, staleMs, lockTracker);
				if (stale && immediateRetries < 2) {
					if (signal?.aborted) throw abortError(signal);
					immediateRetries += 1;
					const recovered = await tryRecoverStaleLock(
						lockPath,
						{ ino: st.ino, mtimeNs: st.mtimeNs },
						staleMs,
						recoverTracker,
						cleanTracker,
						signal,
					);
					if (signal?.aborted) throw abortError(signal);
					if (recovered) continue;
				}
			}
			if (signal?.aborted) throw abortError(signal);
			if (attempt >= maxRetries) throw lockError(`Lock file is already held: ${lockPath}`, "ELOCKED");
			const delayMs = computeBackoffMs(attempt, retryMinMs, retryMaxMs);
			attempt += 1;
			immediateRetries = 0;
			await sleepWithAbort(delayMs, signal);
		}
	}

	let identity: LockIdentity | undefined;
	try {
		const st = await stat(lockPath, { bigint: true });
		identity = { ino: st.ino, mtimeNs: st.mtimeNs };
		if (signal?.aborted) throw abortError(signal);
		const nowMs = Date.now();
		const mtimeMs = Number(st.mtimeNs / 1_000_000n);
		if (Math.abs(mtimeMs - nowMs) > 500) {
			const next = await touchMtime(lockPath, nowMs);
			if (st.ino !== 0n && next.ino !== st.ino) {
				throw lockError(`Lock file was replaced during acquisition: ${lockPath}`, "ECOMPROMISED");
			}
			identity = { ino: st.ino, mtimeNs: next.mtimeNs };
		}
		if (signal?.aborted) throw abortError(signal);
	} catch (error) {
		if (identity) await removeOwnedDir(lockPath, identity).catch(() => {});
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
		if (!onCompromised) return;
		const err = lockError(reason, "ECOMPROMISED");
		try {
			const res: unknown = onCompromised(err);
			if (res && typeof (res as PromiseLike<unknown>).then === "function") {
				Promise.resolve(res).catch(() => {});
			}
		} catch {
			// Isolate throwing callbacks so neither ENOENT nor tamper triggers UnhandledPromiseRejection.
		}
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
			if (state.ino !== 0n && next.ino !== state.ino) {
				markCompromised(`Lock file was replaced externally: ${lockPath}`);
				return;
			}
			if (!compromised) {
				state.mtimeNs = next.mtimeNs;
				lastBeatMono = performance.now();
			}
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
			beatInFlight = runBeat()
				.catch(() => {})
				.finally(() => {
					beatInFlight = undefined;
					if (!released && !compromised) scheduleBeat();
				});
		}, Math.min(MAX_TIMER_MS, updateMs));
		(timer as { unref?: () => void }).unref?.();
	};
	scheduleBeat();

	let releasePromise: Promise<void> | undefined;
	return () => {
		if (releasePromise) return releasePromise;
		released = true;
		if (timer) { clearTimeout(timer); timer = undefined; }
		releasePromise = (async () => {
			if (beatInFlight) await beatInFlight.catch(() => {});
			if (compromised) {
				activeLocks.delete(state);
				return;
			}
			let current: LockIdentity | undefined;
			let statError: unknown;
			for (let i = 0; i < 4; i += 1) {
				try {
					const st = await stat(lockPath, { bigint: true });
					current = { ino: st.ino, mtimeNs: st.mtimeNs };
					statError = undefined;
					break;
				} catch (error) {
					const code = errorCode(error);
					if (code === "ENOENT") {
						activeLocks.delete(state);
						return;
					}
					if (code === "EBUSY" || code === "EPERM") {
						statError = error;
						if (i < 3) await sleepWithAbort(25);
						continue;
					}
					throw error;
				}
			}
			if (!current) {
				throw statError ?? lockError(`Unable to verify lock ownership before release: ${lockPath}`, "EBUSY");
			}
			if (!sameLock(current, state)) {
				activeLocks.delete(state);
				return;
			}
			const removed = await removeLockDirSafe(lockPath);
			if (!removed) {
				throw lockError(`Failed to remove lock directory: ${lockPath}`, "EBUSY");
			}
			activeLocks.delete(state);
		})();
		return releasePromise;
	};
}
