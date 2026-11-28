import type { AuthEvent, AuthInteraction, AuthPrompt } from "@earendil-works/pi-ai";
import { SettingsManager, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import { dirname } from "node:path";

import { promptSecret, promptSelect, promptText } from "../setup/prompts.js";
import { openUrl } from "../system/open-url.js";
import { printInfo, printSection, printWarning } from "../ui/terminal.js";

// Sign in with ChatGPT sends a stable installation ID. Pi's own /login keeps it
// as `deviceId` in the agent settings.json; share that one.
// Pi's own device ID, the one its /login sends, kept in the agent settings.
export async function getOrCreateDeviceId(authPath: string): Promise<string> {
	const settings = SettingsManager.create(process.cwd(), dirname(authPath));
	const deviceId = settings.getOrCreateDeviceId();
	await settings.flush();
	return deviceId;
}

// A provider answers invalid_grant when it rejects the authorization code, and
// the browser comes back with no code when the sign-in was denied or lost a
// redirect; a stale browser session usually causes both. Signing out there (or
// using a private window) and retrying fixes it.
export function describeOAuthLoginFailure(providerId: string, error: unknown): unknown {
	if (!(error instanceof Error) || !/invalid_grant|Missing authorization code/.test(error.message)) return error;
	const alternative = providerId === "openai" ? " Alternatif olarak `katip model giris openai-codex` ile oturum açın." : "";
	return new Error(
		`${error.message}\nOturum açma reddedildi; bunun nedeni genellikle tarayıcıda kalmış eski bir oturumdur. Tarayıcınızda sağlayıcının sitesinden çıkış yapın veya gizli pencere kullanın, ardından \`katip model giris ${providerId}\` komutunu yeniden çalıştırın.${alternative}`,
	);
}

// Pi's /login refreshes the provider's model list from the network after
// signing in (OpenRouter keys get the models that key may use); do the same,
// so the recommended default comes from that list. A failure keeps the saved list.
export async function refreshProviderModels(modelRuntime: ModelRuntime, providerId: string): Promise<void> {
	await modelRuntime.refresh({ providers: [providerId], allowNetwork: true, signal: AbortSignal.timeout(15_000) }).catch(() => undefined);
}

// Runs Pi's own login prompts (selects, secrets, text, browser URLs) in the terminal.
export function terminalAuthInteraction(providerLabel: string, signal: AbortSignal): AuthInteraction {
	return {
		prompt: async (prompt: AuthPrompt) => {
			if (prompt.type === "select") {
				return promptSelect(
					prompt.message,
					prompt.options.map((option) => ({
						value: option.id,
						label: option.label,
						hint: option.description,
					})),
					undefined,
					prompt.signal,
				);
			}
			if (prompt.type === "secret") {
				return promptSecret(prompt.message, prompt.signal);
			}
			// An empty answer here fails the login with "Missing authorization code";
			// keep asking, since the browser callback can still finish meanwhile.
			const required = prompt.type === "manual_code" ? "Yönlendirme URL'sini veya kodu yapıştırın ya da tarayıcıda oturum açmayı tamamlayın." : undefined;
			return promptText(prompt.message, "", prompt.placeholder, prompt.signal, required);
		},
		notify: (event: AuthEvent) => {
			if (event.type === "auth_url") {
				printSection(`Oturum açma: ${providerLabel}`);
				if (openUrl(event.url)) {
					printInfo("Oturum açma URL'si tarayıcınızda açıldı.");
				} else {
					printWarning("Tarayıcınız otomatik olarak açılamadı.");
				}
				printInfo(`Kimlik doğrulama URL'si: ${event.url}`);
				if (event.instructions) {
					printInfo(event.instructions);
				}
				return;
			}
			if (event.type === "device_code") {
				printSection(`Oturum açma: ${providerLabel}`);
				printInfo(`${event.verificationUri} adresini ziyaret edip şu kodu girin: ${event.userCode}`);
				openUrl(event.verificationUri);
				return;
			}
			if (event.type === "progress" || event.type === "info") {
				printInfo(event.message);
			}
		},
		signal,
	};
}

