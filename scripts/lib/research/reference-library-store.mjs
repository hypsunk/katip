// Hafif referans kütüphanesi okuyucusu (CSL/@citation-js bağımlılığı olmadan).
import { realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { ResearchError, readTextFile, resolveWorkspacePath, resolveWorkspaceRoot } from "./workspace.mjs";

export const DEFAULT_REFERENCE_LIBRARY_RELATIVE = "outputs/.library/references.json";

const LIBRARY_CACHE_LIMIT = 64;
// Windows NTFS dosya zaman damgası ~15.6 ms çözünürlüktedir; aynı tikte aynı boyutlu
// yerinde yazımları yakalamak için git benzeri racy-mtime penceresi kullanılır.
const RACY_MTIME_WINDOW_NS = 50_000_000n;
const libraryCache = new Map();

function clonePlainAuthorProfile(profile) {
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

function isComplexProfile(profile) {
	if (!profile || typeof profile !== "object") return false;
	if (Array.isArray(profile)) return true;
	for (const key in profile) {
		const val = profile[key];
		if (val === null || typeof val !== "object") continue;
		if (key !== "aliases" || !Array.isArray(val)) return true;
		for (let i = 0; i < val.length; i += 1) {
			if (val[i] !== null && typeof val[i] === "object") return true;
		}
	}
	return false;
}

function inspectEntryShapes(entries) {
	const extra = new Set();
	let complexAuthors = false;
	let complexProfiles = false;
	for (let i = 0; i < entries.length; i += 1) {
		const entry = entries[i];
		if (!entry || typeof entry !== "object") continue;
		if (!complexAuthors && Array.isArray(entry.authors)) {
			for (let j = 0; j < entry.authors.length; j += 1) {
				const item = entry.authors[j];
				if (item !== null && typeof item === "object") { complexAuthors = true; break; }
			}
		}
		if (!complexProfiles && Array.isArray(entry.authorProfiles)) {
			for (let j = 0; j < entry.authorProfiles.length; j += 1) {
				if (isComplexProfile(entry.authorProfiles[j])) { complexProfiles = true; break; }
			}
		}
		for (const key in entry) {
			if (key === "authors" || key === "authorProfiles" || extra.has(key)) continue;
			const val = entry[key];
			if (val !== null && typeof val === "object") extra.add(key);
		}
	}
	return { extraKeys: extra.size > 0 ? [...extra] : null, complexAuthors, complexProfiles };
}

function cloneEntries(entries, shape) {
	const { extraKeys, complexAuthors, complexProfiles } = shape;
	const out = new Array(entries.length);
	for (let i = 0; i < entries.length; i += 1) {
		const entry = entries[i];
		if (!entry || typeof entry !== "object") {
			out[i] = entry;
			continue;
		}
		const copy = { ...entry };
		if (Array.isArray(entry.authors)) {
			copy.authors = complexAuthors ? clonePlainValue(entry.authors) : entry.authors.slice();
		} else if (entry.authors !== null && typeof entry.authors === "object") {
			copy.authors = clonePlainValue(entry.authors);
		}
		if (Array.isArray(entry.authorProfiles)) {
			copy.authorProfiles = complexProfiles
				? clonePlainValue(entry.authorProfiles)
				: entry.authorProfiles.map(clonePlainAuthorProfile);
		} else if (entry.authorProfiles !== null && typeof entry.authorProfiles === "object") {
			copy.authorProfiles = clonePlainValue(entry.authorProfiles);
		}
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

function isRacyMtime(mtimeNs, referenceNowNs) {
	return mtimeNs > referenceNowNs || referenceNowNs - mtimeNs <= RACY_MTIME_WINDOW_NS;
}

function readLibraryRawText(absolutePath) {
	try {
		return readTextFile(absolutePath);
	} catch (error) {
		throw new ResearchError("E_PATH_MISSING", `kaynak kütüphanesi okunamadı: ${absolutePath}`, { cause: error });
	}
}

function parseLibraryDocument(rawText, resolved) {
	let data;
	try {
		data = JSON.parse(rawText);
	} catch (error) {
		throw new ResearchError("E_REF_LIBRARY_INVALID", `kaynak kütüphanesi geçerli JSON değil: ${resolved.absolute}`, { cause: error });
	}
	if (!data || typeof data !== "object" || Array.isArray(data) || !Array.isArray(data.entries)) {
		throw new ResearchError("E_REF_LIBRARY_INVALID", `Kaynak kütüphanesi biçimi geçersiz: ${resolved.relative}`);
	}
	return { updatedAt: typeof data.updatedAt === "string" ? data.updatedAt : null, entries: data.entries };
}

function canonicalizeCachePath(absolutePath) {
	const resolved = resolve(absolutePath);
	try {
		return realpathSync.native(resolved);
	} catch {
		let current = resolved;
		const suffix = [];
		while (true) {
			const parent = dirname(current);
			if (parent === current) return resolved;
			suffix.push(basename(current));
			current = parent;
			try {
				const realAncestor = realpathSync.native(current);
				return join(realAncestor, ...suffix.reverse());
			} catch {
				// Var olan en yakın üst dizini bulana kadar yukarı çık.
			}
		}
	}
}

function cacheKeyFor(absolutePath) {
	const canonical = canonicalizeCachePath(absolutePath);
	return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

function setCacheEntry(key, stat, updatedAt, entries, shape, rawText, cachedAtNs) {
	if (libraryCache.size >= LIBRARY_CACHE_LIMIT && !libraryCache.has(key)) {
		libraryCache.clear();
	}
	libraryCache.set(key, {
		mtimeNs: stat.mtimeNs,
		size: stat.size,
		ino: stat.ino,
		cachedAtNs,
		rawText: typeof rawText === "string" ? rawText : null,
		updatedAt,
		shape,
		entries,
	});
}

/** Atomik yazım sonrası bellek içi referans kütüphanesi önbelleğini günceller. */
export function updateReferenceLibraryCache(absolutePath, updatedAt, entries, rawText) {
	const stat = statSync(absolutePath, { bigint: true, throwIfNoEntry: false });
	const key = cacheKeyFor(absolutePath);
	if (!stat) {
		libraryCache.delete(key);
		return;
	}
	const shape = inspectEntryShapes(entries);
	const cachedAtNs = BigInt(Date.now()) * 1_000_000n;
	const text = typeof rawText === "string" ? rawText : undefined;
	setCacheEntry(
		key,
		stat,
		typeof updatedAt === "string" ? updatedAt : null,
		cloneEntries(entries, shape),
		shape,
		text,
		cachedAtNs,
	);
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
	const key = cacheKeyFor(resolved.absolute);
	if (!stat) {
		libraryCache.delete(key);
		return { schemaVersion: 1, updatedAt: null, entries: [] };
	}
	const nowNs = BigInt(Date.now()) * 1_000_000n;
	const cached = libraryCache.get(key);
	let prefetchedText;
	if (cached && cached.mtimeNs === stat.mtimeNs && cached.size === stat.size && cached.ino === stat.ino) {
		if (!isRacyMtime(stat.mtimeNs, cached.cachedAtNs)) {
			return { schemaVersion: 1, updatedAt: cached.updatedAt, entries: cloneEntries(cached.entries, cached.shape) };
		}
		if (cached.rawText !== null) {
			try {
				prefetchedText = readLibraryRawText(resolved.absolute);
			} catch (error) {
				libraryCache.delete(key);
				throw error;
			}
			if (prefetchedText === cached.rawText) {
				if (!isRacyMtime(stat.mtimeNs, nowNs)) {
					cached.cachedAtNs = nowNs;
					cached.rawText = null;
				}
				return { schemaVersion: 1, updatedAt: cached.updatedAt, entries: cloneEntries(cached.entries, cached.shape) };
			}
		}
	}
	libraryCache.delete(key);
	const rawText = prefetchedText ?? readLibraryRawText(resolved.absolute);
	const { updatedAt, entries } = parseLibraryDocument(rawText, resolved);
	const shape = inspectEntryShapes(entries);
	setCacheEntry(
		key,
		stat,
		updatedAt,
		entries,
		shape,
		isRacyMtime(stat.mtimeNs, nowNs) ? rawText : null,
		nowNs,
	);
	return { schemaVersion: 1, updatedAt, entries: cloneEntries(entries, shape) };
}
