// Yayın protokolü.
import type { PublicationResult, PendingPublication, PublishedManifest, RunState, RunStage } from "./types.mjs";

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

export declare function buildPublicationFiles(workspace: string, slug: string): {
	final: string;
	provenance: string;
	verification: string;
};
