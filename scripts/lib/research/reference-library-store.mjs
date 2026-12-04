// Hafif referans kütüphanesi okuyucusu (CSL/@citation-js bağımlılığı olmadan).
import { existsSync } from "node:fs";

import { ResearchError, readJsonFile, resolveWorkspacePath, resolveWorkspaceRoot } from "./workspace.mjs";

export const DEFAULT_REFERENCE_LIBRARY_RELATIVE = "outputs/.library/references.json";

/** Çalışma alanındaki kalıcı referans kütüphanesini okur. */
export function readReferenceLibrary(workspace, libraryPath = DEFAULT_REFERENCE_LIBRARY_RELATIVE) {
	const workspaceRoot = resolveWorkspaceRoot(workspace);
	const resolved = resolveWorkspacePath({ workspaceRoot, target: libraryPath ?? DEFAULT_REFERENCE_LIBRARY_RELATIVE, label: "kaynak kütüphanesi", mustExist: false });
	if (!existsSync(resolved.absolute)) return { schemaVersion: 1, updatedAt: null, entries: [] };
	const data = readJsonFile(resolved.absolute, { code: "E_REF_LIBRARY_INVALID", label: "kaynak kütüphanesi" });
	if (!data || typeof data !== "object" || Array.isArray(data) || !Array.isArray(data.entries)) {
		throw new ResearchError("E_REF_LIBRARY_INVALID", `Kaynak kütüphanesi biçimi geçersiz: ${resolved.relative}`);
	}
	return { schemaVersion: 1, updatedAt: typeof data.updatedAt === "string" ? data.updatedAt : null, entries: data.entries };
}
