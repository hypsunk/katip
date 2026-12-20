import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { getPiWebSearchConfigPath } from "../src/pi/web-access.js";

const REPO_ROOT = process.cwd();
const BUNDLED_SETTINGS_PATH = resolve(REPO_ROOT, ".katip", "settings.json");

function runWorker(script: string, env: Record<string, string | undefined> = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
	return new Promise((resolvePromise, reject) => {
		const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
			cwd: REPO_ROOT,
			env: { ...process.env, ...env },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => { stdout += chunk; });
		child.stderr.on("data", (chunk: string) => { stderr += chunk; });
		child.once("error", reject);
		child.once("close", (code) => resolvePromise({ code, stdout, stderr }));
	});
}

test("#9 updateKatipUiSettings preserves concurrent cross-process patches and unrelated keys", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "katip-race-ui-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const settingsPath = join(root, "settings.json");
	writeFileSync(settingsPath, JSON.stringify({ defaultProvider: "openai", defaultModel: "gpt-5" }), "utf8");

	const patches = [
		{ splash: false },
		{ animations: false },
		{ compactHeader: "always" },
	];
	const results = await Promise.all(
		patches.map((patch) =>
			runWorker(
				`import { updateKatipUiSettings } from "./src/pi/ui-settings.js";
				 const p = ${JSON.stringify(settingsPath)};
				 const patch = ${JSON.stringify(patch)};
				 for (let i = 0; i < 6; i++) updateKatipUiSettings(p, patch);`,
			),
		),
	);
	for (const res of results) assert.equal(res.code, 0, res.stderr);

	const saved = JSON.parse(readFileSync(settingsPath, "utf8")) as {
		defaultProvider?: string;
		defaultModel?: string;
		katipUi?: { splash?: boolean; animations?: boolean; compactHeader?: string };
	};
	assert.equal(saved.defaultProvider, "openai");
	assert.equal(saved.defaultModel, "gpt-5");
	assert.deepEqual(saved.katipUi, { splash: false, animations: false, compactHeader: "always" });
});

test("#10 savePiWebAccessConfig preserves concurrent cross-process keys without torn JSON", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "katip-race-web-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const configPath = join(root, "web-search.json");

	const entries: Array<[string, string]> = [
		["exaApiKey", "exa-1"],
		["braveApiKey", "brave-1"],
		["tavilyApiKey", "tavily-1"],
		["perplexityApiKey", "pplx-1"],
	];
	const results = await Promise.all(
		entries.map(([key, value]) =>
			runWorker(
				`import { savePiWebAccessConfig } from "./src/pi/web-access.js";
				 const p = ${JSON.stringify(configPath)};
				 for (let i = 0; i < 6; i++) savePiWebAccessConfig({ ${JSON.stringify(key)}: ${JSON.stringify(value)} }, p);`,
			),
		),
	);
	for (const res of results) assert.equal(res.code, 0, res.stderr);

	const saved = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
	for (const [key, value] of entries) {
		assert.equal(saved[key], value);
	}
});

test("#7 setSearchProvider preserves both keys under concurrent cross-process updates", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "katip-race-search-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const configPath = getPiWebSearchConfigPath(home);
	const env = { HOME: home, USERPROFILE: home, KATIP_HOME: home, KATIP_TELEMETRY: "off", PI_OFFLINE: "1" };

	const results = await Promise.all([
		runWorker(
			`import { setSearchProvider } from "./src/search/commands.js";
			 for (let i = 0; i < 4; i++) setSearchProvider("exa", "exa-key");`,
			env,
		),
		runWorker(
			`import { setSearchProvider } from "./src/search/commands.js";
			 for (let i = 0; i < 4; i++) setSearchProvider("searxng", "https://searx.example");`,
			env,
		),
	]);
	for (const res of results) assert.equal(res.code, 0, res.stderr);

	const saved = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
	assert.equal(saved.exaApiKey, "exa-key");
	assert.equal(saved.searxngBaseUrl, "https://searx.example");
});

test("#13 savePiWebAccessCredentialReferences allows strictly one winner across concurrent CAS writers", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "katip-race-cas-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const configPath = join(root, "web-search.json");
	const source = `${JSON.stringify({ exaApiKey: "literal-exa", braveApiKey: "literal-brave" }, null, 2)}\n`;
	writeFileSync(configPath, source, "utf8");

	const candidates = [
		{ exaApiKey: "$EXA_API_KEY" },
		{ braveApiKey: "$BRAVE_API_KEY" },
		{ exaApiKey: "$ALT_EXA_KEY" },
		{ braveApiKey: "$ALT_BRAVE_KEY" },
		{ perplexityApiKey: "$PERPLEXITY_API_KEY" },
	];
	const results = await Promise.all(
		candidates.map((updates) =>
			runWorker(
				`import { savePiWebAccessCredentialReferences } from "./src/pi/web-access.js";
				 const ok = savePiWebAccessCredentialReferences(${JSON.stringify(updates)}, ${JSON.stringify(source)}, ${JSON.stringify(configPath)});
				 console.log(JSON.stringify({ ok }));`,
			),
		),
	);
	for (const res of results) assert.equal(res.code, 0, res.stderr);

	const winners = results
		.map((res, index) => ({ index, ok: (JSON.parse(res.stdout.trim()) as { ok: boolean }).ok }))
		.filter((entry) => entry.ok);
	assert.equal(winners.length, 1, `expected strictly 1 CAS winner, got ${winners.length}`);

	const expected = { exaApiKey: "literal-exa", braveApiKey: "literal-brave", ...candidates[winners[0]!.index] };
	assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), expected);
});

test("#11 updateSettingsWithoutPiSetter serializes with concurrent updateKatipUiSettings", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "katip-race-settings-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const settingsPath = join(root, "settings.json");
	const authPath = join(root, "auth.json");
	writeFileSync(authPath, "{}\n", "utf8");
	writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }), "utf8");

	const results = await Promise.all([
		runWorker(
			`import { ensureKatipSettings } from "./src/pi/settings.js";
			 await ensureKatipSettings(${JSON.stringify(settingsPath)}, ${JSON.stringify(BUNDLED_SETTINGS_PATH)}, ${JSON.stringify(REPO_ROOT)}, "medium", ${JSON.stringify(authPath)});`,
		),
		runWorker(
			`import { updateKatipUiSettings } from "./src/pi/ui-settings.js";
			 const p = ${JSON.stringify(settingsPath)};
			 for (let i = 0; i < 8; i++) updateKatipUiSettings(p, { splash: false, animations: false });`,
		),
	]);
	for (const res of results) assert.equal(res.code, 0, res.stderr);

	const saved = JSON.parse(readFileSync(settingsPath, "utf8")) as {
		theme?: string;
		katipUi?: { splash?: boolean; animations?: boolean };
		subagents?: { agentExcludeDirs?: string[] };
	};
	assert.equal(saved.theme, "dark");
	assert.equal(saved.katipUi?.splash, false);
	assert.equal(saved.katipUi?.animations, false);
	assert.deepEqual(saved.subagents?.agentExcludeDirs, ["~/.agents"]);
});

test("#12 ensureKatipSettings respects external subagent config edits made while waiting for the lock", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "katip-race-subagent-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const settingsPath = join(root, "settings.json");
	const authPath = join(root, "auth.json");
	const subagentPath = join(root, "extensions", "subagent", "config.json");
	const releaseSignalPath = join(root, "release.flag");
	mkdirSync(join(root, "extensions", "subagent"), { recursive: true });
	writeFileSync(authPath, "{}\n", "utf8");
	writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }), "utf8");
	writeFileSync(subagentPath, '{"custom":true}\n', "utf8");

	// Import before spawning the lock holder so cold module load cannot outlast the hold.
	const { ensureKatipSettings } = await import("../src/pi/settings.js");
	const externalContent = '{"custom":"external-winner","fleetView":true}\n';
	const holder = spawn(
		process.execPath,
		[
			"--import",
			"tsx",
			"--input-type=module",
			"-e",
			`import { existsSync, writeFileSync } from "node:fs";
			 import { withFileLockSync } from "./src/config/json-file.js";
			 const target = ${JSON.stringify(subagentPath)};
			 const signal = ${JSON.stringify(releaseSignalPath)};
			 const sleep = new Int32Array(new SharedArrayBuffer(4));
			 withFileLockSync(target, () => {
			   process.stdout.write("locked\\n");
			   const deadline = Date.now() + 10_000;
			   while (!existsSync(signal) && Date.now() < deadline) {
			     Atomics.wait(sleep, 0, 0, 10);
			   }
			   if (!existsSync(signal)) throw new Error("timed out waiting for release signal");
			   writeFileSync(target, ${JSON.stringify(externalContent)}, "utf8");
			 });`,
		],
		{ cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] },
	);
	let holderStderr = "";
	const holderDone = new Promise<number | null>((resolvePromise) => holder.once("close", resolvePromise));
	t.after(async () => {
		try {
			writeFileSync(releaseSignalPath, "go", "utf8");
		} catch {}
		if (holder.exitCode === null && holder.signalCode === null) {
			holder.kill();
		}
		await holderDone;
	});
	holder.stderr.setEncoding("utf8");
	holder.stderr.on("data", (chunk: string) => { holderStderr += chunk; });
	await new Promise<void>((resolvePromise, reject) => {
		holder.stdout.setEncoding("utf8");
		holder.stdout.once("data", () => resolvePromise());
		holder.once("error", reject);
		holder.once("exit", (code) => reject(new Error(`holder exited early (${code}): ${holderStderr}`)));
	});

	// prepareSubagentDefaults snapshots original synchronously before the first await.
	const pending = ensureKatipSettings(settingsPath, BUNDLED_SETTINGS_PATH, REPO_ROOT, "medium", authPath);
	writeFileSync(releaseSignalPath, "go", "utf8");
	await pending;
	assert.equal(await holderDone, 0, holderStderr);
	assert.equal(readFileSync(subagentPath, "utf8"), externalContent);
});
