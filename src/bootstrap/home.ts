import { constants, copyFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

export function ensureKatipAgentDir(appRoot: string, agentDir: string): void {
	const keybindingsPath = resolve(agentDir, "keybindings.json");
	if (!existsSync(keybindingsPath)) {
		try {
			copyFileSync(resolve(appRoot, ".katip", "config", "keybindings.json"), keybindingsPath, constants.COPYFILE_EXCL);
		} catch {
			// Another KATIP start may be writing it (Windows reports EBUSY). Pi
			// uses its default keys without the file, and the next start copies it.
		}
	}
}
