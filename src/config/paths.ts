import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

// Like Pi's own agent-dir variable: a leading ~ in KATIP_HOME (unexpanded in
// .env files, Docker ENV, or Windows shells) means the home folder.
export function expandHomePath(path: string, home = homedir()): string {
	if (path === "~") return home;
	return /^~[\\/]/.test(path) ? join(home, path.slice(2)) : path;
}

export function getKatipHome(): string {
	return resolve(expandHomePath(process.env.KATIP_HOME ?? homedir()), ".katip");
}

export function getKatipAgentDir(home = getKatipHome()): string {
	return resolve(home, "agent");
}

export function getKatipMemoryDir(home = getKatipHome()): string {
	return resolve(home, "memory");
}

export function getKatipStateDir(home = getKatipHome()): string {
	return resolve(home, ".state");
}

export function getDefaultSessionDir(home = getKatipHome()): string {
	return resolve(home, "sessions");
}

export function ensureKatipHome(home = getKatipHome()): void {
	for (const dir of [
		home,
		getKatipAgentDir(home),
		getKatipMemoryDir(home),
		getKatipStateDir(home),
		getDefaultSessionDir(home),
	]) {
		mkdirSync(dir, { recursive: true });
	}
}
