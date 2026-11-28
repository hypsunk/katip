import { dirname, resolve } from "node:path";

import { ModelRuntime } from "@earendil-works/pi-coding-agent";

import {
	MAGPIE_FALLBACK_MODELS,
	MAGPIE_PROVIDER_ID,
	magpieProviderInput,
} from "./magpie.js";

export function getModelsJsonPath(authPath: string): string {
	return resolve(dirname(authPath), "models.json");
}

// The CLI runtime does not load Pi extensions, so register the same provider the
// extension registers; otherwise `katip model liste/sec` would not see Magpie.
// Keep registration offline so `allowModelNetwork: false` is respected; live
// catalog fetches belong in `configureMagpieProvider()` and `providers/magpie.ts`.
function registerMagpie(runtime: ModelRuntime): void {
	runtime.registerProvider(MAGPIE_PROVIDER_ID, magpieProviderInput(MAGPIE_FALLBACK_MODELS));
}

export async function createModelRuntime(authPath: string): Promise<ModelRuntime> {
	const runtime = await ModelRuntime.create({
		authPath,
		modelsPath: getModelsJsonPath(authPath),
		allowModelNetwork: false,
	});
	registerMagpie(runtime);
	return runtime;
}
