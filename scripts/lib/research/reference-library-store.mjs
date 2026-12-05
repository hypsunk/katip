// Hafif referans kütüphanesi okuyucusu (CSL/@citation-js bağımlılığı olmadan).
import { statSync } from "node:fs";

import { ResearchError, readJsonFile, resolveWorkspacePath, resolveWorkspaceRoot } from "./workspace.mjs";

export const DEFAULT_REFERENCE_LIBRARY_RELATIVE = "outputs/.library/references.json";

const LIBRARY_CACHE_LIMIT = 64;
const libraryCache = new Map();

function cloneAuthorProfile(profile) {
	if (!profile || typeof profile !== "object") return profile;
	return Array.isArray(profile.aliases)
		? { ...profile, aliases: profile.aliases.slice() }
		: { ...profile };
}

function clonePlainValue(value) {
	if (value === null || typeof value !== "object") return value;
	if (Array.isArray(value)) {
		const out = new Array(value.length);
		for (let i = 0; i < value.length; i += 1) {
			const item = value[i];
			out[i] = item !== null && typeof item === "object" ? clonePlainValue(item) : item;
		}
		return out;
	}
	const out = {};
	for (const key in value) {
		const item = value[key];
		out[key] = item !== null && typeof item === "object" ? clonePlainValue(item) : item;
	}
	return out;
}

function collectExtraObjectKeys(entries) {
	const extra = new Set();
	for (let i = 0; i < entries.length; i += 1) {
		const entry = entries[i];
		if (!entry || typeof entry !== "object") continue;
		for (const key in entry) {
			if (key === "authors" || key === "authorProfiles" || extra.has(key)) continue;
			const val = entry[key];
			if (val !== null && typeof val === "object") extra.add(key);
		}
	}
	return extra.size > 0 ? [...extra] : null;
}

function cloneEntries(entries, extraKeys) {
	const out = new Array(entries.length);
	for (let i = 0; i < entries.length; i += 1) {
		const entry = entries[i];
		if (!entry || typeof entry !== "object") {
			out[i] = entry;
			continue;
		}
		const copy = { ...entry };
		if (Array.isArray(entry.authors)) copy.authors = entry.authors.slice();
		if (Array.isArray(entry.authorProfiles)) copy.authorProfiles = entry.authorProfiles.map(cloneAuthorProfile);
		if (extraKeys) {
			for (let k = 0; k < extraKeys.length; k += 1) {
				const key = extraKeys[k];
				const val = entry[key];
				if (val !== null && typeof val === "object") copy[key] = clonePlainValue(val);
			}
		}
		out[i] = copy;
	}
	return out;
}

function setCacheEntry(absolutePath, stat, updatedAt, entries) {
	if (libraryCache.size >= LIBRARY_CACHE_LIMIT && !libraryCache.has(absolutePath)) {
		libraryCache.clear();
	}
	const extraKeys = collectExtraObjectKeys(entries);
	libraryCache.set(absolutePath, {
		mtimeNs: stat.mtimeNs,
		size: stat.size,
		ino: stat.ino,
		updatedAt,
		extraKeys,
		entries,
	});
	return extraKeys;
}

/** Atomik yazım sonrası bellek içi referans kütüphanesi önbelleğini günceller. */
export function updateReferenceLibraryCache(absolutePath, updatedAt, entries) {
	const stat = statSync(absolutePath, { bigint: true, throwIfNoEntry: false });
	if (!stat) {
		libraryCache.delete(absolutePath);
		return;
	}
	const extraKeys = collectExtraObjectKeys(entries);
	setCacheEntry(absolutePath, stat, typeof updatedAt === "string" ? updatedAt : null, cloneEntries(entries, extraKeys));
}

/** Çalışma alanındaki kalıcı referans kütüphanesini okur (mutasyon-güvenli kopya döndürür). */
export function readReferenceLibrary(workspace, libraryPath = DEFAULT_REFERENCE_LIBRARY_RELATIVE) {
	const workspaceRoot = resolveWorkspaceRoot(workspace);
	const resolved = resolveWorkspacePath({
		workspaceRoot,
		target: libraryPath ?? DEFAULT_REFERENCE_LIBRARY_RELATIVE,
		label: "kaynak kütüphanesi",
		mustExist: false,
		rootAlreadyResolved: true,
	});
	const stat = statSync(resolved.absolute, { bigint: true, throwIfNoEntry: false });
	if (!stat) {
		libraryCache.delete(resolved.absolute);
		return { schemaVersion: 1, updatedAt: null, entries: [] };
	}
	const cached = libraryCache.get(resolved.absolute);
	if (cached && cached.mtimeNs === stat.mtimeNs && cached.size === stat.size && cached.ino === stat.ino) {
		return { schemaVersion: 1, updatedAt: cached.updatedAt, entries: cloneEntries(cached.entries, cached.extraKeys) };
	}
	const data = readJsonFile(resolved.absolute, { code: "E_REF_LIBRARY_INVALID", label: "kaynak kütüphanesi" });
	if (!data || typeof data !== "object" || Array.isArray(data) || !Array.isArray(data.entries)) {
		libraryCache.delete(resolved.absolute);
		throw new ResearchError("E_REF_LIBRARY_INVALID", `Kaynak kütüphanesi biçimi geçersiz: ${resolved.relative}`);
	}
	const updatedAt = typeof data.updatedAt === "string" ? data.updatedAt : null;
	const extraKeys = setCacheEntry(resolved.absolute, stat, updatedAt, data.entries);
	return { schemaVersion: 1, updatedAt, entries: cloneEntries(data.entries, extraKeys) };
}
