import {
	CustomEditor,
	type ExtensionAPI,
	type ExtensionContext,
	type KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import type { EditorTheme, TUI } from "@earendil-works/pi-tui";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import { formatDuration } from "./builtin-tool-renderers.js";
import { readStatusPartsForWidth } from "./statusline.js";
import { extractToolProgress, formatProgressHeadlineForEditor } from "./tool-progress.js";

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const SPINNER_COLORS = [
	"\x1b[38;2;245;194;231m",
	"\x1b[38;2;203;166;247m",
	"\x1b[38;2;137;180;250m",
	"\x1b[38;2;116;199;236m",
	"\x1b[38;2;148;226;213m",
] as const;
const RESET_FG = "\x1b[39m";

export const KATIP_WORKING_FRAMES: string[] = SPINNER_FRAMES.map((frame, index) => {
	const color = SPINNER_COLORS[index % SPINNER_COLORS.length]!;
	return `${color}${frame}${RESET_FG}`;
});

const TOOL_PHASE_LABELS: Record<string, string> = {
	katip_kesif_yurut: "Bilimsel kaynaklar keşfediliyor...",
	katip_kimlik_uzlastir: "Kimlik ve erişim uzlaştırılıyor...",
	katip_kaynak_tara: "Kaynaklar ve DOI matrisi taranıyor...",
	katip_science_database_search: "Akademik veritabanı sorgulanıyor...",
	katip_arastirma: "Kanıt ve rapor işleniyor...",
	source_check: "Kaynaklar doğrulanıyor...",
	web_search: "Web kaynakları aranıyor...",
	fetch_content: "Sayfa içeriği getiriliyor...",
	document_parse: "Belge ayrıştırılıyor...",
	subagent: "Alt ajan çalışıyor...",
};

type ActiveToolEntry = {
	toolName: string;
	baseLabel: string;
	startedAt: number;
	updatedAt: number;
	progressText?: string;
};

type EditorRuntimeState = {
	isWorking: boolean;
	embeddedWorking: boolean;
	phaseText: string;
	spinnerIndex: number;
	timer?: ReturnType<typeof setInterval>;
	activeTui?: TUI;
	activeTools: Map<string, ActiveToolEntry>;
};

const editorState: EditorRuntimeState = {
	isWorking: false,
	embeddedWorking: false,
	phaseText: "",
	spinnerIndex: 0,
	activeTools: new Map(),
};

const subscribedLifecycleApps = new WeakSet<object>();

export function fitBorder(
	left: string,
	right: string,
	width: number,
	border: (text: string) => string,
	corners: readonly [string, string] = ["╭", "╮"],
): string {
	const safeW = Math.max(0, Math.floor(width));
	if (safeW === 0) return "";
	if (safeW === 1) return border("─");
	if (safeW === 2) return border(`${corners[0]}${corners[1]}`);

	const innerBudget = safeW - 2;
	let leftText = left;
	let rightText = right;

	const minGap = leftText && rightText ? 2 : 0;
	if (visibleWidth(leftText) + visibleWidth(rightText) + minGap > innerBudget) {
		const rightBudget = Math.max(0, innerBudget - visibleWidth(leftText) - minGap);
		rightText = rightBudget > 0 ? truncateToWidth(rightText, rightBudget, "") : "";
	}
	if (visibleWidth(leftText) + visibleWidth(rightText) + (leftText && rightText ? 2 : 0) > innerBudget) {
		const leftBudget = Math.max(0, innerBudget - visibleWidth(rightText) - (rightText ? 2 : 0));
		leftText = leftBudget > 0 ? truncateToWidth(leftText, leftBudget, "") : "";
	}

	const used = visibleWidth(leftText) + visibleWidth(rightText);
	const fillCount = Math.max(0, innerBudget - used);
	const result = `${border(corners[0])}${leftText}${border("─".repeat(fillCount))}${rightText}${border(corners[1])}`;
	return visibleWidth(result) > safeW ? truncateToWidth(result, safeW, "") : result;
}

function stopEditorSpinner(): void {
	if (editorState.timer !== undefined) {
		clearInterval(editorState.timer);
		editorState.timer = undefined;
	}
}

function phaseLabelForTool(toolName: string | undefined): string {
	if (!toolName) return "Yanıt hazırlanıyor...";
	return TOOL_PHASE_LABELS[toolName] ?? `${toolName} çalışıyor...`;
}

function formatUpstreamPartialHeadline(details: unknown): string | undefined {
	if (!details || typeof details !== "object" || Array.isArray(details)) return undefined;
	const rec = details as Record<string, unknown>;
	if (typeof rec.progress === "number" && Number.isFinite(rec.progress)) {
		const pct = Math.round(Math.max(0, Math.min(1, rec.progress)) * 100);
		const q = typeof rec.currentQuery === "string" && rec.currentQuery.trim()
			? ` · ${rec.currentQuery.trim().slice(0, 32)}`
			: "";
		return `Web kaynakları aranıyor (%${pct})${q}`;
	}
	return undefined;
}

function pickPrimaryActiveTool(): ActiveToolEntry | undefined {
	const entries = [...editorState.activeTools.values()];
	if (entries.length === 0) return undefined;
	const withProgress = entries.filter((item) => Boolean(item.progressText));
	const pool = withProgress.length > 0 ? withProgress : entries;
	return pool.sort((a, b) => b.updatedAt - a.updatedAt)[0];
}

function refreshActivePhase(ctx: ExtensionContext): void {
	const primary = pickPrimaryActiveTool();
	if (!primary) {
		editorState.phaseText = "Yanıt sentezleniyor...";
	} else {
		const extra = editorState.activeTools.size > 1 ? ` (+${editorState.activeTools.size - 1} araç)` : "";
		editorState.phaseText = `${primary.progressText ?? primary.baseLabel}${extra}`;
	}
	if (!editorState.embeddedWorking && typeof ctx.ui.setWorkingMessage === "function") {
		ctx.ui.setWorkingMessage(editorState.phaseText);
	}
}

function ensureLifecycleListeners(pi: ExtensionAPI, ctx: ExtensionContext): void {
	if (subscribedLifecycleApps.has(pi)) return;
	subscribedLifecycleApps.add(pi);

	pi.on("agent_start", () => {
		editorState.isWorking = true;
		editorState.activeTools.clear();
		editorState.phaseText = "Yanıt hazırlanıyor...";
		stopEditorSpinner();
		editorState.timer = setInterval(() => {
			editorState.spinnerIndex = (editorState.spinnerIndex + 1) % KATIP_WORKING_FRAMES.length;
			editorState.activeTui?.requestRender();
		}, 80);
		if (!editorState.embeddedWorking && typeof ctx.ui.setWorkingMessage === "function") {
			ctx.ui.setWorkingMessage("Yanıt hazırlanıyor...");
		}
		editorState.activeTui?.requestRender();
	});

	pi.on("tool_execution_start", (event) => {
		if (!editorState.isWorking) return;
		const ev = event as { toolCallId?: string; toolName?: string; parentToolCallId?: string };
		if (ev.parentToolCallId) return;
		const toolName = ev.toolName ?? "arac";
		const key = ev.toolCallId ?? toolName;
		const now = Date.now();
		editorState.activeTools.set(key, {
			toolName,
			baseLabel: phaseLabelForTool(ev.toolName),
			startedAt: now,
			updatedAt: now,
		});
		refreshActivePhase(ctx);
		editorState.activeTui?.requestRender();
	});

	pi.on("tool_execution_update", (event) => {
		if (!editorState.isWorking) return;
		const ev = event as {
			toolCallId?: string;
			toolName?: string;
			parentToolCallId?: string;
			partialResult?: { details?: unknown };
		};
		if (ev.parentToolCallId) return;
		const key = ev.toolCallId ?? ev.toolName ?? "arac";
		const existing = editorState.activeTools.get(key) ?? {
			toolName: ev.toolName ?? "arac",
			baseLabel: phaseLabelForTool(ev.toolName),
			startedAt: Date.now(),
			updatedAt: Date.now(),
		};
		const details = ev.partialResult?.details;
		const structured = extractToolProgress(details);
		const nextText = structured
			? formatProgressHeadlineForEditor(structured)
			: formatUpstreamPartialHeadline(details);
		if (nextText) {
			existing.progressText = nextText;
		}
		existing.updatedAt = Date.now();
		editorState.activeTools.set(key, existing);
		refreshActivePhase(ctx);
		editorState.activeTui?.requestRender();
	});

	pi.on("tool_execution_end", (event) => {
		if (!editorState.isWorking) return;
		const ev = event as { toolCallId?: string; toolName?: string; parentToolCallId?: string };
		if (ev.parentToolCallId) return;
		if (ev.toolCallId && editorState.activeTools.has(ev.toolCallId)) {
			editorState.activeTools.delete(ev.toolCallId);
		} else if (ev.toolName) {
			for (const [k, v] of editorState.activeTools) {
				if (v.toolName === ev.toolName) {
					editorState.activeTools.delete(k);
					break;
				}
			}
		}
		refreshActivePhase(ctx);
		editorState.activeTui?.requestRender();
	});

	const settle = () => {
		editorState.isWorking = false;
		editorState.phaseText = "";
		editorState.activeTools.clear();
		stopEditorSpinner();
		if (!editorState.embeddedWorking && typeof ctx.ui.setWorkingMessage === "function") {
			ctx.ui.setWorkingMessage(undefined);
		}
		editorState.activeTui?.requestRender();
	};

	pi.on("agent_settled", settle);
	pi.on("session_shutdown", () => {
		settle();
		editorState.embeddedWorking = false;
		editorState.activeTui = undefined;
	});
}

export class KatipEditor extends CustomEditor {
	private readonly ctx: ExtensionContext;

	constructor(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager, ctx: ExtensionContext) {
		super(tui, theme, keybindings);
		this.ctx = ctx;
		editorState.activeTui = tui;
	}

	protected override renderTopBorder(width: number, hiddenLineCount: number): string {
		const theme = this.ctx.ui.theme;
		const borderFn = (text: string) => this.borderColor(text);
		const scrollTag = hiddenLineCount > 0 ? borderFn(` ↑ ${hiddenLineCount} satır ─`) : "";

		let left = "";
		if (editorState.isWorking && width >= 20) {
			const frame = KATIP_WORKING_FRAMES[editorState.spinnerIndex % KATIP_WORKING_FRAMES.length]!;
			const label = editorState.phaseText || "Çalışıyor...";
			const primary = pickPrimaryActiveTool();
			const elapsedMs = primary ? Date.now() - primary.startedAt : 0;
			const elapsedTag = elapsedMs >= 2000 && width >= 44 ? ` ${theme.fg("dim", `· ${formatDuration(elapsedMs)}`)}` : "";
			left = `${borderFn("─")} ${frame} ${theme.fg("accent", label)}${elapsedTag} `;
		} else if (width >= 28) {
			left = `${borderFn("─")} ${theme.fg("dim", "KATIP")} `;
		}

		return fitBorder(left, scrollTag, width, borderFn, ["╭", "╮"]);
	}

	protected override renderBottomBorder(width: number, hiddenLineCount: number): string {
		const theme = this.ctx.ui.theme;
		const borderFn = (text: string) => this.borderColor(text);
		const scrollTag = hiddenLineCount > 0 ? theme.fg("dim", `↓ ${hiddenLineCount} satır`) : "";

		if (width < 24) {
			return fitBorder("", scrollTag ? ` ${scrollTag} ${borderFn("─")}` : "", width, borderFn, ["╰", "╯"]);
		}

		const statusWidth = Math.max(8, width - 8 - (scrollTag ? visibleWidth(scrollTag) + 3 : 0));
		const parts = readStatusPartsForWidth(this.ctx, theme, statusWidth);
		const left = parts.left ? `${borderFn("─")} ${parts.left} ` : "";
		const rightContent = [parts.right, scrollTag].filter(Boolean).join(" · ");
		const right = rightContent ? ` ${rightContent} ${borderFn("─")}` : "";
		return fitBorder(left, right, width, borderFn, ["╰", "╯"]);
	}

	override render(width: number): string[] {
		const lines = super.render(width);
		if (this.getText() !== "" || lines.length < 3 || width < 32) {
			return lines;
		}
		const target = lines[1];
		if (!target) return lines;
		const trailing = /( +)$/.exec(target);
		if (!trailing || trailing[1]!.length < 16) {
			return lines;
		}
		const spaceLen = trailing[1]!.length;
		const prefix = target.slice(0, target.length - spaceLen);
		const placeholder = truncateToWidth("Bir araştırma sorusu yazın veya /yardim...", Math.max(8, spaceLen - 2), "…");
		const styled = this.ctx.ui.theme.fg("dim", placeholder);
		const restSpaces = " ".repeat(Math.max(0, spaceLen - visibleWidth(styled)));
		const candidate = `${prefix}${styled}${restSpaces}`;
		if (visibleWidth(candidate) <= width) {
			lines[1] = candidate;
		}
		return lines;
	}

	dispose(): void {
		stopEditorSpinner();
		if (editorState.activeTui === this.tui) editorState.activeTui = undefined;
	}
}

export function installKatipWorkingIndicator(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	options: { embeddedInEditor?: boolean } = {},
): void {
	if (!ctx.hasUI || ctx.mode !== "tui") return;
	ensureLifecycleListeners(pi, ctx);
	if (options.embeddedInEditor) {
		editorState.embeddedWorking = true;
		if (typeof ctx.ui.setWorkingVisible === "function") {
			ctx.ui.setWorkingVisible(false);
		}
	} else {
		editorState.embeddedWorking = false;
	}
	if (typeof ctx.ui.setWorkingIndicator === "function") {
		ctx.ui.setWorkingIndicator({ frames: KATIP_WORKING_FRAMES, intervalMs: 80 });
	}
	if (typeof ctx.ui.setHiddenThinkingLabel === "function") {
		ctx.ui.setHiddenThinkingLabel("┄┄┄┄ ✦ Düşünme süreci · görmek için Ctrl+T veya tıkla ┄┄┄┄");
	}
}

export function installKatipEditor(pi: ExtensionAPI, ctx: ExtensionContext): boolean {
	if (!ctx.hasUI || ctx.mode !== "tui") return false;
	if (typeof ctx.ui.setEditorComponent !== "function") return false;
	ensureLifecycleListeners(pi, ctx);
	ctx.ui.setEditorComponent((tui, theme, keybindings) => new KatipEditor(tui, theme, keybindings, ctx));
	editorState.embeddedWorking = true;
	if (typeof ctx.ui.setWorkingVisible === "function") {
		ctx.ui.setWorkingVisible(false);
	}
	return true;
}
