import type { ReferenceLibraryDocument, ReferenceLibraryEntry } from "./reference-library.mjs";

export declare const DEFAULT_REFERENCE_LIBRARY_RELATIVE = "outputs/.library/references.json";

export declare function updateReferenceLibraryCache(
	absolutePath: string,
	updatedAt: string | null,
	entries: readonly ReferenceLibraryEntry[],
	rawText?: string,
): void;

export declare function readReferenceLibrary(workspace: string, libraryPath?: string): ReferenceLibraryDocument;
