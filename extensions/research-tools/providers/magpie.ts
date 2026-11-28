import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
	MAGPIE_FALLBACK_MODELS,
	MAGPIE_PROVIDER_ID,
	fetchMagpieCatalog,
	magpieProviderInput,
} from "../../../dist/model/magpie.js";

/**
 * Registers Magpie as a Pi provider so it appears in `/login` and `/model`
 * without any prior models.json setup. The gateway trusts loopback, so the
 * placeholder key works and no credential is required.
 */
export function registerMagpieProvider(pi: ExtensionAPI): void {
	pi.registerProvider(MAGPIE_PROVIDER_ID, {
		...magpieProviderInput(MAGPIE_FALLBACK_MODELS),
		async refreshModels(context) {
			try {
				return await fetchMagpieCatalog({ signal: context.signal, timeoutMs: 3000 });
			} catch {
				return MAGPIE_FALLBACK_MODELS;
			}
		},
	});
}
