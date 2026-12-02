import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface KatipUiSettings {
	splash: boolean;
	animations: boolean;
	autoMaximize: boolean;
	compactHeader: "auto" | "always" | "never";
}

export const DEFAULT_KATIP_UI_SETTINGS: Readonly<KatipUiSettings> = Object.freeze({
	splash: true,
	animations: true,
	autoMaximize: true,
	compactHeader: "auto",
});

export function readKatipUiSettings(settingsPath: string): KatipUiSettings {
	try {
		const raw = JSON.parse(readFileSync(settingsPath, "utf8")) as { katipUi?: Record<string, unknown> };
		const ui = raw?.katipUi;
		const compact = ui?.compactHeader;
		return {
			splash: typeof ui?.splash === "boolean" ? ui.splash : DEFAULT_KATIP_UI_SETTINGS.splash,
			animations: typeof ui?.animations === "boolean" ? ui.animations : DEFAULT_KATIP_UI_SETTINGS.animations,
			autoMaximize: typeof ui?.autoMaximize === "boolean" ? ui.autoMaximize : DEFAULT_KATIP_UI_SETTINGS.autoMaximize,
			compactHeader: compact === "always" || compact === "never" ? compact : "auto",
		};
	} catch {
		return { ...DEFAULT_KATIP_UI_SETTINGS };
	}
}

export function updateKatipUiSettings(settingsPath: string, patch: Partial<KatipUiSettings>): KatipUiSettings {
	let parsed: Record<string, unknown> = {};
	try {
		parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
	} catch {}
	const next: KatipUiSettings = { ...readKatipUiSettings(settingsPath), ...patch };
	parsed.katipUi = next;
	mkdirSync(dirname(settingsPath), { recursive: true });
	writeFileSync(settingsPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
	return next;
}
