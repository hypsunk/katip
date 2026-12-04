let closeScidbBrowserImpl: (() => Promise<void>) | undefined;

export function registerScidbBrowserCloser(closer: () => Promise<void>): void {
	closeScidbBrowserImpl = closer;
}

export async function closeScidbBrowserIfOpen(): Promise<void> {
	await closeScidbBrowserImpl?.();
}
