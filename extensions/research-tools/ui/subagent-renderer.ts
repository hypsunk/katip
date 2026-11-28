import type { Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";

import {
	type CardRow,
	createFilledCardComponent,
	formatDuration,
	resolveCardStyle,
} from "./builtin-tool-renderers.js";

export const SUBAGENT_TOOL_NAME = "subagent";

type RenderRecord = Record<string, unknown>;

const ROLE_LABELS: Record<string, string> = {
	researcher: "Araştırmacı (researcher)",
	reviewer: "Hakem (reviewer)",
	verifier: "Doğrulayıcı (verifier)",
	writer: "Yazar (writer)",
};

interface NormalizedChild {
	agent: string;
	statusIcon: string;
	statusLabel: string;
	statusColor: "warning" | "success" | "error" | "muted";
	activeTool?: string;
	turnCount?: number;
	durationMs?: number;
	model?: string;
	task?: string;
	outputText?: string;
}

function asRecord(value: unknown): RenderRecord | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as RenderRecord)
		: undefined;
}

function asArray(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function clip(value: unknown, max = 80): string {
	const raw = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
	if (!raw) return "";
	return raw.length > max ? `${raw.slice(0, max - 1)}…` : raw;
}

function extractResultText(result: { content?: { type?: string; text?: string }[] }): string {
	const block = result.content?.find((item) => item?.type === "text" && typeof item.text === "string");
	return block?.text ?? "";
}

function splitMeaningfulLines(text: string): string[] {
	return text
		.split("\n")
		.map((line) => line.replace(/\s+/g, " ").trim())
		.filter(Boolean);
}

export function formatSubagentRole(agent: unknown): string {
	const raw = typeof agent === "string" ? agent.trim() : "";
	if (!raw) return "alt-ajan";
	return ROLE_LABELS[raw] ?? raw;
}

function mapChildState(state: unknown): {
	icon: string;
	label: string;
	color: "warning" | "success" | "error" | "muted";
} {
	switch (state) {
		case "completed":
			return { icon: "✓", label: "tamamlandı", color: "success" };
		case "failed":
		case "rejected":
		case "error":
			return { icon: "✗", label: "hata", color: "error" };
		case "paused":
			return { icon: "⏸", label: "duraklatıldı", color: "warning" };
		case "stopped":
		case "detached":
			return { icon: "■", label: "durduruldu", color: "muted" };
		default:
			return { icon: "◔", label: "çalışıyor", color: "warning" };
	}
}

function mapResultStatus(
	rec: RenderRecord,
	isPartial: boolean,
): { icon: string; label: string; color: "warning" | "success" | "error" | "muted" } {
	if (rec.stopped === true) return { icon: "■", label: "durduruldu", color: "muted" };
	if (typeof rec.error === "string" && rec.error.trim()) {
		return { icon: "✗", label: "hata", color: "error" };
	}
	if (typeof rec.exitCode === "number") {
		if (rec.exitCode === 0) return { icon: "✓", label: "tamamlandı", color: "success" };
		return { icon: "✗", label: "hata", color: "error" };
	}
	return isPartial
		? { icon: "◔", label: "çalışıyor", color: "warning" }
		: { icon: "✓", label: "tamamlandı", color: "success" };
}

function extractChildrenFromDetails(
	details: RenderRecord | undefined,
	isPartial: boolean,
): NormalizedChild[] {
	const workflowChildren = asRecord(details?.workflowChildren);
	const wfItems = asArray(workflowChildren?.children);
	const resultItems = asArray(details?.results);

	if (isPartial && wfItems.length > 0) {
		return wfItems
			.map((item) => asRecord(item))
			.filter((rec): rec is RenderRecord => Boolean(rec))
			.map((rec) => {
				const st = mapChildState(rec.state);
				const activity = asRecord(rec.activity);
				return {
					agent: typeof rec.agent === "string" ? rec.agent : (typeof rec.childId === "string" ? rec.childId : "alt-ajan"),
					statusIcon: st.icon,
					statusLabel: st.label,
					statusColor: st.color,
					activeTool: typeof activity?.currentTool === "string" ? activity.currentTool : undefined,
					turnCount: typeof activity?.turnCount === "number" ? activity.turnCount : undefined,
					durationMs: typeof activity?.durationMs === "number" ? activity.durationMs : undefined,
					model: typeof rec.model === "string" ? rec.model : undefined,
				};
			});
	}

	if (resultItems.length > 0) {
		return resultItems
			.map((item) => asRecord(item))
			.filter((rec): rec is RenderRecord => Boolean(rec))
			.map((rec) => {
				const st = mapResultStatus(rec, isPartial);
				const progress = asRecord(rec.progress);
				const usage = asRecord(rec.usage);
				const turnCount =
					typeof progress?.turnCount === "number"
						? progress.turnCount
						: typeof usage?.turns === "number"
							? usage.turns
							: undefined;
				const durationMs =
					typeof progress?.durationMs === "number"
						? progress.durationMs
						: typeof rec.durationMs === "number"
							? rec.durationMs
							: undefined;
				const outputText =
					typeof rec.finalOutput === "string" && rec.finalOutput.trim()
						? rec.finalOutput
						: typeof rec.error === "string" && rec.error.trim()
							? rec.error
							: undefined;
				return {
					agent: typeof rec.agent === "string" ? rec.agent : "alt-ajan",
					statusIcon: st.icon,
					statusLabel: st.label,
					statusColor: st.color,
					activeTool: typeof progress?.currentTool === "string" ? progress.currentTool : undefined,
					turnCount,
					durationMs,
					model: typeof rec.model === "string" ? rec.model : undefined,
					task: typeof rec.task === "string" ? rec.task : undefined,
					outputText,
				};
			});
	}

	if (wfItems.length > 0) {
		return wfItems
			.map((item) => asRecord(item))
			.filter((rec): rec is RenderRecord => Boolean(rec))
			.map((rec) => {
				const st = mapChildState(rec.state);
				const activity = asRecord(rec.activity);
				return {
					agent: typeof rec.agent === "string" ? rec.agent : (typeof rec.childId === "string" ? rec.childId : "alt-ajan"),
					statusIcon: st.icon,
					statusLabel: st.label,
					statusColor: st.color,
					activeTool: typeof activity?.currentTool === "string" ? activity.currentTool : undefined,
					turnCount: typeof activity?.turnCount === "number" ? activity.turnCount : undefined,
					durationMs: typeof activity?.durationMs === "number" ? activity.durationMs : undefined,
					model: typeof rec.model === "string" ? rec.model : undefined,
				};
			});
	}

	return [];
}

function buildCallSummary(args: RenderRecord, theme: Theme): string {
	if (typeof args.agent === "string" && args.agent.trim()) {
		const role = formatSubagentRole(args.agent);
		const task = clip(args.task, 72);
		const head = theme.fg("toolTitle", theme.bold(`✦ Alt-Ajan · ${role}`));
		return task ? `${head} ${theme.fg("muted", task)}` : head;
	}

	if (Array.isArray(args.tasks)) {
		const names = args.tasks
			.map((t) => asRecord(t)?.agent)
			.filter((a): a is string => typeof a === "string" && a.trim().length > 0)
			.map((a) => a.trim());
		const head = theme.fg("toolTitle", theme.bold(`✦ Paralel Alt-Ajanlar (${args.tasks.length})`));
		const summary = clip(names.join(", "), 64);
		return summary ? `${head} ${theme.fg("muted", summary)}` : head;
	}

	if (Array.isArray(args.chain)) {
		const names = args.chain
			.map((step) => asRecord(step)?.agent)
			.filter((a): a is string => typeof a === "string" && a.trim().length > 0)
			.map((a) => a.trim());
		const head = theme.fg("toolTitle", theme.bold(`✦ Alt-Ajan Zinciri (${args.chain.length} adım)`));
		const flow = clip(names.join(" → "), 64);
		return flow ? `${head} ${theme.fg("accent", flow)}` : head;
	}

	if (args.workflow !== undefined || args.action !== undefined) {
		const target = clip(args.workflow ?? args.target ?? args.name ?? args.runId ?? args.action, 64);
		const head = theme.fg("toolTitle", theme.bold("✦ Alt-Ajan İş Akışı"));
		return target ? `${head} ${theme.fg("accent", target)}` : head;
	}

	return theme.fg("toolTitle", theme.bold("✦ Alt-Ajan"));
}

function formatChildMeta(child: NormalizedChild, includeModel: boolean): string {
	const parts: string[] = [];
	if (includeModel && child.model) parts.push(clip(child.model, 24));
	if (typeof child.turnCount === "number") parts.push(`${child.turnCount} tur`);
	const dur = formatDuration(child.durationMs);
	if (dur) parts.push(dur);
	return parts.join(" · ");
}

function renderPartialSubagent(
	children: NormalizedChild[],
	args: RenderRecord,
	text: string,
	theme: Theme,
	durationMs: number | undefined,
	pad: number,
): Component {
	const dur = formatDuration(durationMs);

	if (children.length > 0) {
		const doneCount = children.filter((c) => c.statusIcon === "✓").length;
		const title =
			children.length > 1
				? `◔ Paralel Alt-Ajanlar · ${doneCount}/${children.length}`
				: `◔ Alt-Ajan · ${formatSubagentRole(children[0]!.agent)} çalışıyor...`;
		const rows: CardRow[] = [
			{
				left: theme.fg("warning", theme.bold(title)),
				right: dur ? theme.fg("dim", dur) : undefined,
			},
		];
		for (const child of children.slice(0, 8)) {
			const role = formatSubagentRole(child.agent);
			const toolPart = child.activeTool ? ` · ${clip(child.activeTool, 28)}` : "";
			const left = `  ${theme.fg(child.statusColor, `${child.statusIcon} ${child.statusLabel}`)} ${theme.fg("toolTitle", role)}${theme.fg("dim", toolPart)}`;
			const meta = formatChildMeta(child, false);
			rows.push({
				left,
				right: meta ? theme.fg("dim", meta) : undefined,
			});
		}
		if (children.length > 8) {
			rows.push({ left: theme.fg("muted", `  … +${children.length - 8} alt-ajan daha`) });
		}
		return createFilledCardComponent(rows, {
			theme,
			bgToken: "toolPendingBg",
			railColor: "warning",
			outputPad: pad,
		});
	}

	const role = formatSubagentRole(args.agent);
	const firstLine = clip(splitMeaningfulLines(text)[0], 84);
	const rows: CardRow[] = [
		{
			left: theme.fg("warning", `◔ Alt-Ajan · ${role} çalışıyor...`),
			right: dur ? theme.fg("dim", dur) : undefined,
		},
	];
	if (firstLine) {
		rows.push({ left: `  ${theme.fg("dim", firstLine)}` });
	}
	return createFilledCardComponent(rows, {
		theme,
		bgToken: "toolPendingBg",
		railColor: "warning",
		outputPad: pad,
	});
}

export function createSubagentToolRenderer(): ToolRenderers {
	return {
		renderShell: "self",
		renderCall(args, theme, context) {
			const style = resolveCardStyle(context);
			const rec = asRecord(args) ?? {};
			const left = buildCallSummary(rec, theme);
			const right = context.isPartial ? theme.fg("warning", "◔ çalışıyor...") : undefined;
			return createFilledCardComponent([{ left, right }], {
				theme,
				bgToken: style.bgToken,
				railColor: style.railColor,
				outputPad: context.outputPad,
			});
		},
		renderResult(result, options, theme, context) {
			const pad = context.outputPad ?? 0;
			const details = asRecord(result.details);
			const args = asRecord(context.args) ?? {};
			const text = extractResultText(result);
			const children = extractChildrenFromDetails(details, options.isPartial);

			if (options.isPartial) {
				return renderPartialSubagent(children, args, text, theme, context.durationMs, pad);
			}

			const isError = Boolean(context.isError || result.isError);
			const style = resolveCardStyle({ isPartial: false, isError: context.isError }, result.isError);
			const isMulti = children.length > 1;
			const singleAgent = children[0]?.agent ?? args.agent;
			const singleRole = formatSubagentRole(singleAgent);
			const doneCount = children.filter((c) => c.statusIcon === "✓").length;

			const headerText = isMulti
				? isError
					? `✗ Paralel Alt-Ajanlar · ${doneCount}/${children.length} tamamlandı`
					: `✓ Paralel Alt-Ajanlar · ${doneCount}/${children.length} tamamlandı`
				: isError
					? `✗ Alt-Ajan · ${singleRole} başarısız`
					: `✓ Alt-Ajan · ${singleRole}`;

			const bodyRows: CardRow[] = [];

			if (options.expanded) {
				for (const child of children.slice(0, 10)) {
					const role = formatSubagentRole(child.agent);
					const meta = formatChildMeta(child, true);
					bodyRows.push({
						left: `  ${theme.fg(child.statusColor, `${child.statusIcon} ${child.statusLabel}`)} ${theme.fg("toolTitle", role)}`,
						right: meta ? theme.fg("dim", meta) : undefined,
					});
				}
				if (children.length > 10) {
					bodyRows.push({ left: theme.fg("muted", `  … +${children.length - 10} alt-ajan daha`) });
				}
				const outputSource =
					children.length === 1 && children[0]?.outputText ? children[0].outputText : text;
				for (const line of splitMeaningfulLines(outputSource).slice(0, 14)) {
					bodyRows.push({ left: `  ${theme.fg("dim", clip(line, 110))}` });
				}
			} else if (isMulti) {
				for (const child of children.slice(0, 3)) {
					const role = formatSubagentRole(child.agent);
					const meta = formatChildMeta(child, false);
					const snippet = clip(splitMeaningfulLines(child.outputText ?? "")[0], 48);
					const detailPart = [meta, snippet].filter(Boolean).join(" · ");
					bodyRows.push({
						left: `  ${theme.fg(child.statusColor, `${child.statusIcon} ${child.statusLabel}`)} ${theme.fg("toolTitle", role)}`,
						right: detailPart ? theme.fg("dim", detailPart) : undefined,
					});
				}
				if (children.length > 3) {
					bodyRows.push({ left: theme.fg("muted", `  … +${children.length - 3} alt-ajan daha`) });
				}
			} else {
				const taskText = clip(children[0]?.task ?? args.task, 84);
				if (taskText) {
					bodyRows.push({ left: `  ${theme.fg("muted", `Görev: ${taskText}`)}` });
				}
				const outputSource = children[0]?.outputText ?? text;
				for (const line of splitMeaningfulLines(outputSource).slice(0, 2)) {
					bodyRows.push({ left: `  ${theme.fg("dim", clip(line, 96))}` });
				}
			}

			const dur = formatDuration(context.durationMs);
			const hint = !options.expanded ? "Ctrl+O" : "";
			const right = [dur, hint].filter(Boolean).join(" · ");

			const rows: CardRow[] = [
				{
					left: theme.fg(isError ? "error" : "success", theme.bold(headerText)),
					right: right ? theme.fg("dim", right) : undefined,
				},
				...bodyRows,
			];

			return createFilledCardComponent(rows, {
				theme,
				bgToken: style.bgToken,
				railColor: style.railColor,
				outputPad: pad,
			});
		},
	};
}
