import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ensureKatipAgentDir } from "../src/bootstrap/home.js";

test("a keybindings copy that fails does not stop KATIP from starting", { skip: process.platform === "win32" }, (t) => {
	const home = mkdtempSync(join(tmpdir(), "katip-home-"));
	const agentDir = join(home, "agent");
	mkdirSync(agentDir);
	t.after(() => {
		chmodSync(agentDir, 0o755);
		rmSync(home, { recursive: true, force: true });
	});
	// Windows reports EBUSY when another KATIP start holds the file; a
	// read-only agent dir makes the copy fail the same way here.
	chmodSync(agentDir, 0o555);
	assert.doesNotThrow(() => ensureKatipAgentDir(process.cwd(), agentDir));
	chmodSync(agentDir, 0o755);
	ensureKatipAgentDir(process.cwd(), agentDir);
	assert.ok(existsSync(join(agentDir, "keybindings.json")));
});
