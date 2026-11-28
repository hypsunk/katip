// Generation claim kilidi.
import type { RunState } from "./types.mjs";

export interface ClaimToken {
	generation: number;
	baseRevision: number;
	baseStateDigest: string;
	host: string;
	pid: number;
	nonce: string;
}

export interface ClaimHandle {
	generation: number;
	token: ClaimToken;
	commitState(state: RunState, statePath: string): void;
	close(status?: "ok" | "conflict" | "error" | "committed", detail?: string): void;
}

export declare function claimDirectoryFor(plansDirectory: string, slug: string): string;
export declare function acquireClaim(input: {
	claimDirectory: string;
	slug: string;
	state: Pick<RunState, "revision">;
	stateDigest: string;
}): ClaimHandle;
