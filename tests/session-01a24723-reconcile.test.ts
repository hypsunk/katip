import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import type { Tool } from "@earendil-works/pi-ai";

import {
	INVENTORY_SCHEMA_VERSION,
	extractCanonicalRow,
	type CanonicalRecord,
	type ChannelStat,
	type QueryLogEntry,
	type ResearchInventory,
} from "../scripts/lib/research/index.mjs";
import {
	isScidbInfraBlocked,
	resetScidbInfraBlockForTests,
} from "../extensions/research-tools/databases/science-database-scidb.js";
import {
	OPENALEX_BATCH_SELECT_FIELDS,
	fetchOpenAlexWorksByDois,
	summarizeAccessChannelStats,
	updateReconcileChannelStats,
	type ReconcileRecord,
} from "../extensions/research-tools/engine/batch-reconcile-abstracts.js";
import {
	reconcileWaveA,
	reconcileWaveB,
} from "../extensions/research-tools/engine/batch-reconcile-access.js";
import {
	firstAuthorForLookup,
	resolveMissingDoisByCitation,
} from "../extensions/research-tools/engine/batch-reconcile-citation.js";
import {
	registerBatchReconcileTool,
	resolveFullTextAccess,
	runBatchReconcile,
} from "../extensions/research-tools/engine/batch-reconcile.js";

// Breaker/infra-block assertions here model the HTTP transport; the browser
// fallback is on by default and intentionally ignores persisted HTTP cooldowns.
process.env.KATIP_SCIDB_BROWSER = "0";

function makeTempWorkspace(): string {
	return mkdtempSync(join(tmpdir(), "katip-01a24723-rec-"));
}

function makeRecord(overrides: Partial<CanonicalRecord> & { title: string }): CanonicalRecord {
	const base = extractCanonicalRow(
		{ title: overrides.title, doi: overrides.doi ?? undefined, year: overrides.year ?? 2025, authors: overrides.authors ?? [] },
		overrides.sources?.[0] ?? "openalex",
	);
	return { ...base, ...overrides };
}

function writeInventory(workspace: string, slug: string, records: CanonicalRecord[], channelStats: ChannelStat[] = []): void {
	const drafts = join(workspace, "outputs", ".drafts");
	mkdirSync(drafts, { recursive: true });
	const now = new Date().toISOString();
	const inv: ResearchInventory = {
		schemaVersion: INVENTORY_SCHEMA_VERSION,
		slug,
		topic: slug,
		createdAt: now,
		updatedAt: now,
		queries: { englishQuery: "osteoporosis 2027", turkishDirect: "kemik erimesi", turkishSynonym: null, extraEnglishQueries: [] },
		channelStats,
		queryLog: [],
		rawCount: records.length,
		duplicates: 0,
		records,
	};
	writeFileSync(join(drafts, `${slug}-inventory.json`), JSON.stringify(inv, null, 2), "utf8");
}

describe("session 01a24723 reconcile engine regressions (ISS-01,02,03,05,06,10,14,15)", () => {
	beforeEach(() => resetScidbInfraBlockForTests());
	afterEach(() => resetScidbInfraBlockForTests());

	it("ISS-01: uses cold timeout only for first attempt, trips on 1 cold timeout or 2 warm timeouts, and logs final timeout at stage boundary", async () => {
		// Cold timeout: DOI #1 gets cold timeout (120ms) and immediately trips circuit breaker (1 cold strike).
		const coldRecs = [1, 2, 3, 4, 5].map((n) => makeRecord({ recordId: `S${n}`, title: `Paywalled ${n}`, doi: `10.1000/scidb.${n}` }));
		const coldAbortReasons: string[] = [];
		const coldSummary = await reconcileWaveB({
			records: coldRecs,
			unpaywallEmail: "",
			scidbBudgetMs: 500,
			scidbColdFirstDoiTimeoutMs: 120,
			scidbPerDoiTimeoutMs: 40,
			queryLog: [],
			logReceipt: () => undefined,
			searchFn: async (params) => {
				if (params.source !== "scidb") return { results: [] };
				return await new Promise((_resolve, reject) => {
					params.signal!.addEventListener(
						"abort",
						() => {
							coldAbortReasons.push(params.signal!.reason instanceof Error ? params.signal!.reason.message : String(params.signal!.reason));
							reject(new Error("aborted"));
						},
						{ once: true },
					);
				});
			},
		});

		assert.equal(coldAbortReasons.length, 1, "1 cold timeout should open circuit breaker immediately");
		assert.match(coldAbortReasons[0]!, /\(120 ms\)/, "DOI #1 gets cold timeout");
		assert.equal(coldSummary.scidbErrors, 1);
		assert.equal(coldSummary.scidbBlocked, 4);
		assert.equal(coldSummary.scidbBudgetSkipped, 0);
		assert.equal(isScidbInfraBlocked(), true, "cold timeout must mark process-level SciDB infra block");
		const coldStats = summarizeAccessChannelStats(coldRecs, { unpaywallEmail: "", skipSciDb: false, integrityErrors: 0 });
		assert.match(coldStats.scidb.detail, /1 hata, 4 devre kesiciyle atlandı/);

		// After a prior success: DOI #2 and #3 use warm timeout (40ms) and 2 consecutive warm timeouts open breaker.
		resetScidbInfraBlockForTests();
		const warmRecs = [1, 2, 3, 4, 5].map((n) => makeRecord({ recordId: `W${n}`, title: `Warm ${n}`, doi: `10.1000/warm.${n}` }));
		const warmAbortReasons: string[] = [];
		const warmLogs: QueryLogEntry[] = [];
		const warmSummary = await reconcileWaveB({
			records: warmRecs,
			unpaywallEmail: "",
			scidbBudgetMs: 500,
			scidbColdFirstDoiTimeoutMs: 120,
			scidbPerDoiTimeoutMs: 40,
			queryLog: warmLogs,
			logReceipt: () => undefined,
			searchFn: async (params) => {
				if (params.source !== "scidb") return { results: [] };
				if (params.query === "10.1000/warm.1") return { mode: "doi", results: [{ pdfUrl: "https://example.org/w1.pdf" }] };
				return await new Promise((_resolve, reject) => {
					params.signal!.addEventListener(
						"abort",
						() => {
							warmAbortReasons.push(params.signal!.reason instanceof Error ? params.signal!.reason.message : String(params.signal!.reason));
							reject(new Error("aborted"));
						},
						{ once: true },
					);
				});
			},
		});
		assert.equal(warmAbortReasons.length, 2, "2 consecutive warm timeouts should open circuit breaker");
		assert.match(warmAbortReasons[0]!, /\(40 ms\)/, "DOI #2 uses warm timeout");
		assert.match(warmAbortReasons[1]!, /\(40 ms\)/, "DOI #3 uses warm timeout");
		assert.equal(warmSummary.scidbFound, 1);
		assert.equal(warmSummary.scidbErrors, 2);
		assert.equal(warmSummary.scidbBlocked, 2);
		assert.equal(warmSummary.scidbBudgetSkipped, 0);
		assert.equal(warmLogs.filter((l) => l.status === "error").length, 2);
		assert.equal(isScidbInfraBlocked(), true, "2 consecutive warm timeouts must call markScidbInfraBlocked");

		// Boundary: exact budget = 80ms so cold DOI #1 finishes on callBudget === remainingBudget and still logs timeout.
		resetScidbInfraBlockForTests();
		const exactRecs = [1, 2, 3].map((n) => makeRecord({ recordId: `E${n}`, title: `Exact ${n}`, doi: `10.1000/exact.${n}` }));
		const exactLogs: QueryLogEntry[] = [];
		const exactSummary = await reconcileWaveB({
			records: exactRecs,
			unpaywallEmail: "",
			scidbBudgetMs: 80,
			scidbColdFirstDoiTimeoutMs: 80,
			scidbPerDoiTimeoutMs: 80,
			queryLog: exactLogs,
			logReceipt: () => undefined,
			searchFn: async (params) => {
				if (params.source !== "scidb") return { results: [] };
				return await new Promise(() => undefined);
			},
		});
		assert.equal(exactSummary.scidbErrors, 1, "DOI #1 timeout must still be logged when exhausting stage budget");
		assert.equal(exactSummary.scidbBlocked, 2);
		assert.equal(exactSummary.scidbBudgetSkipped, 0);
		assert.equal(exactLogs.filter((l) => l.status === "error").length, 1);
		assert.equal(isScidbInfraBlocked(), true, "cold timeout at stage boundary must call markScidbInfraBlocked");

		// Stale comment removed from batch-reconcile.ts
		const src = readFileSync(join(process.cwd(), "extensions", "research-tools", "engine", "batch-reconcile.ts"), "utf8");
		assert.equal(src.includes("SciDB (15 sn bütçe)"), false);
	});

	it("ISS-02: fetchOpenAlexWorksByDois sends select/mailto/UA, retries transient errors once, aborts with Turkish timeout & parent signal, and redacts secrets", async (t) => {
		const originalFetch = globalThis.fetch;
		const prevMailto = process.env.OPENALEX_MAILTO;
		const prevKey = process.env.OPENALEX_API_KEY;
		process.env.OPENALEX_MAILTO = "polite-test@example.org";
		process.env.OPENALEX_API_KEY = "secret-oa-key-987654";
		t.after(() => {
			globalThis.fetch = originalFetch;
			if (prevMailto === undefined) delete process.env.OPENALEX_MAILTO;
			else process.env.OPENALEX_MAILTO = prevMailto;
			if (prevKey === undefined) delete process.env.OPENALEX_API_KEY;
			else process.env.OPENALEX_API_KEY = prevKey;
		});

		assert.equal(OPENALEX_BATCH_SELECT_FIELDS.includes("referenced_works_count"), true);
		assert.equal(/(?:^|,)referenced_works(?:,|$)/.test(OPENALEX_BATCH_SELECT_FIELDS), false, "must not fetch heavy referenced_works array");
		assert.equal(OPENALEX_BATCH_SELECT_FIELDS.includes("abstract_inverted_index"), true);

		// 1. Transient 503 retried once -> succeeds, with select + mailto + UA verified
		let attempts = 0;
		let capturedUrl: URL | undefined;
		let capturedUa = "";
		globalThis.fetch = async (input, init) => {
			attempts += 1;
			capturedUrl = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
			const headers = new Headers(init?.headers);
			capturedUa = headers.get("user-agent") ?? "";
			if (attempts === 1) return new Response("busy", { status: 503, statusText: "Service Unavailable" });
			return new Response(JSON.stringify({ results: [{ doi: "https://doi.org/10.1000/a" }] }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		};
		const works = await fetchOpenAlexWorksByDois(["10.1000/a"], undefined, { timeoutMs: 2000, maxAttempts: 2, retryDelayMs: 5 });
		assert.equal(attempts, 2);
		assert.equal(works.length, 1);
		assert.equal(capturedUrl?.searchParams.get("select"), OPENALEX_BATCH_SELECT_FIELDS);
		assert.equal(capturedUrl?.searchParams.get("mailto"), "polite-test@example.org");
		assert.match(capturedUa, /mailto:polite-test@example\.org/);

		// 2. HTTP 429 with Retry-After > 5s is NOT retried; error redacts key/email
		let long429Calls = 0;
		globalThis.fetch = async () => {
			long429Calls += 1;
			return new Response("limit", { status: 429, statusText: "Too Many Requests", headers: { "retry-after": "60" } });
		};
		await assert.rejects(
			() => fetchOpenAlexWorksByDois(["10.1000/b"], undefined, { timeoutMs: 2000, maxAttempts: 2, retryDelayMs: 5 }),
			/HTTP 429/,
		);
		assert.equal(long429Calls, 1);

		// 3. Network error containing api_key and mailto gets redacted
		globalThis.fetch = async () => {
			throw new Error("failed for secret-oa-key-987654 and polite-test@example.org");
		};
		await assert.rejects(
			() => fetchOpenAlexWorksByDois(["10.1000/c"], undefined, { timeoutMs: 2000, maxAttempts: 1 }),
			(err: unknown) => {
				const msg = err instanceof Error ? err.message : String(err);
				assert.equal(msg.includes("secret-oa-key-987654"), false);
				assert.equal(msg.includes("polite-test@example.org"), false);
				assert.match(msg, /\[redacted\]/);
				return true;
			},
		);

		// 4. Timeout sets clear Turkish abort reason (never bare English "This operation was aborted")
		let capturedReason: unknown;
		globalThis.fetch = async (_input, init) =>
			await new Promise((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => {
					capturedReason = init.signal?.reason;
					reject(new DOMException("This operation was aborted", "AbortError"));
				}, { once: true });
			});
		await assert.rejects(
			() => fetchOpenAlexWorksByDois(["10.1000/slow"], undefined, { timeoutMs: 30, maxAttempts: 1 }),
			(err: unknown) => {
				const msg = err instanceof Error ? err.message : String(err);
				assert.match(msg, /zaman aşımına uğradı/u);
				assert.equal(msg.includes("This operation was aborted"), false);
				return true;
			},
		);
		assert.ok(capturedReason instanceof Error && /zaman aşımına uğradı/u.test(capturedReason.message));

		// 5. Parent AbortSignal cancels without retrying
		const parent = new AbortController();
		let parentCalls = 0;
		globalThis.fetch = async (_input, init) => {
			parentCalls += 1;
			setTimeout(() => parent.abort(), 10);
			return await new Promise((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			});
		};
		await assert.rejects(
			() => fetchOpenAlexWorksByDois(["10.1000/cancel"], parent.signal, { timeoutMs: 2000, maxAttempts: 3 }),
			/iptal edildi/u,
		);
		assert.equal(parentCalls, 1);
	});

	it("ISS-02: runBatchReconcile reports OpenAlex batch partial/full errors in channelStats and summaryText", async (t) => {
		const ws = makeTempWorkspace();
		t.after(() => rmSync(ws, { recursive: true, force: true }));
		const slug = "oa-errors";
		const recs = Array.from({ length: 55 }, (_, i) =>
			makeRecord({ recordId: `R${i + 1}`, title: `Bone Study ${i + 1}`, doi: `10.1000/bone.${i + 1}`, abstract: null, oaStatus: null }),
		);
		writeInventory(ws, slug, recs, [{ channel: "openalex", status: "ok", returned: 55, detail: "" }]);

		let chunkIdx = 0;
		const res = await runBatchReconcile(
			{ workspace: ws, slug, skipSciDb: true },
			{
				unpaywallEmail: "",
				batchArxivLookupFn: async () => new Map(),
				batchOpenAlexLookupFn: async (dois) => {
					chunkIdx += 1;
					if (chunkIdx === 1) throw new Error("OpenAlex toplu DOI isteği zaman aşımına uğradı (20 sn, 50 DOI)");
					return dois.map((d) => ({ doi: `https://doi.org/${d}`, open_access: { oa_status: "gold" } }));
				},
				integrityCheckFn: async () => ({ results: [] }),
				searchFn: async () => ({ results: [] }),
			},
		);
		const oaStat = res.inventory.channelStats.find((c) => c.channel === "openalex")!;
		assert.equal(oaStat.status, "ok");
		assert.match(oaStat.detail, /kısmi hata/u);
		assert.match(oaStat.detail, /1\/2 grup hata/u);
		assert.match(res.summaryText, /OpenAlex toplu: 1 hata/u);

		// Standalone (no prior openalex discovery stat) where all chunks fail => status: "error"
		const standaloneStats: ChannelStat[] = [];
		updateReconcileChannelStats({
			channelStats: standaloneStats,
			records: [],
			receipts: [],
			crossrefTried: 0,
			crossrefSolved: 0,
			crossrefErrors: 0,
			openalexFallbackSolved: 0,
			unpaywallEmail: "",
			skipSciDb: true,
			integrityErrors: 0,
			openAlexBatch: { requested: 50, enriched: 0, errors: 1, chunks: 1, lastError: "HTTP 503" },
		});
		assert.equal(standaloneStats.find((c) => c.channel === "openalex")?.status, "error");
	});

	it("ISS-03: aggregates 163 identical semanticscholar-batch errors into 1 queryLog row, attributes source in arxiv detail, and surfaces errors in summaryText", async (t) => {
		const ws = makeTempWorkspace();
		t.after(() => rmSync(ws, { recursive: true, force: true }));
		const recs = Array.from({ length: 164 }, (_, i) =>
			makeRecord({ recordId: `R${i + 1}`, title: `Study ${i + 1}`, doi: `10.1000/s2.${i + 1}`, abstract: "ok", venue: "Lancet", oaStatus: "gold", citationCount: 5 }),
		);
		const queryLog: QueryLogEntry[] = [];
		await reconcileWaveA({
			records: recs,
			attemptedArxivIds: new Set(),
			queryLog,
			searchFn: async () => ({ results: [] }),
			integrityCheckFn: async () => ({ results: [] }),
			logReceipt: () => undefined,
			batchArxivLookupFn: async (dois) =>
				new Map(
					dois.map((d, idx) => [
						d,
						idx === 0
							? { status: "error" as const, method: "semanticscholar-batch" as const, error: "DOI mismatch on single item" }
							: { status: "error" as const, method: "semanticscholar-batch" as const, error: "Semantic Scholar HTTP 429 hız sınırı" },
					]),
				),
		});

		const errRows = queryLog.filter((q) => q.status === "error");
		assert.equal(errRows.length, 2, "163 identical errors collapse to 1 row + 1 unique mismatch row");
		const grouped = errRows.find((q) => q.query.startsWith("163 DOI"))!;
		assert.equal(grouped.source, "semanticscholar-batch");
		assert.equal(grouped.effectiveSource, "semanticscholar-batch");
		assert.match(grouped.reason, /^163× Semantic Scholar HTTP 429/);
		const single = errRows.find((q) => q.query === "10.1000/s2.1")!;
		assert.equal(single.reason, "DOI mismatch on single item");

		const agg = summarizeAccessChannelStats(recs, { unpaywallEmail: "", skipSciDb: true, integrityErrors: 0 });
		assert.equal(agg.arxiv.status, "error");
		assert.equal(agg.arxiv.errors, 164);
		assert.match(agg.arxiv.detail, /164 hata \(semanticscholar-batch\)/);

		// Recovery clears arxivDoiErrorSource
		(recs[0] as ReconcileRecord).arxivDoiStatus = "n/a";
		await reconcileWaveA({
			records: [recs[0]!],
			attemptedArxivIds: new Set(),
			queryLog: [],
			searchFn: async () => ({ results: [] }),
			integrityCheckFn: async () => ({ results: [] }),
			logReceipt: () => undefined,
			batchArxivLookupFn: async () => new Map([["10.1000/s2.1", { status: "not_found", method: "semanticscholar-batch" }]]),
		});
		assert.equal((recs[0] as ReconcileRecord).arxivDoiErrorSource, null);

		// End-to-end summaryText surfaces error count & attribution
		writeInventory(ws, "s2-summary", [1, 2, 3].map((n) => makeRecord({ recordId: `R${n}`, title: `Item ${n}`, doi: `10.1000/sum.${n}`, abstract: "a", venue: "V", oaStatus: "gold", citationCount: 1 })));
		const runRes = await runBatchReconcile(
			{ workspace: ws, slug: "s2-summary", skipSciDb: true },
			{
				unpaywallEmail: "",
				batchOpenAlexLookupFn: async () => [],
				integrityCheckFn: async () => ({ results: [] }),
				batchArxivLookupFn: async (dois) => new Map(dois.map((d) => [d, { status: "error", method: "semanticscholar-batch", error: "HTTP 429" }])),
			},
		);
		assert.match(runRes.summaryText, /arXiv: 0 eşleşme \/ 0 not_found \/ 3 hata \(semanticscholar-batch\)/);
		assert.equal(runRes.inventory.channelStats.find((c) => c.channel === "arxiv")?.detail.includes("semanticscholar-batch"), true);
	});

	it("ISS-05: firstAuthorForLookup extracts surname across comma, Western, particles, suffixes, PubMed initials, Turkish caps, and single-token names", async () => {
		const cases: Array<[string[], string | undefined]> = [
			[[], undefined],
			[["", "  "], undefined],
			[["", "Jane Doe"], "Doe"],
			[["Saeko Fujiwara"], "Fujiwara"],
			[["Sumit Majumdar"], "Majumdar"],
			[["M. Rossini"], "Rossini"],
			[["M. A. Rossini"], "Rossini"],
			[["Marco Bonomi"], "Bonomi"],
			[["Ian Reid"], "Reid"],
			[["Vitalii Koval"], "Koval"],
			[["Yılmaz, A."], "Yılmaz"],
			[["Fujiwara, Saeko"], "Fujiwara"],
			[["John Robert Smith"], "Smith"],
			[["Jan van der Berg"], "van der Berg"],
			[["Maria de la Cruz"], "de la Cruz"],
			[["van der Berg, Jan"], "van der Berg"],
			[["Martin St. Clair"], "St. Clair"],
			[["van Berg"], "van Berg"],
			[["John Smith Jr."], "Smith"],
			[["John Smith, Jr."], "Smith"],
			[["Jane Doe, MD, PhD"], "Doe"],
			[["Smith, John, Jr."], "Smith"],
			[["Smith Jr., John"], "Smith"],
			[["King, Jr., Martin Luther"], "King"],
			[["Jan van der Berg III"], "van der Berg"],
			[["John Doe, DO"], "Doe"],
			[["Gupta A"], "Gupta"],
			[["Lugo JP"], "Lugo"],
			[["Ali CAN"], "CAN"],
			[["Ana García-López"], "García-López"],
			[["Aristotle"], "Aristotle"],
			[["Dr. John Smith (Corresponding)"], "Smith"],
			[["John Smith et al."], "Smith"],
			[["John Smith, et al."], "Smith"],
			[["John Smith vd."], "Smith"],
			[["World Health Organization"], "World Health Organization"],
			[["Maria Clara Jose Ana Elena de Silva"], "de Silva"],
		];
		for (const [input, expected] of cases) {
			assert.equal(firstAuthorForLookup(input), expected, `input=${JSON.stringify(input)}`);
		}

		// End-to-end citation lookup query uses surname, not given name
		const seenQueries: string[] = [];
		await resolveMissingDoisByCitation({
			records: [makeRecord({ recordId: "C1", title: "Longitudinal Osteoporosis Fracture Cohort Study", authors: ["Saeko Fujiwara"], year: 2005, doi: null })],
			totalMissing: 1,
			queryLog: [],
			logReceipt: () => undefined,
			searchFn: async (params) => {
				seenQueries.push(params.query);
				return { results: [] };
			},
		});
		assert.ok(seenQueries.length > 0);
		assert.equal(seenQueries[0]!.includes("Fujiwara 2005"), true, `got query: ${seenQueries[0]}`);
		assert.equal(seenQueries[0]!.includes("Saeko"), false, `should not send first name: ${seenQueries[0]}`);
	});

	it("ISS-06: resolveFullTextAccess prefers pmcid over openAccessPdf and falls back cleanly", () => {
		const both = makeRecord({ title: "Both", pmcid: "PMC12652459", openAccessPdf: "https://mdpi.com/paper/pdf", arxivId: "2501.00001", scidbPdf: "https://scidb/a.pdf" });
		assert.deepEqual(resolveFullTextAccess(both), { fullTextUrl: "https://pmc.ncbi.nlm.nih.gov/articles/PMC12652459/", fullTextSource: "pmc" });

		const oaOnly = makeRecord({ title: "OA", openAccessPdf: "https://example.org/p.pdf", arxivId: "2501.00001" });
		assert.deepEqual(resolveFullTextAccess(oaOnly), { fullTextUrl: "https://example.org/p.pdf", fullTextSource: "open_access_pdf" });
	});

	it("ISS-10: katip_kimlik_uzlastir trims details.records while preserving TUI fields and full NDJSON on disk", async (t) => {
		const ws = makeTempWorkspace();
		t.after(() => rmSync(ws, { recursive: true, force: true }));
		const slug = "slim-details";
		const longAbstract = "Clinical trial abstract data. ".repeat(40);
		const longTitle = `Very Long Study Title ${"X".repeat(200)}`;
		const recs = Array.from({ length: 65 }, (_, i) =>
			makeRecord({
				recordId: `R${i + 1}`,
				title: i === 0 ? longTitle : `Osteoporosis Clinical Study Number ${i + 1}`,
				authors: ["Author One", "Author Two", "Author Three"],
				year: 2026,
				doi: null,
				doiResolution: "unresolved",
				pmcid: `PMC${1000000 + i}`,
				abstract: longAbstract,
				sources: ["yoktez"],
			}),
		);
		writeInventory(ws, slug, recs);

		const tools = new Map<string, Tool & { execute: (...args: unknown[]) => Promise<{ details: Record<string, unknown>; content: Array<{ text: string }> }> }>();
		registerBatchReconcileTool({ registerTool(tool: Tool) { tools.set(tool.name, tool as never); } } as never, false);
		const execRes = await tools.get("katip_kimlik_uzlastir")!.execute("tc-slim", { slug, skipSciDb: true, maxSequentialCandidates: 65 }, undefined, undefined, { cwd: ws });
		const detailRecords = execRes.details.records as Array<Record<string, unknown>>;
		assert.equal(detailRecords.length, 65);
		assert.ok(Buffer.byteLength(JSON.stringify(detailRecords), "utf8") < 24_000, "details.records must stay compact without abstracts/pmcLinks");
		for (const row of detailRecords) {
			assert.equal("abstractSnippet" in row, false);
			assert.equal("pmcLinks" in row, false);
			assert.equal("authors" in row, false);
			assert.equal(typeof row.recordId, "string");
			assert.equal(typeof row.title, "string");
			assert.equal(typeof row.fullTextUrl, "string");
			assert.equal(row.fullTextSource, "pmc");
			assert.equal(typeof row.integrity, "string");
		}
		assert.ok(detailRecords.some((r) => String(r.title).length === 160 && String(r.title).endsWith("…")), "oversized titles clipped to 160 chars");

		// Full abstractSnippet & pmcLinks remain on disk in NDJSON
		const ndjsonText = readFileSync(join(ws, String(execRes.details.ndjsonPath)), "utf8").trim().split("\n");
		assert.equal(ndjsonText.length, 65);
		const firstDiskRow = JSON.parse(ndjsonText[0]!) as Record<string, unknown>;
		assert.ok(typeof firstDiskRow.abstractSnippet === "string" && firstDiskRow.abstractSnippet.length > 500);
		assert.ok(firstDiskRow.pmcLinks && typeof firstDiskRow.pmcLinks === "object");
	});

	it("ISS-14: tracks delta timings separately so sub-stages never exceed parent waveAMs/deltaMs, and treats workflow 'arastir' as quick mode", async (t) => {
		const ws = makeTempWorkspace();
		t.after(() => rmSync(ws, { recursive: true, force: true }));
		const slug = "timing-check";
		writeInventory(ws, slug, [
			makeRecord({ recordId: "R1", title: "Known DOI Baseline Paper", doi: "10.1000/base.1", abstract: null }),
			makeRecord({ recordId: "R2", title: "Citation Resolved Osteoporosis Trial Study", authors: ["Fujiwara, S."], year: 2025, doi: null, doiResolution: "unresolved", abstract: null }),
		]);
		const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
		const res = await runBatchReconcile(
			{ workspace: ws, slug, skipSciDb: true },
			{
				unpaywallEmail: "",
				alphaSignedIn: false,
				batchOpenAlexLookupFn: async (dois) => { await sleep(35); return dois.map((d) => ({ doi: `https://doi.org/${d}`, open_access: { oa_status: "gold" } })); },
				batchArxivLookupFn: async (dois) => { await sleep(35); return new Map(dois.map((d) => [d, { status: "not_found", method: "semanticscholar-batch" }])); },
				integrityCheckFn: async (params) => { await sleep(35); return { results: params.query.split(",").map((doi) => ({ doi, status: "clean" })) }; },
				searchFn: async (params) => {
					if (params.source === "crossref") {
						return { results: [{ title: "Citation Resolved Osteoporosis Trial Study", authors: ["Saeko Fujiwara"], year: 2025, doi: "10.1000/delta.2" }] };
					}
					return { results: [] };
				},
			},
		);
		const tm = res.stageTimingsMs;
		assert.ok(tm.openAlexBatchMs! <= tm.waveAMs!, `openAlexBatchMs (${tm.openAlexBatchMs}) > waveAMs (${tm.waveAMs})`);
		assert.ok(tm.arxivDoiMs! <= tm.waveAMs!, `arxivDoiMs (${tm.arxivDoiMs}) > waveAMs (${tm.waveAMs})`);
		assert.ok(tm.integrityMs! <= tm.waveAMs!, `integrityMs (${tm.integrityMs}) > waveAMs (${tm.waveAMs})`);
		assert.ok(tm.citationDoiMs! <= tm.waveAMs!, `citationDoiMs (${tm.citationDoiMs}) > waveAMs (${tm.waveAMs})`);
		assert.ok(tm.deltaMs! > 0, "delta pass must have run");
		assert.ok(tm.deltaOpenAlexBatchMs! <= tm.deltaMs!, `deltaOpenAlexBatchMs (${tm.deltaOpenAlexBatchMs}) > deltaMs (${tm.deltaMs})`);
		assert.ok(tm.deltaArxivDoiMs! <= tm.deltaMs!, `deltaArxivDoiMs (${tm.deltaArxivDoiMs}) > deltaMs (${tm.deltaMs})`);
		assert.ok(tm.deltaIntegrityMs! <= tm.deltaMs!, `deltaIntegrityMs (${tm.deltaIntegrityMs}) > deltaMs (${tm.deltaMs})`);

		// workflow === "arastir" -> quick mode citations detail
		assert.equal(res.inventory.channelStats.find((c) => c.channel === "citations")?.detail, "hızlı taramada kullanılmaz");
		const deepStats: ChannelStat[] = [];
		updateReconcileChannelStats({
			channelStats: deepStats, records: [], receipts: [], crossrefTried: 0, crossrefSolved: 0, crossrefErrors: 0,
			openalexFallbackSolved: 0, unpaywallEmail: "", skipSciDb: true, integrityErrors: 0, workflow: "derinarastir",
		});
		assert.equal(deepStats.find((c) => c.channel === "citations")?.detail, "bu koşuda çalıştırılmadı");
	});

	it("ISS-15: gates alpha_* tool hints and channel status on login state and aligns readFullTextIds guideline as optional", () => {
		const grab = (signedIn: boolean) => {
			let captured: (Tool & { promptGuidelines?: string[] }) | undefined;
			registerBatchReconcileTool({ registerTool(tool: Tool) { captured = tool as never; } } as never, signedIn);
			return captured!;
		};
		const outTool = grab(false);
		const outGuidelines = (outTool.promptGuidelines ?? []).join("\n");
		assert.equal(outGuidelines.includes("alpha_get_paper"), false);
		assert.equal(outGuidelines.includes("alpha_search"), false);
		assert.match(outGuidelines, /readFullTextIds.*isteğe bağlıdır/u);
		assert.equal(outGuidelines.includes("içinde belirtin"), false);
		assert.equal(JSON.stringify(outTool.parameters).includes("`alpha_search`"), false);

		const inTool = grab(true);
		const inGuidelines = (inTool.promptGuidelines ?? []).join("\n");
		assert.equal(inGuidelines.includes("alpha_get_paper"), true);
		assert.match(inGuidelines, /readFullTextIds.*isteğe bağlıdır/u);
		assert.equal(JSON.stringify(inTool.parameters).includes("`alpha_search`"), true);

		const statsOut: ChannelStat[] = [];
		updateReconcileChannelStats({
			channelStats: statsOut, records: [], receipts: [], crossrefTried: 0, crossrefSolved: 0, crossrefErrors: 0,
			openalexFallbackSolved: 0, unpaywallEmail: "", skipSciDb: true, integrityErrors: 0, alphaSignedIn: false,
		});
		assert.equal(statsOut.find((c) => c.channel === "alpha_search")?.detail, "alphaXiv oturumu kapalı (devre dışı)");

		// Existing alpha_search receipt still reports ok even if alphaSignedIn is false
		const statsWithReceipt: ChannelStat[] = [];
		updateReconcileChannelStats({
			channelStats: statsWithReceipt, records: [],
			receipts: [{ tool: "alpha_search", source: "alpha_search", query: "q", status: "ok", results: 3, channels: ["alpha_search"], run: "s", runId: null, timestamp: new Date().toISOString() } as never],
			crossrefTried: 0, crossrefSolved: 0, crossrefErrors: 0, openalexFallbackSolved: 0,
			unpaywallEmail: "", skipSciDb: true, integrityErrors: 0, alphaSignedIn: false,
		});
		assert.equal(statsWithReceipt.find((c) => c.channel === "alpha_search")?.status, "ok");
	});
});
