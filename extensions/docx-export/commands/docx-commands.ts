import { existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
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
	const kaeuReady = engines.kaeu ? engines.kaeu.docxJsAvailable : engines.yokTez.docxJsAvailable;
	return [
		`Biçim: ${formatDocxExportLabel(active.format)}`,
		`Profil: ${active.profile}`,
		...(active.citationStyle ? [`Atıf stili: ${active.citationStyle}`] : []),
		...(active.locale ? [`Dil: ${active.locale}`] : []),
		`Teslimde otomatik üretim: ${active.autoOnDeliver ? "açık" : "kapalı"}`,
		`KAEÜ Tez (Node docx): ${kaeuReady ? "hazır (yerleşik)" : "eksik"}`,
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

const DOCX_CITATION_STYLES = ["apa", "isnad", "ieee", "numeric", "vancouver"] as const;
const DOCX_LOCALES = ["tr-TR", "en-US"] as const;
const MENU_FORMAT_ORDER: readonly DocxExportFormat[] = ["kaeu", "yok-tez", "dergipark", "both", "all", "off"];

const getOrderedDocxFormats = (): DocxExportFormat[] => [
	...MENU_FORMAT_ORDER.filter((fmt) => DOCX_EXPORT_FORMATS.includes(fmt)),
	...DOCX_EXPORT_FORMATS.filter((fmt) => !MENU_FORMAT_ORDER.includes(fmt)),
];

async function selectProfileOption(ctx: CommandContext, currentProfile: string): Promise<string | undefined> {
	const builtinChoices = buildBuiltinProfileChoices();
	const baseChoices = builtinChoices.some((opt) => opt.value === currentProfile)
		? builtinChoices
		: [{ label: `Özel profil (${currentProfile})`, value: currentProfile }, ...builtinChoices];
	return selectOption<string>(
		ctx,
		"Varsayılan YÖK / Enstitü tez profili seçin",
		baseChoices.map((opt) => ({
			label: opt.value === currentProfile ? `${opt.label} (mevcut)` : opt.label,
			value: opt.value,
		})),
	);
}

const DOCX_FLAGS: ReadonlyArray<{ flag: string; description: string }> = [
	{ flag: "--bicim", description: "Çıktı biçimi (kaeu, yok-tez, dergipark, both, all, off)" },
	{ flag: "--profil", description: "YÖK / Enstitü tez profili kimliği veya yolu" },
	{ flag: "--stil", description: "Atıf stili (apa, isnad, ieee, numeric, vancouver)" },
	{ flag: "--dil", description: "Belge dili (tr-TR, en-US)" },
	{ flag: "--tez", description: "Tez projesini birleştirip dışa aktar" },
	{ flag: "--kor-hakem", description: "Kör hakemlik kopyası üret" },
	{ flag: "--on-kontrol", description: "Üretim öncesi biçim ön kontrolü çalıştır" },
	{ flag: "--dogrula", description: "Kaynakça DOI/bütünlük doğrulaması çalıştır" },
	{ flag: "--cevrimdisi", description: "Doğrulamada çevrimdışı kipte çalış" },
	{ flag: "--kati", description: "Doğrulama hatasında üretimi durdur" },
	{ flag: "--cikti", description: "Özel çıktı dizini" },
	{ flag: "--rapor", description: "Özel Markdown rapor dosya yolu" },
];

const DOCX_SETTING_SUBCOMMANDS: ReadonlyArray<{ value: string; description: string }> = [
	{ value: "kaeu", description: "KAEÜ Tez DOCX biçimini seç (varsayılan)" },
	{ value: "yok-tez", description: "YÖK Tez DOCX biçimini seç" },
	{ value: "dergipark", description: "DergiPark / TR Dizin DOCX biçimini seç" },
	{ value: "both", description: "Hem YÖK Tez hem DergiPark biçimini seç" },
	{ value: "all", description: "Tümü: KAEÜ + YÖK Tez + DergiPark biçimlerini seç" },
	{ value: "off", description: "Otomatik/varsayılan DOCX üretimini kapat" },
	{ value: "durum", description: "Etkin DOCX ayarlarını ve motor durumunu göster" },
	{ value: "profiller", description: "Yerleşik YÖK / Enstitü tez profillerini listele" },
	{ value: "profil", description: "Varsayılan tez profilini ayarla" },
	{ value: "stil", description: "Varsayılan atıf stilini ayarla" },
	{ value: "dil", description: "Varsayılan belge dilini ayarla" },
	{ value: "otomatik ac", description: "Teslimde otomatik DOCX üretimini aç" },
	{ value: "otomatik kapat", description: "Teslimde otomatik DOCX üretimini kapat" },
];

export type SlugEntry = { slug: string; hasOutput: boolean; hasPaper: boolean; hasThesis: boolean };

function scanMarkdownSlugs(dir: string): string[] {
	if (!existsSync(dir)) return [];
	try {
		return readdirSync(dir, { withFileTypes: true })
			.filter((e) => e.isFile() && e.name.endsWith(".md") && !e.name.endsWith(".provenance.md"))
			.map((e) => e.name.slice(0, -3))
			.filter(Boolean);
	} catch {
		return [];
	}
}

export function listWorkspaceDocxSlugs(workspace: string, thesisOnly = false): SlugEntry[] {
	const map = new Map<string, SlugEntry>();
	const upsert = (slug: string, patch: Partial<SlugEntry>) => {
		const prev = map.get(slug) ?? { slug, hasOutput: false, hasPaper: false, hasThesis: false };
		map.set(slug, { ...prev, ...patch });
	};

	if (!thesisOnly) {
		for (const slug of scanMarkdownSlugs(join(workspace, "outputs"))) upsert(slug, { hasOutput: true });
		for (const slug of scanMarkdownSlugs(join(workspace, "papers"))) upsert(slug, { hasPaper: true });
	}

	const tezDir = join(workspace, "outputs", ".tez");
	if (existsSync(tezDir)) {
		try {
			for (const entry of readdirSync(tezDir, { withFileTypes: true })) {
				if (entry.isDirectory() && existsSync(join(tezDir, entry.name, "tez.json"))) {
					upsert(entry.name, { hasThesis: true });
				}
			}
		} catch {
			// Okunamayan dizini yoksay.
		}
	}

	return [...map.values()].sort((a, b) => a.slug.localeCompare(b.slug));
}

function formatSlugKindLabel(entry: SlugEntry): string {
	const kinds: string[] = [];
	if (entry.hasOutput) kinds.push("çıktı");
	if (entry.hasPaper) kinds.push("taslak (papers)");
	if (entry.hasThesis) kinds.push("tez");
	return kinds.join(" + ");
}

export function resolveDocxReportPath(
	workspace: string,
	parsed: Pick<ParsedDocxCommandArgs, "slug" | "reportPath" | "thesisMode">,
): string | undefined {
	if (parsed.reportPath || parsed.thesisMode || !parsed.slug) return parsed.reportPath;
	const root = resolveWorkspaceRoot(workspace);
	if (existsSync(join(root, "outputs", `${parsed.slug}.md`))) return undefined;
	const paperRelPath = `papers/${parsed.slug}.md`;
	return existsSync(join(root, paperRelPath)) ? paperRelPath : undefined;
}

function getDocxArgumentCompletions(prefix: string) {
	const ayarPrefixMatch = /^(\s*ayar\s+)([\s\S]*)$/iu.exec(prefix);
	if (ayarPrefixMatch) {
		const [, ayarBase, afterAyar] = ayarPrefixMatch;
		const subItems = getDocxSettingsArgumentCompletions(afterAyar);
		if (!subItems) return null;
		return subItems.map((item) => ({
			...item,
			value: `${ayarBase}${item.value}`,
		}));
	}

	const hasTrailingSpace = /\s$/u.test(prefix);
	const rawTokens = prefix.trim().split(/\s+/u).filter(Boolean);
	const currentToken = hasTrailingSpace ? "" : (rawTokens[rawTokens.length - 1] ?? "");
	const prevToken = hasTrailingSpace
		? (rawTokens[rawTokens.length - 1] ?? "")
		: (rawTokens[rawTokens.length - 2] ?? "");
	const basePrefix = hasTrailingSpace ? prefix : prefix.slice(0, prefix.length - currentToken.length);

	const eqIdx = currentToken.indexOf("=");
	const valueFlag = eqIdx !== -1 ? currentToken.slice(0, eqIdx) : prevToken;
	const valueQuery = (eqIdx !== -1 ? currentToken.slice(eqIdx + 1) : currentToken).toLowerCase();
	const valueBase = eqIdx !== -1 ? `${basePrefix}${valueFlag}=` : basePrefix;

	const filterAndMap = (candidates: ReadonlyArray<{ value: string; description?: string }>) => {
		const matched = candidates.filter((item) => !valueQuery || item.value.toLowerCase().startsWith(valueQuery));
		if (matched.length === 0) return null;
		return matched.map((item) => ({
			value: `${valueBase}${item.value}`,
			label: item.value,
			...(item.description ? { description: item.description } : {}),
		}));
	};

	if (valueFlag === "--profil") {
		try {
			const profiles = listBuiltinDocxProfiles(APP_ROOT).map((p) => ({
				value: p.id,
				description: `${p.name} (${p.institution})`,
			}));
			return filterAndMap(profiles);
		} catch {
			return null;
		}
	}
	if (valueFlag === "--stil") {
		return filterAndMap(DOCX_CITATION_STYLES.map((s) => ({ value: s, description: `Atıf stili: ${s}` })));
	}
	if (valueFlag === "--dil") {
		return filterAndMap(DOCX_LOCALES.map((loc) => ({ value: loc, description: loc === "tr-TR" ? "Türkçe" : "İngilizce" })));
	}
	if (valueFlag === "--bicim" || valueFlag === "-b") {
		return filterAndMap(getOrderedDocxFormats().map((fmt) => ({ value: fmt, description: formatDocxExportLabel(fmt) })));
	}

	const completedTokens = hasTrailingSpace ? rawTokens : rawTokens.slice(0, -1);
	const hasPositionalSlug = completedTokens.some((tok, idx) => {
		if (tok.startsWith("-")) return false;
		const prev = completedTokens[idx - 1];
		if (prev && ["--bicim", "-b", "--profil", "--stil", "--dil", "--cikti", "-o", "--rapor", "-r"].includes(prev)) {
			return false;
		}
		return true;
	});

	const query = currentToken.toLowerCase();
	const items: Array<{ value: string; label: string; description?: string }> = [];
	if (!currentToken.startsWith("-")) {
		if (hasPositionalSlug) {
			for (const fmt of getOrderedDocxFormats()) {
				if (!query || fmt.toLowerCase().startsWith(query)) {
					items.push({ value: `${basePrefix}${fmt}`, label: fmt, description: formatDocxExportLabel(fmt) });
				}
			}
		} else {
			if (completedTokens.length === 0 && (!query || "ayar".startsWith(query))) {
				items.push({
					value: `${basePrefix}ayar`,
					label: "ayar",
					description: "DOCX biçim, profil, stil ve otomatik üretim ayarlarını yönetir",
				});
			}
			for (const entry of listWorkspaceDocxSlugs(process.cwd(), completedTokens.includes("--tez"))) {
				if (!query || entry.slug.toLowerCase().startsWith(query)) {
					items.push({
						value: `${basePrefix}${entry.slug}`,
						label: entry.slug,
						description: formatSlugKindLabel(entry),
					});
				}
			}
		}
	}
	for (const f of DOCX_FLAGS) {
		if (!query || f.flag.toLowerCase().startsWith(query)) {
			items.push({ value: `${basePrefix}${f.flag}`, label: f.flag, description: f.description });
		}
	}
	return items.length > 0 ? items : null;
}

function getDocxSettingsArgumentCompletions(prefix: string) {
	const trimmedStart = prefix.replace(/^\s+/u, "");
	const subMatch = /^((?:--)?(?:stil|dil|profil))\s+(.*)$/iu.exec(trimmedStart);
	if (subMatch) {
		const cmd = subMatch[1].toLowerCase().replace(/^--/u, "");
		const valQuery = subMatch[2].toLowerCase();
		const leading = prefix.slice(0, prefix.length - trimmedStart.length);
		const base = `${leading}${subMatch[1]} `;

		const mapItems = (candidates: ReadonlyArray<{ value: string; description?: string }>) => {
			const matched = candidates.filter((item) => !valQuery || item.value.toLowerCase().startsWith(valQuery));
			if (matched.length === 0) return null;
			return matched.map((item) => ({
				value: `${base}${item.value}`,
				label: item.value,
				...(item.description ? { description: item.description } : {}),
			}));
		};

		if (cmd === "stil") {
			return mapItems(DOCX_CITATION_STYLES.map((s) => ({ value: s, description: `Atıf stili: ${s}` })));
		}
		if (cmd === "dil") {
			return mapItems(DOCX_LOCALES.map((loc) => ({ value: loc, description: loc === "tr-TR" ? "Türkçe" : "İngilizce" })));
		}
		if (cmd === "profil") {
			try {
				return mapItems(
					listBuiltinDocxProfiles(APP_ROOT).map((p) => ({
						value: p.id,
						description: `${p.name} (${p.institution})`,
					})),
				);
			} catch {
				return null;
			}
		}
	}

	const query = trimmedStart.toLowerCase();
	const matches = DOCX_SETTING_SUBCOMMANDS.filter((item) => !query || item.value.toLowerCase().startsWith(query));
	return matches.length > 0
		? matches.map((item) => ({ value: item.value, label: item.value, description: item.description }))
		: null;
}

async function handleDocxSettingsCommand(args: string, ctx: CommandContext): Promise<void> {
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
			getOrderedDocxFormats().map((fmt) => ({
				label: fmt === current.format ? `${formatDocxExportLabel(fmt)} (mevcut)` : formatDocxExportLabel(fmt),
				value: fmt,
			})),
		);
		if (selectedFormat === undefined) return;

		let nextProfile = current.profile;
		let nextAuto = current.autoOnDeliver;
		if (selectedFormat === "kaeu") {
			nextProfile = "kaeu";
		} else if (selectedFormat === "yok-tez" || selectedFormat === "both" || selectedFormat === "all") {
			const profileChoice = await selectProfileOption(ctx, current.profile);
			if (profileChoice !== undefined) nextProfile = profileChoice;
		}
		if (selectedFormat !== "off") {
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
		if (ctx.hasUI && typeof ctx.ui?.select === "function") {
			const current = getConfiguredDocxExport(settingsPath);
			const selected = await selectOption<string>(
				ctx,
				"DOCX atıf stili seçin",
				DOCX_CITATION_STYLES.map((style) => ({
					label: style === current.citationStyle ? `${style} (mevcut)` : style,
					value: style,
				})),
			);
			if (!selected) return;
			const saved = setConfiguredDocxExport(settingsPath, { citationStyle: selected });
			ctx.ui.notify(`DOCX atıf stili ${saved.citationStyle} olarak ayarlandı.`, "info");
			return;
		}
		ctx.ui.notify("Kullanım: /docx ayar stil <apa|isnad|ieee|numeric|vancouver>", "error");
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
		if (ctx.hasUI && typeof ctx.ui?.select === "function") {
			const current = getConfiguredDocxExport(settingsPath);
			const selected = await selectOption<string>(
				ctx,
				"DOCX dili seçin",
				DOCX_LOCALES.map((loc) => ({
					label: loc === current.locale ? `${loc} (mevcut)` : loc,
					value: loc,
				})),
			);
			if (!selected) return;
			const saved = setConfiguredDocxExport(settingsPath, { locale: selected });
			ctx.ui.notify(`DOCX dili ${saved.locale} olarak ayarlandı.`, "info");
			return;
		}
		ctx.ui.notify("Kullanım: /docx ayar dil <tr-TR|en-US>", "error");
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
		if (ctx.hasUI && typeof ctx.ui?.select === "function") {
			const current = getConfiguredDocxExport(settingsPath);
			const selected = await selectProfileOption(ctx, current.profile);
			if (!selected) return;
			const saved = setConfiguredDocxExport(settingsPath, { profile: selected });
			ctx.ui.notify(`DOCX tez profili ${saved.profile} olarak ayarlandı (biçim: ${formatDocxExportLabel(saved.format)}).`, "info");
			return;
		}
		ctx.ui.notify("Kullanım: /docx ayar profil <id|yol>", "error");
		return;
	}
	const profileMatch = /^(?:--)?profil(?:=|\s+)(.+)$/iu.exec(rawTrimmed);
	if (profileMatch) {
		const nextProfile = profileMatch[1].trim();
		if (!nextProfile) {
			ctx.ui.notify("Kullanım: /docx ayar profil <id|yol>", "error");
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
			"Geçersiz değer. `durum`, `profiller`, `kaeu`, `yok-tez`, `dergipark`, `both`, `all`, `off`, `profil <id|yol>`, `stil <stil>`, `dil <tr-TR|en-US>`, `otomatik ac` veya `otomatik kapat` kullanın.",
			"error",
		);
		return;
	}

	const saved = setConfiguredDocxExport(settingsPath, {
		format: normalized,
		...(normalized === "kaeu" ? { profile: "kaeu" } : {}),
	});
	ctx.ui.notify(`DOCX biçimi ${formatDocxExportLabel(saved.format)} olarak ayarlandı (profil: ${saved.profile}).`, "info");
}

export function registerDocxCommands(pi: ExtensionAPI): void {
	pi.registerCommand("docx", {
		description: "Yayınlanmış literatür veya tez çıktısını KAEÜ Tez, YÖK Tez ve/veya DergiPark DOCX biçiminde dışa aktarır; `/docx ayar` ile DOCX ayarlarını yönetir.",
		getArgumentCompletions: getDocxArgumentCompletions,
		handler: async (args, ctx) => {
			const ayarMatch = /^ayar(?:\s+([\s\S]*))?$/iu.exec(args.trim());
			if (ayarMatch) {
				await handleDocxSettingsCommand(ayarMatch[1] ?? "", ctx);
				return;
			}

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
			if (!parsed.slug && !parsed.reportPath) {
				if (ctx.hasUI && typeof ctx.ui?.select === "function") {
					const slugEntries = listWorkspaceDocxSlugs(ctx.cwd, Boolean(parsed.thesisMode));
					if (slugEntries.length === 0) {
						ctx.ui.notify(
							parsed.thesisMode
								? "Dışa aktarılacak tez projesi (outputs/.tez/*/tez.json) bulunamadı."
								: "Dışa aktarılacak çıktı (outputs/*.md, papers/*.md) veya tez projesi bulunamadı.",
							"info",
						);
						return;
					}
					const selectedSlug = await selectOption<string>(
						ctx,
						parsed.thesisMode ? "Dışa aktarılacak tez projesini seçin" : "DOCX olarak dışa aktarılacak çıktıyı seçin",
						slugEntries.map((entry) => ({
							label: `${entry.slug} (${formatSlugKindLabel(entry)})`,
							value: entry.slug,
						})),
					);
					if (!selectedSlug) return;
					parsed.slug = selectedSlug;
				} else if (parsed.thesisMode) {
					ctx.ui.notify("Kullanım: /docx <slug> --tez [kaeu|yok-tez|dergipark|both|all] [--profil <id|yol>] [--stil <stil>] [--dil <tr-TR|en-US>]", "error");
					return;
				} else {
					ctx.ui.notify(
						`Kullanım: /docx <slug> [kaeu|yok-tez|dergipark|both|all] [--profil <id|yol>] [--stil <apa|isnad|ieee|numeric|vancouver>] [--dil <tr-TR|en-US>] [--kor-hakem] [--on-kontrol] [--dogrula] [--cevrimdisi] [--kati] [--cikti <dizin>] [--rapor <yol> | --tez] | /docx ayar [durum|profiller|kaeu|yok-tez|dergipark|both|all|off|profil|stil|dil|otomatik ac|otomatik kapat] — Etkin ayar: ${formatDocxExportLabel(active.format)} · Profil: ${active.profile} (teslimde otomatik: ${active.autoOnDeliver ? "açık" : "kapalı"})`,
						"info",
					);
					return;
				}
			}

			const targetFormat = parsed.format ?? active.format;
			const plugins = expandFormatToPlugins(targetFormat);
			if (plugins.length === 0) {
				ctx.ui.notify("DOCX dışa aktarma kapalı (off). Biçim seçmek için `/docx ayar` kullanın veya `/docx <slug> kaeu|yok-tez|dergipark|both|all` yazın.", "info");
				return;
			}

			try {
				let reportPath = resolveDocxReportPath(ctx.cwd, parsed);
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
		description: "DOCX biçimini, tez profilini, atıf stilini, dilini, motor durumunu ve yerleşik profilleri yönetir (/docx ayar takma adı).",
		getArgumentCompletions: getDocxSettingsArgumentCompletions,
		handler: async (args, ctx) => {
			await handleDocxSettingsCommand(args, ctx);
		},
	});
}
