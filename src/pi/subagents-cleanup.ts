import { randomBytes } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	linkSync,
	lstatSync,
	openSync,
	readdirSync,
	readlinkSync,
	readSync,
	renameSync,
	rmdirSync,
	symlinkSync,
	unlinkSync,
	type BigIntStats,
} from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";

const ACTIVE_RUN_INDEX_DIR = ".active-runs";
const TOOL_CALL_INDEX_DIR = "tool-calls";
const CHUNK_SIZE_BYTES = 8 * 1024;
const MAX_STATUS_SCAN_BYTES = 16 * 1024 * 1024;
const EVENTS_HEAD_BYTES = 4 * 1024;
const PROCESS_TERMINAL_MAX_BYTES = 64 * 1024;
const DEFAULT_MIN_AGE_MS = 15_000;
const DEFAULT_UNKNOWN_PID_MIN_AGE_MS = 60_000;

function sanitizeTempScopeSegment(value: string): string {
	const sanitized = value
		.trim()
		.replace(/[^A-Za-z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return sanitized || "unknown";
}

function readEnvCaseAware(env: NodeJS.ProcessEnv, key: string, platform: NodeJS.Platform): string | undefined {
	if (Object.hasOwn(env, key) && env[key] !== undefined) return env[key];
	if (platform !== "win32" || env === process.env) return undefined;
	const lower = key.toLowerCase();
	for (const entryKey of Object.keys(env)) {
		if (entryKey.toLowerCase() === lower && env[entryKey] !== undefined) return env[entryKey];
	}
	return undefined;
}

/**
 * Mirrors `pi-subagents` `resolveTempScopeId` so cleanup targets only the
 * current user's async-subagent-runs directory.
 */
export function resolveSubagentsTempScopeId(options: {
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	getuid?: (() => number) | undefined;
} = {}): string {
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const getuid = Object.hasOwn(options, "getuid") ? options.getuid : process.getuid?.bind(process);
	if (typeof getuid === "function") {
		return `uid-${getuid()}`;
	}
	for (const key of ["USERNAME", "USER", "LOGNAME"]) {
		const value = readEnvCaseAware(env, key, platform);
		if (value) return `user-${sanitizeTempScopeSegment(value)}`;
	}
	try {
		const username = userInfo().username;
		if (username) return `user-${sanitizeTempScopeSegment(username)}`;
	} catch {
		// Fall through to home-directory scoping.
	}
	const home = readEnvCaseAware(env, "USERPROFILE", platform) ?? readEnvCaseAware(env, "HOME", platform);
	if (home) return `home-${sanitizeTempScopeSegment(home)}`;
	try {
		const fallbackHome = homedir();
		if (fallbackHome) return `home-${sanitizeTempScopeSegment(fallbackHome)}`;
	} catch {
		// Fall through to shared scope.
	}
	return "shared";
}

export function resolveSubagentsAsyncRunsDir(options: {
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	getuid?: (() => number) | undefined;
} = {}): string {
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const configured = readEnvCaseAware(env, "PI_SUBAGENTS_TEMP_ROOT", platform)?.trim();
	if (configured) {
		return join(resolve(configured), "async-subagent-runs");
	}
	const tempBase =
		platform === "win32"
			? (readEnvCaseAware(env, "TEMP", platform)?.trim() ||
				readEnvCaseAware(env, "TMP", platform)?.trim() ||
				readEnvCaseAware(env, "TMPDIR", platform)?.trim() ||
				tmpdir())
			: (readEnvCaseAware(env, "TMPDIR", platform)?.trim() || tmpdir());
	return join(tempBase, `pi-subagents-${resolveSubagentsTempScopeId(options)}`, "async-subagent-runs");
}

const OPEN_READ_NOFOLLOW = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);

function lstatBigInt(filePath: string): BigIntStats | undefined {
	try {
		return lstatSync(filePath, { bigint: true });
	} catch {
		return undefined;
	}
}

function sameInode(a: BigIntStats, b: BigIntStats): boolean {
	return a.dev === b.dev && a.ino === b.ino;
}

function sameRenamedFileIdentity(a: BigIntStats, b: BigIntStats): boolean {
	// renameSync updates ctimeNs on POSIX and NTFS; match inode, size, and mtimeNs instead.
	return sameInode(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs;
}

function sameFileIdentity(a: BigIntStats, b: BigIntStats): boolean {
	return sameRenamedFileIdentity(a, b) && a.ctimeNs === b.ctimeNs;
}

function isFileEmptyOrAllNull(filePath: string, expected: BigIntStats, maxBytes: bigint): boolean {
	if (expected.size < 0n || expected.size > maxBytes) return false;
	const size = Number(expected.size);
	let fd: number | undefined;
	try {
		fd = openSync(filePath, OPEN_READ_NOFOLLOW);
		const opened = fstatSync(fd, { bigint: true });
		if (!opened.isFile() || !sameFileIdentity(opened, expected)) return false;
		if (size === 0) return true;
		const buffer = Buffer.allocUnsafe(Math.min(CHUNK_SIZE_BYTES, size));
		let remaining = size;
		while (remaining > 0) {
			const bytesRead = readSync(fd, buffer, 0, Math.min(buffer.length, remaining), null);
			if (bytesRead <= 0) return false;
			for (let i = 0; i < bytesRead; i += 1) {
				if (buffer[i] !== 0) return false;
			}
			remaining -= bytesRead;
		}
		return true;
	} catch {
		return false;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// Ignore close errors on read-only probe.
			}
		}
	}
}

function readSmallUtf8Prefix(filePath: string, maxBytes: number): string | undefined {
	let fd: number | undefined;
	try {
		const stat = lstatBigInt(filePath);
		if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.size === 0n) return undefined;
		fd = openSync(filePath, OPEN_READ_NOFOLLOW);
		const opened = fstatSync(fd, { bigint: true });
		if (!opened.isFile() || !sameFileIdentity(opened, stat)) return undefined;
		const buffer = Buffer.allocUnsafe(Math.min(maxBytes, Number(opened.size)));
		const bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
		if (bytesRead <= 0) return undefined;
		return buffer.subarray(0, bytesRead).toString("utf8");
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// Ignore close errors.
			}
		}
	}
}

function hasObservedProcessTerminal(runDir: string): boolean {
	const raw = readSmallUtf8Prefix(join(runDir, "process-terminal.json"), PROCESS_TERMINAL_MAX_BYTES);
	if (!raw) return false;
	try {
		const parsed = JSON.parse(raw) as unknown;
		return typeof parsed === "object" && parsed !== null && (parsed as { state?: unknown }).state === "observed";
	} catch {
		return false;
	}
}

function readRunnerPidFromEvents(runDir: string): number | undefined {
	const head = readSmallUtf8Prefix(join(runDir, "events.jsonl"), EVENTS_HEAD_BYTES);
	if (!head) return undefined;
	const newline = head.indexOf("\n");
	const firstLine = (newline >= 0 ? head.slice(0, newline) : head).trim();
	if (!firstLine) return undefined;
	try {
		const parsed = JSON.parse(firstLine) as { pid?: unknown };
		if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
			return parsed.pid;
		}
	} catch {
		// First line truncated or corrupt; fall back to conservative age check.
	}
	return undefined;
}

function defaultIsPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		// EPERM means the process exists under another user/elevation; treat as alive.
		return code === "EPERM";
	}
}

function isRealDirectory(dirPath: string): boolean {
	try {
		const stat = lstatSync(dirPath);
		return stat.isDirectory() && !stat.isSymbolicLink();
	} catch {
		return false;
	}
}

function isSafeEntryName(name: string, rejectLeadingDot = false): boolean {
	if (!name || name === "." || name === "..") return false;
	if (rejectLeadingDot && name.startsWith(".")) return false;
	return basename(name) === name && !name.includes("/") && !name.includes("\\");
}

function restoreQuarantinedEntry(quarantinePath: string, targetPath: string): void {
	const current = lstatBigInt(quarantinePath);
	if (!current) return;
	try {
		if (current.isSymbolicLink()) {
			symlinkSync(readlinkSync(quarantinePath), targetPath);
		} else {
			linkSync(quarantinePath, targetPath);
		}
		unlinkSync(quarantinePath);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		if (code === "EEXIST") {
			// A newer entry already occupies targetPath; never clobber it, drop only the stale quarantine entry.
			try {
				unlinkSync(quarantinePath);
			} catch {
				// Ignore best-effort cleanup failure.
			}
			return;
		}
		// Fallback for platforms/filesystems where symlinkSync/linkSync fails (e.g., Windows without symlink privilege).
		if (!lstatBigInt(targetPath)) {
			try {
				renameSync(quarantinePath, targetPath);
			} catch {
				// Leave quarantine entry intact rather than losing data.
			}
		}
	}
}

function makeQuarantinePath(dir: string): string {
	return join(dir, `.katip-cleanup-${process.pid}-${randomBytes(6).toString("hex")}`);
}

type MarkerSnapshot = {
	asyncStat: BigIntStats;
	activeStat: BigIntStats;
	runStat: BigIntStats;
	statusStat: BigIntStats;
	markerStat: BigIntStats;
};

function inspectCorruptMarker(
	asyncRunsDir: string,
	activeDir: string,
	runId: string,
	nowMs: number,
	minAgeMs: number,
	unknownPidMinAgeMs: number,
	maxStatusBytes: bigint,
	isPidAlive: (pid: number) => boolean,
	expected?: MarkerSnapshot,
	quarantinedMarkerPath?: string,
): MarkerSnapshot | undefined {
	const runDir = join(asyncRunsDir, runId);
	const statusPath = join(runDir, "status.json");
	const markerPath = quarantinedMarkerPath ?? join(activeDir, runId);
	const verifySnapshot = (baseline?: MarkerSnapshot): MarkerSnapshot | undefined => {
		const asyncStat = lstatBigInt(asyncRunsDir);
		if (!asyncStat || !asyncStat.isDirectory() || asyncStat.isSymbolicLink()) return undefined;
		const activeStat = lstatBigInt(activeDir);
		if (!activeStat || !activeStat.isDirectory() || activeStat.isSymbolicLink()) return undefined;
		const runStat = lstatBigInt(runDir);
		if (!runStat || !runStat.isDirectory() || runStat.isSymbolicLink()) return undefined;
		const statusStat = lstatBigInt(statusPath);
		if (!statusStat || !statusStat.isFile() || statusStat.isSymbolicLink()) return undefined;
		const markerStat = lstatBigInt(markerPath);
		if (!markerStat || !markerStat.isFile() || markerStat.isSymbolicLink()) return undefined;
		if (baseline) {
			if (
				!sameInode(asyncStat, baseline.asyncStat) ||
				!sameInode(activeStat, baseline.activeStat) ||
				!sameInode(runStat, baseline.runStat) ||
				!sameFileIdentity(statusStat, baseline.statusStat) ||
				!(quarantinedMarkerPath && baseline === expected
					? sameRenamedFileIdentity(markerStat, baseline.markerStat)
					: sameFileIdentity(markerStat, baseline.markerStat))
			) {
				return undefined;
			}
		}
		if (nowMs - Number(statusStat.mtimeMs) < minAgeMs) return undefined;
		if (!isFileEmptyOrAllNull(statusPath, statusStat, maxStatusBytes)) return undefined;
		return { asyncStat, activeStat, runStat, statusStat, markerStat };
	};

	const snap = verifySnapshot(expected);
	if (!snap) return undefined;

	if (!hasObservedProcessTerminal(runDir)) {
		const runnerPid = readRunnerPidFromEvents(runDir);
		if (runnerPid !== undefined) {
			if (isPidAlive(runnerPid)) return undefined;
			// Re-verify all stats and status.json bytes after isPidAlive so mutations inside the probe cannot pass.
			if (!verifySnapshot(snap)) return undefined;
		} else if (nowMs - Number(snap.statusStat.mtimeMs) < unknownPidMinAgeMs || nowMs - Number(snap.markerStat.mtimeMs) < unknownPidMinAgeMs) {
			return undefined;
		}
	}

	return snap;
}

function releaseToolCallAliases(activeDir: string, runId: string): void {
	const root = join(activeDir, TOOL_CALL_INDEX_DIR);
	if (!isRealDirectory(root)) return;
	let entries;
	try {
		entries = readdirSync(root, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		if (!entry.isDirectory() || entry.isSymbolicLink() || !isSafeEntryName(entry.name)) continue;
		const aliasDir = join(root, entry.name);
		const aliasDirStat = lstatBigInt(aliasDir);
		if (!aliasDirStat || !aliasDirStat.isDirectory() || aliasDirStat.isSymbolicLink()) continue;
		const aliasPath = join(aliasDir, runId);
		const aliasStat = lstatBigInt(aliasPath);
		if (!aliasStat || !aliasStat.isFile() || aliasStat.isSymbolicLink()) continue;
		const quarantinePath = makeQuarantinePath(aliasDir);
		try {
			renameSync(aliasPath, quarantinePath);
			const movedStat = lstatBigInt(quarantinePath);
			if (!movedStat || !movedStat.isFile() || movedStat.isSymbolicLink() || !sameRenamedFileIdentity(movedStat, aliasStat)) {
				restoreQuarantinedEntry(quarantinePath, aliasPath);
				continue;
			}
			unlinkSync(quarantinePath);
			let current = aliasDir;
			while (current !== root && current.startsWith(`${root}${sep}`)) {
				if (!isRealDirectory(current)) break;
				try {
					rmdirSync(current);
				} catch {
					break;
				}
				current = dirname(current);
			}
		} catch {
			// Best-effort alias cleanup only.
		}
	}
}

export type CleanupCorruptSubagentMarkersOptions = {
	asyncRunsDir?: string;
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	now?: () => number;
	minAgeMs?: number;
	unknownPidMinAgeMs?: number;
	maxStatusBytes?: number;
	isPidAlive?: (pid: number) => boolean;
};

/**
 * Conservatively releases `.active-runs/<id>` index markers left behind by
 * crash-corrupted `pi-subagents` runs whose `status.json` is empty or 100% NUL
 * (`0x00`) bytes and whose runner process is confirmed dead/terminal (or older
 * than `unknownPidMinAgeMs` with no readable PID). Never deletes run folders,
 * logs, or any non-NUL `status.json`. Completely fail-soft.
 */
export function releaseCorruptAllNullSubagentMarkers(
	options: CleanupCorruptSubagentMarkersOptions = {},
): string[] {
	const released: string[] = [];
	try {
		const asyncRunsDir = options.asyncRunsDir ?? resolveSubagentsAsyncRunsDir(options);
		if (!isRealDirectory(asyncRunsDir)) return released;
		const activeDir = join(asyncRunsDir, ACTIVE_RUN_INDEX_DIR);
		if (!isRealDirectory(activeDir)) return released;
		const now = options.now ?? Date.now;
		const minAgeMs = options.minAgeMs ?? DEFAULT_MIN_AGE_MS;
		const unknownPidMinAgeMs = options.unknownPidMinAgeMs ?? DEFAULT_UNKNOWN_PID_MIN_AGE_MS;
		const maxStatusBytes = BigInt(Math.max(0, Math.floor(options.maxStatusBytes ?? MAX_STATUS_SCAN_BYTES)));
		const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;

		let entries;
		try {
			entries = readdirSync(activeDir, { withFileTypes: true });
		} catch {
			return released;
		}

		for (const entry of entries) {
			if (!entry.isFile() || entry.isSymbolicLink()) continue;
			const runId = entry.name;
			if (!isSafeEntryName(runId, true)) continue;
			const markerPath = join(activeDir, runId);
			try {
				const initial = inspectCorruptMarker(
					asyncRunsDir,
					activeDir,
					runId,
					now(),
					minAgeMs,
					unknownPidMinAgeMs,
					maxStatusBytes,
					isPidAlive,
				);
				if (!initial) continue;

				// Re-check identity before renaming so mutations inside isPidAlive never disturb the marker.
				if (
					!inspectCorruptMarker(
						asyncRunsDir,
						activeDir,
						runId,
						now(),
						minAgeMs,
						unknownPidMinAgeMs,
						maxStatusBytes,
						isPidAlive,
						initial,
					)
				) {
					continue;
				}

				const quarantinePath = makeQuarantinePath(activeDir);
				renameSync(markerPath, quarantinePath);
				// Re-verify quarantined inode, status.json, and liveness; restore if swapped or revived mid-race.
				const verified = inspectCorruptMarker(
					asyncRunsDir,
					activeDir,
					runId,
					now(),
					minAgeMs,
					unknownPidMinAgeMs,
					maxStatusBytes,
					isPidAlive,
					initial,
					quarantinePath,
				);
				if (!verified || lstatBigInt(markerPath)) {
					restoreQuarantinedEntry(quarantinePath, markerPath);
					continue;
				}
				unlinkSync(quarantinePath);
				releaseToolCallAliases(activeDir, runId);
				released.push(runId);
			} catch {
				// Leave entry untouched on any inspection/removal error.
			}
		}
	} catch {
		// Fail-soft: startup must never break due to temp-dir cleanup.
	}
	return released;
}
