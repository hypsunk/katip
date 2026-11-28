import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";

import { parseKatipWorkspace } from "../../../dist/docx/parser.js";
import { formatPreflightReportTurkish } from "../../../dist/docx/preflight.js";
import { listBuiltinDocxProfiles, loadDocxProfile } from "../../../dist/docx/profiles.js";
import { detectDocxEngines, exportLiteraturDocx } from "../../../dist/docx/registry.js";
import {
	expandFormatToPlugins,
	formatDocxExportLabel,
	getConfiguredDocxExport,
	normalizeDocxCitationStyle,
	normalizeDocxExportFormat,
	normalizeDocxLocale,
	resolveActiveDocxExport,
	setConfiguredDocxExport,
} from "../../../dist/docx/settings.js";
import { DOCX_EXPORT_FORMATS, type DocxExportFormat } from "../../../dist/docx/types.js";
import {
	formatIntegrityReportTurkish,
	verifyReferencesIntegrity,
	type ReferenceIntegrityInput,
} from "../../../scripts/lib/research/doi-integrity.mjs";
import { readReferenceLibrary } from "../../../scripts/lib/research/reference-library.mjs";
import { assembleThesis } from "../../../scripts/lib/research/thesis-assembler.mjs";
import { readJsonFile, resolveWorkspaceRoot } from "../../../scripts/lib/research/workspace.mjs";

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

type CommandContext = Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1];
type SelectOption<T> = { label: string; value: T };

const resolveKatipSettingsPath = (): string => resolve(getAgentDir(), "settings.json");

async function selectOption<T>(ctx: CommandContext, title: string, options: SelectOption<T>[]): Promise<T | undefined> {
	const selected = await ctx.ui.select(title, options.map((o) => o.label));
	if (!selected) return undefined;
	return options.find((o) => o.label === selected)?.value;
}

export interface ParsedDocxCommandArgs {
	slug?: string;
	format?: DocxExportFormat;
	profile?: string;
	citationStyle?: string;
	locale?: string;
	outDir?: string;
	reportPath?: string;
	thesisMode?: boolean;
	blindReview?: boolean;
	preflight?: boolean;
	verify?: boolean;
	offlineOnly?: boolean;
	strict?: boolean;
	error?: string;
}

function takeFlagValue(tokens: string[], index: number, flag: string): { value?: string; nextIndex: number; error?: string } {
	const token = tokens[index];
	const eqIdx = token.indexOf("=");
	if (eqIdx !== -1) {
		const value = token.slice(eqIdx + 1).trim();
		return value ? { value, nextIndex: index } : { nextIndex: index, error: `${flag} için değer gerekli.` };
	}
	const next = tokens[index + 1];
	if (!next || next.startsWith("-")) return { nextIndex: index, error: `${flag} için değer gerekli.` };
	return { value: next.trim(), nextIndex: index + 1 };
}

const BOOL_FLAGS: Readonly<Record<string, keyof Pick<ParsedDocxCommandArgs, "thesisMode" | "blindReview" | "preflight" | "verify" | "offlineOnly" | "strict">>> = {
	"--tez": "thesisMode",
	"--kor-hakem": "blindReview",
	"--on-kontrol": "preflight",
	"--dogrula": "verify",
	"--cevrimdisi": "offlineOnly",
	"--kati": "strict",
	"--strict": "strict",
};

export function parseDocxArgs(rawArgs: string): ParsedDocxCommandArgs {
	const tokens = rawArgs.trim().split(/\s+/u).filter(Boolean);
	const out: ParsedDocxCommandArgs = {};

	for (let i = 0; i < tokens.length; i += 1) {
		const token = tokens[i];
		const flag = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;

		if (flag in BOOL_FLAGS && !token.includes("=")) {
			out[BOOL_FLAGS[flag]] = true;
		} else if (flag === "--bicim" || flag === "-b") {
			const res = takeFlagValue(tokens, i, flag);
			if (res.error) return { error: res.error };
			const normalized = normalizeDocxExportFormat(res.value);
			if (!normalized) return { error: `Geçersiz --bicim değeri: ${res.value}` };
			out.format = normalized;
			i = res.nextIndex;
		} else if (flag === "--profil" || flag === "--cikti" || flag === "-o" || flag === "--rapor" || flag === "-r") {
			const res = takeFlagValue(tokens, i, flag);
			if (res.error) return { error: res.error };
			if (flag === "--profil") out.profile = res.value;
			else if (flag === "--cikti" || flag === "-o") out.outDir = res.value;
			else out.reportPath = res.value;
			i = res.nextIndex;
		} else if (flag === "--stil") {
			const res = takeFlagValue(tokens, i, flag);
			if (res.error) return { error: res.error };
			const normalized = normalizeDocxCitationStyle(res.value);
			if (!normalized) return { error: `Geçersiz --stil değeri: ${res.value}. Desteklenenler: apa, isnad, ieee, numeric, vancouver.` };
			out.citationStyle = normalized;
			i = res.nextIndex;
		} else if (flag === "--dil") {
			const res = takeFlagValue(tokens, i, flag);
			if (res.error) return { error: res.error };
			const normalized = normalizeDocxLocale(res.value);
			if (!normalized || (normalized !== "tr-TR" && normalized !== "en-US")) {
				return { error: `Geçersiz --dil değeri: ${res.value}. Desteklenenler: tr-TR, en-US.` };
			}
			out.locale = normalized;
			i = res.nextIndex;
		} else if (token.startsWith("-")) {
			return { error: `Bilinmeyen bayrak: ${token}` };
		} else {
			const maybeFormat = normalizeDocxExportFormat(token);
			if (maybeFormat && out.slug && !out.format) out.format = maybeFormat;
			else if (!out.slug) out.slug = token;
			else return { error: `Bilinmeyen argüman: ${token}` };
		}
	}

	return out;
}

function collectSourcesForVerification(
	workspace: string,
	slug: string | undefined,
	reportPath: string | undefined,
	inventoryRelPath: string | undefined,
): ReferenceIntegrityInput[] {
	const root = resolveWorkspaceRoot(workspace);
	if (inventoryRelPath) {
		const invAbs = resolve(root, inventoryRelPath);
		if (existsSync(invAbs)) {
			const inv = readJsonFile(invAbs) as { sources?: ReferenceIntegrityInput[]; records?: ReferenceIntegrityInput[] };
			const items = Array.isArray(inv.sources) && inv.sources.length > 0 ? inv.sources : Array.isArray(inv.records) ? inv.records : [];
			if (items.length > 0) return items;
		}
	}
	try {
		const ir = parseKatipWorkspace({ workspace: root, slug, reportPath });
		if (ir.sources.length > 0) {
			return ir.sources.map((src) => ({ citekey: src.citekey, title: src.title, doi: src.doi, url: src.url }));
		}
	} catch {
		// IR parse edilemezse yerel referans kütüphanesine düş.
	}
	return readReferenceLibrary(root).entries.map((entry) => ({
		citekey: entry.citekey, title: entry.title, doi: entry.doi, url: entry.url,
	}));
}

function formatSettingsStatus(settingsPath: string): string {
	const active = resolveActiveDocxExport(settingsPath);
	const engines = detectDocxEngines(APP_ROOT);
	return [
		`Biçim: ${formatDocxExportLabel(active.format)}`,
		`Profil: ${active.profile}`,
		...(active.citationStyle ? [`Atıf stili: ${active.citationStyle}`] : []),
		...(active.locale ? [`Dil: ${active.locale}`] : []),
		`Teslimde otomatik üretim: ${active.autoOnDeliver ? "açık" : "kapalı"}`,
		`YÖK Tez (Node docx): ${engines.yokTez.docxJsAvailable ? "hazır (yerleşik)" : "eksik"}`,
		`DergiPark (Python + matplotlib): ${
			engines.dergipark.ok
				? `hazır (Python ${engines.dergipark.pythonVersion ?? "?"})`
				: `eksik (${engines.dergipark.installHint ?? "pip install python-docx lxml matplotlib"})`
		}`,
	].join("\n");
}

function buildBuiltinProfileChoices(): SelectOption<string>[] {
	return listBuiltinDocxProfiles(APP_ROOT).map((p) => ({
		label: `${p.name} (${p.id})${p.id === "kaeu" ? " [varsayılan]" : ""}`,
		value: p.id,
	}));
}

export function registerDocxCommands(pi: ExtensionAPI): void {
	pi.registerCommand("docx", {
		description: "Yayınlanmış literatür veya tez çıktısını YÖK Tez ve/veya DergiPark DOCX biçiminde dışa aktarır.",
		handler: async (args, ctx) => {
			const settingsPath = resolveKatipSettingsPath();
			const active = resolveActiveDocxExport(settingsPath);
			const parsed = parseDocxArgs(args);

			if (parsed.error) {
				ctx.ui.notify(parsed.error, "error");
				return;
			}
			if (parsed.thesisMode && parsed.reportPath) {
				ctx.ui.notify("DOCX üretim hatası: --tez ve --rapor birlikte kullanılamaz.", "error");
				return;
			}
			if (parsed.thesisMode && !parsed.slug) {
				ctx.ui.notify("Kullanım: /docx <slug> --tez [yok-tez|dergipark|both] [--profil <id|yol>] [--stil <stil>] [--dil <tr-TR|en-US>]", "error");
				return;
			}
			if (!parsed.slug && !parsed.reportPath) {
				ctx.ui.notify(
					`Kullanım: /docx <slug> [yok-tez|dergipark|both] [--profil <id|yol>] [--stil <apa|isnad|ieee|numeric|vancouver>] [--dil <tr-TR|en-US>] [--kor-hakem] [--on-kontrol] [--dogrula] [--cevrimdisi] [--kati] [--cikti <dizin>] [--rapor <yol> | --tez] — Etkin ayar: ${formatDocxExportLabel(active.format)} · Profil: ${active.profile} (teslimde otomatik: ${active.autoOnDeliver ? "açık" : "kapalı"})`,
					"info",
				);
				return;
			}

			const targetFormat = parsed.format ?? active.format;
			const plugins = expandFormatToPlugins(targetFormat);
			if (plugins.length === 0) {
				ctx.ui.notify("DOCX dışa aktarma kapalı (off). Biçim seçmek için `/docx-ayar` kullanın veya `/docx <slug> yok-tez|dergipark|both` yazın.", "info");
				return;
			}

			try {
				let reportPath = parsed.reportPath;
				let assembledInventoryPath: string | undefined;
				let profile = parsed.profile;
				let citationStyle = parsed.citationStyle;
				let locale = parsed.locale;
				const lines: string[] = [];

				if (parsed.thesisMode && parsed.slug) {
					const assembled = assembleThesis({
						workspace: ctx.cwd,
						slug: parsed.slug,
						...(citationStyle ? { citationStyle } : {}),
						...(locale ? { locale } : {}),
					});
					reportPath = assembled.outputPath;
					assembledInventoryPath = assembled.inventoryPath;
					profile = profile ?? assembled.profile;
					citationStyle = citationStyle ?? assembled.citationStyle;
					locale = locale ?? assembled.locale;
					if (assembled.unresolvedCitekeys.length > 0) {
						lines.push(`Uyarı (tez): çözülemeyen atıf anahtarları: ${assembled.unresolvedCitekeys.map((k) => `@${k}`).join(", ")}`);
					}
				}

				if (parsed.verify) {
					const entries = collectSourcesForVerification(ctx.cwd, parsed.slug, reportPath, assembledInventoryPath);
					const report = await verifyReferencesIntegrity(entries, { ...(parsed.offlineOnly ? { offlineOnly: true } : {}) });
					lines.push(formatIntegrityReportTurkish(report));
					if (report.summary.retracted > 0 || report.summary.notFound > 0) {
						lines.push(`Uyarı (DOCX doğrulama): ${report.summary.retracted} geri çekilmiş ve ${report.summary.notFound} bulunamayan kaynak saptandı.`);
						if (parsed.strict) {
							ctx.ui.notify(lines.join("\n"), "error");
							return;
						}
					}
				}

				const runResult = await exportLiteraturDocx({
					workspace: ctx.cwd,
					slug: parsed.slug,
					reportPath,
					outDir: parsed.outDir,
					formats: plugins,
					appRoot: APP_ROOT,
					profile: profile ?? active.profile,
					...(citationStyle ?? active.citationStyle ? { citationStyle: citationStyle ?? active.citationStyle } : {}),
					...(locale ?? active.locale ? { locale: locale ?? active.locale } : {}),
					...(parsed.blindReview ?? active.blindReview ? { blindReview: true } : {}),
					...(parsed.preflight ?? active.preflight ? { preflight: true } : {}),
				});

				for (const item of runResult.results) {
					lines.push(`${item.pluginId}: ${item.outputPath}`);
					if (item.blindReviewPath) lines.push(`  Kör hakemlik kopyası: ${item.blindReviewPath}`);
					if (item.preflight) lines.push(formatPreflightReportTurkish(item.preflight));
					for (const warn of item.warnings ?? []) lines.push(`Uyarı (${item.pluginId}): ${warn}`);
				}
				for (const err of runResult.errors) {
					lines.push(`${err.pluginId} HATA: ${err.error}`);
				}

				if (lines.length === 0) {
					ctx.ui.notify("DOCX üretilemedi.", "error");
					return;
				}
				ctx.ui.notify(lines.join("\n"), runResult.errors.length > 0 ? "warning" : "info");
			} catch (error) {
				ctx.ui.notify(`DOCX dışa aktarma hatası: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});

	pi.registerCommand("docx-ayar", {
		description: "DOCX biçimini, tez profilini, atıf stilini, dilini, motor durumunu ve yerleşik profilleri yönetir.",
		handler: async (args, ctx) => {
			const settingsPath = resolveKatipSettingsPath();
			const rawTrimmed = args.trim();
			const trimmed = rawTrimmed.toLowerCase();

			if (!rawTrimmed) {
				const current = getConfiguredDocxExport(settingsPath);
				if (!ctx.hasUI) {
					ctx.ui.notify(formatSettingsStatus(settingsPath), "info");
					return;
				}

				const selectedFormat = await selectOption<DocxExportFormat>(
					ctx,
					"DOCX dışa aktarma biçimi seçin",
					DOCX_EXPORT_FORMATS.map((fmt) => ({
						label: fmt === current.format ? `${formatDocxExportLabel(fmt)} (mevcut)` : formatDocxExportLabel(fmt),
						value: fmt,
					})),
				);
				if (selectedFormat === undefined) return;

				let nextProfile = current.profile;
				let nextAuto = current.autoOnDeliver;
				if (selectedFormat !== "off") {
					const builtinChoices = buildBuiltinProfileChoices();
					const baseProfileChoices = builtinChoices.some((opt) => opt.value === current.profile)
						? builtinChoices
						: [{ label: `Özel profil (${current.profile})`, value: current.profile }, ...builtinChoices];
					const profileChoice = await selectOption<string>(
						ctx,
						"Varsayılan YÖK / Enstitü tez profili seçin",
						baseProfileChoices.map((opt) => ({
							label: opt.value === current.profile ? `${opt.label} (mevcut)` : opt.label,
							value: opt.value,
						})),
					);
					if (profileChoice !== undefined) nextProfile = profileChoice;

					const autoChoice = await selectOption<boolean>(
						ctx,
						"Literatür tesliminde otomatik DOCX üretilsin mi?",
						[
							{ label: current.autoOnDeliver ? "Açık (mevcut)" : "Açık", value: true },
							{ label: !current.autoOnDeliver ? "Kapalı (mevcut)" : "Kapalı", value: false },
						],
					);
					if (autoChoice !== undefined) nextAuto = autoChoice;
				}

				const saved = setConfiguredDocxExport(settingsPath, { format: selectedFormat, autoOnDeliver: nextAuto, profile: nextProfile });
				ctx.ui.notify(
					`DOCX ayarı kaydedildi: ${formatDocxExportLabel(saved.format)} · Profil: ${saved.profile} · Teslimde otomatik: ${saved.autoOnDeliver ? "açık" : "kapalı"}`,
					"info",
				);
				return;
			}

			if (trimmed === "durum") {
				ctx.ui.notify(formatSettingsStatus(settingsPath), "info");
				return;
			}

			if (trimmed === "profiller") {
				try {
					const profiles = listBuiltinDocxProfiles(APP_ROOT);
					const listLines = [
						`Yerleşik DOCX profilleri (${profiles.length}):`,
						...profiles.map((p) => `- ${p.id}: ${p.name} (${p.institution}) · varsayılan atıf stili: ${p.citationStyle}`),
					];
					ctx.ui.notify(listLines.join("\n"), "info");
				} catch (error) {
					ctx.ui.notify(`DOCX profil listesi alınamadı: ${error instanceof Error ? error.message : String(error)}`, "error");
				}
				return;
			}

			if (trimmed === "stil" || trimmed === "--stil") {
				ctx.ui.notify("Kullanım: /docx-ayar stil <apa|isnad|ieee|numeric|vancouver>", "error");
				return;
			}
			const styleMatch = /^(?:--)?stil(?:=|\s+)(.+)$/iu.exec(rawTrimmed);
			if (styleMatch) {
				const normalizedStyle = normalizeDocxCitationStyle(styleMatch[1]);
				if (!normalizedStyle) {
					ctx.ui.notify(`Geçersiz atıf stili: ${styleMatch[1].trim()}. Desteklenenler: apa, isnad, ieee, numeric, vancouver.`, "error");
					return;
				}
				const saved = setConfiguredDocxExport(settingsPath, { citationStyle: normalizedStyle });
				ctx.ui.notify(`DOCX atıf stili ${saved.citationStyle} olarak ayarlandı.`, "info");
				return;
			}

			if (trimmed === "dil" || trimmed === "--dil") {
				ctx.ui.notify("Kullanım: /docx-ayar dil <tr-TR|en-US>", "error");
				return;
			}
			const localeMatch = /^(?:--)?dil(?:=|\s+)(.+)$/iu.exec(rawTrimmed);
			if (localeMatch) {
				const normalizedLocale = normalizeDocxLocale(localeMatch[1]);
				if (!normalizedLocale || (normalizedLocale !== "tr-TR" && normalizedLocale !== "en-US")) {
					ctx.ui.notify(`Geçersiz dil: ${localeMatch[1].trim()}. Desteklenenler: tr-TR, en-US.`, "error");
					return;
				}
				const saved = setConfiguredDocxExport(settingsPath, { locale: normalizedLocale });
				ctx.ui.notify(`DOCX dili ${saved.locale} olarak ayarlandı.`, "info");
				return;
			}

			if (trimmed === "profil" || trimmed === "--profil") {
				ctx.ui.notify("Kullanım: /docx-ayar profil <id|yol>", "error");
				return;
			}
			const profileMatch = /^(?:--)?profil(?:=|\s+)(.+)$/iu.exec(rawTrimmed);
			if (profileMatch) {
				const nextProfile = profileMatch[1].trim();
				if (!nextProfile) {
					ctx.ui.notify("Kullanım: /docx-ayar profil <id|yol>", "error");
					return;
				}
				try {
					loadDocxProfile({ profile: nextProfile, appRoot: APP_ROOT, workspace: ctx.cwd });
				} catch (error) {
					ctx.ui.notify(`Geçersiz DOCX profili: ${error instanceof Error ? error.message : String(error)}`, "error");
					return;
				}
				const saved = setConfiguredDocxExport(settingsPath, { profile: nextProfile });
				ctx.ui.notify(`DOCX tez profili ${saved.profile} olarak ayarlandı (biçim: ${formatDocxExportLabel(saved.format)}).`, "info");
				return;
			}

			if (trimmed === "otomatik ac" || trimmed === "otomatik aç") {
				const saved = setConfiguredDocxExport(settingsPath, { autoOnDeliver: true });
				ctx.ui.notify(`Teslimde otomatik DOCX üretimi açıldı (biçim: ${formatDocxExportLabel(saved.format)} · profil: ${saved.profile}).`, "info");
				return;
			}

			if (trimmed === "otomatik kapat") {
				const saved = setConfiguredDocxExport(settingsPath, { autoOnDeliver: false });
				ctx.ui.notify(`Teslimde otomatik DOCX üretimi kapatıldı (biçim: ${formatDocxExportLabel(saved.format)} · profil: ${saved.profile}).`, "info");
				return;
			}

			const normalized = normalizeDocxExportFormat(trimmed);
			if (!normalized) {
				ctx.ui.notify(
					"Geçersiz değer. `durum`, `profiller`, `off`, `yok-tez`, `dergipark`, `both`, `profil <id|yol>`, `stil <stil>`, `dil <tr-TR|en-US>`, `otomatik ac` veya `otomatik kapat` kullanın.",
					"error",
				);
				return;
			}

			const saved = setConfiguredDocxExport(settingsPath, { format: normalized });
			ctx.ui.notify(`DOCX biçimi ${formatDocxExportLabel(saved.format)} olarak ayarlandı (profil: ${saved.profile}).`, "info");
		},
	});
}
