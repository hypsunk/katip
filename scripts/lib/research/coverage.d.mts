// Derin araştırma kanal kapsamı.
export declare const RESEARCH_CHANNELS: readonly string[];
export declare const EXTENDED_RESEARCH_CHANNELS: readonly string[];
export declare const TOPIC_CHANNELS: readonly string[];
export declare const YEAR_FLAG_CHANNELS: readonly string[];
export declare const CHANNEL_STATUSES: readonly string[];

export interface ChannelCoverageEntry {
	channel: string;
	status: "ok" | "empty" | "error" | "blocked" | "n/a";
	query?: string;
	results?: number;
	used?: number;
	reason?: string;
}

export declare function validateChannelCoverage(coverage: unknown): {
	ok: boolean;
	problems: string[];
	summary: { attempted: number; topicAttempted: number; webAttempted: boolean; declared: number } | null;
};
