import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { apiKeyReference, migrateBareEnvApiKeys, upsertProviderConfig } from "../src/model/models-json.js";
import { createModelRuntime } from "../src/model/registry.js";

test("upsertProviderConfig creates models.json and merges provider config", () => {
	const dir = mkdtempSync(join(tmpdir(), "katip-models-"));
	const modelsPath = join(dir, "models.json");

	const first = upsertProviderConfig(modelsPath, "custom", {
		baseUrl: "http://localhost:11434/v1",
		apiKey: "ollama",
		api: "openai-completions",
		authHeader: true,
		models: [{ id: "llama3.1:8b" }],
	});
	assert.deepEqual(first, { ok: true });

	const second = upsertProviderConfig(modelsPath, "custom", {
		baseUrl: "http://localhost:9999/v1",
	});
	assert.deepEqual(second, { ok: true });

	const parsed = JSON.parse(readFileSync(modelsPath, "utf8")) as any;
	assert.equal(parsed.providers.custom.baseUrl, "http://localhost:9999/v1");
	assert.equal(parsed.providers.custom.api, "openai-completions");
	assert.equal(parsed.providers.custom.authHeader, true);
	assert.deepEqual(parsed.providers.custom.models, [{ id: "llama3.1:8b" }]);
});

test("upsertProviderConfig writes LiteLLM proxy config with master key", () => {
	const dir = mkdtempSync(join(tmpdir(), "katip-litellm-"));
	const modelsPath = join(dir, "models.json");

	const result = upsertProviderConfig(modelsPath, "litellm", {
		baseUrl: "http://localhost:4000/v1",
		apiKey: "LITELLM_MASTER_KEY",
		api: "openai-completions",
		authHeader: true,
		models: [{ id: "gpt-4o" }],
	});
	assert.deepEqual(result, { ok: true });

	const parsed = JSON.parse(readFileSync(modelsPath, "utf8")) as any;
	assert.equal(parsed.providers.litellm.baseUrl, "http://localhost:4000/v1");
	assert.equal(parsed.providers.litellm.apiKey, "LITELLM_MASTER_KEY");
	assert.equal(parsed.providers.litellm.api, "openai-completions");
	assert.equal(parsed.providers.litellm.authHeader, true);
	assert.deepEqual(parsed.providers.litellm.models, [{ id: "gpt-4o" }]);
});

test("upsertProviderConfig writes LiteLLM proxy config without master key", () => {
	const dir = mkdtempSync(join(tmpdir(), "katip-litellm-"));
	const modelsPath = join(dir, "models.json");

	const result = upsertProviderConfig(modelsPath, "litellm", {
		baseUrl: "http://localhost:4000/v1",
		apiKey: "local",
		api: "openai-completions",
		authHeader: false,
		models: [{ id: "llama3" }],
	});
	assert.deepEqual(result, { ok: true });

	const parsed = JSON.parse(readFileSync(modelsPath, "utf8")) as any;
	assert.equal(parsed.providers.litellm.baseUrl, "http://localhost:4000/v1");
	assert.equal(parsed.providers.litellm.apiKey, "local");
	assert.equal(parsed.providers.litellm.api, "openai-completions");
	assert.equal(parsed.providers.litellm.authHeader, false);
	assert.deepEqual(parsed.providers.litellm.models, [{ id: "llama3" }]);
});

test("upsertProviderConfig rejects provider ids with path traversal chars", () => {
	const dir = mkdtempSync(join(tmpdir(), "katip-models-"));
	const modelsPath = join(dir, "models.json");

	const withDots = upsertProviderConfig(modelsPath, "../etc/passwd", {
		baseUrl: "http://localhost:11434/v1",
	});
	assert.equal(withDots.ok, false);
	assert.ok(withDots.ok === false && "error" in withDots);

	const withSlash = upsertProviderConfig(modelsPath, "foo/bar", {
		baseUrl: "http://localhost:11434/v1",
	});
	assert.equal(withSlash.ok, false);
});

test("bare environment variable names in apiKey become $NAME, which Pi resolves", async () => {
	const dir = mkdtempSync(join(tmpdir(), "katip-models-env-"));
	const modelsJsonPath = join(dir, "models.json");
	const provider = (apiKey: string) => ({ baseUrl: "http://localhost:4000/v1", api: "openai-completions", apiKey, models: [{ id: "m" }] });
	writeFileSync(modelsJsonPath, JSON.stringify({
		providers: {
			litellm: provider("LITELLM_MASTER_KEY"),
			local: provider("local"),
			literal: provider("sk-proj-AbC123"),
			dollar: provider("$MY_KEY"),
			command: provider("!op read secret"),
		},
	}));
	writeFileSync(join(dir, "auth.json"), "{}\n");

	assert.deepEqual(migrateBareEnvApiKeys(modelsJsonPath), ["litellm"]);
	const keys = Object.fromEntries(Object.entries(JSON.parse(readFileSync(modelsJsonPath, "utf8")).providers).map(([id, p]) => [id, (p as { apiKey: string }).apiKey]));
	assert.deepEqual(keys, { litellm: "$LITELLM_MASTER_KEY", local: "local", literal: "sk-proj-AbC123", dollar: "$MY_KEY", command: "!op read secret" });
	assert.deepEqual(migrateBareEnvApiKeys(modelsJsonPath), []);

	process.env.LITELLM_MASTER_KEY = "sk-real-secret";
	try {
		const modelRuntime = await createModelRuntime(join(dir, "auth.json"));
		assert.equal((await modelRuntime.getAuth("litellm"))?.auth.apiKey, "sk-real-secret");
	} finally {
		delete process.env.LITELLM_MASTER_KEY;
	}
	assert.equal(apiKeyReference("OPENAI_API_KEY"), "$OPENAI_API_KEY");
	assert.equal(apiKeyReference("sk-abc"), "sk-abc");
});

test("models.json serializes concurrent cross-process upsert, migrate, and capability updates", async () => {
	const dir = mkdtempSync(join(tmpdir(), "katip-models-race-"));
	const modelsJsonPath = join(dir, "models.json");
	const goPath = join(dir, "go");
	const workerPath = join(dir, "worker.mts");
	const modelsModuleUrl = pathToFileURL(join(process.cwd(), "src/model/models-json.ts")).href;

	writeFileSync(modelsJsonPath, JSON.stringify({
		providers: {
			litellm: { baseUrl: "http://localhost:4000/v1", api: "openai-completions", apiKey: "LITELLM_MASTER_KEY", models: [{ id: "m" }] },
			evren: { baseUrl: "https://evren-llmapi.ssyz.org.tr/v1", api: "openai-completions", models: [{ id: "evren-chat" }] },
		},
	}, null, 2) + "\n", "utf8");
	writeFileSync(workerPath, [
		`import { existsSync } from "node:fs";`,
		`import { applyModelCapabilities, migrateBareEnvApiKeys, upsertProviderConfig } from ${JSON.stringify(modelsModuleUrl)};`,
		`const [modelsPath, gate, role, idx] = process.argv.slice(2);`,
		`process.stdout.write("ready");`,
		`while (!existsSync(gate)) await new Promise((r) => setTimeout(r, 5));`,
		`if (role === "upsert") {`,
		`  for (let i = 0; i < 4; i += 1) {`,
		`    const res = upsertProviderConfig(modelsPath, \`p-\${idx}-\${i}\`, { baseUrl: \`http://localhost:\${5000 + i}/v1\` });`,
		`    if (!res.ok) throw new Error(res.error);`,
		`  }`,
		`} else if (role === "migrate") {`,
		`  migrateBareEnvApiKeys(modelsPath);`,
		`} else if (role === "caps") {`,
		`  const ok = applyModelCapabilities(modelsPath, "evren", [{ id: "evren-chat", reasoning: true, compat: { supportsReasoningEffort: true } }], { onlyMissing: true });`,
		`  if (!ok) throw new Error("applyModelCapabilities returned false");`,
		`}`,
	].join("\n"), "utf8");

	const roles: Array<[string, string]> = [
		["upsert", "0"], ["upsert", "1"], ["upsert", "2"], ["upsert", "3"],
		["migrate", "0"], ["caps", "0"],
	];
	try {
		const procs = roles.map(([role, idx]) => {
			let stderr = "";
			const child = spawn(process.execPath, ["--import", "tsx", workerPath, modelsJsonPath, goPath, role, idx], {
				cwd: process.cwd(),
				stdio: ["ignore", "pipe", "pipe"],
			});
			child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
			const ready = new Promise<void>((resolve, reject) => {
				child.stdout.once("data", () => resolve());
				child.once("error", reject);
				child.once("exit", (code) => reject(new Error(`worker ${role}-${idx} exited before ready (${code}): ${stderr}`)));
			});
			const done = new Promise<void>((resolve, reject) => {
				child.once("error", reject);
				child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`worker ${role}-${idx} failed (${code}): ${stderr}`)));
			});
			return { ready, done };
		});
		await Promise.all(procs.map((p) => p.ready));
		writeFileSync(goPath, "go", "utf8");
		await Promise.all(procs.map((p) => p.done));

		const parsed = JSON.parse(readFileSync(modelsJsonPath, "utf8")) as { providers: Record<string, Record<string, unknown>> };
		for (let w = 0; w < 4; w += 1) {
			for (let i = 0; i < 4; i += 1) {
				assert.equal(parsed.providers[`p-${w}-${i}`]?.baseUrl, `http://localhost:${5000 + i}/v1`);
			}
		}
		assert.equal(parsed.providers.litellm?.apiKey, "$LITELLM_MASTER_KEY");
		assert.deepEqual(parsed.providers.evren?.models, [
			{ id: "evren-chat", reasoning: true, compat: { supportsReasoningEffort: true } },
		]);
		if (process.platform !== "win32") {
			assert.equal(statSync(modelsJsonPath).mode & 0o777, 0o600);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
