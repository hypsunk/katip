import { randomUUID } from "node:crypto";
import {
	chmodSync,
	closeSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeSync,
} from "node:fs";
import { basename, dirname, resolve } from "node:path";

import { withFileLockSync, type FileLockSyncOptions } from "./file-lock.js";

export { withFileLockSync, type FileLockSyncOptions };

export type AtomicWriteOptions = {
	mode?: number;
	fsync?: boolean;
};

export type UpdateJsonFileOptions = FileLockSyncOptions & AtomicWriteOptions & {
	onInvalidJson?: "throw" | "empty";
};

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function errorCode(error: unknown): string | undefined {
	return error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
		? (error as { code: string }).code
		: undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function existingPosixMode(targetPath: string): number | undefined {
	if (process.platform === "win32") return undefined;
	try {
		return statSync(targetPath).mode & 0o777;
	} catch {
		return undefined;
	}
}

function renameWithWinRetry(tempPath: string, targetPath: string): void {
	const maxAttempts = process.platform === "win32" ? 10 : 1;
	for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
		try {
			renameSync(tempPath, targetPath);
			return;
		} catch (error) {
			const code = errorCode(error);
			if (
				process.platform === "win32" &&
				(code === "EPERM" || code === "EACCES" || code === "EBUSY") &&
				attempt < maxAttempts - 1
			) {
				Atomics.wait(SLEEP_BUFFER, 0, 0, Math.min(100, 15 * (attempt + 1)));
				continue;
			}
			throw error;
		}
	}
}

// Windows Notepad and PowerShell 5.1 save UTF-8 with a byte-order mark, which
// JSON.parse rejects. Pi strips it when it reads the same files.
export function parseJsonText(source: string): unknown {
	return JSON.parse(source.replace(/^﻿/, ""));
}

export function readJsonFile(path: string): unknown {
	return parseJsonText(readFileSync(path, "utf8"));
}

/**
 * Writes `targetPath` via a sibling temp file, optional fsync, mode enforcement,
 * and atomic rename. Cleans up the temp file on any error.
 */
export function writeFileAtomicallySync(
	targetPath: string,
	content: string | Uint8Array,
	options?: AtomicWriteOptions,
): void {
	const directory = dirname(targetPath);
	const fileName = basename(targetPath);
	const prefix = fileName.startsWith(".") ? fileName : `.${fileName}`;
	const tempPath = resolve(directory, `${prefix}.${process.pid}.${randomUUID()}.tmp`);
	const mode = options?.mode ?? existingPosixMode(targetPath);
	const shouldFsync = options?.fsync !== false;
	const buffer = typeof content === "string" ? Buffer.from(content, "utf8") : content;

	mkdirSync(directory, { recursive: true });
	try {
		const fd = openSync(tempPath, "wx", mode ?? 0o666);
		try {
			let offset = 0;
			while (offset < buffer.byteLength) {
				offset += writeSync(fd, buffer, offset, buffer.byteLength - offset);
			}
			if (shouldFsync) {
				try {
					fsyncSync(fd);
				} catch (error) {
					const code = errorCode(error);
					if (code !== "EINVAL" && code !== "ENOTSUP" && code !== "EROFS") throw error;
				}
			}
		} finally {
			closeSync(fd);
		}
		if (mode !== undefined) {
			try {
				chmodSync(tempPath, mode);
			} catch {
				// Windows has no POSIX mode bits; the file remains user-owned.
			}
		}
		renameWithWinRetry(tempPath, targetPath);
	} catch (error) {
		try {
			rmSync(tempPath, { force: true });
		} catch {
			// Temp file is already gone or unreachable.
		}
		throw error;
	}
}

/**
 * Performs a locked read-modify-atomic-write cycle on a JSON object file.
 * Writes only when `updater` returns `next !== undefined`.
 */
export function updateJsonFileSync<T>(
	targetPath: string,
	updater: (
		current: Record<string, unknown>,
		rawSource: string | undefined,
	) => { next?: Record<string, unknown>; result: T },
	options?: UpdateJsonFileOptions,
): T {
	const onInvalidJson = options?.onInvalidJson ?? "throw";
	return withFileLockSync(
		targetPath,
		() => {
			let rawSource: string | undefined;
			try {
				rawSource = readFileSync(targetPath, "utf8");
			} catch (error) {
				if (errorCode(error) === "ENOENT") rawSource = undefined;
				else throw error;
			}

			let current: Record<string, unknown>;
			if (rawSource === undefined) {
				current = {};
			} else {
				try {
					const parsed = parseJsonText(rawSource);
					if (isPlainObject(parsed)) {
						current = parsed;
					} else if (onInvalidJson === "empty") {
						current = {};
					} else {
						throw new Error(`${targetPath} geçerli bir JSON nesnesi değil.`);
					}
				} catch (error) {
					if (onInvalidJson === "empty") current = {};
					else throw error;
				}
			}

			const outcome = updater(current, rawSource);
			if (outcome.next !== undefined) {
				writeFileAtomicallySync(targetPath, JSON.stringify(outcome.next, null, 2) + "\n", {
					mode: options?.mode,
					fsync: options?.fsync,
				});
			}
			return outcome.result;
		},
		options,
	);
}
