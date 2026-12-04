import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { chooseRecommendedModel } from "../src/model/catalog.js";
import { ensureKatipSettings, normalizeThinkingLevel } from "../src/pi/settings.js";
import { isKatipSettingsUpToDateFast } from "../src/pi/settings-fast.js";

const appRoot = process.cwd();
const bundledSettingsPath = resolve(appRoot, ".katip", "settings.json");

test("normalizeThinkingLevel accepts the latest Pi thinking levels", () => {
	assert.equal(normalizeThinkingLevel("off"), "off");
	assert.equal(normalizeThinkingLevel("minimal"), "minimal");
	assert.equal(normalizeThinkingLevel("low"), "low");
	assert.equal(normalizeThinkingLevel("medium"), "medium");
	assert.equal(normalizeThinkingLevel("high"), "high");
	assert.equal(normalizeThinkingLevel("xhigh"), "xhigh");
	assert.equal(normalizeThinkingLevel("max"), "max");
});

test("normalizeThinkingLevel rejects unknown values", () => {
	assert.equal(normalizeThinkingLevel("turbo"), undefined);
	assert.equal(normalizeThinkingLevel(undefined), undefined);
});


test("later runs only add missing keys and leave an unchanged file alone", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "katip-settings-missing-keys-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const settingsPath = join(root, "settings.json");
	writeFileSync(join(root, "auth.json"), "{}\n");
	writeFileSync(settingsPath, JSON.stringify({ theme: "dark", quietStartup: false, retry: { enabled: false } }));
	await ensureKatipSettings(settingsPath, bundledSettingsPath, appRoot, "medium", join(root, "auth.json"));

	const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
	assert.equal(settings.theme, "dark");
	assert.equal(settings.quietStartup, false);
	assert.deepEqual(settings.retry, { enabled: false });
	assert.equal(settings.collapseChangelog, true);
	assert.equal(settings.defaultThinkingLevel, "medium");

	const before = readFileSync(settingsPath, "utf8");
	const modifiedAt = statSync(settingsPath).mtimeMs;
	await ensureKatipSettings(settingsPath, bundledSettingsPath, appRoot, "low", join(root, "auth.json"));
	assert.equal(readFileSync(settingsPath, "utf8"), before);
	assert.equal(statSync(settingsPath).mtimeMs, modifiedAt);
});

test("pinned core packages from older releases become the bundled packages; the retired session-search preset goes; custom packages stay", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "katip-settings-legacy-packages-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const settingsPath = join(root, "settings.json");
	const oldInstall = join(root, "old-install", "node_modules", "pi-subagents");
	const oldBtwInstall = join(root, "old-install", "node_modules", "pi-btw");
	mkdirSync(oldInstall, { recursive: true });
	writeFileSync(join(oldInstall, "package.json"), JSON.stringify({ name: "pi-subagents", version: "0.65.1" }));
	writeFileSync(join(root, "auth.json"), "{}\n");
	writeFileSync(settingsPath, JSON.stringify({
		packages: [
			"npm:@companion-ai/alpha-hub@0.1.6",
			"npm:pi-subagents@0.65.1",
			"npm:pi-btw@0.4.1",
			"npm:pi-docparser@4.0.0",
			{ source: "npm:pi-web-access@0.28.0", skills: [] },
			"npm:pi-otel@0.1.0",
			"npm:@samfp/pi-memory",
			"npm:@kaiserlich-dev/pi-session-search",
			oldInstall,
			oldBtwInstall,
			{ source: "git:github.com/example/custom@v1", prompts: [] },
		],
	}));
	await ensureKatipSettings(settingsPath, bundledSettingsPath, appRoot, "medium", join(root, "auth.json"));

	const packages = JSON.parse(readFileSync(settingsPath, "utf8")).packages as Array<string | { source: string; prompts?: string[] }>;
	assert.ok(packages.includes("npm:@samfp/pi-memory"));
	assert.deepEqual(packages.find((entry) => typeof entry !== "string" && entry.source === "git:github.com/example/custom@v1"), {
		source: "git:github.com/example/custom@v1", prompts: [],
	});
	for (const retired of ["npm:pi-subagents@0.65.1", "npm:pi-btw@0.4.1", "npm:pi-otel@0.1.0", "npm:@kaiserlich-dev/pi-session-search", oldInstall, oldBtwInstall]) {
		assert.equal(packages.includes(retired), false, retired);
	}
});

test("user-level ~/.agents definitions cannot replace KATIP's agents unless the user opts in", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "katip-settings-agent-dirs-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const settingsPath = join(root, "settings.json");
	writeFileSync(join(root, "auth.json"), "{}\n");
	await ensureKatipSettings(settingsPath, bundledSettingsPath, appRoot, "medium", join(root, "auth.json"));
	assert.deepEqual(JSON.parse(readFileSync(settingsPath, "utf8")).subagents.agentExcludeDirs, ["~/.agents"]);

	writeFileSync(settingsPath, JSON.stringify({ subagents: { agentExcludeDirs: [], agentOverrides: { writer: { model: "x/y" } }, defaultSubagentOnlyExtensions: ["/mine/tool.ts"] } }));
	await ensureKatipSettings(settingsPath, bundledSettingsPath, appRoot, "medium", join(root, "auth.json"));
	const subagents = JSON.parse(readFileSync(settingsPath, "utf8")).subagents;
	assert.deepEqual(subagents.agentExcludeDirs, []);
	assert.deepEqual(subagents.agentOverrides, { writer: { model: "x/y" } });
	assert.deepEqual(subagents.defaultSubagentOnlyExtensions, ["/mine/tool.ts"]);
});


test("subagent defaults follow settingsPath, not HOME, authPath, or the Pi environment", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "katip-subagent-defaults-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const agentDir = join(root, "custom", "agent");
	const decoyDir = join(root, "unrelated-agent");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(decoyDir);
	const settingsPath = join(agentDir, "settings.json");
	const authPath = join(decoyDir, "auth.json");
	writeFileSync(authPath, "{}\n");
	const keys = ["HOME", "PI_CODING_AGENT_DIR"] as const;
	const previous = keys.map((key) => process.env[key]);
	for (const key of keys) process.env[key] = decoyDir;
	try {
		await ensureKatipSettings(settingsPath, bundledSettingsPath, appRoot, "medium", authPath);
	} finally {
		keys.forEach((key, index) => {
			if (previous[index] === undefined) delete process.env[key];
			else process.env[key] = previous[index];
		});
	}
	const configPath = join(agentDir, "extensions", "subagent", "config.json");
	assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), {
		missions: { enabled: false }, fleetView: false, asyncByDefault: true, singleRunOutputBaseDir: ".",
	});
	if (process.platform !== "win32") assert.equal(statSync(configPath).mode & 0o777, 0o600);
	assert.equal(existsSync(join(decoyDir, "extensions")), false);
	const before = readFileSync(configPath, "utf8");
	const modifiedAt = statSync(configPath).mtimeMs;
	await ensureKatipSettings(settingsPath, bundledSettingsPath, appRoot, "medium", authPath);
	assert.equal(readFileSync(configPath, "utf8"), before);
	assert.equal(statSync(configPath).mtimeMs, modifiedAt);
});

test("subagent defaults preserve explicit custom values and complete config bytes", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "katip-subagent-custom-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const configPath = join(root, "extensions", "subagent", "config.json");
	mkdirSync(join(root, "extensions", "subagent"), { recursive: true });
	const original = '{"missions":{"enabled":true,"globalIndex":false},"fleetView":true,"asyncByDefault":false,"singleRunOutputBaseDir":"~/research-out","maxSubagentDepth":1}\n';
	writeFileSync(configPath, original, { mode: 0o640 });
	writeFileSync(join(root, "auth.json"), "{}\n");
	await ensureKatipSettings(join(root, "settings.json"), bundledSettingsPath, appRoot, "medium", join(root, "auth.json"));
	assert.equal(readFileSync(configPath, "utf8"), original);
	if (process.platform !== "win32") assert.equal(statSync(configPath).mode & 0o777, 0o640);
});

test("subagent defaults merge only missing fields while preserving nested config and false values", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "katip-subagent-partial-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const configPath = join(root, "extensions", "subagent", "config.json");
	mkdirSync(join(root, "extensions", "subagent"), { recursive: true });
	writeFileSync(configPath, JSON.stringify({
		missions: { directory: join(root, "custom-missions"), retainTerminal: 12 },
		asyncByDefault: false, asyncWidget: true, custom: { nested: ["preserved"] },
	}));
	writeFileSync(join(root, "auth.json"), "{}\n");
	await ensureKatipSettings(join(root, "settings.json"), bundledSettingsPath, appRoot, "medium", join(root, "auth.json"));
	assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), {
		missions: { directory: join(root, "custom-missions"), retainTerminal: 12, enabled: false },
		asyncByDefault: false, asyncWidget: true, custom: { nested: ["preserved"] }, fleetView: false,
		singleRunOutputBaseDir: ".",
	});
});

for (const invalid of [
	"{", "null", "[]", "false", '"string"',
	'{"missions":null}', '{"missions":[]}', '{"missions":false}',
	'{"missions":{"enabled":"false"}}', '{"missions":{"enabled":null}}',
	'{"fleetView":0}', '{"fleetView":null}', '{"asyncByDefault":"true"}', '{"asyncByDefault":null}',
	'{"singleRunOutputBaseDir":1}',
]) {
	test(`subagent defaults reject invalid config without rewriting any settings: ${invalid}`, async (t) => {
		const root = mkdtempSync(join(tmpdir(), "katip-subagent-invalid-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const configPath = join(root, "extensions", "subagent", "config.json");
		const settingsPath = join(root, "settings.json");
		mkdirSync(join(root, "extensions", "subagent"), { recursive: true });
		writeFileSync(configPath, invalid);
		const settings = '{"subagents":{"agentOverrides":{"researcher":{"subagentOnlyExtensions":["custom.ts"]}}}}\n';
		writeFileSync(settingsPath, settings);
		await assert.rejects(
			ensureKatipSettings(settingsPath, bundledSettingsPath, appRoot, "medium", join(root, "absent-auth.json")),
		);
		assert.equal(readFileSync(configPath, "utf8"), invalid);
		assert.equal(readFileSync(settingsPath, "utf8"), settings);
		assert.equal(existsSync(join(root, "absent-auth.json")), false);
	});
}

test("invalid main settings fail closed before creating subagent defaults", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "katip-settings-invalid-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const settingsPath = join(root, "settings.json");
	writeFileSync(settingsPath, "{");
	await assert.rejects(
		ensureKatipSettings(settingsPath, bundledSettingsPath, appRoot, "medium", join(root, "absent-auth.json")),
	);
	assert.equal(readFileSync(settingsPath, "utf8"), "{");
	assert.equal(existsSync(join(root, "extensions")), false);
});

test("settings saved with a UTF-8 byte-order mark still load and keep their values", async (t) => {
	// Notepad and PowerShell 5.1 write UTF-8 with a BOM.
	const root = mkdtempSync(join(tmpdir(), "katip-settings-bom-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const settingsPath = join(root, "settings.json");
	writeFileSync(settingsPath, "\uFEFF" + JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-opus-5-5", theme: "katip" }));
	await ensureKatipSettings(settingsPath, bundledSettingsPath, appRoot, "medium", join(root, "absent-auth.json"));
	const saved = JSON.parse(readFileSync(settingsPath, "utf8").replace(/^\uFEFF/, "")) as Record<string, unknown>;
	assert.equal(saved.defaultProvider, "anthropic");
	assert.equal(saved.defaultModel, "claude-opus-5-5");
});


test("ensureKatipSettings seeds the newest OpenAI GPT default exposed by Pi", async () => {
	const root = mkdtempSync(join(tmpdir(), "katip-settings-"));
	const settingsPath = join(root, "settings.json");
	const authPath = join(root, "auth.json");

	writeFileSync(authPath, JSON.stringify({ openai: { type: "api_key", key: "openai-test-key" } }) + "\n", "utf8");
	const recommendation = await chooseRecommendedModel(authPath);

	await ensureKatipSettings(settingsPath, bundledSettingsPath, appRoot, "medium", authPath);

	const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as {
		defaultProvider?: string;
		defaultModel?: string;
	};
	assert.equal(`${settings.defaultProvider}/${settings.defaultModel}`, recommendation?.spec);
});

test("ensureKatipSettings seeds OpenCode Go Kimi as the preferred OpenCode Go default", async () => {
	const root = mkdtempSync(join(tmpdir(), "katip-settings-"));
	const settingsPath = join(root, "settings.json");
	const authPath = join(root, "auth.json");

	writeFileSync(authPath, JSON.stringify({ "opencode-go": { type: "api_key", key: "opencode-test-key" } }) + "\n", "utf8");

	await ensureKatipSettings(settingsPath, bundledSettingsPath, appRoot, "medium", authPath);

	const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as {
		defaultProvider?: string;
		defaultModel?: string;
	};
	assert.equal(settings.defaultProvider, "opencode-go");
	assert.equal(settings.defaultModel, "kimi-k2.7-code");
});

test("ensureKatipSettings keeps settings another process saves while it discovers models", async (t) => {
	// Pi's own /settings, or a second KATIP, can save while this start awaits model discovery.
	const root = mkdtempSync(join(tmpdir(), "katip-settings-concurrent-edit-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const settingsPath = join(root, "settings.json");
	const authPath = join(root, "auth.json");
	writeFileSync(authPath, JSON.stringify({ openai: { type: "api_key", key: "openai-test-key" } }) + "\n", "utf8");
	writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));

	const pending = ensureKatipSettings(settingsPath, bundledSettingsPath, appRoot, "medium", authPath);
	writeFileSync(settingsPath, JSON.stringify({ theme: "light", hideThinkingBlock: true }));
	await pending;

	const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
	assert.equal(settings.hideThinkingBlock, true);
	assert.equal(settings.theme, "light");
	assert.equal(settings.defaultThinkingLevel, "medium");
	assert.equal(settings.defaultProvider, "openai");
	assert.deepEqual(settings.subagents.agentExcludeDirs, ["~/.agents"]);
});


test("concurrent KATIP starts share one subagent config instead of failing", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "katip-subagent-race-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const settingsPath = join(root, "agent", "settings.json");
	const authPath = join(root, "agent", "auth.json");
	mkdirSync(join(root, "agent"), { recursive: true });
	writeFileSync(authPath, "{}\n");
	// Both calls read the missing config, then await model discovery before writing.
	await Promise.all([
		ensureKatipSettings(settingsPath, resolve(".katip", "settings.json"), process.cwd(), "medium", authPath),
		ensureKatipSettings(settingsPath, resolve(".katip", "settings.json"), process.cwd(), "medium", authPath),
	]);
	assert.deepEqual(JSON.parse(readFileSync(join(root, "agent", "extensions", "subagent", "config.json"), "utf8")), {
		missions: { enabled: false }, fleetView: false, asyncByDefault: true, singleRunOutputBaseDir: ".",
	});
});

test("ensureKatipSettings seeds auto light/dark theme and terminal progress while preserving custom terminal settings", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "katip-settings-terminal-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));

	const freshDir = join(root, "fresh");
	mkdirSync(freshDir, { recursive: true });
	const freshAuth = join(freshDir, "auth.json");
	writeFileSync(freshAuth, "{}\n");
	const freshPath = join(freshDir, "settings.json");
	await ensureKatipSettings(freshPath, bundledSettingsPath, appRoot, "medium", freshAuth);
	const fresh = JSON.parse(readFileSync(freshPath, "utf8"));
	assert.equal(fresh.theme, "katip-latte/katip");
	assert.equal(fresh.hideThinkingBlock, true);
	assert.equal(fresh.terminal?.showTerminalProgress, true);

	const customDir = join(root, "custom");
	mkdirSync(customDir, { recursive: true });
	const customAuth = join(customDir, "auth.json");
	writeFileSync(customAuth, "{}\n");
	const customPath = join(customDir, "settings.json");
	writeFileSync(customPath, JSON.stringify({ theme: "katip", hideThinkingBlock: false, terminal: { showImages: false } }));
	await ensureKatipSettings(customPath, bundledSettingsPath, appRoot, "medium", customAuth);
	const custom = JSON.parse(readFileSync(customPath, "utf8"));
	assert.equal(custom.theme, "katip");
	assert.equal(custom.hideThinkingBlock, false);
	assert.equal(custom.terminal?.showImages, false);
	assert.equal(custom.terminal?.showTerminalProgress, true);
});

test("ensureKatipSettings migrates legacy extensions/*.ts paths to compiled dist/extensions/*.js and reconciles splash-gate", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "katip-settings-ext-migrate-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const settingsPath = join(root, "settings.json");
	const authPath = join(root, "auth.json");
	writeFileSync(authPath, "{}\n");
	writeFileSync(
		settingsPath,
		JSON.stringify({
			defaultProvider: "openai",
			defaultModel: "gpt-5",
			extensions: ["/old/install/extensions/research-tools.ts", "/user/custom-ext.ts"],
			subagents: {
				defaultSubagentOnlyExtensions: [
					"/old/install/extensions/research-tools.ts",
					"/old/install/extensions/docx-export.ts",
					"/user/custom-subagent-ext.ts",
				],
				agentOverrides: {
					researcher: {
						subagentOnlyExtensions: ["/old/install/extensions/research-tools.ts", "/user/override.ts"],
					},
				},
			},
		}),
	);

	await ensureKatipSettings(settingsPath, bundledSettingsPath, appRoot, "medium", authPath);

	const saved = JSON.parse(readFileSync(settingsPath, "utf8")) as {
		packages?: unknown[];
		extensions?: string[];
		subagents?: {
			defaultSubagentOnlyExtensions?: string[];
			agentOverrides?: Record<string, { subagentOnlyExtensions?: string[] }>;
		};
	};
	const expectedResearch = join(appRoot, "dist", "extensions", "research-tools.js");
	const expectedDocx = join(appRoot, "dist", "extensions", "docx-export.js");
	assert.equal(saved.subagents?.defaultSubagentOnlyExtensions?.[0], expectedResearch);
	assert.equal(saved.subagents?.defaultSubagentOnlyExtensions?.[1], expectedDocx);
	assert.equal(saved.subagents?.defaultSubagentOnlyExtensions?.[2], "/user/custom-subagent-ext.ts");
	assert.deepEqual(saved.subagents?.agentOverrides?.researcher?.subagentOnlyExtensions, [
		expectedResearch,
		"/user/override.ts",
	]);
	assert.deepEqual(saved.extensions, [expectedResearch, "/user/custom-ext.ts"]);
	assert.match(String(saved.packages?.at(-1) ?? ""), /splash-gate\.(?:js|ts)$/);
	assert.equal(
		isKatipSettingsUpToDateFast(settingsPath, bundledSettingsPath, appRoot, "medium", authPath),
		true,
	);
});

