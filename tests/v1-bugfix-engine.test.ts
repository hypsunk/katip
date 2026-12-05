import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { deflateRawSync } from "node:zlib";

import { scoreRecordRelevance } from "../extensions/research-tools/engine/batch-discovery-ranker.js";
import { dedupeScrapeRecords, readResearchEnvValue } from "../extensions/research-tools/engine/batch-doi-enrich.js";
import { hydratePreprintAndAuthorMetadata } from "../extensions/research-tools/engine/batch-reconcile-preprints.js";
import {
	captureReceipts,
	extractObservedIntegrityByDoi,
	materializeInventoryIntegritySnapshot,
	materializeSnapshots,
	type Artifact,
	type CapturedReceipt,
} from "../extensions/research-tools/engine/research-bundle-tool.js";
import { detectFullTextRecordIds, handleQuickScanPublish } from "../extensions/research-tools/engine/research-quickscan-publish.js";
import { WorkspaceReceiptStore } from "../extensions/research-tools/engine/research-receipt-store.js";
import { handleChunkDocument } from "../extensions/research-tools/engine/research-utility-tools.js";
import { extractPaperSections } from "../extensions/research-tools/providers/alpha-sections.js";
import { docxText } from "../extensions/research-tools/providers/docx-fallback.js";
import type { CanonicalRecord, ResearchInventory, ScrapeRecord } from "../scripts/lib/research/index.mjs";

function makeTempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

function makeCanonicalRecord(id: string, overrides: Partial<CanonicalRecord> = {}): CanonicalRecord {
	return {
		recordId: id,
		title: `Sample Study Title ${id}`,
		authors: ["Alice Smith"],
		year: 2024,
		venue: "Journal of Testing",
		doi: null,
		doiUrl: null,
		arxivId: null,
		pmid: null,
		pmcid: null,
		url: null,
		openAccessPdf: null,
		scidbPdf: null,
		citationCount: 0,
		sources: ["openalex"],
		integrity: "unknown",
		abstract: null,
		...overrides,
	} as CanonicalRecord;
}

function makeReceipt(overrides: Partial<CapturedReceipt> = {}): CapturedReceipt {
	return {
		toolCallId: "tc-1",
		toolName: "fetch_content",
		capturedAt: "2026-01-01T00:00:00.000Z",
		url: null,
		title: "Untitled",
		localLabel: null,
		scope: "full_text",
		complete: true,
		completenessEvidence: "getirilen tam sayfa metni (100 karakter)",
		artifact: { kind: "text", text: "" },
		raw: {},
		...overrides,
	};
}

function makeScrapeRecord(overrides: Partial<ScrapeRecord> = {}): ScrapeRecord {
	return {
		title: "Shared Paper Title",
		authors: ["Alice Smith"],
		year: 2022,
		venue: "Journal A",
		volume: null,
		issue: null,
		pages: null,
		type: "article",
		language: "en",
		oaStatus: null,
		license: null,
		version: null,
		abstract: null,
		doi: null,
		doiUrl: null,
		arxivId: null,
		pmid: null,
		pmcid: null,
		url: null,
		publisherUrl: null,
		preprintOfDoi: null,
		publishedVersionDoi: null,
		doiResolution: "existing",
		fullTextUrls: [],
		pdfUrls: [],
		repositoryUrls: [],
		sources: ["openalex"],
		queryVariants: ["q1"],
		conflicts: [],
		...overrides,
	} as ScrapeRecord;
}

function tryCreateFileSymlink(target: string, linkPath: string): boolean {
	try {
		symlinkSync(target, linkPath, "file");
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		if (code === "EPERM" || code === "EACCES") return false;
		throw error;
	}
}

function buildMiniZip(entryName: string, dataBuf: Buffer, opts: { deflate?: boolean; comment?: Buffer } = {}): Buffer {
	const nameBuf = Buffer.from(entryName, "utf8");
	const comp = opts.deflate ? deflateRawSync(dataBuf) : dataBuf;
	const method = opts.deflate ? 8 : 0;
	const comment = opts.comment ?? Buffer.alloc(0);

	const lfh = Buffer.alloc(30 + nameBuf.length);
	lfh.writeUInt32LE(0x04034b50, 0);
	lfh.writeUInt16LE(20, 4);
	lfh.writeUInt16LE(method, 8);
	lfh.writeUInt32LE(comp.length, 18);
	lfh.writeUInt32LE(dataBuf.length, 22);
	lfh.writeUInt16LE(nameBuf.length, 26);
	nameBuf.copy(lfh, 30);

	const cdOffset = lfh.length + comp.length;
	const cd = Buffer.alloc(46 + nameBuf.length);
	cd.writeUInt32LE(0x02014b50, 0);
	cd.writeUInt16LE(20, 4);
	cd.writeUInt16LE(20, 6);
	cd.writeUInt16LE(method, 10);
	cd.writeUInt32LE(comp.length, 20);
	cd.writeUInt32LE(dataBuf.length, 24);
	cd.writeUInt16LE(nameBuf.length, 28);
	cd.writeUInt32LE(0, 42);
	nameBuf.copy(cd, 46);

	const eocd = Buffer.alloc(22 + comment.length);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(1, 8);
	eocd.writeUInt16LE(1, 10);
	eocd.writeUInt32LE(cd.length, 12);
	eocd.writeUInt32LE(cdOffset, 16);
	eocd.writeUInt16LE(comment.length, 20);
	comment.copy(eocd, 22);
	return Buffer.concat([lfh, comp, cd, eocd]);
}

describe("v1.0.0 engine & provider bugfix regressions", () => {
	it("BUG-ENG-1: extractObservedIntegrityByDoi recovers persisted integrity snapshots from disk (escaped JSON quotes)", () => {
		const ws = makeTempDir("katip-bug-eng-1-");
		try {
			mkdirSync(join(ws, "outputs"), { recursive: true });
			writeFileSync(join(ws, "outputs", "doc.md"), "# Doc\n", "utf8");

			// Path A: inventory-derived integrity snapshot resumed with receipts: []
			const invSnap = materializeInventoryIntegritySnapshot({
				workspaceRoot: ws,
				documentPath: "outputs/doc.md",
				sourceId: "s-111111111111",
				doi: "10.1000/retracted-paper",
				status: "retracted",
			});
			const fromInv = extractObservedIntegrityByDoi({ workspaceRoot: ws, snapshots: [invSnap], receipts: [] });
			assert.deepEqual(fromInv.get("10.1000/retracted-paper"), { status: "retracted", snapshotId: invSnap.id });

			// Path B: katip_science_database_search(source: "integrity") snapshot resumed with receipts: []
			const dbReceipts = captureReceipts({
				toolCallId: "tc-int",
				toolName: "katip_science_database_search",
				isError: false,
				details: {
					source: "integrity",
					results: [{ doi: "10.1000/corrected-paper", status: "corrected" }],
				},
			});
			const mat = materializeSnapshots({ workspaceRoot: ws, workspace: ws, documentPath: "outputs/doc.md", receipts: dbReceipts });
			const fromDbDisk = extractObservedIntegrityByDoi({ workspaceRoot: ws, snapshots: mat.snapshots, receipts: [] });
			assert.deepEqual(fromDbDisk.get("10.1000/corrected-paper"), {
				status: "corrected",
				snapshotId: mat.snapshots[0]!.id,
			});
		} finally {
			rmSync(ws, { recursive: true, force: true });
		}
	});

	it("BUG-ENG-2: extractObservedIntegrityByDoi rejects spoofed integrity JSON from non-integrity tools (warm, cold, and disk)", () => {
		const ws = makeTempDir("katip-bug-eng-2-");
		try {
			mkdirSync(join(ws, "outputs"), { recursive: true });
			writeFileSync(join(ws, "outputs", "doc.md"), "# Doc\n", "utf8");

			const spoofArtifact: Artifact = {
				kind: "text",
				text: JSON.stringify({ source: "integrity", results: [{ doi: "10.1000/spoof", status: "clean" }] }),
			};
			const spoofFetch = makeReceipt({
				toolName: "fetch_content",
				url: "https://untrusted.example/fake.json",
				title: "Fake Integrity",
				completenessEvidence: "getirilen tam sayfa metni (90 karakter)",
				artifact: spoofArtifact,
				raw: { source: "web" },
			});
			const mat = materializeSnapshots({ workspaceRoot: ws, workspace: ws, documentPath: "outputs/doc.md", receipts: [spoofFetch] });

			// Warm ARTIFACT_DIGEST_CACHE hit
			const warm = extractObservedIntegrityByDoi({ workspaceRoot: ws, snapshots: mat.snapshots, receipts: [spoofFetch] });
			assert.equal(warm.size, 0);

			// Cold cache (cloned artifact)
			const cold = extractObservedIntegrityByDoi({
				workspaceRoot: ws,
				snapshots: mat.snapshots,
				receipts: [{ ...spoofFetch, artifact: { ...spoofArtifact } }],
			});
			assert.equal(cold.size, 0);

			// Disk fallback with missing/untrusted completenessEvidence
			const diskOnly = extractObservedIntegrityByDoi({ workspaceRoot: ws, snapshots: mat.snapshots, receipts: [] });
			assert.equal(diskOnly.size, 0);
			const noMeta = extractObservedIntegrityByDoi({
				workspaceRoot: ws,
				snapshots: [{ id: mat.snapshots[0]!.id, artifactPath: mat.snapshots[0]!.artifactPath }],
				receipts: [],
			});
			assert.equal(noMeta.size, 0);

			// Cached non-integrity receipt with identical payload bytes must NOT suppress an official persisted disk integrity snapshot
			const realDbReceipts = captureReceipts({
				toolCallId: "tc-real-int",
				toolName: "katip_science_database_search",
				isError: false,
				details: {
					source: "integrity",
					results: [{ doi: "10.1000/retracted-real", status: "retracted" }],
				},
			});
			const officialMat = materializeSnapshots({
				workspaceRoot: ws,
				workspace: ws,
				documentPath: "outputs/doc.md",
				receipts: realDbReceipts,
			});
			const collidingArtifact: Artifact = {
				kind: "text",
				text: (realDbReceipts[0]!.artifact as { kind: "text"; text: string }).text,
			};
			const collidingWebReceipt = makeReceipt({
				toolCallId: "tc-web-collide",
				toolName: "fetch_content",
				url: "https://mirror.example/retracted.json",
				completenessEvidence: "getirilen tam sayfa metni (120 karakter)",
				artifact: collidingArtifact,
				raw: { source: "web" },
			});
			// Warm ARTIFACT_DIGEST_CACHE for collidingWebReceipt
			const webMat = materializeSnapshots({
				workspaceRoot: ws,
				workspace: ws,
				documentPath: "outputs/doc.md",
				receipts: [collidingWebReceipt],
			});
			assert.equal(webMat.snapshots[0]!.id, officialMat.snapshots[0]!.id);
			const warmWithOfficial = extractObservedIntegrityByDoi({
				workspaceRoot: ws,
				snapshots: officialMat.snapshots,
				receipts: [collidingWebReceipt],
			});
			const coldWithOfficial = extractObservedIntegrityByDoi({
				workspaceRoot: ws,
				snapshots: officialMat.snapshots,
				receipts: [{ ...collidingWebReceipt, artifact: { ...collidingArtifact } }],
			});
			assert.deepEqual(warmWithOfficial.get("10.1000/retracted-real"), {
				status: "retracted",
				snapshotId: officialMat.snapshots[0]!.id,
			});
			assert.deepEqual(coldWithOfficial.get("10.1000/retracted-real"), {
				status: "retracted",
				snapshotId: officialMat.snapshots[0]!.id,
			});
		} finally {
			rmSync(ws, { recursive: true, force: true });
		}
	});

	it("BUG-ENG-3: detectFullTextRecordIds matches dot-prefixed 2-letter legacy arXiv archives (e.g. 10.48550/arXiv.cs/0309136)", () => {
		const csInv = { records: [makeCanonicalRecord("R1", { arxivId: "cs/0309136", title: "Legacy CS Paper" })] } as ResearchInventory;
		assert.deepEqual(
			detectFullTextRecordIds(csInv, [makeReceipt({ url: "https://doi.org/10.48550/arXiv.cs/0309136", title: "Paper" })]),
			["R1"],
		);
		assert.deepEqual(
			detectFullTextRecordIds(csInv, [
				makeReceipt({ artifact: { kind: "text", text: "Identifier: 10.48550/arXiv.cs/0309136v2\nBody text." } }),
			]),
			["R1"],
		);
		assert.deepEqual(
			detectFullTextRecordIds(csInv, [makeReceipt({ title: "foo-bar.cs/0309136" })]),
			["R1"],
		);

		const gtInv = { records: [makeCanonicalRecord("R1", { arxivId: "gt/0309136", title: "GT Paper" })] } as ResearchInventory;
		assert.deepEqual(
			detectFullTextRecordIds(gtInv, [makeReceipt({ artifact: { kind: "text", text: "math.GT/0309136" } })]),
			["R1"],
		);

		const mathGtInv = { records: [makeCanonicalRecord("R1", { arxivId: "math.GT/0309136", title: "Math GT Paper" })] } as ResearchInventory;
		assert.deepEqual(
			detectFullTextRecordIds(mathGtInv, [makeReceipt({ artifact: { kind: "text", text: "math.GT/0309136v1" } })]),
			["R1"],
		);
	});

	it("BUG-ENG-5: readResearchEnvValue preserves exact-key precedence, blocks Object.prototype keys, and recovers after malformed .env", () => {
		const ws = makeTempDir("katip-bug-eng-5-");
		try {
			const envPath = join(ws, ".env");
			writeFileSync(envPath, "katip_dual_key=lower\nKATIP_DUAL_KEY=upper\n", "utf8");
			assert.equal(readResearchEnvValue("katip_dual_key", ws), "lower");
			assert.equal(readResearchEnvValue("KATIP_DUAL_KEY", ws), "upper");
			assert.equal(readResearchEnvValue("toString", ws), undefined);
			assert.equal(readResearchEnvValue("constructor", ws), undefined);

			// Malformed .env must not poison subsequent valid reads
			writeFileSync(envPath, 'KATIP_RECOVER="unclosed\n', "utf8");
			assert.equal(readResearchEnvValue("KATIP_RECOVER", ws), undefined);
			writeFileSync(envPath, "KATIP_RECOVER=okvalue\n", "utf8");
			assert.equal(readResearchEnvValue("KATIP_RECOVER", ws), "okvalue");

			if (process.platform !== "win32") {
				// Simulate transient unreadable file without changing mtime/size/ino
				chmodSync(envPath, 0o000);
				try {
					readResearchEnvValue("KATIP_RECOVER", ws);
				} finally {
					chmodSync(envPath, 0o600);
				}
				assert.equal(readResearchEnvValue("KATIP_RECOVER", ws), "okvalue");
			}
		} finally {
			rmSync(ws, { recursive: true, force: true });
		}
	});

	it("BUG-ENG-6: extractPaperSections handles decorated/padded headings >80 chars and spaced numbered closing headings >68 chars", () => {
		const decorated = `## Introduction ${"-".repeat(70)}\nIntro body.\n## Conclusion\nEnd.`;
		assert.deepEqual(extractPaperSections(decorated, undefined, ["introduction", "conclusion"]), {
			requested: ["introduction", "conclusion"],
			selected: { introduction: "Intro body.", conclusion: "End." },
			missing: [],
		});

		const padded = `## 1.2.3 ${" ".repeat(65)} Methodology\nMethod body.\n## Results\nRes body.`;
		assert.deepEqual(extractPaperSections(padded, undefined, ["methodology", "results"]), {
			requested: ["methodology", "results"],
			selected: { methodology: "Method body.", results: "Res body." },
			missing: [],
		});

		const numberedClose = `## Results\nResult line 1.\n12.    A${"b".repeat(60)}:\nShould NOT leak.`;
		assert.deepEqual(extractPaperSections(numberedClose, undefined, ["results"]).selected, {
			results: "Result line 1.",
		});

		const numberedWideClose = `## Results\nResult line 1.\n1.${" ".repeat(25)}A${"b".repeat(55)}:\nShould NOT leak.`;
		assert.deepEqual(extractPaperSections(numberedWideClose, undefined, ["results"]).selected, {
			results: "Result line 1.",
		});

		const plainClose = `Results\nResult line 1.\nDiscussion ${"=".repeat(72)}\nDiscussion leaked!`;
		assert.deepEqual(extractPaperSections(plainClose, undefined, ["results"]).selected, {
			results: "Result line 1.",
		});
	});

	it("BUG-ENG-7: hasHeaderPmidFallback matches NBSP/Unicode whitespace and rejects ASCII control chars", () => {
		const inv = { records: [makeCanonicalRecord("R1", { pmid: "12345-a" })] } as ResearchInventory;
		assert.deepEqual(
			detectFullTextRecordIds(inv, [makeReceipt({ artifact: { kind: "text", text: "PMID:\u00a012345-a\nBody" } })]),
			["R1"],
		);
		assert.deepEqual(
			detectFullTextRecordIds(inv, [makeReceipt({ artifact: { kind: "text", text: "PMID\u2009:\u00a012345-a\nBody" } })]),
			["R1"],
		);
		assert.deepEqual(
			detectFullTextRecordIds(inv, [makeReceipt({ artifact: { kind: "text", text: "PMID:\x0012345-a\nBody" } })]),
			[],
		);
	});

	it("BUG-ENG-8: quickscan publish and chunk document reject existing escaping symlinks with E_WORKSPACE_ESCAPE", (t) => {
		const outsideDir = makeTempDir("katip-bug-eng-8-out-");
		const ws = makeTempDir("katip-bug-eng-8-ws-");
		try {
			const outsideFile = join(outsideDir, "secret.txt");
			writeFileSync(outsideFile, "do-not-touch", "utf8");
			mkdirSync(join(ws, "outputs", ".drafts", "demo-chunks"), { recursive: true });
			const chunkLink = join(ws, "outputs", ".drafts", "demo-chunks", "chunk-001.txt");
			if (!tryCreateFileSymlink(outsideFile, chunkLink)) {
				t.skip("symlink creation requires elevated privilege on this Windows host");
				return;
			}
			const srcDoc = join(ws, "outputs", "input.txt");
			writeFileSync(srcDoc, "Some content to chunk cleanly into chunk-001.", "utf8");
			const chunkRes = handleChunkDocument({ workspaceRoot: ws, slug: "demo", sourcePath: "outputs/input.txt" });
			assert.equal(chunkRes.ok, false);
			assert.match(chunkRes.text, /E_WORKSPACE_ESCAPE|sembolik/i);

			// Quickscan publish with overwrite: true hitting escaping symlink
			const invPath = join(ws, "outputs", ".drafts", "demo-inventory.json");
			const inv: ResearchInventory = {
				schemaVersion: 1,
				slug: "demo",
				topic: "Demo Topic",
				createdAt: "2026-01-01T00:00:00.000Z",
				updatedAt: "2026-01-01T00:00:00.000Z",
				queries: { englishQuery: "demo", turkishDirect: "demo", turkishSynonym: null, extraEnglishQueries: [] },
				channelStats: [{ channel: "openalex", status: "ok", returned: 1, detail: "" }],
				queryLog: [],
				rawCount: 1,
				duplicates: 0,
				records: [makeCanonicalRecord("R1", { doi: "10.1000/demo", title: "Demo Paper on Testing" })],
			} as unknown as ResearchInventory;
			writeFileSync(invPath, JSON.stringify(inv), "utf8");
			const quickLink = join(ws, "outputs", "demo-hizli.md");
			symlinkSync(outsideFile, quickLink, "file");
			const qsRes = handleQuickScanPublish({
				workspaceRoot: ws,
				workspace: ws,
				slug: "demo",
				overwrite: true,
				judgment: {
					schemaVersion: 1,
					title: "Demo Quick Scan",
					question: "Does symlink escape get blocked?",
					unscoredPolicy: "exclude_below_threshold",
					scores: [{ recordId: "R1", relevance: 90, reason: "Directly relevant test record." }],
					summaries: [{ recordId: "R1", readingDepth: "abstract_only", summary: "Abstract-only finding from test record." }],
					takeaways: [{ text: "Single finding from R1.", recordIds: ["R1"], singleSource: true }],
					limitations: ["Single test source."],
					readFullTextIds: [],
				},
			});
			assert.equal(qsRes.ok, false);
			assert.match(qsRes.text, /E_WORKSPACE_ESCAPE|sembolik/i);
			assert.equal(readFileSync(outsideFile, "utf8"), "do-not-touch");
		} finally {
			rmSync(ws, { recursive: true, force: true });
			rmSync(outsideDir, { recursive: true, force: true });
		}
	});

	it("BUG-ENG-9: hydratePreprintAndAuthorMetadata returns fresh shallow copy and detects null/undefined, non-boolean isPreprint, and prototype ORCID", () => {
		const base = makeCanonicalRecord("R1", { doi: "10.1000/abc" });
		const [h1] = hydratePreprintAndAuthorMetadata([base]);
		assert.ok(h1);

		// Shallow copy on cache hit
		const [h2] = hydratePreprintAndAuthorMetadata([h1]);
		assert.notEqual(h2, h1);
		assert.deepEqual(h2, h1);

		// preprintOfDoi null -> undefined
		const m1 = hydratePreprintAndAuthorMetadata([base])[0]! as unknown as Record<string, unknown>;
		m1.preprintOfDoi = undefined;
		assert.equal(hydratePreprintAndAuthorMetadata([m1 as unknown as CanonicalRecord])[0]!.preprintOfDoi, null);

		// isPreprint false -> 1 / undefined
		const m2 = hydratePreprintAndAuthorMetadata([base])[0]! as unknown as Record<string, unknown>;
		m2.isPreprint = 1;
		assert.strictEqual(hydratePreprintAndAuthorMetadata([m2 as unknown as CanonicalRecord])[0]!.isPreprint, true);
		const m2b = hydratePreprintAndAuthorMetadata([base])[0]! as unknown as Record<string, unknown>;
		m2b.isPreprint = undefined;
		assert.strictEqual(hydratePreprintAndAuthorMetadata([m2b as unknown as CanonicalRecord])[0]!.isPreprint, false);

		// authorProfiles[0].orcid absent -> null
		const m3 = hydratePreprintAndAuthorMetadata([base])[0]! as unknown as { authorProfiles: Array<Record<string, unknown>> };
		m3.authorProfiles[0]!.orcid = null;
		const r3 = hydratePreprintAndAuthorMetadata([m3 as unknown as CanonicalRecord])[0]! as unknown as { authorProfiles: Array<Record<string, unknown>> };
		assert.equal("orcid" in r3.authorProfiles[0]!, false);

		// Inherited prototype ORCID on authorProfiles[0]
		const m4 = hydratePreprintAndAuthorMetadata([base])[0]! as unknown as { authorProfiles: Array<Record<string, unknown>> };
		const protoProfile = Object.create({ ORCID: "0000-0002-1825-0097" }) as Record<string, unknown>;
		protoProfile.canonicalName = "Alice Smith";
		protoProfile.aliases = [];
		m4.authorProfiles = [protoProfile];
		const r4 = hydratePreprintAndAuthorMetadata([m4 as unknown as CanonicalRecord])[0]! as unknown as { authorProfiles: Array<Record<string, unknown>> };
		assert.equal(r4.authorProfiles[0]!.orcid, "0000-0002-1825-0097");
	});

	it("BUG-ENG-10: research-workflow and alpha clear memoized import promises on rejection and guard session_shutdown", () => {
		const wfSrc = readFileSync(join(process.cwd(), "extensions/research-tools/engine/research-workflow.ts"), "utf8");
		assert.match(wfSrc, /workflowResourcesModPromise\s*\?\?=\s*import\("pi-subagents\/workflow-resources"\)\.catch\(/);
		assert.match(wfSrc, /workflowResourcesModPromise\s*=\s*undefined;/);

		const alphaSrc = readFileSync(join(process.cwd(), "extensions/research-tools/providers/alpha.ts"), "utf8");
		assert.match(alphaSrc, /alphaLibPromise\s*\?\?=\s*import\("@companion-ai\/alpha-hub\/lib"\)\.catch\(/);
		assert.match(alphaSrc, /alphaLibPromise\s*=\s*undefined;/);
		assert.match(alphaSrc, /session_shutdown[\s\S]*?try\s*\{[\s\S]*?await pending;[\s\S]*?\}\s*catch\s*\{/);
	});

	it("BUG-ENG-11: batch-discovery-ranker cacheKey does not collide on NUL or SOH bytes", () => {
		const rec = { recordId: "R1", title: "okullarda", abstract: "", sources: ["openalex"] };
		const s1 = scoreRecordRelevance(rec, { topic: "deep\0okul", turkishDirect: "test", englishQuery: "deep" });
		const s2 = scoreRecordRelevance(rec, { topic: "deep", turkishDirect: "okul\0test", englishQuery: "deep" });
		assert.notEqual(s1, s2);
		assert.ok(s1 < 0 && s2 > 0);

		const rec2 = { recordId: "R2", title: "alpha beta gamma", abstract: "", sources: ["openalex"] };
		const sa = scoreRecordRelevance(rec2, { extraEnglishQueries: ["alpha", "beta"] });
		const sb = scoreRecordRelevance(rec2, { extraEnglishQueries: ["alpha\x01beta"] });
		assert.equal(sa, 22.5);
		assert.equal(sb, 25.5);
	});

	it("BUG-ENG-12: dedupeScrapeRecords refreshes byTitle mapping on DOI re-merge even when target title/author/year are unchanged", () => {
		const rows = [
			makeScrapeRecord({ doi: "10.1000/one", title: "Quantum Error Correction", authors: ["Alice Smith"], year: 2022, sources: ["s1"] }),
			makeScrapeRecord({ doi: "10.1000/two", title: "Quantum Error Correction", authors: ["Alice Smith"], year: 2022, sources: ["s2"] }),
			makeScrapeRecord({ doi: "10.1000/one", title: "Different Variant Title", authors: ["Alice Smith"], year: 2022, sources: ["s3"] }),
			makeScrapeRecord({ doi: null, title: "Quantum Error Correction", authors: ["Alice Smith"], year: 2022, sources: ["s4"] }),
		];
		const deduped = dedupeScrapeRecords(rows);
		assert.equal(deduped.length, 2);
		assert.deepEqual(deduped[0]!.sources, ["s1", "s3", "s4"]);
		assert.deepEqual(deduped[1]!.sources, ["s2"]);
	});

	it("BUG-ENG-13: quickscan Tier 72/70 preserves first-matching-line precedence and U+017F (long s) word boundary", () => {
		const inv = {
			records: [
				makeCanonicalRecord("R1", { title: "Deep Learning Methods for Medical Imaging" }),
				makeCanonicalRecord("R2", { title: "Deep Learning Methods for Medical Imaging Analysis" }),
			],
		} as ResearchInventory;
		const receipt = makeReceipt({
			title: "document.pdf",
			artifact: {
				kind: "text",
				text: "Deep Learning Methods for Medical Imaging Analysis\nDeep Learning Methods for Medical Imaging\nIntroduction...",
			},
		});
		assert.deepEqual(detectFullTextRecordIds(inv, [receipt]), ["R2"]);

		const longSInv = {
			records: [
				makeCanonicalRecord("R1", { pmcid: "PMC123456" }),
				makeCanonicalRecord("R2", { pmid: "12345-x" }),
				makeCanonicalRecord("R3", { pmid: "987654" }),
			],
		} as ResearchInventory;
		assert.deepEqual(
			detectFullTextRecordIds(longSInv, [
				makeReceipt({ title: "\u017fPMC123456" }),
				makeReceipt({ artifact: { kind: "text", text: "\u017fpmid:12345-x" } }),
				makeReceipt({ artifact: { kind: "text", text: "\u017fpmid:987654" } }),
			]),
			[],
		);
	});

	it("BUG-ENG-14: ARTIFACT_DIGEST_CACHE invalidates when extra own properties are added to an Artifact or its entries", () => {
		const ws = makeTempDir("katip-bug-eng-14-");
		try {
			mkdirSync(join(ws, "outputs"), { recursive: true });
			writeFileSync(join(ws, "outputs", "doc.md"), "# Doc\n", "utf8");

			const art = { kind: "text" as const, text: "same text" } as Artifact & { extraProp?: string };
			const rcpt = makeReceipt({ artifact: art });
			const before = materializeSnapshots({ workspaceRoot: ws, workspace: ws, documentPath: "outputs/doc.md", receipts: [rcpt] });
			art.extraProp = "mutated!";
			const after = materializeSnapshots({ workspaceRoot: ws, workspace: ws, documentPath: "outputs/doc.md", receipts: [rcpt] });
			assert.notEqual(after.snapshots[0]!.contentHash, before.snapshots[0]!.contentHash);
			assert.notEqual(after.snapshots[0]!.id, before.snapshots[0]!.id);

			const pageEntry = { page: 1, text: "p1" } as { page: number; text: string; note?: string };
			const pagesArt: Artifact = { kind: "pages", pages: [pageEntry] };
			const pRcpt = makeReceipt({ artifact: pagesArt });
			const pBefore = materializeSnapshots({ workspaceRoot: ws, workspace: ws, documentPath: "outputs/doc.md", receipts: [pRcpt] });
			pageEntry.note = "extra";
			const pAfter = materializeSnapshots({ workspaceRoot: ws, workspace: ws, documentPath: "outputs/doc.md", receipts: [pRcpt] });
			assert.notEqual(pAfter.snapshots[0]!.contentHash, pBefore.snapshots[0]!.contentHash);
		} finally {
			rmSync(ws, { recursive: true, force: true });
		}
	});

	it("BUG-ENG-15: WorkspaceReceiptStore emits valid JSONL for undefined artifact and flushes prior valid lines on mid-batch throw", () => {
		const ws1 = makeTempDir("katip-bug-eng-15a-");
		const ws2 = makeTempDir("katip-bug-eng-15b-");
		try {
			const store1 = new WorkspaceReceiptStore();
			const undefReceipt = { ...makeReceipt({ toolCallId: "tc-undef" }), artifact: undefined as unknown as Artifact };
			store1.addReceipts(ws1, [undefReceipt]);
			const line = readFileSync(join(ws1, "outputs/.drafts/.katip-receipts.jsonl"), "utf8").trim();
			const parsed = JSON.parse(line) as { hash: string; receipt: Record<string, unknown> };
			assert.equal("artifact" in parsed.receipt, false);

			const store2 = new WorkspaceReceiptStore();
			const validReceipt = makeReceipt({ toolCallId: "tc-ok", artifact: { kind: "text", text: "ok" } });
			const circular: Record<string, unknown> = { kind: "text", text: "bad" };
			circular.self = circular;
			const badReceipt = makeReceipt({ toolCallId: "tc-bad", artifact: circular as unknown as Artifact });
			assert.throws(() => store2.addReceipts(ws2, [validReceipt, badReceipt]));
			const logPath = join(ws2, "outputs/.drafts/.katip-receipts.jsonl");
			assert.equal(existsSync(logPath), true);
			const persisted = readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { receipt: CapturedReceipt });
			assert.equal(persisted.length, 1);
			assert.equal(persisted[0]!.receipt.toolCallId, "tc-ok");
			assert.equal(store2.getReceipts(ws2).length, 1);
		} finally {
			rmSync(ws1, { recursive: true, force: true });
			rmSync(ws2, { recursive: true, force: true });
		}
	});

	it("BUG-ENG-17: docxText handles EOCD signature in ZIP comment, truncated buffers, and out-of-range numeric XML entities", () => {
		const fakeSigComment = Buffer.from([0x50, 0x4b, 0x05, 0x06, 0x01, 0x02]);
		const commentZip = buildMiniZip("word/document.xml", Buffer.from("<w:p><w:t>Real text</w:t></w:p>", "utf8"), {
			deflate: true,
			comment: fakeSigComment,
		});
		assert.equal(docxText(commentZip), "Real text");

		const truncated = Buffer.from([0x50, 0x4b, 0x05, 0x06, 0x00, 0x01]);
		assert.equal(docxText(truncated), undefined);

		const badEntityZip = buildMiniZip(
			"word/document.xml",
			Buffer.from("<w:p><w:t>Ok &#65; &#x110000; &#99999999; &#x1F600;</w:t></w:p>", "utf8"),
		);
		assert.equal(docxText(badEntityZip), "Ok A &#x110000; &#99999999; 😀");
	});
});
