import assert from "node:assert/strict";
import test from "node:test";

import { resolveBrowser, resolveWindowsExecutableOnPath } from "../src/system/executables.js";

test("resolveBrowser finds a browser installed under a name other than google-chrome", () => {
	const resolved = resolveBrowser({
		fallbackPaths: ["/usr/bin/google-chrome"],
		fileExists: () => false,
		resolveCommand: (name) => (name === "chromium" ? "/usr/bin/chromium" : undefined),
	});
	assert.equal(resolved, "/usr/bin/chromium");
});

test("resolveWindowsExecutableOnPath resolves PATH + PATHEXT in pure JS without spawning where", () => {
	const files = new Set([
		"C:\\Tools\\pandoc.exe",
		"C:\\Quoted Bin\\mmdc.cmd",
		"C:\\Custom\\tool.bat",
	]);
	const env = {
		PATH: 'C:\\Missing;"C:\\Quoted Bin";C:\\Tools',
		PATHEXT: ".COM;.EXE;.BAT;.CMD",
	};
	const lookup = (name: string) =>
		resolveWindowsExecutableOnPath(name, {
			env,
			fileExists: (candidate) => files.has(candidate),
		});

	assert.equal(lookup("pandoc"), "C:\\Tools\\pandoc.exe");
	assert.equal(lookup("pandoc.exe"), "C:\\Tools\\pandoc.exe");
	assert.equal(lookup("mmdc"), "C:\\Quoted Bin\\mmdc.cmd");
	assert.equal(lookup("C:\\Custom\\tool"), "C:\\Custom\\tool.bat");
	assert.equal(lookup("nonexistent-binary-xyz"), undefined);
	assert.equal(lookup("   "), undefined);
});
