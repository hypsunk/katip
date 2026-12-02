import type {
	ReferenceIntegrityInput,
	ReferenceIntegrityReport,
	VerifyReferencesIntegrityOptions,
} from "./doi-integrity.mjs";

export interface VerifyGateProgress {
	completed: number;
	total: number;
	current?: string;
}

export interface VerifySourcesGateOptions extends VerifyReferencesIntegrityOptions {
	strict?: boolean;
	signal?: AbortSignal;
	onProgress?: (progress: VerifyGateProgress) => void;
	verifyFn?: (
		entries: readonly ReferenceIntegrityInput[],
		options?: VerifyReferencesIntegrityOptions,
	) => Promise<ReferenceIntegrityReport>;
}

export interface StrictGateEvaluation {
	passed: boolean;
	suspectedHallucination: number;
	counts: {
		retracted: number;
		notFound: number;
		metadataMismatch: number;
		suspectedHallucination: number;
	};
	failureReasons: string[];
	warnings: string[];
}

export interface VerifySourcesGateResult extends StrictGateEvaluation {
	report: ReferenceIntegrityReport;
	strict: boolean;
	strictBlocked: boolean;
	summaryLine: string;
	formattedReport: string;
}

export declare function normalizeIntegrityInput(source: unknown): ReferenceIntegrityInput;

export declare function evaluateStrictGate(
	report: ReferenceIntegrityReport,
	options?: { offlineOnly?: boolean },
): StrictGateEvaluation;

export declare function verifySourcesGate(
	sources: readonly unknown[],
	options?: VerifySourcesGateOptions,
): Promise<VerifySourcesGateResult>;
