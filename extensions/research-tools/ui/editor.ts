import {
	CustomEditor,
	type ExtensionAPI,
	type ExtensionContext,
	type KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import type { EditorTheme, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import { formatDuration } from "./builtin-tool-renderers.js";
import {
	formatLiveCommandHint,
	getCommandGuide,
	type CommandGuideSpec,
} from "./command-guide-catalog.js";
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
	katip_docx_kaeu: "KAEÜ Tez DOCX hazırlanıyor...",
	katip_docx_yok_tez: "YÖK Tez DOCX hazırlanıyor...",
	katip_docx_dergipark: "DergiPark DOCX hazırlanıyor...",
	katip_kaynak: "Kaynak kütüphanesi güncelleniyor...",
	katip_tez: "Tez çalışma alanı işleniyor...",
	source_check: "Kaynaklar doğrulanıyor...",
	web_search: "Web kaynakları aranıyor...",
	fetch_content: "Sayfa içeriği getiriliyor...",
	get_search_content: "Arama içeriği okunuyor...",
	code_search: "Kod kaynakları taranıyor...",
	document_parse: "Belge ayrıştırılıyor...",
	document_search: "Belge içinde aranıyor...",
	document_screenshot: "Belge sayfası görüntüleniyor...",
	subagent: "Alt ajan çalışıyor...",
	alpha_search: "alphaXiv makaleleri aranıyor...",
	alpha_get_paper: "alphaXiv makalesi alınıyor...",
	alpha_ask_paper: "alphaXiv makalesi sorgulanıyor...",
	alpha_annotate_paper: "alphaXiv notu ekleniyor...",
	alpha_list_annotations: "alphaXiv notları listeleniyor...",
	alpha_read_code: "alphaXiv kodu okunuyor...",
	hf_dataset_info: "HF veri kümesi inceleniyor...",
	hf_repo_files: "HF depo dosyaları listeleniyor...",
	hf_repo_read_file: "HF dosyası okunuyor...",
	read: "Dosya okunuyor...",
	write: "Dosya yazılıyor...",
	edit: "Dosya düzenleniyor...",
	grep: "Metin aranıyor...",
	find: "Dosya aranıyor...",
	ls: "Dizin listeleniyor...",
	bash: "Komut çalıştırılıyor...",
	powershell: "Komut çalıştırılıyor...",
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

	let leftW = leftText ? visibleWidth(leftText) : 0;
	let rightW = rightText ? visibleWidth(rightText) : 0;
	const minGap = leftText && rightText ? 2 : 0;
	if (leftW + rightW + minGap > innerBudget) {
		const rightBudget = Math.max(0, innerBudget - leftW - minGap);
		rightText = rightBudget > 0 ? truncateToWidth(rightText, rightBudget, "") : "";
		rightW = rightText ? visibleWidth(rightText) : 0;
	}
	if (leftW + rightW + (leftText && rightText ? 2 : 0) > innerBudget) {
		const leftBudget = Math.max(0, innerBudget - rightW - (rightText ? 2 : 0));
		leftText = leftBudget > 0 ? truncateToWidth(leftText, leftBudget, "") : "";
		leftW = leftText ? visibleWidth(leftText) : 0;
	}

	const used = leftW + rightW;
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
	let bestWithProgress: ActiveToolEntry | undefined;
	let bestAny: ActiveToolEntry | undefined;
	for (const item of editorState.activeTools.values()) {
		if (item.progressText) {
			if (!bestWithProgress || item.updatedAt > bestWithProgress.updatedAt) bestWithProgress = item;
		} else if (!bestWithProgress) {
			if (!bestAny || item.updatedAt > bestAny.updatedAt) bestAny = item;
		}
	}
	return bestWithProgress ?? bestAny;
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

type InternalEditorView = {
	autocompleteState: "regular" | "force" | null;
	autocompleteList?: {
		render: (width: number) => string[];
		handleMouse?: (event: TuiMouseEvent) => TuiMouseEventResult | undefined;
	};
	autocompletePrefix?: string;
	autocompleteProvider?: unknown;
	renderedAutocompleteHeight?: number;
	tryTriggerAutocomplete?: (explicitTab?: boolean) => void;
};

function padPopupLine(content: string, innerWidth: number): string {
	const clipped = visibleWidth(content) > innerWidth ? truncateToWidth(content, innerWidth, "…") : content;
	const gap = Math.max(0, innerWidth - visibleWidth(clipped));
	return `${clipped}${" ".repeat(gap)}`;
}

function buildGuidePreviewEntries(guide: CommandGuideSpec): Array<{ label: string; description: string }> {
	if (guide.modes && guide.modes.length > 0) {
		return guide.modes.map((mode) => ({
			label: `kip:${mode.value}`,
			description: mode.description,
		}));
	}
	if (guide.subcommands && guide.subcommands.length > 0) {
		return guide.subcommands.slice(0, 6).map((sub) => ({
			label: sub.value,
			description: sub.description,
		}));
	}
	if (guide.flags && guide.flags.length > 0) {
		return guide.flags.slice(0, 5).map((flag) => ({
			label: flag.flag,
			description: flag.description,
		}));
	}
	return [];
}

export class KatipEditor extends CustomEditor {
	private readonly ctx: ExtensionContext;
	private renderedPopupHeight = 0;
	private renderedPopupItemCount = 0;
	private renderedPopupKind: "none" | "autocomplete" | "guide" = "none";
	private guideDismissedForText: string | undefined;

	constructor(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager, ctx: ExtensionContext) {
		super(tui, theme, keybindings);
		this.ctx = ctx;
		editorState.activeTui = tui;
	}

	private get internal(): InternalEditorView {
		return this as unknown as InternalEditorView;
	}

	private shouldAutoTriggerSlashArgs(): boolean {
		const cursor = this.getCursor();
		if (cursor.line !== 0) return false;
		const firstLine = this.getLines()[0] ?? "";
		const beforeCursor = firstLine.slice(0, cursor.col);
		return /^\/[^\s]+\s+(?:.*\s)?$/u.test(beforeCursor.trimStart());
	}

	private safeTryTriggerAutocomplete(explicitTab = false): void {
		try {
			if (typeof this.internal.tryTriggerAutocomplete === "function") {
				this.internal.tryTriggerAutocomplete(explicitTab);
			}
		} catch {
			// Pi iç tamamlama API'si değişirse düzenleyici akışını bozma.
		}
	}

	override setText(text: string): void {
		this.guideDismissedForText = undefined;
		this.renderedPopupHeight = 0;
		this.renderedPopupItemCount = 0;
		this.renderedPopupKind = "none";
		super.setText(text);
		if (
			this.internal.autocompleteProvider &&
			!text.includes("\n") &&
			/^\/[^\s]+\s+$/u.test(text.trimStart())
		) {
			this.safeTryTriggerAutocomplete(false);
		}
	}

	override handleInput(data: string): void {
		const isEsc = data === "\x1b";
		const prevText = this.getText();
		if (
			isEsc &&
			!this.isShowingAutocomplete() &&
			prevText.trimStart().startsWith("/") &&
			this.guideDismissedForText !== prevText &&
			(this.renderedPopupKind === "guide" || Boolean(formatLiveCommandHint(prevText)))
		) {
			this.guideDismissedForText = prevText;
			this.tui.requestRender();
			return;
		}

		const wasAutocomplete = this.isShowingAutocomplete();
		super.handleInput(data);
		const nextText = this.getText();

		if (nextText !== prevText) {
			this.guideDismissedForText = undefined;
			if (!this.isShowingAutocomplete() && this.shouldAutoTriggerSlashArgs()) {
				this.safeTryTriggerAutocomplete(false);
			}
		} else if (wasAutocomplete && !this.isShowingAutocomplete()) {
			// Esc dismissed active autocomplete: keep static guide suppressed for this exact text.
			this.guideDismissedForText = nextText;
		}
	}

	override handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.renderedPopupHeight > 0) {
			if (
				this.renderedPopupKind === "autocomplete" &&
				this.internal.autocompleteList &&
				event.y >= 1 &&
				event.y < 1 + this.renderedPopupItemCount
			) {
				const innerWidth = Math.max(8, event.width - 4);
				const result = this.internal.autocompleteList.handleMouse?.({
					...event,
					x: Math.max(0, event.x - 2),
					y: event.y - 1,
					width: innerWidth,
					height: this.renderedPopupItemCount,
				});
				return result ? { ...result, focus: true } : { handled: true, focus: true };
			}
			if (event.y < this.renderedPopupHeight) {
				return { handled: true, focus: true };
			}
			return super.handleMouse({
				...event,
				y: event.y - this.renderedPopupHeight,
			});
		}
		return super.handleMouse(event);
	}

	private renderAutocompletePopup(width: number): string[] | undefined {
		const acList = this.internal.autocompleteList;
		if (!this.internal.autocompleteState || !acList || width < 28 || editorState.isWorking) {
			return undefined;
		}
		const theme = this.ctx.ui.theme;
		const borderFn = (text: string) => theme.fg("borderAccent", text);
		const innerWidth = Math.max(8, width - 4);
		const rawRows = acList.render(innerWidth);
		if (rawRows.length === 0) return undefined;

		const firstLine = this.getText().split(/\r?\n/, 1)[0]?.trimStart() ?? "";
		const argMatch = /^\/([^\s]+)\s+/u.exec(firstLine);
		let titleLabel = "Tamamlama";
		if (argMatch) {
			const cmd = argMatch[1]!.toLowerCase();
			if (cmd === "literatur") {
				titleLabel = "/literatur · Tarama Kipi & Seçenekler";
			} else {
				const guide = getCommandGuide(cmd);
				titleLabel = guide ? `/${guide.name} · Argüman Seçenekleri` : `/${cmd} · Öneriler`;
			}
		} else if (this.internal.autocompletePrefix?.startsWith("/")) {
			titleLabel = "KATIP Komutları";
		}

		const left = `${borderFn("─")} ${theme.fg("accent", theme.bold(`◆ ${titleLabel}`))} `;
		const rightHint =
			width >= 60
				? ` ${theme.fg("dim", "↑↓ Seç · Tab/Enter · Esc")} ${borderFn("─")}`
				: width >= 40
					? ` ${theme.fg("dim", "Tab · Esc")} ${borderFn("─")}`
					: "";
		const topBorder = fitBorder(left, rightHint, width, borderFn, ["╭", "╮"]);
		const bottomBorder = fitBorder("", "", width, borderFn, ["╰", "╯"]);
		const boxedRows = rawRows.map((row) => {
			const line = `${borderFn("│")} ${padPopupLine(row, innerWidth)} ${borderFn("│")}`;
			return visibleWidth(line) > width ? truncateToWidth(line, width, "") : line;
		});

		this.renderedPopupKind = "autocomplete";
		this.renderedPopupItemCount = rawRows.length;
		return [topBorder, ...boxedRows, bottomBorder];
	}

	private renderStaticGuidePopup(width: number): string[] | undefined {
		if (width < 36 || editorState.isWorking) return undefined;
		const text = this.getText();
		if (!text.trimStart().startsWith("/") || this.guideDismissedForText === text) {
			return undefined;
		}
		const firstLine = text.split(/\r?\n/, 1)[0]?.trimStart() ?? "";
		const exactCmdMatch = /^\/([^\s]+)\s*$/u.exec(firstLine);
		const liveHint = formatLiveCommandHint(text);
		if (!exactCmdMatch && !liveHint?.warning) return undefined;

		const cmdName = exactCmdMatch ? exactCmdMatch[1]! : liveHint?.command;
		if (!cmdName) return undefined;
		const guide = getCommandGuide(cmdName);
		if (!guide) return undefined;

		const entries = buildGuidePreviewEntries(guide);
		if (entries.length === 0) return undefined;

		const theme = this.ctx.ui.theme;
		const borderFn = (s: string) => theme.fg("borderAccent", s);
		const innerWidth = Math.max(8, width - 4);
		const sectionLabel = guide.modes
			? "Tarama Kipleri"
			: guide.subcommands
				? "Alt Komutlar"
				: "Bayraklar";
		const headerText = liveHint?.warning
			? theme.fg("warning", `⚠ /${guide.name} · Geçersiz kip — Geçerli Kipler`)
			: theme.fg("accent", theme.bold(`◆ /${guide.name} · ${sectionLabel}`));
		const left = `${borderFn("─")} ${headerText} `;
		const rightHint =
			width >= 68
				? ` ${theme.fg("dim", "Boşluk: Seç · Enter: Sihirbaz · Esc")} ${borderFn("─")}`
				: width >= 48
					? ` ${theme.fg("dim", "Boşluk · Enter · Esc")} ${borderFn("─")}`
					: "";
		const topBorder = fitBorder(left, rightHint, width, borderFn, ["╭", "╮"]);
		const bottomBorder = fitBorder("", "", width, borderFn, ["╰", "╯"]);

		const labelColW = Math.min(20, Math.max(10, ...entries.map((e) => visibleWidth(e.label))));
		const rows = entries.map((entry) => {
			const clippedLabel = truncateToWidth(entry.label, labelColW, "…");
			const gap = " ".repeat(Math.max(2, labelColW - visibleWidth(clippedLabel) + 2));
			const descBudget = Math.max(0, innerWidth - 2 - visibleWidth(clippedLabel) - gap.length);
			const desc = descBudget > 4 ? truncateToWidth(entry.description, descBudget, "…") : "";
			const content = `  ${theme.fg("accent", clippedLabel)}${gap}${theme.fg("dim", desc)}`;
			const line = `${borderFn("│")} ${padPopupLine(content, innerWidth)} ${borderFn("│")}`;
			return visibleWidth(line) > width ? truncateToWidth(line, width, "") : line;
		});

		this.renderedPopupKind = "guide";
		this.renderedPopupItemCount = 0;
		return [topBorder, ...rows, bottomBorder];
	}

	protected override renderTopBorder(width: number, hiddenLineCount: number): string {
		const theme = this.ctx.ui.theme;
		const borderFn = (text: string) => this.borderColor(text);
		const scrollTag = hiddenLineCount > 0 ? borderFn(` ↑ ${hiddenLineCount} satır ─`) : "";

		let left = "";
		let right = scrollTag;
		if (editorState.isWorking && width >= 20) {
			const frame = KATIP_WORKING_FRAMES[editorState.spinnerIndex % KATIP_WORKING_FRAMES.length]!;
			const label = editorState.phaseText || "Çalışıyor...";
			const primary = pickPrimaryActiveTool();
			const elapsedMs = primary ? Date.now() - primary.startedAt : 0;
			const elapsedTag = elapsedMs >= 2000 && width >= 44 ? ` ${theme.fg("dim", `· ${formatDuration(elapsedMs)}`)}` : "";
			left = `${borderFn("─")} ${frame} ${theme.fg("accent", label)}${elapsedTag} `;
			if (!scrollTag && width >= 62) {
				right = ` ${theme.fg("dim", "Esc: durdur · Shift+Enter: sıraya al")} ${borderFn("─")}`;
			}
		} else if (width >= 28) {
			const editorText = this.getText();
			const liveHint = editorText.trimStart().startsWith("/")
				? formatLiveCommandHint(editorText)
				: undefined;
			if (liveHint) {
				const hintText = liveHint.warning
					? theme.fg("warning", `⚠ ${liveHint.warning}`)
					: `${theme.fg("accent", `/${liveHint.command}`)} ${theme.fg("dim", liveHint.hint)}`;
				left = `${borderFn("─")} ${hintText} `;
			} else {
				left = `${borderFn("─")} ${theme.fg("dim", "KATIP")} `;
				if (!scrollTag && editorText === "" && width >= 60) {
					right = ` ${theme.fg("dim", "Alt+Enter / Ctrl+J: yeni satır")} ${borderFn("─")}`;
				}
			}
		}

		return fitBorder(left, right, width, borderFn, ["╭", "╮"]);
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
		this.renderedPopupHeight = 0;
		this.renderedPopupItemCount = 0;
		this.renderedPopupKind = "none";

		const baseLines = super.render(width);
		const acHeight = this.internal.renderedAutocompleteHeight ?? 0;
		const editorLines =
			acHeight > 0 && width >= 28 && !editorState.isWorking
				? baseLines.slice(0, Math.max(0, baseLines.length - acHeight))
				: [...baseLines];

		if (this.getText() === "" && editorLines.length >= 3 && width >= 32) {
			const target = editorLines[1];
			if (target) {
				const trailing = /( +)$/.exec(target);
				if (trailing && trailing[1]!.length >= 16) {
					const spaceLen = trailing[1]!.length;
					const prefix = target.slice(0, target.length - spaceLen);
					const placeholder = truncateToWidth(
						"Bir araştırma sorusu yazın veya /yardim...",
						Math.max(8, spaceLen - 2),
						"…",
					);
					const styled = this.ctx.ui.theme.fg("dim", placeholder);
					const restSpaces = " ".repeat(Math.max(0, spaceLen - visibleWidth(styled)));
					const candidate = `${prefix}${styled}${restSpaces}`;
					if (visibleWidth(candidate) <= width) {
						editorLines[1] = candidate;
					}
				}
			}
		}

		const popupLines =
			(acHeight > 0 ? this.renderAutocompletePopup(width) : undefined) ??
			this.renderStaticGuidePopup(width);
		if (popupLines && popupLines.length > 0) {
			this.renderedPopupHeight = popupLines.length;
			return [...popupLines, ...editorLines];
		}

		return editorLines;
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
