import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { resolveExecutable } from "./executables.js";

type ResolveExecutableFn = (name: string, fallbackPaths?: string[]) => string | undefined;

export type OpenUrlCommand = {
	command: string;
	args: string[];
};

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/u;

function spawnDetached(command: OpenUrlCommand): boolean {
	try {
		const child = spawn(command.command, command.args, {
			detached: true,
			stdio: "ignore",
			windowsHide: true,
		});
		child.on("error", () => {});
		child.unref();
		return true;
	} catch {
		return false;
	}
}

function sanitizeLocalPath(targetPath: string): string | undefined {
	if (typeof targetPath !== "string") return undefined;
	const trimmed = targetPath.trim();
	if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return undefined;
	return resolve(trimmed);
}

function sanitizeHttpUrl(url: string): string | undefined {
	if (typeof url !== "string" || !url || CONTROL_CHAR_RE.test(url)) return undefined;
	const trimmed = url.trim();
	if (!trimmed) return undefined;
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return undefined;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
	return trimmed;
}

export function getOpenUrlCommand(
	url: string,
	platform = process.platform,
	resolveCommand: ResolveExecutableFn = resolveExecutable,
): OpenUrlCommand | undefined {
	const safe = sanitizeHttpUrl(url);
	if (!safe) return undefined;

	if (platform === "win32") {
		return {
			command: "explorer",
			args: [safe],
		};
	}

	if (platform === "darwin") {
		const command = resolveCommand("open");
		return command ? { command, args: [safe] } : undefined;
	}

	const command = resolveCommand("xdg-open");
	return command ? { command, args: [safe] } : undefined;
}

export function openUrl(url: string): boolean {
	const command = getOpenUrlCommand(url);
	if (!command) {
		return false;
	}
	return spawnDetached(command);
}

export function getOpenLocalPathCommand(
	absPath: string,
	platform = process.platform,
	resolveCommand: ResolveExecutableFn = resolveExecutable,
): OpenUrlCommand | undefined {
	const safe = sanitizeLocalPath(absPath);
	if (!safe) return undefined;
	if (platform === "win32") {
		return { command: "explorer", args: [safe] };
	}
	if (platform === "darwin") {
		const command = resolveCommand("open");
		return command ? { command, args: [safe] } : undefined;
	}
	const command = resolveCommand("xdg-open");
	return command ? { command, args: [safe] } : undefined;
}

export function openLocalPath(targetPath: string): boolean {
	const safe = sanitizeLocalPath(targetPath);
	if (!safe || !existsSync(safe)) return false;
	const command = getOpenLocalPathCommand(safe);
	return command ? spawnDetached(command) : false;
}

export function getRevealInFolderCommand(
	absPath: string,
	platform = process.platform,
	resolveCommand: ResolveExecutableFn = resolveExecutable,
): OpenUrlCommand | undefined {
	const safe = sanitizeLocalPath(absPath);
	if (!safe) return undefined;
	if (platform === "win32") {
		return { command: "explorer", args: [`/select,${safe}`] };
	}
	if (platform === "darwin") {
		const command = resolveCommand("open");
		return command ? { command, args: ["-R", safe] } : undefined;
	}
	const command = resolveCommand("xdg-open");
	return command ? { command, args: [dirname(safe)] } : undefined;
}

export function revealInFolder(targetPath: string): boolean {
	const safe = sanitizeLocalPath(targetPath);
	if (!safe || !existsSync(safe)) return false;
	const command = getRevealInFolderCommand(safe);
	return command ? spawnDetached(command) : false;
}
