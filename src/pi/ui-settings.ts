import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { parseJsonText } from "../config/json-file.js";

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

export function readKatipUiSettings(settingsPath: string): KatipUiSettings {
	try {
		const raw = parseJsonText(readFileSync(settingsPath, "utf8")) as { katipUi?: Record<string, unknown> };
		const ui = raw && typeof raw === "object" && !Array.isArray(raw) ? raw.katipUi : undefined;
		const compact = ui && typeof ui === "object" && !Array.isArray(ui) ? ui.compactHeader : undefined;
		return {
			splash: typeof ui?.splash === "boolean" ? ui.splash : DEFAULT_KATIP_UI_SETTINGS.splash,
			animations: typeof ui?.animations === "boolean" ? ui.animations : DEFAULT_KATIP_UI_SETTINGS.animations,
			compactHeader: compact === "always" || compact === "never" ? compact : "auto",
		};
	} catch {
		return { ...DEFAULT_KATIP_UI_SETTINGS };
	}
}

export function updateKatipUiSettings(settingsPath: string, patch: Partial<KatipUiSettings>): KatipUiSettings {
	let parsed: Record<string, unknown> = {};
	try {
		const candidate = parseJsonText(readFileSync(settingsPath, "utf8"));
		if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
			parsed = candidate as Record<string, unknown>;
		}
	} catch {}
	const next: KatipUiSettings = { ...readKatipUiSettings(settingsPath), ...patch };
	parsed.katipUi = next;
	mkdirSync(dirname(settingsPath), { recursive: true });
	writeFileSync(settingsPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
	return next;
}
