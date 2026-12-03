// Yayın protokolü.
import type { ChannelStat, ResearchInventory } from "./inventory.mjs";
import type { ReportSource, ResearchSynthesis } from "./render.mjs";
import type { EvidenceBundle, PublicationResult, PendingPublication, PublishedManifest, RunState } from "./types.mjs";

export interface RetractedSourceHit {
	id?: string;
	title?: string;
	doi?: string;
	source: "metadata" | "retraction-watch";
	reason?: string;
}

export declare function checkRetractedSourcesOffline(
	sources: unknown,
	options?: { cachePath?: string },
): Promise<{ ok: boolean; retracted: RetractedSourceHit[]; warnings: string[] }>;

export declare function publishRun(input: {
	workspace: string;
	slug: string;
	files: { final: string; provenance: string; verification: string };
	retractionWatchCachePath?: string;
	allowRetractedSources?: boolean;
}): Promise<PublicationResult & { publicationWarnings?: string[] }>;

export declare function verificationCoversDraft(draftMarkdown: string | undefined, verificationMarkdown: string | undefined, minRatio?: number): boolean;

export declare function publicationStatus(input: { workspace: string; slug: string }): Promise<{
	slug: string;
	status: RunState["status"];
	published: PublishedManifest | null;
	pendingPublication: PendingPublication | null;
	targets: { key: string; path: string; exists: boolean }[];
	stageAttempts: string[];
	hasFreshVerification: boolean;
}>;

export declare function resolveScopedPublicationSources(input: {
	synthesis?: ResearchSynthesis | Record<string, unknown> | null;
	evidence?: Record<string, unknown> | null;
	resolvedBundle?: EvidenceBundle | Record<string, unknown> | null;
	inventory?: ResearchInventory | null;
}): ReportSource[];

export declare function applyOfflineRetractionWatchSync<T extends Record<string, unknown>>(sources: T[], cachePath?: string): T[];

export declare function mergeLiveChannelStats(
	baseStats: ChannelStat[] | undefined,
	receipts: unknown[],
	mode: string | null | undefined,
): ChannelStat[] | undefined;

export declare function resolvePublicationLibraryInput(
	workspace: string,
	state: RunState,
): {
	scopedSources?: ReportSource[];
	synthesis?: ResearchSynthesis | Record<string, unknown>;
	inventory?: ResearchInventory;
	resolvedBundle?: EvidenceBundle | Record<string, unknown>;
};

export declare function buildPublicationFiles(workspace: string, slug: string): {
	final: string;
	provenance: string;
	verification: string;
};
