import { ModelRuntime } from "@earendil-works/pi-coding-agent";

import { applyModelCapabilities, providerNeedsCapabilities } from "./models-json.js";
import { getModelsJsonPath } from "./registry.js";

export const EVREN_BASE_URL = "https://evren-llmapi.ssyz.org.tr/v1";

export type EvrenModel = {
	id: string;
	input: ("text" | "image")[];
	contextWindow?: number;
	maxTokens?: number;
	/** Whether the model advertises thinking support in the catalog. */
	reasoning?: boolean;
	compat?: { supportsReasoningEffort?: boolean };
};

// Discover the key's current chat catalog rather than offering stale model IDs.
export async function fetchEvrenModels(apiKey: string, timeoutMs = 30_000): Promise<EvrenModel[]> {
	let response: Response;
	try {
		response = await fetch(`${EVREN_BASE_URL}/models`, {
			headers: { Authorization: `Bearer ${apiKey}` },
			signal: AbortSignal.timeout(timeoutMs),
			redirect: "error",
		});
	} catch {
		throw new Error("Evren'in model uç noktasına ulaşılamadı. Bağlantınızı kontrol edip yeniden deneyin.");
	}
	if (!response.ok) {
		throw new Error(response.status === 401 || response.status === 403
			? `Evren API anahtarını reddetti (HTTP ${response.status}). Anahtarınızı ve model erişiminizi kontrol edip yeniden deneyin.`
			: `Evren modelleri alınamadı (HTTP ${response.status}). Daha sonra yeniden deneyin.`);
	}
	let payload: unknown;
	try {
		payload = await response.json();
	} catch {
		throw new Error("Evren geçersiz bir model kataloğu döndürdü (JSON bekleniyordu).");
	}
	if (!payload || typeof payload !== "object" || !("data" in payload) || !Array.isArray(payload.data)) {
		throw new Error("Evren geçersiz bir model kataloğu döndürdü (data dizisi bekleniyordu).");
	}
	const models = new Map<string, EvrenModel>();
	for (const entry of payload.data) {
		if (!entry || typeof entry !== "object" || typeof entry.id !== "string" || !entry.id.trim()) continue;
		if (entry.task !== undefined && entry.task !== "chat" && entry.task !== "vision_chat") continue;
		// Evren kataloğu düşünme desteğini capabilities altında bildirir; Pi bu
		// alanları bilmeden modellerde /thinking ve durum çubuğu göstergesi kapalı kalır.
		const capabilities = entry.capabilities && typeof entry.capabilities === "object"
			? entry.capabilities as { thinking?: unknown; reasoning_effort?: unknown }
			: undefined;
		const reasoning = capabilities ? capabilities.thinking === true : undefined;
		models.set(entry.id, {
			id: entry.id,
			input: entry.task === "vision_chat" ? ["text", "image"] : ["text"],
			contextWindow: typeof entry.context_length === "number" && Number.isSafeInteger(entry.context_length) && entry.context_length > 0
				? entry.context_length : undefined,
			maxTokens: typeof entry.default_max_output_tokens === "number" && Number.isSafeInteger(entry.default_max_output_tokens) && entry.default_max_output_tokens > 0
				? entry.default_max_output_tokens : undefined,
			reasoning,
			compat: reasoning === undefined
				? undefined
				: { supportsReasoningEffort: capabilities?.reasoning_effort === true },
		});
	}
	if (models.size === 0) throw new Error("Evren bu API anahtarı için sohbet modeli döndürmedi.");
	return [...models.values()];
}

/**
 * models.json is written at login time, so installs that logged in before the
 * catalog exposed `capabilities` keep `reasoning: false`. Refresh those entries
 * once, silently and with a short timeout, so thinking (and the status line
 * chip) starts working after an upgrade without re-authentication.
 */
export async function refreshEvrenCapabilities(authPath: string, timeoutMs = 2_500): Promise<boolean> {
	const modelsJsonPath = getModelsJsonPath(authPath);
	if (!providerNeedsCapabilities(modelsJsonPath, "evren")) return false;

	let apiKey: string | undefined;
	try {
		// Skip registerMagpie() here: Pi's registerProvider() fires an unawaited refresh() reading models.json, which causes Windows EPERM on concurrent atomic renames.
		const runtime = await ModelRuntime.create({
			authPath,
			modelsPath: modelsJsonPath,
			allowModelNetwork: false,
		});
		apiKey = (await runtime.getAuth("evren"))?.auth.apiKey;
	} catch {
		return false;
	}
	if (!apiKey) return false;

	let models: EvrenModel[];
	try {
		models = await fetchEvrenModels(apiKey, timeoutMs);
	} catch {
		// Offline or rate-limited launch: keep the saved catalog and try next time.
		return false;
	}
	return applyModelCapabilities(modelsJsonPath, "evren", models, {
		onlyMissing: true,
		expectedBaseUrl: EVREN_BASE_URL,
	});
}
