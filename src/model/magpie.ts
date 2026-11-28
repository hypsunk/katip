// Magpie is a local OpenAI-compatible gateway on loopback. Pi does not know the
// provider, so KATIP registers it twice from this shared definition: as a Pi
// provider extension (so `/login` and `/model` list it) and in the shell-side
// model runtime (so `katip model liste/sec` see the same catalog). The gateway
// trusts anything on loopback, so the placeholder key is also the working key.

export const MAGPIE_PROVIDER_ID = "magpie";
export const MAGPIE_DEFAULT_BASE_URL = "http://127.0.0.1:3425/v1";
export const MAGPIE_DEFAULT_API_KEY = "magpie";
export const MAGPIE_DEFAULT_MODEL_ID = "mistral/deepseek-v4-1-flash-1017";

export type MagpiePromptCache = {
	short?: number;
	long?: number;
};

export type MagpieModelConfig = {
	id: string;
	name: string;
	reasoning: boolean;
	input: ("text" | "image")[];
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
	promptCache?: MagpiePromptCache;
	contextWindow: number;
	maxTokens: number;
	compat: { thinkingFormat: "openai" };
};

type GatewayModel = {
	id?: unknown;
	display_name?: unknown;
	context_length?: unknown;
	context_window?: unknown;
	max_output_tokens?: unknown;
	reasoning?: unknown;
	modalities?: { input?: unknown };
	pricing?: { prompt?: unknown; completion?: unknown; input_cache_read?: unknown };
	prompt_cache?: unknown;
	promptCache?: unknown;
	cache_ttl?: unknown;
	cacheTtl?: unknown;
};

export function magpieBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
	return env.MAGPIE_BASE_URL?.trim() || MAGPIE_DEFAULT_BASE_URL;
}

/** Registrable Pi provider input; both the Pi extension and the CLI runtime use it. */
export function magpieProviderInput(models: MagpieModelConfig[]) {
	return {
		name: "Magpie (yerel ağ geçidi)",
		baseUrl: magpieBaseUrl(),
		apiKey: process.env.MAGPIE_API_KEY?.trim() || MAGPIE_DEFAULT_API_KEY,
		api: "openai-completions" as const,
		authHeader: true,
		models,
	};
}

// Offline fallback: the live catalog is fetched at startup and on model refresh.
export const MAGPIE_FALLBACK_MODELS: MagpieModelConfig[] = [
	{
		id: MAGPIE_DEFAULT_MODEL_ID,
		name: "DeepSeek V4.1 Flash 1017",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 128_000,
		compat: { thinkingFormat: "openai" },
	},
	{
		id: "zcode/GLM-5.3-Flash",
		name: "zcode/GLM-5.3-Flash",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 128_000,
		compat: { thinkingFormat: "openai" },
	},
	{
		id: "group/glm",
		name: "group/glm",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 128_000,
		compat: { thinkingFormat: "openai" },
	},
];

function dimension(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

// Gateway pricing is per token; Pi costs are per million tokens.
function rate(value: unknown): number {
	const perToken = typeof value === "string" ? Number.parseFloat(value) : typeof value === "number" ? value : Number.NaN;
	return Number.isFinite(perToken) ? perToken * 1_000_000 : 0;
}

function positiveSeconds(value: unknown): number | undefined {
	const parsed = typeof value === "string" ? Number.parseFloat(value.trim()) : typeof value === "number" ? value : Number.NaN;
	return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function parsePromptCacheField(raw: unknown): MagpiePromptCache | undefined {
	if (raw === undefined || raw === null) return undefined;
	const scalar = positiveSeconds(raw);
	if (scalar !== undefined) return { short: scalar };
	if (typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const rec = raw as Record<string, unknown>;
	const short = positiveSeconds(rec.short ?? rec.short_ttl ?? rec.ttl ?? rec.ttl_seconds);
	const long = positiveSeconds(rec.long ?? rec.long_ttl);
	if (short === undefined && long === undefined) return undefined;
	return {
		...(short !== undefined ? { short } : {}),
		...(long !== undefined ? { long } : {}),
	};
}

function parsePromptCache(entry: GatewayModel): MagpiePromptCache | undefined {
	const fromCache = parsePromptCacheField(entry.promptCache ?? entry.prompt_cache);
	const fromTtl = parsePromptCacheField(entry.cacheTtl ?? entry.cache_ttl);
	if (!fromCache && !fromTtl) return undefined;
	const merged: MagpiePromptCache = {
		...(fromTtl ?? {}),
		...(fromCache ?? {}),
	};
	return merged.short !== undefined || merged.long !== undefined ? merged : undefined;
}

function configFrom(entry: GatewayModel): MagpieModelConfig | undefined {
	const id = typeof entry.id === "string" ? entry.id.trim() : "";
	if (!id) return undefined;
	const inputs = Array.isArray(entry.modalities?.input) ? entry.modalities.input : [];
	const kept = inputs.filter((value): value is "text" | "image" => value === "text" || value === "image");
	const contextWindow = dimension(entry.context_window) ?? dimension(entry.context_length) ?? 128000;
	const promptCache = parsePromptCache(entry);
	return {
		id,
		name: typeof entry.display_name === "string" && entry.display_name.trim() ? entry.display_name.trim() : id,
		reasoning: entry.reasoning !== false,
		input: kept.length > 0 ? kept : ["text"],
		cost: {
			input: rate(entry.pricing?.prompt),
			output: rate(entry.pricing?.completion),
			cacheRead: rate(entry.pricing?.input_cache_read),
			cacheWrite: 0,
		},
		...(promptCache ? { promptCache } : {}),
		contextWindow,
		maxTokens: dimension(entry.max_output_tokens) ?? Math.min(128000, contextWindow),
		compat: { thinkingFormat: "openai" },
	};
}

// The gateway advertises `reasoning` and accepts OpenAI's reasoning_effort, so
// every model is registered with thinking enabled and the openai thinking format.
export function magpieModelConfigs(payload: unknown): MagpieModelConfig[] {
	if (!payload || typeof payload !== "object" || !("data" in payload)) return [];
	const { data } = payload;
	if (!Array.isArray(data)) return [];
	return data
		.filter((entry): entry is GatewayModel => Boolean(entry) && typeof entry === "object")
		.map(configFrom)
		.filter((config): config is MagpieModelConfig => config !== undefined);
}

/** Live catalog from the gateway. Throws on network/protocol failure. */
export async function fetchMagpieCatalog(options: {
	baseUrl?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	fetchImpl?: typeof fetch;
} = {}): Promise<MagpieModelConfig[]> {
	const fetchImpl = options.fetchImpl ?? fetch;
	const signal = options.signal ?? AbortSignal.timeout(options.timeoutMs ?? 3000);
	const response = await fetchImpl(`${options.baseUrl ?? magpieBaseUrl()}/models`, {
		headers: { Authorization: `Bearer ${MAGPIE_DEFAULT_API_KEY}` },
		signal,
	});
	if (!response.ok) {
		throw new Error(`Magpie kataloğu okunamadı (HTTP ${response.status})`);
	}
	const configs = magpieModelConfigs(await response.json());
	if (configs.length === 0) {
		throw new Error("Magpie kataloğu boş döndü");
	}
	return configs;
}
