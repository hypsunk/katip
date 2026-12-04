import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import { readReferenceLibrary } from "../../../scripts/lib/research/reference-library-store.mjs";
import { readRun } from "../../../scripts/lib/research/store.mjs";
import { getSessionResearchBinding } from "../engine/research-session-state.js";
import { reapplyBgAfterResets } from "./assistant-card.js";
import { labelStageTr } from "./labels-tr.js";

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

function resolvePipelineState(cwd: string, activeTool?: string): PipelineWidgetState | undefined {
	const binding = getSessionResearchBinding(cwd);
	if (!binding) return undefined;
	try {
		const run = readRun(cwd, binding.slug);
		if (run.published || run.status === "completed" || run.stage === "done") return undefined;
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
	} catch {
		return undefined;
	}
}

export function syncWorkspaceStatusBadges(ctx: ExtensionContext): void {
	const ui = ctx.ui as { setStatus?: (key: string, value: string | undefined) => void };
	if (!ui?.setStatus || !ctx.cwd) return;
	try {
		const count = readReferenceLibrary(ctx.cwd).entries.length;
		ui.setStatus("katip-lib", count > 0 ? `Kütüphane: ${count}` : undefined);
	} catch {
		ui.setStatus("katip-lib", undefined);
	}
	const binding = getSessionResearchBinding(ctx.cwd);
	if (binding) {
		try {
			const run = readRun(ctx.cwd, binding.slug);
			const active = !run.published && run.status !== "completed" && run.stage !== "done";
			ui.setStatus("katip-run", active ? `Koşu: ${run.slug} (${labelStageTr(run.next ?? run.stage)})` : undefined);
		} catch {
			ui.setStatus("katip-run", undefined);
		}
	} else {
		ui.setStatus("katip-run", undefined);
	}
}

export function registerPipelineWidget(pi: ExtensionAPI): void {
	const updateWidget = (ctx: ExtensionContext, activeTool?: string) => {
		if (!ctx.hasUI || ctx.mode !== "tui") return;
		syncWorkspaceStatusBadges(ctx);
		const state = resolvePipelineState(ctx.cwd, activeTool);
		if (!state) {
			ctx.ui.setWidget?.(PIPELINE_WIDGET_KEY, undefined);
			return;
		}
		ctx.ui.setWidget?.(
			PIPELINE_WIDGET_KEY,
			(_tui, theme) => ({
				invalidate() {},
				render: (width: number) => renderPipelineWidgetLines(state, theme, width),
			}),
			{ placement: "aboveEditor" },
		);
	};

	const clearWidget = (ctx?: ExtensionContext) => {
		ctx?.ui?.setWidget?.(PIPELINE_WIDGET_KEY, undefined);
	};

	pi.on("session_start", (_event, ctx) => {
		syncWorkspaceStatusBadges(ctx);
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
		syncWorkspaceStatusBadges(ctx);
	});
	pi.on("session_shutdown", (_event, ctx) => {
		clearWidget(ctx);
	});
}
