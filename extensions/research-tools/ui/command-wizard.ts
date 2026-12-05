import { existsSync } from "node:fs";
import { resolve } from "node:path";

import type { ExtensionAPI, ExtensionContext, InputEventResult } from "@earendil-works/pi-coding-agent";

import type { ConsistencyResult } from "../../../scripts/lib/research/consistency-check.mjs";
import { verifySourcesGate } from "../../../scripts/lib/research/verify-gate.mjs";
import { readReferenceLibrary } from "../../../scripts/lib/research/reference-library.mjs";
import {
	assembleThesis,
	initThesisWorkspace,
	thesisStatus,
} from "../../../scripts/lib/research/thesis-assembler.mjs";
import { ResearchError, readJsonFile, resolveWorkspaceRoot } from "../../../scripts/lib/research/workspace.mjs";
import {
	LITERATUR_MODES,
	listWorkspaceDocuments,
	listWorkspaceOutputSlugs,
	listWorkspaceThesisSlugs,
	validatePromptCommandInput,
	type CommandGuideSpec,
	type CommandModeOption,
} from "./command-guide-catalog.js";
import { CommandCancelledError, withCommandSpinner } from "./command-progress.js";
import { runTezBaslatWizard } from "./interactive-wizards.js";
import { sendKatipReport } from "./message-renderers.js";
import { publishNextSteps } from "./next-steps-widget.js";
import { openCommandInputOverlay, openSearchableOverlay } from "./overlay-picker.js";
import { openThesisPanelOverlay } from "./thesis-panel-overlay.js";
import { canUseTuiOverlay } from "./tui-guard.js";

const MANUAL_ENTRY_OPTION = "Elle yol veya konu gir...";
const DOCUMENT_COMMANDS = new Set(["ozetle", "incele", "denetle", "tekrarla"]);
const DETERMINISTIC_TEZ_SUBCOMMANDS = new Set(["baslat", "durum", "birlestir", "panel", "yardim"]);
const SUPPORTED_STYLES = new Set<string>(["apa", "isnad", "ieee", "vancouver", "numeric"]);
const SUPPORTED_LOCALES: Record<string, "tr-TR" | "en-US"> = {
	tr: "tr-TR",
	"tr-tr": "tr-TR",
	en: "en-US",
	"en-us": "en-US",
};

type CitationStyle = "apa" | "isnad" | "ieee" | "vancouver" | "numeric";

const TEZ_TUI_USAGE = [
	"Kullanım: /tez <konu-veya-slug>  (yapay zekâ destekli tez yazım iş akışı)",
	"",
	"Yerel tez yönetimi (model çağırmaz):",
	'  /tez baslat <slug> [--baslik "..."] [--yazar "..."] [--danisman "..."] [--kurum "..."] [--derece "..."] [--stil <apa|isnad|ieee|vancouver|numeric>] [--dil <tr-TR|en-US>] [--profil <id|yol>] [--oneri <slug>] [--literatur <slug>]',
	"  /tez durum [slug]",
	"  /tez birlestir [slug] [--kutuphane <yol>] [--cikti <yol>] [--stil <stil>] [--dil <tr-TR|en-US>] [--dogrula] [--cevrimdisi] [--kati]",
	"  /tez yardim",
].join("\n");

function canUseOverlay(ctx: ExtensionContext): boolean {
	return canUseTuiOverlay(ctx);
}

function formatModeChoice(mode: CommandModeOption): string {
	return `${mode.value} — ${mode.description}`;
}

function parseModeChoice(
	choice: string | undefined,
	modes: readonly CommandModeOption[],
): string | undefined {
	if (!choice) return undefined;
	const trimmed = choice.trim();
	const direct = modes.find(
		(m) =>
			trimmed === m.value ||
			trimmed === m.label ||
			trimmed.startsWith(`${m.value} —`) ||
			trimmed.startsWith(`${m.value} `),
	);
	if (direct) return direct.value;
	const prefix = trimmed.split(/\s+/, 1)[0];
	return modes.find((m) => m.value === prefix)?.value;
}

function extractValidMode(args: string, modes: readonly CommandModeOption[]): string | undefined {
	for (const token of args.split(/\s+/).filter(Boolean)) {
		const match = token.match(/^kip:(.+)$/i);
		if (!match) continue;
		const candidate = match[1].toLowerCase();
		const found = modes.find(
			(m) =>
				m.value.toLowerCase() === candidate ||
				(m.aliases?.some((alias) => alias.toLowerCase() === candidate) ?? false),
		);
		if (found) return found.value;
	}
	return undefined;
}

function formatNonUiMessage(
	command: string,
	guide: CommandGuideSpec,
	status: "missing_arg" | "invalid_mode",
	invalidMode?: string,
): string {
	if (status === "invalid_mode") {
		const validModes = (guide.modes ?? LITERATUR_MODES).map((m) => m.value).join(", ");
		return `/${command}: geçersiz kip "${invalidMode ?? ""}". Geçerliler: ${validModes}. Kullanım: ${guide.usage}`;
	}
	return `/${command} komutu için zorunlu argüman eksik. Kullanım: ${guide.usage} (Örnek: ${guide.example})`;
}

async function promptForModeChoice(
	ctx: ExtensionContext,
	title: string,
	modes: readonly CommandModeOption[],
): Promise<string | undefined> {
	if (canUseOverlay(ctx)) {
		return openSearchableOverlay<string>(ctx, {
			title,
			placeholder: "Kip ara (hizli, kapsam, sistemli, kulliyat, guncelle)...",
			items: modes.map((mode) => ({
				value: mode.value,
				label: `kip:${mode.label}`,
				description: mode.description,
				category: "Tarama Kipleri",
			})),
		});
	}
	if (typeof ctx.ui?.select !== "function") return undefined;
	const pickedRaw = await ctx.ui.select(title, modes.map(formatModeChoice));
	return parseModeChoice(pickedRaw, modes);
}

async function promptForManualInput(
	ctx: ExtensionContext,
	title: string,
	placeholder: string,
	subtitle?: string,
): Promise<string | undefined> {
	if (canUseOverlay(ctx)) {
		const value = await openCommandInputOverlay(ctx, {
			title,
			subtitle,
			placeholder,
		});
		const trimmed = value?.trim();
		return trimmed ? trimmed : undefined;
	}
	if (typeof ctx.ui?.input !== "function") return undefined;
	const value = await ctx.ui.input(title, placeholder);
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
}

async function promptForCandidateOrManual(
	ctx: ExtensionContext,
	title: string,
	candidates: string[],
	inputTitle: string,
	placeholder: string,
	category = "Çalışma Alanı Kaynakları",
): Promise<string | undefined> {
	if (candidates.length > 0 && canUseOverlay(ctx)) {
		const picked = await openSearchableOverlay<string>(ctx, {
			title,
			placeholder: "Belge veya slug filtreleyin...",
			items: [
				...candidates.map((item) => ({
					value: item,
					label: item,
					description: "Çalışma alanından seç",
					category,
				})),
				{
					value: MANUAL_ENTRY_OPTION,
					label: MANUAL_ENTRY_OPTION,
					description: "Özel dosya yolu, URL veya konu yazın",
					category: "Diğer",
				},
			],
		});
		if (!picked) return undefined;
		if (picked === MANUAL_ENTRY_OPTION) {
			return promptForManualInput(ctx, inputTitle, placeholder);
		}
		const trimmed = picked.trim();
		return trimmed ? trimmed : undefined;
	}
	if (candidates.length > 0 && typeof ctx.ui?.select === "function") {
		const picked = await ctx.ui.select(title, [...candidates, MANUAL_ENTRY_OPTION]);
		if (!picked) return undefined;
		if (picked === MANUAL_ENTRY_OPTION) {
			return promptForManualInput(ctx, inputTitle, placeholder);
		}
		const trimmed = picked.trim();
		return trimmed ? trimmed : undefined;
	}
	return promptForManualInput(ctx, inputTitle, placeholder);
}

async function resolveLiteraturTopic(
	ctx: ExtensionContext,
	guide: CommandGuideSpec,
	mode: string,
): Promise<string | undefined> {
	if (mode === "guncelle") {
		const slugs = listWorkspaceOutputSlugs(ctx.cwd, { fresh: true });
		return promptForCandidateOrManual(
			ctx,
			"/literatur (kip:guncelle) — Çıktı Seçin",
			slugs,
			"/literatur (kip:guncelle) — Konu veya Slug",
			guide.example,
			"Mevcut Literatür Çıktıları",
		);
	}
	const inputTitle =
		mode === "kulliyat"
			? `/literatur (kip:${mode}) — Yazar, Laboratuvar veya Kurum`
			: `/literatur (${mode === "konu" ? "varsayılan" : `kip:${mode}`}) — Konu Girin`;
	return promptForManualInput(
		ctx,
		inputTitle,
		guide.example,
		`Örnek: ${guide.example}`,
	);
}

function buildLiteraturCommand(topic: string, mode: string): string {
	return mode === "konu" ? `/literatur ${topic}` : `/literatur ${topic} kip:${mode}`;
}

function tokenizeCommandArgs(input: string): string[] {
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

function parseStyleValue(raw: string): CitationStyle {
	const key = raw.trim().toLowerCase();
	if (!SUPPORTED_STYLES.has(key)) {
		throw new Error(`Geçersiz --stil değeri: ${raw}. Desteklenenler: apa, isnad, ieee, vancouver, numeric.`);
	}
	return key as CitationStyle;
}

function parseLocaleValue(raw: string): "tr-TR" | "en-US" {
	const mapped = SUPPORTED_LOCALES[raw.trim().toLowerCase()];
	if (!mapped) throw new Error(`Geçersiz --dil değeri: ${raw}. Desteklenenler: tr-TR, en-US.`);
	return mapped;
}

function readOptionValue(args: string[], index: number, flag: string): { value: string; nextIndex: number } {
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

function parseTezBaslatArgs(args: string[]): {
	slug?: string;
	title?: string;
	author?: string;
	advisor?: string;
	university?: string;
	degree?: string;
	citationStyle?: CitationStyle;
	locale?: "tr-TR" | "en-US";
	profile?: string;
	fromProposalSlug?: string;
	fromLiteratureSlug?: string;
} {
	const out: ReturnType<typeof parseTezBaslatArgs> = {};
	for (let i = 0; i < args.length; i += 1) {
		const token = args[i]!;
		const flag = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
		if (flag === "--baslik") {
			const res = readOptionValue(args, i, "--baslik");
			out.title = res.value;
			i = res.nextIndex;
		} else if (flag === "--yazar") {
			const res = readOptionValue(args, i, "--yazar");
			out.author = res.value;
			i = res.nextIndex;
		} else if (flag === "--danisman") {
			const res = readOptionValue(args, i, "--danisman");
			out.advisor = res.value;
			i = res.nextIndex;
		} else if (flag === "--kurum") {
			const res = readOptionValue(args, i, "--kurum");
			out.university = res.value;
			i = res.nextIndex;
		} else if (flag === "--derece") {
			const res = readOptionValue(args, i, "--derece");
			out.degree = res.value;
			i = res.nextIndex;
		} else if (flag === "--stil") {
			const res = readOptionValue(args, i, "--stil");
			out.citationStyle = parseStyleValue(res.value);
			i = res.nextIndex;
		} else if (flag === "--dil") {
			const res = readOptionValue(args, i, "--dil");
			out.locale = parseLocaleValue(res.value);
			i = res.nextIndex;
		} else if (flag === "--profil") {
			const res = readOptionValue(args, i, "--profil");
			out.profile = res.value;
			i = res.nextIndex;
		} else if (flag === "--oneri") {
			const res = readOptionValue(args, i, "--oneri");
			out.fromProposalSlug = res.value;
			i = res.nextIndex;
		} else if (flag === "--literatur") {
			const res = readOptionValue(args, i, "--literatur");
			out.fromLiteratureSlug = res.value;
			i = res.nextIndex;
		} else if (!out.slug && !token.startsWith("-")) {
			out.slug = token;
		} else {
			throw new Error(`Bilinmeyen argüman: ${token}`);
		}
	}
	return out;
}

function parseTezBirlestirArgs(args: string[]): {
	slug?: string;
	libraryPath?: string;
	outPath?: string;
	citationStyle?: CitationStyle;
	locale?: "tr-TR" | "en-US";
	verify: boolean;
	offlineOnly: boolean;
	strict: boolean;
} {
	const out: ReturnType<typeof parseTezBirlestirArgs> = { verify: false, offlineOnly: false, strict: false };
	for (let i = 0; i < args.length; i += 1) {
		const token = args[i]!;
		const flag = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
		if (flag === "--kutuphane") {
			const res = readOptionValue(args, i, "--kutuphane");
			out.libraryPath = res.value;
			i = res.nextIndex;
		} else if (flag === "--cikti" || flag === "-o") {
			const res = readOptionValue(args, i, flag);
			out.outPath = res.value;
			i = res.nextIndex;
		} else if (flag === "--stil") {
			const res = readOptionValue(args, i, "--stil");
			out.citationStyle = parseStyleValue(res.value);
			i = res.nextIndex;
		} else if (flag === "--dil") {
			const res = readOptionValue(args, i, "--dil");
			out.locale = parseLocaleValue(res.value);
			i = res.nextIndex;
		} else if (token === "--dogrula") {
			out.verify = true;
		} else if (token === "--cevrimdisi") {
			out.offlineOnly = true;
		} else if (token === "--kati" || token === "--strict") {
			out.strict = true;
		} else if (!out.slug && !token.startsWith("-")) {
			out.slug = token;
		} else {
			throw new Error(`Bilinmeyen argüman: ${token}`);
		}
	}
	return out;
}

function formatConsistencySummary(consistency: ConsistencyResult | undefined): string | undefined {
	if (!consistency) return undefined;
	const issues = [...consistency.errors, ...consistency.warnings];
	if (issues.length === 0) return undefined;
	const stats = consistency.stats;
	const parts: string[] = [];
	if (stats.brokenFigureRefs.length > 0) parts.push(`kırık şekil atfı: ${stats.brokenFigureRefs.join(", ")}`);
	if (stats.brokenTableRefs.length > 0) parts.push(`kırık tablo atfı: ${stats.brokenTableRefs.join(", ")}`);
	if (stats.orphanReferences.length > 0) parts.push(`yetim kaynak: ${stats.orphanReferences.length}`);
	if (stats.numberingIssues.length > 0) parts.push(`numaralandırma sorunu: ${stats.numberingIssues.length}`);
	return [
		`Tutarlılık denetimi (${issues.length} bulgu${parts.length ? ` — ${parts.join("; ")}` : ""}):`,
		...issues.map((issue) => `  - [${issue.code}] ${issue.message}`),
	].join("\n");
}

function loadThesisSourcesForVerification(
	workspace: string,
	inventoryRelPath: string,
	libraryPath?: string,
): unknown[] {
	const root = resolveWorkspaceRoot(workspace);
	const invAbs = resolve(root, inventoryRelPath);
	if (existsSync(invAbs)) {
		const inv = readJsonFile(invAbs) as { sources?: unknown[]; records?: unknown[] };
		const items = Array.isArray(inv.sources) && inv.sources.length > 0 ? inv.sources : Array.isArray(inv.records) ? inv.records : [];
		if (items.length > 0) return items;
	}
	return readReferenceLibrary(root, libraryPath).entries;
}

async function promptThesisSlug(ctx: ExtensionContext, subcommand: string): Promise<string | undefined> {
	const slugs = listWorkspaceThesisSlugs(ctx.cwd, { fresh: true });
	if (slugs.length === 0) {
		ctx.ui?.notify?.("Bu çalışma alanında kayıtlı tez çalışma alanı yok. Önce /tez baslat <slug> ile oluşturun.", "info");
		return undefined;
	}
	if (canUseOverlay(ctx)) {
		const picked = await openSearchableOverlay<string>(ctx, {
			title: `/tez ${subcommand} — Tez Seçin`,
			placeholder: "Tez slug'ı filtreleyin...",
			items: slugs.map((slug) => ({
				value: slug,
				label: slug,
				description: "Mevcut tez çalışma alanı",
				category: "Tez Çalışma Alanları",
			})),
		});
		return picked?.trim() || undefined;
	}
	if (typeof ctx.ui?.select === "function") {
		const picked = await ctx.ui.select(`/tez ${subcommand} için tez seçin`, slugs);
		return picked?.trim() || undefined;
	}
	return undefined;
}

function emitWizardReport(
	pi: ExtensionAPI | undefined,
	ctx: ExtensionContext,
	title: string,
	lines: string[],
	level: "info" | "warning" | "error",
	badge?: string,
): void {
	if (pi) {
		sendKatipReport(pi, ctx, {
			title,
			badge,
			severity: level === "info" ? "success" : level,
			lines,
		});
		return;
	}
	ctx.ui?.notify?.(lines.join("\n"), level);
}

async function tryHandleDeterministicTezInput(
	text: string,
	ctx: ExtensionContext,
	pi?: ExtensionAPI,
): Promise<InputEventResult | undefined> {
	const match = text.trimStart().match(/^\/tez(?:\s+([\s\S]*))?$/i);
	if (!match) return undefined;
	const rawArgs = (match[1] ?? "").trim();
	if (!rawArgs) return undefined;

	const tokens = tokenizeCommandArgs(rawArgs);
	const subcommand = tokens[0]?.toLowerCase();
	if (!subcommand || !DETERMINISTIC_TEZ_SUBCOMMANDS.has(subcommand)) {
		return undefined;
	}

	const rest = tokens.slice(1);
	const workspace = resolve(ctx.cwd);

	if (subcommand === "yardim") {
		ctx.ui?.notify?.(TEZ_TUI_USAGE, "info");
		return { action: "handled" };
	}

	try {
		if (subcommand === "panel") {
			let slug: string | undefined = rest[0];
			if (!slug) {
				if (!ctx.hasUI) {
					ctx.ui?.notify?.("Kullanım: /tez panel <slug>", "warning");
					return { action: "handled" };
				}
				slug = await promptThesisSlug(ctx, "panel");
				if (!slug) return { action: "handled" };
			}
			if (canUseOverlay(ctx)) {
				await openThesisPanelOverlay(ctx, workspace, slug);
				return { action: "handled" };
			}
			const status = thesisStatus({ workspace, slug });
			const lines = [
				`Tez: ${status.title} (${status.slug})`,
				`Dizin: ${status.dir}`,
				`Birleşik çıktı: ${status.assembled ? `mevcut (${status.outputPath})` : `henüz üretilmedi (${status.outputPath})`}`,
				`Toplam sözcük: ${status.totalWords}`,
				...status.chapters.map(
					(ch) => `  - ${ch.file} (${ch.title}): ${ch.status}, ${ch.wordCount} sözcük${ch.exists ? "" : " [dosya yok]"}`,
				),
			];
			emitWizardReport(pi, ctx, `Tez Paneli: ${status.slug}`, lines, "info", `${status.totalWords} sözcük`);
			return { action: "handled" };
		}

		if (subcommand === "durum") {
			if (rest.length > 1) {
				ctx.ui?.notify?.("Kullanım: /tez durum [slug]", "warning");
				return { action: "handled" };
			}
			let slug: string | undefined = rest[0];
			if (!slug) {
				if (!ctx.hasUI) {
					ctx.ui?.notify?.("Kullanım: /tez durum <slug>", "warning");
					return { action: "handled" };
				}
				slug = await promptThesisSlug(ctx, "durum");
				if (!slug) return { action: "handled" };
			}
			const status = thesisStatus({ workspace, slug });
			const lines = [
				`Tez: ${status.title} (${status.slug})`,
				`Dizin: ${status.dir}`,
				`Birleşik çıktı: ${status.assembled ? `mevcut (${status.outputPath})` : `henüz üretilmedi (${status.outputPath})`}`,
				`Toplam sözcük: ${status.totalWords}`,
				...status.chapters.map(
					(ch) => `  - ${ch.file} (${ch.title}): ${ch.status}, ${ch.wordCount} sözcük${ch.exists ? "" : " [dosya yok]"}`,
				),
			];
			emitWizardReport(pi, ctx, `Tez Durumu: ${status.slug}`, lines, "info", `${status.totalWords} sözcük`);
			return { action: "handled" };
		}

		if (subcommand === "baslat") {
			let parsed = parseTezBaslatArgs(rest);
			let slug = parsed.slug;
			if (!slug) {
				if (!ctx.hasUI) {
					ctx.ui?.notify?.(
						'Kullanım: /tez baslat <slug> [--baslik "..."] [--yazar "..."] [--danisman "..."] [--kurum "..."] [--derece "..."] [--stil <stil>] [--dil <dil>] [--profil <id|yol>] [--oneri <slug>] [--literatur <slug>]',
						"warning",
					);
					return { action: "handled" };
				}
				if (canUseOverlay(ctx) && rest.length === 0) {
					const wiz = await runTezBaslatWizard(ctx, workspace);
					if (!wiz) return { action: "handled" };
					parsed = { ...parsed, ...wiz };
					slug = wiz.slug;
				} else {
					slug = await promptForManualInput(
						ctx,
						"/tez baslat — Tez Slug'ı Girin",
						"ornek-tez",
						"Küçük harf ve kısa çizgi kullanın (ör. klinik-yapay-zeka)",
					);
					if (!slug) return { action: "handled" };
				}
			}
			const result = initThesisWorkspace({ workspace, ...parsed, slug });
			const lines = [
				`Tez çalışma alanı oluşturuldu: ${result.dir}`,
				`Manifest: ${result.manifestPath}`,
				`Bölümler (${result.chapters.length}): ${result.chapters.map((c) => c.file).join(", ")}`,
				...(result.literatureImport
					? [`Literatür kaynak aktarımı: ${result.literatureImport.recordCount || "aktarılabilir kayıt bulunamadı"}`]
					: []),
			];
			emitWizardReport(pi, ctx, `Tez Başlatıldı: ${slug}`, lines, "info", `${result.chapters.length} bölüm`);
			publishNextSteps(ctx, { kind: "tez_baslat", slug });
			return { action: "handled" };
		}

		const parsed = parseTezBirlestirArgs(rest);
		let slug = parsed.slug;
		if (!slug) {
			if (!ctx.hasUI) {
				ctx.ui?.notify?.(
					"Kullanım: /tez birlestir <slug> [--kutuphane <yol>] [--cikti <yol>] [--stil <stil>] [--dil <dil>] [--dogrula] [--cevrimdisi] [--kati]",
					"warning",
				);
				return { action: "handled" };
			}
			slug = await promptThesisSlug(ctx, "birlestir");
			if (!slug) return { action: "handled" };
		}
		const result = assembleThesis({
			workspace,
			slug,
			libraryPath: parsed.libraryPath,
			outPath: parsed.outPath,
			citationStyle: parsed.citationStyle,
			locale: parsed.locale,
		});
		const lines = [
			`Birleştirilen tez yazıldı: ${result.outputPath}`,
			`Kaynak kökeni: ${result.provenancePath}`,
			`Kaynak envanteri: ${result.inventoryPath}`,
			`Bölüm: ${result.chapterCount} · Toplam kaynak: ${result.totalSources} · Tekil kaynak: ${result.dedupedSources} · Stil: ${result.citationStyle}`,
		];
		let level: "info" | "warning" | "error" = "info";
		let fixSummary: string | undefined;
		if (result.unresolvedCitekeys.length > 0) {
			lines.push(`Uyarı — çözülemeyen atıf anahtarları: ${result.unresolvedCitekeys.map((k) => `@${k}`).join(", ")}`);
			level = "warning";
			fixSummary = `çözülemeyen atıflar: ${result.unresolvedCitekeys.map((k) => `@${k}`).join(", ")}`;
		}
		const consistencyText = formatConsistencySummary(result.consistency);
		if (consistencyText) {
			lines.push(consistencyText);
			if (result.consistency.errors.length > 0) {
				level = "error";
				fixSummary = `${result.consistency.errors.length} tutarlılık hatası`;
			} else if (level === "info") {
				level = "warning";
			}
		}
		if (parsed.verify) {
			const entries = loadThesisSourcesForVerification(workspace, result.inventoryPath, parsed.libraryPath);
			const gate = await withCommandSpinner(
				ctx,
				{ title: "Tez kaynakçası doğrulanıyor", detail: `${entries.length} kayıt` },
				({ signal, update }) =>
					verifySourcesGate(entries, {
						strict: parsed.strict,
						offlineOnly: parsed.offlineOnly,
						signal,
						onProgress: (p) => update({ completed: p.completed, total: p.total, detail: p.current }),
					}),
			);
			lines.push(gate.formattedReport);
			if (!gate.passed) {
				lines.push(`Uyarı (tez doğrulama): ${gate.summaryLine}`);
				fixSummary = gate.summaryLine;
				level = gate.strictBlocked ? "error" : level === "error" ? "error" : "warning";
			}
		}
		emitWizardReport(pi, ctx, `Tez Birleştirildi: ${slug}`, lines, level, result.citationStyle);
		if (fixSummary) {
			publishNextSteps(ctx, {
				kind: "fix_issues",
				slug,
				summary: fixSummary,
				command: `outputs/${slug}-tez.md birleştirmesindeki şu sorunları düzelt: ${fixSummary}`,
			});
		} else {
			publishNextSteps(ctx, { kind: "tez_birlestir", slug });
		}
		return { action: "handled" };
	} catch (error) {
		if (error instanceof CommandCancelledError) {
			ctx.ui?.notify?.(error.message, "warning");
			return { action: "handled" };
		}
		const message =
			error instanceof ResearchError
				? `${error.code}: ${error.message}`
				: `Tez komutu hatası: ${error instanceof Error ? error.message : String(error)}`;
		ctx.ui?.notify?.(message, "error");
		return { action: "handled" };
	}
}

export async function handlePromptCommandInput(
	event: { text: string; source?: string },
	ctx: ExtensionContext,
	pi?: ExtensionAPI,
): Promise<InputEventResult> {
	if (event.source === "extension" || !event.text.trimStart().startsWith("/")) {
		return { action: "continue" };
	}

	const thesisIntercept = await tryHandleDeterministicTezInput(event.text, ctx, pi);
	if (thesisIntercept) {
		return thesisIntercept;
	}

	const validation = validatePromptCommandInput(event.text);
	if (!validation || validation.status === "ok") {
		return { action: "continue" };
	}

	if (!ctx.hasUI) {
		ctx.ui?.notify?.(
			formatNonUiMessage(
				validation.command,
				validation.guide,
				validation.status,
				validation.invalidMode,
			),
			"warning",
		);
		return { action: "handled" };
	}

	const { command, guide, status } = validation;

	if (status === "invalid_mode") {
		const modes = guide.modes ?? LITERATUR_MODES;
		if (!canUseOverlay(ctx) && typeof ctx.ui?.select !== "function") {
			ctx.ui?.notify?.(
				formatNonUiMessage(command, guide, "invalid_mode", validation.invalidMode),
				"warning",
			);
			return { action: "handled" };
		}

		const pickedMode = await promptForModeChoice(
			ctx,
			`Geçersiz kip "${validation.invalidMode ?? ""}" — Geçerli Kip Seçin`,
			modes,
		);
		if (!pickedMode) {
			return { action: "handled" };
		}

		const cleanArgs = validation.cleanArgsWithoutInvalidMode?.trim() ?? "";
		if (cleanArgs) {
			return {
				action: "transform",
				text: `/${command} ${cleanArgs} kip:${pickedMode}`,
			};
		}

		const topic = await resolveLiteraturTopic(ctx, guide, pickedMode);
		if (!topic) {
			return { action: "handled" };
		}
		return {
			action: "transform",
			text: buildLiteraturCommand(topic, pickedMode),
		};
	}

	if (command === "literatur") {
		const modes = guide.modes ?? LITERATUR_MODES;
		let mode = extractValidMode(validation.args, modes);
		if (!mode) {
			if (!canUseOverlay(ctx) && typeof ctx.ui?.select !== "function") {
				ctx.ui?.notify?.(formatNonUiMessage(command, guide, "missing_arg"), "warning");
				return { action: "handled" };
			}
			mode = await promptForModeChoice(
				ctx,
				"/literatur — Tarama Kipi Seçin",
				modes,
			);
			if (!mode) {
				return { action: "handled" };
			}
		}

		const topic = await resolveLiteraturTopic(ctx, guide, mode);
		if (!topic) {
			return { action: "handled" };
		}
		return {
			action: "transform",
			text: buildLiteraturCommand(topic, mode),
		};
	}

	if (DOCUMENT_COMMANDS.has(command) || command === "tez") {
		const candidates =
			command === "tez"
				? Array.from(
						new Set([
							...listWorkspaceThesisSlugs(ctx.cwd, { fresh: true }),
							...listWorkspaceOutputSlugs(ctx.cwd, { fresh: true }),
						]),
					)
				: listWorkspaceDocuments(ctx.cwd, { fresh: true });
		const arg = await promptForCandidateOrManual(
			ctx,
			`/${command} için kaynak veya belge seçin:`,
			candidates,
			`/${command} için ${guide.shortHint}`,
			guide.example,
		);
		if (!arg) {
			return { action: "handled" };
		}
		return {
			action: "transform",
			text: `/${command} ${arg}`,
		};
	}

	const value = await promptForManualInput(
		ctx,
		`/${command} için ${guide.shortHint}`,
		guide.example,
	);
	if (!value) {
		return { action: "handled" };
	}
	return {
		action: "transform",
		text: `/${command} ${value}`,
	};
}

export function registerKatipCommandWizard(pi: ExtensionAPI): void {
	if (typeof pi.on === "function") {
		pi.on("input", (event, ctx) => handlePromptCommandInput(event, ctx, pi));
	}
}
