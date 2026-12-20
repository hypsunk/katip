import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

import { parseJsonText, withFileLockSync, writeFileAtomicallySync } from "../config/json-file.js";

const UNSAFE_PROVIDER_ID = /[./\\]/;

function validateProviderId(providerId: string): { ok: true } | { ok: false; error: string } {
	if (!providerId || typeof providerId !== "string") {
		return { ok: false, error: "sağlayıcı kimliği boş olmayan bir metin olmalıdır" };
	}
	if (UNSAFE_PROVIDER_ID.test(providerId)) {
		return { ok: false, error: `"${providerId}" sağlayıcı kimliği güvenli olmayan karakterler (nokta veya eğik çizgi) içeriyor` };
	}
	return { ok: true };
}

type ModelsJson = {
	providers?: Record<string, Record<string, unknown>>;
};

function readModelsJson(modelsJsonPath: string): { ok: true; value: ModelsJson } | { ok: false; error: string } {
	try {
		const raw = readFileSync(modelsJsonPath, "utf8").trim();
		if (!raw) {
			return { ok: true, value: { providers: {} } };
		}
		const parsed = parseJsonText(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return { ok: false, error: `Geçersiz models.json (nesne bekleniyordu): ${modelsJsonPath}` };
		}
		return { ok: true, value: parsed as ModelsJson };
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
			return { ok: true, value: { providers: {} } };
		}
		return {
			ok: false,
			error: `models.json okunamadı: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

export function upsertProviderBaseUrl(
	modelsJsonPath: string,
	providerId: string,
	baseUrl: string,
): { ok: true } | { ok: false; error: string } {
	return upsertProviderConfig(modelsJsonPath, providerId, { baseUrl });
}

export type ProviderConfigPatch = {
	baseUrl?: string;
	apiKey?: string;
	api?: string;
	authHeader?: boolean;
	headers?: Record<string, string>;
	models?: Array<{ id: string }>;
};

export function upsertProviderConfig(
	modelsJsonPath: string,
	providerId: string,
	patch: ProviderConfigPatch,
): { ok: true } | { ok: false; error: string } {
	const idCheck = validateProviderId(providerId);
	if (!idCheck.ok) {
		return idCheck;
	}

	try {
		mkdirSync(dirname(modelsJsonPath), { recursive: true });
		return withFileLockSync(modelsJsonPath, () => {
			const loaded = readModelsJson(modelsJsonPath);
			if (!loaded.ok) {
				return loaded;
			}

			const value: ModelsJson = loaded.value;
			const providers: Record<string, Record<string, unknown>> = {
				...(value.providers && typeof value.providers === "object" ? value.providers : {}),
			};

			const currentProvider =
				providers[providerId] && typeof providers[providerId] === "object" ? providers[providerId] : {};

			const nextProvider: Record<string, unknown> = { ...currentProvider };
			if (patch.baseUrl !== undefined) nextProvider.baseUrl = patch.baseUrl;
			if (patch.apiKey !== undefined) nextProvider.apiKey = patch.apiKey;
			if (patch.api !== undefined) nextProvider.api = patch.api;
			if (patch.authHeader !== undefined) nextProvider.authHeader = patch.authHeader;
			if (patch.headers !== undefined) nextProvider.headers = patch.headers;
			if (patch.models !== undefined) nextProvider.models = patch.models;

			providers[providerId] = nextProvider;

			return writeModelsJson(modelsJsonPath, { ...value, providers });
		});
	} catch (error) {
		return { ok: false, error: `models.json yazılamadı: ${error instanceof Error ? error.message : String(error)}` };
	}
}

function writeModelsJson(modelsJsonPath: string, next: ModelsJson): { ok: true } | { ok: false; error: string } {
	try {
		// models.json can contain API keys/headers; enforce user-only permissions before rename.
		writeFileAtomicallySync(modelsJsonPath, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
		return { ok: true };
	} catch (error) {
		return { ok: false, error: `models.json yazılamadı: ${error instanceof Error ? error.message : String(error)}` };
	}
}

// Pi resolves an environment variable in `apiKey` only as $NAME or ${NAME}; a
// bare name such as LITELLM_MASTER_KEY is sent as the key itself.
const BARE_ENV_NAME = /^[A-Z][A-Z0-9_]*$/;

export function apiKeyReference(value: string): string {
	return BARE_ENV_NAME.test(value) ? `$${value}` : value;
}

// This setup wrote bare names before Pi 0.99 stopped resolving them, so a
// LiteLLM or custom provider sent "LITELLM_MASTER_KEY" as its key. Returns the
// providers it rewrote to $NAME.
export function migrateBareEnvApiKeys(modelsJsonPath: string): string[] {
	if (!existsSync(modelsJsonPath)) return [];
	try {
		return withFileLockSync(modelsJsonPath, () => {
			const read = readModelsJson(modelsJsonPath);
			if (!read.ok || !read.value.providers) return [];
			const providers = { ...(read.value.providers ?? {}) };
			const migrated = Object.keys(providers).filter((id) => {
				const apiKey = (providers[id] as { apiKey?: unknown } | undefined)?.apiKey;
				return typeof apiKey === "string" && BARE_ENV_NAME.test(apiKey);
			});
			if (migrated.length === 0) return [];
			for (const id of migrated) {
				const provider = providers[id] as { apiKey: string };
				providers[id] = { ...provider, apiKey: apiKeyReference(provider.apiKey) } as (typeof providers)[string];
			}
			return writeModelsJson(modelsJsonPath, { ...read.value, providers }).ok ? migrated : [];
		});
	} catch {
		return [];
	}
}

type ModelCapabilities = {
	id: string;
	reasoning?: boolean;
	compat?: { supportsReasoningEffort?: boolean };
};

export type ApplyModelCapabilitiesOptions = {
	onlyMissing?: boolean;
	expectedBaseUrl?: string;
};

/**
 * A provider catalog written before capabilities were parsed has no
 * `reasoning` key on any model. Only then is a catalog refresh worth a request.
 */
export function providerNeedsCapabilities(modelsJsonPath: string, providerId: string): boolean {
	const read = readModelsJson(modelsJsonPath);
	if (!read.ok) return false;
	const provider = read.value.providers?.[providerId];
	const models = provider && typeof provider === "object" ? (provider as { models?: unknown }).models : undefined;
	if (!Array.isArray(models) || models.length === 0) return false;
	return models.some((model) => !model || typeof model !== "object" || !("reasoning" in model));
}

/** Updates only the thinking capability fields of saved models, keeping everything else. */
export function applyModelCapabilities(
	modelsJsonPath: string,
	providerId: string,
	capabilities: ModelCapabilities[],
	options?: ApplyModelCapabilitiesOptions,
): boolean {
	if (!existsSync(modelsJsonPath)) return false;
	try {
		return withFileLockSync(modelsJsonPath, () => {
			const read = readModelsJson(modelsJsonPath);
			if (!read.ok) return false;
			const provider = read.value.providers?.[providerId];
			if (!provider || typeof provider !== "object") return false;
			if (
				options?.expectedBaseUrl !== undefined &&
				(provider as { baseUrl?: unknown }).baseUrl !== undefined &&
				(provider as { baseUrl?: unknown }).baseUrl !== options.expectedBaseUrl
			) {
				return false;
			}
			const models = (provider as { models?: unknown }).models;
			if (!Array.isArray(models)) return false;

			const byId = new Map(capabilities.map((model) => [model.id, model]));
			let changed = false;
			const nextModels = models.map((model) => {
				if (!model || typeof model !== "object") return model;
				const entry = model as Record<string, unknown>;
				// Avoid overwriting capabilities updated concurrently during an async catalog fetch.
				if (options?.onlyMissing && "reasoning" in entry) return model;
				const capability = typeof entry.id === "string" ? byId.get(entry.id) : undefined;
				if (!capability || capability.reasoning === undefined) return model;
				const compat = {
					...(entry.compat && typeof entry.compat === "object" ? entry.compat : {}),
					supportsReasoningEffort: capability.compat?.supportsReasoningEffort === true,
				};
				const next = { ...entry, reasoning: capability.reasoning, compat };
				if (JSON.stringify(next) !== JSON.stringify(entry)) changed = true;
				return next;
			});
			if (!changed) return false;

			const providers = { ...(read.value.providers ?? {}) };
			providers[providerId] = { ...(provider as Record<string, unknown>), models: nextModels };
			return writeModelsJson(modelsJsonPath, { ...read.value, providers }).ok;
		});
	} catch {
		return false;
	}
}
