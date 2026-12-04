import type { ReferenceLibraryDocument } from "./reference-library.mjs";

export declare const DEFAULT_REFERENCE_LIBRARY_RELATIVE = "outputs/.library/references.json";

export declare function readReferenceLibrary(workspace: string, libraryPath?: string): ReferenceLibraryDocument;
