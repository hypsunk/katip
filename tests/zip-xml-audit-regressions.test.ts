import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { performance } from "node:perf_hooks";
import { crc32, deflateRawSync } from "node:zlib";

import { parseDergiParkOaiResponse } from "../extensions/research-tools/databases/science-database-dergipark.js";
import { validateDocxBuffer } from "../src/docx/ooxml.js";
import { patchZipEntriesFast, readZipEntriesFast } from "../src/docx/zip-fast.js";

const W_NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

interface RawEntry {
	name: string;
	data: string | Buffer;
	method?: 0 | 8;
	hostOs?: number;
	extAttr?: number;
	lfhFlags?: number;
	cdFlags?: number;
	rawCompOverride?: Buffer;
	crcOverride?: number;
	uncompSizeOverride?: number;
	compSizeOverride?: number;
	cdExtra?: Buffer;
	localOffOverride?: number;
}

function buildZip(entries: RawEntry[], opts: { comment?: Buffer | string; suffix?: Buffer } = {}): Buffer {
	const comment = Buffer.isBuffer(opts.comment) ? opts.comment : Buffer.from(opts.comment ?? "", "latin1");
	const suffix = opts.suffix ?? Buffer.alloc(0);
	const localParts: Buffer[] = [];
	const cdParts: Buffer[] = [];
	let off = 0;

	for (const e of entries) {
		const nameBuf = Buffer.from(e.name, "utf8");
		const plain = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data, "utf8");
		const method = e.method ?? 8;
		const comp = e.rawCompOverride ?? (method === 0 ? plain : deflateRawSync(plain, { level: 6 }));
		const crc = e.crcOverride ?? (crc32(plain) >>> 0);
		const compSize = e.compSizeOverride ?? comp.length;
		const uncompSize = e.uncompSizeOverride ?? plain.length;
		const cdExtra = e.cdExtra ?? Buffer.alloc(0);
		const verMadeBy = ((e.hostOs ?? 0) << 8) | 20;
		const lfhFlags = e.lfhFlags ?? 0x0800;
		const cdFlags = e.cdFlags ?? 0x0800;

		const lfh = Buffer.alloc(30 + nameBuf.length);
		lfh.writeUInt32LE(LFH_SIG, 0);
		lfh.writeUInt16LE(method === 0 ? 10 : 20, 4);
		lfh.writeUInt16LE(lfhFlags, 6);
		lfh.writeUInt16LE(method, 8);
		lfh.writeUInt16LE(0, 10);
		lfh.writeUInt16LE(0x0021, 12);
		lfh.writeUInt32LE(crc, 14);
		lfh.writeUInt32LE(compSize === 0xffffffff ? comp.length : compSize, 18);
		lfh.writeUInt32LE(uncompSize === 0xffffffff ? plain.length : uncompSize, 22);
		lfh.writeUInt16LE(nameBuf.length, 26);
		nameBuf.copy(lfh, 30);

		const cd = Buffer.alloc(46 + nameBuf.length + cdExtra.length);
		cd.writeUInt32LE(CD_SIG, 0);
		cd.writeUInt16LE(verMadeBy, 4);
		cd.writeUInt16LE(method === 0 ? 10 : 20, 6);
		cd.writeUInt16LE(cdFlags, 8);
		cd.writeUInt16LE(method, 10);
		cd.writeUInt16LE(0, 12);
		cd.writeUInt16LE(0x0021, 14);
		cd.writeUInt32LE(crc, 16);
		cd.writeUInt32LE(compSize, 20);
		cd.writeUInt32LE(uncompSize, 24);
		cd.writeUInt16LE(nameBuf.length, 28);
		cd.writeUInt16LE(cdExtra.length, 30);
		cd.writeUInt32LE(e.extAttr ?? 0, 38);
		cd.writeUInt32LE(e.localOffOverride ?? off, 42);
		nameBuf.copy(cd, 46);
		cdExtra.copy(cd, 46 + nameBuf.length);

		localParts.push(lfh, comp);
		cdParts.push(cd);
		off += lfh.length + comp.length;
	}

	const cdBuf = Buffer.concat(cdParts);
	const eocd = Buffer.alloc(22 + comment.length);
	eocd.writeUInt32LE(EOCD_SIG, 0);
	eocd.writeUInt16LE(entries.length, 8);
	eocd.writeUInt16LE(entries.length, 10);
	eocd.writeUInt32LE(cdBuf.length, 12);
	eocd.writeUInt32LE(off, 16);
	eocd.writeUInt16LE(comment.length, 20);
	comment.copy(eocd, 22);
	return Buffer.concat([...localParts, cdBuf, eocd, suffix]);
}

function readEocdEntryCount(zipBuf: Buffer): number {
	const sig = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
	const eocdOff = zipBuf.lastIndexOf(sig);
	assert.ok(eocdOff >= 0, "EOCD signature must exist");
	return zipBuf.readUInt16LE(eocdOff + 10);
}

function makeDocxWithSettings(settingsXml: string): Buffer {
	const docXml = `<w:document ${W_NS}><w:body><w:p><w:r><w:t>Türkçe uzun akademik doğrulama metni burada yer alır.</w:t></w:r></w:p></w:body></w:document>`;
	return buildZip([
		{ name: "[Content_Types].xml", data: '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>' },
		{ name: "_rels/.rels", data: '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>' },
		{ name: "word/document.xml", data: docXml },
		{ name: "word/settings.xml", data: settingsXml },
		{ name: "word/styles.xml", data: `<w:styles ${W_NS}/>` },
	]);
}

describe("ZIP / XML / OOXML audit P1 & P2 regressions", () => {
	it("P1-1: reads and patches entry-level ZIP64 (0xFFFFFFFF sentinels + 0x0001 extra) without ZIP64 EOCD/Locator", async () => {
		const payload = Buffer.from("<doc>zip64-entry-only</doc>", "utf8");
		const comp = deflateRawSync(payload, { level: 6 });
		const extra16 = Buffer.alloc(20);
		extra16.writeUInt16LE(0x0001, 0);
		extra16.writeUInt16LE(16, 2);
		extra16.writeBigUInt64LE(BigInt(payload.length), 4);
		extra16.writeBigUInt64LE(BigInt(comp.length), 12);

		const entryOnlyZip64 = buildZip([
			{
				name: "word/document.xml",
				data: payload,
				rawCompOverride: comp,
				compSizeOverride: 0xffffffff,
				uncompSizeOverride: 0xffffffff,
				cdExtra: extra16,
			},
		]);

		const readRes = await readZipEntriesFast(entryOnlyZip64, ["word/document.xml"]);
		assert.equal(readRes.entries.get("word/document.xml"), "<doc>zip64-entry-only</doc>");

		const patched = await patchZipEntriesFast(
			entryOnlyZip64,
			new Map([["word/document.xml", (raw) => `${raw}<!--ok-->`]]),
		);
		assert.equal(patched.changed, true);
		const afterPatch = await readZipEntriesFast(patched.buffer, ["word/document.xml"]);
		assert.equal(afterPatch.entries.get("word/document.xml"), "<doc>zip64-entry-only</doc><!--ok-->");

		// Also verify 24-byte 0x0001 extra with localOff sentinel = 0xFFFFFFFF
		const extra24 = Buffer.alloc(28);
		extra24.writeUInt16LE(0x0001, 0);
		extra24.writeUInt16LE(24, 2);
		extra24.writeBigUInt64LE(BigInt(payload.length), 4);
		extra24.writeBigUInt64LE(BigInt(comp.length), 12);
		extra24.writeBigUInt64LE(0n, 20);
		const entryWithOffSentinel = buildZip([
			{
				name: "a.xml",
				data: payload,
				rawCompOverride: comp,
				compSizeOverride: 0xffffffff,
				uncompSizeOverride: 0xffffffff,
				localOffOverride: 0xffffffff,
				cdExtra: extra24,
			},
		]);
		assert.equal((await readZipEntriesFast(entryWithOffSentinel, ["a.xml"])).entries.get("a.xml"), "<doc>zip64-entry-only</doc>");

		// Sentinel without 0x0001 extra field must still reject
		const missingExtra = buildZip([
			{
				name: "bad.xml",
				data: payload,
				rawCompOverride: comp,
				compSizeOverride: 0xffffffff,
				uncompSizeOverride: 0xffffffff,
			},
		]);
		await assert.rejects(() => readZipEntriesFast(missingExtra, ["bad.xml"]), /Eksik ZIP64 ekstra alanı/u);
	});

	it("P1-2: fallback rejects 50 MB dishonest DEFLATE bomb claiming 5 bytes via ERR_BUFFER_TOO_LARGE in <100ms (no CPU DoS or silent truncation)", async () => {
		const MAX_BOMB_REJECT_MS = 100;
		const assertBoundedBombRejection = (err: unknown): boolean => {
			assert.ok(err instanceof Error, `Expected Error, got ${String(err)}`);
			assert.match(err.message, /Corrupted ZIP entry size/u);
			assert.equal(
				(err.cause as NodeJS.ErrnoException | undefined)?.code,
				"ERR_BUFFER_TOO_LARGE",
				"Expected native zlib maxOutputLength abort (ERR_BUFFER_TOO_LARGE) rather than full-payload inflate",
			);
			return true;
		};

		// Warm up native inflate path before timing check
		const warmupZip = buildZip([{ name: "w.xml", data: "<ok/>" }], { suffix: Buffer.from("TRAIL") });
		assert.equal((await readZipEntriesFast(warmupZip, ["w.xml"])).entries.get("w.xml"), "<ok/>");

		const prefix = Buffer.from("<ok/>", "utf8");
		const bigPlain = Buffer.alloc(prefix.length + 50 * 1024 * 1024, 0x41);
		prefix.copy(bigPlain, 0);
		const bombComp = deflateRawSync(bigPlain, { level: 9 });
		const prefixCrc = crc32(prefix) >>> 0;

		const bombZip = buildZip(
			[
				{
					name: "bomb.xml",
					data: prefix,
					rawCompOverride: bombComp,
					crcOverride: prefixCrc,
					uncompSizeOverride: prefix.length,
				},
				{ name: "other.xml", data: "<other/>" },
			],
			{ suffix: Buffer.from("TRAIL") },
		);

		const t0 = performance.now();
		await assert.rejects(() => readZipEntriesFast(bombZip, ["bomb.xml"]), assertBoundedBombRejection);
		const elapsedMs = performance.now() - t0;
		assert.ok(
			elapsedMs < MAX_BOMB_REJECT_MS,
			`Dishonest 50 MB DEFLATE fallback rejection took ${elapsedMs.toFixed(2)}ms (expected <${MAX_BOMB_REJECT_MS}ms)`,
		);

		// Also verify patchZipEntriesFast rejects both when bomb is targeted and when bomb is a preserved sibling
		const t1 = performance.now();
		await assert.rejects(
			() => patchZipEntriesFast(bombZip, new Map([["bomb.xml", () => "<patched/>"]])),
			assertBoundedBombRejection,
		);
		const elapsedPatchTargetMs = performance.now() - t1;
		assert.ok(
			elapsedPatchTargetMs < MAX_BOMB_REJECT_MS,
			`Targeted dishonest bomb in patchZipEntriesFast took ${elapsedPatchTargetMs.toFixed(2)}ms (expected <${MAX_BOMB_REJECT_MS}ms)`,
		);

		const t2 = performance.now();
		await assert.rejects(
			() => patchZipEntriesFast(bombZip, new Map([["other.xml", () => "<other2/>"]])),
			assertBoundedBombRejection,
		);
		const elapsedPatchSiblingMs = performance.now() - t2;
		assert.ok(
			elapsedPatchSiblingMs < MAX_BOMB_REJECT_MS,
			`Preserved dishonest bomb in patchZipEntriesFast took ${elapsedPatchSiblingMs.toFixed(2)}ms (expected <${MAX_BOMB_REJECT_MS}ms)`,
		);

		// Dishonest 0-byte claim with 1-byte actual payload on fallback
		const lieZero = buildZip(
			[
				{
					name: "zero.xml",
					data: "",
					rawCompOverride: deflateRawSync(Buffer.from("X")),
					crcOverride: crc32(Buffer.alloc(0)) >>> 0,
					uncompSizeOverride: 0,
				},
			],
			{ suffix: Buffer.from("TRAIL") },
		);
		await assert.rejects(() => readZipEntriesFast(lieZero, ["zero.xml"]), /Corrupted ZIP entry size/u);
	});

	it("P1-3: DergiPark OAI-PMH parser decodes XML decimal & hex numeric character references", () => {
		const oaiXml = `<?xml version="1.0" encoding="UTF-8"?>
<OAI-PMH xmlns="http://www.openarchives.org/OAI/2.0/">
  <GetRecord>
    <record>
      <header>
        <identifier>oai:dergipark.org.tr:article/12345</identifier>
        <datestamp>2026-01-15</datestamp>
      </header>
      <metadata>
        <mods:mods xmlns:mods="http://www.loc.gov/mods/v3">
          <mods:titleInfo>
            <mods:title>Sa&#287;l&#305;k Bilimlerinde &#x0130;statistik &#x2013; &#8217;Test&#8217;</mods:title>
          </mods:titleInfo>
          <mods:name type="personal">
            <mods:namePart type="given">&#x00C7;a&#x011F;lar</mods:namePart>
            <mods:namePart type="family">&#x00D6;zt&#x00FC;rk</mods:namePart>
          </mods:name>
          <mods:abstract>Ara&#351;t&#305;rma &#246;zeti &amp; &#x015E;ekil 1</mods:abstract>
        </mods:mods>
      </metadata>
    </record>
  </GetRecord>
</OAI-PMH>`;

		const parsed = parseDergiParkOaiResponse(oaiXml);
		assert.equal(parsed.title, "Sağlık Bilimlerinde İstatistik – ’Test’");
		assert.deepEqual(parsed.authors, ["Çağlar Öztürk"]);
		assert.equal(parsed.abstract, "Araştırma özeti & Şekil 1");
	});

	it("P1-4: validateDocxBuffer honors ECMA-376 CT_OnOff/ST_OnOff for <w:updateFields/> and w:val=\"on\"", async () => {
		const truthyCases = [
			`<w:settings ${W_NS}><w:updateFields/></w:settings>`,
			`<w:settings ${W_NS}><w:updateFields></w:updateFields></w:settings>`,
			`<w:settings ${W_NS}><w:updateFields> </w:updateFields></w:settings>`,
			`<w:settings ${W_NS}><w:updateFields w:val="on"/></w:settings>`,
			`<w:settings ${W_NS}><w:updateFields w:val="true"/></w:settings>`,
			`<w:settings ${W_NS}><w:updateFields w:val="1"/></w:settings>`,
		];
		for (const settingsXml of truthyCases) {
			const res = await validateDocxBuffer(makeDocxWithSettings(settingsXml));
			assert.equal(res.ok, true, `Expected ok for ${settingsXml}: ${res.errors.join("; ")}`);
			assert.equal(res.hasUpdateFields, true, `Expected hasUpdateFields=true for ${settingsXml}`);
		}

		const falsyCases = [
			`<w:settings ${W_NS}><w:updateFields w:val="false"/></w:settings>`,
			`<w:settings ${W_NS}><w:updateFields w:val="0"/></w:settings>`,
			`<w:settings ${W_NS}><w:updateFields w:val="off"/></w:settings>`,
			`<w:settings ${W_NS}/>`,
		];
		for (const settingsXml of falsyCases) {
			const res = await validateDocxBuffer(makeDocxWithSettings(settingsXml));
			assert.equal(res.ok, true, `Expected ok for ${settingsXml}: ${res.errors.join("; ")}`);
			assert.equal(res.hasUpdateFields, false, `Expected hasUpdateFields=false for ${settingsXml}`);
		}
	});

	it("P2-1: patching an existing directory entry on fast path matches fallback without duplicate CD entries", async () => {
		// Trailing-slash directory entry
		const stdDirZip = buildZip([
			{ name: "word/", data: "", method: 0, hostOs: 0, extAttr: 0x10 },
			{ name: "a.xml", data: "<a/>" },
		]);
		const fbDirZip = Buffer.concat([stdDirZip, Buffer.from("TRAIL")]);

		const stdPatched = await patchZipEntriesFast(stdDirZip, new Map([["word/", () => "<x/>"]]));
		const fbPatched = await patchZipEntriesFast(fbDirZip, new Map([["word/", () => "<x/>"]]));
		assert.equal(stdPatched.changed, true);
		assert.equal(fbPatched.changed, true);
		assert.equal(readEocdEntryCount(stdPatched.buffer), 2, "Fast path must not emit duplicate CD entry for word/");
		assert.equal(readEocdEntryCount(fbPatched.buffer), 2, "Fallback path must keep 2 CD entries for word/");
		assert.equal((await readZipEntriesFast(stdPatched.buffer, ["a.xml"])).entries.get("a.xml"), "<a/>");

		// DOS 0x10 directory without trailing slash: replaced entry becomes readable file on both paths
		const stdDosDir = buildZip([
			{ name: "word/sub", data: "", method: 0, hostOs: 0, extAttr: 0x10 },
			{ name: "a.xml", data: "<a/>" },
		]);
		const fbDosDir = Buffer.concat([stdDosDir, Buffer.from("TRAIL")]);

		const stdDosPatched = await patchZipEntriesFast(stdDosDir, new Map([["word/sub", () => "<file/>"]]));
		const fbDosPatched = await patchZipEntriesFast(fbDosDir, new Map([["word/sub", () => "<file/>"]]));
		assert.equal(readEocdEntryCount(stdDosPatched.buffer), 2);
		assert.equal(readEocdEntryCount(fbDosPatched.buffer), 2);
		assert.equal((await readZipEntriesFast(stdDosPatched.buffer, ["word/sub"])).entries.get("word/sub"), "<file/>");
		assert.equal((await readZipEntriesFast(fbDosPatched.buffer, ["word/sub"])).entries.get("word/sub"), "<file/>");

		// No-op transform on existing directory returns changed: false on both paths
		const stdNoop = await patchZipEntriesFast(stdDirZip, new Map([["word/", () => null]]));
		const fbNoop = await patchZipEntriesFast(fbDirZip, new Map([["word/", () => null]]));
		assert.equal(stdNoop.changed, false);
		assert.equal(fbNoop.changed, false);
	});

	it("P2-2: duplicate CD entry names are rejected on both read and patch paths", async () => {
		const dupZip = buildZip([
			{
				name: "word/document.xml",
				data: "corrupt",
				rawCompOverride: Buffer.from([0xff, 0xff, 0xff, 0x00]),
			},
			{
				name: "word/document.xml",
				data: "<doc>valid-second</doc>",
			},
		]);

		await assert.rejects(() => readZipEntriesFast(dupZip, ["word/document.xml"]), /yinelenen girdi adı/u);
		await assert.rejects(
			() => patchZipEntriesFast(dupZip, new Map([["word/document.xml", (raw) => `${raw}<!--v3-->`]])),
			/yinelenen girdi adı/u,
		);
	});

	it("ZIP-19: rejects ASCII control characters in entry names across read, fallback, and patch", async () => {
		const cleanZip = buildZip([{ name: "a.xml", data: "<ok/>" }]);
		for (const bad of ["word/a\nb.xml", "word/a\rb.xml", "word/a\tb.xml", "word/a\x1fb.xml", "word/a\x7fb.xml"]) {
			const stdBad = buildZip([{ name: bad, data: "<x/>" }]);
			await assert.rejects(() => readZipEntriesFast(stdBad, [bad]), /Güvensiz ZIP girdi yolu/u);
			const fbBad = Buffer.concat([stdBad, Buffer.from("TRAIL")]);
			await assert.rejects(() => readZipEntriesFast(fbBad, [bad]), /Güvensiz ZIP girdi yolu/u);
			await assert.rejects(
				() => patchZipEntriesFast(cleanZip, new Map([[bad, () => "<x/>"]])),
				/Güvensiz ZIP girdi yolu/u,
			);
		}
	});

	it("ZIP-20: valid ZIP64 EOCD takes precedence over non-sentinel 32-bit EOCD fields", async () => {
		const makeEntry = (name: string, body: string, localOff: number) => {
			const nameBuf = Buffer.from(name, "utf8");
			const plain = Buffer.from(body, "utf8");
			const comp = deflateRawSync(plain, { level: 6 });
			const crc = crc32(plain) >>> 0;
			const lfh = Buffer.alloc(30 + nameBuf.length);
			lfh.writeUInt32LE(LFH_SIG, 0); lfh.writeUInt16LE(20, 4); lfh.writeUInt16LE(0x0800, 6);
			lfh.writeUInt16LE(8, 8); lfh.writeUInt16LE(0x0021, 12); lfh.writeUInt32LE(crc, 14);
			lfh.writeUInt32LE(comp.length, 18); lfh.writeUInt32LE(plain.length, 22);
			lfh.writeUInt16LE(nameBuf.length, 26); nameBuf.copy(lfh, 30);
			const cd = Buffer.alloc(46 + nameBuf.length);
			cd.writeUInt32LE(CD_SIG, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6);
			cd.writeUInt16LE(0x0800, 8); cd.writeUInt16LE(8, 10); cd.writeUInt16LE(0x0021, 14);
			cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(comp.length, 20); cd.writeUInt32LE(plain.length, 24);
			cd.writeUInt16LE(nameBuf.length, 28); cd.writeUInt32LE(localOff, 42); nameBuf.copy(cd, 46);
			return { lfh, comp, cd, size: lfh.length + comp.length };
		};
		const e1 = makeEntry("a.xml", "<first/>", 0);
		const e2 = makeEntry("b.xml", "<second/>", e1.size);
		const cdOffset = e1.size + e2.size;
		const cdBuf = Buffer.concat([e1.cd, e2.cd]);
		const z64Off = cdOffset + cdBuf.length;

		const z64Eocd = Buffer.alloc(56);
		z64Eocd.writeUInt32LE(0x06064b50, 0);
		z64Eocd.writeBigUInt64LE(44n, 4);
		z64Eocd.writeUInt16LE(45, 12);
		z64Eocd.writeUInt16LE(45, 14);
		z64Eocd.writeBigUInt64LE(2n, 24);
		z64Eocd.writeBigUInt64LE(2n, 32);
		z64Eocd.writeBigUInt64LE(BigInt(cdBuf.length), 40);
		z64Eocd.writeBigUInt64LE(BigInt(cdOffset), 48);

		const z64Loc = Buffer.alloc(20);
		z64Loc.writeUInt32LE(0x07064b50, 0);
		z64Loc.writeBigUInt64LE(BigInt(z64Off), 8);
		z64Loc.writeUInt32LE(1, 16);

		// Intentionally omit 0xffff/0xffffffff sentinels and report only 1 entry in 32-bit EOCD.
		const eocd = Buffer.alloc(22);
		eocd.writeUInt32LE(EOCD_SIG, 0);
		eocd.writeUInt16LE(1, 8);
		eocd.writeUInt16LE(1, 10);
		eocd.writeUInt32LE(e1.cd.length, 12);
		eocd.writeUInt32LE(cdOffset, 16);

		const zip64Precedence = Buffer.concat([e1.lfh, e1.comp, e2.lfh, e2.comp, cdBuf, z64Eocd, z64Loc, eocd]);
		const readRes = await readZipEntriesFast(zip64Precedence, ["a.xml", "b.xml"]);
		assert.equal(readRes.fileNames.has("b.xml"), true);
		assert.equal(readRes.entries.get("a.xml"), "<first/>");
		assert.equal(readRes.entries.get("b.xml"), "<second/>");

		const patched = await patchZipEntriesFast(zip64Precedence, new Map([["a.xml", () => "<first2/>"]]));
		assert.equal(patched.changed, true);
		const after = await readZipEntriesFast(patched.buffer, ["a.xml", "b.xml"]);
		assert.equal(after.entries.get("a.xml"), "<first2/>");
		assert.equal(after.entries.get("b.xml"), "<second/>");
	});

	it("ZIP-22: patchZipEntriesFast enforces MAX_ZIP_ENTRIES (65535) on fast and fallback paths", async () => {
		const count = 65_534;
		const localChunk = 34; // LFH(30) + 4-byte name, STORE 0 bytes
		const cdChunk = 50; // CD(46) + 4-byte name
		const buf = Buffer.alloc(count * (localChunk + cdChunk) + 22);
		const cdOffset = count * localChunk;
		for (let i = 0; i < count; i += 1) {
			const name = i.toString(16).padStart(4, "0");
			const lo = i * localChunk;
			buf.writeUInt32LE(LFH_SIG, lo); buf.writeUInt16LE(10, lo + 4); buf.writeUInt16LE(0x0800, lo + 6);
			buf.writeUInt16LE(0x0021, lo + 12); buf.writeUInt16LE(4, lo + 26); buf.write(name, lo + 30, "ascii");
			const co = cdOffset + i * cdChunk;
			buf.writeUInt32LE(CD_SIG, co); buf.writeUInt16LE(20, co + 4); buf.writeUInt16LE(10, co + 6);
			buf.writeUInt16LE(0x0800, co + 8); buf.writeUInt16LE(0x0021, co + 14); buf.writeUInt16LE(4, co + 28);
			buf.writeUInt32LE(lo, co + 42); buf.write(name, co + 46, "ascii");
		}
		const eo = cdOffset + count * cdChunk;
		buf.writeUInt32LE(EOCD_SIG, eo); buf.writeUInt16LE(count, eo + 8); buf.writeUInt16LE(count, eo + 10);
		buf.writeUInt32LE(count * cdChunk, eo + 12); buf.writeUInt32LE(cdOffset, eo + 16);

		const twoNew = new Map([["new1.xml", () => "<1/>"], ["new2.xml", () => "<2/>"]]);
		await assert.rejects(() => patchZipEntriesFast(buf, twoNew), /girdi sayısı üst sınırı aşıyor \(65536 > 65535\)/u);
		const fbBuf = Buffer.concat([buf, Buffer.from("TRAIL")]);
		await assert.rejects(() => patchZipEntriesFast(fbBuf, twoNew), /girdi sayısı üst sınırı aşıyor \(65536 > 65535\)/u);
	});

	it("P2-3: PROTOTYPE_POLLUTION_KEYS are rejected in any path segment on fast, fallback, and patch paths", async () => {
		const badPaths = [
			"word/__proto__",
			"__proto__/a.xml",
			"word/constructor/a.xml",
			"word/prototype/b.xml",
			"word\\__proto__\\c.xml",
		];
		const cleanZip = buildZip([{ name: "a.xml", data: "<ok/>" }]);
		for (const bad of badPaths) {
			const stdBad = buildZip([{ name: bad, data: "<x/>" }]);
			await assert.rejects(() => readZipEntriesFast(stdBad, [bad]), /Güvensiz ZIP girdi yolu/u);
			const fbBad = Buffer.concat([stdBad, Buffer.from("TRAIL")]);
			await assert.rejects(() => readZipEntriesFast(fbBad, [bad]), /Güvensiz ZIP girdi yolu/u);
			await assert.rejects(
				() => patchZipEntriesFast(cleanZip, new Map([[bad, () => "<x/>"]])),
				/Güvensiz ZIP girdi yolu/u,
			);
		}
	});

	it("P2-4: FLAG_ENCRYPTED on LFH (localOff + 6) is rejected even when CD flags clear bit 0", async () => {
		const lfhEncrypted = buildZip([
			{ name: "a.xml", data: "<secret/>", lfhFlags: 0x0801, cdFlags: 0x0800 },
		]);
		const lfhEncryptedFallback = Buffer.concat([lfhEncrypted, Buffer.from("TRAIL")]);

		await assert.rejects(() => readZipEntriesFast(lfhEncrypted, ["a.xml"]), /Şifreli ZIP/u);
		await assert.rejects(() => readZipEntriesFast(lfhEncryptedFallback, ["a.xml"]), /Şifreli ZIP/u);
		await assert.rejects(
			() => patchZipEntriesFast(lfhEncrypted, new Map([["a.xml", () => "<x/>"]])),
			/Şifreli ZIP/u,
		);
		await assert.rejects(
			() => patchZipEntriesFast(lfhEncryptedFallback, new Map([["a.xml", () => "<x/>"]])),
			/Şifreli ZIP/u,
		);
	});

	it("P2-5: EOCD scan resists fake PK\\x05\\x06 inside archive comments and includes commentLen in fallback eocdEnd", async () => {
		const fakeZeroEocd = Buffer.alloc(22);
		fakeZeroEocd.writeUInt32LE(EOCD_SIG, 0);

		const commentedReal = buildZip([{ name: "a.xml", data: "<real/>" }], { comment: fakeZeroEocd });
		const stdRead = await readZipEntriesFast(commentedReal, ["a.xml"]);
		assert.equal(stdRead.fileNames.has("a.xml"), true);
		assert.equal(stdRead.entries.get("a.xml"), "<real/>");

		const fbCommentedReal = Buffer.concat([commentedReal, Buffer.from("TRAIL")]);
		const fbRead = await readZipEntriesFast(fbCommentedReal, ["a.xml"]);
		assert.equal(fbRead.fileNames.has("a.xml"), true);
		assert.equal(fbRead.entries.get("a.xml"), "<real/>");

		const fbPatched = await patchZipEntriesFast(fbCommentedReal, new Map([["a.xml", () => "<real2/>"]]));
		assert.equal(fbPatched.changed, true);
		assert.equal((await readZipEntriesFast(fbPatched.buffer, ["a.xml"])).entries.get("a.xml"), "<real2/>");

		// Fake EOCD inside comment claiming ZIP64 sentinel (0xffff) must not hide real archive
		const fakeSentinelEocd = Buffer.alloc(22);
		fakeSentinelEocd.writeUInt32LE(EOCD_SIG, 0);
		fakeSentinelEocd.writeUInt16LE(0xffff, 8);
		fakeSentinelEocd.writeUInt16LE(0xffff, 10);
		const sentinelCommented = buildZip([{ name: "a.xml", data: "<real-sentinel/>" }], { comment: fakeSentinelEocd });
		assert.equal((await readZipEntriesFast(sentinelCommented, ["a.xml"])).entries.get("a.xml"), "<real-sentinel/>");

		// Valid empty 0-entry ZIPs (bare, commented with fake EOCD, and trailing bytes) still parse cleanly
		const emptyBare = buildZip([]);
		assert.equal((await readZipEntriesFast(emptyBare, [])).fileNames.size, 0);
		const emptyFakeComment = buildZip([], { comment: fakeZeroEocd });
		assert.equal((await readZipEntriesFast(emptyFakeComment, [])).fileNames.size, 0);
		const emptyTrailing = buildZip([], { comment: "hello-comment", suffix: Buffer.from("TRAIL") });
		assert.equal((await readZipEntriesFast(emptyTrailing, [])).fileNames.size, 0);
	});
});
