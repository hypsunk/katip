import { join } from "node:path";

import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import { DEFAULT_REFERENCE_LIBRARY_RELATIVE, readReferenceLibrary } from "../../../scripts/lib/research/reference-library-store.mjs";
import { readRun } from "../../../scripts/lib/research/store.mjs";
type RunState = ReturnType<typeof readRun>;
import { getSessionResearchBinding } from "../engine/research-session-state.js";
import { createStatFileCache } from "../shared.js";
import { reapplyBgAfterResets } from "./assistant-card.js";
import { labelStageTr } from "./labels-tr.js";

const REF_LIB_COUNT_CACHE = createStatFileCache<number>(16);
const RUN_STATE_CACHE = createStatFileCache<RunState | null>(32);

export function readCachedReferenceLibraryCount(cwd: string): number {
	const libAbs = join(cwd, DEFAULT_REFERENCE_LIBRARY_RELATIVE);
	return REF_LIB_COUNT_CACHE.get(libAbs, () => readReferenceLibrary(cwd).entries.length);
}

function readCachedRun(cwd: string, slug: string): RunState | undefined {
	const stateAbs = join(cwd, "outputs", ".plans", `${slug}.state.json`);
	return RUN_STATE_CACHE.get(stateAbs, () => {
		try {
			return readRun(cwd, slug);
		} catch {
			return null;
		}
	}) ?? undefined;
}

export const PIPELINE_WIDGET_KEY = "katip-pipeline-stepper";

const PIPELINE_STEPS = ["plan", "discovery", "evidence", "draft", "verify", "publish"] as const;
type PipelineStep = (typeof PIPELINE_STEPS)[number];

const STAGE_TO_INDEX: Readonly<Record<string, number>> = {
	plan: 0,
	discovery: 1,
	kesif: 1,
	evidence: 2,
	reconcile: 2,
	draft: 3,
	verify: 4,
	review: 4,
	publish: 5,
	done: 6,
};

export interface PipelineWidgetState {
	slug: string;
	workflow: string;
	activeStepIndex: number;
	completedStages: ReadonlySet<string>;
	detail?: string;
}

export function renderPipelineWidgetLines(state: PipelineWidgetState, theme: Theme, width: number): string[] {
	const safeW = Math.max(24, Math.floor(width));
	const innerW = Math.max(8, safeW - 3);
	const rail = theme.fg("accent", "▌");
	const bgAnsi = typeof theme.getBgAnsi === "function" ? theme.getBgAnsi("customMessageBg") : "";

	const chips = PIPELINE_STEPS.map((step: PipelineStep, idx: number) => {
		const label = labelStageTr(step);
		if (idx < state.activeStepIndex || state.completedStages.has(step)) {
			return theme.fg("success", `✓ ${label}`);
		}
		if (idx === state.activeStepIndex) {
			return theme.fg("accent", theme.bold(`● ${label}`));
		}
		return theme.fg("dim", `○ ${label}`);
	});

	const prefix = `${theme.fg("accent", theme.bold(`◆ ${state.slug}`))} ${theme.fg("dim", `(${state.workflow})`)}`;
	const trail = state.detail ? `  ${theme.fg("muted", state.detail)}` : "";
	const sep = theme.fg("dim", " → ");
	const content = `${prefix}  ${chips.join(sep)}${trail}`;
	const clipped = visibleWidth(content) > innerW ? truncateToWidth(content, innerW, "…") : content;
	const pad = " ".repeat(Math.max(0, innerW - visibleWidth(clipped)));
	const body = reapplyBgAfterResets(`${rail} ${clipped}${pad} `, bgAnsi);
	const line = typeof theme.bg === "function" ? theme.bg("customMessageBg", body) : body;
	return [visibleWidth(line) > safeW ? truncateToWidth(line, safeW, "") : line];
}

function buildPipelineStateFromRun(run: RunState | undefined, activeTool?: string): PipelineWidgetState | undefined {
	if (!run || run.published || run.status === "completed" || run.stage === "done") return undefined;
	const completed = new Set(run.completed.map((s) => s.split("-")[0] ?? s));
	let idx = STAGE_TO_INDEX[run.next ?? run.stage ?? "plan"] ?? 0;
	if (activeTool === "katip_kesif_yurut") idx = Math.max(idx, 1);
	if (activeTool === "katip_kimlik_uzlastir") idx = Math.max(idx, 2);
	return {
		slug: run.slug,
		workflow: run.workflow,
		activeStepIndex: idx,
		completedStages: completed,
		detail: activeTool ? activeTool.replace(/^katip_/u, "") : undefined,
	};
}

function syncBadgesReturningRun(
	ctx: ExtensionContext,
	lastStatus?: { lib?: string; run?: string; initialized: boolean },
): RunState | undefined {
	const ui = ctx.ui as { setStatus?: (key: string, value: string | undefined) => void };
	if (!ui?.setStatus || !ctx.cwd) return undefined;
	let libText: string | undefined;
	try {
		const count = readCachedReferenceLibraryCount(ctx.cwd);
		libText = count > 0 ? `Kütüphane: ${count}` : undefined;
	} catch {
		libText = undefined;
	}
	if (!lastStatus || !lastStatus.initialized || lastStatus.lib !== libText) {
		ui.setStatus("katip-lib", libText);
		if (lastStatus) lastStatus.lib = libText;
	}
	const binding = getSessionResearchBinding(ctx.cwd);
	const run = binding ? readCachedRun(ctx.cwd, binding.slug) : undefined;
	const active = Boolean(run && !run.published && run.status !== "completed" && run.stage !== "done");
	const runText = active && run ? `Koşu: ${run.slug} (${labelStageTr(run.next ?? run.stage)})` : undefined;
	if (!lastStatus || !lastStatus.initialized || lastStatus.run !== runText) {
		ui.setStatus("katip-run", runText);
		if (lastStatus) lastStatus.run = runText;
	}
	if (lastStatus) lastStatus.initialized = true;
	return run;
}

export function syncWorkspaceStatusBadges(ctx: ExtensionContext): void {
	syncBadgesReturningRun(ctx);
}

export function registerPipelineWidget(pi: ExtensionAPI): void {
	const lastStatus: { lib?: string; run?: string; initialized: boolean } = { initialized: false };
	let lastWidgetKey: string | undefined;

	const updateWidget = (ctx: ExtensionContext, activeTool?: string) => {
		if (!ctx.hasUI || ctx.mode !== "tui") return;
		const run = syncBadgesReturningRun(ctx, lastStatus);
		const state = buildPipelineStateFromRun(run, activeTool);
		if (!state) {
			if (lastWidgetKey !== undefined) {
				lastWidgetKey = undefined;
				ctx.ui.setWidget?.(PIPELINE_WIDGET_KEY, undefined);
			}
			return;
		}
		const widgetKey = `${state.slug}\0${state.workflow}\0${state.activeStepIndex}\0${state.detail ?? ""}\0${[...state.completedStages].join(",")}`;
		if (widgetKey === lastWidgetKey) return;
		lastWidgetKey = widgetKey;
		ctx.ui.setWidget?.(
			PIPELINE_WIDGET_KEY,
			(_tui, theme) => {
				let cachedW: number | undefined;
				let cachedLines: string[] | undefined;
				return {
					invalidate() { cachedW = undefined; cachedLines = undefined; },
					render: (width: number) => {
						if (cachedLines && cachedW === width) return cachedLines;
						cachedW = width;
						cachedLines = renderPipelineWidgetLines(state, theme, width);
						return cachedLines;
					},
				};
			},
			{ placement: "aboveEditor" },
		);
	};

	const clearWidget = (ctx?: ExtensionContext) => {
		lastWidgetKey = undefined;
		ctx?.ui?.setWidget?.(PIPELINE_WIDGET_KEY, undefined);
	};

	pi.on("session_start", (_event, ctx) => {
		lastWidgetKey = undefined;
		lastStatus.initialized = false;
		syncBadgesReturningRun(ctx, lastStatus);
	});
	pi.on("agent_start", (_event, ctx) => {
		updateWidget(ctx);
	});
	pi.on("tool_execution_start", (event, ctx) => {
		const toolName = typeof (event as { toolName?: unknown }).toolName === "string" ? (event as { toolName: string }).toolName : undefined;
		updateWidget(ctx, toolName);
	});
	pi.on("tool_result", (_event, ctx) => {
		updateWidget(ctx);
	});
	pi.on("agent_end", (_event, ctx) => {
		clearWidget(ctx);
		syncBadgesReturningRun(ctx, lastStatus);
	});
	pi.on("session_shutdown", (_event, ctx) => {
		clearWidget(ctx);
	});
}
