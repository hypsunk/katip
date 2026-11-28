import type { Theme } from "@earendil-works/pi-coding-agent";

import { type CardRow, formatDuration } from "./builtin-tool-renderers.js";

export const TOOL_PROGRESS_KIND = "katip.toolProgress.v1" as const;

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

export type ToolProgressStageStatus = "pending" | "running" | "done" | "skipped" | "error";

export interface ToolProgressStage {
	id: string;
	label: string;
	status: ToolProgressStageStatus;
	completed?: number;
	total?: number;
	detail?: string;
}

export interface ToolProgressChip {
	label: string;
	status: "ok" | "running" | "error" | "blocked" | "empty" | "pending";
	count?: number;
}

export interface ToolProgressSnapshot {
	kind: typeof TOOL_PROGRESS_KIND;
	phase: string;
	detail?: string;
	completed?: number;
	total?: number;
	startedAt: number;
	elapsedMs: number;
	tick: number;
	stages?: ToolProgressStage[];
	chips?: ToolProgressChip[];
	stats?: string[];
}

export type ToolUpdateCallback = (partialResult: {
	content: Array<{ type: "text"; text: string }>;
	details: unknown;
}) => void;

export interface ToolProgressReporter {
	update(
		patch: Partial<Omit<ToolProgressSnapshot, "kind" | "startedAt" | "elapsedMs" | "tick">>,
		options?: { force?: boolean },
	): void;
	setStage(
		id: string,
		patch: Partial<Omit<ToolProgressStage, "id">>,
		options?: { force?: boolean },
	): void;
	setChip(label: string, status: ToolProgressChip["status"], count?: number): void;
	snapshot(): ToolProgressSnapshot;
	stop(): void;
}

export interface CreateToolProgressOptions {
	initialPhase: string;
	detail?: string;
	completed?: number;
	total?: number;
	stages?: ToolProgressStage[];
	chips?: ToolProgressChip[];
	stats?: string[];
	heartbeatMs?: number;
	minEmitIntervalMs?: number;
}

function clipText(value: string | undefined, max = 96): string {
	if (!value) return "";
	const clean = value.replace(/\s+/gu, " ").trim();
	if (!clean) return "";
	return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function cloneStages(stages: ToolProgressStage[] | undefined): ToolProgressStage[] | undefined {
	return stages ? stages.map((item) => ({ ...item })) : undefined;
}

function cloneChips(chips: ToolProgressChip[] | undefined): ToolProgressChip[] | undefined {
	return chips ? chips.map((item) => ({ ...item })) : undefined;
}

export function isToolProgressSnapshot(value: unknown): value is ToolProgressSnapshot {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const rec = value as Record<string, unknown>;
	return rec.kind === TOOL_PROGRESS_KIND && typeof rec.phase === "string" && typeof rec.startedAt === "number";
}

export function extractToolProgress(details: unknown): ToolProgressSnapshot | undefined {
	if (!details || typeof details !== "object" || Array.isArray(details)) return undefined;
	const candidate = (details as Record<string, unknown>).progress;
	return isToolProgressSnapshot(candidate) ? candidate : undefined;
}

export function formatProgressPlainText(progress: ToolProgressSnapshot): string {
	const countPart =
		typeof progress.total === "number" && progress.total > 0
			? ` (${Math.min(progress.completed ?? 0, progress.total)}/${progress.total})`
			: "";
	const detailPart = progress.detail ? ` — ${clipText(progress.detail, 90)}` : "";
	const statsPart = progress.stats && progress.stats.length > 0 ? ` [${progress.stats.join(" · ")}]` : "";
	return `${progress.phase}${countPart}${detailPart}${statsPart}`;
}

export function formatProgressHeadlineForEditor(progress: ToolProgressSnapshot): string {
	let headline = clipText(progress.phase, 44) || "Çalışıyor...";
	if (typeof progress.total === "number" && progress.total > 0) {
		const done = Math.max(0, Math.min(progress.completed ?? 0, progress.total));
		const pct = Math.round((done / progress.total) * 100);
		headline += ` (${done}/${progress.total} · %${pct})`;
	}
	if (progress.detail) {
		headline += ` · ${clipText(progress.detail, 36)}`;
	}
	return headline;
}

export function renderInlineProgressBar(completed: number, total: number, theme: Theme, width = 12): string {
	const safeTotal = Math.max(1, total);
	const ratio = Math.max(0, Math.min(1, completed / safeTotal));
	const filled = Math.round(ratio * width);
	const empty = Math.max(0, width - filled);
	return `[${theme.fg("accent", "█".repeat(filled))}${theme.fg("dim", "░".repeat(empty))}]`;
}

function stageGlyph(status: ToolProgressStageStatus, theme: Theme): string {
	switch (status) {
		case "done":
			return theme.fg("success", "✓");
		case "running":
			return theme.fg("warning", "◔");
		case "error":
			return theme.fg("error", "✗");
		case "skipped":
			return theme.fg("muted", "–");
		default:
			return theme.fg("dim", "○");
	}
}

function stageColor(status: ToolProgressStageStatus): "success" | "text" | "error" | "muted" | "dim" {
	switch (status) {
		case "done":
			return "success";
		case "running":
			return "text";
		case "error":
			return "error";
		case "skipped":
			return "muted";
		default:
			return "dim";
	}
}

function chipGlyph(status: ToolProgressChip["status"], theme: Theme): string {
	switch (status) {
		case "ok":
			return theme.fg("success", "✓");
		case "running":
			return theme.fg("warning", "◔");
		case "error":
			return theme.fg("error", "✗");
		case "blocked":
			return theme.fg("warning", "⚠");
		case "empty":
			return theme.fg("muted", "·");
		default:
			return theme.fg("dim", "○");
	}
}

export function buildProgressCardRows(
	progress: ToolProgressSnapshot,
	theme: Theme,
	options: { expanded: boolean },
): CardRow[] {
	const spinner = theme.fg("warning", SPINNER_FRAMES[progress.tick % SPINNER_FRAMES.length]!);
	let headLeft = `${spinner} ${theme.fg("text", clipText(progress.phase, 64) || "Çalışıyor...")}`;
	if (typeof progress.total === "number" && progress.total > 0) {
		const done = Math.max(0, Math.min(progress.completed ?? 0, progress.total));
		const pct = Math.round((done / progress.total) * 100);
		headLeft += `  ${renderInlineProgressBar(done, progress.total, theme, 12)} ${theme.fg("dim", `${done}/${progress.total} (%${pct})`)}`;
	}
	const elapsed = formatDuration(progress.elapsedMs);
	const rows: CardRow[] = [
		{
			left: headLeft,
			right: elapsed ? theme.fg("dim", elapsed) : undefined,
		},
	];

	if (progress.stages && progress.stages.length > 0) {
		if (options.expanded) {
			for (const stage of progress.stages) {
				const count = typeof stage.total === "number" && stage.total > 0 ? ` (${stage.completed ?? 0}/${stage.total})` : "";
				const extra = stage.detail ? theme.fg("dim", ` — ${clipText(stage.detail, 56)}`) : "";
				rows.push({
					left: `  ${stageGlyph(stage.status, theme)} ${theme.fg(stageColor(stage.status), stage.label)}${theme.fg("dim", count)}${extra}`,
				});
			}
		} else {
			const compact = progress.stages
				.map((stage) => {
					const count =
						stage.status === "running" && typeof stage.total === "number" && stage.total > 0
							? `(${stage.completed ?? 0}/${stage.total})`
							: "";
					return `${stageGlyph(stage.status, theme)} ${theme.fg(stageColor(stage.status), `${stage.label}${count}`)}`;
				})
				.join("  ");
			rows.push({ left: `  ${compact}` });
		}
	}

	if (progress.chips && progress.chips.length > 0) {
		const finished = progress.chips.filter(
			(c) => c.status === "ok" || c.status === "empty" || c.status === "error" || c.status === "blocked",
		);
		const active = progress.chips.filter((c) => c.status === "running");
		if (options.expanded) {
			if (finished.length > 0) {
				const text = finished
					.map((c) => `${chipGlyph(c.status, theme)} ${c.label}${typeof c.count === "number" && c.status === "ok" ? `(${c.count})` : ""}`)
					.join("  ");
				rows.push({ left: `  ${theme.fg("dim", text)}` });
			}
			if (active.length > 0) {
				rows.push({
					left: `  ${theme.fg("warning", `◔ bekliyor: ${active.map((c) => c.label).join(", ")}`)}`,
				});
			}
		} else {
			if (finished.length > 0) {
				const shown = finished.slice(0, 6).map(
					(c) => `${chipGlyph(c.status, theme)} ${c.label}${typeof c.count === "number" && c.status === "ok" ? `(${c.count})` : ""}`,
				);
				if (finished.length > 6) shown.push(theme.fg("muted", `+${finished.length - 6}`));
				rows.push({ left: `  ${theme.fg("dim", shown.join("  "))}` });
			}
			if (active.length > 0) {
				const names = active.slice(0, 5).map((c) => c.label);
				const rest = active.length > 5 ? ` +${active.length - 5}` : "";
				rows.push({ left: `  ${theme.fg("warning", `◔ bekliyor: ${names.join(", ")}${rest}`)}` });
			}
		}
	}

	const statsText = progress.stats && progress.stats.length > 0 ? progress.stats.join(" · ") : "";
	if (progress.detail || statsText) {
		rows.push({
			left: progress.detail ? `  ${theme.fg("muted", `↳ ${clipText(progress.detail, 86)}`)}` : `  ${theme.fg("dim", statsText)}`,
			right: progress.detail && statsText ? theme.fg("dim", statsText) : undefined,
		});
	}

	return rows;
}

export function createToolProgressReporter(
	onUpdate: ToolUpdateCallback | undefined,
	options: CreateToolProgressOptions,
): ToolProgressReporter {
	const startedAt = Date.now();
	const heartbeatMs = Math.max(50, options.heartbeatMs ?? 1000);
	const minEmitIntervalMs = Math.max(0, options.minEmitIntervalMs ?? 120);

	const state: ToolProgressSnapshot = {
		kind: TOOL_PROGRESS_KIND,
		phase: options.initialPhase,
		detail: options.detail,
		completed: options.completed,
		total: options.total,
		startedAt,
		elapsedMs: 0,
		tick: 0,
		stages: cloneStages(options.stages),
		chips: cloneChips(options.chips),
		stats: options.stats ? [...options.stats] : undefined,
	};

	let stopped = false;
	let lastEmitAt = 0;
	let flushTimer: ReturnType<typeof setTimeout> | undefined;
	let heartbeatTimer: ReturnType<typeof setInterval> | undefined;

	const clearFlush = () => {
		if (flushTimer !== undefined) {
			clearTimeout(flushTimer);
			flushTimer = undefined;
		}
	};

	const emitNow = () => {
		if (stopped || !onUpdate) return;
		clearFlush();
		state.elapsedMs = Math.max(0, Date.now() - startedAt);
		lastEmitAt = Date.now();
		const snap: ToolProgressSnapshot = {
			...state,
			stages: cloneStages(state.stages),
			chips: cloneChips(state.chips),
			stats: state.stats ? [...state.stats] : undefined,
		};
		try {
			onUpdate({
				content: [{ type: "text", text: formatProgressPlainText(snap) }],
				details: { progress: snap },
			});
		} catch {
			// Arayüz güncelleme hatası aracın çalışmasını kesmemeli.
		}
	};

	const scheduleEmit = (force = false) => {
		if (stopped || !onUpdate) return;
		if (force || minEmitIntervalMs === 0) {
			emitNow();
			return;
		}
		const elapsedSinceLast = Date.now() - lastEmitAt;
		if (elapsedSinceLast >= minEmitIntervalMs) {
			emitNow();
			return;
		}
		if (flushTimer === undefined) {
			flushTimer = setTimeout(() => {
				flushTimer = undefined;
				emitNow();
			}, minEmitIntervalMs - elapsedSinceLast);
			flushTimer.unref?.();
		}
	};

	if (onUpdate) {
		emitNow();
		heartbeatTimer = setInterval(() => {
			if (stopped) return;
			state.tick += 1;
			emitNow();
		}, heartbeatMs);
		heartbeatTimer.unref?.();
	}

	return {
		update(patch, updateOptions) {
			if (stopped) return;
			const phaseChanged = patch.phase !== undefined && patch.phase !== state.phase;
			if (patch.phase !== undefined) state.phase = patch.phase;
			if ("detail" in patch) state.detail = patch.detail;
			if ("completed" in patch) state.completed = patch.completed;
			if ("total" in patch) state.total = patch.total;
			if ("stages" in patch) state.stages = cloneStages(patch.stages);
			if ("chips" in patch) state.chips = cloneChips(patch.chips);
			if ("stats" in patch) state.stats = patch.stats ? [...patch.stats] : undefined;
			scheduleEmit(Boolean(updateOptions?.force || phaseChanged));
		},
		setStage(id, patch, stageOptions) {
			if (stopped) return;
			state.stages ??= [];
			const idx = state.stages.findIndex((s) => s.id === id);
			if (idx >= 0) {
				state.stages[idx] = { ...state.stages[idx]!, ...patch };
			} else {
				state.stages.push({ id, label: patch.label ?? id, status: patch.status ?? "pending", ...patch });
			}
			scheduleEmit(Boolean(stageOptions?.force));
		},
		setChip(label, status, count) {
			if (stopped) return;
			state.chips ??= [];
			const idx = state.chips.findIndex((c) => c.label === label);
			const next: ToolProgressChip = { label, status, ...(count !== undefined ? { count } : {}) };
			if (idx >= 0) state.chips[idx] = next;
			else state.chips.push(next);
			scheduleEmit(false);
		},
		snapshot() {
			return {
				...state,
				elapsedMs: Math.max(0, Date.now() - startedAt),
				stages: cloneStages(state.stages),
				chips: cloneChips(state.chips),
				stats: state.stats ? [...state.stats] : undefined,
			};
		},
		stop() {
			if (stopped) return;
			stopped = true;
			clearFlush();
			if (heartbeatTimer !== undefined) {
				clearInterval(heartbeatTimer);
				heartbeatTimer = undefined;
			}
		},
	};
}
