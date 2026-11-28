import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Most failed research runs end on a provider error (quota, a key, a model the
// plan lacks). Pi follows them with its /bug hint, which reports to Pi's
// developers; this names the cause and the fix instead.
export function modelErrorHint(provider: string, error: string): string | undefined {
	const login = `katip model giris ${provider}`;
	if (/model_not_supported|requested model is not supported|does not have access to model|not available to new users|does not support tools/i.test(error)) {
		return `${provider} hesabınız bu modeli kullanamıyor. /model (veya \`katip model sec\`) ile başka bir model seçin.`;
	}
	if (/\b402\b|credit|billing|balance is insufficient|payment required/i.test(error)) {
		return `${provider} hesabınızın kredisi tükendi. Kredi ekleyin veya /model ile başka bir sağlayıcıya geçin.`;
	}
	if (/request too large.{0,200}tokens per min/is.test(error)) {
		return `Bu istek ${provider} hesabınızın dakikalık token sınırını aşıyor; yeniden denemek sorunu çözmez. ${provider} üzerinden sınırı yükseltin veya /model ile başka bir modele geçin.`;
	}
	if (/\b429\b|quota|rate.?limit|usage limit|resource.?exhausted|capacity|too many requests/i.test(error)) {
		return `${provider} bu hesabın istek hızını sınırlıyor veya kotası tükendi. Bekleyip yeniden deneyin ya da /model ile başka bir modele geçin.`;
	}
	if (/\b40[13]\b|invalid.{0,20}(api.?key|x-api-key|token)|authentication|unauthori[sz]ed|invalid_grant|refresh token/i.test(error)) {
		return `${provider} kimlik bilgilerinizi reddetti. \`${login}\` komutunu yeniden çalıştırın veya ayarladığınız API anahtarını kontrol edin.`;
	}
	if (/\b404\b|not found/i.test(error)) {
		return `${provider} üzerinde bu model veya uç nokta bulunamadı. /model ile model kimliğini ve models.json dosyasında belirlediyseniz sağlayıcının baseUrl değerini kontrol edin.`;
	}
	if (/refused to complete the request|stop_reason.{0,5}refusal/i.test(error)) {
		return "Model bu isteği reddetti. İsteği yeniden ifade edin veya /model ile başka bir model deneyin.";
	}
	if (/\b50[0-4]\b|overloaded|high demand|unavailable|timed out|timeout|terminated|connection error|fetch failed|ECONNRESET/i.test(error)) {
		return `${provider} başarısız oldu veya zaman aşımına uğradı; bu durum genellikle geçicidir. Yeniden deneyin veya /model ile başka bir modele geçin.`;
	}
	return undefined;
}

export function registerModelErrorHint(pi: ExtensionAPI): void {
	// Pi retries rate limits and outages itself; hint only about the error the
	// run actually ended on, once it has settled.
	let lastError: AssistantMessage | undefined;
	pi.on("message_end", (event) => {
		const message = event.message;
		if (message.role !== "assistant") return;
		lastError = message.stopReason === "error" ? message : undefined;
	});
	pi.on("agent_settled", (event, ctx) => {
		const message = lastError;
		lastError = undefined;
		if (!message || event.aborted || !ctx.hasUI) return;
		const hint = modelErrorHint(message.provider, message.errorMessage ?? "");
		ctx.ui.notify(
			`${hint ?? `${message.provider} bir hata döndürdü.`} Bunun bir KATIP hatası olduğunu düşünüyorsanız https://github.com/hypsunk/katip/issues adresinde bildirin (Pi'ın /bug komutu Pi geliştiricilerine gider).`,
			"warning",
		);
	});
}
