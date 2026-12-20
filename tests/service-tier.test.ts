import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
	getConfiguredServiceTier,
	normalizeServiceTier,
	resolveProviderServiceTier,
	setConfiguredServiceTier,
} from "../src/model/service-tier.js";

test("normalizeServiceTier accepts supported values only", () => {
	assert.equal(normalizeServiceTier("priority"), "priority");
	assert.equal(normalizeServiceTier("standard_only"), "standard_only");
	assert.equal(normalizeServiceTier("FAST"), undefined);
	assert.equal(normalizeServiceTier(undefined), undefined);
});

test("setConfiguredServiceTier persists and clears settings.json values", () => {
	const dir = mkdtempSync(join(tmpdir(), "katip-service-tier-"));
	const settingsPath = join(dir, "settings.json");

	setConfiguredServiceTier(settingsPath, "priority");
	assert.equal(getConfiguredServiceTier(settingsPath), "priority");

	const persisted = JSON.parse(readFileSync(settingsPath, "utf8")) as { serviceTier?: string };
	assert.equal(persisted.serviceTier, "priority");

	setConfiguredServiceTier(settingsPath, undefined);
	assert.equal(getConfiguredServiceTier(settingsPath), undefined);
});

test("resolveProviderServiceTier filters unsupported provider+tier pairs", () => {
	assert.equal(resolveProviderServiceTier("openai", "priority"), "priority");
	assert.equal(resolveProviderServiceTier("openai-codex", "flex"), "flex");
	assert.equal(resolveProviderServiceTier("anthropic", "standard_only"), "standard_only");
	assert.equal(resolveProviderServiceTier("anthropic", "priority"), undefined);
	assert.equal(resolveProviderServiceTier("google", "priority"), undefined);
});

test("setConfiguredServiceTier serializes with concurrent Pi SettingsManager.flush() across processes", async () => {
	const dir = mkdtempSync(join(tmpdir(), "katip-service-tier-race-"));
	const settingsPath = join(dir, "settings.json");
	const goPath = join(dir, "go");
	const workerPath = join(dir, "worker.mts");
	const serviceTierUrl = pathToFileURL(join(process.cwd(), "src/model/service-tier.ts")).href;
	const piAgentUrl = import.meta.resolve("@earendil-works/pi-coding-agent");

	writeFileSync(settingsPath, JSON.stringify({ defaultModel: "gpt-5" }, null, 2) + "\n", "utf8");
	writeFileSync(workerPath, [
		`import { existsSync } from "node:fs";`,
		`import { dirname } from "node:path";`,
		`import { SettingsManager } from ${JSON.stringify(piAgentUrl)};`,
		`import { setConfiguredServiceTier } from ${JSON.stringify(serviceTierUrl)};`,
		`const [file, gate, role] = process.argv.slice(2);`,
		`const settings = role === "pi" ? SettingsManager.create(dirname(file), dirname(file), { projectTrusted: false }) : undefined;`,
		`process.stdout.write("ready");`,
		`while (!existsSync(gate)) await new Promise((r) => setTimeout(r, 5));`,
		`if (role === "tier") {`,
		`  setConfiguredServiceTier(file, "priority");`,
		`} else {`,
		`  settings!.setTheme("dark");`,
		`  await settings!.flush();`,
		`  const [err] = settings!.drainErrors();`,
		`  if (err) throw err.error;`,
		`}`,
	].join("\n"), "utf8");

	try {
		const procs = ["tier", "pi"].map((role) => {
			let stderr = "";
			const child = spawn(process.execPath, ["--import", "tsx", workerPath, settingsPath, goPath, role], {
				cwd: process.cwd(),
				stdio: ["ignore", "pipe", "pipe"],
			});
			child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
			const ready = new Promise<void>((resolve, reject) => {
				child.stdout.once("data", () => resolve());
				child.once("error", reject);
				child.once("exit", (code) => reject(new Error(`worker ${role} exited before ready (${code}): ${stderr}`)));
			});
			const done = new Promise<void>((resolve, reject) => {
				child.once("error", reject);
				child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`worker ${role} failed (${code}): ${stderr}`)));
			});
			return { ready, done };
		});
		await Promise.all(procs.map((p) => p.ready));
		writeFileSync(goPath, "go", "utf8");
		await Promise.all(procs.map((p) => p.done));

		const persisted = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
		assert.equal(persisted.defaultModel, "gpt-5");
		assert.equal(persisted.serviceTier, "priority");
		assert.equal(persisted.theme, "dark");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
