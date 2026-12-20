import { randomUUID } from "node:crypto";
import {
	mkdirSync,
	readFileSync,
	rmdirSync,
	statSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
	type BigIntStats,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, resolve } from "node:path";

export type FileLockSyncOptions = {
	timeoutMs?: number;
	staleMs?: number;
	retryMinMs?: number;
	retryMaxMs?: number;
};

type LockIdentity = {
	readonly dev: bigint;
	readonly ino: bigint;
	readonly mtimeNs: bigint;
	readonly ctimeNs: bigint;
};

type LockOwnerRecord = {
	readonly pid: number;
	readonly host: string;
	readonly token: string;
	readonly dev: string;
	readonly ino: string;
	readonly mtimeNs: string;
	readonly ctimeNs: string;
};

type SkewTracker = { seen?: LockIdentity; sinceMono: number };

const HOSTNAME = hostname();
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_STALE_MS = 10_000;
const DEFAULT_RETRY_MIN_MS = 5;
const DEFAULT_RETRY_MAX_MS = 80;
const MIN_STALE_MS = 80;

// Synchronous reentrancy guard keyed by lock path within this JS thread.
const heldLocksInProcess = new Map<string, number>();

function errorCode(error: unknown): string | undefined {
	return error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
		? (error as { code: string }).code
		: undefined;
}

function lockError(message: string, code: string): NodeJS.ErrnoException {
	return Object.assign(new Error(message), { code });
}

function finiteInt(value: number | undefined, fallback: number, min: number): number {
	return typeof value === "number" && Number.isFinite(value) ? Math.max(min, Math.floor(value)) : fallback;
}

function lockMapKey(lockPath: string): string {
	return process.platform === "win32" ? lockPath.toLowerCase() : lockPath;
}

function toIdentity(st: BigIntStats): LockIdentity {
	return { dev: st.dev, ino: st.ino, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs };
}

function sameLock(a: LockIdentity, b: LockIdentity): boolean {
	if (a.mtimeNs !== b.mtimeNs) return false;
	return b.ino === 0n || (a.ino === b.ino && a.dev === b.dev);
}

function sameFullIdentity(a: LockIdentity, b: LockIdentity): boolean {
	return sameLock(a, b) && a.ctimeNs === b.ctimeNs;
}

function sleepSync(ms: number): void {
	const delay = Math.max(1, Math.floor(ms));
	Atomics.wait(SLEEP_BUFFER, 0, 0, delay);
}

function computeBackoffMs(attempt: number, retryMinMs: number, retryMaxMs: number): number {
	const cap = Math.min(retryMaxMs, retryMinMs * (1.5 ** Math.min(attempt, 10)));
	return Math.max(1, Math.round(retryMinMs + Math.random() * Math.max(0, cap - retryMinMs)));
}

function statLockOrNull(path: string): LockIdentity | null | undefined {
	try {
		return toIdentity(statSync(path, { bigint: true }));
	} catch (error) {
		return errorCode(error) === "ENOENT" ? null : undefined;
	}
}

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return errorCode(error) !== "ESRCH";
	}
}

function readOwnerRecord(ownerPath: string): LockOwnerRecord | undefined {
	try {
		const parsed = JSON.parse(readFileSync(ownerPath, "utf8")) as Partial<LockOwnerRecord>;
		if (
			!parsed ||
			typeof parsed !== "object" ||
			typeof parsed.pid !== "number" ||
			!Number.isInteger(parsed.pid) ||
			parsed.pid <= 0 ||
			typeof parsed.host !== "string" ||
			typeof parsed.token !== "string" ||
			typeof parsed.dev !== "string" ||
			typeof parsed.ino !== "string" ||
			typeof parsed.mtimeNs !== "string" ||
			typeof parsed.ctimeNs !== "string"
		) {
			return undefined;
		}
		return parsed as LockOwnerRecord;
	} catch {
		return undefined;
	}
}

function ownerMatchesIdentity(owner: LockOwnerRecord, id: LockIdentity): boolean {
	return (
		owner.dev === id.dev.toString() &&
		owner.ino === id.ino.toString() &&
		owner.mtimeNs === id.mtimeNs.toString() &&
		owner.ctimeNs === id.ctimeNs.toString()
	);
}

function isOwnerDefinitelyDead(lockPath: string, st: LockIdentity): boolean {
	const owner = readOwnerRecord(`${lockPath}.owner`);
	if (!owner || owner.host !== HOSTNAME || owner.pid === process.pid) return false;
	if (!ownerMatchesIdentity(owner, st)) return false;
	return !isPidAlive(owner.pid);
}

function isStaleWithSkew(st: LockIdentity, staleMs: number, tracker: SkewTracker): boolean {
	const nowMs = Date.now();
	const nowMono = performance.now();
	const mtimeMs = Number(st.mtimeNs / 1_000_000n);
	if (nowMs - mtimeMs > staleMs) {
		tracker.seen = undefined;
		return true;
	}
	if (mtimeMs > nowMs) {
		if (!tracker.seen || !sameFullIdentity(st, tracker.seen)) {
			tracker.seen = st;
			tracker.sinceMono = nowMono;
			return false;
		}
		return nowMono - tracker.sinceMono > staleMs;
	}
	tracker.seen = undefined;
	return false;
}

function writeOwnerRecord(lockPath: string, token: string, id: LockIdentity): void {
	const record: LockOwnerRecord = {
		pid: process.pid,
		host: HOSTNAME,
		token,
		dev: id.dev.toString(),
		ino: id.ino.toString(),
		mtimeNs: id.mtimeNs.toString(),
		ctimeNs: id.ctimeNs.toString(),
	};
	try {
		writeFileSync(`${lockPath}.owner`, JSON.stringify(record), { encoding: "utf8", mode: 0o600 });
	} catch {
		// Sidecar metadata is best-effort; the empty lock directory enforces exclusion.
	}
}

function removeOwnerRecordIf(lockPath: string, predicate: (owner: LockOwnerRecord) => boolean): void {
	const ownerPath = `${lockPath}.owner`;
	const owner = readOwnerRecord(ownerPath);
	if (!owner || !predicate(owner)) return;
	try {
		unlinkSync(ownerPath);
	} catch {
		// Best-effort cleanup of stale or released owner metadata.
	}
}

function removeEmptyDirSync(dirPath: string): boolean {
	for (let i = 0; i < 4; i += 1) {
		try {
			rmdirSync(dirPath);
			return true;
		} catch (error) {
			const code = errorCode(error);
			if (code === "ENOENT") return true;
			if (code === "EBUSY" || code === "EPERM" || code === "EACCES" || code === "ENOTEMPTY") {
				if (process.platform === "win32" && code !== "ENOTEMPTY" && i < 3) {
					sleepSync(15 * (i + 1));
					continue;
				}
				return false;
			}
			throw error;
		}
	}
	return false;
}

function removeOwnedDirSync(dirPath: string, expected: LockIdentity): boolean {
	const current = statLockOrNull(dirPath);
	if (current === null) return true;
	if (!current || !sameLock(current, expected)) return false;
	return removeEmptyDirSync(dirPath);
}

function refreshSkewedMtime(lockPath: string, initial: LockIdentity): LockIdentity {
	const nowMs = Date.now();
	const mtimeMs = Number(initial.mtimeNs / 1_000_000n);
	if (Math.abs(mtimeMs - nowMs) <= 500) return initial;
	try {
		const now = new Date(nowMs);
		utimesSync(lockPath, now, now);
		const after = statLockOrNull(lockPath);
		if (after && (initial.ino === 0n || (after.ino === initial.ino && after.dev === initial.dev))) {
			return after;
		}
	} catch {
		// Keep original stat identity if utimes is unsupported or racing.
	}
	return initial;
}

function acquireRecoverGuardSync(
	recoverPath: string,
	staleMs: number,
	recoverTracker: SkewTracker,
	cleanTracker: SkewTracker,
): { id: LockIdentity; token: string } | undefined {
	const claimFresh = (): { id: LockIdentity; token: string } | undefined => {
		for (let i = 0; i < 4; i += 1) {
			try {
				mkdirSync(recoverPath);
				recoverTracker.seen = undefined;
				const st = statLockOrNull(recoverPath);
				if (!st) return undefined;
				const id = refreshSkewedMtime(recoverPath, st);
				const token = randomUUID();
				writeOwnerRecord(recoverPath, token, id);
				return { id, token };
			} catch (error) {
				const code = errorCode(error);
				if (code === "EEXIST") return undefined;
				if (process.platform === "win32" && (code === "EPERM" || code === "EACCES" || code === "EBUSY") && i < 3) {
					sleepSync(15);
					continue;
				}
				return undefined;
			}
		}
		return undefined;
	};

	const fresh = claimFresh();
	if (fresh) return fresh;

	const rst = statLockOrNull(recoverPath);
	if (rst === null) return claimFresh();
	if (!rst) return undefined;
	if (!isOwnerDefinitelyDead(recoverPath, rst) && !isStaleWithSkew(rst, staleMs, recoverTracker)) {
		return undefined;
	}

	const cleanPath = `${recoverPath}.clean`;
	let cleanId: LockIdentity | undefined;
	for (let attempt = 0; attempt < 2; attempt += 1) {
		try {
			mkdirSync(cleanPath);
			cleanTracker.seen = undefined;
			const cst = statLockOrNull(cleanPath);
			if (!cst) return undefined;
			cleanId = refreshSkewedMtime(cleanPath, cst);
			break;
		} catch (error) {
			if (errorCode(error) !== "EEXIST" || attempt > 0) return undefined;
			const cst = statLockOrNull(cleanPath);
			if (cst === null) continue;
			if (!cst || !isStaleWithSkew(cst, staleMs, cleanTracker)) return undefined;
			if (!removeOwnedDirSync(cleanPath, cst)) return undefined;
		}
	}
	if (!cleanId) return undefined;

	try {
		const cur = statLockOrNull(recoverPath);
		if (cur === undefined) return undefined;
		if (cur !== null) {
			if (!sameLock(cur, rst)) return undefined;
			removeOwnerRecordIf(recoverPath, (owner) => ownerMatchesIdentity(owner, rst));
			if (!removeEmptyDirSync(recoverPath)) return undefined;
		}
		recoverTracker.seen = undefined;
		return claimFresh();
	} finally {
		removeOwnedDirSync(cleanPath, cleanId);
	}
}

// Guard stale-lock removal with <lockPath>.recover so concurrent detectors cannot
// delete a fresh lock acquired by the first recovery winner.
function tryRecoverStaleLockSync(
	lockPath: string,
	observed: LockIdentity,
	staleMs: number,
	recoverTracker: SkewTracker,
	cleanTracker: SkewTracker,
): boolean {
	const recoverPath = `${lockPath}.recover`;
	const guard = acquireRecoverGuardSync(recoverPath, staleMs, recoverTracker, cleanTracker);
	if (!guard) return false;
	try {
		const cur = statLockOrNull(lockPath);
		if (cur === null) return true;
		if (!cur || !sameFullIdentity(cur, observed)) return false;
		removeOwnerRecordIf(lockPath, (owner) => ownerMatchesIdentity(owner, observed));
		return removeEmptyDirSync(lockPath);
	} finally {
		removeOwnerRecordIf(recoverPath, (owner) => owner.token === guard.token);
		removeOwnedDirSync(recoverPath, guard.id);
	}
}

function acquireLockSync(lockPath: string, options?: FileLockSyncOptions): () => void {
	const timeoutMs = finiteInt(options?.timeoutMs, DEFAULT_TIMEOUT_MS, 0);
	const staleMs = finiteInt(options?.staleMs, DEFAULT_STALE_MS, MIN_STALE_MS);
	const retryMinMs = finiteInt(options?.retryMinMs, DEFAULT_RETRY_MIN_MS, 1);
	const retryMaxMs = Math.max(retryMinMs, finiteInt(options?.retryMaxMs, DEFAULT_RETRY_MAX_MS, 1));
	const deadline = performance.now() + timeoutMs;

	mkdirSync(dirname(lockPath), { recursive: true });

	const lockTracker: SkewTracker = { sinceMono: 0 };
	const recoverTracker: SkewTracker = { sinceMono: 0 };
	const cleanTracker: SkewTracker = { sinceMono: 0 };
	let immediateRetries = 0;
	let winPermRetries = 0;

	for (let attempt = 0; ; ) {
		try {
			mkdirSync(lockPath);
			break;
		} catch (error) {
			const code = errorCode(error);
			if (process.platform === "win32" && (code === "EPERM" || code === "EACCES" || code === "EBUSY")) {
				if (winPermRetries < 5) {
					winPermRetries += 1;
					const remaining = deadline - performance.now();
					if (remaining <= 0) throw lockError(`Lock file is already held: ${lockPath}`, "ELOCKED");
					sleepSync(Math.min(remaining, Math.min(retryMaxMs, 10 * winPermRetries)));
					continue;
				}
				const remaining = deadline - performance.now();
				if (remaining <= 0) throw error;
				sleepSync(Math.min(remaining, computeBackoffMs(attempt, retryMinMs, retryMaxMs)));
				attempt += 1;
				immediateRetries = 0;
				continue;
			}
			if (code !== "EEXIST") throw error;
			winPermRetries = 0;

			const st = statLockOrNull(lockPath);
			if (st === null && immediateRetries < 2) {
				immediateRetries += 1;
				continue;
			}
			if (st) {
				const stale = isOwnerDefinitelyDead(lockPath, st) || isStaleWithSkew(st, staleMs, lockTracker);
				if (stale && immediateRetries < 2) {
					immediateRetries += 1;
					if (tryRecoverStaleLockSync(lockPath, st, staleMs, recoverTracker, cleanTracker)) {
						continue;
					}
				}
			}

			const remaining = deadline - performance.now();
			if (remaining <= 0) throw lockError(`Lock file is already held: ${lockPath}`, "ELOCKED");
			sleepSync(Math.min(remaining, computeBackoffMs(attempt, retryMinMs, retryMaxMs)));
			attempt += 1;
			immediateRetries = 0;
		}
	}

	const token = randomUUID();
	let identity: LockIdentity | undefined;
	try {
		const st = statSync(lockPath, { bigint: true });
		identity = refreshSkewedMtime(lockPath, toIdentity(st));
		writeOwnerRecord(lockPath, token, identity);
	} catch (error) {
		if (identity) {
			removeOwnerRecordIf(lockPath, (owner) => owner.token === token);
			removeOwnedDirSync(lockPath, identity);
		} else {
			removeEmptyDirSync(lockPath);
		}
		throw error;
	}

	let released = false;
	return () => {
		if (released) return;
		released = true;
		// Remove sidecar before unlocking so the next acquirer never races our unlink.
		removeOwnerRecordIf(lockPath, (owner) => owner.token === token);
		const current = statLockOrNull(lockPath);
		if (current === null) return;
		if (!current || !sameLock(current, identity)) return;
		if (!removeEmptyDirSync(lockPath)) {
			throw lockError(`Failed to remove lock directory: ${lockPath}`, "EBUSY");
		}
	};
}

/**
 * Runs a synchronous critical section under a cross-process advisory lock at
 * `<resolve(targetPath)>.lock` (empty directory, compatible with Pi's SettingsManager).
 */
export function withFileLockSync<T>(
	targetPath: string,
	fn: () => T,
	options?: FileLockSyncOptions,
): T {
	const lockPath = `${resolve(targetPath)}.lock`;
	const key = lockMapKey(lockPath);
	const depth = heldLocksInProcess.get(key) ?? 0;
	if (depth > 0) {
		heldLocksInProcess.set(key, depth + 1);
		try {
			return fn();
		} finally {
			heldLocksInProcess.set(key, depth);
		}
	}

	const release = acquireLockSync(lockPath, options);
	heldLocksInProcess.set(key, 1);
	let fnFailed = false;
	try {
		return fn();
	} catch (error) {
		fnFailed = true;
		throw error;
	} finally {
		heldLocksInProcess.delete(key);
		if (fnFailed) {
			try {
				release();
			} catch {
				// Preserve the caller's error if cleanup also fails.
			}
		} else {
			release();
		}
	}
}
