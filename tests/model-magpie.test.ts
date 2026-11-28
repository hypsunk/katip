import assert from "node:assert/strict";
import test from "node:test";

import { choosePreferredModelRecord } from "../src/model/catalog.js";
import { listApiKeyProviders } from "../src/model/commands.js";
import { MAGPIE_DEFAULT_MODEL_ID, MAGPIE_FALLBACK_MODELS, magpieBaseUrl, magpieModelConfigs, MAGPIE_DEFAULT_BASE_URL } from "../src/model/magpie.js";
import { registerMagpieProvider } from "../extensions/research-tools/providers/magpie.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const gatewayPayload = {
	data: [
		{
			id: "zcode/GLM-5.3-Flash",
			display_name: "GLM 5.3 Flash",
			context_window: 1_000_000,
			context_length: 1_000_000,
			max_output_tokens: 128_000,
			reasoning: true,
			modalities: { input: ["text", "image", "video"] },
			pricing: { prompt: "0.00000011952", completion: "0.00000041831", input_cache_read: "0.00000003436" },
		},
		{ id: "", display_name: "boş kimlik" },
		{ id: "group/glm", modalities: { input: ["text"] } },
	],
};

test("magpie kataloğu thinking, maliyet ve bağlam alanlarına çevrilir", () => {
	const models = magpieModelConfigs(gatewayPayload);
	assert.deepEqual(
		models.map((model) => model.id),
		["zcode/GLM-5.3-Flash", "group/glm"],
	);

	const [glm, group] = models;
	assert.equal(glm!.name, "GLM 5.3 Flash");
	assert.equal(glm!.reasoning, true);
	assert.deepEqual(glm!.input, ["text", "image"]);
	assert.equal(glm!.contextWindow, 1_000_000);
	assert.equal(glm!.maxTokens, 128_000);
	assert.deepEqual(glm!.compat, { thinkingFormat: "openai" });
	// Per-token gateway fiyatı milyon token başına çevrilir.
	assert.ok(Math.abs(glm!.cost.input - 0.11952) < 1e-9);
	assert.ok(Math.abs(glm!.cost.output - 0.41831) < 1e-9);
	assert.ok(Math.abs(glm!.cost.cacheRead - 0.03436) < 1e-9);

	assert.equal(group!.reasoning, true);
	assert.deepEqual(group!.input, ["text"]);
	assert.equal(group!.maxTokens, 128_000);
	assert.deepEqual(magpieModelConfigs({ data: "bozuk" }), []);
	assert.deepEqual(magpieModelConfigs(null), []);
});

test("magpie picker'da yerel kurulum olarak görünür ve adres ortamla değişebilir", async () => {
	const authPath = join(mkdtempSync(join(tmpdir(), "katip-magpie-")), "auth.json");
	const providers = await listApiKeyProviders(authPath);
	const entries = providers.filter((provider) => provider.id === "magpie");
	assert.equal(entries.length, 1, "magpie picker'da bir kez görünmeli");
	assert.equal(entries[0]!.envVar, "MAGPIE_API_KEY");

	assert.equal(magpieBaseUrl({}), MAGPIE_DEFAULT_BASE_URL);
	assert.equal(magpieBaseUrl({ MAGPIE_BASE_URL: "http://127.0.0.1:9999/v1" }), "http://127.0.0.1:9999/v1");
});

test("magpie uzantısı sağlayıcıyı thinking ile kaydeder ve çevrimdışı katalogda yedeğe döner", async () => {
	const registrations: Array<{ id: string; config: Record<string, unknown> }> = [];
	const pi = {
		registerProvider(id: string, config: Record<string, unknown>) {
			registrations.push({ id, config });
		},
	} as unknown as Parameters<typeof registerMagpieProvider>[0];

	registerMagpieProvider(pi);
	assert.equal(registrations.length, 1);
	const [registration] = registrations;
	const config = registration!.config;
	assert.equal(registration!.id, "magpie");
	assert.equal(config.baseUrl, magpieBaseUrl());
	assert.equal(config.api, "openai-completions");
	assert.equal(config.authHeader, true);
	assert.equal(config.apiKey, "magpie");
	const models = config.models as Array<{ reasoning?: boolean; compat?: { thinkingFormat?: string } }>;
	assert.ok(models.length > 0);
	for (const model of models) {
		assert.equal(model.reasoning, true);
		assert.equal(model.compat?.thinkingFormat, "openai");
	}

	// Ağ geçidi kapalıyken refreshModels yedeğe düşer.
	const original = process.env.MAGPIE_BASE_URL;
	process.env.MAGPIE_BASE_URL = "http://127.0.0.1:1/v1";
	try {
		const refresh = registration!.config.refreshModels as (context: { signal: AbortSignal }) => Promise<unknown[]>;
		const models = await refresh({ signal: AbortSignal.timeout(2000) });
		assert.equal(models.length, MAGPIE_FALLBACK_MODELS.length);
	} finally {
		if (original === undefined) delete process.env.MAGPIE_BASE_URL;
		else process.env.MAGPIE_BASE_URL = original;
	}
});

test("magpie varsayılan modeli mistral/deepseek-v4-1-flash-1017 olarak önceliklendirilir", () => {
	assert.equal(MAGPIE_FALLBACK_MODELS[0]?.id, MAGPIE_DEFAULT_MODEL_ID);
	assert.equal(MAGPIE_DEFAULT_MODEL_ID, "mistral/deepseek-v4-1-flash-1017");

	const chosen = choosePreferredModelRecord([
		{ provider: "evren", id: "deepseek-v4.1-flash" },
		{ provider: "magpie", id: "codex/gpt-6.1-sol" },
		{ provider: "magpie", id: "opencode-go/deepseek-v4.1-flash" },
		{ provider: "magpie", id: "zcode/GLM-5.3-Flash" },
		{ provider: "magpie", id: "group/glm" },
		{ provider: "magpie", id: "mistral/deepseek-v4-1-flash-1017" },
	]);
	assert.deepEqual(chosen, { provider: "magpie", id: "mistral/deepseek-v4-1-flash-1017" });
});
