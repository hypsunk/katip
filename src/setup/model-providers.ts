import type { CredentialInfo } from "@earendil-works/pi-ai";

import { PRESET_API_KEY_PROVIDERS } from "../model/api-key-providers.js";
import { getAvailableModelRecords } from "../model/catalog.js";
import {
	configureApiKeyProvider,
	listApiKeyProviders,
	LOCAL_API_KEY_SETUPS,
	loginModelProvider,
	selectDefaultModel,
} from "../model/commands.js";
import { createModelRuntime } from "../model/registry.js";
import { printInfo, printWarning } from "../ui/terminal-core.js";
import { noModelMessage, promptConfirm, promptMultiSelect, promptSelect, SetupCancelledError } from "./prompts.js";

type ProviderMethod = "oauth" | "api-key";

type ProviderEntry = {
	id: string;
	label: string;
	oauth: boolean;
	apiKey: boolean;
	// The method of the credential already in Pi's store, if any.
	stored?: ProviderMethod;
	// Configured only through the environment, so no credential is stored.
	ambient: boolean;
};

// Endpoints KATIP writes itself (models.json) instead of Pi's generic API-key login.
const API_KEY_SETUP_IDS = new Set([
	...LOCAL_API_KEY_SETUPS.map((provider) => provider.id),
	...PRESET_API_KEY_PROVIDERS.map((provider) => provider.id),
]);

function providerHint(entry: ProviderEntry): string {
	const methods = entry.oauth && entry.apiKey ? "OAuth / API anahtarı" : entry.oauth ? "OAuth" : "API anahtarı";
	const status = entry.stored === "oauth"
		? "kayıtlı OAuth"
		: entry.stored === "api-key"
			? "kayıtlı API anahtarı"
			: entry.ambient
				? "ortamdan erişim"
				: undefined;
	return status ? `${methods} · ${status}` : methods;
}

async function buildProviderCatalog(authPath: string): Promise<ProviderEntry[]> {
	const modelRuntime = await createModelRuntime(authPath);
	const apiKeyProviders = await listApiKeyProviders(authPath, modelRuntime);
	// Only credential metadata: no key or token is read.
	const credentials = await modelRuntime.listCredentials().catch((): readonly CredentialInfo[] => []);
	const stored = new Map<string, ProviderMethod>(
		credentials.map((credential): [string, ProviderMethod] => [
			credential.providerId,
			credential.type === "oauth" ? "oauth" : "api-key",
		]),
	);

	const entries = new Map<string, ProviderEntry>();
	for (const provider of modelRuntime.getProviders()) {
		entries.set(provider.id, {
			id: provider.id,
			label: provider.name || provider.id,
			oauth: Boolean(provider.auth.oauth?.login),
			// Ambient-only providers have no `apiKey.login`, so signing in would fail.
			apiKey: Boolean(provider.auth.apiKey?.login) || API_KEY_SETUP_IDS.has(provider.id),
			stored: stored.get(provider.id),
			ambient: modelRuntime.getProviderAuthStatus(provider.id).source === "environment",
		});
	}

	for (const provider of apiKeyProviders) {
		if (entries.has(provider.id)) continue;
		// `__custom__` is a KATIP pseudo-provider; Pi's runtime knows nothing about it.
		const custom = provider.id === "__custom__";
		entries.set(provider.id, {
			id: provider.id,
			label: provider.label,
			oauth: false,
			apiKey: true,
			stored: custom ? undefined : stored.get(provider.id),
			ambient: custom ? false : modelRuntime.getProviderAuthStatus(provider.id).source === "environment",
		});
	}

	const POPULAR_ORDER = [
		"anthropic", "openai", "openai-codex", "google", "google-gemini-cli",
		"openrouter", "deepseek", "magpie", "ollama", "lmstudio",
	];
	const rankOf = (entry: ProviderEntry): number => {
		if (entry.stored || entry.ambient) return -100 + Math.max(0, POPULAR_ORDER.indexOf(entry.id));
		const idx = POPULAR_ORDER.indexOf(entry.id);
		return idx >= 0 ? idx : 100;
	};
	return [...entries.values()]
		.filter((entry) => entry.oauth || entry.apiKey)
		.sort((left, right) => {
			const diff = rankOf(left) - rankOf(right);
			return diff !== 0 ? diff : left.label.localeCompare(right.label);
		});
}

async function configureProvider(entry: ProviderEntry, settingsPath: string, authPath: string): Promise<boolean> {
	try {
		let method: ProviderMethod;
		if (entry.oauth && entry.apiKey) {
			const choice = await promptSelect<ProviderMethod | "skip">(
				`Giriş yöntemi: ${entry.label}`,
				[
					{ value: "oauth", label: "OAuth" },
					{ value: "api-key", label: "API anahtarı" },
					{ value: "skip", label: "Bu sağlayıcıyı atla" },
				],
				entry.stored ?? "oauth",
			);
			if (choice === "skip") {
				printInfo(`${entry.label} atlandı.`);
				return false;
			}
			method = choice;
		} else {
			method = entry.oauth ? "oauth" : "api-key";
		}

		if (entry.stored) {
			// Pi keeps one credential per provider, so signing in again replaces it.
			const replace = await promptConfirm(`Mevcut ${entry.label} girişi değiştirilsin mi?`, false);
			if (!replace) {
				printInfo(`${entry.label} mevcut girişi korunuyor.`);
				return false;
			}
		}

		// Pi's own resolver prefers a provider's OAuth method, so the API-key path
		// must call the API-key setup directly.
		const completed = method === "oauth"
			? await loginModelProvider(authPath, entry.id, settingsPath)
			: await configureApiKeyProvider(authPath, entry.id, settingsPath);
		if (!completed) {
			printInfo(`${entry.label} girişi atlandı.`);
		}
		return completed;
	} catch (error) {
		if (error instanceof SetupCancelledError) {
			printInfo(`${entry.label} girişi atlandı.`);
			return false;
		}
		// The raw error can carry a response body or a key; report the outcome only.
		printWarning(`${entry.label} girişi tamamlanamadı; yeniden denemek için katip model giris ${entry.id}.`);
		return false;
	}
}

export async function configureModelProviders(settingsPath: string, authPath: string): Promise<void> {
	printInfo("Araştırma ayarları proje .env dosyasına, model girişleri Pi kimlik deposuna kaydedilir.");

	const catalog = await buildProviderCatalog(authPath);
	if (catalog.length === 0) {
		printInfo("Kurulabilecek model sağlayıcısı bulunamadı.");
		return;
	}

	const selected = await promptMultiSelect(
		"Model sağlayıcıları — Boşluk ile seçin",
		catalog.map((entry) => ({ value: entry.id, label: entry.label, hint: providerHint(entry) })),
		[],
	);
	if (selected.length === 0) {
		printInfo("Model sağlayıcısı seçilmedi; mevcut model korunuyor.");
		return;
	}

	let signedIn = false;
	for (const id of selected) {
		const entry = catalog.find((candidate) => candidate.id === id);
		if (!entry) continue;
		if (await configureProvider(entry, settingsPath, authPath)) {
			signedIn = true;
		}
	}

	if ((await getAvailableModelRecords(authPath)).length === 0) {
		printWarning(noModelMessage());
		return;
	}

	if (!signedIn) {
		printInfo("Yeni model girişi yapılmadı; mevcut model korunuyor.");
		return;
	}

	try {
		await selectDefaultModel(settingsPath, authPath);
	} catch (error) {
		// Esc keeps the model that was already selected.
		if (!(error instanceof SetupCancelledError)) throw error;
		printInfo("Varsayılan model seçimi iptal edildi; mevcut model korunuyor.");
	}
}
