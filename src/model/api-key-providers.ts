export type ApiKeyProviderInfo = {
	id: string;
	label: string;
	envVar?: string;
};

export const MODEL_API_KEY_PROVIDERS: ApiKeyProviderInfo[] = [
	{ id: "evren", label: "Evren" },
	{ id: "openai", label: "OpenAI Platform API", envVar: "OPENAI_API_KEY" },
	{ id: "anthropic", label: "Anthropic API", envVar: "ANTHROPIC_API_KEY" },
	{ id: "google", label: "Google Gemini API", envVar: "GEMINI_API_KEY" },
	{ id: "lm-studio", label: "LM Studio (yerel OpenAI uyumlu sunucu)" },
	{ id: "litellm", label: "LiteLLM Proxy (OpenAI uyumlu ağ geçidi)" },
	{ id: "magpie", label: "Magpie (yerel ağ geçidi)", envVar: "MAGPIE_API_KEY" },
	{ id: "__custom__", label: "Özel sağlayıcı (yerel/kendi sunucunuz/vekil sunucu)" },
	{ id: "amazon-bedrock", label: "Amazon Bedrock (AWS kimlik bilgisi zinciri)" },
	{ id: "openrouter", label: "OpenRouter", envVar: "OPENROUTER_API_KEY" },
	{ id: "zai", label: "Z.AI / GLM", envVar: "ZAI_API_KEY" },
	{ id: "kimi-coding", label: "Kimi / Moonshot", envVar: "KIMI_API_KEY" },
	{ id: "minimax", label: "MiniMax", envVar: "MINIMAX_API_KEY" },
	{ id: "minimax-cn", label: "MiniMax (Çin)", envVar: "MINIMAX_CN_API_KEY" },
	{ id: "mistral", label: "Mistral", envVar: "MISTRAL_API_KEY" },
	{ id: "groq", label: "Groq", envVar: "GROQ_API_KEY" },
	{ id: "xai", label: "xAI", envVar: "XAI_API_KEY" },
	{ id: "cerebras", label: "Cerebras", envVar: "CEREBRAS_API_KEY" },
	{ id: "vercel-ai-gateway", label: "Vercel AI Gateway", envVar: "AI_GATEWAY_API_KEY" },
	{ id: "huggingface", label: "Hugging Face", envVar: "HF_TOKEN" },
	{ id: "opencode", label: "OpenCode Zen", envVar: "OPENCODE_API_KEY" },
	{ id: "opencode-go", label: "OpenCode Go", envVar: "OPENCODE_API_KEY" },
	{ id: "azure", label: "Azure OpenAI", envVar: "AZURE_OPENAI_API_KEY" },
];

// Pi'nin tanıdığı sağlayıcılar için yalnız ipucu metni: picker zaten Pi
// listesini gösterir, burada eksik olan ortam değişkeni adıdır.
export const PI_PROVIDER_ENV_HINTS: Record<string, string> = {
	deepseek: "DEEPSEEK_API_KEY",
	together: "TOGETHER_API_KEY",
	fireworks: "FIREWORKS_API_KEY",
	nvidia: "NVIDIA_API_KEY",
	baseten: "BASETEN_API_KEY",
	"cloudflare-ai-gateway": "CLOUDFLARE_AI_GATEWAY_API_KEY",
	"cloudflare-workers-ai": "CLOUDFLARE_API_TOKEN",
	xiaomi: "XIAOMI_API_KEY",
	"xiaomi-token-plan-ams": "XIAOMI_TOKEN_PLAN_AMS_API_KEY",
	"xiaomi-token-plan-cn": "XIAOMI_TOKEN_PLAN_CN_API_KEY",
	"xiaomi-token-plan-sgp": "XIAOMI_TOKEN_PLAN_SGP_API_KEY",
	moonshotai: "MOONSHOT_API_KEY",
	"moonshotai-cn": "MOONSHOT_API_KEY",
	"google-vertex": "GOOGLE_CLOUD_API_KEY",
	typesafe: "TYPESAFE_API_KEY",
};

/**
 * Pi'nin tanımadığı, belgelenmiş OpenAI uyumlu uç noktalar. KATIP bunları
 * `models.json` içine özel sağlayıcı olarak yazar; auth akışı yoktur, anahtar +
 * model kimlikleri kullanıcıdan alınır. Uç nokta veya model kimliği doğrulanmadan
 * buraya giriş eklenmez.
 */
export type PresetApiKeyProviderInfo = {
	id: string;
	label: string;
	envVar: string;
	baseUrl: string;
	api: "openai-completions" | "openai-responses" | "anthropic-messages" | "google-generative-ai";
	authHeader: boolean;
	sampleModels: string[];
	note: string;
};

export const PRESET_API_KEY_PROVIDERS: PresetApiKeyProviderInfo[] = [
	{
		id: "perplexity",
		label: "Perplexity (Agent API)",
		envVar: "PERPLEXITY_API_KEY",
		baseUrl: "https://api.perplexity.ai/v1",
		api: "openai-responses",
		authHeader: true,
		sampleModels: ["openai/gpt-5.6-sol"],
		note: "Perplexity Agent API, OpenAI Responses biçimini kabul eder; model kimliklerini Perplexity panosundan girin.",
	},
	{
		id: "venice",
		label: "Venice AI",
		envVar: "VENICE_API_KEY",
		baseUrl: "https://api.venice.ai/api/v1",
		api: "openai-completions",
		authHeader: true,
		sampleModels: ["zai-org-glm-5", "kimi-k2-6"],
		note: "Venice OpenAI uyumlu chat completions sunar; model kimlikleri Venice model listesinden alınır.",
	},
];

export function presetProviderConfig(
	preset: PresetApiKeyProviderInfo,
	modelIds: string[],
): { baseUrl: string; api: PresetApiKeyProviderInfo["api"]; authHeader: boolean; models: { id: string }[] } {
	return {
		baseUrl: preset.baseUrl,
		api: preset.api,
		authHeader: preset.authHeader,
		models: modelIds.map((id) => ({ id })),
	};
}
