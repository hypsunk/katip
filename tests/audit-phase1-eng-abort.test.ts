import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { isScidbInfraBlocked, resetScidbInfraBlockForTests } from "../extensions/research-tools/databases/science-database-scidb.js";
import type { ScienceDatabaseSearchParams } from "../extensions/research-tools/databases/science-databases.js";
import { fillMissingPubmedAbstracts, type ReconcileRecord } from "../extensions/research-tools/engine/batch-reconcile-abstracts.js";
import { reconcileWaveA, reconcileWaveB } from "../extensions/research-tools/engine/batch-reconcile-access.js";
import { resolveArxivIdsFromRecords, resolveMissingDoisByCitation } from "../extensions/research-tools/engine/batch-reconcile-citation.js";
import { runBatchedDoiHydration, resolveMissingDoisParallel } from "../extensions/research-tools/engine/batch-scrape-matrix.js";
import { runBatchScrape } from "../extensions/research-tools/engine/batch-scrape.js";
import type { QueryLogEntry, ScrapeProvenanceRow, ScrapeRecord } from "../scripts/lib/research/index.mjs";

function makeCanonical(overrides: Partial<ReconcileRecord> & { recordId: string; title: string }): ReconcileRecord {
	const doi = overrides.doi ?? null;
	return {
		authors: ["Smith, J."],
		year: 2024,
		venue: "Test Journal",
		abstract: null,
		citationCount: 0,
		doi,
		arxivId: null,
		pmid: null,
		pmcid: null,
		url: doi ? `https://doi.org/${doi}` : null,
		doiUrl: doi ? `https://doi.org/${doi}` : null,
		openAccessPdf: null,
		scidbPdf: null,
		scidbUrl: null,
		scidbStatus: "n/a",
		arxivDoiStatus: "n/a",
		unpaywallStatus: "n/a",
		doiResolution: doi ? "existing" : "unresolved",
		integrity: "unknown",
		integrityNotices: [],
		sources: ["pubmed"],
		effectiveIndexes: ["pubmed"],
		preprintOfDoi: null,
		publishedVersionDoi: null,
		...overrides,
	};
}

function makeScrapeRecord(overrides: Partial<ScrapeRecord> & { title: string }): ScrapeRecord {
	return {
		authors: ["Smith, J."],
		year: 2024,
		venue: "Test Journal",
		doi: null,
		doiUrl: null,
		arxivId: null,
		pmid: null,
		pmcid: null,
		url: null,
		publisherUrl: null,
		pdfUrls: [],
		repositoryUrls: [],
		abstract: null,
		language: "EN",
		sources: ["openalex"],
		fullTextUrls: [],
		...overrides,
	};
}

function makeWorkspace(prefix: string): string {
	const root = mkdtempSync(join(tmpdir(), prefix));
	mkdirSync(join(root, "outputs"), { recursive: true });
	return root;
}

describe("ENG-03: reconcile abort signal propagation and no abort swallowing", () => {
	it("passes signal to all outbound searchFn/integrityCheckFn calls and rethrows on abort", async () => {
		// 1. fillMissingPubmedAbstracts (pubmed)
		{
			const ac = new AbortController();
			const receipts: unknown[] = [];
			const queryLog: QueryLogEntry[] = [];
			const rec = makeCanonical({ recordId: "P1", title: "PubMed abstract target study", pmid: "12345678", abstract: null });
			let seenSignal: AbortSignal | undefined;
			await assert.rejects(
				fillMissingPubmedAbstracts({
					records: [rec],
					signal: ac.signal,
					queryLog,
					logReceipt: (e) => receipts.push(e),
					searchFn: async (params) => {
						seenSignal = params.signal;
						ac.abort();
						throw new Error("network down");
					},
				}),
				/iptal/u,
			);
			assert.equal(seenSignal, ac.signal);
			assert.equal(receipts.length, 0);
			assert.equal(queryLog.length, 0);
			assert.notEqual(rec.abstractEnriched, true);
		}

		// 2a. reconcileWaveA (arxiv)
		{
			const ac = new AbortController();
			const receipts: unknown[] = [];
			const queryLog: QueryLogEntry[] = [];
			const rec = makeCanonical({ recordId: "A1", title: "Wave A abort test", doi: "10.1000/wavea.1", integrity: "clean" });
			let seenArxivSignal: AbortSignal | undefined;
			await assert.rejects(
				reconcileWaveA({
					records: [rec],
					attemptedArxivIds: new Set(),
					queryLog,
					signal: ac.signal,
					logReceipt: (e) => receipts.push(e),
					searchFn: async (params) => {
						seenArxivSignal = params.signal;
						ac.abort();
						throw new Error("aborted mid-arxiv");
					},
				}),
				/iptal/u,
			);
			assert.equal(seenArxivSignal, ac.signal);
			assert.equal(rec.arxivDoiStatus, "n/a");
			assert.equal(receipts.length, 0);
			assert.equal(queryLog.length, 0);
		}

		// 2b. reconcileWaveA (integrityCheckFn)
		{
			const ac = new AbortController();
			const receipts: unknown[] = [];
			const queryLog: QueryLogEntry[] = [];
			const rec = makeCanonical({ recordId: "A2", title: "Wave A integrityCheckFn abort test", doi: "10.1000/wavea.2", arxivDoiStatus: "not_found" });
			let seenIntegrityFnSignal: AbortSignal | undefined;
			await assert.rejects(
				reconcileWaveA({
					records: [rec],
					attemptedArxivIds: new Set(),
					queryLog,
					signal: ac.signal,
					logReceipt: (e) => receipts.push(e),
					searchFn: async () => ({ results: [] }),
					integrityCheckFn: async (params) => {
						seenIntegrityFnSignal = params.signal;
						throw new DOMException("Aborted", "AbortError");
					},
				}),
				/iptal/u,
			);
			assert.equal(seenIntegrityFnSignal, ac.signal);
			assert.equal(receipts.length, 0);
			assert.equal(queryLog.length, 0);
		}

		// 3. reconcileWaveA fallback searchFn(source: "integrity")
		{
			const ac = new AbortController();
			const receipts: unknown[] = [];
			const queryLog: QueryLogEntry[] = [];
			const rec = makeCanonical({ recordId: "I1", title: "Integrity fallback abort", doi: "10.1000/int.1", arxivDoiStatus: "not_found" });
			let seenIntegritySignal: AbortSignal | undefined;
			await assert.rejects(
				reconcileWaveA({
					records: [rec],
					attemptedArxivIds: new Set(),
					queryLog,
					signal: ac.signal,
					logReceipt: (e) => receipts.push(e),
					searchFn: async (params) => {
						if (params.source === "integrity") {
							seenIntegritySignal = params.signal;
							ac.abort();
							throw new Error("aborted mid-integrity");
						}
						return { results: [] };
					},
				}),
				/iptal/u,
			);
			assert.equal(seenIntegritySignal, ac.signal);
			assert.equal(receipts.length, 0);
			assert.equal(queryLog.length, 0);
		}

		// 4. reconcileWaveB (unpaywall)
		{
			const ac = new AbortController();
			const receipts: unknown[] = [];
			const queryLog: QueryLogEntry[] = [];
			const rec = makeCanonical({ recordId: "U1", title: "Unpaywall abort test", doi: "10.1000/uw.1" });
			let seenSignal: AbortSignal | undefined;
			await assert.rejects(
				reconcileWaveB({
					records: [rec],
					skipSciDb: true,
					unpaywallEmail: "test@example.org",
					queryLog,
					signal: ac.signal,
					logReceipt: (e) => receipts.push(e),
					searchFn: async (params) => {
						seenSignal = params.signal;
						ac.abort();
						throw new Error("aborted mid-unpaywall");
					},
				}),
				/iptal/u,
			);
			assert.equal(seenSignal, ac.signal);
			assert.equal(rec.unpaywallStatus, "n/a");
			assert.equal(receipts.length, 0);
			assert.equal(queryLog.length, 0);
		}

		// 5. resolveMissingDoisByCitation (crossref abort)
		{
			const ac = new AbortController();
			const receipts: unknown[] = [];
			const queryLog: QueryLogEntry[] = [];
			const rec = makeCanonical({ recordId: "C1", title: "Crossref abort propagation test paper", doi: null, doiResolution: undefined });
			let seenCrossref: AbortSignal | undefined;
			await assert.rejects(
				resolveMissingDoisByCitation({
					records: [rec],
					totalMissing: 1,
					queryLog,
					signal: ac.signal,
					logReceipt: (e) => receipts.push(e),
					searchFn: async (params) => {
						seenCrossref = params.signal;
						ac.abort();
						throw new Error("aborted mid-crossref");
					},
				}),
				/iptal/u,
			);
			assert.equal(seenCrossref, ac.signal);
			assert.equal(rec.citationAttempted, undefined);
			assert.equal(rec.doiResolution, undefined);
			assert.equal(receipts.length, 0);
			assert.equal(queryLog.length, 0);
		}

		// 6. resolveMissingDoisByCitation (openalex abort does NOT set unresolved or citationAttempted=true)
		{
			const ac = new AbortController();
			const receipts: unknown[] = [];
			const queryLog: QueryLogEntry[] = [];
			const rec = makeCanonical({ recordId: "C2", title: "OpenAlex abort propagation test paper", doi: null, doiResolution: undefined });
			const seen: Record<string, AbortSignal | undefined> = {};
			await assert.rejects(
				resolveMissingDoisByCitation({
					records: [rec],
					totalMissing: 1,
					queryLog,
					signal: ac.signal,
					logReceipt: (e) => receipts.push(e),
					searchFn: async (params) => {
						seen[params.source] = params.signal;
						if (params.source === "crossref") return { results: [] };
						ac.abort();
						throw new DOMException("Aborted", "AbortError");
					},
				}),
				/iptal/u,
			);
			assert.equal(seen.crossref, ac.signal);
			assert.equal(seen.openalex, ac.signal);
			assert.equal(rec.citationAttempted, undefined, "citationAttempted must not be set on abort");
			assert.equal(rec.doiResolution, undefined, "doiResolution must not become unresolved on abort");
			assert.equal(queryLog.some((q) => q.status === "error"), false);
			assert.equal(receipts.some((r) => (r as { status?: string }).status === "error"), false);
		}

		// 7. resolveMissingDoisByCitation (openalex resolves AFTER abort -> still must NOT set unresolved/citationAttempted)
		{
			const ac = new AbortController();
			const rec = makeCanonical({ recordId: "C3", title: "OpenAlex late resolve after abort paper", doi: null, doiResolution: undefined });
			await assert.rejects(
				resolveMissingDoisByCitation({
					records: [rec],
					totalMissing: 1,
					queryLog: [],
					signal: ac.signal,
					logReceipt: () => undefined,
					searchFn: async (params) => {
						if (params.source === "crossref") return { results: [] };
						ac.abort();
						return { results: [] };
					},
				}),
				/iptal/u,
			);
			assert.equal(rec.citationAttempted, undefined);
			assert.equal(rec.doiResolution, undefined);
		}

		// 8. resolveArxivIdsFromRecords (arxiv batch)
		{
			const ac = new AbortController();
			const receipts: unknown[] = [];
			const queryLog: QueryLogEntry[] = [];
			const rec = makeCanonical({ recordId: "AX1", title: "arXiv ID batch abort paper", doi: null, arxivId: "2401.12345" });
			let seenSignal: AbortSignal | undefined;
			await assert.rejects(
				resolveArxivIdsFromRecords({
					candidates: [rec],
					totalWork: 1,
					queryLog,
					signal: ac.signal,
					logReceipt: (e) => receipts.push(e),
					searchFn: async (params) => {
						seenSignal = params.signal;
						ac.abort();
						throw new Error("aborted mid-arxiv-batch");
					},
				}),
				/iptal/u,
			);
			assert.equal(seenSignal, ac.signal);
			assert.equal(rec.arxivDoiStatus, "n/a");
			assert.equal(receipts.length, 0);
			assert.equal(queryLog.length, 0);
		}
	});

	it("still swallows non-abort errors and marks citationAttempted=true as before", async () => {
		const rec = makeCanonical({ recordId: "N1", title: "Non abort error regression test", doi: null, doiResolution: undefined });
		const res = await resolveMissingDoisByCitation({
			records: [rec],
			totalMissing: 1,
			queryLog: [],
			signal: new AbortController().signal,
			logReceipt: () => undefined,
			searchFn: async (params) => {
				if (params.source === "crossref") return { results: [] };
				throw new Error("HTTP 500 Internal Server Error");
			},
		});
		assert.equal(res.crossrefTried, 1);
		assert.equal(rec.doiResolution, "unresolved");
		assert.equal(rec.citationAttempted, true);
	});
});

describe("ENG-04: batch-scrape-matrix and batch-scrape abort handling", () => {
	it("resolveMissingDoisParallel rethrows on abort without logging error provenance", async () => {
		// arXiv branch
		{
			const ac = new AbortController();
			const provenanceRows: ScrapeProvenanceRow[] = [];
			await assert.rejects(
				resolveMissingDoisParallel({
					records: [makeScrapeRecord({ title: "arXiv scrape abort target", arxivId: "2401.55555" })],
					extractRecord: (raw) => raw as ScrapeRecord,
					mergeInto: () => undefined,
					provenanceRows,
					attemptedArxivIds: new Set(),
					signal: ac.signal,
					searchFn: async (params) => {
						assert.equal(params.signal, ac.signal);
						ac.abort();
						throw new DOMException("Aborted", "AbortError");
					},
				}),
				/iptal/u,
			);
			assert.equal(provenanceRows.filter((r) => r.status === "error").length, 0);
		}

		// openalex/crossref branch
		{
			const ac = new AbortController();
			const provenanceRows: ScrapeProvenanceRow[] = [];
			await assert.rejects(
				resolveMissingDoisParallel({
					records: [makeScrapeRecord({ title: "OpenAlex scrape abort target" })],
					extractRecord: (raw) => raw as ScrapeRecord,
					mergeInto: () => undefined,
					provenanceRows,
					attemptedArxivIds: new Set(),
					signal: ac.signal,
					searchFn: async (params) => {
						assert.equal(params.signal, ac.signal);
						ac.abort();
						throw new Error("aborted mid-oa");
					},
				}),
				/iptal/u,
			);
			assert.equal(provenanceRows.filter((r) => r.status === "error").length, 0);
		}

		// runBatchedDoiHydration rethrows on AbortError without resolving a provenance row
		{
			const empty = async () => new Map<string, Record<string, unknown>>();
			await assert.rejects(
				runBatchedDoiHydration({
					dois: ["10.1000/abort.1"],
					batchHydrators: {
						openalex: async () => {
							throw new DOMException("Aborted", "AbortError");
						},
						semanticscholar: empty,
						pubmed: empty,
						europepmc: empty,
						crossref: empty,
						datacite: empty,
					},
				}),
				(err: unknown) => err instanceof Error && err.name === "AbortError",
			);
		}
	});

	it("runBatchScrape leaves SciDB breaker untouched on abort and skips writeScrapeBundle / upsertRecordsToLibrary", async () => {
		resetScidbInfraBlockForTests();
		const ws = makeWorkspace("katip-eng04-scidb-");
		try {
			const ac = new AbortController();
			let scidbCalls = 0;
			const searchFn = async (params: ScienceDatabaseSearchParams) => {
				if (params.source === "openalex" && !params.query.startsWith("openalex_get_work:")) {
					return { results: [{ title: "SciDB abort paper", doi: "10.1000/scidb.abort1", authors: ["Doe, J."], year: 2024 }] };
				}
				if (params.source === "scidb") {
					scidbCalls += 1;
					ac.abort();
					throw Object.assign(new Error("DDoS-Guard blocked"), { name: "SciDbBlockedError", allMirrorsExhausted: true, infraBlocked: true });
				}
				return { results: [] };
			};
			await assert.rejects(
				runBatchScrape(
					{
						workspace: ws,
						slug: "scidb-abort",
						turkishDirect: "scidb iptal testi",
						englishDirect: "scidb abort test",
						skipSciDb: false,
						channels: ["openalex"],
						saveToLibrary: true,
					},
					{ searchFn, signal: ac.signal, unpaywallEmail: "test@example.org" },
				),
				/iptal/u,
			);
			assert.equal(scidbCalls, 1);
			assert.equal(isScidbInfraBlocked(), false, "SciDB global breaker must not trip on abort");
			assert.deepEqual(
				readdirSync(join(ws, "outputs")).filter((name) => name !== ".drafts"),
				[],
				"no bundle or library outputs should be written after abort",
			);
			assert.equal(existsSync(join(ws, "outputs", ".library", "references.json")), false);
		} finally {
			resetScidbInfraBlockForTests();
			rmSync(ws, { recursive: true, force: true });
		}
	});

	it("runBatchScrape does not call writeScrapeBundle or upsertRecordsToLibrary when aborted before render/persist", async () => {
		const ws = makeWorkspace("katip-eng04-persist-");
		try {
			const ac = new AbortController();
			const progress = {
				update: () => undefined,
				setStage: (stageId: string) => {
					if (stageId === "render") ac.abort();
				},
			};
			await assert.rejects(
				runBatchScrape(
					{
						workspace: ws,
						slug: "persist-abort",
						turkishDirect: "kaydetme iptal testi",
						englishDirect: "persist abort test",
						skipSciDb: true,
						channels: ["openalex"],
						saveToLibrary: true,
					},
					{
						signal: ac.signal,
						unpaywallEmail: null,
						progress: progress as never,
						searchFn: async () => ({
							results: [{ title: "Persist abort paper", doi: "10.1000/persist.1", authors: ["Doe, J."], year: 2024 }],
						}),
					},
				),
				/iptal/u,
			);
			assert.deepEqual(
				readdirSync(join(ws, "outputs")).filter((name) => name !== ".drafts"),
				[],
				"writeScrapeBundle and upsertRecordsToLibrary must not run after abort",
			);
			assert.equal(existsSync(join(ws, "outputs", ".library", "references.json")), false);
		} finally {
			rmSync(ws, { recursive: true, force: true });
		}
	});
});
