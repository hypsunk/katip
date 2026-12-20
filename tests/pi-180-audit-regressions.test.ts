import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { Key } from "@earendil-works/pi-tui";

import {
	createOverlayInputComponent,
	createOverlayPickerComponent,
} from "../extensions/research-tools/ui/overlay-picker.js";
import {
	buildModelStatusSnapshotFromRecords,
	choosePreferredModelRecord,
	isProClassModelSpec,
} from "../src/model/catalog.js";
import { createModelRuntime } from "../src/model/registry.js";
import {
	canSkipModelRuntimeValidationFast,
	isProClassModelSpecFast,
} from "../src/pi/settings-fast.js";
import {
	getPiWebAccessStatus,
	PI_WEB_SEARCH_PROVIDERS,
	searchProviderKeyField,
	type PiWebSearchProvider,
} from "../src/pi/web-access.js";

const REPO_ROOT = resolve(import.meta.dirname, "..");

async function loadPiBuiltinModels(): Promise<Array<{ provider: string; id: string; name?: string }>> {
	const root = mkdtempSync(join(tmpdir(), "katip-pi180-catalog-"));
	try {
		const runtime = await createModelRuntime(join(root, "auth.json"));
		return runtime
			.getModels()
			.filter((model) => model.provider !== "magpie")
			.map((model) => ({ provider: model.provider, id: model.id, name: model.name }));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

test("google auto-recommendation prefers Gemini over deep-research-max-preview in Pi 1.8.0", async () => {
	const builtin = await loadPiBuiltinModels();
	const googleModels = builtin.filter((model) => model.provider === "google");
	assert.ok(googleModels.some((model) => model.id === "deep-research-max-preview-04-2026"));

	const snapshot = buildModelStatusSnapshotFromRecords(googleModels, googleModels, undefined);
	assert.ok(snapshot.recommended?.startsWith("google/gemini-"), `got ${snapshot.recommended}`);
	assert.notEqual(snapshot.recommended, "google/deep-research-max-preview-04-2026");

	// Even without Gemini 4, Gemini 3.8 Flash and gemini-flash-latest must beat deep-research previews.
	const flashSubset = [
		{ provider: "google", id: "deep-research-max-preview-04-2026" },
		{ provider: "google", id: "deep-research-preview-04-2026" },
		{ provider: "google", id: "gemini-3.8-flash" },
	];
	assert.equal(
		buildModelStatusSnapshotFromRecords(flashSubset, flashSubset, undefined).recommended,
		"google/gemini-3.8-flash",
	);

	const latestSubset = [
		{ provider: "google", id: "deep-research-max-preview-04-2026" },
		{ provider: "google", id: "gemini-flash-latest" },
	];
	assert.equal(
		buildModelStatusSnapshotFromRecords(latestSubset, latestSubset, undefined).recommended,
		"google/gemini-flash-latest",
	);

	// google-vertex should also prefer Gemini 4 over alphabetical gemini-3-flash-preview.
	const vertexModels = builtin.filter((model) => model.provider === "google-vertex");
	const vertexSnap = buildModelStatusSnapshotFromRecords(vertexModels, vertexModels, undefined);
	assert.ok(vertexSnap.recommended?.startsWith("google-vertex/gemini-4-"), `got ${vertexSnap.recommended}`);
});

test("isProClassModelSpec allows Pi 1.8.0 open-weight Pro models, keeps frontier Pro blocked, and stays in sync with settings-fast", async () => {
	const allowedOpenWeight = [
		"kimi-coding/k3.1-pro",
		"kimi-coding/k3.1-pro-highspeed",
		"moonshotai/kimi-k3.1-pro",
		"moonshotai-cn/kimi-k3.1-pro",
		"opencode/kimi-k3.1-pro",
		"opencode-go/kimi-k3.1-pro",
		"openrouter/moonshotai/kimi-k3.1-pro",
		"openrouter/moonshotai/kimi-k3.1-pro:batch",
		"huggingface/moonshotai/Kimi-K3.1-Pro",
		"together/moonshotai/Kimi-K3.1-Pro",
		"baseten/moonshotai/Kimi-K3.1-Pro",
		"nvidia/moonshotai/kimi-k3.1-pro",
		"radius/kimi-k3.1-pro",
		"vercel-ai-gateway/moonshotai/kimi-k3.1-pro",
		"fireworks/accounts/fireworks/models/kimi-k3p1-pro",
		"fireworks/accounts/fireworks/routers/kimi-k3p1-pro-us",
		"fireworks/accounts/fireworks/routers/kimi-k3p1-pro-ultrafast",
		"evren/mimo-v2.6-pro",
		"opencode-go/mimo-v2.6-pro",
		"xiaomi/mimo-v2.6-pro",
		"xiaomi/mimo-v2.6-pro-ultraspeed",
		"xiaomi-token-plan-ams/mimo-v2.6-pro",
		"xiaomi-token-plan-cn/mimo-v2.6-pro",
		"xiaomi-token-plan-sgp/mimo-v2.6-pro",
		"openrouter/xiaomi/mimo-v2.6-pro",
		"vercel-ai-gateway/xiaomi/mimo-v2.6-pro",
		"huggingface/XiaomiMiMo/MiMo-V2.6-Pro-RL",
		"deepseek/deepseek-v4-pro",
		"baseten/deepseek-ai/DeepSeek-V4-Pro-0813",
		"huggingface/deepseek-ai/DeepSeek-V4-Pro-0813",
		"openrouter/deepseek/deepseek-v4-pro-0813",
		"vercel-ai-gateway/deepseek/deepseek-v4-pro-0813",
		"qwen-token-plan/deepseek-v4-pro-0813",
		"qwen-token-plan-individual-cn/deepseek-v4-pro-0813",
	];
	for (const spec of allowedOpenWeight) {
		assert.equal(isProClassModelSpec(spec), false, `catalog should allow ${spec}`);
		assert.equal(isProClassModelSpecFast(spec), false, `settings-fast should allow ${spec}`);
	}

	const blockedFrontierPro = [
		"google/gemini-2.5-pro",
		"google/gemini-3.1-pro",
		"google/gemini-3.1-pro-preview",
		"google/gemini-pro-latest",
		"openai/o1-pro",
		"openai/o3-pro",
		"openai/gpt-5-pro",
		"openai/gpt-5.2-pro",
		"openai/gpt-5.4-pro",
		"openai/gpt-5.5-pro",
		"openrouter/openai/gpt-6-astra-pro",
		"vendor/not-deepseek-v4-pro",
		"evren/unknown-pro",
		"test-pro-provider/deepseek-v4-pro",
		"vendor/pro-tier/deepseek-v4-pro",
	];
	for (const spec of blockedFrontierPro) {
		assert.equal(isProClassModelSpec(spec), true, `catalog should block ${spec}`);
		assert.equal(isProClassModelSpecFast(spec), true, `settings-fast should block ${spec}`);
	}

	// Thinking suffixes (:off/:minimal/:low/:medium/:high/:xhigh/:max) must preserve allowlist and blocklist verdicts.
	for (const suffix of [":off", ":minimal", ":low", ":medium", ":high", ":xhigh", ":max", ":HIGH"]) {
		for (const spec of ["opencode/kimi-k3.1-pro", "openrouter/moonshotai/kimi-k3.1-pro:batch", "deepseek-v4-pro"]) {
			assert.equal(isProClassModelSpec(`${spec}${suffix}`), false, `catalog should allow ${spec}${suffix}`);
			assert.equal(isProClassModelSpecFast(`${spec}${suffix}`), false, `settings-fast should allow ${spec}${suffix}`);
		}
		for (const spec of ["google/gemini-3.1-pro", "openai/o1-pro", "test-pro-provider/deepseek-v4-pro"]) {
			assert.equal(isProClassModelSpec(`${spec}${suffix}`), true, `catalog should block ${spec}${suffix}`);
			assert.equal(isProClassModelSpecFast(`${spec}${suffix}`), true, `settings-fast should block ${spec}${suffix}`);
		}
	}
	assert.equal(isProClassModelSpec("opencode/kimi-k3.1-pro:pro"), true);
	assert.equal(isProClassModelSpecFast("opencode/kimi-k3.1-pro:pro"), true);

	// Dead hardcoded Fireworks DeepSeek ID must no longer be pinned in source.
	for (const relPath of ["src/model/catalog.ts", "src/pi/settings-fast.ts"]) {
		const source = readFileSync(resolve(REPO_ROOT, relPath), "utf8");
		assert.equal(source.includes("accounts/fireworks/models/deepseek-v4-pro"), false, relPath);
	}

	// Full Pi 1.8.0 catalog parity between catalog.ts and settings-fast.ts.
	const builtin = await loadPiBuiltinModels();
	assert.ok(builtin.length > 1000);
	for (const model of builtin) {
		const spec = `${model.provider}/${model.id}`;
		assert.equal(
			isProClassModelSpec(spec),
			isProClassModelSpecFast(spec),
			`Pro classification drift on ${spec}`,
		);
	}
});

test("Pi 1.8.0 provider recommendations avoid oldest alphabetical fallbacks and label all built-in providers", async () => {
	const builtin = await loadPiBuiltinModels();
	const recommendFor = (provider: string): string | undefined => {
		const models = builtin.filter((model) => model.provider === provider);
		return buildModelStatusSnapshotFromRecords(models, models, undefined).recommended;
	};

	assert.equal(recommendFor("minimax-cn"), "minimax-cn/MiniMax-M3");
	assert.equal(recommendFor("zai"), "zai/glm-5.4");
	assert.equal(recommendFor("zai-coding-cn"), "zai-coding-cn/glm-5.4");
	assert.equal(recommendFor("xai"), "xai/grok-4.7");
	assert.equal(recommendFor("moonshotai"), "moonshotai/kimi-k3");
	assert.equal(recommendFor("moonshotai-cn"), "moonshotai-cn/kimi-k3");
	assert.equal(recommendFor("opencode-go"), "opencode-go/kimi-k3");

	// Without kimi-k3, kimi-k3.1-pro beats older kimi-k2.6.
	const moonshotWithoutK3 = builtin.filter(
		(model) => model.provider === "moonshotai" && model.id !== "kimi-k3",
	);
	assert.equal(
		buildModelStatusSnapshotFromRecords(moonshotWithoutK3, moonshotWithoutK3, undefined).recommended,
		"moonshotai/kimi-k3.1-pro",
	);

	// Every Pi 1.8.0 built-in provider must have a human-friendly label in PROVIDER_LABELS.
	const fullSnapshot = buildModelStatusSnapshotFromRecords(builtin, [], undefined);
	assert.ok(fullSnapshot.providers.length >= 42);
	const unlabeled = fullSnapshot.providers.filter((provider) => provider.label === provider.id);
	assert.deepEqual(
		unlabeled.map((provider) => provider.id),
		[],
		`unlabeled built-in providers: ${unlabeled.map((p) => p.id).join(", ")}`,
	);
});

test("openAiGptQualityRank ranks sol ahead of astra and excludes gpt-*-cyber from auto-selection", () => {
	const noTerraModels = [
		{ provider: "openai", id: "gpt-6-cyber" },
		{ provider: "openai", id: "gpt-5.6-cyber" },
		{ provider: "openai", id: "gpt-6.2-astra" },
		{ provider: "openai", id: "gpt-6.2-astra-healthcare" },
		{ provider: "openai", id: "gpt-6.2-sol-healthcare" },
		{ provider: "openai", id: "gpt-6.2-sol" },
	];
	const chosen = choosePreferredModelRecord(noTerraModels);
	assert.equal(chosen && `${chosen.provider}/${chosen.id}`, "openai/gpt-6.2-sol");

	const snapshot = buildModelStatusSnapshotFromRecords(noTerraModels, noTerraModels, undefined);
	assert.equal(snapshot.recommended, "openai/gpt-6.2-sol");
	assert.ok(snapshot.availableModels.indexOf("openai/gpt-6.2-sol") < snapshot.availableModels.indexOf("openai/gpt-6.2-astra"));
	assert.ok(snapshot.availableModels.indexOf("openai/gpt-6.2-astra") < snapshot.availableModels.indexOf("openai/gpt-6-cyber"));

	// Cyber tiers stay explicitly selectable in availableModels, but are never auto-recommended.
	const cyberOnly = [
		{ provider: "openai", id: "gpt-6-cyber" },
		{ provider: "openai", id: "gpt-5.6-cyber" },
	];
	assert.equal(choosePreferredModelRecord(cyberOnly), undefined);
	const cyberSnap = buildModelStatusSnapshotFromRecords(cyberOnly, cyberOnly, undefined);
	assert.equal(cyberSnap.recommended, undefined);
	assert.deepEqual(cyberSnap.availableModels, ["openai/gpt-6-cyber", "openai/gpt-5.6-cyber"]);
});

test("PI_WEB_SEARCH_PROVIDERS matches pi-web-access gemini-search.ts SEARCH_PROVIDERS and supports all 8 new providers", () => {
	const pkgDir = resolve(REPO_ROOT, "node_modules", "pi-web-access");
	const geminiSearchSrc = readFileSync(resolve(pkgDir, "gemini-search.ts"), "utf8");
	const resolvedMatch = geminiSearchSrc.match(/export const RESOLVED_SEARCH_PROVIDERS = (\[[^\]]+\]) as const;/);
	assert.ok(resolvedMatch, "RESOLVED_SEARCH_PROVIDERS not found in pi-web-access/gemini-search.ts");
	const resolvedProviders = JSON.parse(resolvedMatch[1]!) as string[];
	const expectedProviders = ["auto", "all", ...resolvedProviders];

	assert.deepEqual([...PI_WEB_SEARCH_PROVIDERS], expectedProviders);

	const newProviders: Array<{ id: PiWebSearchProvider; file: string; keyField: string }> = [
		{ id: "cloudflare", file: "cloudflare-search.ts", keyField: "cloudflareApiKey" },
		{ id: "searchapi", file: "searchapi.ts", keyField: "searchapiApiKey" },
		{ id: "outcrawl", file: "outcrawl.ts", keyField: "outcrawlApiKey" },
		{ id: "sofya", file: "sofya.ts", keyField: "sofyaApiKey" },
		{ id: "cloro", file: "cloro.ts", keyField: "cloroApiKey" },
		{ id: "autom", file: "autom.ts", keyField: "automApiKey" },
		{ id: "specstream", file: "specstream.ts", keyField: "specstreamApiKey" },
		{ id: "tabstack", file: "tabstack.ts", keyField: "tabstackApiKey" },
	];

	for (const entry of newProviders) {
		assert.equal(searchProviderKeyField(entry.id), entry.keyField);
		const providerSrc = readFileSync(resolve(pkgDir, entry.file), "utf8");
		assert.ok(providerSrc.includes(entry.keyField), `${entry.file} missing ${entry.keyField}`);

		const status = getPiWebAccessStatus(
			{
				provider: entry.id,
				searchProvider: entry.id,
				[entry.keyField]: "test-key",
			},
			"/tmp/web-search.json",
		);
		assert.equal(status.searchProvider, entry.id);
		assert.equal(status.requestProvider, entry.id);
		assert.deepEqual(status.configuredKeys, [entry.id]);
	}
});

test("settings-fast KNOWN_BUILTIN_MODEL_PROVIDERS covers qwen-token-plan-individual-cn and every Pi 1.8.0 built-in provider", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "katip-fast-providers-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	const stateDir = join(root, ".state");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(stateDir, { recursive: true });
	writeFileSync(join(stateDir, "setup.json"), JSON.stringify({ completed: true }), "utf8");
	const authPath = join(agentDir, "auth.json");

	// Direct regression check for qwen-token-plan-individual-cn + deepseek-v4-pro-0813.
	writeFileSync(
		authPath,
		JSON.stringify({ "qwen-token-plan-individual-cn": { type: "api_key", key: "qwen-test-key" } }),
		"utf8",
	);
	assert.equal(
		canSkipModelRuntimeValidationFast("qwen-token-plan-individual-cn/deepseek-v4-pro-0813", authPath, {}),
		true,
	);

	// Contract check: every built-in Pi 1.8.0 provider with a non-Pro model hits the fast path.
	const builtin = await loadPiBuiltinModels();
	const nonProByProvider = new Map<string, string>();
	for (const model of builtin) {
		const spec = `${model.provider}/${model.id}`;
		if (!nonProByProvider.has(model.provider) && !isProClassModelSpec(spec)) {
			nonProByProvider.set(model.provider, spec);
		}
	}
	assert.ok(nonProByProvider.size >= 42);
	const allAuth = Object.fromEntries(
		[...nonProByProvider.keys()].map((provider) => [provider, { type: "api_key", key: `key-${provider}` }]),
	);
	writeFileSync(authPath, JSON.stringify(allAuth), "utf8");
	for (const [provider, spec] of nonProByProvider) {
		assert.equal(
			canSkipModelRuntimeValidationFast(spec, authPath, {}),
			true,
			`built-in provider ${provider} (${spec}) missed settings-fast KNOWN_BUILTIN_MODEL_PROVIDERS`,
		);
	}
});

test("overlay-picker and overlay-input invalidate render cache when focused changes", () => {
	const fakeTui = { requestRender: () => undefined, terminal: { rows: 24, columns: 80 } } as any;
	const mockTheme = {
		fg: (_color: string, text: string) => text,
		bg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	} as any;
	const keybindings = {
		matches: (data: string, action: string) => action === "tui.select.cancel" && data === Key.escape,
	} as any;

	const picker = createOverlayPickerComponent(
		{
			title: "Test Picker",
			items: [{ value: "a", label: "Alpha", category: "Cat" }],
		},
		fakeTui,
		mockTheme,
		keybindings,
		() => undefined,
	);
	let pickerInvalidations = 0;
	const origPickerInvalidate = picker.invalidate.bind(picker);
	picker.invalidate = () => {
		pickerInvalidations += 1;
		origPickerInvalidate();
	};

	const pUnfocused1 = picker.render(60);
	assert.equal(picker.render(60), pUnfocused1);
	picker.focused = false;
	assert.equal(pickerInvalidations, 0, "no-op focused=false should not invalidate");
	picker.focused = true;
	assert.equal(pickerInvalidations, 1);
	const pFocused = picker.render(60);
	assert.notEqual(pFocused, pUnfocused1, "focus change must rebuild cached picker lines");
	picker.focused = true;
	assert.equal(pickerInvalidations, 1, "no-op focused=true should not invalidate");
	picker.focused = false;
	assert.equal(pickerInvalidations, 2);
	assert.notEqual(picker.render(60), pFocused);

	const inputComp = createOverlayInputComponent(
		{ title: "Test Input", placeholder: "Yazın" },
		fakeTui,
		mockTheme,
		keybindings,
		() => undefined,
	);
	let inputInvalidations = 0;
	const origInputInvalidate = inputComp.invalidate.bind(inputComp);
	inputComp.invalidate = () => {
		inputInvalidations += 1;
		origInputInvalidate();
	};

	const iUnfocused1 = inputComp.render(60);
	assert.equal(inputComp.render(60), iUnfocused1);
	inputComp.focused = false;
	assert.equal(inputInvalidations, 0);
	inputComp.focused = true;
	assert.equal(inputInvalidations, 1);
	const iFocused = inputComp.render(60);
	assert.notEqual(iFocused, iUnfocused1, "focus change must rebuild cached input lines");
	inputComp.focused = true;
	assert.equal(inputInvalidations, 1);
	inputComp.focused = false;
	assert.equal(inputInvalidations, 2);
	assert.notEqual(inputComp.render(60), iFocused);
});
