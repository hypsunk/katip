// Adaptör içi tüm fetch çağrılarına çağırandan gelen `AbortSignal` iptalini
// yerel zaman aşımıyla birleştirerek ileten hafif bağlam yardımcısı.
import { AsyncLocalStorage } from "node:async_hooks";

const signalStore = new AsyncLocalStorage<AbortSignal | undefined>();

export function runWithAdapterSignal<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
	if (!signal) return fn();
	return signalStore.run(signal, fn);
}

export function currentAdapterSignal(explicit?: AbortSignal): AbortSignal | undefined {
	return explicit ?? signalStore.getStore();
}

export function combineAdapterSignal(local: AbortSignal, explicit?: AbortSignal): AbortSignal {
	const external = currentAdapterSignal(explicit);
	if (!external) return local;
	return AbortSignal.any([local, external]);
}
