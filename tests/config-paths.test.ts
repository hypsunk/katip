import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
	expandHomePath,
	ensureKatipHome,
	getDefaultSessionDir,
	getKatipAgentDir,
	getKatipHome,
	getKatipMemoryDir,
	getKatipStateDir,
} from "../src/config/paths.js";

test("getKatipHome uses KATIP_HOME env var when set", () => {
	const previous = process.env.KATIP_HOME;
	try {
		process.env.KATIP_HOME = "/custom/home";
		assert.equal(getKatipHome(), resolve("/custom/home", ".katip"));
	} finally {
		if (previous === undefined) {
			delete process.env.KATIP_HOME;
		} else {
			process.env.KATIP_HOME = previous;
		}
	}
});

test("getKatipHome falls back to homedir without reading the legacy home variable", () => {
	const previous = { KATIP_HOME: process.env.KATIP_HOME, FEYNMAN_HOME: process.env.FEYNMAN_HOME };
	try {
		delete process.env.KATIP_HOME;
		process.env.FEYNMAN_HOME = "/legacy-home";
		assert.equal(getKatipHome(), resolve(homedir(), ".katip"));
	} finally {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
});

test("getKatipAgentDir resolves to <home>/agent", () => {
	assert.equal(getKatipAgentDir("/some/home"), resolve("/some/home", "agent"));
});

test("getKatipMemoryDir resolves to <home>/memory", () => {
	assert.equal(getKatipMemoryDir("/some/home"), resolve("/some/home", "memory"));
});

test("getKatipStateDir resolves to <home>/.state", () => {
	assert.equal(getKatipStateDir("/some/home"), resolve("/some/home", ".state"));
});

test("getDefaultSessionDir resolves to <home>/sessions", () => {
	assert.equal(getDefaultSessionDir("/some/home"), resolve("/some/home", "sessions"));
});


test("ensureKatipHome creates all required subdirectories", () => {
	const root = mkdtempSync(join(tmpdir(), "katip-paths-"));
	try {
		const home = join(root, "home");
		ensureKatipHome(home);

		assert.ok(existsSync(home), "home dir should exist");
		assert.ok(existsSync(join(home, "agent")), "agent dir should exist");
		assert.ok(existsSync(join(home, "memory")), "memory dir should exist");
		assert.ok(existsSync(join(home, ".state")), ".state dir should exist");
		assert.ok(existsSync(join(home, "sessions")), "sessions dir should exist");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("ensureKatipHome is idempotent when dirs already exist", () => {
	const root = mkdtempSync(join(tmpdir(), "katip-paths-"));
	try {
		const home = join(root, "home");
		ensureKatipHome(home);
		assert.doesNotThrow(() => ensureKatipHome(home));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("KATIP_HOME expands a leading ~ like Pi's agent dir variable", () => {
	assert.equal(expandHomePath("~", "/home/u"), "/home/u");
	assert.equal(expandHomePath("~/research", "/home/u"), join("/home/u", "research"));
	assert.equal(expandHomePath("~\\research", "C:\\Users\\u"), join("C:\\Users\\u", "research"));
	assert.equal(expandHomePath("/abs/~/x", "/home/u"), "/abs/~/x");
	assert.equal(expandHomePath("~other/x", "/home/u"), "~other/x");
});

test("KATIP creates an isolated home without copying or deleting legacy credentials", () => {
	const root = mkdtempSync(join(tmpdir(), "katip-home-isolation-"));
	const previous = process.env.KATIP_HOME;
	const legacyAuthPath = join(root, ".feynman", "agent", "auth.json");
	const legacyAuth = '{"legacy":{"type":"api_key","key":"test-legacy-secret"}}\n';
	try {
		mkdirSync(join(root, ".feynman", "agent"), { recursive: true });
		writeFileSync(legacyAuthPath, legacyAuth);
		process.env.KATIP_HOME = root;
		const home = getKatipHome();
		ensureKatipHome(home);

		assert.equal(home, join(root, ".katip"));
		assert.equal(existsSync(join(home, "agent")), true);
		assert.equal(existsSync(join(home, "agent", "auth.json")), false);
		assert.equal(readFileSync(legacyAuthPath, "utf8"), legacyAuth);
	} finally {
		if (previous === undefined) delete process.env.KATIP_HOME;
		else process.env.KATIP_HOME = previous;
		rmSync(root, { recursive: true, force: true });
	}
});
