import type { AuthPrompt } from "@earendil-works/pi-ai";
import { SettingsManager, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import { dirname } from "node:path";

import {
	promptAutocomplete,
	promptChoice,
	promptSecret,
	promptSelect,
	promptText,
	SetupCancelledError,
	validateApiKeyInput,
	type PromptSelectOption,
} from "../setup/prompts.js";
import { printInfo, printSection, printSuccess, printWarning } from "../ui/terminal-core.js";
import {
	buildModelStatusSnapshotFromRecords,
	choosePreferredModelRecord,
	getAvailableModelRecords,
	getModelRecordsPair,
	getModelRecordsPairFromRuntime,
	isProClassModelSpec,
	type ModelStatusSnapshot,
} from "./catalog.js";
import {
	MODEL_API_KEY_PROVIDERS,
	PI_PROVIDER_ENV_HINTS,
	PRESET_API_KEY_PROVIDERS,
	presetProviderConfig,
	type ApiKeyProviderInfo,
	type PresetApiKeyProviderInfo,
} from "./api-key-providers.js";
import {
	isLocalModelProvider,
	normalizeModelIds,
	normalizeProviderId,
	promptCustomProviderSetup,
	promptLiteLlmProviderSetup,
	promptLmStudioProviderSetup,
	verifyCustomProvider,
} from "./custom-provider-setup.js";
import {
	describeOAuthLoginFailure,
	getOrCreateDeviceId,
	refreshProviderModels,
	terminalAuthInteraction,
} from "./terminal-auth.js";
import { createModelRuntime, getModelsJsonPath } from "./registry.js";
import { upsertProviderBaseUrl, upsertProviderConfig } from "./models-json.js";
import { EVREN_BASE_URL, fetchEvrenModels, type EvrenModel } from "./evren.js";
import { fetchMagpieCatalog, magpieBaseUrl, MAGPIE_PROVIDER_ID } from "./magpie.js";

export { isLocalModelProvider } from "./custom-provider-setup.js";
export { describeOAuthLoginFailure, getOrCreateDeviceId } from "./terminal-auth.js";

async function collectModelStatus(settingsPath: string, authPath: string): Promise<ModelStatusSnapshot> {
	const { supported, authenticated } = await getModelRecordsPair(authPath);
	return buildModelStatusSnapshotFromRecords(supported, authenticated, getCurrentModelSpec(settingsPath));
}

type OAuthProviderInfo = {
	id: string;
	name?: string;
	usesCallbackServer?: boolean;
};

async function getOAuthProviders(authPath: string, existingRuntime?: ModelRuntime): Promise<OAuthProviderInfo[]> {
	const modelRuntime = existingRuntime ?? (await createModelRuntime(authPath));
	return modelRuntime
		.getProviders()
		.filter((provider) => Boolean(provider.auth.oauth))
		.map((provider) => ({
			id: provider.id,
			name: provider.auth.oauth?.name ?? provider.name,
		}));
}

async function resolveOAuthProvider(authPath: string, input: string, existingRuntime?: ModelRuntime): Promise<OAuthProviderInfo | undefined> {
	const normalizedInput = input.trim().toLowerCase();
	if (!normalizedInput) {
		return undefined;
	}
	return (await getOAuthProviders(authPath, existingRuntime)).find((provider) => provider.id.toLowerCase() === normalizedInput);
}

async function selectOAuthProvider(authPath: string, action: "login" | "logout", existingRuntime?: ModelRuntime): Promise<OAuthProviderInfo | undefined> {
	const providers = await getOAuthProviders(authPath, existingRuntime);
	if (providers.length === 0) {
		printWarning("Kullanılabilir Pi OAuth model sağlayıcısı yok.");
		return undefined;
	}
	if (providers.length === 1) {
		return providers[0];
	}

	const selection = await promptSelect<OAuthProviderInfo | "cancel">(
		`${action === "login" ? "Oturum açmak" : "Oturumu kapatmak"} için bir OAuth sağlayıcısı seçin:`,
		[
			...providers.map((provider) => ({
				value: provider,
				label: provider.name ?? provider.id,
				hint: provider.id,
			})),
			{ value: "cancel", label: "İptal" },
		],
		providers[0],
	);
	if (selection === "cancel") {
		return undefined;
	}
	return selection;
}

// Endpoints Pi has no API-key sign-in for: KATIP writes their models.json entry.
export const LOCAL_API_KEY_SETUPS: ApiKeyProviderInfo[] = MODEL_API_KEY_PROVIDERS.filter((provider) =>
	["evren", "lm-studio", "litellm", "magpie", "__custom__"].includes(provider.id),
);

// Every provider Pi can sign in to with an API key (its own list, labels and
// prompts), plus KATIP's local/custom endpoint setups and its documented preset
// endpoints (models.json providers Pi does not know).
export async function listApiKeyProviders(authPath: string, existingRuntime?: ModelRuntime): Promise<ApiKeyProviderInfo[]> {
	const envVars = new Map<string, string | undefined>([
		...MODEL_API_KEY_PROVIDERS.map((provider) => [provider.id, provider.envVar] as [string, string | undefined]),
		...Object.entries(PI_PROVIDER_ENV_HINTS),
	]);
	const modelRuntime = existingRuntime ?? (await createModelRuntime(authPath));
	const piProviders = modelRuntime
		.getProviders()
		.filter((provider) => provider.auth.apiKey)
		.map((provider) => ({ id: provider.id, label: provider.name, envVar: envVars.get(provider.id) }))
		.sort((left, right) => left.label.localeCompare(right.label));
	const known = new Set(piProviders.map((provider) => provider.id));
	const presets: ApiKeyProviderInfo[] = PRESET_API_KEY_PROVIDERS.filter((preset) => !known.has(preset.id)).map((preset) => ({
		id: preset.id,
		label: preset.label,
		envVar: preset.envVar,
	}));
	return [
		...piProviders.filter((provider) => !LOCAL_API_KEY_SETUPS.some((setup) => setup.id === provider.id)),
		...LOCAL_API_KEY_SETUPS,
		...presets,
	];
}

async function resolveApiKeyProvider(authPath: string, input: string, existingRuntime?: ModelRuntime): Promise<ApiKeyProviderInfo | undefined> {
	const normalizedInput = normalizeProviderId(input);
	if (!normalizedInput) {
		return undefined;
	}
	return (await listApiKeyProviders(authPath, existingRuntime)).find((provider) => provider.id === normalizedInput);
}

export async function resolveModelProviderForCommand(
	authPath: string,
	input: string,
	existingRuntime?: ModelRuntime,
): Promise<{ kind: "oauth" | "api-key"; id: string } | undefined> {
	const modelRuntime = existingRuntime ?? (await createModelRuntime(authPath));
	const oauthProvider = await resolveOAuthProvider(authPath, input, modelRuntime);
	if (oauthProvider) {
		return { kind: "oauth", id: oauthProvider.id };
	}

	const apiKeyProvider = await resolveApiKeyProvider(authPath, input, modelRuntime);
	if (apiKeyProvider) {
		return { kind: "api-key", id: apiKeyProvider.id };
	}

	return undefined;
}

function apiKeyProviderHint(provider: ApiKeyProviderInfo): string {
	if (provider.id === "__custom__") {
		return "Ollama, vLLM, LM Studio, vekil sunucular";
	}
	if (provider.id === "lm-studio") {
		return "http://localhost:1234/v1";
	}
	if (provider.id === "litellm") {
		return "http://localhost:4000/v1";
	}
	return provider.envVar ?? provider.id;
}

async function selectApiKeyProvider(authPath: string): Promise<ApiKeyProviderInfo | undefined> {
	const providers = await listApiKeyProviders(authPath);
	const options: PromptSelectOption<ApiKeyProviderInfo | "cancel">[] = providers.map((provider) => ({
		value: provider,
		label: provider.label,
		hint: apiKeyProviderHint(provider),
	}));
	options.push({ value: "cancel", label: "İptal" });

	const defaultProvider = providers.find((provider) => provider.id === "openai") ?? providers[0];
	const selection = await promptSelect("API anahtarıyla kullanılacak sağlayıcıyı seçin:", options, defaultProvider);
	if (selection === "cancel") {
		return undefined;
	}
	return selection;
}

async function maybeSetRecommendedDefaultModel(settingsPath: string | undefined, authPath: string): Promise<void> {
	if (!settingsPath) {
		return;
	}

	const currentSpec = getCurrentModelSpec(settingsPath);
	const available = await getAvailableModelRecords(authPath);
	const currentValid = currentSpec ? available.some((m) => `${m.provider}/${m.id}` === currentSpec) : false;

	if ((!currentSpec || !currentValid) && available.length > 0) {
		const preferred = choosePreferredModelRecord(available);
		if (preferred) {
			await writeDefaultModelSpec(settingsPath, `${preferred.provider}/${preferred.id}`);
		}
	}
}

async function configureEvrenProvider(authPath: string, settingsPath?: string): Promise<boolean> {
	printSection("Evren");
	const key = await promptSecret("Evren API anahtarı", undefined, (value) =>
		validateApiKeyInput(value) ?? (value ? undefined : "API anahtarı gereklidir."),
	);
	if (!key) throw new SetupCancelledError("API anahtarı girilmedi");
	let models: EvrenModel[];
	try {
		models = await fetchEvrenModels(key);
	} catch (error) {
		printWarning(error instanceof Error ? error.message : "Evren modelleri alınamadı.");
		return false;
	}
	const selected = await promptSelect(
		"Evren araştırma modelini seçin:",
		models.map((model) => ({ value: model.id, label: model.id })),
		models[0]!.id,
	);
	const saved = upsertProviderConfig(getModelsJsonPath(authPath), "evren", {
		baseUrl: EVREN_BASE_URL,
		api: "openai-completions",
		authHeader: true,
		models,
	});
	if (!saved.ok) {
		printWarning(saved.error);
		return false;
	}
	const runtime = await createModelRuntime(authPath);
	await runtime.login("evren", "api_key", {
		...terminalAuthInteraction("Evren", new AbortController().signal),
		prompt: async () => key,
	});
	if (settingsPath) await setDefaultModelSpec(settingsPath, authPath, `evren/${selected}`);
	printSuccess("Evren kimlik bilgileri, kimlik bilgisi deposuna kaydedildi.");
	return true;
}

/**
 * Magpie yerel ağ geçidi yerleşik sağlayıcıdır (uzantı + CLI runtime kaydı);
 * kurulum yalnızca ağ geçidinin çalıştığını ve kataloğunu doğrular.
 */
async function configureMagpieProvider(): Promise<boolean> {
	const baseUrl = magpieBaseUrl();
	printSection("Magpie (yerel ağ geçidi)");
	printInfo("Magpie yerleşik sağlayıcı olarak kayıtlı; loopback'te anahtar doğrulanmadığı için kurulum gerekmez.");
	let models;
	try {
		models = await fetchMagpieCatalog({ baseUrl, timeoutMs: 5000 });
	} catch (error) {
		printWarning(
			`${error instanceof Error ? error.message : String(error)}. Magpie çalışıyor mu? Adres: ${baseUrl} (farklı port için MAGPIE_BASE_URL ayarlayın).`,
		);
		return false;
	}
	printSuccess(`${models.length} Magpie modeli hazır. Seçmek için: \`katip model sec ${MAGPIE_PROVIDER_ID}/${models[0]!.id}\``);
	return true;
}

/**
 * Pi'nin tanımadığı, belgelenmiş OpenAI uyumlu sağlayıcı: models.json kaydı +
 * kimlik deposuna API anahtarı. Doğrulanmamış uç nokta veya model kimliği
 * yazılmaz; kullanıcı model kimliklerini kendisi girer.
 */
async function configurePresetProvider(authPath: string, preset: PresetApiKeyProviderInfo): Promise<boolean> {
	printSection(preset.label);
	printInfo(preset.note);
	if (preset.envVar) {
		printInfo(`İpucu: gizli bilgileri diske yazmamak için ${preset.envVar} ortam değişkenini kullanabilirsiniz.`);
	}
	const envKey = process.env[preset.envVar]?.trim();
	const key = envKey || (await promptSecret(`${preset.label} API anahtarı`, new AbortController().signal, validateApiKeyInput));
	if (!key) {
		printInfo("API anahtarı girilmedi; kurulum iptal edildi.");
		return false;
	}
	const modelIds = normalizeModelIds(
		await promptText("Model kimlikleri (virgülle ayırın)", preset.sampleModels.join(", ")),
	);
	if (modelIds.length === 0) {
		printWarning("En az bir model kimliği gerekli; kurulum iptal edildi.");
		return false;
	}
	const modelsJsonPath = getModelsJsonPath(authPath);
	const result = upsertProviderConfig(modelsJsonPath, preset.id, presetProviderConfig(preset, modelIds));
	if (!result.ok) {
		printWarning(result.error);
		return false;
	}
	const modelRuntime = await createModelRuntime(authPath);
	await modelRuntime
		.login(preset.id, "api_key", {
			...terminalAuthInteraction(preset.label, new AbortController().signal),
			prompt: async () => key,
		})
		.catch((error: unknown) => {
			throw new Error(`${preset.label} kimlik bilgisi kaydedilemedi: ${error instanceof Error ? error.message : String(error)}`);
		});
	printSuccess(`${preset.label} kaydedildi. Model seçmek için: \`katip model sec ${preset.id}/${modelIds[0]}\``);
	return true;
}

export async function configureApiKeyProvider(authPath: string, providerId?: string, settingsPath?: string): Promise<boolean> {
	const provider = providerId ? await resolveApiKeyProvider(authPath, providerId) : await selectApiKeyProvider(authPath);
	if (!provider) {
		if (providerId) {
			throw new Error(`Bilinmeyen API anahtarlı model sağlayıcısı: ${providerId}`);
		}
		printInfo("API anahtarı kurulumu iptal edildi.");
		return false;
	}

	if (provider.id === "evren") return configureEvrenProvider(authPath, settingsPath);

	const preset = PRESET_API_KEY_PROVIDERS.find((entry) => entry.id === provider.id);
	if (preset) return configurePresetProvider(authPath, preset);

	if (provider.id === MAGPIE_PROVIDER_ID) return configureMagpieProvider();

	if (provider.id === "lm-studio") {
		const setup = await promptLmStudioProviderSetup();
		if (!setup) {
			printInfo("LM Studio kurulumu iptal edildi.");
			return false;
		}

		const modelsJsonPath = getModelsJsonPath(authPath);
		const result = upsertProviderConfig(modelsJsonPath, setup.providerId, {
			baseUrl: setup.baseUrl,
			apiKey: setup.apiKeyConfig,
			api: setup.api,
			authHeader: setup.authHeader,
			models: setup.modelIds.map((id) => ({ id })),
		});
		if (!result.ok) {
			printWarning(result.error);
			return false;
		}

		printSuccess("LM Studio sağlayıcısı kaydedildi.");
		await verifyCustomProvider(setup, authPath);
		return true;
	}

	if (provider.id === "litellm") {
		const setup = await promptLiteLlmProviderSetup();
		if (!setup) {
			printInfo("LiteLLM kurulumu iptal edildi.");
			return false;
		}

		const modelsJsonPath = getModelsJsonPath(authPath);
		const result = upsertProviderConfig(modelsJsonPath, setup.providerId, {
			baseUrl: setup.baseUrl,
			apiKey: setup.apiKeyConfig,
			api: setup.api,
			authHeader: setup.authHeader,
			models: setup.modelIds.map((id) => ({ id })),
		});
		if (!result.ok) {
			printWarning(result.error);
			return false;
		}

		printSuccess("LiteLLM sağlayıcısı kaydedildi.");
		await verifyCustomProvider(setup, authPath);
		return true;
	}

	if (provider.id === "__custom__") {
		const setup = await promptCustomProviderSetup();
		if (!setup) {
			printInfo("Özel sağlayıcı kurulumu iptal edildi.");
			return false;
		}

		const modelsJsonPath = getModelsJsonPath(authPath);
		const result = upsertProviderConfig(modelsJsonPath, setup.providerId, {
			baseUrl: setup.baseUrl,
			apiKey: setup.apiKeyConfig,
			api: setup.api,
			authHeader: setup.authHeader,
			models: setup.modelIds.map((id) => ({ id })),
		});
		if (!result.ok) {
			printWarning(result.error);
			return false;
		}

		printSuccess(`Özel sağlayıcı kaydedildi: ${setup.providerId}`);
		await verifyCustomProvider(setup, authPath);
		return true;
	}

	printSection(`API anahtarı: ${provider.label}`);
	if (provider.envVar) {
		printInfo(`İpucu: gizli bilgileri diske yazmamak için kabukta veya .env dosyasında ${provider.envVar} ayarlayın.`);
	}

	// Pi asks for whatever this provider needs (a key, or e.g. Cloudflare's account
	// and gateway, Bedrock's profile or token). Esc cancels.
	const modelRuntime = await createModelRuntime(authPath);
	const interaction = terminalAuthInteraction(provider.label, new AbortController().signal);
	const signedIn = await modelRuntime
		.login(provider.id, "api_key", {
			...interaction,
			prompt: async (prompt: AuthPrompt) => {
				if (prompt.type !== "secret") return interaction.prompt(prompt);
				const secret = await promptSecret(prompt.message, prompt.signal, validateApiKeyInput);
				// An empty key would be saved as a credential that fails every request.
				if (!secret) throw new SetupCancelledError("API anahtarı girilmedi");
				return secret;
			},
		})
		.then(() => true)
		.catch((error: unknown) => {
			if (!(error instanceof SetupCancelledError)) throw error;
			if (provider.envVar) printInfo(`Alternatif olarak ${provider.envVar} ayarlayıp katip komutunu yeniden çalıştırın.`);
			return false;
		});
	if (!signedIn) return false;
	printSuccess(`${provider.label} kimlik bilgileri, kimlik bilgisi deposuna kaydedildi.`);

	const baseUrl = await promptText("Özel temel URL (isteğe bağlı; OpenAI uyumlu uç noktalar için /v1 ekleyin)", "");
	if (baseUrl) {
		const modelsJsonPath = getModelsJsonPath(authPath);
		const result = upsertProviderBaseUrl(modelsJsonPath, provider.id, baseUrl);
		if (result.ok) {
			printSuccess(`${provider.id} için özel baseUrl değeri models.json içine kaydedildi.`);
		} else {
			printWarning(result.error);
		}
	}
	await refreshProviderModels(modelRuntime, provider.id);

	return true;
}

// The default model Pi will launch with, read through Pi's SettingsManager.
export function getCurrentModelSpec(settingsPath: string): string | undefined {
	const settings = SettingsManager.create(process.cwd(), dirname(settingsPath));
	const provider = settings.getDefaultProvider();
	const model = settings.getDefaultModel();
	return provider && model ? `${provider}/${model}` : undefined;
}

export async function printModelList(settingsPath: string, authPath: string): Promise<void> {
	const status = await collectModelStatus(settingsPath, authPath);
	if (status.availableModels.length === 0) {
		printWarning("Şu anda kimliği doğrulanmış kullanılabilir Pi modeli yok.");
		for (const line of status.guidance) {
			printInfo(line);
		}
		return;
	}

	const grouped = new Map<string, string[]>();
	for (const spec of status.availableModels) {
		const [provider] = spec.split("/", 1);
		const bucket = grouped.get(provider);
		if (bucket) bucket.push(spec);
		else grouped.set(provider, [spec]);
	}
	for (const [provider, specs] of grouped) {
		printSection(provider);
		for (const spec of specs) {
			const markers = [
				spec === status.current ? "geçerli" : undefined,
				spec === status.recommended ? "önerilen" : undefined,
			].filter(Boolean);
			printInfo(`${spec}${markers.length > 0 ? ` (${markers.join(", ")})` : ""}`);
		}
	}
}

export async function authenticateModelProvider(authPath: string, settingsPath?: string): Promise<boolean> {
	const choices = [
		"OAuth ile oturum aç (önerilen: ChatGPT, Claude Max, Copilot, ...)",
		"API anahtarı veya özel sağlayıcı (OpenAI, Anthropic, Google, yerel/kendi sunucunuz, ...)",
		"Evren (API anahtarı)",
		"İptal",
	];
	const selection = await promptChoice("Kimlik doğrulamasını nasıl yapmak istersiniz?", choices, 0);

	if (selection === 0) {
		return loginModelProvider(authPath, undefined, settingsPath);
	}

	if (selection === 1) {
		const configured = await configureApiKeyProvider(authPath, undefined, settingsPath);
		if (configured) {
			await maybeSetRecommendedDefaultModel(settingsPath, authPath);
		}
		return configured;
	}

	if (selection === 2) return configureEvrenProvider(authPath, settingsPath);

	printInfo("Kimlik doğrulaması iptal edildi.");
	return false;
}

export async function loginModelProvider(authPath: string, providerId?: string, settingsPath?: string): Promise<boolean> {
	const modelRuntime = await createModelRuntime(authPath);
	if (providerId) {
		const resolvedProvider = await resolveModelProviderForCommand(authPath, providerId, modelRuntime);
		if (!resolvedProvider) {
			throw new Error(`Bilinmeyen model sağlayıcısı: ${providerId}`);
		}
		if (resolvedProvider.kind === "api-key") {
			const configured = await configureApiKeyProvider(authPath, resolvedProvider.id, settingsPath);
			if (configured) {
				await maybeSetRecommendedDefaultModel(settingsPath, authPath);
			}
			return configured;
		}
	}

	const provider = providerId
		? await resolveOAuthProvider(authPath, providerId, modelRuntime)
		: await selectOAuthProvider(authPath, "login", modelRuntime);
	if (!provider) {
		if (providerId) {
			throw new Error(`Bilinmeyen model sağlayıcısı: ${providerId}`);
		}
		printInfo("Oturum açma iptal edildi.");
		return false;
	}

	const abortController = new AbortController();

	const deviceId = await getOrCreateDeviceId(authPath);
	await modelRuntime.login(provider.id, "oauth", terminalAuthInteraction(provider.name ?? provider.id, abortController.signal), { getDeviceId: () => deviceId }).catch((error: unknown) => {
		throw describeOAuthLoginFailure(provider.id, error);
	});

	printSuccess(`Model sağlayıcısı oturumu açıldı: ${provider.id}`);
	await refreshProviderModels(modelRuntime, provider.id);

	await maybeSetRecommendedDefaultModel(settingsPath, authPath);

	return true;
}

export async function logoutModelProvider(authPath: string, providerId?: string): Promise<void> {
	const modelRuntime = await createModelRuntime(authPath);
	if (providerId) {
		const resolvedProvider = await resolveModelProviderForCommand(authPath, providerId, modelRuntime);
		if (resolvedProvider) {
			await modelRuntime.logout(resolvedProvider.id);
			printSuccess(`Model sağlayıcısı oturumu kapatıldı: ${resolvedProvider.id}`);
			return;
		}

		const normalizedProviderId = normalizeProviderId(providerId);
		const credentials = await modelRuntime.listCredentials();
		if (credentials.some((credential) => credential.providerId === normalizedProviderId)) {
			await modelRuntime.logout(normalizedProviderId);
			printSuccess(`Model sağlayıcısı oturumu kapatıldı: ${normalizedProviderId}`);
			return;
		}

		throw new Error(`Bilinmeyen model sağlayıcısı: ${providerId}`);
	}

	const provider = await selectOAuthProvider(authPath, "logout", modelRuntime);
	if (!provider) {
		printInfo("Oturum kapatma iptal edildi.");
		return;
	}

	await modelRuntime.logout(provider.id);
	printSuccess(`Model sağlayıcısı oturumu kapatıldı: ${provider.id}`);
}

// Explains why `katip model sec <spec>` found no usable model.
async function describeUnavailableModelSpec(
	authPath: string,
	spec: string,
	preloaded?: { supported: { provider: string; id: string }[]; available: { provider: string; id: string }[] },
): Promise<string> {
	const input = spec.trim().replace(/^([^/:]+):(.+)$/, "$1/$2").toLowerCase();
	const pair = preloaded ?? (() => undefined)();
	const resolvedPair = pair ?? await (async () => {
		const { supported, authenticated } = await getModelRecordsPair(authPath);
		return { supported, available: authenticated.filter((model) => !isProClassModelSpec(`${model.provider}/${model.id}`)) };
	})();
	const known = resolvedPair.supported.find(
		(model) => `${model.provider}/${model.id}`.toLowerCase() === input || model.id.toLowerCase() === input,
	);
	if (known) {
		const knownSpec = `${known.provider}/${known.id}`;
		if (isProClassModelSpec(knownSpec)) {
			return `Pro sınıfı model devre dışı: ${knownSpec}. Onaylı bir araştırma modeli seçin.`;
		}
		if (await isLocalModelProvider(authPath, known.provider)) {
			return `${knownSpec} için API anahtarı yok. Pi, yerel sağlayıcıları yalnızca bir anahtarları varsa listeler: ${getModelsJsonPath(authPath)} içindeki ${known.provider} sağlayıcısına "apiKey": "local" ekleyin.`;
		}
		return `${knownSpec} için kimlik bilgisi yok. Önce \`katip model giris ${known.provider}\` çalıştırın.`;
	}
	const modelId = input.slice(input.lastIndexOf("/") + 1);
	const matches = resolvedPair.available
		.map((model) => `${model.provider}/${model.id}`)
		.filter((candidate) => candidate.toLowerCase().includes(modelId))
		.slice(0, 5);
	const suggestion = matches.length > 0 ? ` Şunlardan birini mi demek istediniz: ${matches.join(", ")}?` : "";
	return `Bilinmeyen model: ${spec}.${suggestion} Kullanılabilir modelleri görmek için \`katip model liste\` çalıştırın.`;
}

async function writeDefaultModelSpec(settingsPath: string, resolvedSpec: string): Promise<void> {
	const [provider, ...rest] = resolvedSpec.split("/");
	// Pi's SettingsManager merges only the changed keys under its lock.
	const settings = SettingsManager.create(process.cwd(), dirname(settingsPath));
	settings.setDefaultModelAndProvider(provider!, rest.join("/"));
	await settings.flush();
	printSuccess(`Varsayılan araştırma modeli ${resolvedSpec} olarak ayarlandı`);
}

export async function setDefaultModelSpec(settingsPath: string, authPath: string, spec: string): Promise<void> {
	const modelRuntime = await createModelRuntime(authPath);
	const { supported, authenticated } = await getModelRecordsPairFromRuntime(modelRuntime, authPath);
	const available = authenticated.filter((model) => !isProClassModelSpec(`${model.provider}/${model.id}`));
	const normalizedInput = spec.trim().replace(/^([^/:]+):(.+)$/, "$1/$2").toLowerCase();
	let resolvedSpec: string | undefined;
	if (normalizedInput) {
		const fullSpecMatch = available.find((model) => `${model.provider}/${model.id}`.toLowerCase() === normalizedInput);
		if (fullSpecMatch) {
			resolvedSpec = `${fullSpecMatch.provider}/${fullSpecMatch.id}`;
		} else {
			const exactIdMatches = available.filter((model) => model.id.toLowerCase() === normalizedInput);
			if (exactIdMatches.length === 1) {
				resolvedSpec = `${exactIdMatches[0]!.provider}/${exactIdMatches[0]!.id}`;
			} else if (exactIdMatches.length > 1) {
				const credentials = await modelRuntime.listCredentials();
				const configuredProviders = new Set(credentials.map((credential) => credential.providerId));
				const configuredMatches = exactIdMatches.filter((model) => configuredProviders.has(model.provider));
				if (configuredMatches.length === 1) {
					resolvedSpec = `${configuredMatches[0]!.provider}/${configuredMatches[0]!.id}`;
				}
			}
		}
	}
	if (!resolvedSpec) {
		throw new Error(await describeUnavailableModelSpec(authPath, spec, { supported, available }));
	}

	await writeDefaultModelSpec(settingsPath, resolvedSpec);
}

export async function selectDefaultModel(settingsPath: string, authPath: string): Promise<void> {
	const status = await collectModelStatus(settingsPath, authPath);
	if (status.availableModels.length === 0) {
		printWarning("Şu anda kimliği doğrulanmış kullanılabilir Pi modeli yok.");
		for (const line of status.guidance) {
			printInfo(line);
		}
		return;
	}
	const modelOptions = status.availableModels.map((value) => ({
		value,
		label: value,
		hint: value === status.current ? "geçerli" : value === status.recommended ? "önerilen" : undefined,
	}));
	const spec = status.availableModels.length > 8
		? await promptAutocomplete(
			"Varsayılan araştırma modelini seçin:",
			modelOptions,
			status.current ?? status.recommended,
			"Model adı yazarak filtreleyin...",
		)
		: await promptSelect(
			"Varsayılan araştırma modelini seçin:",
			modelOptions,
			status.current ?? status.recommended,
		);
	await setDefaultModelSpec(settingsPath, authPath, spec);
}

export async function runModelSetup(settingsPath: string, authPath: string): Promise<void> {
	let status = await collectModelStatus(settingsPath, authPath);

	while (status.availableModels.length === 0) {
		const choices = [
			"OAuth ile oturum aç (önerilen: ChatGPT, Claude Max, Copilot, ...)",
			"API anahtarı veya özel sağlayıcı (OpenAI, Anthropic, ZAI, Kimi, MiniMax, ...)",
			"Evren (API anahtarı)",
			"İptal",
		];
		const selection = await promptChoice("Model erişimini nasıl yapılandırmak istersiniz?", choices, 0);
		if (selection === 3) throw new SetupCancelledError();
		// Esc inside a provider list goes back to this menu instead of ending setup.
		const done = await (selection === 0
			? loginModelProvider(authPath, undefined, settingsPath)
			: selection === 2
				? configureEvrenProvider(authPath, settingsPath)
				: configureApiKeyProvider(authPath, undefined, settingsPath)
		).catch((error: unknown) => {
			if (error instanceof SetupCancelledError) return false;
			throw error;
		});
		if (!done) {
			status = await collectModelStatus(settingsPath, authPath);
			continue;
		}
		status = await collectModelStatus(settingsPath, authPath);
		if (status.availableModels.length === 0) {
			printWarning("Henüz kimliği doğrulanmış kullanılabilir model yok.");
			printInfo("Özel sağlayıcı yapılandırdıysanız models.json içinde `apiKey` değerinin ayarlandığından emin olun.");
			printInfo("İpucu: models.json yolunu ve yükleme hatalarını görmek için `katip tani` çalıştırın.");
		}
	}

	if (status.currentValid) {
		printInfo(`Model: ${status.current}`);
		return;
	}

	const recommended = status.recommended ?? status.availableModels[0];
	if (recommended) {
		await setDefaultModelSpec(settingsPath, authPath, recommended);
	}
}
