import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { MODEL_API_KEY_PROVIDERS, PI_PROVIDER_ENV_HINTS, PRESET_API_KEY_PROVIDERS, presetProviderConfig } from "../src/model/api-key-providers.js";
import { listApiKeyProviders } from "../src/model/commands.js";
import { upsertProviderConfig } from "../src/model/models-json.js";
import { getModelsJsonPath } from "../src/model/registry.js";

function createAuthPath(): string {
	return mkdtempSync(join(tmpdir(), "katip-preset-"));
}

test("preset sağlayıcılar doğrulanmış https uç noktası ve geçerli wire API taşır", () => {
	assert.ok(PRESET_API_KEY_PROVIDERS.length >= 2);
	const allowedApis = new Set(["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"]);
	const ids = PRESET_API_KEY_PROVIDERS.map((preset) => preset.id);
	assert.equal(new Set(ids).size, ids.length);
	for (const preset of PRESET_API_KEY_PROVIDERS) {
		assert.match(preset.id, /^[a-z0-9][a-z0-9-]*$/u);
		assert.match(preset.baseUrl, /^https:\/\//u);
		assert.equal(preset.baseUrl.endsWith("/"), false);
		assert.ok(allowedApis.has(preset.api), `${preset.id}: api ${preset.api}`);
		assert.match(preset.envVar, /^[A-Z][A-Z0-9_]*$/u);
		assert.ok(preset.sampleModels.length > 0);
		assert.ok(preset.note.trim().length > 0);
	}
	assert.deepEqual(
		PRESET_API_KEY_PROVIDERS.map((preset) => preset.id),
		["perplexity", "venice"],
	);
	// Picker kataloğunda aynı id iki kez tanımlanmamalı.
	const modelIds = MODEL_API_KEY_PROVIDERS.map((provider) => provider.id);
	assert.equal(new Set(modelIds).size, modelIds.length);
	for (const preset of PRESET_API_KEY_PROVIDERS) {
		assert.equal(modelIds.includes(preset.id), false, `${preset.id} hem picker kataloğunda hem preset listesinde`);
	}
	assert.ok(modelIds.includes("magpie"), "magpie picker kataloğunda yerel kurulum olarak bulunmalı");
});

test("picker Pi sağlayıcılarını, ortam ipuçlarını ve preset'leri tek listede birleştirir", async () => {
	const authPath = createAuthPath();
	const providers = await listApiKeyProviders(authPath);
	const ids = providers.map((provider) => provider.id);
	assert.equal(new Set(ids).size, ids.length, "picker'da yinelenen kayıt");

	for (const preset of PRESET_API_KEY_PROVIDERS) {
		const entry = providers.find((provider) => provider.id === preset.id);
		assert.ok(entry, `${preset.id} picker'da yok`);
		assert.equal(entry.envVar, preset.envVar);
	}

	// Pi'nin tanıdığı A grubu sağlayıcılar seçilebilir olmalı.
	for (const id of ["deepseek", "together", "fireworks", "nvidia", "baseten", "moonshotai", "google-vertex", "typesafe"]) {
		assert.ok(ids.includes(id), `${id} picker'da yok`);
	}
	// Doğrulanmış ortam ipuçları görünür, doğrulanmamışlar boş kalır (id ipucu olur).
	assert.equal(providers.find((provider) => provider.id === "deepseek")?.envVar, "DEEPSEEK_API_KEY");
	assert.equal(providers.find((provider) => provider.id === "qwen-token-plan")?.envVar, undefined);
	assert.ok(Object.keys(PI_PROVIDER_ENV_HINTS).length > 0);
});

test("preset yapılandırması models.json'a yazılır ve geri okunur", () => {
	const authPath = createAuthPath();
	const modelsJsonPath = getModelsJsonPath(authPath);
	const venice = PRESET_API_KEY_PROVIDERS.find((preset) => preset.id === "venice")!;
	const result = upsertProviderConfig(modelsJsonPath, venice.id, presetProviderConfig(venice, ["zai-org-glm-5", "kimi-k2-6"]));
	assert.equal(result.ok, true);

	const written = JSON.parse(readFileSync(modelsJsonPath, "utf8")) as {
		providers: Record<string, { baseUrl?: string; api?: string; authHeader?: boolean; models?: { id: string }[] }>;
	};
	const provider = written.providers.venice!;
	assert.equal(provider.baseUrl, "https://api.venice.ai/api/v1");
	assert.equal(provider.api, "openai-completions");
	assert.equal(provider.authHeader, true);
	assert.deepEqual(provider.models, [{ id: "zai-org-glm-5" }, { id: "kimi-k2-6" }]);

	const perplexity = PRESET_API_KEY_PROVIDERS.find((preset) => preset.id === "perplexity")!;
	const second = upsertProviderConfig(modelsJsonPath, perplexity.id, presetProviderConfig(perplexity, ["openai/gpt-5.6-sol"]));
	assert.equal(second.ok, true);
	const reread = JSON.parse(readFileSync(modelsJsonPath, "utf8")) as { providers: Record<string, { api?: string; baseUrl?: string }> };
	assert.equal(reread.providers.perplexity!.api, "openai-responses");
	assert.equal(reread.providers.perplexity!.baseUrl, "https://api.perplexity.ai/v1");
	assert.ok(reread.providers.venice, "önceki sağlayıcı korunmalı");
});
