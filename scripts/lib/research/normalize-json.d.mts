import type { TSchema } from "typebox";
import type { SchemaObject } from "./schemas.mjs";

export type TolerantJsonResult =
	| { ok: true; value: unknown }
	| { ok: false; error: string };

export interface RepairErrorItem {
	path: string;
	message: string;
}

export interface RepairFeedbackResult {
	ok: boolean;
	errors: RepairErrorItem[];
	feedback: string;
}

export declare function parseTolerantJson(raw: unknown): TolerantJsonResult;

export declare function normalizeEnumFields<T>(
	value: T,
	enumRules?: Record<string, Record<string, string>>,
	options?: {
		stripNullStrings?: boolean;
		stripEmptyStrings?: boolean;
		stripNullFields?: boolean;
		preserveNullKeys?: Iterable<string>;
	},
): T;

export declare function formatRepairFeedback(
	schema: SchemaObject | TSchema,
	value: unknown,
	maxErrors?: number,
): RepairFeedbackResult;
