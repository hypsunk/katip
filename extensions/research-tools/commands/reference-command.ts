// `/kaynak <liste|ice-aktar|coz|dogrula|yardim>` — model çağırmayan yerel referans kütüphanesi komutu.
//
// CLI'daki `katip kaynak` ile aynı servisleri (`reference-library.mjs`, `doi-integrity.mjs`) çalıştırır.
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { verifySourcesGate } from "../../../scripts/lib/research/verify-gate.mjs";
import {
	DEFAULT_REFERENCE_LIBRARY_RELATIVE,
	formatReferenceEntry,
	importReferencesToLibrary,
	readReferenceLibrary,
	resolveCitekeysInMarkdown,
} from "../../../scripts/lib/research/reference-library.mjs";
import {
	ResearchError,
	readTextFile,
	resolveWorkspacePath,
	resolveWorkspaceRoot,
	writeFileAtomicSync,
} from "../../../scripts/lib/research/workspace.mjs";
import { CommandCancelledError, withCommandSpinner } from "../ui/command-progress.js";
import { sendKatipReport } from "../ui/message-renderers.js";
import { publishNextSteps } from "../ui/next-steps-widget.js";
import { openCommandInputOverlay, openSearchableOverlay } from "../ui/overlay-picker.js";
import { canUseTuiOverlay } from "../ui/tui-guard.js";
import { openReferenceBrowserOverlay } from "../ui/reference-browser-overlay.js";

type CitationStyle = "apa" | "isnad" | "ieee" | "vancouver" | "numeric";
type CitationLocale = "tr-TR" | "en-US";
type CompletionItem = { value: string; label: string; description: string };

const SUPPORTED_STYLES = new Set<string>(["apa", "isnad", "ieee", "vancouver", "numeric"]);
const SUPPORTED_LOCALES: Record<string, CitationLocale> = {
	tr: "tr-TR",
	"tr-tr": "tr-TR",
	en: "en-US",
	"en-us": "en-US",
};

const MANUAL_FILE_OPTION = "Elle dosya yolu gir...";
const MAX_CANDIDATE_FILES = 30;
const SKIPPED_ROOT_JSON = new Set([
	"package.json",
	"package-lock.json",
	"tsconfig.json",
	"tsconfig.build.json",
	"biome.json",
]);

const KAYNAK_SUBCOMMANDS: readonly CompletionItem[] = [
	{ value: "panel", label: "panel", description: "Etkileşimli referans tarayıcısını açar (arama, süzgeç, stil önizleme)" },
	{ value: "liste", label: "liste", description: "Kütüphanedeki kayıtlı kaynakları listeler" },
	{ value: "ice-aktar", label: "ice-aktar", description: "BibTeX veya CSL-JSON dosyasını kütüphaneye aktarır" },
	{ value: "coz", label: "coz", description: "Markdown içindeki [@citekey] atıflarını seçilen stilde çözer" },
	{ value: "dogrula", label: "dogrula", description: "Kütüphane DOI kayıtlarını Crossref ve Retraction Watch ile doğrular" },
	{ value: "yardim", label: "yardim", description: "/kaynak komut kullanımını gösterir" },
];

const STYLE_COMPLETIONS: readonly CompletionItem[] = [
	{ value: "apa", label: "apa", description: "APA 7 yazar-yıl atıf stili" },
	{ value: "isnad", label: "isnad", description: "İSNAD 2 atıf stili" },
	{ value: "ieee", label: "ieee", description: "IEEE köşeli numaralı stil" },
	{ value: "vancouver", label: "vancouver", description: "Vancouver biyomedikal numaralı stil" },
	{ value: "numeric", label: "numeric", description: "Sıralı numaralı [1] stil" },
];

const LOCALE_COMPLETIONS: readonly CompletionItem[] = [
	{ value: "tr-TR", label: "tr-TR", description: "Türkçe kaynakça ve bağlaç biçimi" },
	{ value: "en-US", label: "en-US", description: "İngilizce kaynakça ve bağlaç biçimi" },
];

const SUBCOMMAND_FLAGS: Readonly<Record<string, readonly CompletionItem[]>> = {
	liste: [
		{ value: "--kutuphane", label: "--kutuphane", description: "Alternatif kütüphane JSON yolu" },
		{ value: "--stil", label: "--stil", description: "Biçimlendirme stili (apa|isnad|ieee|vancouver|numeric)" },
		{ value: "--dil", label: "--dil", description: "Dil ayarı (tr-TR|en-US)" },
	],
	"ice-aktar": [
		{ value: "--kutuphane", label: "--kutuphane", description: "Alternatif kütüphane JSON yolu" },
	],
	coz: [
		{ value: "--cikti", label: "--cikti", description: "Çözülmüş Markdown çıktı dosya yolu" },
		{ value: "--kutuphane", label: "--kutuphane", description: "Alternatif kütüphane JSON yolu" },
		{ value: "--stil", label: "--stil", description: "Atıf stili (apa|isnad|ieee|vancouver|numeric)" },
		{ value: "--dil", label: "--dil", description: "Dil ayarı (tr-TR|en-US)" },
	],
	dogrula: [
		{ value: "--kutuphane", label: "--kutuphane", description: "Alternatif kütüphane JSON yolu" },
		{ value: "--cevrimdisi", label: "--cevrimdisi", description: "Ağ isteği olmadan yalnızca yerel önbellekle doğrula" },
		{ value: "--kati", label: "--kati", description: "Geri çekilmiş veya bulunamayan kaynakta hata bildir" },
	],
};

export const KAYNAK_USAGE = [
	"Kullanım: /kaynak <alt-komut>",
	"",
	"  panel [--kutuphane <yol>]",
	"  liste [--kutuphane <yol>] [--stil <apa|isnad|ieee|vancouver|numeric>] [--dil <tr-TR|en-US>]",
	"  ice-aktar <dosya.bib|.json> [--kutuphane <yol>]",
	"  coz <belge.md> [--cikti <yol>] [--kutuphane <yol>] [--stil <stil>] [--dil <tr-TR|en-US>]",
	"  dogrula [--kutuphane <yol>] [--cevrimdisi] [--kati]",
	"  yardim",
	"",
	`Varsayılan kütüphane: ${DEFAULT_REFERENCE_LIBRARY_RELATIVE}`,
].join("\n");

interface ParsedRefArgs {
	positional?: string;
	libraryPath?: string;
	outputPath?: string;
	style?: CitationStyle;
	locale?: CitationLocale;
	offlineOnly: boolean;
	strict: boolean;
}

function tokenizeArgs(input: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: '"' | "'" | null = null;
	let hasToken = false;

	for (let i = 0; i < input.length; i += 1) {
		const ch = input[i]!;
		if (quote) {
			if (ch === "\\" && quote === '"' && i + 1 < input.length) {
				const next = input[i + 1]!;
				if (next === '"' || next === "\\") {
					current += next;
					i += 1;
					continue;
				}
			}
			if (ch === quote) {
				quote = null;
				continue;
			}
			current += ch;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			hasToken = true;
			continue;
		}
		if (/\s/u.test(ch)) {
			if (hasToken) {
				tokens.push(current);
				current = "";
				hasToken = false;
			}
			continue;
		}
		current += ch;
		hasToken = true;
	}
	if (hasToken) tokens.push(current);
	return tokens;
}

function parseStyleValue(raw: string | undefined): CitationStyle {
	const key = raw?.trim().toLowerCase();
	if (!key || !SUPPORTED_STYLES.has(key)) {
		throw new Error(`Geçersiz --stil değeri: ${raw ?? "(boş)"}. Desteklenenler: apa, isnad, ieee, vancouver, numeric.`);
	}
	return key as CitationStyle;
}

function parseLocaleValue(raw: string | undefined): CitationLocale {
	const mapped = raw ? SUPPORTED_LOCALES[raw.trim().toLowerCase()] : undefined;
	if (!mapped) {
		throw new Error(`Geçersiz --dil değeri: ${raw ?? "(boş)"}. Desteklenenler: tr-TR, en-US.`);
	}
	return mapped;
}

function readFlagValue(args: string[], index: number, flag: string): { value: string; nextIndex: number } {
	const token = args[index]!;
	const eqIdx = token.indexOf("=");
	if (eqIdx !== -1) {
		const val = token.slice(eqIdx + 1);
		if (!val) throw new Error(`${flag} için değer gerekli.`);
		return { value: val, nextIndex: index };
	}
	const val = args[index + 1];
	if (!val || val.startsWith("--")) throw new Error(`${flag} için değer gerekli.`);
	return { value: val, nextIndex: index + 1 };
}

function parseOptionArgs(
	args: string[],
	options: { allowPositional: boolean; allowOutput: boolean; allowStyle: boolean; allowVerifyFlags: boolean },
): ParsedRefArgs {
	const out: ParsedRefArgs = { offlineOnly: false, strict: false };
	for (let i = 0; i < args.length; i += 1) {
		const token = args[i]!;
		const flag = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
		if (flag === "--kutuphane") {
			const res = readFlagValue(args, i, "--kutuphane");
			out.libraryPath = res.value;
			i = res.nextIndex;
		} else if (options.allowOutput && (flag === "--cikti" || flag === "-o")) {
			const res = readFlagValue(args, i, flag);
			out.outputPath = res.value;
			i = res.nextIndex;
		} else if (options.allowStyle && flag === "--stil") {
			const res = readFlagValue(args, i, "--stil");
			out.style = parseStyleValue(res.value);
			i = res.nextIndex;
		} else if (options.allowStyle && flag === "--dil") {
			const res = readFlagValue(args, i, "--dil");
			out.locale = parseLocaleValue(res.value);
			i = res.nextIndex;
		} else if (options.allowVerifyFlags && token === "--cevrimdisi") {
			out.offlineOnly = true;
		} else if (options.allowVerifyFlags && (token === "--kati" || token === "--strict")) {
			out.strict = true;
		} else if (options.allowPositional && !out.positional && !token.startsWith("-")) {
			out.positional = token;
		} else {
			throw new Error(`Bilinmeyen argüman: ${token}`);
		}
	}
	return out;
}

function fileExt(name: string): string {
	const idx = name.lastIndexOf(".");
	return idx >= 0 ? name.slice(idx).toLowerCase() : "";
}

function collectFilesRecursive(
	baseDir: string,
	relativePrefix: string,
	exts: ReadonlySet<string>,
	results: string[],
	depth: number,
): void {
	if (depth > 3 || results.length >= MAX_CANDIDATE_FILES) return;
	let entries;
	try {
		entries = readdirSync(baseDir, { withFileTypes: true });
	} catch {
		return;
	}
	entries.sort((a, b) => a.name.localeCompare(b.name));
	for (const entry of entries) {
		if (results.length >= MAX_CANDIDATE_FILES) return;
		if (entry.name.startsWith(".")) continue;
		const relPath = relativePrefix ? `${relativePrefix}/${entry.name}` : entry.name;
		if (entry.isDirectory()) {
			collectFilesRecursive(join(baseDir, entry.name), relPath, exts, results, depth + 1);
			continue;
		}
		if (!entry.isFile()) continue;
		if (exts.has(fileExt(entry.name))) {
			results.push(relPath);
		}
	}
}

const REF_WALK_CACHE = new Map<string, { at: number; items: string[] }>();
function cachedWalk(key: string, load: () => string[], fresh = false): string[] {
	const now = Date.now();
	if (!fresh) {
		const hit = REF_WALK_CACHE.get(key);
		if (hit && now - hit.at < 1_500) return [...hit.items];
	}
	const items = load();
	if (REF_WALK_CACHE.size >= 24) { const k = REF_WALK_CACHE.keys().next().value; if (k) REF_WALK_CACHE.delete(k); }
	REF_WALK_CACHE.set(key, { at: now, items });
	return [...items];
}

function listWorkspaceImportFiles(cwd: string, fresh = false): string[] {
	return cachedWalk(`imp:${cwd}`, () => {
		const exts = new Set([".bib", ".json"]);
		const results: string[] = [];
		try {
			const rootEntries = readdirSync(cwd, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
			for (const entry of rootEntries) {
				if (results.length >= MAX_CANDIDATE_FILES) break;
				if (!entry.isFile() || entry.name.startsWith(".") || !exts.has(fileExt(entry.name)) || SKIPPED_ROOT_JSON.has(entry.name)) continue;
				results.push(entry.name);
			}
			for (const dir of ["papers", "outputs", "notes"]) {
				const full = join(cwd, dir);
				if (existsSync(full)) collectFilesRecursive(full, dir, exts, results, 0);
				if (results.length >= MAX_CANDIDATE_FILES) break;
			}
		} catch { return results; }
		return results.slice(0, MAX_CANDIDATE_FILES);
	}, fresh);
}

function listWorkspaceMarkdownFiles(cwd: string, fresh = false): string[] {
	return cachedWalk(`md:${cwd}`, () => {
		const exts = new Set([".md"]);
		const results: string[] = [];
		try {
			for (const dir of ["outputs", "papers", "notes"]) {
				const full = join(cwd, dir);
				if (existsSync(full)) collectFilesRecursive(full, dir, exts, results, 0);
				if (results.length >= MAX_CANDIDATE_FILES) break;
			}
			const rootEntries = readdirSync(cwd, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
			for (const entry of rootEntries) {
				if (results.length >= MAX_CANDIDATE_FILES) break;
				if (entry.isFile() && !entry.name.startsWith(".") && fileExt(entry.name) === ".md") results.push(entry.name);
			}
		} catch { return results; }
		return results.slice(0, MAX_CANDIDATE_FILES);
	}, fresh);
}

function listWorkspaceLibraryFiles(cwd: string, fresh = false): string[] {
	return cachedWalk(`lib:${cwd}`, () => {
		const seen = new Set<string>([DEFAULT_REFERENCE_LIBRARY_RELATIVE]);
		const results = [DEFAULT_REFERENCE_LIBRARY_RELATIVE];
		const libDir = join(cwd, "outputs", ".library");
		if (existsSync(libDir)) {
			try {
				for (const entry of readdirSync(libDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
					if (!entry.isFile() || fileExt(entry.name) !== ".json") continue;
					const rel = `outputs/.library/${entry.name}`;
					if (!seen.has(rel)) { seen.add(rel); results.push(rel); }
				}
			} catch {}
		}
		return results;
	}, fresh);
}

function filterCompletionItems(items: readonly CompletionItem[], query: string): CompletionItem[] | null {
	const lower = query.toLowerCase();
	if (!lower) return items.length > 0 ? [...items] : null;
	const prefix: CompletionItem[] = [];
	const sub: CompletionItem[] = [];
	for (const item of items) {
		const v = item.value.toLowerCase();
		if (v.startsWith(lower)) prefix.push(item);
		else if (v.includes(lower)) sub.push(item);
	}
	const combined = [...prefix, ...sub];
	return combined.length > 0 ? combined : null;
}

function canUseOverlay(ctx: ExtensionContext): boolean {
	return canUseTuiOverlay(ctx);
}

async function promptSubcommand(ctx: ExtensionContext): Promise<string | undefined> {
	const selectable = KAYNAK_SUBCOMMANDS.filter((item) => item.value !== "yardim");
	if (canUseOverlay(ctx)) {
		return openSearchableOverlay<string>(ctx, {
			title: "/kaynak — Referans Kütüphanesi İşlemi",
			placeholder: "İşlem ara (liste, ice-aktar, coz, dogrula)...",
			items: selectable.map((item) => ({
				value: item.value,
				label: item.label,
				description: item.description,
				category: "Kaynak İşlemleri",
			})),
		});
	}
	if (typeof ctx.ui?.select !== "function") return undefined;
	const picked = await ctx.ui.select(
		"/kaynak — Referans kütüphanesi işlemi seçin",
		selectable.map((item) => `${item.value} — ${item.description}`),
	);
	if (!picked) return undefined;
	const head = picked.split(" — ", 1)[0]?.trim();
	return selectable.find((item) => item.value === head || item.value === picked.trim())?.value;
}

async function promptManualPath(
	ctx: ExtensionContext,
	title: string,
	placeholder: string,
): Promise<string | undefined> {
	if (canUseOverlay(ctx)) {
		const value = await openCommandInputOverlay(ctx, { title, placeholder });
		const trimmed = value?.trim();
		return trimmed ? trimmed : undefined;
	}
	if (typeof ctx.ui?.input !== "function") return undefined;
	const value = await ctx.ui.input(title, placeholder);
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
}

async function promptWorkspaceFile(
	ctx: ExtensionContext,
	title: string,
	candidates: string[],
	inputTitle: string,
	placeholder: string,
	category: string,
): Promise<string | undefined> {
	if (candidates.length > 0 && canUseOverlay(ctx)) {
		const picked = await openSearchableOverlay<string>(ctx, {
			title,
			placeholder: "Dosya yolu filtreleyin...",
			items: [
				...candidates.map((file) => ({
					value: file,
					label: file,
					description: "Çalışma alanından seç",
					category,
				})),
				{
					value: MANUAL_FILE_OPTION,
					label: MANUAL_FILE_OPTION,
					description: "Özel dosya yolu yazın",
					category: "Diğer",
				},
			],
		});
		if (!picked) return undefined;
		if (picked === MANUAL_FILE_OPTION) return promptManualPath(ctx, inputTitle, placeholder);
		return picked.trim() || undefined;
	}
	if (candidates.length > 0 && typeof ctx.ui?.select === "function") {
		const picked = await ctx.ui.select(title, [...candidates, MANUAL_FILE_OPTION]);
		if (!picked) return undefined;
		if (picked === MANUAL_FILE_OPTION) return promptManualPath(ctx, inputTitle, placeholder);
		return picked.trim() || undefined;
	}
	return promptManualPath(ctx, inputTitle, placeholder);
}

function formatError(error: unknown): string {
	if (error instanceof ResearchError) return `${error.code}: ${error.message}`;
	return error instanceof Error ? error.message : String(error);
}

function hasPositionalBefore(tokens: readonly string[]): boolean {
	const valueFlags = new Set(["--kutuphane", "--cikti", "-o", "--stil", "--dil"]);
	for (let i = 0; i < tokens.length; i += 1) {
		const tok = tokens[i]!;
		if (tok.startsWith("-")) {
			if (!tok.includes("=") && valueFlags.has(tok)) i += 1;
			continue;
		}
		return true;
	}
	return false;
}

export function getReferenceArgumentCompletions(prefix: string, cwd = process.cwd()): CompletionItem[] | null {
	const trimmedStart = prefix.trimStart();
	if (!/\s/u.test(trimmedStart)) {
		return filterCompletionItems(KAYNAK_SUBCOMMANDS, trimmedStart);
	}
	const match = /^(\S+)\s+([\s\S]*)$/u.exec(trimmedStart);
	if (!match) return null;
	const sub = match[1]!.toLowerCase();
	const rest = match[2]!;
	if (!(sub in SUBCOMMAND_FLAGS)) return null;

	const endsWithSpace = /\s$/u.test(rest);
	const rawTokens = rest.trim() ? rest.trim().split(/\s+/u) : [];
	const currentToken = endsWithSpace ? "" : (rawTokens.at(-1) ?? "");
	const prevTokens = endsWithSpace ? rawTokens : rawTokens.slice(0, -1);
	const prevToken = prevTokens.at(-1);

	const eqIdx = currentToken.indexOf("=");
	if (currentToken.startsWith("--") && eqIdx !== -1) {
		const flagName = currentToken.slice(0, eqIdx);
		const valPrefix = currentToken.slice(eqIdx + 1);
		const wrap = (items: readonly CompletionItem[]) =>
			filterCompletionItems(
				items.map((item) => ({
					value: `${flagName}=${item.value}`,
					label: `${flagName}=${item.label}`,
					description: item.description,
				})),
				`${flagName}=${valPrefix}`,
			);
		if (flagName === "--stil") return wrap(STYLE_COMPLETIONS);
		if (flagName === "--dil") return wrap(LOCALE_COMPLETIONS);
		if (flagName === "--kutuphane") {
			return wrap(listWorkspaceLibraryFiles(cwd).map((f) => ({ value: f, label: f, description: "Referans kütüphanesi" })));
		}
		return null;
	}

	if (prevToken === "--stil") return filterCompletionItems(STYLE_COMPLETIONS, currentToken);
	if (prevToken === "--dil") return filterCompletionItems(LOCALE_COMPLETIONS, currentToken);
	if (prevToken === "--kutuphane") {
		const libs = listWorkspaceLibraryFiles(cwd).map((f) => ({ value: f, label: f, description: "Referans kütüphanesi" }));
		return filterCompletionItems(libs, currentToken);
	}
	if (prevToken === "--cikti" || prevToken === "-o") {
		const docs = listWorkspaceMarkdownFiles(cwd).map((f) => ({ value: f, label: f, description: "Markdown çıktı yolu" }));
		return filterCompletionItems(docs, currentToken);
	}

	const flags = SUBCOMMAND_FLAGS[sub] ?? [];
	if (currentToken.startsWith("-")) {
		return filterCompletionItems(flags, currentToken);
	}

	if (sub === "ice-aktar" && !hasPositionalBefore(prevTokens)) {
		const files = listWorkspaceImportFiles(cwd).map((f) => ({ value: f, label: f, description: "BibTeX veya CSL-JSON dosyası" }));
		const matched = filterCompletionItems(files, currentToken);
		if (matched) return matched;
		return currentToken === "" ? filterCompletionItems(flags, "") : null;
	}
	if (sub === "coz" && !hasPositionalBefore(prevTokens)) {
		const files = listWorkspaceMarkdownFiles(cwd).map((f) => ({ value: f, label: f, description: "Markdown belgesi" }));
		const matched = filterCompletionItems(files, currentToken);
		if (matched) return matched;
		return currentToken === "" ? filterCompletionItems(flags, "") : null;
	}

	return currentToken === "" ? filterCompletionItems(flags, "") : null;
}

export function registerReferenceCommand(pi: ExtensionAPI): void {
	let activeCwd: string | undefined;
	if (typeof pi.on === "function") {
		const clearWalkCache = () => { REF_WALK_CACHE.clear(); };
		pi.on("session_start", (_event, ctx) => { if (ctx?.cwd) activeCwd = ctx.cwd; clearWalkCache(); });
		pi.on("tool_result", clearWalkCache);
		pi.on("agent_end", clearWalkCache);
	}

	pi.registerCommand("kaynak", {
		description:
			"Yerel referans kütüphanesini listeler, BibTeX/CSL-JSON içe aktarır, [@citekey] çözer ve DOI bütünlüğünü doğrular (model çağırmaz).",
		getArgumentCompletions: (prefix: string) => getReferenceArgumentCompletions(prefix, activeCwd ?? process.cwd()),
		handler: async (args, ctx) => {
			if (ctx?.cwd) activeCwd = ctx.cwd;
			const workspace = resolve(ctx.cwd);
			const tokens = tokenizeArgs(args.trim());
			let subcommand = tokens[0]?.toLowerCase();
			let rest = tokens.slice(1);

			if (!subcommand) {
				if (!ctx.hasUI) {
					ctx.ui.notify(KAYNAK_USAGE, "info");
					return;
				}
				const picked = await promptSubcommand(ctx);
				if (!picked) return;
				subcommand = picked;
				rest = [];
			}

			if (subcommand === "yardim" || subcommand === "--help" || subcommand === "-h") {
				ctx.ui.notify(KAYNAK_USAGE, "info");
				return;
			}

			try {
				if (subcommand === "panel" || subcommand === "tarayici") {
					const parsed = parseOptionArgs(rest, {
						allowPositional: false,
						allowOutput: false,
						allowStyle: false,
						allowVerifyFlags: false,
					});
					if (!canUseOverlay(ctx)) {
						const library = readReferenceLibrary(workspace, parsed.libraryPath);
						if (library.entries.length === 0) {
							ctx.ui.notify("Kaynak kütüphanesi boş. /kaynak ice-aktar veya /scrape ile kaynak ekleyin.", "info");
							return;
						}
						const target = parsed.libraryPath ?? DEFAULT_REFERENCE_LIBRARY_RELATIVE;
						if (ctx.hasUI !== false && typeof ctx.ui?.select === "function") {
							const options = library.entries.map((entry) => ({
								citekey: entry.citekey,
								label: `[@${entry.citekey}] ${entry.title ?? entry.citekey}${entry.year ? ` (${entry.year})` : ""}`,
							}));
							const selected = await ctx.ui.select(
								`Kaynak Kütüphanesi (${library.entries.length})`,
								options.map((o) => o.label),
							);
							if (!selected) return;
							const matched = options.find((o) => o.label === selected);
							if (matched) {
								ctx.ui.setEditorText?.(`[@${matched.citekey}]`);
								ctx.ui.notify(`[@${matched.citekey}] düzenleyiciye yerleştirildi.`, "info");
							}
							return;
						}
						sendKatipReport(pi, ctx, {
							customType: "katip-kaynak",
							title: "Yerel Kaynak Kütüphanesi",
							badge: "apa",
							count: library.entries.length,
							lines: [
								`Toplam ${library.entries.length} kaynak (${target}):`,
								...library.entries.map((entry) => `- [@${entry.citekey}] ${formatReferenceEntry(entry, { style: "apa", locale: "tr-TR" })}`),
							],
						});
						return;
					}
					const picked = await openReferenceBrowserOverlay(ctx, workspace, parsed.libraryPath);
					if (!picked) return;
					if (picked.action === "cite") {
						ctx.ui.setEditorText?.(`[@${picked.entry.citekey}]`);
						ctx.ui.notify(`[@${picked.entry.citekey}] düzenleyiciye yerleştirildi.`, "info");
					} else if (picked.action === "verify") {
						ctx.ui.setEditorText?.("/kaynak dogrula");
						ctx.ui.notify("/kaynak dogrula düzenleyiciye yerleştirildi (Enter ile çalıştırın).", "info");
					}
					return;
				}

				if (subcommand === "liste") {
					const parsed = parseOptionArgs(rest, {
						allowPositional: false,
						allowOutput: false,
						allowStyle: true,
						allowVerifyFlags: false,
					});
					const library = readReferenceLibrary(workspace, parsed.libraryPath);
					const target = parsed.libraryPath ?? DEFAULT_REFERENCE_LIBRARY_RELATIVE;
					if (library.entries.length === 0) {
						ctx.ui.notify(`Kaynak kütüphanesi boş (${target}).`, "info");
						return;
					}
					const effectiveStyle = parsed.style ?? "apa";
					const effectiveLocale = parsed.locale ?? "tr-TR";
					const fmtOptions = { style: effectiveStyle, locale: effectiveLocale };
					const lines = [
						`Toplam ${library.entries.length} kaynak (${target}):`,
						...library.entries.map((entry) => `- [@${entry.citekey}] ${formatReferenceEntry(entry, fmtOptions)}`),
					];
					sendKatipReport(pi, ctx, {
						customType: "katip-kaynak",
						title: "Yerel Kaynak Kütüphanesi",
						badge: effectiveStyle,
						count: library.entries.length,
						lines,
					});
					return;
				}

				if (subcommand === "ice-aktar") {
					const parsed = parseOptionArgs(rest, {
						allowPositional: true,
						allowOutput: false,
						allowStyle: false,
						allowVerifyFlags: false,
					});
					let inputPath = parsed.positional;
					if (!inputPath) {
						if (!ctx.hasUI) {
							ctx.ui.notify("Kullanım: /kaynak ice-aktar <dosya.bib|.json> [--kutuphane <yol>]", "warning");
							return;
						}
						inputPath = await promptWorkspaceFile(
							ctx,
							"/kaynak ice-aktar — BibTeX veya CSL-JSON Dosyası Seçin",
							listWorkspaceImportFiles(workspace, true),
							"/kaynak ice-aktar — Dosya Yolu",
							"refs.bib veya papers/kaynaklar.json",
							"Kaynak Dosyaları (.bib / .json)",
						);
						if (!inputPath) return;
					}
					const result = importReferencesToLibrary({
						workspace,
						inputPath,
						libraryPath: parsed.libraryPath,
					});
					ctx.ui.notify(
						[
							`İçe aktarıldı (${result.format}): ${result.parsed} okundu, ${result.added} eklendi, ${result.updated} güncellendi, toplam ${result.total} kaynak.`,
							`Kütüphane: ${result.libraryPath}`,
						].join("\n"),
						"info",
					);
					return;
				}

				if (subcommand === "coz") {
					const parsed = parseOptionArgs(rest, {
						allowPositional: true,
						allowOutput: true,
						allowStyle: true,
						allowVerifyFlags: false,
					});
					let docPath = parsed.positional;
					if (!docPath) {
						if (!ctx.hasUI) {
							ctx.ui.notify(
								"Kullanım: /kaynak coz <belge.md> [--cikti <yol>] [--kutuphane <yol>] [--stil <apa|isnad|ieee|vancouver|numeric>] [--dil <tr-TR|en-US>]",
								"warning",
							);
							return;
						}
						docPath = await promptWorkspaceFile(
							ctx,
							"/kaynak coz — Markdown Belgesi Seçin",
							listWorkspaceMarkdownFiles(workspace, true),
							"/kaynak coz — Markdown Belge Yolu",
							"outputs/taslak.md",
							"Markdown Belgeleri",
						);
						if (!docPath) return;
					}
					const workspaceRoot = resolveWorkspaceRoot(workspace);
					const resolvedIn = resolveWorkspacePath({ workspaceRoot, target: docPath, label: "belge", mustExist: true });
					const resolvedOut = resolveWorkspacePath({
						workspaceRoot,
						target: parsed.outputPath ?? docPath,
						label: "çıktı belgesi",
						mustExist: false,
					});
					const library = readReferenceLibrary(workspaceRoot, parsed.libraryPath);
					const markdown = readTextFile(resolvedIn.absolute);
					const resolved = resolveCitekeysInMarkdown(markdown, library.entries, {
						...(parsed.style ? { style: parsed.style } : {}),
						...(parsed.locale ? { locale: parsed.locale } : {}),
					});
					writeFileAtomicSync(resolvedOut.absolute, resolved.markdown);
					const summary = `Çözülen kaynak: ${resolved.resolvedSources.length} · Stil: ${resolved.style} · Çıktı: ${resolvedOut.relative}`;
					if (resolved.unresolvedCitekeys.length > 0) {
						ctx.ui.notify(
							`${summary}\nUyarı: Kütüphanede bulunamayan citekey'ler: ${resolved.unresolvedCitekeys.map((k) => `@${k}`).join(", ")}`,
							"warning",
						);
						return;
					}
					ctx.ui.notify(summary, "info");
					return;
				}

				if (subcommand === "dogrula") {
					const parsed = parseOptionArgs(rest, {
						allowPositional: false,
						allowOutput: false,
						allowStyle: false,
						allowVerifyFlags: true,
					});
					const library = readReferenceLibrary(workspace, parsed.libraryPath);
					const gate = await withCommandSpinner(
						ctx,
						{ title: "Kaynak bütünlüğü doğrulanıyor", detail: `${library.entries.length} kayıt` },
						({ signal, update }) =>
							verifySourcesGate(library.entries, {
								strict: parsed.strict,
								offlineOnly: parsed.offlineOnly,
								signal,
								onProgress: (p) => update({ completed: p.completed, total: p.total, detail: p.current }),
							}),
					);
					const severity = !gate.passed ? (gate.strictBlocked ? "error" : "warning") : "success";
					sendKatipReport(pi, ctx, {
						customType: "katip-kaynak",
						title: "Kaynak Bütünlük Denetimi",
						badge: parsed.offlineOnly ? "çevrimdışı" : "canlı",
						count: library.entries.length,
						severity,
						warningBanner: !gate.passed ? gate.summaryLine : undefined,
						content: gate.formattedReport,
						forceCard: true,
					});
					if (!gate.passed) {
						publishNextSteps(ctx, {
							kind: "fix_issues",
							summary: gate.summaryLine,
							command: `Kaynak bütünlük denetimindeki şu bulguları incele ve düzelt: ${gate.summaryLine}`,
						});
					}
					return;
				}

				ctx.ui.notify(`Bilinmeyen kaynak alt komutu: ${subcommand}\n${KAYNAK_USAGE}`, "warning");
			} catch (error) {
				if (error instanceof CommandCancelledError) {
					ctx.ui.notify(error.message, "warning");
					return;
				}
				ctx.ui.notify(formatError(error), "error");
			}
		},
	});
}
