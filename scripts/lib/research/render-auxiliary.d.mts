import type { TSchema } from "typebox";
import type { LintResult } from "./output-linter.mjs";
import type { ValidationOutcome } from "./synthesis-schema.mjs";

export type AuxiliaryDocKind = "ozet" | "karsilastir" | "denetle" | "incele" | "tarif" | "taslak" | "tekrarla" | "oneri";

export declare const AUXILIARY_DOC_KINDS: readonly AuxiliaryDocKind[];
export declare const AUXILIARY_DOC_SCHEMAS: Record<AuxiliaryDocKind, TSchema>;

export declare function validateAuxiliaryDoc(
	docKind: AuxiliaryDocKind,
	raw: unknown,
): ValidationOutcome<Record<string, unknown>>;

export declare function renderAuxiliaryDoc(input: {
	docKind: AuxiliaryDocKind;
	slug: string;
	payload: unknown;
	date?: string;
}): {
	markdown: string;
	provenance: string | null;
	defaultOutputPath: string;
	defaultProvenancePath: string | null;
	digest: string;
	lint: LintResult;
};
