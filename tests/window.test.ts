import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ensureKatipSettings } from "../src/pi/settings.js";
import { isIdeTerminalEnv, maximizeTerminalWindow, waitForResize } from "../src/pi/window.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("isIdeTerminalEnv identifies IDE integrated terminals in Node without spawning PowerShell", () => {
	assert.equal(isIdeTerminalEnv({ VSCODE_PID: "1234" }), true);
	assert.equal(isIdeTerminalEnv({ VSCODE_IPC_HOOK_CLI: "\\\\.\\pipe\\vscode" }), true);
	assert.equal(isIdeTerminalEnv({ CURSOR_TRACE_ID: "abc" }), true);
	assert.equal(isIdeTerminalEnv({ JETBRAINS_IDE: "1" }), true);
	assert.equal(isIdeTerminalEnv({ ANTIGRAVITY_AGENTAPI_EXE: "C:\\ag.exe" }), true);
	assert.equal(isIdeTerminalEnv({ TERM_PROGRAM: "vscode" }), true);
	assert.equal(isIdeTerminalEnv({ TERM_PROGRAM: "Antigravity" }), true);
	assert.equal(isIdeTerminalEnv({ WT_SESSION: "guid-123" }), false);
	assert.equal(isIdeTerminalEnv({}), false);
});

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

test("waitForResize refreshes cached stdout dimensions via _refreshSize instead of burning the full timeout", async () => {
	let refreshCalls = 0;
	const fakeStdout = {
		columns: 120,
		rows: 30,
		_refreshSize() {
			refreshCalls += 1;
			if (refreshCalls >= 2) {
				fakeStdout.columns = 240;
				fakeStdout.rows = 60;
			}
		},
	};
	const started = Date.now();
	const resized = await waitForResize("120x30", 600, fakeStdout);
	const elapsed = Date.now() - started;
	assert.equal(resized, true);
	assert.equal(refreshCalls, 2);
	assert.equal(fakeStdout.columns, 240);
	assert.equal(fakeStdout.rows, 60);
	assert.ok(elapsed < 300, `expected early return on resize, took ${elapsed}ms`);
});
