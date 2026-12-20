import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import { EVREN_BASE_URL, fetchEvrenModels, refreshEvrenCapabilities } from "../src/model/evren.js";
import { upsertProviderConfig } from "../src/model/models-json.js";
import { createModelRuntime } from "../src/model/registry.js";

const originalFetch = globalThis.fetch;
const apiKey = "sk-evren-test-secret";

const catalog = {
	object: "list",
	data: [
		{ id: "evren-chat", task: "chat", context_length: 131072, default_max_output_tokens: 8192 },
		{ id: "evren-vision", task: "vision_chat", context_length: 65536, default_max_output_tokens: 4096 },
		{ id: "openai-compatible-chat", context_length: 32768, default_max_output_tokens: 2048 },
		{ id: "embedding-only", task: "embedding", context_length: 8192 },
		{ id: "ocr-only", task: "ocr" },
		{ id: "reranker-only", task: "rerank" },
		{ id: "image-generation-only", task: "image_generation" },
	],
};

afterEach(() => {
	globalThis.fetch = originalFetch;
});

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

test("Evren fetches the chat catalog with a Bearer header, never a key in the URL", async () => {
	let requests = 0;
	globalThis.fetch = async (input, init) => {
		requests += 1;
		const request = new Request(input, init);
		assert.equal(request.url, "https://evren-llmapi.ssyz.org.tr/v1/models");
		assert.equal(request.method, "GET");
		assert.equal(request.headers.get("authorization"), `Bearer ${apiKey}`);
		assert.equal(request.url.includes(apiKey), false);
		assert.equal(new URL(request.url).search, "");
		assert.ok(init?.signal instanceof AbortSignal, "catalog requests must have a timeout/cancellation signal");
		return jsonResponse(catalog);
	};

	assert.equal(EVREN_BASE_URL, "https://evren-llmapi.ssyz.org.tr/v1");
	const models = await fetchEvrenModels(apiKey);

	assert.equal(requests, 1);
	assert.deepEqual(models.map((model) => model.id).sort(), ["evren-chat", "evren-vision", "openai-compatible-chat"]);
	const chat = models.find((model) => model.id === "evren-chat");
	const vision = models.find((model) => model.id === "evren-vision");
	const compatible = models.find((model) => model.id === "openai-compatible-chat");
	assert.ok(chat);
	assert.ok(vision);
	assert.ok(compatible);
	assert.deepEqual(chat.input, ["text"]);
	assert.equal(chat.contextWindow, 131072);
	assert.equal(chat.maxTokens, 8192);
	assert.deepEqual(vision.input, ["text", "image"]);
	assert.equal(vision.contextWindow, 65536);
	assert.equal(vision.maxTokens, 4096);
	assert.deepEqual(compatible.input, ["text"]);
	assert.equal(compatible.contextWindow, 32768);
	assert.equal(compatible.maxTokens, 2048);
});

test("Evren rejects unauthorized catalog requests instead of returning fallback models", async () => {
	globalThis.fetch = async () => jsonResponse({ error: { message: "Unauthorized" } }, 401);

	await assert.rejects(fetchEvrenModels(apiKey), /401|unauthorized/i);
});

test("Evren rejects invalid JSON instead of returning fallback models", async () => {
	globalThis.fetch = async () => new Response("<html>not a model catalog</html>", { status: 200 });

	await assert.rejects(fetchEvrenModels(apiKey));
});

for (const [description, body] of [
	["null response", null],
	["missing data", {}],
	["non-array data", { data: { id: "not-a-list" } }],
	["entries without model ids", { data: [null, {}, { task: "chat", id: "" }, { task: "chat", id: 123 }] }],
	["empty catalog", { data: [] }],
	["catalog containing only embedding and OCR models", { data: [{ id: "embed", task: "embedding" }, { id: "ocr", task: "ocr" }] }],
] as const) {
	test(`Evren rejects ${description} instead of inventing chat models`, async () => {
		globalThis.fetch = async () => jsonResponse(body);

		await assert.rejects(fetchEvrenModels(apiKey));
	});
}

test("Evren propagates a failed catalog request instead of returning fallback models", async () => {
	globalThis.fetch = async () => {
		throw new TypeError("catalog connection failed");
	};

	await assert.rejects(fetchEvrenModels(apiKey), (error: Error) => {
		assert.equal(error.message.includes(apiKey), false);
		return true;
	});
});

test("fetched Evren models load in Pi ModelRuntime with the key only in auth storage", async () => {
	const dir = mkdtempSync(join(tmpdir(), "katip-evren-"));
	const authPath = join(dir, "auth.json");
	const modelsPath = join(dir, "models.json");
	let requests = 0;
	globalThis.fetch = async (input, init) => {
		requests += 1;
		assert.equal(new Request(input, init).url, `${EVREN_BASE_URL}/models`);
		return jsonResponse(catalog);
	};

	try {
		const models = await fetchEvrenModels(apiKey);
		writeFileSync(authPath, JSON.stringify({ evren: { type: "api_key", key: apiKey } }) + "\n", "utf8");
		assert.deepEqual(upsertProviderConfig(modelsPath, "evren", {
			baseUrl: EVREN_BASE_URL,
			api: "openai-completions",
			authHeader: true,
			models,
		}), { ok: true });

		const savedModels = readFileSync(modelsPath, "utf8");
		assert.equal(savedModels.includes(apiKey), false);
		assert.equal(JSON.parse(savedModels).providers.evren.apiKey, undefined);
		const runtime = await createModelRuntime(authPath);
		assert.equal(runtime.getError(), undefined);
		assert.deepEqual(runtime.getModels("evren").map((model) => model.id).sort(), models.map((model) => model.id).sort());
		const vision = runtime.getModel("evren", "evren-vision");
		assert.ok(vision, "Pi must expose the fetched vision model as a usable chat model");
		assert.equal(vision.provider, "evren");
		assert.equal(vision.api, "openai-completions");
		assert.equal(vision.baseUrl, EVREN_BASE_URL);
		assert.deepEqual(vision.input, ["text", "image"]);
		assert.equal(vision.contextWindow, 65536);
		assert.equal(vision.maxTokens, 4096);
		assert.equal((await runtime.getAuth(vision))?.auth.apiKey, apiKey);
		assert.deepEqual((await runtime.getAvailable("evren")).map((model) => model.id).sort(), models.map((model) => model.id).sort());
		assert.equal(requests, 1, "loading the saved models must not fetch another catalog");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("refreshEvrenCapabilities merges under lock without clobbering concurrent upsertProviderConfig updates", async () => {
	const dir = mkdtempSync(join(tmpdir(), "katip-evren-race-"));
	const authPath = join(dir, "auth.json");
	const modelsPath = join(dir, "models.json");
	writeFileSync(authPath, JSON.stringify({ evren: { type: "api_key", key: apiKey } }) + "\n", "utf8");

	const makeCatalog = () => jsonResponse({
		object: "list",
		data: [{ id: "evren-chat", task: "chat", capabilities: { thinking: true, reasoning_effort: true } }],
	});
	const withPausedFetch = async (duringFetch: () => void) => {
		let markStarted!: () => void;
		let releaseFetch!: () => void;
		const started = new Promise<void>((resolve) => { markStarted = resolve; });
		const release = new Promise<void>((resolve) => { releaseFetch = resolve; });
		globalThis.fetch = async () => {
			markStarted();
			await release;
			return makeCatalog();
		};
		const pending = refreshEvrenCapabilities(authPath);
		await started;
		duringFetch();
		releaseFetch();
		return pending;
	};

	try {
		// Concurrent upsert adding another provider and headers preserves both updates.
		upsertProviderConfig(modelsPath, "evren", { baseUrl: EVREN_BASE_URL, api: "openai-completions", models: [{ id: "evren-chat" }] });
		const merged = await withPausedFetch(() => {
			assert.deepEqual(upsertProviderConfig(modelsPath, "custom", { baseUrl: "http://localhost:11434/v1" }), { ok: true });
			assert.deepEqual(upsertProviderConfig(modelsPath, "evren", { headers: { "x-test": "1" } }), { ok: true });
		});
		assert.equal(merged, true);
		let saved = JSON.parse(readFileSync(modelsPath, "utf8")) as any;
		assert.equal(saved.providers.custom.baseUrl, "http://localhost:11434/v1");
		assert.deepEqual(saved.providers.evren.headers, { "x-test": "1" });
		assert.equal(saved.providers.evren.models[0].reasoning, true);
		assert.deepEqual(saved.providers.evren.models[0].compat, { supportsReasoningEffort: true });

		// Concurrent upsert writing explicit capabilities wins over the in-flight fetch.
		upsertProviderConfig(modelsPath, "evren", { baseUrl: EVREN_BASE_URL, models: [{ id: "evren-chat" }] });
		const skippedExisting = await withPausedFetch(() => {
			assert.deepEqual(upsertProviderConfig(modelsPath, "evren", {
				models: [{ id: "evren-chat", reasoning: false, compat: { supportsReasoningEffort: false } } as { id: string }],
			}), { ok: true });
		});
		assert.equal(skippedExisting, false);
		saved = JSON.parse(readFileSync(modelsPath, "utf8")) as any;
		assert.equal(saved.providers.evren.models[0].reasoning, false);

		// Concurrent baseUrl change rejects applying Evren's catalog to another endpoint.
		upsertProviderConfig(modelsPath, "evren", { baseUrl: EVREN_BASE_URL, models: [{ id: "evren-chat" }] });
		const skippedBaseUrl = await withPausedFetch(() => {
			assert.deepEqual(upsertProviderConfig(modelsPath, "evren", { baseUrl: "https://other.example/v1" }), { ok: true });
		});
		assert.equal(skippedBaseUrl, false);
		saved = JSON.parse(readFileSync(modelsPath, "utf8")) as any;
		assert.equal("reasoning" in saved.providers.evren.models[0], false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
