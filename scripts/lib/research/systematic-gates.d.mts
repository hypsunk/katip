// Sistemli literatür incelemesi (`/literatur kip:sistemli`) yapısal kapıları.
import type { PrismaCounts } from "./profiles.mjs";
import type { RunState } from "./types.mjs";

export type SystematicPrismaInput =
	| { counts: PrismaCounts; problems?: string[] }
	| (Partial<PrismaCounts> & { identified: number; included_studies: number });

export declare function isSystematicLiteratur(state: Pick<RunState, "workflow" | "mode"> | null | undefined): boolean;

export declare function profileIdForState(state: Pick<RunState, "workflow" | "mode"> | null | undefined): string | null;

export declare function validatePrismaArithmetic(counts: unknown): string[];

export declare function normalizePrismaAliasCounts(rawCounts: unknown): {
	counts: unknown;
	warnings: string[];
};

export declare function resolveSystematicPrisma(evidence: unknown): {
	ok: boolean;
	prisma: SystematicPrismaInput | null;
	problems: string[];
	warnings: string[];
};

export interface SystematicValidationOptions {
	artifactPaths?: string[];
	enforceProfileCompleteness?: boolean;
}

export declare function validateSystematicEvidenceProposal(
	parsed: unknown,
	state: Pick<RunState, "workflow" | "mode"> | null | undefined,
	options?: SystematicValidationOptions,
): { ok: true; prisma: SystematicPrismaInput | null; profileWarnings: string[] };

export declare function assertSystematicPublicationReady(input: {
	state: Pick<RunState, "workflow" | "mode"> | null | undefined;
	evidence: unknown;
	sources: unknown;
	artifactPaths?: string[];
	enforceProfileCompleteness?: boolean;
}): { ok: true; prisma: SystematicPrismaInput | null; profileWarnings: string[] };
