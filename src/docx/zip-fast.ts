import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;
const FLAG_ENCRYPTED = 0x0001;
const FLAG_DATA_DESCRIPTOR = 0x0008;
const FLAG_UTF8 = 0x0800;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
// Valid DOS date for 1980-01-01 (year=0, month=1, day=1) so strict readers (e.g. Python zipfile) never reject (1980, 0, 0).
const DOS_DATE_1980_01_01 = 0x0021;

interface CdEntry {
	name: string;
	isDir: boolean;
	flags: number;
	method: number;
	crc: number;
	compSize: number;
	uncompSize: number;
	localOff: number;
	cdStart: number;
	cdLen: number;
	dataStart: number;
}

function hasNonAsciiByte(slice: Buffer): boolean {
	for (let i = 0; i < slice.length; i += 1) {
		if (slice[i] >= 0x80) return true;
	}
	return false;
}

function findEocdOffset(buf: Buffer): number {
	const minOff = Math.max(0, buf.length - 65557);
	for (let i = buf.length - 22; i >= minOff; i -= 1) {
		if (buf.readUInt32LE(i) === EOCD_SIG) {
			const commentLen = buf.readUInt16LE(i + 20);
			if (i + 22 + commentLen === buf.length) return i;
		}
	}
	return -1;
}

/**
 * Parses PKZIP central directory entries when standard (non-ZIP64, non-encrypted, STORE/DEFLATE).
 * Returns `null` to signal caller should fall back to JSZip for exotic/ZIP64 archives.
 * Throws if `buf` is clearly not a ZIP archive.
 */
function parseStandardZip(buf: Buffer): CdEntry[] | null {
	if (buf.length < 22) throw new Error("Geçersiz ZIP: dosya çok kısa.");
	const eocdOff = findEocdOffset(buf);
	// Return `null` on missing strict EOCD (e.g. trailing bytes after archive) so JSZip decides validity.
	if (eocdOff === -1) return null;

	const diskNo = buf.readUInt16LE(eocdOff + 4);
	const cdDisk = buf.readUInt16LE(eocdOff + 6);
	const diskEntries = buf.readUInt16LE(eocdOff + 8);
	const cdCount = buf.readUInt16LE(eocdOff + 10);
	const cdSize = buf.readUInt32LE(eocdOff + 12);
	const cdOffset = buf.readUInt32LE(eocdOff + 16);

	if (
		diskNo !== 0 ||
		cdDisk !== 0 ||
		diskEntries !== cdCount ||
		diskEntries === 0xffff ||
		cdCount === 0xffff ||
		cdSize === 0xffffffff ||
		cdOffset === 0xffffffff
	) {
		return null;
	}
	if (cdOffset + cdSize > eocdOff) return null;

	const entries: CdEntry[] = [];
	const seenNames = new Set<string>();
	let pos = cdOffset;
	for (let i = 0; i < cdCount; i += 1) {
		if (pos + 46 > eocdOff || buf.readUInt32LE(pos) !== CD_SIG) return null;
		const hostOs = buf.readUInt16LE(pos + 4) >> 8;
		const flags = buf.readUInt16LE(pos + 8);
		const method = buf.readUInt16LE(pos + 10);
		const crc = buf.readUInt32LE(pos + 16);
		const compSize = buf.readUInt32LE(pos + 20);
		const uncompSize = buf.readUInt32LE(pos + 24);
		const nameLen = buf.readUInt16LE(pos + 28);
		const extraLen = buf.readUInt16LE(pos + 30);
		const commentLen = buf.readUInt16LE(pos + 32);
		const extAttr = buf.readUInt32LE(pos + 38);
		const localOff = buf.readUInt32LE(pos + 42);
		const cdLen = 46 + nameLen + extraLen + commentLen;
		if (pos + cdLen > eocdOff) return null;
		if (
			(flags & FLAG_ENCRYPTED) !== 0 ||
			(method !== METHOD_STORE && method !== METHOD_DEFLATE) ||
			compSize === 0xffffffff ||
			uncompSize === 0xffffffff ||
			localOff === 0xffffffff
		) {
			return null;
		}
		if (localOff + 30 > cdOffset || buf.readUInt32LE(localOff) !== LFH_SIG) return null;
		const lNameLen = buf.readUInt16LE(localOff + 26);
		const lExtraLen = buf.readUInt16LE(localOff + 28);
		const dataStart = localOff + 30 + lNameLen + lExtraLen;
		if (dataStart + compSize > cdOffset) return null;

		const nameSlice = buf.subarray(pos + 46, pos + 46 + nameLen);
		// Non-ASCII filenames without UTF-8 flag (bit 11) use CP437/legacy encoding -> fall back to JSZip.
		if ((flags & FLAG_UTF8) === 0 && hasNonAsciiByte(nameSlice)) return null;
		const name = nameSlice.toString("utf8");
		if (seenNames.has(name)) return null;
		seenNames.add(name);
		const isDosLike = hostOs === 0 || hostOs === 10 || hostOs === 11 || hostOs === 14;
		const isDir = name.endsWith("/") || (isDosLike && (extAttr & 0x10) !== 0);
		entries.push({ name, isDir, flags, method, crc, compSize, uncompSize, localOff, cdStart: pos, cdLen, dataStart });
		pos += cdLen;
	}
	return entries;
}

function inflateEntryUtf8(buf: Buffer, entry: CdEntry): string {
	const raw = buf.subarray(entry.dataStart, entry.dataStart + entry.compSize);
	const plain = entry.method === METHOD_STORE ? raw : inflateRawSync(raw);
	if (plain.length !== entry.uncompSize) {
		throw new Error(`Corrupted ZIP entry size for ${entry.name}`);
	}
	if ((crc32(plain) >>> 0) !== entry.crc) {
		throw new Error(`Corrupted ZIP entry CRC32 for ${entry.name}`);
	}
	return plain.toString("utf8");
}

function buildNewZipEntry(
	name: string,
	contentUtf8: string,
	localOffset: number,
): { lfh: Buffer; comp: Buffer; cd: Buffer } | null {
	const nameBuf = Buffer.from(name, "utf8");
	const plain = Buffer.from(contentUtf8, "utf8");
	const comp = deflateRawSync(plain, { level: 6 });
	if (
		nameBuf.length > 0xffff ||
		localOffset >= 0xffffffff ||
		comp.length >= 0xffffffff ||
		plain.length >= 0xffffffff
	) {
		return null;
	}
	const crc = crc32(plain) >>> 0;

	const lfh = Buffer.alloc(30 + nameBuf.length);
	lfh.writeUInt32LE(LFH_SIG, 0);
	lfh.writeUInt16LE(20, 4); // version needed 2.0
	lfh.writeUInt16LE(FLAG_UTF8, 6);
	lfh.writeUInt16LE(METHOD_DEFLATE, 8);
	lfh.writeUInt16LE(0, 10); // DOS mod time 00:00:00
	lfh.writeUInt16LE(DOS_DATE_1980_01_01, 12);
	lfh.writeUInt32LE(crc, 14);
	lfh.writeUInt32LE(comp.length, 18);
	lfh.writeUInt32LE(plain.length, 22);
	lfh.writeUInt16LE(nameBuf.length, 26);
	nameBuf.copy(lfh, 30);

	const cd = Buffer.alloc(46 + nameBuf.length);
	cd.writeUInt32LE(CD_SIG, 0);
	cd.writeUInt16LE(20, 4); // version made by
	cd.writeUInt16LE(20, 6); // version needed
	cd.writeUInt16LE(FLAG_UTF8, 8);
	cd.writeUInt16LE(METHOD_DEFLATE, 10);
	cd.writeUInt16LE(0, 12); // DOS mod time 00:00:00
	cd.writeUInt16LE(DOS_DATE_1980_01_01, 14);
	cd.writeUInt32LE(crc, 16);
	cd.writeUInt32LE(comp.length, 20);
	cd.writeUInt32LE(plain.length, 24);
	cd.writeUInt16LE(nameBuf.length, 28);
	cd.writeUInt32LE(localOffset, 42);
	nameBuf.copy(cd, 46);

	return { lfh, comp, cd };
}

/**
 * Reads only the requested UTF-8 XML entries from a DOCX ZIP buffer using native C++ `node:zlib`
 * (`inflateRawSync`), inflating each part at most once. Falls back to JSZip for ZIP64/exotic flags.
 */
export async function readZipEntriesFast(
	zipBuf: Buffer,
	requestedNames: readonly string[],
): Promise<{ entries: Map<string, string>; fileNames: Set<string> }> {
	const parsed = parseStandardZip(zipBuf);
	if (parsed !== null) {
		const wanted = new Set(requestedNames);
		const entries = new Map<string, string>();
		const fileNames = new Set<string>();
		for (const item of parsed) {
			if (item.isDir) continue;
			fileNames.add(item.name);
			if (wanted.has(item.name)) {
				entries.set(item.name, inflateEntryUtf8(zipBuf, item));
			}
		}
		return { entries, fileNames };
	}

	const { default: JSZip } = await import("jszip");
	const zip = await JSZip.loadAsync(zipBuf);
	const fileNames = new Set<string>();
	for (const [name, obj] of Object.entries(zip.files)) {
		if (!obj.dir) fileNames.add(name);
	}
	const entries = new Map<string, string>();
	await Promise.all(
		requestedNames.map(async (name) => {
			const file = zip.file(name);
			if (file && !file.dir) {
				entries.set(name, await file.async("string"));
			}
		}),
	);
	return { entries, fileNames };
}

/**
 * Patches or inserts UTF-8 entries inside a DOCX ZIP buffer using native `node:zlib`,
 * copying untouched entries' already-compressed bytes verbatim (no inflate/deflate).
 * Returns `{ buffer: zipBuf, changed: false }` when no entry is modified or added.
 * Falls back to JSZip when ZIP64, data descriptors, or exotic flags are present.
 */
export async function patchZipEntriesFast(
	zipBuf: Buffer,
	transforms: ReadonlyMap<string, (raw: string | null) => string | null>,
): Promise<{ buffer: Buffer; changed: boolean }> {
	const parsed = parseStandardZip(zipBuf);
	const hasDataDescriptor =
		parsed !== null &&
		parsed.some((e) => (e.flags & FLAG_DATA_DESCRIPTOR) !== 0 || (zipBuf.readUInt16LE(e.localOff + 6) & FLAG_DATA_DESCRIPTOR) !== 0);

	if (parsed !== null && !hasDataDescriptor) {
		const replacements = new Map<string, string>();
		const seen = new Set<string>();
		for (const item of parsed) {
			if (item.isDir) continue;
			seen.add(item.name);
			const fn = transforms.get(item.name);
			if (!fn) continue;
			const raw = inflateEntryUtf8(zipBuf, item);
			const next = fn(raw);
			if (next !== null && next !== raw) {
				replacements.set(item.name, next);
			}
		}
		const additions: Array<[string, string]> = [];
		for (const [name, fn] of transforms) {
			if (seen.has(name)) continue;
			const created = fn(null);
			if (created !== null) additions.push([name, created]);
		}
		if (replacements.size === 0 && additions.length === 0) {
			return { buffer: zipBuf, changed: false };
		}

		const outParts: Buffer[] = [];
		const cdParts: Buffer[] = [];
		let curOffset = 0;
		let overflow = false;

		for (const item of parsed) {
			if (curOffset >= 0xffffffff) {
				overflow = true;
				break;
			}
			const cdEntry = Buffer.from(zipBuf.subarray(item.cdStart, item.cdStart + item.cdLen));
			const updated = replacements.get(item.name);
			if (updated !== undefined) {
				const plain = Buffer.from(updated, "utf8");
				const comp = deflateRawSync(plain, { level: 6 });
				if (comp.length >= 0xffffffff || plain.length >= 0xffffffff) {
					overflow = true;
					break;
				}
				const crc = crc32(plain) >>> 0;
				const lfh = Buffer.from(zipBuf.subarray(item.localOff, item.dataStart));
				// Raise versionNeededToExtract to >= 20 when switching a STORE (10) entry to DEFLATE (8).
				if (lfh.readUInt16LE(4) < 20) lfh.writeUInt16LE(20, 4);
				lfh.writeUInt16LE((lfh.readUInt16LE(6) & ~FLAG_DATA_DESCRIPTOR) | FLAG_UTF8, 6);
				lfh.writeUInt16LE(METHOD_DEFLATE, 8);
				lfh.writeUInt32LE(crc, 14);
				lfh.writeUInt32LE(comp.length, 18);
				lfh.writeUInt32LE(plain.length, 22);
				if (cdEntry.readUInt16LE(6) < 20) cdEntry.writeUInt16LE(20, 6);
				cdEntry.writeUInt16LE((cdEntry.readUInt16LE(8) & ~FLAG_DATA_DESCRIPTOR) | FLAG_UTF8, 8);
				cdEntry.writeUInt16LE(METHOD_DEFLATE, 10);
				cdEntry.writeUInt32LE(crc, 16);
				cdEntry.writeUInt32LE(comp.length, 20);
				cdEntry.writeUInt32LE(plain.length, 24);
				cdEntry.writeUInt32LE(curOffset, 42);
				outParts.push(lfh, comp);
				curOffset += lfh.length + comp.length;
			} else {
				const rawSlice = zipBuf.subarray(item.localOff, item.dataStart + item.compSize);
				cdEntry.writeUInt32LE(curOffset, 42);
				outParts.push(rawSlice);
				curOffset += rawSlice.length;
			}
			cdParts.push(cdEntry);
		}

		if (!overflow) {
			for (const [name, content] of additions) {
				const built = buildNewZipEntry(name, content, curOffset);
				if (!built) {
					overflow = true;
					break;
				}
				outParts.push(built.lfh, built.comp);
				curOffset += built.lfh.length + built.comp.length;
				cdParts.push(built.cd);
			}
		}

		const totalEntries = parsed.length + additions.length;
		let cdSize = 0;
		for (const c of cdParts) cdSize += c.length;
		if (!overflow && totalEntries < 0xffff && curOffset < 0xffffffff && cdSize < 0xffffffff) {
			const eocd = Buffer.alloc(22);
			eocd.writeUInt32LE(EOCD_SIG, 0);
			eocd.writeUInt16LE(totalEntries, 8);
			eocd.writeUInt16LE(totalEntries, 10);
			eocd.writeUInt32LE(cdSize, 12);
			eocd.writeUInt32LE(curOffset, 16);
			return { buffer: Buffer.concat([...outParts, ...cdParts, eocd]), changed: true };
		}
	}

	// JSZip fallback (ZIP64, data descriptor, or non-standard entries)
	const { default: JSZip } = await import("jszip");
	const zip = await JSZip.loadAsync(zipBuf);
	let changed = false;
	const entries = [...transforms.entries()];
	const rawValues = await Promise.all(
		entries.map(async ([name]) => {
			const file = zip.file(name);
			return file && !file.dir ? file.async("string") : null;
		}),
	);
	for (let i = 0; i < entries.length; i += 1) {
		const [name, fn] = entries[i];
		const raw = rawValues[i];
		const next = fn(raw);
		if (next !== null && next !== raw) {
			zip.file(name, next);
			changed = true;
		}
	}
	if (!changed) return { buffer: zipBuf, changed: false };
	const outBuffer = await zip.generateAsync({
		type: "nodebuffer",
		compression: "DEFLATE",
		compressionOptions: { level: 6 },
	});
	return { buffer: outBuffer, changed: true };
}
