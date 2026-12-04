import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ensureKatipSettings } from "../src/pi/settings.js";
import { maximizeTerminalWindow } from "../src/pi/window.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("maximizeTerminalWindow resolves instead of throwing on any platform", async () => {
	// Off Windows it is a no-op; on Windows it spawns PowerShell, which must never
	// reject or hang a launch that only wanted a bigger window.
	const started = Date.now();
	await maximizeTerminalWindow();
	assert.ok(Date.now() - started < 5_000, "maximize must not delay a launch indefinitely");
});

test("ensureKatipSettings removes retired katipUi.autoMaximize while preserving other UI settings", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "katip-automax-clean-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir, { recursive: true });
	const settingsPath = join(agentDir, "settings.json");
	writeFileSync(
		settingsPath,
		JSON.stringify({ katipUi: { splash: false, animations: true, autoMaximize: false, compactHeader: "always" } }),
		"utf8",
	);
	await ensureKatipSettings(settingsPath, join(REPO_ROOT, ".katip", "settings.json"), REPO_ROOT, "medium", join(agentDir, "auth.json"));
	const saved = JSON.parse(readFileSync(settingsPath, "utf8")) as { katipUi?: Record<string, unknown> };
	assert.deepEqual(saved.katipUi, { splash: false, animations: true, compactHeader: "always" });
});
