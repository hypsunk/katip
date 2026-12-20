import { readFileSync } from "node:fs";

import { parseJsonText, updateJsonFileSync } from "../config/json-file.js";

export interface KatipUiSettings {
	splash: boolean;
	animations: boolean;
	compactHeader: "auto" | "always" | "never";
}

export const DEFAULT_KATIP_UI_SETTINGS: Readonly<KatipUiSettings> = Object.freeze({
	splash: true,
	animations: true,
	compactHeader: "auto",
});

function normalizeKatipUiSettings(raw: unknown): KatipUiSettings {
	const ui = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as { katipUi?: unknown }).katipUi : undefined;
	const uiObj = ui && typeof ui === "object" && !Array.isArray(ui) ? (ui as Record<string, unknown>) : undefined;
	const compact = uiObj?.compactHeader;
	return {
		splash: typeof uiObj?.splash === "boolean" ? uiObj.splash : DEFAULT_KATIP_UI_SETTINGS.splash,
		animations: typeof uiObj?.animations === "boolean" ? uiObj.animations : DEFAULT_KATIP_UI_SETTINGS.animations,
		compactHeader: compact === "always" || compact === "never" ? compact : "auto",
	};
}

export function readKatipUiSettings(settingsPath: string): KatipUiSettings {
	try {
		return normalizeKatipUiSettings(parseJsonText(readFileSync(settingsPath, "utf8")));
	} catch {
		return { ...DEFAULT_KATIP_UI_SETTINGS };
	}
}

export function updateKatipUiSettings(settingsPath: string, patch: Partial<KatipUiSettings>): KatipUiSettings {
	return updateJsonFileSync(
		settingsPath,
		(current) => {
			const next: KatipUiSettings = { ...normalizeKatipUiSettings(current), ...patch };
			return { next: { ...current, katipUi: next }, result: next };
		},
		{ onInvalidJson: "empty" },
	);
}
