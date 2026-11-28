import { exec as execCallback } from "node:child_process";
import { promisify } from "node:util";

import {
	promptChoice,
	promptSecret,
	promptSelect,
	promptText,
	validateApiKeyInput,
} from "../setup/prompts.js";
import { printInfo, printSection, printSuccess, printWarning } from "../ui/terminal.js";
import { apiKeyReference, upsertProviderBaseUrl, upsertProviderConfig } from "./models-json.js";
import { createModelRuntime, getModelsJsonPath } from "./registry.js";

const exec = promisify(execCallback);

export type CustomProviderSetup = {
	providerId: string;
	modelIds: string[];
	baseUrl: string;
	api: "openai-completions" | "openai-responses" | "anthropic-messages" | "google-generative-ai";
	apiKeyConfig: string;
	/**
	 * If true, add `Authorization: Bearer <apiKey>` to requests in addition to
	 * whatever the API mode uses (useful for proxies that implement /v1/messages
	 * but expect Bearer auth instead of x-api-key).
	 */
	authHeader: boolean;
};

export function normalizeProviderId(value: string): string {
	return value.trim().toLowerCase().replace(/\s+/g, "-");
}

export function normalizeModelIds(value: string): string[] {
	const items = value
		.split(",")
		.map((entry) => entry.trim())
		.filter(Boolean);
	return Array.from(new Set(items));
}

function normalizeBaseUrl(value: string): string {
	return value.trim().replace(/\/+$/, "");
}

function normalizeCustomProviderBaseUrl(
	api: CustomProviderSetup["api"],
	baseUrl: string,
): { baseUrl: string; note?: string } {
	const normalized = normalizeBaseUrl(baseUrl);
	if (!normalized) {
		return { baseUrl: normalized };
	}

	// Pi expects Anthropic baseUrl without `/v1` (it appends `/v1/messages` internally).
	if (api === "anthropic-messages" && /\/v1$/i.test(normalized)) {
		return { baseUrl: normalized.replace(/\/v1$/i, ""), note: "Anthropic modu için sondaki /v1 kaldırıldı." };
	}

	return { baseUrl: normalized };
}

function isLocalBaseUrl(baseUrl: string): boolean {
	return /^(https?:\/\/)?(localhost|127\.0\.0\.1|0\.0\.0\.0)(:|\/|$)/i.test(baseUrl);
}

// "llama.cpp" is the id of Pi's bundled llama.cpp provider.
const LOCAL_PROVIDER_IDS = new Set(["ollama", "lm-studio", "vllm", "llama.cpp", "llama-cpp", "llamacpp"]);

// Reads models.json through Pi, so its comments, BOM handling, and per-model
// baseUrl overrides count the same way they do at launch.
export async function isLocalModelProvider(authPath: string, providerId: string): Promise<boolean> {
	if (!providerId) {
		return false;
	}
	if (LOCAL_PROVIDER_IDS.has(providerId)) {
		return true;
	}

	const modelRuntime = await createModelRuntime(authPath);
	return [modelRuntime.getProvider(providerId)?.baseUrl, ...modelRuntime.getModels(providerId).map((model) => model.baseUrl)]
		.some((baseUrl) => typeof baseUrl === "string" && isLocalBaseUrl(baseUrl));
}

async function resolveApiKeyConfig(apiKeyConfig: string): Promise<string | undefined> {
	const trimmed = apiKeyConfig.trim();
	if (!trimmed) return undefined;

	if (trimmed.startsWith("!")) {
		const command = trimmed.slice(1).trim();
		if (!command) return undefined;
		const shell = process.platform === "win32" ? process.env.ComSpec || "cmd.exe" : process.env.SHELL || "/bin/sh";
		try {
			const { stdout } = await exec(command, { shell, maxBuffer: 1024 * 1024 });
			const value = stdout.trim();
			return value || undefined;
		} catch {
			return undefined;
		}
	}

	const envValue = process.env[trimmed.replace(/^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/, "$1")];
	if (typeof envValue === "string" && envValue.trim()) {
		return envValue.trim();
	}

	// Fall back to literal value.
	return trimmed;
}

async function bestEffortFetchOpenAiModelIds(
	baseUrl: string,
	apiKey: string,
	authHeader: boolean,
): Promise<string[] | undefined> {
	const url = `${baseUrl}/models`;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 5000);
	try {
		const response = await fetch(url, {
			method: "GET",
			headers: authHeader ? { Authorization: `Bearer ${apiKey}` } : undefined,
			signal: controller.signal,
		});
		if (!response.ok) {
			return undefined;
		}
		const json = (await response.json()) as any;
		if (!Array.isArray(json?.data)) return undefined;
		return json.data
			.map((entry: any) => (typeof entry?.id === "string" ? entry.id : undefined))
			.filter(Boolean);
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}

export async function promptCustomProviderSetup(): Promise<CustomProviderSetup | undefined> {
	printSection("Özel sağlayıcı");
	const providerIdInput = await promptText("Sağlayıcı kimliği (ör. my-proxy)", "custom");
	const providerId = normalizeProviderId(providerIdInput);
	if (!providerId || providerId === "__custom__") {
		printWarning("Geçersiz sağlayıcı kimliği.");
		return undefined;
	}

	const apiChoices = [
		"openai-completions — OpenAI Chat Completions uyumlu (ör. /v1/chat/completions)",
		"openai-responses — OpenAI Responses uyumlu (ör. /v1/responses)",
		"anthropic-messages — Anthropic Messages uyumlu (ör. /v1/messages)",
		"google-generative-ai — Google Generative AI uyumlu (generativelanguage.googleapis.com)",
		"İptal",
	];
	const apiSelection = await promptChoice("API modu:", apiChoices, 0);
	if (apiSelection >= 4) {
		return undefined;
	}
	const api = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"][apiSelection] as CustomProviderSetup["api"];

	const baseUrlDefault = ((): string => {
		if (api === "openai-completions" || api === "openai-responses") return "http://localhost:11434/v1";
		if (api === "anthropic-messages") return "https://api.anthropic.com";
		if (api === "google-generative-ai") return "https://generativelanguage.googleapis.com";
		return "http://localhost:11434/v1";
	})();
	const baseUrlPrompt =
		api === "openai-completions" || api === "openai-responses"
			? "Temel URL (OpenAI uyumlu uç noktalar için /v1 ekleyin)"
			: api === "anthropic-messages"
				? "Temel URL (sonunda / veya /v1 olmadan)"
				: "Temel URL (sonunda / olmadan)";
	const baseUrlRaw = await promptText(baseUrlPrompt, baseUrlDefault);
	const { baseUrl, note: baseUrlNote } = normalizeCustomProviderBaseUrl(api, baseUrlRaw);
	if (!baseUrl) {
		printWarning("Temel URL gereklidir.");
		return undefined;
	}
	if (baseUrlNote) {
		printInfo(baseUrlNote);
	}

	let authHeader = false;
	if (api === "openai-completions" || api === "openai-responses") {
		const defaultAuthHeader = !isLocalBaseUrl(baseUrl);
		const authHeaderChoices = [
			"Evet (Authorization: Bearer <apiKey> gönder)",
			"Hayır (yerel Ollama/vLLM/LM Studio için yaygın)",
			"İptal",
		];
		const authHeaderSelection = await promptChoice(
			"Authorization başlığı gönderilsin mi?",
			authHeaderChoices,
			defaultAuthHeader ? 0 : 1,
		);
		if (authHeaderSelection >= 2) {
			return undefined;
		}
		authHeader = authHeaderSelection === 0;
	}
	if (api === "anthropic-messages") {
		const defaultAuthHeader = isLocalBaseUrl(baseUrl);
		const authHeaderChoices = [
			"Evet (ayrıca Authorization: Bearer <apiKey> gönder)",
			"Hayır (standart Anthropic yalnızca x-api-key kullanır)",
			"İptal",
		];
		const authHeaderSelection = await promptChoice(
			"Authorization başlığı da gönderilsin mi?",
			authHeaderChoices,
			defaultAuthHeader ? 0 : 1,
		);
		if (authHeaderSelection >= 2) {
			return undefined;
		}
		authHeader = authHeaderSelection === 0;
	}

	printInfo("API anahtarı değeri şunları destekler:");
	printInfo("  - doğrudan gizli anahtar (models.json içinde saklanır)");
	printInfo("  - MY_API_KEY veya $MY_API_KEY gibi bir ortam değişkeni adı (çalışma anında çözümlenir)");
	printInfo("  - !komut (çalıştırılır ve standart çıktısı kullanılır)");
	const apiKeyConfigRaw = (await promptText("API anahtarı / çözümleyici", "")).trim();
	const apiKeyConfig = apiKeyReference(apiKeyConfigRaw) || "local";
	if (!apiKeyConfigRaw) {
		printInfo("Yer tutucu apiKey değeri kullanılıyor (Pi, özel sağlayıcılar için bunu gerektirir).");
	}

	let modelIdsDefault = "my-model";
	if (api === "openai-completions" || api === "openai-responses") {
		// Best-effort: hit /models so users can pick correct ids (especially for proxies).
		const resolvedKey = await resolveApiKeyConfig(apiKeyConfig);
		const modelIds = resolvedKey ? await bestEffortFetchOpenAiModelIds(baseUrl, resolvedKey, authHeader) : undefined;
		if (modelIds && modelIds.length > 0) {
			const sample = modelIds.slice(0, 10).join(", ");
			printInfo(`Algılanan modeller: ${sample}${modelIds.length > 10 ? ", ..." : ""}`);
			modelIdsDefault = modelIds.includes("sonnet") ? "sonnet" : modelIds[0]!;
		}
	}

	const modelIdsRaw = await promptText("Model kimlikleri (virgülle ayrılmış)", modelIdsDefault);
	const modelIds = normalizeModelIds(modelIdsRaw);
	if (modelIds.length === 0) {
		printWarning("En az bir model kimliği gereklidir.");
		return undefined;
	}

	return { providerId, modelIds, baseUrl, api, apiKeyConfig, authHeader };
}

export async function promptLmStudioProviderSetup(): Promise<CustomProviderSetup | undefined> {
	printSection("LM Studio");
	printInfo("Önce LM Studio yerel sunucusunu başlatıp bir model yükleyin.");

	const baseUrlRaw = await promptText("Temel URL", "http://localhost:1234/v1");
	const { baseUrl } = normalizeCustomProviderBaseUrl("openai-completions", baseUrlRaw);
	if (!baseUrl) {
		printWarning("Temel URL gereklidir.");
		return undefined;
	}

	const detectedModelIds = await bestEffortFetchOpenAiModelIds(baseUrl, "lm-studio", false);
	let modelIdsDefault = "local-model";
	if (detectedModelIds && detectedModelIds.length > 0) {
		const sample = detectedModelIds.slice(0, 10).join(", ");
		printInfo(`Algılanan LM Studio modelleri: ${sample}${detectedModelIds.length > 10 ? ", ..." : ""}`);
		modelIdsDefault = detectedModelIds[0]!;
	} else {
		printInfo("/models üzerinden model algılanamadı. LM Studio'da görünen model kimliğini aynen girin.");
	}

	const modelIdsRaw = await promptText("Model kimlikleri (virgülle ayrılmış)", modelIdsDefault);
	const modelIds = normalizeModelIds(modelIdsRaw);
	if (modelIds.length === 0) {
		printWarning("En az bir model kimliği gereklidir.");
		return undefined;
	}

	return {
		providerId: "lm-studio",
		modelIds,
		baseUrl,
		api: "openai-completions",
		apiKeyConfig: "lm-studio",
		authHeader: false,
	};
}

export async function promptLiteLlmProviderSetup(): Promise<CustomProviderSetup | undefined> {
	printSection("LiteLLM Proxy");
	printInfo("Önce LiteLLM vekil sunucusunu başlatın. KATIP, OpenAI uyumlu chat-completions API'sini kullanır.");

	const baseUrlRaw = await promptText("Temel URL", "http://localhost:4000/v1");
	const { baseUrl } = normalizeCustomProviderBaseUrl("openai-completions", baseUrlRaw);
	if (!baseUrl) {
		printWarning("Temel URL gereklidir.");
		return undefined;
	}

	const keyChoices = [
		"Evet (LITELLM_MASTER_KEY kullan ve Authorization: Bearer <key> gönder)",
		"Hayır (vekil sunucu kimlik doğrulamasız çalışıyor)",
		"İptal",
	];
	const keySelection = await promptChoice("Vekil sunucu bir ana anahtarla korunuyor mu?", keyChoices, 0);
	if (keySelection >= 2) {
		return undefined;
	}

	const hasKey = keySelection === 0;
	const apiKeyConfig = hasKey ? "$LITELLM_MASTER_KEY" : "local";
	const authHeader = hasKey;
	if (hasKey) {
		printInfo("KATIP'i kullanmadan önce kabukta veya .env dosyasında LITELLM_MASTER_KEY ayarlayın.");
	}

	const resolvedKey = hasKey ? await resolveApiKeyConfig(apiKeyConfig) : apiKeyConfig;
	const detectedModelIds = resolvedKey
		? await bestEffortFetchOpenAiModelIds(baseUrl, resolvedKey, authHeader)
		: undefined;

	let modelIdsDefault = "your-litellm-model";
	if (detectedModelIds && detectedModelIds.length > 0) {
		const sample = detectedModelIds.slice(0, 10).join(", ");
		printInfo(`Algılanan LiteLLM modelleri: ${sample}${detectedModelIds.length > 10 ? ", ..." : ""}`);
		modelIdsDefault = detectedModelIds[0]!;
	} else {
		printInfo("/models üzerinden model algılanamadı. LiteLLM yapılandırmanızdaki model kimliklerini girin.");
	}

	const modelIdsRaw = await promptText("Model kimlikleri (virgülle ayrılmış)", modelIdsDefault);
	const modelIds = normalizeModelIds(modelIdsRaw);
	if (modelIds.length === 0) {
		printWarning("En az bir model kimliği gereklidir.");
		return undefined;
	}

	return {
		providerId: "litellm",
		modelIds,
		baseUrl,
		api: "openai-completions",
		apiKeyConfig,
		authHeader,
	};
}

export async function verifyCustomProvider(setup: CustomProviderSetup, authPath: string): Promise<void> {
	const modelRuntime = await createModelRuntime(authPath);
	const modelsError = modelRuntime.getError();
	if (modelsError) {
		printWarning("Doğrulama: models.json yüklenemedi.");
		for (const line of modelsError.split("\n")) {
			printInfo(`  ${line}`);
		}
		return;
	}

	const all = modelRuntime.getModels(setup.providerId);
	const hasModel = setup.modelIds.some((id) => all.some((model) => model.id === id));
	if (!hasModel) {
		printWarning("Doğrulama: model kaydında yapılandırılan sağlayıcı/model kimlikleri bulunamadı.");
		return;
	}

	const available = await modelRuntime.getAvailable(setup.providerId);
	const hasAvailable = setup.modelIds.some((id) => available.some((model) => model.id === id));
	if (!hasAvailable) {
		printWarning("Doğrulama: sağlayıcının kimliği doğrulanmış/kullanılabilir görünmüyor.");
		return;
	}

	const apiKey = (await modelRuntime.getAuth(setup.providerId).catch(() => undefined))?.auth.apiKey;
	if (!apiKey) {
		printWarning("Doğrulama: API anahtarı çözümlenemedi (ortam değişkeni adını / !komut değerini kontrol edin).");
		return;
	}

	const timeoutMs = 8000;

	// Best-effort network check for OpenAI-compatible endpoints
	if (setup.api === "openai-completions" || setup.api === "openai-responses") {
		const url = `${setup.baseUrl}/models`;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		try {
			const response = await fetch(url, {
				method: "GET",
				headers: setup.authHeader ? { Authorization: `Bearer ${apiKey}` } : undefined,
				signal: controller.signal,
			});
			if (!response.ok) {
				printWarning(`Doğrulama: ${url}, ${response.status} ${response.statusText} döndürdü`);
				return;
			}
			const json = (await response.json()) as unknown;
			const modelIds = Array.isArray((json as any)?.data)
				? (json as any).data.map((entry: any) => (typeof entry?.id === "string" ? entry.id : undefined)).filter(Boolean)
				: [];
			const missing = setup.modelIds.filter((id) => modelIds.length > 0 && !modelIds.includes(id));
			if (modelIds.length > 0 && missing.length > 0) {
				printWarning(`Doğrulama: /models, yapılandırılan model kimliklerini listelemiyor: ${missing.join(", ")}`);
				return;
			}
			printSuccess("Doğrulama: uç noktaya erişilebiliyor ve yetkilendirme başarılı.");
		} catch (error) {
			printWarning(`Doğrulama: ${url} adresine ulaşılamadı: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			clearTimeout(timer);
		}
		return;
	}

	if (setup.api === "anthropic-messages") {
		const url = `${setup.baseUrl}/v1/models?limit=1`;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		try {
			const headers: Record<string, string> = {
				"x-api-key": apiKey,
				"anthropic-version": "2023-06-01",
			};
			if (setup.authHeader) {
				headers.Authorization = `Bearer ${apiKey}`;
			}
			const response = await fetch(url, {
				method: "GET",
				headers,
				signal: controller.signal,
			});
			if (!response.ok) {
				printWarning(`Doğrulama: ${url}, ${response.status} ${response.statusText} döndürdü`);
				if (response.status === 404) {
					printInfo("  İpucu: Anthropic modunda /v1 içermeyen bir temel URL kullanın (ör. https://api.anthropic.com).");
				}
				if ((response.status === 401 || response.status === 403) && !setup.authHeader) {
					printInfo("  İpucu: Bazı vekil sunucular Anthropic modunda bile `Authorization: Bearer <apiKey>` gerektirir.");
				}
				return;
			}
			printSuccess("Doğrulama: uç noktaya erişilebiliyor ve yetkilendirme başarılı.");
		} catch (error) {
			printWarning(`Doğrulama: ${url} adresine ulaşılamadı: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			clearTimeout(timer);
		}
		return;
	}

	if (setup.api === "google-generative-ai") {
		const url = `${setup.baseUrl}/v1beta/models?key=${encodeURIComponent(apiKey)}`;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		try {
			const response = await fetch(url, { method: "GET", signal: controller.signal });
			if (!response.ok) {
				printWarning(`Doğrulama: ${url}, ${response.status} ${response.statusText} döndürdü`);
				return;
			}
			printSuccess("Doğrulama: uç noktaya erişilebiliyor ve yetkilendirme başarılı.");
		} catch (error) {
			printWarning(`Doğrulama: ${url} adresine ulaşılamadı: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			clearTimeout(timer);
		}
		return;
	}

	printInfo("Doğrulama: bu API modu için ağ yoklaması atlandı.");
}

