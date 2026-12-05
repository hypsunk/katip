import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

import { readJsonFile } from "../config/json-file.js";
import {
	DOCX_EXPORT_FORMATS,
	type DocxExportFormat,
	type DocxExportSettings,
	type DocxPluginId,
} from "./types.js";

export const DEFAULT_DOCX_EXPORT_SETTINGS: DocxExportSettings = {
	format: "kaeu",
	autoOnDeliver: true,
	profile: "kaeu",
	preflight: true,
};

const DOCX_EXPORT_FORMAT_SET = new Set<string>(DOCX_EXPORT_FORMATS);

const FORMAT_LABELS: Record<DocxExportFormat, string> = {
	off: "Kapalı (off)",
	kaeu: "KAEÜ Tez (kaeu)",
	"yok-tez": "YÖK Tez (yok-tez)",
	dergipark: "DergiPark / TR Dizin (dergipark)",
	both: "YÖK Tez + DergiPark (both)",
	all: "Tümü — KAEÜ + YÖK Tez + DergiPark (all)",
};

function readSettings(settingsPath: string): Record<string, unknown> {
	try {
		const parsed = readJsonFile(settingsPath);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
		return {};
	} catch {
		return {};
	}
}

export function normalizeDocxExportFormat(value: string | undefined): DocxExportFormat | undefined {
	if (!value) return undefined;
	const normalized = value.trim().toLowerCase();
	return DOCX_EXPORT_FORMAT_SET.has(normalized) ? (normalized as DocxExportFormat) : undefined;
}

const VALID_DOCX_STYLES = new Set(["apa", "isnad", "ieee", "numeric", "vancouver"]);
const KNOWN_DOCX_LOCALES = new Map<string, string>([
	["tr", "tr-TR"],
	["tr-tr", "tr-TR"],
	["tr_tr", "tr-TR"],
	["en", "en-US"],
	["en-us", "en-US"],
	["en_us", "en-US"],
]);

export function normalizeDocxProfile(value: string | undefined): string | undefined {
	if (!value) return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

export function normalizeDocxCitationStyle(value: string | undefined): string | undefined {
	if (!value) return undefined;
	const normalized = value.trim().toLowerCase();
	return VALID_DOCX_STYLES.has(normalized) ? normalized : undefined;
}

export function normalizeDocxLocale(value: string | undefined): string | undefined {
	if (!value) return undefined;
	const trimmed = value.trim();
	if (!trimmed) return undefined;
	return KNOWN_DOCX_LOCALES.get(trimmed.toLowerCase()) ?? (/^[a-z]{2}(?:-[A-Z]{2})?$/iu.test(trimmed) ? trimmed : undefined);
}

function parseDocxExportFromRecord(settings: Record<string, unknown>): DocxExportSettings {
	const raw = settings.docxExport;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return { ...DEFAULT_DOCX_EXPORT_SETTINGS };
	}

	const record = raw as Record<string, unknown>;
	const format =
		normalizeDocxExportFormat(typeof record.format === "string" ? record.format : undefined) ??
		DEFAULT_DOCX_EXPORT_SETTINGS.format;
	const autoOnDeliver =
		typeof record.autoOnDeliver === "boolean"
			? record.autoOnDeliver
			: DEFAULT_DOCX_EXPORT_SETTINGS.autoOnDeliver;
	const profile =
		normalizeDocxProfile(typeof record.profile === "string" ? record.profile : undefined) ??
		DEFAULT_DOCX_EXPORT_SETTINGS.profile;
	const citationStyle = normalizeDocxCitationStyle(typeof record.citationStyle === "string" ? record.citationStyle : undefined);
	const locale = normalizeDocxLocale(typeof record.locale === "string" ? record.locale : undefined);
	const blindReview = typeof record.blindReview === "boolean" ? record.blindReview : undefined;
	const preflight =
		typeof record.preflight === "boolean"
			? record.preflight
			: DEFAULT_DOCX_EXPORT_SETTINGS.preflight;

	return {
		format,
		autoOnDeliver,
		profile,
		...(citationStyle ? { citationStyle } : {}),
		...(locale ? { locale } : {}),
		...(blindReview !== undefined ? { blindReview } : {}),
		...(preflight !== undefined ? { preflight } : {}),
	};
}

export function getConfiguredDocxExport(settingsPath: string): DocxExportSettings {
	return parseDocxExportFromRecord(readSettings(settingsPath));
}

export function setConfiguredDocxExport(
	settingsPath: string,
	patchOrSettings: Partial<DocxExportSettings>,
): DocxExportSettings {
	const settings = readSettings(settingsPath);
	const current = parseDocxExportFromRecord(settings);

	const nextFormat =
		patchOrSettings.format !== undefined
			? normalizeDocxExportFormat(patchOrSettings.format) ?? current.format
			: current.format;
	const nextAutoOnDeliver =
		typeof patchOrSettings.autoOnDeliver === "boolean"
			? patchOrSettings.autoOnDeliver
			: current.autoOnDeliver;
	const nextProfile =
		patchOrSettings.profile !== undefined
			? normalizeDocxProfile(patchOrSettings.profile) ?? current.profile
			: current.profile;
	const nextCitationStyle =
		patchOrSettings.citationStyle !== undefined
			? normalizeDocxCitationStyle(patchOrSettings.citationStyle) ?? current.citationStyle
			: current.citationStyle;
	const nextLocale =
		patchOrSettings.locale !== undefined
			? normalizeDocxLocale(patchOrSettings.locale) ?? current.locale
			: current.locale;
	const nextBlindReview =
		typeof patchOrSettings.blindReview === "boolean" ? patchOrSettings.blindReview : current.blindReview;
	const nextPreflight =
		typeof patchOrSettings.preflight === "boolean" ? patchOrSettings.preflight : current.preflight;

	const nextSettings: DocxExportSettings = {
		format: nextFormat,
		autoOnDeliver: nextAutoOnDeliver,
		profile: nextProfile,
		...(nextCitationStyle ? { citationStyle: nextCitationStyle } : {}),
		...(nextLocale ? { locale: nextLocale } : {}),
		...(nextBlindReview !== undefined ? { blindReview: nextBlindReview } : {}),
		...(nextPreflight !== undefined ? { preflight: nextPreflight } : {}),
	};

	settings.docxExport = nextSettings;
	mkdirSync(dirname(settingsPath), { recursive: true });
	writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n", "utf8");

	return nextSettings;
}

export function resolveActiveDocxExport(settingsPath: string): DocxExportSettings {
	const configured = getConfiguredDocxExport(settingsPath);
	const envFormat = normalizeDocxExportFormat(process.env.KATIP_DOCX_FORMAT);
	const envProfile = normalizeDocxProfile(process.env.KATIP_DOCX_PROFILE);
	const envStyle = normalizeDocxCitationStyle(process.env.KATIP_DOCX_STYLE);
	const envLocale = normalizeDocxLocale(process.env.KATIP_DOCX_LOCALE);
	if (envFormat || envProfile || envStyle || envLocale) {
		return {
			...configured,
			...(envFormat ? { format: envFormat } : {}),
			...(envProfile ? { profile: envProfile } : {}),
			...(envStyle ? { citationStyle: envStyle } : {}),
			...(envLocale ? { locale: envLocale } : {}),
		};
	}
	return configured;
}

export function expandFormatToPlugins(format: DocxExportFormat): DocxPluginId[] {
	switch (format) {
		case "off":
			return [];
		case "kaeu":
			return ["kaeu"];
		case "yok-tez":
			return ["yok-tez"];
		case "dergipark":
			return ["dergipark"];
		case "both":
			return ["dergipark", "yok-tez"];
		case "all":
			return ["kaeu", "yok-tez", "dergipark"];
	}
}

export function formatDocxExportLabel(format: DocxExportFormat): string {
	return FORMAT_LABELS[format];
}

export interface PublishDocxOutcome {
	docxWritten: string[];
	docxWarnings: string[];
	lines: string[];
}

function toWorkspaceRelative(workspaceRoot: string, filePath: string): string {
	return relative(workspaceRoot, filePath).replace(/\\/g, "/");
}

/**
 * Yayın (`teslim`) sırasında seçili DOCX eklentilerini çalıştırır ve workspace-göreli
 * çıktı yolları ile uyarıları toplar. Python eksikliği veya render hatası yayını düşürmez.
 */
export async function exportDocxOnPublish(input: {
	workspace: string;
	slug: string;
	format: DocxExportFormat;
	appRoot: string;
	profile?: string;
	explicitProfile?: boolean;
	citationStyle?: string;
	locale?: string;
	blindReview?: boolean;
	preflight?: boolean;
}): Promise<PublishDocxOutcome> {
	const docxPlugins = expandFormatToPlugins(input.format);
	if (docxPlugins.length === 0) {
		return { docxWritten: [], docxWarnings: [], lines: [] };
	}

	const workspaceRoot = resolve(input.workspace);
	const normalizedProfile = normalizeDocxProfile(input.profile);
	const resolvedProfile =
		normalizedProfile ?? (input.format === "kaeu" ? DEFAULT_DOCX_EXPORT_SETTINGS.profile : undefined);
	const docxWritten: string[] = [];
	const docxWarnings: string[] = [];
	const lines: string[] = [];

	const resolvedPreflight = input.preflight ?? DEFAULT_DOCX_EXPORT_SETTINGS.preflight;

	try {
		const { exportLiteraturDocx } = await import("./registry.js");
		const docxResult = await exportLiteraturDocx({
			workspace: workspaceRoot,
			slug: input.slug,
			formats: docxPlugins,
			appRoot: input.appRoot,
			...(resolvedProfile ? { profile: resolvedProfile } : {}),
			...(input.explicitProfile ? { explicitProfile: true } : {}),
			...(input.citationStyle ? { citationStyle: input.citationStyle } : {}),
			...(input.locale ? { locale: input.locale } : {}),
			...(input.blindReview !== undefined ? { blindReview: input.blindReview } : {}),
			...(resolvedPreflight !== undefined ? { preflight: resolvedPreflight } : {}),
		});
		for (const item of docxResult.results) {
			const relOut = toWorkspaceRelative(workspaceRoot, item.outputPath);
			docxWritten.push(relOut);
			lines.push(`DOCX (${item.pluginId}): ${relOut}`);

			const aux = (item as { auxiliaryFiles?: unknown }).auxiliaryFiles;
			if (Array.isArray(aux)) {
				for (const auxPath of aux) {
					if (typeof auxPath === "string" && auxPath.length > 0) {
						const relAux = toWorkspaceRelative(workspaceRoot, auxPath);
						docxWritten.push(relAux);
						lines.push(`DOCX ek (${item.pluginId}): ${relAux}`);
					}
				}
			}

			if (Array.isArray(item.warnings)) {
				for (const warning of item.warnings) {
					docxWarnings.push(`DOCX uyarısı (${item.pluginId}): ${warning}`);
				}
			}
		}
		for (const err of docxResult.errors) {
			docxWarnings.push(`DOCX uyarısı (${err.pluginId}): ${err.error}`);
		}
	} catch (error) {
		docxWarnings.push(
			`DOCX dışa aktarma uyarısı: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	return { docxWritten, docxWarnings, lines };
}
