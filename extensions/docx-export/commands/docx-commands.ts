import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";

import { tryResolveDocxReportPath } from "../../../dist/docx/report-paths.js";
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
import { DOCX_EXPORT_FORMATS, type DocxExportFormat, type DocxIr } from "../../../dist/docx/types.js";
import { readJsonFile, resolveWorkspaceRoot } from "../../../scripts/lib/research/workspace.mjs";
import { resolveKatipAppRoot } from "../../research-tools/shared.js";
import { CommandCancelledError, withCommandSpinner } from "../../research-tools/ui/command-progress.js";
import { labelDocxModeTr } from "../../research-tools/ui/labels-tr.js";
import { sendKatipReport } from "../../research-tools/ui/message-renderers.js";
import { publishNextSteps } from "../../research-tools/ui/next-steps-widget.js";
import { canUseTuiOverlay } from "../../research-tools/ui/tui-guard.js";

const APP_ROOT = resolveKatipAppRoot(import.meta.url);

const BUILTIN_PROFILE_COMPLETIONS: ReadonlyArray<{ value: string; description: string }> = [
	{ value: "kaeu", description: "KAEÜ Tez Yazım Kılavuzu (T.C. Kırşehir Ahi Evran Üniversitesi)" },
	{ value: "yok-varsayilan", description: "YÖK Varsayılan Tez Profili (YÖK Ulusal Tez Merkezi)" },
	{ value: "itu", description: "İTÜ Tez Yazım Kılavuzu (İstanbul Teknik Üniversitesi)" },
	{ value: "odtu", description: "ODTÜ Tez Yazım Kılavuzu (Orta Doğu Teknik Üniversitesi)" },
	{ value: "hacettepe", description: "Hacettepe Tez Yazım Kılavuzu (Hacettepe Üniversitesi)" },
];

type CommandContext = Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1];
type SelectOption<T> = { label: string; value: T };

const resolveKatipSettingsPath = (): string => resolve(getAgentDir(), "settings.json");

async function selectOption<T>(ctx: CommandContext, title: string, options: SelectOption<T>[]): Promise<T | undefined> {
	if (canUseTuiOverlay(ctx)) {
		const { openSearchableOverlay } = await import("../../research-tools/ui/overlay-picker.js");
		return openSearchableOverlay<T>(ctx, {
			title,
			placeholder: "Seçenek filtrele...",
			items: options.map((o) => ({ value: o.value, label: o.label, category: "Seçenekler" })),
		});
	}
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

async function collectSourcesForVerification(
	workspace: string,
	slug: string | undefined,
	reportPath: string | undefined,
	inventoryRelPath: string | undefined,
): Promise<{ entries: unknown[]; parsedIr?: DocxIr }> {
	const root = resolveWorkspaceRoot(workspace);
	if (inventoryRelPath) {
		const invAbs = resolve(root, inventoryRelPath);
		if (existsSync(invAbs)) {
			const inv = readJsonFile(invAbs) as { sources?: unknown[]; records?: unknown[] };
			const items = Array.isArray(inv.sources) && inv.sources.length > 0 ? inv.sources : Array.isArray(inv.records) ? inv.records : [];
			if (items.length > 0) return { entries: items };
		}
	}
	try {
		const { parseKatipWorkspace } = await import("../../../dist/docx/parser.js");
		const ir = parseKatipWorkspace({ workspace: root, slug, reportPath });
		if (ir.sources.length > 0) return { entries: ir.sources, parsedIr: ir };
	} catch {
		// IR parse edilemezse yerel referans kütüphanesine düş.
	}
	const { readReferenceLibrary } = await import("../../../scripts/lib/research/reference-library-store.mjs");
	return { entries: readReferenceLibrary(root).entries };
}

async function formatSettingsStatus(settingsPath: string): Promise<string> {
	const active = resolveActiveDocxExport(settingsPath);
	const { checkDergiparkRuntime } = await import("../../../dist/docx/plugins/dergipark/runtime.js");
	const dergipark = checkDergiparkRuntime(APP_ROOT);
	return [
		`Biçim: ${formatDocxExportLabel(active.format)}`,
		`Profil: ${active.profile}`,
		...(active.citationStyle ? [`Atıf stili: ${active.citationStyle}`] : []),
		...(active.locale ? [`Dil: ${active.locale}`] : []),
		`Teslimde otomatik üretim: ${active.autoOnDeliver ? "açık" : "kapalı"}`,
		"KAEÜ Tez (Node docx): hazır (yerleşik)",
		"YÖK Tez (Node docx): hazır (yerleşik)",
		`DergiPark (Python + matplotlib): ${
			dergipark.ok
				? `hazır (Python ${dergipark.pythonVersion ?? "?"})`
				: `eksik (${dergipark.installHint ?? "pip install python-docx lxml matplotlib"})`
		}`,
	].join("\n");
}

async function buildBuiltinProfileChoices(): Promise<SelectOption<string>[]> {
	const { listBuiltinDocxProfiles } = await import("../../../dist/docx/profiles.js");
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
	const builtinChoices = await buildBuiltinProfileChoices();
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

const SLUG_COMPLETION_TTL_MS = 2_000;
const slugCompletionCache = new Map<string, { expiresAt: number; entries: SlugEntry[] }>();

function getCachedWorkspaceSlugsForCompletion(workspace: string, thesisOnly: boolean): SlugEntry[] {
	const key = `${workspace}\0${thesisOnly ? "1" : "0"}`;
	const now = Date.now();
	const cached = slugCompletionCache.get(key);
	if (cached && cached.expiresAt > now) return cached.entries;
	const entries = listWorkspaceDocxSlugs(workspace, thesisOnly);
	if (slugCompletionCache.size >= 16) slugCompletionCache.clear();
	slugCompletionCache.set(key, { expiresAt: now + SLUG_COMPLETION_TTL_MS, entries });
	return entries;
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
	const found = tryResolveDocxReportPath(root, parsed.slug);
	if (!found) return undefined;
	const rel = found.slice(root.length + 1).replaceAll("\\", "/");
	return rel === `outputs/${parsed.slug}.md` ? undefined : rel;
}

function getDocxArgumentCompletions(prefix: string, cwd = process.cwd()) {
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
		return filterAndMap([...BUILTIN_PROFILE_COMPLETIONS]);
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
			for (const entry of getCachedWorkspaceSlugsForCompletion(cwd, completedTokens.includes("--tez"))) {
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
			return mapItems([...BUILTIN_PROFILE_COMPLETIONS]);
		}
	}

	const query = trimmedStart.toLowerCase();
	const matches = DOCX_SETTING_SUBCOMMANDS.filter((item) => !query || item.value.toLowerCase().startsWith(query));
	return matches.length > 0
		? matches.map((item) => ({ value: item.value, label: item.value, description: item.description }))
		: null;
}

function syncDocxStatusBadge(ctx: CommandContext, settingsPath: string): void {
	const ui = ctx.ui as { setStatus?: (key: string, value: string | undefined) => void };
	if (!ui?.setStatus) return;
	const active = resolveActiveDocxExport(settingsPath);
	ui.setStatus("katip-docx", active.format === "off" ? undefined : `DOCX: ${labelDocxModeTr(active.format)}`);
}

async function handleDocxSettingsCommand(pi: ExtensionAPI, args: string, ctx: CommandContext): Promise<void> {
	const settingsPath = resolveKatipSettingsPath();
	const rawTrimmed = args.trim();
	const trimmed = rawTrimmed.toLowerCase();

	if (!rawTrimmed) {
		if (!ctx.hasUI) {
			ctx.ui.notify(await formatSettingsStatus(settingsPath), "info");
			return;
		}
		const current = getConfiguredDocxExport(settingsPath);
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
			const autoChoice = await selectOption<boolean>(ctx, "Literatür tesliminde otomatik DOCX üretilsin mi?", [
				{ label: current.autoOnDeliver ? "Açık (mevcut)" : "Açık", value: true },
				{ label: !current.autoOnDeliver ? "Kapalı (mevcut)" : "Kapalı", value: false },
			]);
			if (autoChoice !== undefined) nextAuto = autoChoice;
		}
		const saved = setConfiguredDocxExport(settingsPath, { format: selectedFormat, autoOnDeliver: nextAuto, profile: nextProfile });
		syncDocxStatusBadge(ctx, settingsPath);
		ctx.ui.notify(`DOCX ayarı kaydedildi: ${formatDocxExportLabel(saved.format)} · Profil: ${saved.profile} · Teslimde otomatik: ${saved.autoOnDeliver ? "açık" : "kapalı"}`, "info");
		return;
	}

	if (trimmed === "durum") {
		sendKatipReport(pi, ctx, { title: "DOCX Ayarları ve Motor Durumu", content: await formatSettingsStatus(settingsPath), forceCard: true });
		return;
	}

	if (trimmed === "profiller") {
		try {
			const { listBuiltinDocxProfiles } = await import("../../../dist/docx/profiles.js");
			const profiles = listBuiltinDocxProfiles(APP_ROOT);
			sendKatipReport(pi, ctx, {
				title: "Yerleşik DOCX Profilleri",
				count: profiles.length,
				lines: profiles.map((p) => `- ${p.id}: ${p.name} (${p.institution}) · varsayılan atıf stili: ${p.citationStyle}`),
				forceCard: true,
			});
		} catch (error) {
			ctx.ui.notify(`DOCX profil listesi alınamadı: ${error instanceof Error ? error.message : String(error)}`, "error");
		}
		return;
	}

	if (trimmed === "stil" || trimmed === "--stil") {
		if (ctx.hasUI && (canUseTuiOverlay(ctx) || typeof ctx.ui?.select === "function")) {
			const current = getConfiguredDocxExport(settingsPath);
			let selected: string | undefined;
			if (canUseTuiOverlay(ctx)) {
				const [{ openSearchableOverlay }, { renderCitationPreview }] = await Promise.all([
					import("../../research-tools/ui/overlay-picker.js"),
					import("../../research-tools/ui/citation-preview.js"),
				]);
				selected = await openSearchableOverlay<string>(ctx, {
					title: "DOCX Atıf Stili Seçin (Canlı Önizleme)",
					placeholder: "Stil filtrele (apa, isnad, ieee, vancouver)...",
					items: DOCX_CITATION_STYLES.map((style) => ({
						value: style,
						label: style.toUpperCase(),
						description: style === current.citationStyle ? "mevcut varsayılan" : `Atıf stili: ${style}`,
						badge: style === current.citationStyle ? "mevcut" : undefined,
						category: "Atıf Stilleri",
					})),
					renderPreview: (item) => renderCitationPreview(item.value, (current.locale === "en-US" ? "en-US" : "tr-TR")),
				});
			} else {
				selected = await selectOption<string>(
					ctx,
					"DOCX atıf stili seçin",
					DOCX_CITATION_STYLES.map((style) => ({
						label: style === current.citationStyle ? `${style} (mevcut)` : style,
						value: style,
					})),
				);
			}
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
			const { loadDocxProfile } = await import("../../../dist/docx/profiles.js");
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
	syncDocxStatusBadge(ctx, settingsPath);
	ctx.ui.notify(`DOCX biçimi ${formatDocxExportLabel(saved.format)} olarak ayarlandı (profil: ${saved.profile}).`, "info");
}

export function registerDocxCommands(pi: ExtensionAPI): void {
	let activeCwd: string | undefined;
	if (typeof pi.on === "function") {
		pi.on("session_start", (_event, ctx) => {
			if (ctx?.cwd) activeCwd = ctx.cwd;
			syncDocxStatusBadge(ctx as unknown as CommandContext, resolveKatipSettingsPath());
		});
	}

	pi.registerCommand("docx", {
		description: "Yayınlanmış literatür veya tez çıktısını KAEÜ Tez, YÖK Tez ve/veya DergiPark DOCX biçiminde dışa aktarır; `/docx ayar` ile DOCX ayarlarını yönetir.",
		getArgumentCompletions: (prefix) => getDocxArgumentCompletions(prefix, activeCwd ?? process.cwd()),
		handler: async (args, ctx) => {
			slugCompletionCache.clear();
			if (ctx?.cwd) activeCwd = ctx.cwd;
			const trimmedArgs = args.trim();
			const ayarMatch = /^ayar(?:\s+([\s\S]*))?$/iu.exec(trimmedArgs);
			if (ayarMatch) {
				await handleDocxSettingsCommand(pi, ayarMatch[1] ?? "", ctx);
				return;
			}
			if (/^(?:durum|profiller)$/iu.test(trimmedArgs)) {
				await handleDocxSettingsCommand(pi, trimmedArgs, ctx);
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
				if (ctx.hasUI && (canUseTuiOverlay(ctx) || typeof ctx.ui?.select === "function")) {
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
					if (canUseTuiOverlay(ctx) && !args.trim()) {
						const { runDocxExportWizard } = await import("../../research-tools/ui/interactive-wizards.js");
						const wiz = await runDocxExportWizard(ctx, {
							slugs: slugEntries.map((e) => ({ slug: e.slug, kindLabel: formatSlugKindLabel(e), isThesis: e.hasThesis && !e.hasOutput && !e.hasPaper })),
							formats: getOrderedDocxFormats(),
							currentFormat: active.format,
							thesisOnly: Boolean(parsed.thesisMode),
						});
						if (!wiz) return;
						parsed.slug = wiz.slug;
						parsed.format = normalizeDocxExportFormat(wiz.format) ?? parsed.format;
						if (wiz.thesisMode) parsed.thesisMode = true;
						if (wiz.verify) parsed.verify = true;
						if (wiz.preflight) parsed.preflight = true;
					} else {
						const selectedSlug = await selectOption<string>(
							ctx,
							parsed.thesisMode ? "Dışa aktarılacak tez projesini seçin" : "DOCX olarak dışa aktarılacak çıktıyı seçin",
							slugEntries.map((entry) => ({ label: `${entry.slug} (${formatSlugKindLabel(entry)})`, value: entry.slug })),
						);
						if (!selectedSlug) return;
						parsed.slug = selectedSlug;
					}
				} else if (parsed.thesisMode) {
					ctx.ui.notify("Kullanım: /docx <slug> --tez [kaeu|yok-tez|dergipark|both|all] [--profil <id|yol>] [--stil <stil>] [--dil <tr-TR|en-US>]", "error");
					return;
				} else {
					ctx.ui.notify(
						`Kullanım: /docx <slug> [kaeu|yok-tez|dergipark|both|all] [--profil <id|yol>] [--stil <apa|isnad|ieee|numeric|vancouver>] [--dil <tr-TR|en-US>] [--kor-hakem] [--on-kontrol] [--dogrula] [--cevrimdisi] [--kati] [--cikti <dizin>] [--rapor <yol> | --tez] | /docx ayar ... — Etkin: ${formatDocxExportLabel(active.format)} · Profil: ${active.profile}`,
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

				let hasExplicitProfile = Boolean(profile);
				let liveIntegrityReport: Awaited<ReturnType<typeof import("../../../scripts/lib/research/verify-gate.mjs")["verifySourcesGate"]>>["report"] | undefined;
				let verifiedIr: DocxIr | undefined;

				if (parsed.thesisMode && parsed.slug) {
					const [{ assembleThesis }, { restoreThesisInventoryIntegrity, snapshotThesisInventoryIntegrity }] = await Promise.all([
						import("../../../scripts/lib/research/thesis-assembler.mjs"),
						import("../plugins/thesis-integrity.js"),
					]);
					const integritySnapshot = snapshotThesisInventoryIntegrity(ctx.cwd, parsed.slug);
					const assembled = assembleThesis({
						workspace: ctx.cwd,
						slug: parsed.slug,
						...(citationStyle ? { citationStyle } : {}),
						...(locale ? { locale } : {}),
					});
					restoreThesisInventoryIntegrity(ctx.cwd, parsed.slug, integritySnapshot, assembled.inventoryPath);
					reportPath = assembled.outputPath;
					assembledInventoryPath = assembled.inventoryPath;
					if (assembled.profile) hasExplicitProfile = true;
					profile = profile ?? assembled.profile;
					citationStyle = citationStyle ?? assembled.citationStyle;
					locale = locale ?? assembled.locale;
					if (assembled.unresolvedCitekeys.length > 0) {
						lines.push(`Uyarı (tez): çözülemeyen atıf anahtarları: ${assembled.unresolvedCitekeys.map((k) => `@${k}`).join(", ")}`);
					}
				}

				if (parsed.verify) {
					const [{ entries, parsedIr }, { verifySourcesGate }] = await Promise.all([
						collectSourcesForVerification(ctx.cwd, parsed.slug, reportPath, assembledInventoryPath),
						import("../../../scripts/lib/research/verify-gate.mjs"),
					]);
					verifiedIr = parsedIr;
					const gate = await withCommandSpinner(
						ctx,
						{ title: "DOCX kaynakçası doğrulanıyor", detail: `${entries.length} kayıt` },
						({ signal, update }) =>
							verifySourcesGate(entries, {
								strict: Boolean(parsed.strict),
								offlineOnly: Boolean(parsed.offlineOnly),
								signal,
								onProgress: (p) => update({ completed: p.completed, total: p.total, detail: p.current }),
							}),
					);
					liveIntegrityReport = gate.report;
					lines.push(gate.formattedReport);
					if (!gate.passed) {
						lines.push(`Uyarı (DOCX doğrulama): ${gate.summaryLine}`);
						if (gate.strictBlocked) {
							sendKatipReport(pi, ctx, { title: "DOCX Üretimi Engellendi", severity: "error", warningBanner: gate.summaryLine, lines, forceCard: true });
							publishNextSteps(ctx, {
								kind: "fix_issues",
								slug: parsed.slug,
								summary: gate.summaryLine,
								command: `DOCX kaynak doğrulamasındaki şu bulguları düzelt: ${gate.summaryLine}`,
							});
							return;
						}
					}
				}

				const exportOptions = {
					workspace: ctx.cwd,
					slug: parsed.slug,
					reportPath,
					...(verifiedIr ? { ir: verifiedIr } : {}),
					outDir: parsed.outDir,
					formats: plugins,
					appRoot: APP_ROOT,
					profile: profile ?? active.profile,
					...(hasExplicitProfile ? { explicitProfile: true } : {}),
					...(parsed.thesisMode ? { thesisMode: true } : {}),
					...(liveIntegrityReport ? { integrityReport: liveIntegrityReport } : {}),
					...(citationStyle ?? active.citationStyle ? { citationStyle: citationStyle ?? active.citationStyle } : {}),
					...(locale ?? active.locale ? { locale: locale ?? active.locale } : {}),
					...(parsed.blindReview ?? active.blindReview ? { blindReview: true } : {}),
					...(parsed.preflight ?? active.preflight ? { preflight: true } : {}),
				};
				const [{ exportLiteraturDocx }, { formatPreflightReportTurkish }] = await Promise.all([
					import("../../../dist/docx/registry.js"),
					import("../../../dist/docx/preflight.js"),
				]);
				const runResult = await withCommandSpinner(
					ctx,
					{ title: "DOCX üretiliyor", detail: `${parsed.slug ?? reportPath ?? "rapor"} · ${labelDocxModeTr(targetFormat)}`, cancellable: false },
					() => exportLiteraturDocx(exportOptions),
				);

				for (const item of runResult.results) {
					lines.push(`${item.pluginId}: ${item.outputPath}`);
					if (item.blindReviewPath) lines.push(`  Kör hakemlik kopyası: ${item.blindReviewPath}`);
					const shownPreflight = new Set<string>(
						item.preflight ? [...item.preflight.errors, ...item.preflight.warnings] : [],
					);
					if (item.preflight) lines.push(formatPreflightReportTurkish(item.preflight));
					for (const warn of item.warnings ?? []) {
						if (!shownPreflight.has(warn)) {
							lines.push(`Uyarı (${item.pluginId}): ${warn}`);
						}
					}
				}
				for (const err of runResult.errors) {
					lines.push(`${err.pluginId} HATA: ${err.error}`);
				}

				if (lines.length === 0) {
					ctx.ui.notify("DOCX üretilemedi.", "error");
					return;
				}
				sendKatipReport(pi, ctx, {
					title: `DOCX Çıktısı: ${parsed.slug ?? "rapor"}`,
					badge: labelDocxModeTr(targetFormat),
					severity: runResult.errors.length > 0 ? "warning" : "success",
					lines,
				});
				if (runResult.errors.length === 0) {
					publishNextSteps(ctx, { kind: "docx", slug: parsed.slug });
				}
			} catch (error) {
				if (error instanceof CommandCancelledError) {
					ctx.ui.notify(error.message, "warning");
					return;
				}
				ctx.ui.notify(`DOCX dışa aktarma hatası: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});

	pi.registerCommand("docx-ayar", {
		description: "DOCX biçimini, tez profilini, atıf stilini, dilini, motor durumunu ve yerleşik profilleri yönetir (/docx ayar takma adı).",
		getArgumentCompletions: getDocxSettingsArgumentCompletions,
		handler: async (args, ctx) => {
			slugCompletionCache.clear();
			if (ctx?.cwd) activeCwd = ctx.cwd;
			await handleDocxSettingsCommand(pi, args, ctx);
		},
	});
}
