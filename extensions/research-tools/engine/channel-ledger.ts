import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { recordChannelReceipt } from "../../../scripts/lib/research/channel-ledger.mjs";
import { getSessionResearchBinding } from "./research-session-state.js";

function parseTextBlocksJson(blocks: unknown[]): unknown {
	const texts: string[] = [];
	for (const block of blocks) {
		if (!block || typeof block !== "object") return undefined;
		const entry = block as Record<string, unknown>;
		if (entry.type !== "text" || typeof entry.text !== "string") return undefined;
		texts.push(entry.text);
	}
	const joined = texts.join("\n").trim();
	if (!joined.startsWith("{") && !joined.startsWith("[")) return undefined;
	try {
		return JSON.parse(joined);
	} catch {
		return undefined;
	}
}

function resultCount(value: unknown): number {
	if (Array.isArray(value)) {
		const parsed = parseTextBlocksJson(value);
		if (parsed !== undefined) return resultCount(parsed);
		const looksLikeTextBlocks = value.length > 0 && value.every(
			(item) => item && typeof item === "object" && (item as Record<string, unknown>).type === "text" && typeof (item as Record<string, unknown>).text === "string",
		);
		return looksLikeTextBlocks ? 0 : value.length;
	}
	if (!value || typeof value !== "object") return 0;
	const record = value as Record<string, unknown>;
	const total = record.totalResults;
	if (typeof total === "number" && Number.isFinite(total) && total >= 0) return total;
	const queries = record.queries;
	if (Array.isArray(queries)) {
		return queries.reduce((sum, query) => {
			const results = query && typeof query === "object" ? (query as Record<string, unknown>).results : undefined;
			return sum + (Array.isArray(results) ? results.length : 0);
		}, 0);
	}
	for (const key of ["results", "items", "data", "hits"]) {
		const rows = record[key];
		if (Array.isArray(rows)) return rows.length;
	}
	const mode = typeof record.mode === "string" ? record.mode.toLowerCase() : "";
	const bucketCounts: number[] = [];
	for (const key of ["semantic", "keyword", "agentic"]) {
		const bucket = record[key];
		if (bucket && typeof bucket === "object" && !Array.isArray(bucket)) {
			const rows = (bucket as Record<string, unknown>).results;
			if (Array.isArray(rows)) bucketCounts.push(rows.length);
		}
	}
	if (bucketCounts.length > 0) {
		return mode === "both" ? bucketCounts[0]! : bucketCounts.reduce((sum, n) => sum + n, 0);
	}
	return 0;
}

/**
 * `web_search` ve `alpha_search` çağrılarını kanal defterine yazar. Kanal kapısı
 * ve hızlı tarama kapsam tablosu gerçek çağrıları bu makbuzlarla doğrular.
 */
export function registerChannelLedger(pi: ExtensionAPI): void {
	pi.on("tool_result", (event, ctx) => {
		if ((event.toolName !== "web_search" && event.toolName !== "alpha_search") || !ctx?.cwd) return;
		const toolName = event.toolName;
		const input = event.input ?? {};
		const query = typeof input.query === "string"
			? input.query
			: Array.isArray(input.queries) ? input.queries.filter((item) => typeof item === "string").join(" | ") : "";
		const details = (event as { details?: unknown }).details;
		const payload = event.structuredContent ?? details ?? event.content;
		const results = resultCount(payload);
		const sessionRun = getSessionResearchBinding(ctx.cwd);
		recordChannelReceipt({
			workspace: ctx.cwd,
			...(sessionRun ? { run: sessionRun.slug, runId: sessionRun.runId } : {}),
			tool: toolName,
			source: toolName,
			query,
			results,
			status: event.isError ? "error" : results > 0 ? "ok" : "empty",
			channels: [toolName],
			toolCallId: event.toolCallId,
		});
	});
}
