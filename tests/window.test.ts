import test from "node:test";
import assert from "node:assert/strict";

import { maximizeTerminalWindow } from "../src/pi/window.js";

test("maximizeTerminalWindow resolves instead of throwing on any platform", async () => {
	// Off Windows it is a no-op; on Windows it spawns PowerShell, which must never
	// reject or hang a launch that only wanted a bigger window.
	const started = Date.now();
	await maximizeTerminalWindow();
	assert.ok(Date.now() - started < 5_000, "maximize must not delay a launch indefinitely");
});
