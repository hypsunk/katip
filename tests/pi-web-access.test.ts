import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
	getPiWebAccessStatus,
	getPiWebSearchConfigPath,
	loadPiWebAccessConfig,
	savePiWebAccessConfig,
	savePiWebAccessCredentialReferences,
} from "../src/pi/web-access.js";

test("loadPiWebAccessConfig returns empty config when Pi web config is missing", () => {
	const root = mkdtempSync(join(tmpdir(), "katip-pi-web-"));
	const configPath = getPiWebSearchConfigPath(root);

	assert.deepEqual(loadPiWebAccessConfig(configPath), {});
});

test("getPiWebSearchConfigPath uses the agent dir that pi-web-access reads", () => {
	assert.equal(getPiWebSearchConfigPath("/tmp/custom-home"), resolve("/tmp/custom-home", ".katip", "agent", "web-search.json"));
});

test("savePiWebAccessConfig merges updates and deletes undefined values", () => {
	const root = mkdtempSync(join(tmpdir(), "katip-pi-web-"));
	const configPath = getPiWebSearchConfigPath(root);

	savePiWebAccessConfig({
		provider: "perplexity",
		searchProvider: "perplexity",
		perplexityApiKey: "pplx_...",
	}, configPath);
	savePiWebAccessConfig({
		provider: undefined,
		searchProvider: undefined,
		route: undefined,
	}, configPath);

	assert.deepEqual(loadPiWebAccessConfig(configPath), {
		perplexityApiKey: "pplx_...",
	});
});

test("savePiWebAccessConfig restricts web-search.json permissions", { skip: process.platform === "win32" }, () => {
	const root = mkdtempSync(join(tmpdir(), "katip-pi-web-"));
	const configPath = getPiWebSearchConfigPath(root);

	savePiWebAccessConfig({
		searchProvider: "exa",
		exaApiKey: "exa_secret",
	}, configPath);

	assert.equal(statSync(configPath).mode & 0o777, 0o600);
});

test("getPiWebAccessStatus reads Pi web-access config directly", () => {
	const root = mkdtempSync(join(tmpdir(), "katip-pi-web-"));
	const configPath = getPiWebSearchConfigPath(root);
	mkdirSync(join(root, ".katip", "agent"), { recursive: true });
	writeFileSync(
		configPath,
		JSON.stringify({
			provider: "exa",
			searchProvider: "exa",
			exaApiKey: "exa_...",
			browserCookies: { profile: "Profile 2" },
			geminiApiKey: "AIza...",
		}),
		"utf8",
	);

	const status = getPiWebAccessStatus(loadPiWebAccessConfig(configPath), configPath);
	assert.equal(status.requestProvider, "exa");
	assert.equal(status.workflow, "none");
	assert.equal(status.exaConfigured, true);
	assert.equal(status.geminiApiConfigured, true);
	assert.equal(status.perplexityConfigured, false);
	assert.equal(status.chromeProfile, "Profile 2");
	assert.equal(status.geminiBrowserEnabled, false);
});

test("getPiWebAccessStatus reads Gemini routes directly", () => {
	const root = mkdtempSync(join(tmpdir(), "katip-pi-web-"));
	const configPath = getPiWebSearchConfigPath(root);
	mkdirSync(join(root, ".katip", "agent"), { recursive: true });
	writeFileSync(
		configPath,
		JSON.stringify({
			provider: "gemini",
			searchProvider: "gemini",
			browserCookies: { profile: "Profile 2" },
			allowBrowserCookies: true,
			geminiApiKey: "AIza...",
		}),
		"utf8",
	);

	const status = getPiWebAccessStatus(loadPiWebAccessConfig(configPath), configPath);
	assert.equal(status.requestProvider, "gemini");
	assert.equal(status.workflow, "none");
	assert.equal(status.exaConfigured, false);
	assert.equal(status.geminiApiConfigured, true);
	assert.equal(status.perplexityConfigured, false);
	assert.equal(status.chromeProfile, "Profile 2");
	assert.equal(status.geminiBrowserEnabled, true);
});

test("getPiWebAccessStatus supports the legacy route key", () => {
	const status = getPiWebAccessStatus({
		route: "perplexity",
		perplexityApiKey: "pplx_...",
	});

	assert.equal(status.requestProvider, "perplexity");
	assert.equal(status.workflow, "none");
	assert.equal(status.perplexityConfigured, true);
	assert.equal(status.geminiBrowserEnabled, false);
});


test("getPiWebAccessStatus flags configExists: false when web-search.json is missing", () => {
	const root = mkdtempSync(join(tmpdir(), "katip-pi-web-"));
	const configPath = getPiWebSearchConfigPath(root);

	const status = getPiWebAccessStatus(loadPiWebAccessConfig(configPath), configPath);
	assert.equal(status.configExists, false);
});

test("getPiWebAccessStatus flags configExists: true after web-search.json is written", () => {
	const root = mkdtempSync(join(tmpdir(), "katip-pi-web-"));
	const configPath = getPiWebSearchConfigPath(root);
	savePiWebAccessConfig({ provider: "auto", searchProvider: "auto" }, configPath);

	const status = getPiWebAccessStatus(loadPiWebAccessConfig(configPath), configPath);
	assert.equal(status.configExists, true);
});


test("search status lists every configured API-key provider", () => {
	const status = getPiWebAccessStatus({ provider: "brave", searchProvider: "brave", braveApiKey: "b", tavilyApiKey: "t" }, "/tmp/w.json");
	assert.deepEqual(status.configuredKeys, ["brave", "tavily"]);
});

test("ara ayarla and temizle change only KATIP's web-search configuration", (t) => {
	const home = mkdtempSync(join(tmpdir(), "katip-search-routing-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const legacyDir = join(home, ".feynman", "agent");
	const legacyPath = join(legacyDir, "web-search.json");
	const legacyConfig = '{"searchProvider":"exa","exaApiKey":"test-legacy-key"}\n';
	mkdirSync(legacyDir, { recursive: true });
	writeFileSync(legacyPath, legacyConfig);
	const configPath = getPiWebSearchConfigPath(home);
	const run = (args: string[]) => spawnSync(process.execPath, ["--import", "tsx", "src/index.ts", "--cwd", home, "ara", ...args], {
		cwd: process.cwd(),
		encoding: "utf8",
		env: { ...process.env, HOME: home, USERPROFILE: home, KATIP_HOME: home, KATIP_TELEMETRY: "off", PI_OFFLINE: "1" },
		timeout: 30_000,
	});

	const configured = run(["ayarla", "brave", "test-brave-key"]);
	assert.equal(configured.status, 0, configured.stderr);
	const saved = loadPiWebAccessConfig(configPath);
	assert.equal(saved.provider, "brave");
	assert.equal(saved.searchProvider, "brave");
	assert.equal(saved.braveApiKey, "test-brave-key");
	assert.equal(saved.exaApiKey, undefined);
	assert.equal(saved.allowBrowserCookies, false);
	assert.equal(readFileSync(legacyPath, "utf8"), legacyConfig);

	const reset = run(["temizle"]);
	assert.equal(reset.status, 0, reset.stderr);
	const cleared = loadPiWebAccessConfig(configPath);
	assert.equal(cleared.provider, undefined);
	assert.equal(cleared.searchProvider, undefined);
	assert.equal(cleared.route, undefined);
	assert.equal(cleared.braveApiKey, "test-brave-key");
	assert.equal(cleared.allowBrowserCookies, false);
	assert.equal(readFileSync(legacyPath, "utf8"), legacyConfig);
});

test("savePiWebAccessCredentialReferences rewrites only the approved credential reference", () => {
	const root = mkdtempSync(join(tmpdir(), "katip-pi-web-"));
	const configPath = getPiWebSearchConfigPath(root);
	mkdirSync(dirname(configPath), { recursive: true });
	const original = {
		provider: "exa",
		searchProvider: "exa",
		exaApiKey: "$CUSTOM_EXA",
		braveApiKey: "literal-brave",
		workflow: "summary-review",
		allowBrowserCookies: false,
		browserCookies: { profile: "Profile 2" },
		firecrawlPdfMaxPages: 3,
	};
	const source = `${JSON.stringify(original, null, 2)}\n`;
	writeFileSync(configPath, source, "utf8");

	assert.equal(savePiWebAccessCredentialReferences({ exaApiKey: "$EXA_API_KEY" }, source, configPath), true);
	const expected = `${JSON.stringify({ ...original, exaApiKey: "$EXA_API_KEY" }, null, 2)}\n`;
	assert.equal(readFileSync(configPath, "utf8"), expected);
});

test("savePiWebAccessCredentialReferences leaves a config that changed after the snapshot untouched", () => {
	const root = mkdtempSync(join(tmpdir(), "katip-pi-web-"));
	const configPath = getPiWebSearchConfigPath(root);
	mkdirSync(dirname(configPath), { recursive: true });
	const source = `${JSON.stringify({ exaApiKey: "$CUSTOM_EXA" }, null, 2)}\n`;
	writeFileSync(configPath, source, "utf8");
	const changed = `${source} `;
	writeFileSync(configPath, changed, "utf8");

	assert.equal(savePiWebAccessCredentialReferences({ exaApiKey: "$EXA_API_KEY" }, source, configPath), false);
	assert.equal(readFileSync(configPath, "utf8"), changed);
});

test("savePiWebAccessCredentialReferences refuses a broken config", () => {
	const root = mkdtempSync(join(tmpdir(), "katip-pi-web-"));
	const configPath = getPiWebSearchConfigPath(root);
	mkdirSync(dirname(configPath), { recursive: true });
	const broken = "{ not json";
	writeFileSync(configPath, broken, "utf8");

	assert.equal(savePiWebAccessCredentialReferences({ exaApiKey: "$EXA_API_KEY" }, broken, configPath), false);
	assert.equal(readFileSync(configPath, "utf8"), broken);
});

test("savePiWebAccessCredentialReferences does not create a missing config", () => {
	const root = mkdtempSync(join(tmpdir(), "katip-pi-web-"));
	const configPath = getPiWebSearchConfigPath(root);

	assert.equal(savePiWebAccessCredentialReferences({ exaApiKey: "$EXA_API_KEY" }, undefined, configPath), false);
	assert.equal(existsSync(configPath), false);
});

test("a literal web-search key loses to the environment while $$ and $! are explicit overrides", async () => {
	const specifier = "pi-web-access/credential-source.ts";
	const { resolveCredential } = (await import(specifier)) as {
		resolveCredential: (options: {
			provider: string;
			configuredValue?: unknown;
			environmentValue?: unknown;
			environment?: Record<string, string | undefined>;
		}) => Promise<string | null>;
	};

	assert.equal(
		await resolveCredential({ provider: "exa", configuredValue: "literal-key", environmentValue: "env-key" }),
		"env-key",
	);
	assert.equal(
		await resolveCredential({
			provider: "exa",
			configuredValue: "$EXA_API_KEY",
			environmentValue: "literal-key",
			environment: { EXA_API_KEY: "env-key" },
		}),
		"env-key",
	);
	assert.equal(
		await resolveCredential({ provider: "exa", configuredValue: "$$EXA_API_KEY", environmentValue: "env-key" }),
		"$EXA_API_KEY",
	);
	assert.equal(
		await resolveCredential({ provider: "exa", configuredValue: "$!EXA_API_KEY", environmentValue: "env-key" }),
		"!EXA_API_KEY",
	);
});
