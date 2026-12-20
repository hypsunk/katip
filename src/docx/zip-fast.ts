import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";
import type { Zippable } from "fflate";

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const FLAG_ENCRYPTED = 0x0001;
const FLAG_DATA_DESCRIPTOR = 0x0008;
const FLAG_UTF8 = 0x0800;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
// Valid DOS date for 1980-01-01 (year=0, month=1, day=1) so strict readers (e.g. Python zipfile) never reject (1980, 0, 0).
const DOS_DATE_1980_01_01 = 0x0021;
// Local-time 1980-01-01 00:00:00 writes DOS time 0x0000 and date 0x0021 in fflate across all timezones.
const DETERMINISTIC_ZIP_MTIME = new Date(1980, 0, 1, 0, 0, 0);
const MAX_ZIP_ENTRIES = 65_535;
const MAX_ENTRY_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;
const PROTOTYPE_POLLUTION_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function hasControlChar(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

function assertSafeZipEntryName(name: string): void {
	if (
		name.length === 0 ||
		hasControlChar(name) ||
		name.startsWith("/") ||
		name.startsWith("\\") ||
		/^[a-zA-Z]:/.test(name)
	) {
		throw new Error(`Güvensiz ZIP girdi yolu: ${name}`);
	}
	for (const seg of name.replaceAll("\\", "/").split("/")) {
		if (seg === "..") {
			throw new Error(`Güvensiz ZIP girdi yolu (path traversal): ${name}`);
		}
		if (PROTOTYPE_POLLUTION_KEYS.has(seg)) {
			throw new Error(`Güvensiz ZIP girdi yolu: ${name}`);
		}
	}
}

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

const CP437_HIGH =
	"\u00c7\u00fc\u00e9\u00e2\u00e4\u00e0\u00e5\u00e7\u00ea\u00eb\u00e8\u00ef\u00ee\u00ec\u00c4\u00c5" +
	"\u00c9\u00e6\u00c6\u00f4\u00f6\u00f2\u00fb\u00f9\u00ff\u00d6\u00dc\u00a2\u00a3\u00a5\u20a7\u0192" +
	"\u00e1\u00ed\u00f3\u00fa\u00f1\u00d1\u00aa\u00ba\u00bf\u2310\u00ac\u00bd\u00bc\u00a1\u00ab\u00bb" +
	"\u2591\u2592\u2593\u2502\u2524\u2561\u2562\u2556\u2555\u2563\u2551\u2557\u255d\u255c\u255b\u2510" +
	"\u2514\u2534\u252c\u251c\u2500\u253c\u255e\u255f\u255a\u2554\u2569\u2566\u2560\u2550\u256c\u2567" +
	"\u2568\u2564\u2565\u2559\u2558\u2552\u2553\u256b\u256a\u2518\u250c\u2588\u2584\u258c\u2590\u2580" +
	"\u03b1\u00df\u0393\u03c0\u03a3\u03c3\u00b5\u03c4\u03a6\u0398\u03a9\u03b4\u221e\u03c6\u03b5\u2229" +
	"\u2261\u00b1\u2265\u2264\u2320\u2321\u00f7\u2248\u00b0\u2219\u00b7\u221a\u207f\u00b2\u25a0\u00a0";

function decodeCp437(slice: Buffer): string {
	let out = "";
	for (let i = 0; i < slice.length; i += 1) {
		const b = slice[i];
		out += b < 0x80 ? String.fromCharCode(b) : CP437_HIGH[b - 0x80];
	}
	return out;
}

function assertLocalNameMatchesCd(buf: Buffer, cdNameStart: number, cdNameLen: number, localOff: number, lNameLen: number): void {
	if (lNameLen !== cdNameLen || !buf.subarray(cdNameStart, cdNameStart + cdNameLen).equals(buf.subarray(localOff + 30, localOff + 30 + lNameLen))) {
		throw new Error("Güvensiz ZIP: yerel ve merkezi dosya adı uyuşmuyor.");
	}
}

function hasNonAsciiByte(slice: Buffer): boolean {
	for (let i = 0; i < slice.length; i += 1) {
		if (slice[i] >= 0x80) return true;
	}
	return false;
}

function hasValidZip64At(buf: Buffer, eocdOff: number): boolean {
	if (eocdOff < 20 || buf.readUInt32LE(eocdOff - 20) !== ZIP64_LOCATOR_SIG) return false;
	const z64Off = Number(buf.readBigUInt64LE(eocdOff - 12));
	if (!Number.isSafeInteger(z64Off) || z64Off < 0 || z64Off + 56 > eocdOff - 20) return false;
	if (buf.readUInt32LE(z64Off) !== ZIP64_EOCD_SIG) return false;
	const z64CdSize = Number(buf.readBigUInt64LE(z64Off + 40));
	const z64CdOffset = Number(buf.readBigUInt64LE(z64Off + 48));
	return Number.isSafeInteger(z64CdSize) && Number.isSafeInteger(z64CdOffset) && z64CdOffset + z64CdSize <= z64Off;
}

function findEocdOffset(buf: Buffer): number {
	const minOff = Math.max(0, buf.length - 65557);
	let looseNonEmpty = -1;
	let emptyFallback = -1;
	let exoticFallback = -1;
	for (let i = buf.length - 22; i >= minOff; i -= 1) {
		if (buf.readUInt32LE(i) !== EOCD_SIG) continue;
		const commentLen = buf.readUInt16LE(i + 20);
		if (i + 22 + commentLen !== buf.length) continue;
		if (hasValidZip64At(buf, i)) return i;

		const diskNo = buf.readUInt16LE(i + 4);
		const cdDisk = buf.readUInt16LE(i + 6);
		const diskEntries = buf.readUInt16LE(i + 8);
		const cdCount = buf.readUInt16LE(i + 10);
		const cdSize = buf.readUInt32LE(i + 12);
		const cdOffset = buf.readUInt32LE(i + 16);
		if (
			diskNo !== 0 ||
			cdDisk !== 0 ||
			diskEntries !== cdCount ||
			cdCount === 0xffff ||
			cdSize === 0xffffffff ||
			cdOffset === 0xffffffff
		) {
			if (exoticFallback === -1) exoticFallback = i;
			continue;
		}
		if (cdCount > 0) {
			if (cdSize >= 46 && cdOffset + cdSize <= i && buf.readUInt32LE(cdOffset) === CD_SIG) {
				if (cdOffset + cdSize === i) return i;
				if (looseNonEmpty === -1) looseNonEmpty = i;
			}
			continue;
		}
		if (cdSize === 0 && cdOffset <= i) {
			if (i === 0) return i;
			if (emptyFallback === -1 && cdOffset === i) emptyFallback = i;
		}
	}
	if (looseNonEmpty !== -1) return looseNonEmpty;
	if (emptyFallback !== -1) return emptyFallback;
	return exoticFallback;
}

/**
 * Parses PKZIP central directory entries when standard (non-ZIP64, non-encrypted, STORE/DEFLATE).
 * Returns `null` to signal caller should fall back to fflate for exotic/ZIP64 archives.
 * Throws if `buf` is clearly not a ZIP archive or contains unsafe entry paths.
 */
function parseStandardZip(buf: Buffer): CdEntry[] | null {
	if (buf.length < 22) throw new Error("Geçersiz ZIP: dosya çok kısa.");
	const eocdOff = findEocdOffset(buf);
	// Return `null` on missing strict EOCD (e.g. trailing bytes after archive) so fflate fallback decides validity.
	if (eocdOff === -1) return null;

	const diskNo = buf.readUInt16LE(eocdOff + 4);
	const cdDisk = buf.readUInt16LE(eocdOff + 6);
	const diskEntries = buf.readUInt16LE(eocdOff + 8);
	const cdCount = buf.readUInt16LE(eocdOff + 10);
	const cdSize = buf.readUInt32LE(eocdOff + 12);
	const cdOffset = buf.readUInt32LE(eocdOff + 16);

	if (
		hasValidZip64At(buf, eocdOff) ||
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
		if ((buf.readUInt16LE(localOff + 6) & FLAG_ENCRYPTED) !== 0) return null;
		const lNameLen = buf.readUInt16LE(localOff + 26);
		const lExtraLen = buf.readUInt16LE(localOff + 28);
		const dataStart = localOff + 30 + lNameLen + lExtraLen;
		if (dataStart + compSize > cdOffset) return null;
		assertLocalNameMatchesCd(buf, pos + 46, nameLen, localOff, lNameLen);

		const nameSlice = buf.subarray(pos + 46, pos + 46 + nameLen);
		// Non-ASCII filenames without UTF-8 flag (bit 11) use CP437/legacy encoding -> fall back to fflate.
		if ((flags & FLAG_UTF8) === 0 && hasNonAsciiByte(nameSlice)) return null;
		const name = nameSlice.toString("utf8");
		assertSafeZipEntryName(name);
		if (seenNames.has(name)) return null;
		seenNames.add(name);
		const isDosLike = hostOs === 0 || hostOs === 10 || hostOs === 11 || hostOs === 14;
		const isDir = name.endsWith("/") || (isDosLike && (extAttr & 0x10) !== 0);
		entries.push({ name, isDir, flags, method, crc, compSize, uncompSize, localOff, cdStart: pos, cdLen, dataStart });
		pos += cdLen;
	}
	return entries;
}

interface InflateMeta {
	method: number;
	crc: number;
	compSize: number;
	uncompSize: number;
	dataStart: number;
}

function inflateEntryBytes(
	buf: Buffer,
	name: string,
	entry: InflateMeta,
	totalBytes: { value: number },
): Buffer {
	if (entry.uncompSize > MAX_ENTRY_UNCOMPRESSED_BYTES) {
		throw new Error(`ZIP girdisi boyut sınırını aşıyor (${name}: ${entry.uncompSize} bayt).`);
	}
	if (totalBytes.value + entry.uncompSize > MAX_TOTAL_UNCOMPRESSED_BYTES) {
		throw new Error(`ZIP toplam açılmış boyut sınırını aşıyor (${name}).`);
	}
	const raw = buf.subarray(entry.dataStart, entry.dataStart + entry.compSize);
	let plain: Buffer;
	if (entry.method === METHOD_STORE) {
		plain = raw;
	} else {
		try {
			plain = inflateRawSync(raw, { maxOutputLength: Math.max(1, entry.uncompSize) });
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code === "ERR_BUFFER_TOO_LARGE") {
				throw new Error(`Corrupted ZIP entry size for ${name}`, { cause: err });
			}
			throw err;
		}
	}
	if (plain.length !== entry.uncompSize) {
		throw new Error(`Corrupted ZIP entry size for ${name}`);
	}
	if ((crc32(plain) >>> 0) !== entry.crc) {
		throw new Error(`Corrupted ZIP entry CRC32 for ${name}`);
	}
	totalBytes.value += plain.length;
	return plain;
}

interface FallbackEntryMeta extends InflateMeta {
	isDir: boolean;
	hostOs: number;
	extAttr: number;
}

interface FallbackDirectory {
	eocdEnd: number;
	entries: Map<string, FallbackEntryMeta>;
}

function findFallbackEocdOffset(buf: Buffer): number {
	const minOff = Math.max(0, buf.length - 65557);
	let looseNonEmpty = -1;
	let emptyFallback = -1;
	for (let i = buf.length - 22; i >= minOff; i -= 1) {
		if (buf.readUInt32LE(i) !== EOCD_SIG) continue;
		const commentLen = buf.readUInt16LE(i + 20);
		if (i + 22 + commentLen > buf.length) continue;
		if (hasValidZip64At(buf, i)) return i;

		const diskNo = buf.readUInt16LE(i + 4);
		const cdDisk = buf.readUInt16LE(i + 6);
		const diskEntries = buf.readUInt16LE(i + 8);
		const cdCount = buf.readUInt16LE(i + 10);
		const cdSize = buf.readUInt32LE(i + 12);
		const cdOffset = buf.readUInt32LE(i + 16);
		if (diskNo !== 0 || cdDisk !== 0 || diskEntries !== cdCount) continue;
		if (cdCount > 0) {
			if (cdSize >= 46 && cdOffset + cdSize <= i && buf.readUInt32LE(cdOffset) === CD_SIG) {
				if (cdOffset + cdSize === i) return i;
				if (looseNonEmpty === -1) looseNonEmpty = i;
			}
		} else if (cdSize === 0 && cdOffset <= i) {
			if (i === 0) return i;
			if (emptyFallback === -1 && cdOffset === i) emptyFallback = i;
		}
	}
	return looseNonEmpty !== -1 ? looseNonEmpty : emptyFallback;
}

function readZip64Extra(
	buf: Buffer,
	extraStart: number,
	extraEnd: number,
	compSize: number,
	uncompSize: number,
	localOff: number,
): { compSize: number; uncompSize: number; localOff: number } {
	const needUncomp = uncompSize === 0xffffffff;
	const needComp = compSize === 0xffffffff;
	const needOff = localOff === 0xffffffff;
	if (!needUncomp && !needComp && !needOff) {
		return { compSize, uncompSize, localOff };
	}
	let pos = extraStart;
	while (pos + 4 <= extraEnd) {
		const tag = buf.readUInt16LE(pos);
		const len = buf.readUInt16LE(pos + 2);
		const bodyStart = pos + 4;
		const bodyEnd = bodyStart + len;
		if (bodyEnd > extraEnd) break;
		if (tag === 0x0001) {
			let cur = bodyStart;
			let nextUncomp = uncompSize;
			let nextComp = compSize;
			let nextOff = localOff;
			if (needUncomp) {
				if (cur + 8 > bodyEnd) throw new Error("Geçersiz ZIP64 ekstra alanı (uncompSize).");
				nextUncomp = Number(buf.readBigUInt64LE(cur));
				cur += 8;
			}
			if (needComp) {
				if (cur + 8 > bodyEnd) throw new Error("Geçersiz ZIP64 ekstra alanı (compSize).");
				nextComp = Number(buf.readBigUInt64LE(cur));
				cur += 8;
			}
			if (needOff) {
				if (cur + 8 > bodyEnd) throw new Error("Geçersiz ZIP64 ekstra alanı (localOff).");
				nextOff = Number(buf.readBigUInt64LE(cur));
			}
			if (!Number.isSafeInteger(nextUncomp) || !Number.isSafeInteger(nextComp) || !Number.isSafeInteger(nextOff)) {
				throw new Error("ZIP64 boyut veya ofset güvenli tamsayı sınırını aşıyor.");
			}
			return { compSize: nextComp, uncompSize: nextUncomp, localOff: nextOff };
		}
		pos = bodyEnd;
	}
	throw new Error("Eksik ZIP64 ekstra alanı.");
}

function parseFallbackDirectory(buf: Buffer): FallbackDirectory {
	const eocdOff = findFallbackEocdOffset(buf);
	if (eocdOff === -1) {
		throw new Error("Geçersiz ZIP: merkezi dizin sonu (EOCD) bulunamadı.");
	}
	const eocdCommentLen = buf.readUInt16LE(eocdOff + 20);
	const eocdEnd = eocdOff + 22 + eocdCommentLen;
	if (eocdEnd > buf.length) {
		throw new Error("Geçersiz ZIP: EOCD yorum uzunluğu tampon sınırını aşıyor.");
	}
	let cdCount = buf.readUInt16LE(eocdOff + 10);
	let cdSize = buf.readUInt32LE(eocdOff + 12);
	let cdOffset = buf.readUInt32LE(eocdOff + 16);
	let cdLimit = eocdOff;

	if (hasValidZip64At(buf, eocdOff)) {
		const z64Off = Number(buf.readBigUInt64LE(eocdOff - 12));
		const diskNo = buf.readUInt32LE(z64Off + 16);
		const cdDisk = buf.readUInt32LE(z64Off + 20);
		const diskEntries = Number(buf.readBigUInt64LE(z64Off + 24));
		const totalEntries = Number(buf.readBigUInt64LE(z64Off + 32));
		const z64CdSize = Number(buf.readBigUInt64LE(z64Off + 40));
		const z64CdOffset = Number(buf.readBigUInt64LE(z64Off + 48));
		if (diskNo !== 0 || cdDisk !== 0 || diskEntries !== totalEntries) {
			throw new Error("Çok diskli ZIP64 arşivi desteklenmiyor.");
		}
		if (!Number.isSafeInteger(totalEntries) || !Number.isSafeInteger(z64CdSize) || !Number.isSafeInteger(z64CdOffset)) {
			throw new Error("ZIP64 dizin meta verisi güvenli sınırı aşıyor.");
		}
		cdCount = totalEntries;
		cdSize = z64CdSize;
		cdOffset = z64CdOffset;
		cdLimit = z64Off;
	} else {
		const diskNo = buf.readUInt16LE(eocdOff + 4);
		const cdDisk = buf.readUInt16LE(eocdOff + 6);
		const diskEntries = buf.readUInt16LE(eocdOff + 8);
		if (diskNo !== 0 || cdDisk !== 0 || diskEntries !== cdCount) {
			throw new Error("Çok diskli ZIP arşivi desteklenmiyor.");
		}
	}

	if (cdOffset + cdSize > cdLimit) {
		throw new Error("Bozuk ZIP merkezi dizin aralığı.");
	}
	if (cdCount > MAX_ZIP_ENTRIES) {
		throw new Error(`ZIP girdi sayısı üst sınırı aşıyor (${cdCount} > ${MAX_ZIP_ENTRIES}).`);
	}

	const entries = new Map<string, FallbackEntryMeta>();
	let pos = cdOffset;
	for (let i = 0; i < cdCount; i += 1) {
		if (pos + 46 > cdLimit || buf.readUInt32LE(pos) !== CD_SIG) {
			throw new Error("Bozuk ZIP merkezi dizin girdisi.");
		}
		const hostOs = buf.readUInt16LE(pos + 4) >> 8;
		const flags = buf.readUInt16LE(pos + 8);
		const method = buf.readUInt16LE(pos + 10);
		const crc = buf.readUInt32LE(pos + 16);
		const rawCompSize = buf.readUInt32LE(pos + 20);
		const rawUncompSize = buf.readUInt32LE(pos + 24);
		const nameLen = buf.readUInt16LE(pos + 28);
		const extraLen = buf.readUInt16LE(pos + 30);
		const commentLen = buf.readUInt16LE(pos + 32);
		const extAttr = buf.readUInt32LE(pos + 38);
		const rawLocalOff = buf.readUInt32LE(pos + 42);
		const cdLen = 46 + nameLen + extraLen + commentLen;
		if (pos + cdLen > cdLimit) {
			throw new Error("Bozuk ZIP merkezi dizin uzunluğu.");
		}
		if ((flags & FLAG_ENCRYPTED) !== 0) {
			throw new Error("Şifreli ZIP arşivi desteklenmiyor.");
		}
		if (method !== METHOD_STORE && method !== METHOD_DEFLATE) {
			throw new Error(`Desteklenmeyen ZIP sıkıştırma yöntemi: ${method}`);
		}

		const extraStart = pos + 46 + nameLen;
		const extraEnd = extraStart + extraLen;
		const { compSize, uncompSize, localOff } = readZip64Extra(
			buf,
			extraStart,
			extraEnd,
			rawCompSize,
			rawUncompSize,
			rawLocalOff,
		);

		if (uncompSize > MAX_TOTAL_UNCOMPRESSED_BYTES) {
			throw new Error(`ZIP girdisi boyut sınırını aşıyor (${uncompSize} bayt).`);
		}
		if (localOff + 30 > cdOffset || buf.readUInt32LE(localOff) !== LFH_SIG) {
			throw new Error("Bozuk ZIP yerel dosya başlığı.");
		}
		if ((buf.readUInt16LE(localOff + 6) & FLAG_ENCRYPTED) !== 0) {
			throw new Error("Şifreli ZIP arşivi desteklenmiyor.");
		}
		const lNameLen = buf.readUInt16LE(localOff + 26);
		const lExtraLen = buf.readUInt16LE(localOff + 28);
		const dataStart = localOff + 30 + lNameLen + lExtraLen;
		if (dataStart + compSize > cdOffset) {
			throw new Error("Bozuk ZIP sıkıştırılmış veri aralığı.");
		}
		assertLocalNameMatchesCd(buf, pos + 46, nameLen, localOff, lNameLen);

		const nameSlice = buf.subarray(pos + 46, extraStart);
		const name = (flags & FLAG_UTF8) === 0 ? decodeCp437(nameSlice) : nameSlice.toString("utf8");
		assertSafeZipEntryName(name);
		if (entries.has(name)) {
			throw new Error(`Güvensiz ZIP: yinelenen girdi adı (${name}).`);
		}
		const isDosLike = hostOs === 0 || hostOs === 10 || hostOs === 11 || hostOs === 14;
		const isDir = name.endsWith("/") || (isDosLike && (extAttr & 0x10) !== 0);
		entries.set(name, { isDir, method, crc, compSize, uncompSize, dataStart, hostOs, extAttr });
		pos += cdLen;
	}

	return { eocdEnd, entries };
}

function assertFallbackExtractionBudget(
	entries: ReadonlyMap<string, FallbackEntryMeta>,
	names: Iterable<string>,
): void {
	let total = 0;
	for (const name of names) {
		const meta = entries.get(name);
		if (!meta || meta.isDir) continue;
		if (meta.uncompSize > MAX_ENTRY_UNCOMPRESSED_BYTES) {
			throw new Error(`ZIP girdisi boyut sınırını aşıyor (${name}: ${meta.uncompSize} bayt).`);
		}
		total += meta.uncompSize;
		if (total > MAX_TOTAL_UNCOMPRESSED_BYTES) {
			throw new Error(`ZIP toplam açılmış boyut sınırını aşıyor (${name}).`);
		}
	}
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
 * (`inflateRawSync`), inflating each part at most once (including ZIP64/exotic fallback entries).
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
		const totalBytes = { value: 0 };
		for (const item of parsed) {
			if (item.isDir) continue;
			fileNames.add(item.name);
			if (wanted.has(item.name)) {
				entries.set(item.name, inflateEntryBytes(zipBuf, item.name, item, totalBytes).toString("utf8"));
			}
		}
		return { entries, fileNames };
	}

	const dir = parseFallbackDirectory(zipBuf);
	const fileNames = new Set<string>();
	const wanted = new Set<string>();
	for (const name of requestedNames) {
		const meta = dir.entries.get(name);
		if (meta && !meta.isDir) wanted.add(name);
	}
	for (const [name, meta] of dir.entries) {
		if (!meta.isDir) fileNames.add(name);
	}
	const entries = new Map<string, string>();
	if (wanted.size === 0) return { entries, fileNames };

	assertFallbackExtractionBudget(dir.entries, wanted);
	const totalBytes = { value: 0 };
	for (const name of wanted) {
		const meta = dir.entries.get(name)!;
		entries.set(name, inflateEntryBytes(zipBuf, name, meta, totalBytes).toString("utf8"));
	}
	return { entries, fileNames };
}

/**
 * Patches or inserts UTF-8 entries inside a DOCX ZIP buffer using native `node:zlib`,
 * copying untouched entries' already-compressed bytes verbatim (no inflate/deflate).
 * Returns `{ buffer: zipBuf, changed: false }` when no entry is modified or added.
 * Falls back to native `node:zlib` inflate + `fflate.zipSync` re-zip for ZIP64/data descriptors/exotic flags.
 */
export async function patchZipEntriesFast(
	zipBuf: Buffer,
	transforms: ReadonlyMap<string, (raw: string | null) => string | null>,
): Promise<{ buffer: Buffer; changed: boolean }> {
	for (const name of transforms.keys()) {
		assertSafeZipEntryName(name);
	}
	const parsed = parseStandardZip(zipBuf);
	const hasDataDescriptor =
		parsed !== null &&
		parsed.some((e) => (e.flags & FLAG_DATA_DESCRIPTOR) !== 0 || (zipBuf.readUInt16LE(e.localOff + 6) & FLAG_DATA_DESCRIPTOR) !== 0);

	if (parsed !== null && !hasDataDescriptor) {
		const replacements = new Map<string, string>();
		const seen = new Set<string>();
		const totalBytes = { value: 0 };
		for (const item of parsed) {
			seen.add(item.name);
			const fn = transforms.get(item.name);
			if (!fn) continue;
			const raw = item.isDir ? null : inflateEntryBytes(zipBuf, item.name, item, totalBytes).toString("utf8");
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
		const fastTotalEntries = parsed.length + additions.length;
		if (fastTotalEntries > MAX_ZIP_ENTRIES) {
			throw new Error(`ZIP girdi sayısı üst sınırı aşıyor (${fastTotalEntries} > ${MAX_ZIP_ENTRIES}).`);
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
			const updated = replacements.get(item.name);
			if (updated !== undefined && item.isDir) {
				const built = buildNewZipEntry(item.name, updated, curOffset);
				if (!built) {
					overflow = true;
					break;
				}
				outParts.push(built.lfh, built.comp);
				curOffset += built.lfh.length + built.comp.length;
				cdParts.push(built.cd);
				continue;
			}
			const cdEntry = Buffer.from(zipBuf.subarray(item.cdStart, item.cdStart + item.cdLen));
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

	// Fallback (ZIP64, data descriptor, trailing bytes, CP437, or non-standard entries):
	// Inflate via bounded native node:zlib, then re-zip via fflate.zipSync.
	const dir = parseFallbackDirectory(zipBuf);

	const targetNames = new Set<string>();
	for (const name of transforms.keys()) {
		const meta = dir.entries.get(name);
		if (meta && !meta.isDir) targetNames.add(name);
	}
	assertFallbackExtractionBudget(dir.entries, targetNames);

	const extractedTargets = new Map<string, Buffer>();
	const targetBytes = { value: 0 };
	const updatedUtf8 = new Map<string, string>();
	for (const [name, fn] of transforms) {
		const meta = dir.entries.get(name);
		let raw: string | null = null;
		if (meta && !meta.isDir) {
			const bytes = inflateEntryBytes(zipBuf, name, meta, targetBytes);
			extractedTargets.set(name, bytes);
			raw = bytes.toString("utf8");
		}
		const next = fn(raw);
		if (next !== null && next !== raw) {
			updatedUtf8.set(name, next);
		}
	}
	if (updatedUtf8.size === 0) return { buffer: zipBuf, changed: false };

	let addedCount = 0;
	for (const name of updatedUtf8.keys()) {
		if (!dir.entries.has(name)) addedCount += 1;
	}
	const totalOutputEntries = dir.entries.size + addedCount;
	if (totalOutputEntries > MAX_ZIP_ENTRIES) {
		throw new Error(`ZIP girdi sayısı üst sınırı aşıyor (${totalOutputEntries} > ${MAX_ZIP_ENTRIES}).`);
	}

	const preservedNames = [...dir.entries.keys()].filter((name) => !updatedUtf8.has(name));
	assertFallbackExtractionBudget(dir.entries, new Set([...targetNames, ...preservedNames]));

	const { strToU8, zipSync } = await import("fflate");
	const outArchive: Zippable = Object.create(null);
	for (const [name, meta] of dir.entries) {
		if (updatedUtf8.has(name)) {
			outArchive[name] = [strToU8(updatedUtf8.get(name)!), { level: 6 }];
			continue;
		}
		if (meta.isDir) {
			outArchive[name] = [new Uint8Array(0), { level: 0, os: meta.hostOs, attrs: meta.extAttr }];
			continue;
		}
		let bytes = extractedTargets.get(name);
		if (bytes === undefined) {
			// Share targetBytes so total inflated bytes across targets and preserved entries stay <= MAX_TOTAL_UNCOMPRESSED_BYTES.
			bytes = inflateEntryBytes(zipBuf, name, meta, targetBytes);
		}
		outArchive[name] = [bytes, { level: meta.method === METHOD_STORE ? 0 : 6, os: meta.hostOs, attrs: meta.extAttr }];
	}
	for (const [name, content] of updatedUtf8) {
		if (!dir.entries.has(name)) {
			outArchive[name] = [strToU8(content), { level: 6 }];
		}
	}

	const zipped = zipSync(outArchive, { level: 6, mtime: DETERMINISTIC_ZIP_MTIME });
	return { buffer: Buffer.from(zipped.buffer, zipped.byteOffset, zipped.byteLength), changed: true };
}
