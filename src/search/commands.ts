import {
	fetchContentSetupHint,
	getPiWebAccessStatus,
	PI_WEB_SEARCH_PROVIDERS,
	searchProviderKeyField,
	updatePiWebAccessConfig,
	type PiWebAccessConfig,
	type PiWebSearchProvider,
} from "../pi/web-access.js";
import { formatFetchBrowserStatus } from "../config/fetch-browser-env.js";
import { printInfo } from "../ui/terminal-core.js";

export function searchSetUsage(): string {
	return `Kullanım: katip ara ayarla <saglayici> [api-anahtari]\nSağlayıcılar: ${PI_WEB_SEARCH_PROVIDERS.join(", ")}`;
}

export function printSearchStatus(status = getPiWebAccessStatus()): void {
	const configPathSuffix = status.configExists ? "" : " (henüz oluşturulmadı)";
	printInfo("Yöneten: pi-web-access");
	printInfo(`Arama yolu: ${status.routeLabel}`);
	printInfo(`İstek yolu: ${status.requestProvider === "auto" ? "Otomatik" : status.requestProvider === "all" ? "Tümü" : status.requestProvider}`);
	printInfo(`Arama iş akışı: ${status.workflow === "summary-review" ? "özet incelemesi" : "yok"}`);
	printInfo(`Kayıtlı API anahtarları: ${status.configuredKeys.join(", ") || "yok"}`);
	printInfo(`Gemini tarayıcı yedeği: ${status.geminiBrowserEnabled ? "etkin" : "devre dışı"}`);
	if (status.geminiBrowserEnabled && status.chromeProfile) {
		printInfo(`Gemini tarayıcı profili: ${status.chromeProfile}`);
	}
	printInfo(`fetch_content UA: ${status.fetchUserAgent ?? "paket varsayılanı (bazı sitelerde 403)"}`);
	printInfo(`fetch_content yedeği: ${status.remoteHostedFetchEnabled ? "uzak sağlayıcılar açık (Jina vb.)" : "yalnız yerel HTTP (JS sayfaları ve 403 için yedek kapalı)"}`);
	printInfo(formatFetchBrowserStatus());
	const fetchHint = fetchContentSetupHint(status);
	if (fetchHint) printInfo(`İpucu: ${fetchHint}`);
	printInfo(`Yapılandırma yolu: ${status.configPath}${configPathSuffix}`);
	if (!status.configExists) {
		printInfo("Henüz yapılandırılmadı. Şunlardan birini çalıştırın:");
		printInfo("  katip ara ayarla auto");
		printInfo("  katip ara ayarla <saglayici> <api-anahtari>   (örneğin exa, brave, tavily, perplexity)");
	}
}

export function setSearchProvider(provider: string, apiKey?: string): void {
	if (!(PI_WEB_SEARCH_PROVIDERS as readonly string[]).includes(provider)) {
		throw new Error(searchSetUsage());
	}
	const keyField = searchProviderKeyField(provider as PiWebSearchProvider);
	if (apiKey !== undefined && !keyField) {
		throw new Error(`${provider} API anahtarı almaz. Kullanım: katip ara ayarla ${provider}`);
	}

	const merged = updatePiWebAccessConfig((current) => {
		const next: PiWebAccessConfig = {
			...current,
			provider: provider as PiWebSearchProvider,
			searchProvider: provider as PiWebSearchProvider,
			workflow: "none",
			allowBrowserCookies: false,
		};
		delete next.route;
		if (keyField && apiKey !== undefined) {
			next[keyField] = apiKey;
		}
		return { next, result: next };
	});

	const status = getPiWebAccessStatus(merged);
	console.log(`Web arama sağlayıcısı ${status.routeLabel} olarak ayarlandı.`);
	console.log(`Yapılandırma yolu: ${status.configPath}`);
}

export function clearSearchConfig(): void {
	const merged = updatePiWebAccessConfig((current) => {
		const next: PiWebAccessConfig = {
			...current,
			workflow: "none",
			allowBrowserCookies: false,
		};
		delete next.provider;
		delete next.searchProvider;
		delete next.route;
		return { next, result: next };
	});

	const status = getPiWebAccessStatus(merged);
	console.log(`Web arama sağlayıcısı ${status.routeLabel} olarak sıfırlandı.`);
	console.log(`Yapılandırma yolu: ${status.configPath}`);
}
