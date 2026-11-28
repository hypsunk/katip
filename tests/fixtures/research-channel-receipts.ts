import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { CHANNEL_COVERAGE } from "./research-channel-coverage.js";

export function channelReceipts(slug: string, runId: string) {
	const ts = new Date(Date.now() + 1000).toISOString();
	return CHANNEL_COVERAGE
		.filter((item) => item.status === "ok" || item.status === "empty")
		.map((item) => ({
			schemaVersion: 1,
			ts,
			run: slug,
			runId,
			tool: item.channel === "web_search" ? "web_search" : "katip_science_database_search",
			source: item.channel,
			query: "test",
			results: item.results ?? 1,
			status: "ok" as const,
			channels: [item.channel],
		}));
}

export function writeChannelReceipts(workspace: string, slug: string, runId: string): void {
	const directory = join(workspace, "outputs", ".drafts");
	mkdirSync(directory, { recursive: true });
	writeFileSync(
		join(directory, "channel-ledger.jsonl"),
		`${channelReceipts(slug, runId).map((entry) => JSON.stringify(entry)).join("\n")}\n`,
		"utf8",
	);
}
