import test from "node:test";
import assert from "node:assert/strict";

import { getOpenUrlCommand, openUrl } from "../src/system/open-url.js";

test("getOpenUrlCommand uses open on macOS when available", () => {
	const command = getOpenUrlCommand(
		"https://example.com",
		"darwin",
		(name) => (name === "open" ? "/usr/bin/open" : undefined),
	);

	assert.deepEqual(command, {
		command: "/usr/bin/open",
		args: ["https://example.com"],
	});
});

test("getOpenUrlCommand uses xdg-open on Linux when available", () => {
	const command = getOpenUrlCommand(
		"https://example.com",
		"linux",
		(name) => (name === "xdg-open" ? "/usr/bin/xdg-open" : undefined),
	);

	assert.deepEqual(command, {
		command: "/usr/bin/xdg-open",
		args: ["https://example.com"],
	});
});

test("getOpenUrlCommand uses explorer on Windows", () => {
	const command = getOpenUrlCommand("https://example.com", "win32");

	assert.deepEqual(command, {
		command: "explorer",
		args: ["https://example.com"],
	});
});

test("getOpenUrlCommand passes Windows URLs as a single argument", () => {
	const command = getOpenUrlCommand("https://example.com/?q=ok&calc.exe", "win32");

	assert.deepEqual(command, {
		command: "explorer",
		args: ["https://example.com/?q=ok&calc.exe"],
	});
});

test("getOpenUrlCommand returns undefined when no opener is available", () => {
	const command = getOpenUrlCommand("https://example.com", "linux", () => undefined);

	assert.equal(command, undefined);
});

test("getOpenUrlCommand and openUrl reject unsafe schemes, control chars, and invalid URLs", () => {
	const unsafe = [
		"",
		"   ",
		"not-a-url",
		"//example.com",
		"javascript:alert(1)",
		"file:///etc/passwd",
		"data:text/html,<script>alert(1)</script>",
		"ftp://example.com/file",
		"ms-appinstaller://?source=https://example.com",
		"https://example.com\n",
		"https://example.com\r\nfoo",
		"https://example.com\x00",
		"https://example.com\x7f",
		"https://example.com\tpath",
		"\rhttps://example.com",
	];
	for (const url of unsafe) {
		for (const platform of ["win32", "darwin", "linux"] as const) {
			assert.equal(
				getOpenUrlCommand(url, platform, (name) => `/usr/bin/${name}`),
				undefined,
				`expected ${JSON.stringify(url)} rejected on ${platform}`,
			);
		}
		assert.equal(openUrl(url), false, `openUrl should reject ${JSON.stringify(url)}`);
	}
	assert.deepEqual(getOpenUrlCommand("http://example.com/auth", "win32"), {
		command: "explorer",
		args: ["http://example.com/auth"],
	});
});
