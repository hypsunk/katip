import { existsSync, readdirSync, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { cpus, homedir, totalmem } from "node:os";
import { join, resolve as resolvePath } from "node:path";

import { type ExtensionAPI, type ExtensionContext, getAgentDir, type Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import { getConfiguredDocxExport, normalizeDocxExportFormat } from "../../../dist/docx/settings.js";
import { readPromptSpecs } from "../../../metadata/commands.mjs";
import { labelDocxModeTr } from "./labels-tr.js";
import { readCachedReferenceLibraryCount } from "./pipeline-widget.js";

import {
	APP_ROOT,
	createStatFileCache,
	hasExecutableOnPathAsync,
	KATIP_AGENT_LOGO,
	KATIP_VERSION,
} from "../shared.js";
import { reapplyBgAfterResets } from "./assistant-card.js";
import {
	computeHeaderAnimState,
	HEADER_ENTRANCE_MS,
	type HeaderAnimState,
	renderAnimatedLogoLines,
	shouldAnimateHeader,
} from "./header-animation.js";
import { brandTerminalTitle } from "./title.js";

type BentoBgToken = "userMessageBg" | "toolSuccessBg" | "customMessageBg";
type BentoRailColor = "accent" | "success" | "mdLink";

const DISCOVERY_WORKFLOWS = ["/arastir", "/derinarastir", "/literatur", "/scrape"] as const;
const ANALYSIS_WORKFLOWS = ["/denetle", "/incele", "/karsilastir", "/ozetle"] as const;
const EXPERIMENT_WORKFLOWS = ["/deney", "/taslak", "/tekrarla"] as const;

const WORKFLOW_SHORT_DESCRIPTIONS: Record<string, string> = {
	"/arastir": "Tüm kaynaklarda hızlı tarama ve özet",
	"/derinarastir": "Paralel ajanlar, atıf ve inceleme turları",
	"/literatur": "Konu haritalama ve sistemli derleme",
	"/scrape": "DOI, tam metin, PDF ve kaynakça toplar",
	"/denetle": "Makale iddialarını açık kodla karşılaştırır",
	"/incele": "Olası itirazlar ve düzeltme planı çıkarır",
	"/karsilastir": "Kaynak uzlaşı ve güven matrisi kurar",
	"/ozetle": "Makale, PDF veya depoyu RLM ile özetler",
	"/deney": "Hipotez dener, ölçüt kanıtı kaydeder",
	"/taslak": "Bulguları makale taslağına dönüştürür",
	"/tekrarla": "Makale veya ölçüt için tekrarlama planı",
	"/oneri": "Problem, yöntem, etik/KVKK tez önerisi",
	"/tez": "Çok bölümlü tez · durum / birlestir",
};

interface UsageFlowStep {
	text: string;
	command?: string;
}

interface UsageFlowRecipe {
	label: string;
	requires: readonly string[];
	steps: readonly UsageFlowStep[];
}

const USAGE_FLOW_RECIPES: readonly UsageFlowRecipe[] = [
	{
		label: "1. Hızlı Ödev / Seminer",
		requires: ["arastir", "taslak"],
		steps: [
			{ text: "/arastir <konu>", command: "arastir" },
			{ text: "/taslak <slug>", command: "taslak" },
			{ text: "/ciktilar (İncele)", command: "ciktilar" },
			{ text: "/docx <slug>", command: "docx" },
		],
	},
	{
		label: "2. Hakemli Dergi Makalesi",
		requires: ["literatur", "taslak", "incele"],
		steps: [
			{ text: "/literatur <konu> kip:sistemli", command: "literatur" },
			{ text: "/taslak", command: "taslak" },
			{ text: "/incele", command: "incele" },
			{ text: "/docx <slug> dergipark --kor-hakem", command: "docx" },
		],
	},
	{
		label: "3. YL / Doktora Tezi",
		requires: ["oneri", "tez"],
		steps: [
			{ text: "/oneri <konu>", command: "oneri" },
			{ text: "/tez baslat --oneri", command: "tez" },
			{ text: "/tez <slug>", command: "tez" },
			{ text: "/kaynak dogrula", command: "kaynak" },
			{ text: "/tez birlestir", command: "tez" },
			{ text: "/docx --tez", command: "docx" },
		],
	},
	{
		label: "4. PDF & Kaynakça Yönetimi",
		requires: ["ozetle", "karsilastir"],
		steps: [
			{ text: "/arama (Kütüphaneye ekle)", command: "arama" },
			{ text: "/ozetle <pdf>", command: "ozetle" },
			{ text: "/karsilastir", command: "karsilastir" },
			{ text: "/kaynak dogrula", command: "kaynak" },
		],
	},
	{
		label: "5. Kod Denetimi & Deney",
		requires: ["denetle", "tekrarla", "deney"],
		steps: [
			{ text: "/denetle <depo>", command: "denetle" },
			{ text: "/tekrarla <makale>", command: "tekrarla" },
			{ text: "/deney <fikir>", command: "deney" },
			{ text: "/taslak", command: "taslak" },
		],
	},
	{
		label: "6. Devam & Dosya Yönetimi",
		requires: ["ciktilar", "arastirma"],
		steps: [
			{ text: "/ciktilar (Oku · İncele · DOCX)", command: "ciktilar" },
			{ text: "/arastirma (kesilen koşuya --devam)", command: "arastirma" },
			{ text: "/docx ayar", command: "docx" },
		],
	},
];

const WIZARD_TIP_COMMANDS = ["literatur", "ozetle", "kaynak", "docx", "ciktilar"] as const;

const FOOTER_HINT = "Ctrl+O kart aç · Ctrl+T düşünme · /yardim tüm komutlar · /ciktilar eylem merkezi";
const PREFERRED_STARTER_COMMANDS = ["arastir", "scrape", "yardim"] as const;

function resolveStarterCommands(loadedCommandNames: ReadonlySet<string>): string[] {
	const hasCmd = (name: string): boolean => loadedCommandNames.has(name) || loadedCommandNames.has(`/${name}`);
	const preferred = PREFERRED_STARTER_COMMANDS.filter(hasCmd).map((name) => `/${name}`);
	if (preferred.length > 0) return preferred;
	return Array.from(loadedCommandNames)
		.map((name) => name.trim().replace(/^\/+/u, ""))
		.filter(Boolean)
		.slice(0, 3)
		.map((name) => `/${name}`);
}

function formatStarterSentence(starters: readonly string[]): string {
	if (starters.length === 0) return "Temiz çalışma alanı";
	if (starters.length === 1) return `Temiz çalışma alanı · ${starters[0]} ile başla`;
	return `Temiz çalışma alanı · ${starters.slice(0, -1).join(", ")} veya ${starters.at(-1)} ile başla`;
}

function formatHeaderPath(path: string): string {
	const raw = homedir();
	const home = /^[A-Za-z]:[\\/]+$/.test(raw) ? raw.slice(0, 3) : raw.replace(/[\\/]+$/, "") || (raw ? raw[0]! : "");
	const win = /^[A-Za-z]:[\\/]/.test(home) && /^[A-Za-z]:[\\/]/.test(path);
	const [p, h] = win ? [path.toLowerCase(), home.toLowerCase()] : [path, home];
	if (!home || !p.startsWith(h)) return path;
	return p.length === h.length ? "~" : p[h.length] === "/" || p[h.length] === "\\" ? `~${path.slice(home.length)}` : path;
}

function truncateVisible(text: string, maxVisible: number): string {
	if (maxVisible <= 0) return "";
	if (visibleWidth(text) <= maxVisible) return text;
	return truncateToWidth(text, maxVisible, maxVisible <= 1 ? "" : "…");
}

function padRight(text: string, width: number): string {
	const clipped = truncateVisible(text, width);
	const gap = Math.max(0, width - visibleWidth(clipped));
	return `${clipped}${" ".repeat(gap)}`;
}

function centerText(text: string, width: number): string {
	const textWidth = visibleWidth(text);
	if (textWidth >= width) return truncateToWidth(text, width, "");
	const left = Math.floor((width - textWidth) / 2);
	const right = width - textWidth - left;
	return `${" ".repeat(left)}${text}${" ".repeat(right)}`;
}

function getCurrentModelLabel(ctx: ExtensionContext): string {
	if (ctx.model) return `${ctx.model.provider}/${ctx.model.id}`;
	const branch = ctx.sessionManager.getBranch();
	for (let index = branch.length - 1; index >= 0; index -= 1) {
		const entry = branch[index]!;
		if (entry.type === "model_change") return `${(entry as any).provider}/${(entry as any).modelId}`;
	}
	return "seçilmedi";
}

function extractMessageText(message: unknown): string {
	if (!message || typeof message !== "object") return "";
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((item) => {
			if (!item || typeof item !== "object") return "";
			const record = item as { type?: string; text?: unknown; name?: unknown };
			if (record.type === "text" && typeof record.text === "string") return record.text;
			if (record.type === "toolCall") return `[${typeof record.name === "string" ? record.name : "araç"}]`;
			return "";
		})
		.filter(Boolean)
		.join(" ");
}

function getRecentActivitySummary(ctx: ExtensionContext): string {
	const branch = ctx.sessionManager.getBranch();
	for (let index = branch.length - 1; index >= 0; index -= 1) {
		const entry = branch[index]!;
		if (entry.type !== "message") continue;
		const msg = entry as any;
		const text = extractMessageText(msg.message).replace(/\s+/g, " ").trim();
		if (!text) continue;
		const role = msg.message.role === "assistant"
			? "ajan"
			: msg.message.role === "user"
				? "siz"
				: msg.message.role === "toolResult"
					? "araç"
					: msg.message.role;
		return `${role}: ${text}`;
	}
	return "";
}

async function buildAgentCatalogSummary(): Promise<{ agents: string[]; chains: string[] }> {
	const agents: string[] = [];
	const chains: string[] = [];
	try {
		const entries = await readdir(resolvePath(APP_ROOT, ".katip", "agents"), { withFileTypes: true });
		for (const entry of entries) {
			if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
			if (entry.name.endsWith(".chain.md")) {
				chains.push(entry.name.replace(/\.chain\.md$/i, ""));
			} else {
				agents.push(entry.name.replace(/\.md$/i, ""));
			}
		}
	} catch {
		return { agents: [], chains: [] };
	}
	agents.sort();
	chains.sort();
	return { agents, chains };
}

type SystemResources = {
	cpu: string;
	cores: number;
	ramTotal: string;
	ramFree: string;
	gpu: string | null;
	docker: boolean;
};

let cachedResources: SystemResources | null = null;
let pendingResources: Promise<SystemResources> | null = null;
const HEADER_SETTINGS_CACHE = createStatFileCache<{ katipUi?: { animations?: boolean; compactHeader?: string }; docxFormat: ReturnType<typeof getConfiguredDocxExport>["format"] }>(4);
const BOUND_SUMMARY_PI = new WeakSet<object>();
const BOUND_ANIM_PI = new WeakSet<object>();
const BOUND_ANIM_CTRL = new WeakMap<object, { onStart: () => void; onSettled: () => void; onShutdown: () => void }>();

function detectSystemResourcesAsync(): Promise<SystemResources> {
	if (cachedResources) return Promise.resolve(cachedResources);
	return (pendingResources ??= hasExecutableOnPathAsync("docker").then((docker) => {
		const cpuList = cpus();
		cachedResources = {
			cpu: cpuList[0]?.model?.trim() ?? "",
			cores: cpuList.length,
			ramTotal: `${Math.round(totalmem() / (1024 ** 3))}GB`,
			ramFree: "",
			gpu: null,
			docker,
		};
		return cachedResources;
	}).catch((error) => {
		pendingResources = null;
		throw error;
	}));
}

const AGENT_ROLE_LABELS: Record<string, string> = {
	researcher: "Araştırmacı",
	reviewer: "Hakem",
	verifier: "Doğrulayıcı",
};

type WorkflowInfo = { name: string; description: string };

// Only KATIP's own workflows; other packages (pi-subagents) also ship prompt commands.
// `/tarif` is deliberately hidden from the startup header while remaining a working command.
export function getResearchWorkflows(pi: Pick<ExtensionAPI, "getCommands">, appRoot = APP_ROOT): WorkflowInfo[] {
	const katipWorkflows = new Set(
		readPromptSpecs(appRoot)
			.filter((spec) => spec.name !== "tarif")
			.map((spec) => spec.name),
	);
	return pi.getCommands()
		.filter((cmd) => cmd.source === "prompt" && katipWorkflows.has(cmd.name))
		.map((cmd) => ({ name: `/${cmd.name}`, description: cmd.description ?? "" }))
		.sort((a, b) => a.name.localeCompare(b.name));
}

function summarizeWorkflowDescription(wf: WorkflowInfo): string {
	const mapped = WORKFLOW_SHORT_DESCRIPTIONS[wf.name];
	if (mapped) return mapped;
	const raw = wf.description.replace(/\s+/g, " ").trim();
	if (!raw) return "";
	const clause = raw.split(/[;.]/, 1)[0]?.trim() ?? raw;
	return clause || raw;
}

function formatWorkflowRow(theme: Theme, wf: WorkflowInfo, innerW: number): string {
	const cmdW = innerW >= 36 ? 14 : Math.max(8, Math.floor(innerW * 0.35));
	const descW = Math.max(0, innerW - cmdW - 1);
	const cmdText = theme.fg("accent", padRight(wf.name, cmdW));
	if (descW === 0) return cmdText;
	const desc = summarizeWorkflowDescription(wf);
	const descText = theme.fg("dim", truncateVisible(desc, descW));
	return `${cmdText} ${descText}`;
}

function formatLabeledRow(
	theme: Theme,
	label: string,
	value: string,
	innerW: number,
	valueColor: "text" | "dim" = "dim",
): string {
	const labelW = innerW >= 36 ? 13 : Math.max(7, Math.floor(innerW * 0.32));
	const valW = Math.max(0, innerW - labelW - 1);
	const labelText = theme.fg("dim", padRight(label, labelW));
	if (valW === 0) return labelText;
	return `${labelText} ${theme.fg(valueColor, truncateVisible(value, valW))}`;
}

function renderBentoCardLine(
	theme: Theme,
	cardW: number,
	bgToken: BentoBgToken,
	railColor: BentoRailColor,
	content: string,
): string {
	const innerW = Math.max(1, cardW - 3);
	const rail = theme.fg(railColor, "▌");
	const hasBg = typeof theme.bg === "function";
	const bgAnsi = typeof theme.getBgAnsi === "function" ? theme.getBgAnsi(bgToken) : "";
	const fitted = visibleWidth(content) > innerW
		? truncateToWidth(content, innerW, innerW <= 1 ? "" : "…")
		: content;
	const rightPad = " ".repeat(Math.max(0, innerW - visibleWidth(fitted)));
	const body = reapplyBgAfterResets(`${rail} ${fitted}${rightPad} `, bgAnsi);
	const line = hasBg ? theme.bg(bgToken, body) : body;
	return visibleWidth(line) > cardW ? truncateToWidth(line, cardW, "") : line;
}

function renderBentoCard(
	theme: Theme,
	cardW: number,
	bgToken: BentoBgToken,
	railColor: BentoRailColor,
	title: string,
	bodyLines: string[],
): string[] {
	const lines = [
		renderBentoCardLine(theme, cardW, bgToken, railColor, theme.fg(railColor, theme.bold(title))),
	];
	for (const line of bodyLines) {
		lines.push(renderBentoCardLine(theme, cardW, bgToken, railColor, line));
	}
	return lines;
}

function renderWorkflowCard(
	theme: Theme,
	cardW: number,
	bgToken: BentoBgToken,
	railColor: BentoRailColor,
	title: string,
	groupWorkflows: WorkflowInfo[],
): string[] {
	const innerW = Math.max(1, cardW - 3);
	const body = groupWorkflows.length > 0
		? groupWorkflows.map((wf) => formatWorkflowRow(theme, wf, innerW))
		: [theme.fg("dim", "—")];
	return renderBentoCard(theme, cardW, bgToken, railColor, title, body);
}

function resolveAvailableUsageFlows(loadedCommandNames: ReadonlySet<string>): Array<{ label: string; steps: string[] }> {
	const out: Array<{ label: string; steps: string[] }> = [];
	for (const recipe of USAGE_FLOW_RECIPES) {
		if (!recipe.requires.every((cmd) => loadedCommandNames.has(cmd))) continue;
		const steps = recipe.steps
			.filter((step) => !step.command || loadedCommandNames.has(step.command))
			.map((step) => step.text);
		if (steps.length >= 2) {
			out.push({ label: recipe.label, steps });
		}
	}
	return out;
}

function formatUsageFlowRow(
	theme: Theme,
	flow: { label: string; steps: string[] },
	innerW: number,
): string {
	const chain = flow.steps
		.map((step) => theme.fg("accent", step))
		.join(theme.fg("dim", " → "));
	if (innerW < 58) {
		const shortLabel = flow.label.replace(/^\d+\.\s*/, "");
		return truncateVisible(`${theme.fg("text", shortLabel)}: ${chain}`, innerW);
	}
	const labelW = innerW >= 80 ? 27 : 22;
	const labelText = theme.fg("text", padRight(flow.label, labelW));
	const chainW = Math.max(0, innerW - labelW - 1);
	if (chainW === 0) return labelText;
	return `${labelText} ${truncateVisible(chain, chainW)}`;
}

function renderUsageFlowsCard(
	theme: Theme,
	cardW: number,
	flows: ReadonlyArray<{ label: string; steps: string[] }>,
	loadedCommandNames: ReadonlySet<string>,
): string[] {
	if (flows.length === 0) return [];
	const innerW = Math.max(1, cardW - 3);
	const body = flows.map((flow) => formatUsageFlowRow(theme, flow, innerW));
	const wizardCmds = WIZARD_TIP_COMMANDS.filter((name) => loadedCommandNames.has(name)).map((name) => `/${name}`);
	if (wizardCmds.length > 0) {
		const cmdList = wizardCmds.join(", ");
		const tipLine = `${theme.fg("success", "✦ İpucu:")} ${theme.fg("dim", "Bayrak ezberleme — boş")} ${theme.fg("accent", cmdList)} ${theme.fg("dim", "+ Enter sihirbazı açar")}`;
		body.push(truncateVisible(tipLine, innerW));
	}
	return renderBentoCard(
		theme,
		cardW,
		"customMessageBg",
		"mdLink",
		"◆ Nasıl Kullanılır? — Uçtan Uca Akademik Akışlar",
		body,
	);
}

function createDimmedTheme(theme: Theme): Theme {
	return {
		fg: (_color: Parameters<Theme["fg"]>[0], text: string) => theme.fg("dim", text),
		bold: (text: string) => text,
		bg: typeof theme.bg === "function" ? theme.bg.bind(theme) : undefined,
		getBgAnsi: typeof theme.getBgAnsi === "function" ? theme.getBgAnsi.bind(theme) : undefined,
	} as unknown as Theme;
}

function equalizeCardPair(
	theme: Theme,
	dimTheme: Theme,
	colW: number,
	leftSpec: { lines: string[]; bg: BentoBgToken; rail: BentoRailColor; dimmed?: boolean },
	rightSpec: { lines: string[]; bg: BentoBgToken; rail: BentoRailColor; dimmed?: boolean },
): string[] {
	const maxH = Math.max(leftSpec.lines.length, rightSpec.lines.length);
	const left = leftSpec.lines.slice();
	const right = rightSpec.lines.slice();
	const leftTheme = leftSpec.dimmed ? dimTheme : theme;
	const rightTheme = rightSpec.dimmed ? dimTheme : theme;
	while (left.length < maxH) {
		left.push(renderBentoCardLine(leftTheme, colW, leftSpec.bg, leftSpec.rail, ""));
	}
	while (right.length < maxH) {
		right.push(renderBentoCardLine(rightTheme, colW, rightSpec.bg, rightSpec.rail, ""));
	}
	const combined: string[] = [];
	for (let i = 0; i < maxH; i += 1) {
		combined.push(`${left[i]}  ${right[i]}`);
	}
	return combined;
}

function readCachedHeaderSettings(): { katipUi?: { animations?: boolean; compactHeader?: string }; docxLabel: string } {
	const settingsPath = resolvePath(getAgentDir(), "settings.json");
	const raw = HEADER_SETTINGS_CACHE.get(settingsPath, () => {
		let katipUi: { animations?: boolean; compactHeader?: string } | undefined;
		try { katipUi = (JSON.parse(readFileSync(settingsPath, "utf8")) as { katipUi?: { animations?: boolean; compactHeader?: string } }).katipUi; } catch {}
		let docxFormat: ReturnType<typeof getConfiguredDocxExport>["format"] = "kaeu";
		try { docxFormat = getConfiguredDocxExport(settingsPath).format; } catch {}
		return { katipUi, docxFormat };
	});
	const activeFormat = normalizeDocxExportFormat(process.env.KATIP_DOCX_FORMAT) ?? raw.docxFormat;
	return { katipUi: raw.katipUi, docxLabel: labelDocxModeTr(activeFormat) };
}

function readHeaderUiPrefs(): { animations: boolean; compactHeader: "auto" | "always" | "never" } {
	const { katipUi } = readCachedHeaderSettings();
	const mode = katipUi?.compactHeader;
	return { animations: katipUi?.animations !== false && process.env.KATIP_NO_ANIM !== "1", compactHeader: mode === "always" || mode === "never" ? mode : "auto" };
}

type WorkspaceSummary = {
	resumableRuns: number;
	outputFiles: number;
	libraryCount: number;
	docxLabel: string;
	isEmpty: boolean;
};

const WORKSPACE_SUMMARY_TTL_MS = 2_000;
let cachedWorkspaceSummary: { cwd: string; at: number; resumableRuns: number; outputFiles: number; libraryCount: number } | null = null;

function invalidateWorkspaceSummaryCache(): void {
	cachedWorkspaceSummary = null;
}

function summarizeWorkspaceLive(cwd: string): WorkspaceSummary {
	const now = Date.now();
	const docxLabel = readCachedHeaderSettings().docxLabel;
	if (cachedWorkspaceSummary && cachedWorkspaceSummary.cwd === cwd && now - cachedWorkspaceSummary.at < WORKSPACE_SUMMARY_TTL_MS) {
		const { resumableRuns, outputFiles, libraryCount } = cachedWorkspaceSummary;
		return { resumableRuns, outputFiles, libraryCount, docxLabel, isEmpty: resumableRuns === 0 && outputFiles === 0 && libraryCount === 0 };
	}
	let resumableRuns = 0;
	let outputFiles = 0;
	let libraryCount = 0;
	try {
		const plansDir = join(cwd, "outputs", ".plans");
		if (existsSync(plansDir)) {
			resumableRuns = readdirSync(plansDir).filter((f) => f.endsWith(".state.json")).length;
		}
		const outDir = join(cwd, "outputs");
		if (existsSync(outDir)) {
			outputFiles = readdirSync(outDir, { withFileTypes: true }).filter((e) => e.isFile() && !e.name.startsWith(".")).length;
		}
		libraryCount = readCachedReferenceLibraryCount(cwd);
	} catch {}
	cachedWorkspaceSummary = { cwd, at: now, resumableRuns, outputFiles, libraryCount };
	return { resumableRuns, outputFiles, libraryCount, docxLabel, isEmpty: resumableRuns === 0 && outputFiles === 0 && libraryCount === 0 };
}

export function installKatipHeader(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	cache: { agentSummaryPromise?: Promise<{ agents: string[]; chains: string[] }> },
): void | Promise<void> {
	if (!ctx.hasUI) return;

	cache.agentSummaryPromise ??= buildAgentCatalogSummary();

	return Promise.all([cache.agentSummaryPromise, detectSystemResourcesAsync()]).then(([agentData, resources]) => {
		const allCommands = pi.getCommands();
		const loadedCommandNames = new Set(allCommands.map((cmd) => cmd.name));
		const workflows = getResearchWorkflows(pi);
		const usageFlows = resolveAvailableUsageFlows(loadedCommandNames);
		const toolCount = pi.getAllTools().length;
		const commandCount = allCommands.length;
		const agentCount = agentData.agents.length + agentData.chains.length;
		const agentLabels = agentData.agents.map((name) => AGENT_ROLE_LABELS[name] ?? name);
		const activitySnapshot = getRecentActivitySummary(ctx);

		const visibleWorkflows = workflows.filter((wf) => wf.name !== "/gunluk");
		const byName = new Map(visibleWorkflows.map((wf) => [wf.name, wf]));
		const groupedNames = new Set<string>([
			...DISCOVERY_WORKFLOWS,
			...ANALYSIS_WORKFLOWS,
			...EXPERIMENT_WORKFLOWS,
		]);
		const discoveryGroup = DISCOVERY_WORKFLOWS
			.map((name) => byName.get(name))
			.filter((wf): wf is WorkflowInfo => Boolean(wf));
		const analysisGroup = ANALYSIS_WORKFLOWS
			.map((name) => byName.get(name))
			.filter((wf): wf is WorkflowInfo => Boolean(wf));
		const extraGroup = visibleWorkflows.filter((wf) => !groupedNames.has(wf.name));
		const experimentGroup = [
			...EXPERIMENT_WORKFLOWS
				.map((name) => byName.get(name))
				.filter((wf): wf is WorkflowInfo => Boolean(wf)),
			...extraGroup,
		];

		ctx.ui.setHeader((tui, theme) => {
			brandTerminalTitle(tui?.terminal);
			const maxLogoW = Math.max(...KATIP_AGENT_LOGO.map((line) => line.length));
			const dimTheme = createDimmedTheme(theme);
			const uiPrefs = readHeaderUiPrefs();
			const animate = uiPrefs.animations && shouldAnimateHeader(tui);
			let startAt = Date.now();
			let paused = false;
			let pausedElapsed = 0;
			let lastRenderKey = "";
			let timer: ReturnType<typeof setInterval> | null = null;

			const getAnimState = (): HeaderAnimState => {
				if (!animate) return computeHeaderAnimState(0, false);
				const elapsed = paused ? pausedElapsed : Math.max(0, Date.now() - startAt);
				if (elapsed >= HEADER_ENTRANCE_MS && process.env.KATIP_HEADER_LOOP !== "1") {
					return computeHeaderAnimState(0, false);
				}
				return computeHeaderAnimState(elapsed, true);
			};

			const clearAnimTimer = () => {
				if (timer !== null) {
					clearInterval(timer);
					timer = null;
				}
			};

			const animKey = (state: HeaderAnimState): string =>
				`${state.phase}:${state.frame}:${state.revealedInfoLines}:${state.revealedCards}`;

			if (typeof pi.on === "function") { BOUND_ANIM_CTRL.get(pi)?.onShutdown(); BOUND_ANIM_CTRL.delete(pi); }
			if (animate) {
				lastRenderKey = animKey(getAnimState());
				timer = setInterval(() => {
					if (paused) return;
					const elapsed = Math.max(0, Date.now() - startAt);
					const state = getAnimState();
					const key = animKey(state);
					if (key !== lastRenderKey) {
						lastRenderKey = key;
						tui.requestRender();
					}
					if (elapsed >= HEADER_ENTRANCE_MS && process.env.KATIP_HEADER_LOOP !== "1") {
						clearAnimTimer();
					}
				}, 75);
				timer.unref?.();

				if (typeof pi.on === "function") {
					BOUND_ANIM_CTRL.set(pi, {
						onStart: () => { if (!paused) { pausedElapsed = Math.max(0, Date.now() - startAt); paused = true; } },
						onSettled: () => { if (paused) { paused = false; startAt = Date.now() - Math.max(pausedElapsed, HEADER_ENTRANCE_MS); clearAnimTimer(); } },
						onShutdown: () => clearAnimTimer(),
					});
					if (!BOUND_ANIM_PI.has(pi)) {
						BOUND_ANIM_PI.add(pi);
						pi.on("agent_start", () => BOUND_ANIM_CTRL.get(pi)?.onStart());
						pi.on("agent_settled", () => BOUND_ANIM_CTRL.get(pi)?.onSettled());
						pi.on("session_shutdown", () => BOUND_ANIM_CTRL.get(pi)?.onShutdown());
					}
				}
			}
			if (typeof pi.on === "function" && !BOUND_SUMMARY_PI.has(pi)) {
				BOUND_SUMMARY_PI.add(pi);
				pi.on("tool_result", invalidateWorkspaceSummaryCache);
				pi.on("agent_end", invalidateWorkspaceSummaryCache);
			}
			let cachedIdleKey = "";
			let cachedIdleLines: string[] | null = null;

			const render = (width: number): string[] => {
				const safeW = Math.max(1, Math.floor(width));
				const gridW = safeW >= 4 ? Math.min(safeW - 2, 136) : safeW;
				const outerPad = " ".repeat(Math.max(0, Math.floor((safeW - gridW) / 2)));
				const isWide = gridW >= 88;
				const tuiRows = (tui as unknown as { terminal?: { rows?: number } })?.terminal?.rows;
				const termRows = tuiRows ?? (process.stdout.isTTY ? process.stdout.rows : undefined) ?? 40;
				const heightMode = uiPrefs.compactHeader === "always"
					? "compact"
					: uiPrefs.compactHeader === "never"
						? "full"
						: termRows < 26
							? "compact"
							: termRows < 39
								? "medium"
								: "full";
				const animState = getAnimState();
				const isEntrance = animState.phase === "entrance";
				const isIdle = animState.phase === "idle";
				const lines: string[] = [];

				const push = (line: string) => {
					const full = `${outerPad}${line}`;
					lines.push(visibleWidth(full) > safeW ? truncateToWidth(full, safeW, "") : full);
				};

				const modelLabel = getCurrentModelLabel(ctx);
				const sessionId = ctx.sessionManager.getSessionName()?.trim() || ctx.sessionManager.getSessionId();
				const ws = summarizeWorkspaceLive(ctx.cwd);
				const idleKey = isIdle ? `${safeW}\0${heightMode}\0${modelLabel}\0${sessionId}\0${ctx.cwd}\0${ws.resumableRuns}:${ws.outputFiles}:${ws.libraryCount}:${ws.docxLabel}` : "";
				if (isIdle && cachedIdleLines && cachedIdleKey === idleKey) return cachedIdleLines;
				const dirLabel = formatHeaderPath(ctx.cwd);
				const sysParts = [`${resources.cores} çekirdek`, resources.ramTotal];
				if (resources.docker) sysParts.push("docker");
				const sysSummary = sysParts.join(" · ");
				const agentsSummary = agentLabels.length > 0 ? agentLabels.join(" · ") : "Araştırmacı · Hakem · Doğrulayıcı";
				const starterCommands = resolveStarterCommands(loadedCommandNames);
				const wsSummary = ws.isEmpty
					? formatStarterSentence(starterCommands)
					: `${ws.resumableRuns} koşu · ${ws.outputFiles} çıktı · ${ws.libraryCount} kaynak · DOCX: ${ws.docxLabel}`;

				if (heightMode === "compact") {
					push("");
					push(renderBentoCardLine(
						theme, gridW, "customMessageBg", "accent",
						`${theme.fg("accent", theme.bold(`◆ KATIP v${KATIP_VERSION}`))} ${theme.fg("dim", "·")} ${theme.fg("success", "●")} ${theme.fg("text", truncateVisible(modelLabel, 36))} ${theme.fg("dim", `· ${dirLabel}`)}`,
					));
					push(renderBentoCardLine(theme, gridW, "userMessageBg", "mdLink", theme.fg(ws.isEmpty ? "accent" : "dim", wsSummary)));
					push(theme.fg("dim", centerText(truncateVisible(FOOTER_HINT, gridW), gridW)));
					push("");
					if (isIdle) { cachedIdleKey = idleKey; cachedIdleLines = lines; }
					return lines;
				}

				push("");
				if (gridW >= maxLogoW) {
					for (const logoLine of renderAnimatedLogoLines(KATIP_AGENT_LOGO, animState, theme)) {
						push(centerText(logoLine, gridW));
					}
				} else {
					push(centerText(truncateVisible(theme.fg("accent", theme.bold(`◆ KATIP v${KATIP_VERSION}`)), gridW), gridW));
				}
				push("");

				const infoCardW = Math.min(gridW, Math.max(58, Math.floor(gridW * 0.56)));
				const infoInnerW = Math.max(1, infoCardW - 3);
				const infoPad = " ".repeat(Math.max(0, Math.floor((gridW - infoCardW) / 2)));
				const infoRows: Array<{ styled: string; plain: string }> = [
					{ styled: `${theme.fg("accent", theme.bold(`◆ KATIP v${KATIP_VERSION}`))} ${theme.fg("dim", "· Yapay Zekâ Araştırma Ajanı")}`, plain: `◆ KATIP v${KATIP_VERSION} · Yapay Zekâ Araştırma Ajanı` },
					{ styled: `${theme.fg("success", "●")} ${theme.fg("text", truncateVisible(modelLabel, Math.max(1, infoInnerW - 2)))}`, plain: `● ${truncateVisible(modelLabel, Math.max(1, infoInnerW - 2))}` },
					{ styled: theme.fg("dim", `${toolCount} araç · ${agentCount} ajan · ${commandCount} komut`), plain: `${toolCount} araç · ${agentCount} ajan · ${commandCount} komut` },
					{ styled: `${theme.fg("dim", "sistem:")} ${theme.fg("dim", truncateVisible(sysSummary, Math.max(1, infoInnerW - 8)))}`, plain: `sistem: ${truncateVisible(sysSummary, Math.max(1, infoInnerW - 8))}` },
					{ styled: `${theme.fg("dim", "dizin:")} ${theme.fg("text", truncateVisible(dirLabel, Math.max(1, infoInnerW - 7)))}`, plain: `dizin: ${truncateVisible(dirLabel, Math.max(1, infoInnerW - 7))}` },
				];
				for (let i = 0; i < infoRows.length; i += 1) {
					const row = infoRows[i]!;
					const rowDimmed = isEntrance && i >= animState.revealedInfoLines;
					const content = rowDimmed
						? theme.fg("dim", centerText(truncateVisible(row.plain, infoInnerW), infoInnerW))
						: centerText(truncateVisible(row.styled, infoInnerW), infoInnerW);
					push(`${infoPad}${renderBentoCardLine(theme, infoCardW, "customMessageBg", "accent", content)}`);
				}
				push("");

				const colW = isWide ? Math.floor((gridW - 2) / 2) : gridW;
				const sessionInnerW = Math.max(1, colW - 3);
				const card0Dimmed = isEntrance && 0 >= animState.revealedCards;
				const card1Dimmed = isEntrance && 1 >= animState.revealedCards;
				const card2Dimmed = isEntrance && 2 >= animState.revealedCards;
				const card3Dimmed = isEntrance && 3 >= animState.revealedCards;
				const sessionTheme = card3Dimmed ? dimTheme : theme;
				const sessionBody: string[] = [
					formatLabeledRow(sessionTheme, "oturum", sessionId, sessionInnerW, "dim"),
					formatLabeledRow(sessionTheme, "ajanlar", agentsSummary, sessionInnerW, "dim"),
					formatLabeledRow(sessionTheme, "çalışma", ws.isEmpty ? "yeni proje" : `${ws.resumableRuns} koşu · ${ws.outputFiles} çıktı`, sessionInnerW, "text"),
					formatLabeledRow(sessionTheme, "kütüphane", `${ws.libraryCount} kaynak · DOCX: ${ws.docxLabel}`, sessionInnerW, "dim"),
				];
				if (ws.isEmpty && starterCommands.length > 0) {
					sessionBody.push(formatLabeledRow(sessionTheme, "başla", starterCommands.join(" · "), sessionInnerW, "text"));
				} else if (!ws.isEmpty && activitySnapshot) {
					sessionBody.push(formatLabeledRow(sessionTheme, "son etkinlik", activitySnapshot, sessionInnerW, "dim"));
				}
				if (agentData.chains.length > 0 && !ws.isEmpty) {
					sessionBody.push(formatLabeledRow(sessionTheme, "zincirler", agentData.chains.join(" · "), sessionInnerW, "dim"));
				}

				const topLeftLines = renderWorkflowCard(card0Dimmed ? dimTheme : theme, colW, "userMessageBg", "accent", "◆ Keşif & Literatür", discoveryGroup);
				const topRightLines = renderWorkflowCard(card1Dimmed ? dimTheme : theme, colW, "toolSuccessBg", "success", "◆ Analiz & Doğrulama", analysisGroup);
				const bottomLeftLines = renderWorkflowCard(card2Dimmed ? dimTheme : theme, colW, "customMessageBg", "mdLink", "◆ Deney & Yazım", experimentGroup);
				const bottomRightLines = renderBentoCard(sessionTheme, colW, "userMessageBg", "accent", "◆ Oturum & Ajanlar", sessionBody);

				if (isWide) {
					for (const line of equalizeCardPair(theme, dimTheme, colW, { lines: topLeftLines, bg: "userMessageBg", rail: "accent", dimmed: card0Dimmed }, { lines: topRightLines, bg: "toolSuccessBg", rail: "success", dimmed: card1Dimmed })) push(line);
					push("");
					for (const line of equalizeCardPair(theme, dimTheme, colW, { lines: bottomLeftLines, bg: "customMessageBg", rail: "mdLink", dimmed: card2Dimmed }, { lines: bottomRightLines, bg: "userMessageBg", rail: "accent", dimmed: card3Dimmed })) push(line);
				} else {
					for (const cardLines of [topLeftLines, topRightLines, bottomLeftLines, bottomRightLines]) {
						for (const line of cardLines) push(line);
						push("");
					}
				}

				if (heightMode === "full") {
					const flowCardLines = renderUsageFlowsCard(card3Dimmed ? dimTheme : theme, gridW, usageFlows, loadedCommandNames);
					if (flowCardLines.length > 0) {
						if (isWide) push("");
						for (const line of flowCardLines) push(line);
						if (!isWide) push("");
					}
				}

				if (isWide) push("");
				push(theme.fg("dim", centerText(truncateVisible(FOOTER_HINT, gridW), gridW)));
				push("");
				if (isIdle) { cachedIdleKey = idleKey; cachedIdleLines = lines; }
				return lines;
			};

			return {
				render,
				invalidate() { cachedIdleLines = null; invalidateWorkspaceSummaryCache(); },
				dispose() {
					clearAnimTimer();
				},
			};
		});
	});
}
