import { accessSync, constants as fsConstants, existsSync, readFileSync } from "node:fs";
import { delimiter, dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";

export function hasExecutableOnPath(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
	const rawPath = env.PATH ?? env.Path ?? "";
	if (!rawPath) return false;
	const dirs = rawPath.split(delimiter).map((dir) => dir.trim().replace(/^"+|"+$/gu, "")).filter(Boolean);
	if (process.platform === "win32") {
		const exts = (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
			.split(";")
			.map((ext) => ext.trim())
			.filter(Boolean);
		const lower = name.toLowerCase();
		const hasExt = exts.some((ext) => lower.endsWith(ext.toLowerCase()));
		const candidates = hasExt ? [name] : exts.map((ext) => `${name}${ext.toLowerCase()}`);
		for (const dir of dirs) {
			for (const candidate of candidates) {
				if (existsSync(join(dir, candidate))) return true;
			}
		}
		return false;
	}
	for (const dir of dirs) {
		try {
			accessSync(join(dir, name), fsConstants.X_OK);
			return true;
		} catch {
			// not found or not executable
		}
	}
	return false;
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
