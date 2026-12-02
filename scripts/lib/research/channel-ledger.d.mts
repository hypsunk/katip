// Kanal makbuz defteri.
import type { ChannelCoverageEntry } from "./coverage.mjs";

export declare const CHANNEL_LEDGER_RELATIVE: string;

export interface ChannelReceipt {
	schemaVersion: number;
	ts: string;
	run: string | null;
	runId: string | null;
	tool: string;
	source: string;
	query: string;
	results: number | null;
	status: "ok" | "empty" | "error" | "blocked";
	channels: string[];
	effectiveSources?: string[];
	toolCallId?: string;
	error?: string;
}

export declare function activeResearchRun(workspace: string): { slug: string; runId: string } | null;
export declare function activeResearchSlug(workspace: string): string | null;

export declare function recordChannelReceipt(input: {
	workspace: string;
	run?: string | null;
	runId?: string | null;
	tool: string;
	source: string;
	query?: string;
	results?: number | null;
	status: "ok" | "empty" | "error" | "blocked";
	channels?: string[];
	effectiveSources?: string[];
	toolCallId?: string;
	error?: string;
}): void;

export declare function readChannelReceipts(input: {
	workspace: string;
	slug: string;
	runId?: string;
	since?: string;
}): ChannelReceipt[];

export declare function summarizeChannelReceipts(receipts: ChannelReceipt[]): {
	channels: string[];
	topicChannels: string[];
	web: boolean;
	erroredChannels: string[];
	blockedChannels: string[];
	receipts: number;
};

export declare function validateChannelReceipts(input: {
	receipts: ChannelReceipt[];
	coverage: ChannelCoverageEntry[] | unknown;
}): {
	ok: boolean;
	problems: string[];
	summary: { actualChannels: string[]; topicActual: number; webActual: boolean; erroredChannels: string[] };
};
