
import { readFileSync } from "node:fs";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

import { parseJsonText } from "../config/json-file.js";
import { MAGPIE_PROVIDER_ID } from "./magpie.js";
import { createModelRuntime, getModelsJsonPath } from "./registry.js";

type ModelRecord = {
	provider: string;
	id: string;
	name?: string;
};

const PRO_CLASS_MODEL_PATTERN = /(?:^|[-_.:/])pro(?:$|[-_.:/])/i;

// Pi catalogs these exact DeepSeek V4 Pro model IDs as ordinary open-weight
// models, not premium service tiers. Keep this exception list exact: a broad
// "Pro" bypass would also admit Gemini Pro, o1-pro, and future premium models.
const NON_PREMIUM_PRO_MODEL_IDS = new Set([
	"accounts/fireworks/models/deepseek-v4-pro",
	"deepseek-ai/deepseek-v4-pro",
	"deepseek/deepseek-v4-pro",
	"deepseek-v4-pro",
]);

export type ProviderStatus = {
	id: string;
	label: string;
	supportedModels: number;
	availableModels: number;
	configured: boolean;
	current: boolean;
	recommended: boolean;
};

export type ModelStatusSnapshot = {
	current?: string;
	currentValid: boolean;
	recommended?: string;
	recommendationReason?: string;
	availableModels: string[];
	providers: ProviderStatus[];
	guidance: string[];
};

const PROVIDER_LABELS: Record<string, string> = {
	evren: "Evren",
	"lm-studio": "LM Studio",
	anthropic: "Anthropic",
	openai: "OpenAI",
	"openai-codex": "OpenAI Codex",
	openrouter: "OpenRouter",
	google: "Google",
	"google-gemini-cli": "Google Gemini CLI",
	zai: "Z.AI / GLM",
	minimax: "MiniMax",
	"minimax-cn": "MiniMax (Çin)",
	"github-copilot": "GitHub Copilot",
	"vercel-ai-gateway": "Vercel AI Gateway",
	opencode: "OpenCode",
	"opencode-go": "OpenCode Go",
	"kimi-coding": "Kimi / Moonshot",
	xai: "xAI",
	groq: "Groq",
	mistral: "Mistral",
	cerebras: "Cerebras",
	huggingface: "Hugging Face",
	"amazon-bedrock": "Amazon Bedrock",
	azure: "Azure OpenAI",
	litellm: "LiteLLM Proxy",
	magpie: "Magpie",
};

type ResearchModelPreference = {
	matches: (model: ModelRecord) => boolean;
	reason: string;
};

function exactResearchModel(spec: string, reason: string): ResearchModelPreference {
	return {
		matches: (model) => modelSpec(model) === spec,
		reason,
	};
}

const RESEARCH_MODEL_FAMILY_PREFERENCES: ResearchModelPreference[] = [
	{
		matches: (model) => model.provider === "anthropic" && /^claude-opus-\d+(?:-\d+)*$/i.test(model.id),
		reason: "yoğun kaynak kullanımlı araştırmalar için kimliği doğrulanmış en yeni Claude Opus modeli",
	},
	{
		matches: (model) => model.provider === "anthropic" && /^claude-sonnet-\d+(?:-\d+)*$/i.test(model.id),
		reason: "yinelemeli araştırmalar için kimliği doğrulanmış en yeni Claude Sonnet modeli",
	},
	{
		matches: (model) => model.provider === "openai" && /^gpt-\d+(?:\.\d+)*(?:-.+)?$/i.test(model.id),
		reason: "araştırma sentezi için kimliği doğrulanmış en yeni OpenAI GPT modeli",
	},
	{
		matches: (model) => model.provider === "openai-codex" && /^gpt-\d+(?:\.\d+)*(?:-.+)?$/i.test(model.id),
		reason: "OpenAI Codex üzerinden sunulan, kimliği doğrulanmış en yeni GPT modeli",
	},
	{
		matches: (model) => model.provider === "opencode" && /^claude-opus-\d+(?:-\d+)*$/i.test(model.id),
		reason: "yoğun kaynak kullanımlı araştırmalar için en yeni OpenCode Zen Claude Opus modeli",
	},
	{
		matches: (model) => model.provider === "opencode" && /^claude-sonnet-\d+(?:-\d+)*$/i.test(model.id),
		reason: "yinelemeli araştırmalar için en yeni OpenCode Zen Claude Sonnet modeli",
	},
	{
		matches: (model) => model.provider === "opencode" && /^gpt-\d+(?:\.\d+)*(?:-.+)?$/i.test(model.id),
		reason: "doğrudan OpenAI erişimi olmadığında en yeni OpenCode Zen GPT alternatifi",
	},
	// GitHub Copilot writes Claude versions with dots (claude-opus-5.5).
	{
		matches: (model) => model.provider === "github-copilot" && /^claude-opus-\d+(?:[.-]\d+)*$/i.test(model.id),
		reason: "GitHub Copilot üzerinden kullanılabilen en yeni Claude Opus modeli",
	},
	{
		matches: (model) => model.provider === "github-copilot" && /^claude-sonnet-\d+(?:[.-]\d+)*$/i.test(model.id),
		reason: "GitHub Copilot üzerinden kullanılabilen en yeni Claude Sonnet modeli",
	},
	{
		matches: (model) => model.provider === "github-copilot" && /^gpt-\d+(?:\.\d+)*(?:-.+)?$/i.test(model.id),
		reason: "GitHub Copilot üzerinden kullanılabilen en yeni GPT modeli",
	},
];

const RESEARCH_MODEL_FALLBACK_PREFERENCES: ResearchModelPreference[] = [
	exactResearchModel("opencode/kimi-k3", "kodlama ve araştırma için iyi bir OpenCode Zen alternatifi"),
	exactResearchModel("opencode/kimi-k2.7-code", "kodlama ve araştırma için iyi bir OpenCode Zen alternatifi"),
	exactResearchModel("opencode/minimax-m3", "yoğun kaynak kullanımlı araştırmalar için iyi bir OpenCode Zen alternatifi"),
	exactResearchModel("opencode/minimax-m2.7", "yoğun kaynak kullanımlı araştırmalar için iyi bir OpenCode Zen alternatifi"),
	exactResearchModel("opencode-go/kimi-k3", "kodlama ve araştırma için önerilen OpenCode Go modeli"),
	exactResearchModel("opencode-go/kimi-k2.7-code", "kodlama ve araştırma için önerilen OpenCode Go modeli"),
	exactResearchModel("opencode-go/minimax-m3", "yoğun kaynak kullanımlı araştırmalar için iyi bir OpenCode Go alternatifi"),
	exactResearchModel("opencode-go/qwen4-max", "yoğun kaynak kullanımlı araştırmalar için iyi bir OpenCode Go alternatifi"),
	exactResearchModel("opencode-go/qwen3.8-max", "yoğun kaynak kullanımlı araştırmalar için iyi bir OpenCode Go alternatifi"),
	exactResearchModel("opencode-go/qwen3.7-max", "yoğun kaynak kullanımlı araştırmalar için iyi bir OpenCode Go alternatifi"),
	exactResearchModel("opencode-go/glm-5.4", "GLM destekli araştırmalar için iyi bir OpenCode Go alternatifi"),
	exactResearchModel("opencode-go/glm-5.1", "GLM destekli araştırmalar için iyi bir OpenCode Go alternatifi"),
	exactResearchModel("opencode-go/minimax-m2.7", "MiniMax destekli araştırmalar için iyi bir OpenCode Go alternatifi"),
	{
		matches: (model) => model.provider === "openrouter" && /^openai\/gpt-\d+(?:\.\d+)*(?:-.+)?$/i.test(model.id),
		reason: "doğrudan OpenAI erişimi olmadığında en yeni OpenRouter OpenAI GPT alternatifi",
	},
	exactResearchModel("minimax/MiniMax-M3", "kullanılabilir araştırma modeli MiniMax olduğunda iyi bir alternatif"),
	exactResearchModel("minimax/MiniMax-M2.7", "kullanılabilir araştırma modeli MiniMax olduğunda iyi bir alternatif"),
	exactResearchModel("minimax/MiniMax-M2.7-highspeed", "kullanılabilir araştırma modeli MiniMax olduğunda iyi bir alternatif"),
	exactResearchModel("kimi-coding/kimi-for-coding", "Kimi Coding Plan sabit kimliği; otomatik olarak arka uçtaki en yeni modele yönlendirilir"),
	{
		matches: (model) => model.provider === "magpie" && /^mistral\/deepseek-v4[.-]1-flash(?:$|[-_])/i.test(model.id),
		reason: "Magpie yerel ağ geçidi üzerinden varsayılan DeepSeek V4.1 Flash modeli",
	},
];

const PROVIDER_SORT_ORDER = [
	"anthropic",
	"openai",
	"openai-codex",
	"opencode",
	"opencode-go",
	"google",
	"openrouter",
	"zai",
	"kimi-coding",
	"minimax",
	"minimax-cn",
	"github-copilot",
	"vercel-ai-gateway",
	"magpie",
];

const PROVIDER_SORT_INDEX = new Map<string, number>(
	PROVIDER_SORT_ORDER.map((provider, index) => [provider, index]),
);

const CLAUDE_FABLE_RE = /^claude-fable-/i;
const CLAUDE_FAMILY_RE = /^claude-(opus|sonnet)-(\d+(?:[.-]\d+)*)$/i;
const OPENAI_GPT_RE = /^gpt-(\d+(?:\.\d+)*)(?:-(.+))?$/i;
const OPENROUTER_OPENAI_GPT_RE = /^openai\/gpt-(\d+(?:\.\d+)*)(?:-(.+))?$/i;
const GOOGLE_GEMINI_RE = /^gemini-(\d+(?:\.\d+)*)(?:-(.+))?$/i;
const EIGHT_DIGIT_DATE_RE = /^\d{8}$/;
const OPENAI_GPT_PROVIDERS = new Set(["openai", "openai-codex", "opencode", "github-copilot"]);
const SPEC_COLLATOR = new Intl.Collator();

type ModelSortEntry<T extends ModelRecord> = {
	model: T;
	spec: string;
	isPro: boolean;
	family: string | undefined;
	version: number[] | undefined;
	qualityRank: number;
	prefRank: number;
	providerOrder: number;
};

function buildModelSortEntry<T extends ModelRecord>(model: T, knownNonPro = false): ModelSortEntry<T> {
	const spec = modelSpec(model);
	const isPro = knownNonPro ? false : isProClassModelSpec(spec);
	const fam = currentFamilyPreference(model);
	const rank = researchPreferenceRank(model);
	const providerOrder = PROVIDER_SORT_INDEX.get(model.provider);
	return {
		model,
		spec,
		isPro,
		family: fam?.family,
		version: fam?.version,
		qualityRank: fam?.qualityRank ?? 0,
		prefRank: rank ?? Number.MAX_SAFE_INTEGER,
		providerOrder: providerOrder ?? Number.MAX_SAFE_INTEGER,
	};
}

function compareSortEntries<T extends ModelRecord>(left: ModelSortEntry<T>, right: ModelSortEntry<T>): number {
	if (left.isPro !== right.isPro) {
		return left.isPro ? 1 : -1;
	}
	if (left.family !== undefined && left.family === right.family) {
		if (left.qualityRank !== right.qualityRank) {
			return left.qualityRank - right.qualityRank;
		}
		const versionComparison = compareVersionDesc(left.version!, right.version!);
		if (versionComparison !== 0) {
			return versionComparison;
		}
		return SPEC_COLLATOR.compare(left.spec, right.spec);
	}
	if (left.prefRank !== right.prefRank) {
		return left.prefRank - right.prefRank;
	}
	if (left.providerOrder !== right.providerOrder) {
		return left.providerOrder - right.providerOrder;
	}
	return SPEC_COLLATOR.compare(left.spec, right.spec);
}

function formatProviderLabel(provider: string): string {
	return PROVIDER_LABELS[provider] ?? provider;
}

function modelSpec(model: ModelRecord): string {
	return `${model.provider}/${model.id}`;
}

// Premium tiers stay selectable with --model or /model but are never picked
// automatically: Pro-class models and Claude Fable (priced above Opus).
function isPremiumModel(model: ModelRecord): boolean {
	return isProClassModel(model) || CLAUDE_FABLE_RE.test(model.id);
}

export function choosePreferredModelRecord<T extends ModelRecord>(available: T[]): T | undefined {
	let best: ModelSortEntry<T> | undefined;
	for (let i = 0; i < available.length; i += 1) {
		const model = available[i]!;
		if (isPremiumModel(model)) continue;
		const entry = buildModelSortEntry(model, true);
		if (!best || compareSortEntries(entry, best) < 0) {
			best = entry;
		}
	}
	return best?.model;
}

function researchPreferenceRank(model: ModelRecord): number | undefined {
	const familyIndex = RESEARCH_MODEL_FAMILY_PREFERENCES.findIndex((entry) => entry.matches(model));
	if (familyIndex !== -1) return familyIndex;
	const fallbackIndex = RESEARCH_MODEL_FALLBACK_PREFERENCES.findIndex((entry) => entry.matches(model));
	return fallbackIndex === -1 ? undefined : RESEARCH_MODEL_FAMILY_PREFERENCES.length + fallbackIndex;
}

function researchPreferenceReason(model: ModelRecord): string | undefined {
	return RESEARCH_MODEL_FAMILY_PREFERENCES.find((entry) => entry.matches(model))?.reason
		?? RESEARCH_MODEL_FALLBACK_PREFERENCES.find((entry) => entry.matches(model))?.reason;
}

export function isProClassModelSpec(spec: string | undefined): boolean {
	const normalized = spec?.trim().replace(/^([^/:]+):(.+)$/, "$1/$2");
	if (!normalized) return false;
	const separatorIndex = normalized.indexOf("/");
	const modelId = (separatorIndex === -1 ? normalized : normalized.slice(separatorIndex + 1)).toLowerCase();
	// Evren's MiMo identifier names an open-weight model, not a premium tier.
	if (normalized.toLowerCase() === "evren/mimo-v2.6-pro") return false;
	if (NON_PREMIUM_PRO_MODEL_IDS.has(modelId)) {
		return false;
	}
	return PRO_CLASS_MODEL_PATTERN.test(normalized);
}

function isProClassModel(model: ModelRecord): boolean {
	return isProClassModelSpec(modelSpec(model));
}

type CurrentFamilyPreference = {
	family: string;
	version: number[];
	qualityRank: number;
	reason: string;
};

function currentFamilyPreference(model: ModelRecord): CurrentFamilyPreference | undefined {
	const anthropic = CLAUDE_FAMILY_RE.exec(model.id);
	if (anthropic) {
		const family = anthropic[1]!.toLowerCase();
		const parsedVersion = parseClaudeVersion(anthropic[2]!);
		return {
			family: `${model.provider}/claude-${family}`,
			version: parsedVersion.version,
			qualityRank: parsedVersion.qualityRank,
			reason: family === "opus"
				? "yoğun kaynak kullanımlı araştırmalar için kimliği doğrulanmış en yeni Claude Opus modeli"
				: "yinelemeli araştırmalar için kimliği doğrulanmış en yeni Claude Sonnet modeli",
		};
	}

	if (OPENAI_GPT_PROVIDERS.has(model.provider)) {
		const openAi = OPENAI_GPT_RE.exec(model.id);
		if (openAi) {
			const suffix = openAi[2]?.toLowerCase();
			return {
				family: `${model.provider}/gpt`,
				version: openAi[1]!.split(".").map(Number),
				qualityRank: openAiGptQualityRank(suffix),
				reason: model.provider === "openai"
					? "araştırma sentezi için kimliği doğrulanmış en yeni OpenAI GPT modeli"
					: "bu sağlayıcı üzerinden sunulan, kimliği doğrulanmış en yeni GPT modeli",
			};
		}
	}

	if (model.provider === "openrouter") {
		const openRouterOpenAi = OPENROUTER_OPENAI_GPT_RE.exec(model.id);
		if (openRouterOpenAi) {
			const suffix = openRouterOpenAi[2]?.toLowerCase();
			return {
				family: "openrouter/openai-gpt",
				version: openRouterOpenAi[1]!.split(".").map(Number),
				qualityRank: openAiGptQualityRank(suffix),
				reason: "doğrudan OpenAI erişimi olmadığında en yeni OpenRouter OpenAI GPT alternatifi",
			};
		}
	}

	if (model.provider === "google" || model.provider === "opencode") {
		const google = GOOGLE_GEMINI_RE.exec(model.id);
		if (google) {
			const suffix = google[2]?.toLowerCase();
			return {
				family: `${model.provider}/gemini`,
				version: google[1]!.split(".").map(Number),
				qualityRank: geminiQualityRank(suffix),
				reason: "geniş kapsamlı araştırmalar için kimliği doğrulanmış en yeni Pro dışı Gemini modeli",
			};
		}
	}

	return undefined;
}

function parseClaudeVersion(rawVersion: string): { version: number[]; qualityRank: number } {
	const rawParts = rawVersion.split(/[.-]/);
	if (rawParts.length >= 2 && EIGHT_DIGIT_DATE_RE.test(rawParts[rawParts.length - 1]!)) {
		const baseParts = rawParts.slice(0, -1).map(Number);
		return {
			version: baseParts.length === 1 ? [baseParts[0]!, 0] : baseParts,
			qualityRank: 1,
		};
	}
	return { version: rawParts.map(Number), qualityRank: 0 };
}

function openAiGptQualityRank(suffix: string | undefined): number {
	// Terra is OpenAI's standard tier (pi-web-access auto-selects the newest
	// terra model too); Sol/Astra cost more and Luna is the small tier.
	if (suffix === "terra") return 0;
	if (!suffix) return 1;
	if (suffix === "luna") return 9;
	if (suffix === "chat-latest") return 2;
	if (suffix === "codex-max") return 3;
	if (suffix === "codex") return 4;
	if (suffix === "codex-mini") return 8;
	if (suffix === "mini") return 9;
	if (suffix === "nano") return 10;
	return 5;
}

function geminiQualityRank(suffix: string | undefined): number {
	if (suffix?.includes("pro")) return 99;
	if (suffix?.includes("flash-lite")) return 6;
	if (suffix?.includes("flash")) return 5;
	if (suffix?.includes("lite")) return 7;
	return 4;
}

function compareVersionDesc(left: number[], right: number[]): number {
	const length = Math.max(left.length, right.length);
	for (let index = 0; index < length; index += 1) {
		const leftPart = left[index] ?? 0;
		const rightPart = right[index] ?? 0;
		if (leftPart !== rightPart) {
			return rightPart - leftPart;
		}
	}
	return 0;
}

function currentFamilyReason(model: ModelRecord): string | undefined {
	return currentFamilyPreference(model)?.reason;
}

function sortProviders(left: ProviderStatus, right: ProviderStatus): number {
	if (left.configured !== right.configured) {
		return left.configured ? -1 : 1;
	}
	if (left.current !== right.current) {
		return left.current ? -1 : 1;
	}
	if (left.recommended !== right.recommended) {
		return left.recommended ? -1 : 1;
	}
	const leftIndex = PROVIDER_SORT_INDEX.get(left.id) ?? -1;
	const rightIndex = PROVIDER_SORT_INDEX.get(right.id) ?? -1;
	if (leftIndex !== -1 || rightIndex !== -1) {
		if (leftIndex === -1) return 1;
		if (rightIndex === -1) return -1;
		return leftIndex - rightIndex;
	}
	return SPEC_COLLATOR.compare(left.label, right.label);
}

function hasProviderEntry(filePath: string, keyPath: string[]): boolean {
	try {
		let current: unknown = parseJsonText(readFileSync(filePath, "utf8"));
		for (const key of keyPath) {
			if (!current || typeof current !== "object" || Array.isArray(current)) return false;
			if (!Object.prototype.hasOwnProperty.call(current, key)) return false;
			current = (current as Record<string, unknown>)[key];
		}
		return Boolean(current);
	} catch {
		return false;
	}
}

function isMagpieConfigured(authPath: string): boolean {
	if (process.env.MAGPIE_API_KEY?.trim() || process.env.MAGPIE_BASE_URL?.trim()) {
		return true;
	}
	return hasProviderEntry(authPath, [MAGPIE_PROVIDER_ID])
		|| hasProviderEntry(getModelsJsonPath(authPath), ["providers", MAGPIE_PROVIDER_ID]);
}

export async function getAuthenticatedModelRecords(authPath: string): Promise<ModelRecord[]> {
	const modelRuntime = await createModelRuntime(authPath);
	const magpieConfigured = isMagpieConfigured(authPath);
	return (await modelRuntime.getAvailable())
		.filter((model) => magpieConfigured || model.provider !== MAGPIE_PROVIDER_ID)
		.map((model) => ({ provider: model.provider, id: model.id, name: model.name }));
}

export async function getAvailableModelRecords(authPath: string): Promise<ModelRecord[]> {
	return (await getAuthenticatedModelRecords(authPath)).filter((model) => !isProClassModel(model));
}

export async function getSupportedModelRecords(authPath: string): Promise<ModelRecord[]> {
	const modelRuntime = await createModelRuntime(authPath);
	return modelRuntime
		.getModels()
		.map((model) => ({ provider: model.provider, id: model.id, name: model.name }));
}

/** Reads supported and authenticated model records using an existing ModelRuntime instance. */
export async function getModelRecordsPairFromRuntime(
	modelRuntime: ModelRuntime,
	authPath: string,
): Promise<{
	supported: ModelRecord[];
	authenticated: ModelRecord[];
}> {
	const magpieConfigured = isMagpieConfigured(authPath);
	const supported = modelRuntime
		.getModels()
		.map((model) => ({ provider: model.provider, id: model.id, name: model.name }));
	const authenticated = (await modelRuntime.getAvailable())
		.filter((model) => magpieConfigured || model.provider !== MAGPIE_PROVIDER_ID)
		.map((model) => ({ provider: model.provider, id: model.id, name: model.name }));
	return { supported, authenticated };
}

/** Reads supported and authenticated model records using a single ModelRuntime instance. */
export async function getModelRecordsPair(authPath: string): Promise<{
	supported: ModelRecord[];
	authenticated: ModelRecord[];
}> {
	const modelRuntime = await createModelRuntime(authPath);
	return getModelRecordsPairFromRuntime(modelRuntime, authPath);
}

export async function chooseRecommendedModel(authPath: string): Promise<{ spec: string; reason: string } | undefined> {
	const preferred = choosePreferredModelRecord(await getAvailableModelRecords(authPath));
	if (!preferred) {
		return undefined;
	}

	return {
		spec: modelSpec(preferred),
		reason: researchPreferenceReason(preferred) ?? currentFamilyReason(preferred) ?? "araştırma için şu anda kimliği doğrulanmış en iyi alternatif",
	};
}

export function buildModelStatusSnapshotFromRecords(
	supported: ModelRecord[],
	available: ModelRecord[],
	current: string | undefined,
): ModelStatusSnapshot {
	const nonProEntries: ModelSortEntry<ModelRecord>[] = [];
	for (let i = 0; i < available.length; i += 1) {
		const model = available[i]!;
		const spec = modelSpec(model);
		if (isProClassModelSpec(spec)) continue;
		const fam = currentFamilyPreference(model);
		nonProEntries.push({
			model,
			spec,
			isPro: false,
			family: fam?.family,
			version: fam?.version,
			qualityRank: fam?.qualityRank ?? 0,
			prefRank: researchPreferenceRank(model) ?? Number.MAX_SAFE_INTEGER,
			providerOrder: PROVIDER_SORT_INDEX.get(model.provider) ?? Number.MAX_SAFE_INTEGER,
		});
	}
	const proClassAvailableCount = available.length - nonProEntries.length;
	nonProEntries.sort(compareSortEntries);
	const availableSpecs = nonProEntries.map((entry) => entry.spec);
	const preferred = nonProEntries.find((entry) => !CLAUDE_FABLE_RE.test(entry.model.id))?.model;
	const nonProAvailable = nonProEntries.map((entry) => entry.model);
	const recommended = preferred
		? (() => {
			return {
				spec: modelSpec(preferred),
				reason: researchPreferenceReason(preferred) ?? currentFamilyReason(preferred) ?? "araştırma için şu anda kimliği doğrulanmış en iyi alternatif",
			};
		})()
		: undefined;

	const currentValid = current ? availableSpecs.includes(current) : false;
	const providerMap = new Map<string, ProviderStatus>();

	for (const model of supported) {
		const provider = providerMap.get(model.provider) ?? {
			id: model.provider,
			label: formatProviderLabel(model.provider),
			supportedModels: 0,
			availableModels: 0,
			configured: false,
			current: false,
			recommended: false,
		};
		provider.supportedModels += 1;
		provider.current ||= current?.startsWith(`${model.provider}/`) ?? false;
		provider.recommended ||= recommended?.spec.startsWith(`${model.provider}/`) ?? false;
		providerMap.set(model.provider, provider);
	}

	for (const model of nonProAvailable) {
		const provider = providerMap.get(model.provider) ?? {
			id: model.provider,
			label: formatProviderLabel(model.provider),
			supportedModels: 0,
			availableModels: 0,
			configured: false,
			current: false,
			recommended: false,
		};
		provider.availableModels += 1;
		provider.configured = true;
		provider.current ||= current?.startsWith(`${model.provider}/`) ?? false;
		provider.recommended ||= recommended?.spec.startsWith(`${model.provider}/`) ?? false;
		providerMap.set(model.provider, provider);
	}

	const guidance: string[] = [];
	if (nonProAvailable.length === 0) {
		if (proClassAvailableCount > 0) {
			guidance.push("Kimliği doğrulanmış kullanılabilir onaylı Pi modeli yok. Premium Pro sınıfı modeller KATIP'te devre dışıdır.");
			guidance.push("Onaylı bir araştırma modeli yapılandırıp `katip model liste` komutunu yeniden çalıştırın.");
		} else {
			guidance.push("Henüz kimliği doğrulanmış kullanılabilir Pi modeli yok.");
			guidance.push(
				"`katip model giris <saglayici>` (OAuth) çalıştırın veya bir API anahtarı yapılandırın (ortam değişkeni, auth.json ya da özel sağlayıcılar için models.json).",
			);
			guidance.push("Kimlik doğrulaması tamamlandıktan sonra `katip model liste` komutunu yeniden çalıştırın.");
		}
	} else if (!current) {
		if (recommended) {
			guidance.push(`Varsayılan araştırma modeli ayarlanmadı. Önerilen: ${recommended.spec}.`);
		} else {
			guidance.push("Varsayılan araştırma modeli ayarlanmadı ve otomatik seçim için kullanılabilir onaylı araştırma modeli yok.");
		}
		guidance.push("`katip model liste` ile bir model seçtikten sonra `katip model sec <saglayici/model>` çalıştırın.");
	} else if (!currentValid) {
		guidance.push(`Yapılandırılan varsayılan model kullanılamıyor: ${current}.`);
		if (recommended) {
			guidance.push(`Güncel araştırma önerisine geçin: ${recommended.spec}.`);
		} else {
			guidance.push("Otomatik model seçimini kullanmadan önce onaylı bir araştırma modeli yapılandırın.");
		}
	}

	return {
		current,
		currentValid,
		recommended: recommended?.spec,
		recommendationReason: recommended?.reason,
		availableModels: availableSpecs,
		providers: Array.from(providerMap.values()).sort(sortProviders),
		guidance,
	};
}
