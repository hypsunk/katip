import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import {
	INVENTORY_SCHEMA_VERSION,
	dedupeCanonicalRecords,
	type CanonicalRecord,
	type QueryLogEntry,
	type ResearchInventory,
} from "../scripts/lib/research/index.mjs";
import { mergeRecordInto } from "../scripts/lib/research/inventory-biblio.mjs";
import {
	resolveArxivDoisBatch,
} from "../extensions/research-tools/databases/science-database-arxiv-doi.js";
import {
	SciDbBlockedError,
	isScidbInfraBlocked,
	markScidbInfraBlocked,
	resetSciDbTransportForTests,
} from "../extensions/research-tools/databases/science-database-scidb.js";
import {
	enrichRecordsByDoiBatch,
	summarizeAccessChannelStats,
	type ReconcileRecord,
} from "../extensions/research-tools/engine/batch-reconcile-abstracts.js";
import {
	reconcileWaveA,
	reconcileWaveB,
} from "../extensions/research-tools/engine/batch-reconcile-access.js";
import { runBatchReconcile } from "../extensions/research-tools/engine/batch-reconcile.js";

const originalFetch = globalThis.fetch;
const envKeys = [
	"KATIP_HOME",
	"KATIP_NO_REQUEST_PACING",
	"KATIP_SCIDB_PROBE",
	"KATIP_SKIP_SCIDB",
	"SEMANTIC_SCHOLAR_API_KEY",
	"UNPAYWALL_EMAIL",
	"OPENALEX_API_KEY",
	"OPENALEX_MAILTO",
] as const;
const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

afterEach(() => {
	globalThis.fetch = originalFetch;
	resetSciDbTransportForTests();
	for (const key of envKeys) {
		if (savedEnv[key] === undefined) delete process.env[key];
		else process.env[key] = savedEnv[key];
	}
});

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	mkdirSync(join(dir, "outputs", ".drafts"), { recursive: true });
	return dir;
}

function makeRecord(overrides: Partial<ReconcileRecord> & { recordId: string; title: string }): ReconcileRecord {
	const doi = overrides.doi ?? null;
	return {
		authors: ["Yılmaz, A."],
		year: 2024,
		venue: "Clinical Ophthalmology",
		abstract: "Detailed experimental study abstract for dry eye treatment.",
		citationCount: 10,
		doi,
		arxivId: null,
		pmid: null,
		pmcid: null,
		url: doi ? `https://doi.org/${doi}` : null,
		doiUrl: doi ? `https://doi.org/${doi}` : null,
		openAccessPdf: null,
		oaLandingUrl: null,
		scidbPdf: null,
		scidbUrl: null,
		scidbStatus: "n/a",
		arxivDoiStatus: "n/a",
		unpaywallStatus: "n/a",
		doiResolution: doi ? "existing" : "unresolved",
		integrity: "unknown",
		integrityNotices: [],
		sources: ["crossref"],
		effectiveIndexes: ["crossref"],
		preprintOfDoi: null,
		publishedVersionDoi: null,
		...overrides,
	};
}

function writeInventory(workspace: string, slug: string, records: CanonicalRecord[]): void {
	const inv: ResearchInventory = {
		schemaVersion: INVENTORY_SCHEMA_VERSION,
		slug,
		topic: "sodium carboxymethylcellulose dry eye",
		createdAt: "2026-12-06T14:00:00.000Z",
		updatedAt: "2026-12-06T14:00:00.000Z",
		queries: {
			englishQuery: "sodium carboxymethylcellulose eye",
			turkishDirect: "sodyum karboksimetilseluloz goz",
			turkishSynonym: "karmelloz goz damlasi",
			extraEnglishQueries: [],
		},
		channelStats: [],
		queryLog: [],
		rawCount: records.length,
		duplicates: 0,
		records,
	};
	writeFileSync(join(workspace, "outputs", ".drafts", `${slug}-inventory.json`), `${JSON.stringify(inv, null, 2)}\n`, "utf8");
}

describe("session 01a24ba9 Wave 2B reconciler, merge, and prompt regressions", () => {
	it("Req 1 (A2): enrichRecordsByDoiBatch returns normalized returnedDois and runBatchReconcile forwards them to Wave A & delta arXiv lookups", async (t) => {
		const ws = makeTempDir("katip-01a24ba9-a2-");
		t.after(() => rmSync(ws, { recursive: true, force: true }));

		const rEmpty = await enrichRecordsByDoiBatch({
			records: [],
			logReceipt: () => undefined,
			queryLog: [],
		});
		assert.equal(rEmpty.returnedDois instanceof Set, true);
		assert.equal(rEmpty.returnedDois.size, 0);

		const recA = makeRecord({ recordId: "R1", title: "No arXiv paper", doi: "10.1000/OA.Alpha", abstract: null });
		const recB = makeRecord({ recordId: "R2", title: "Has arXiv paper", doi: "10.1000/OA.Beta", abstract: null });
		const recC = makeRecord({ recordId: "R3", title: "Absent from OpenAlex", doi: "10.1000/OA.Gamma", abstract: null });
		const res = await enrichRecordsByDoiBatch({
			records: [recA, recB, recC],
			batchOpenAlexLookupFn: async () => [
				{ doi: "https://doi.org/10.1000/OA.ALPHA" },
				{
					doi: "https://doi.org/10.1000/oa.beta",
					locations: [{ landing_page_url: "https://arxiv.org/abs/2405.12345" }],
				},
				{ doi: "https://doi.org/10.1000/unrelated.work" },
			],
			logReceipt: () => undefined,
			queryLog: [],
		});
		assert.equal(res.returnedDois.has("10.1000/oa.alpha"), true, "returned DOI without arXiv or edits included");
		assert.equal(res.returnedDois.has("10.1000/oa.beta"), true, "returned DOI with arXiv link included");
		assert.equal(res.returnedDois.has("10.1000/oa.gamma"), false, "absent DOI omitted");
		assert.equal(res.returnedDois.has("10.1000/unrelated.work"), false, "unrequested DOI omitted");
		assert.equal(recB.arxivId, "2405.12345");
		assert.equal(recB.arxivDoiStatus, "found");
		assert.equal(recB.arxivDoiFallbackSource ?? null, null);

		// End-to-end Wave A + delta propagation
		const slug = "oa-reuse";
		writeInventory(ws, slug, [
			makeRecord({ recordId: "R1", title: "Wave A Paper One", doi: "10.1000/wa.1", abstract: null }),
			makeRecord({ recordId: "R2", title: "Wave A Paper Two", doi: "10.1000/wa.2", abstract: null }),
			makeRecord({ recordId: "R3", title: "Delta Resolved Citation Paper", authors: ["Demir, K."], year: 2024, doi: null, doiResolution: "unresolved", abstract: null }),
		]);
		const receivedChecked: Array<{ dois: string[]; checked: string[] }> = [];
		await runBatchReconcile(
			{ workspace: ws, slug, skipSciDb: true },
			{
				unpaywallEmail: "",
				batchOpenAlexLookupFn: async (dois) => {
					const out: Record<string, unknown>[] = [];
					if (dois.includes("10.1000/wa.1")) out.push({ doi: "https://doi.org/10.1000/wa.1", open_access: { oa_status: "closed" } });
					if (dois.includes("10.1000/delta.1")) out.push({ doi: "https://doi.org/10.1000/delta.1", open_access: { oa_status: "closed" } });
					return out;
				},
				batchArxivLookupFn: async (dois, opts) => {
					receivedChecked.push({ dois: [...dois], checked: [...(opts?.openAlexCheckedDois ?? [])].sort() });
					return new Map(dois.map((d) => [d, { status: "not_found" as const, method: "semanticscholar-batch" as const }]));
				},
				integrityCheckFn: async (p) => ({ results: p.query.split(",").map((doi) => ({ doi, status: "clean" })) }),
				searchFn: async (p) => {
					if (p.source === "crossref") {
						return { results: [{ title: "Delta Resolved Citation Paper", authors: ["Demir, K."], year: 2024, doi: "10.1000/delta.1" }] };
					}
					return { results: [] };
				},
			},
		);
		assert.equal(receivedChecked.length, 2, "Wave A and delta both invoke batchArxivLookupFn");
		assert.deepEqual(receivedChecked[0]!.checked, ["10.1000/wa.1"]);
		assert.equal(receivedChecked[1]!.dois.includes("10.1000/delta.1"), true);
		assert.equal(receivedChecked[1]!.checked.includes("10.1000/delta.1"), true);
		assert.equal(receivedChecked[1]!.checked.includes("10.1000/wa.1"), true);
	});

	it("Req 2 (A1/A3/A4): groups not_found logs by semanticscholar-batch vs openalex-batch, records fallback markers, clears arxivDoiErrorSource on recovery, and aligns summaryText with channelStats", async (t) => {
		const ws = makeTempDir("katip-01a24ba9-arxiv-");
		t.after(() => rmSync(ws, { recursive: true, force: true }));

		const recs = [
			makeRecord({ recordId: "R1", title: "S2 miss", doi: "10.1000/arx.1" }),
			makeRecord({ recordId: "R2", title: "OA fallback miss", doi: "10.1000/arx.2", arxivDoiErrorSource: "semanticscholar-batch" }),
			makeRecord({ recordId: "R3", title: "OA fallback hit", doi: "10.1000/arx.3", arxivDoiErrorSource: "semanticscholar-batch" }),
			makeRecord({ recordId: "R4", title: "S2 err", doi: "10.1000/arx.4" }),
			makeRecord({ recordId: "R5", title: "Other err", doi: "10.1000/arx.5" }),
		];
		const queryLog: QueryLogEntry[] = [];
		await reconcileWaveA({
			records: recs,
			attemptedArxivIds: new Set(),
			queryLog,
			searchFn: async () => ({ results: [] }),
			integrityCheckFn: async () => ({ results: [] }),
			logReceipt: () => undefined,
			batchArxivLookupFn: async () =>
				new Map([
					["10.1000/arx.1", { status: "not_found", method: "semanticscholar-batch" }],
					["10.1000/arx.2", { status: "not_found", method: "openalex-batch", fallbackFrom: "semanticscholar-batch" }],
					["10.1000/arx.3", { status: "found", arxivId: "2404.11111", method: "openalex-batch" }],
					["10.1000/arx.4", { status: "error", method: "semanticscholar-batch", error: "HTTP 429" }],
					["10.1000/arx.5", { status: "error", method: "arxiv-doi", error: "other failure" }],
				]),
		});

		const nfLogs = queryLog.filter((q) => q.source === "arxiv" && q.status === "not_found");
		assert.equal(nfLogs.length, 2, "separate grouped not_found rows for S2 and OpenAlex fallback");
		assert.equal(nfLogs.some((q) => q.effectiveSource === "semanticscholar-batch" && q.query.startsWith("1 DOI")), true);
		assert.equal(nfLogs.some((q) => q.effectiveSource === "openalex-batch" && q.query.includes("OpenAlex")), true);

		assert.equal(recs[0]!.arxivDoiFallbackSource ?? null, null);
		assert.equal(recs[1]!.arxivDoiFallbackSource, "openalex-batch");
		assert.equal(recs[1]!.arxivDoiErrorSource, null, "OA fallback not_found clears prior arxivDoiErrorSource");
		assert.equal(recs[2]!.arxivDoiFallbackSource, "openalex-batch");
		assert.equal(recs[2]!.arxivDoiErrorSource, null, "OA fallback found clears prior arxivDoiErrorSource");
		assert.equal(recs[3]!.arxivDoiErrorSource, "semanticscholar-batch");
		assert.equal(recs[4]!.arxivDoiErrorSource, "arxiv");

		const stats = summarizeAccessChannelStats(recs, { unpaywallEmail: "", skipSciDb: true, integrityErrors: 0 });
		assert.equal(stats.arxiv.status, "ok");
		assert.match(stats.arxiv.detail, /1 eşleşti \[OpenAlex yedeği\]/);
		assert.match(stats.arxiv.detail, /2 not_found \[1 OpenAlex yedeği\]/);
		assert.match(stats.arxiv.detail, /2 hata \(1 semanticscholar-batch\)/);
		assert.equal(stats.arxivS2BatchErrors, 1);

		// End-to-end summaryText matches partial s2BatchErrors attribution (not blanket "(semanticscholar-batch)")
		const slug = "mixed-arxiv-err";
		writeInventory(ws, slug, [
			makeRecord({ recordId: "R1", title: "Err S2", doi: "10.1000/m.1", oaStatus: "closed" }),
			makeRecord({ recordId: "R2", title: "Err Arxiv", doi: "10.1000/m.2", oaStatus: "closed" }),
		]);
		const runRes = await runBatchReconcile(
			{ workspace: ws, slug, skipSciDb: true },
			{
				unpaywallEmail: "",
				batchOpenAlexLookupFn: async () => [],
				integrityCheckFn: async () => ({ results: [] }),
				batchArxivLookupFn: async () =>
					new Map([
						["10.1000/m.1", { status: "error", method: "semanticscholar-batch", error: "HTTP 429" }],
						["10.1000/m.2", { status: "error", method: "arxiv-doi", error: "upstream error" }],
					]),
			},
		);
		assert.match(runRes.summaryText, /arXiv: 0 eşleşme \/ 0 not_found \/ 2 hata \(1 semanticscholar-batch\)/);
		assert.match(runRes.inventory.channelStats.find((c) => c.channel === "arxiv")?.detail ?? "", /2 hata \(1 semanticscholar-batch\)/);
	});

	it("Req 3 (A3 + B6): mergeRecordInto propagates arxivDoiErrorSource, arxivDoiFallbackSource, scidbSkipReason, and SciDB block metadata (fixing R36 143 vs 144) and clears on recovery", () => {
		// R36 bug: earlier CORE record (n/a) absorbs later PubMed duplicate (error + semanticscholar-batch)
		const r36Core = makeRecord({
			recordId: "R36",
			title: "Sall 2013 dry eye trial",
			doi: "10.2147/opth.s53822",
			doiResolution: "crossref",
			sources: ["core"],
			effectiveIndexes: ["core"],
			arxivDoiStatus: "n/a",
			scidbStatus: "n/a",
		});
		const pubmedDup = makeRecord({
			recordId: "R99",
			title: "Sall 2013 dry eye trial",
			doi: "10.2147/opth.s53822",
			sources: ["pubmed"],
			effectiveIndexes: ["pubmed"],
			arxivDoiStatus: "error",
			arxivDoiErrorSource: "semanticscholar-batch",
			scidbStatus: "blocked",
			scidbSkipReason: "circuit_breaker",
			scidbBlockCategory: "network_reset",
			scidbBlockReason: "ağ/TLS sıfırlaması (ECONNRESET)",
		});
		const deduped = dedupeCanonicalRecords([r36Core, pubmedDup]);
		assert.equal(deduped.records.length, 1);
		const merged = deduped.records[0]!;
		assert.equal(merged.arxivDoiStatus, "error");
		assert.equal(merged.arxivDoiErrorSource, "semanticscholar-batch");
		assert.equal(merged.scidbStatus, "blocked");
		assert.equal(merged.scidbSkipReason, "circuit_breaker");
		assert.equal(merged.scidbBlockCategory, "network_reset");
		assert.equal(merged.scidbBlockReason, "ağ/TLS sıfırlaması (ECONNRESET)");

		// Merging a recovered OpenAlex fallback record clears arxivDoiErrorSource to null & propagates fallback marker
		const recoveredArxiv = makeRecord({
			recordId: "R100",
			title: "Sall 2013 dry eye trial",
			doi: "10.2147/opth.s53822",
			arxivDoiStatus: "not_found",
			arxivDoiFallbackSource: "openalex-batch",
			scidbStatus: "found",
			scidbPdf: "https://example.org/sall.pdf",
		});
		mergeRecordInto(merged, recoveredArxiv);
		assert.equal(merged.arxivDoiStatus, "not_found");
		assert.equal(merged.arxivDoiErrorSource, null);
		assert.equal(merged.arxivDoiFallbackSource, "openalex-batch");
		assert.equal(merged.scidbStatus, "found");
		assert.equal(merged.scidbSkipReason, null);
		assert.equal(merged.scidbBlockCategory, null);
		assert.equal(merged.scidbBlockReason, null);

		// budget_timeout skipReason is preserved on merge
		const bTarget = makeRecord({ recordId: "B1", title: "Budget Target", doi: "10.1000/b.1", scidbStatus: "n/a" });
		const bIncoming = makeRecord({ recordId: "B2", title: "Budget Target", doi: "10.1000/b.1", scidbStatus: "blocked", scidbSkipReason: "budget_timeout" });
		mergeRecordInto(bTarget, bIncoming);
		assert.equal(bTarget.scidbStatus, "blocked");
		assert.equal(bTarget.scidbSkipReason, "budget_timeout");
	});

	it("Req 4 (B5): R5 record with oaStatus:'open' and no URL enters OpenAlex enrichment and queries Unpaywall instead of going straight to SciDB", async () => {
		// 4a: OpenAlex enrichment runs for OpenAIRE record with oaStatus:"open" and no URL, upgrading oaStatus + filling oaLandingUrl
		const r5OpenAire = makeRecord({
			recordId: "R5",
			title: "OpenAIRE Open Paper Without URL",
			doi: "10.35749/70r92c41",
			venue: "Eye Journal",
			abstract: "Complete abstract text.",
			citationCount: 5,
			oaStatus: "open",
			openAccessPdf: null,
			oaLandingUrl: null,
			sources: ["openaire"],
			effectiveIndexes: ["openaire"],
		});
		const oaRequested: string[] = [];
		await enrichRecordsByDoiBatch({
			records: [r5OpenAire],
			batchOpenAlexLookupFn: async (dois) => {
				oaRequested.push(...dois);
				return [{ doi: "https://doi.org/10.35749/70r92c41", open_access: { oa_status: "hybrid", oa_url: "https://doi.org/10.35749/70r92c41" } }];
			},
			logReceipt: () => undefined,
			queryLog: [],
		});
		assert.deepEqual(oaRequested, ["10.35749/70r92c41"]);
		assert.equal(r5OpenAire.oaStatus, "hybrid");
		assert.equal(r5OpenAire.oaLandingUrl, "https://doi.org/10.35749/70r92c41");

		// 4b: In Wave B, when oaStatus is open but still has NO access URL, Unpaywall IS queried; finding a URL keeps SciDB off it
		const r5NoUrl = makeRecord({
			recordId: "R5",
			title: "Open Without URL",
			doi: "10.35749/70r92c41",
			oaStatus: "open",
			openAccessPdf: null,
			oaLandingUrl: null,
			sources: ["openaire"],
		});
		const rWithLanding = makeRecord({
			recordId: "R6",
			title: "Open With Landing URL",
			doi: "10.1000/has.landing",
			oaStatus: "hybrid",
			oaLandingUrl: "https://publisher.example/article",
		});
		const rClosed = makeRecord({
			recordId: "R7",
			title: "Confirmed Closed",
			doi: "10.1000/confirmed.closed",
			oaStatus: "closed",
		});
		const uwQueried: string[] = [];
		const scidbQueried: string[] = [];
		await reconcileWaveB({
			records: [r5NoUrl, rWithLanding, rClosed],
			unpaywallEmail: "researcher@example.org",
			queryLog: [],
			logReceipt: () => undefined,
			searchFn: async (params) => {
				if (params.source === "unpaywall") {
					uwQueried.push(params.query);
					return { results: [{ isOpenAccess: true, oaStatus: "gold", url_for_pdf: "https://repo.example/70r92c41.pdf" }] };
				}
				if (params.source === "scidb") {
					scidbQueried.push(params.query);
					return { mode: "doi", results: [], doiNotInSciDb: true };
				}
				return { results: [] };
			},
		});
		assert.deepEqual(uwQueried, ["10.35749/70r92c41"], "only OA-without-URL DOI queries Unpaywall");
		assert.equal(r5NoUrl.unpaywallStatus, "oa");
		assert.equal(r5NoUrl.openAccessPdf, "https://repo.example/70r92c41.pdf");
		assert.equal(rWithLanding.unpaywallStatus, "oa");
		assert.equal(rClosed.unpaywallStatus, "closed");
		assert.deepEqual(scidbQueried, ["10.1000/confirmed.closed"], "R5 rescued by Unpaywall is NOT sent to SciDB");
	});

	it("Req 5 (B1 + B4): skips redundant markScidbInfraBlocked, uses dynamic cause without 'çerez engeli' on ECONNRESET, truncates cleanly, and classifies partial/single-DOI blocks vs generic errors", async (t) => {
		const home = mkdtempSync(join(tmpdir(), "katip-01a24ba9-home-"));
		t.after(() => rmSync(home, { recursive: true, force: true }));
		process.env.KATIP_HOME = home;
		resetSciDbTransportForTests();

		// 5a: Already infra-blocked before catch does NOT rewrite scidb-mirror.json; dynamic label omits "çerez engeli"; clean truncation at word boundary
		const mirrorFile = join(home, ".katip", ".state", "scidb-mirror.json");
		const longMsg =
			"SciDB'ye hiçbir resmî ayna üzerinden ulaşılamadı (ön yoklama başarısız): " +
			"annas-archive.gl (network_reset: bağlantı sıfırlandı (ECONNRESET)), " +
			"annas-archive.pk (network_reset: bağlantı sıfırlandı (ECONNRESET)), " +
			"annas-archive.gd (network_reset: bağlantı sıfırlandı (ECONNRESET)). " +
			"Ağ engeli bir kaydın yokluğu değildir ve uzun açıklama kelimenin ortasından kesilmemelidir.";
		const recsEconn = [1, 2, 3].map((n) => makeRecord({ recordId: `E${n}`, title: `Econn ${n}`, doi: `10.1000/ec.${n}` }));
		const qLogEconn: QueryLogEntry[] = [];
		let savedMtimeBeforeThrow = 0n;
		let savedContentBeforeThrow = "";
		await reconcileWaveB({
			records: recsEconn,
			unpaywallEmail: "",
			queryLog: qLogEconn,
			logReceipt: () => undefined,
			searchFn: async (params) => {
				if (params.source !== "scidb") return { results: [] };
				markScidbInfraBlocked("annas-archive.gl (ECONNRESET)");
				savedMtimeBeforeThrow = statSync(mirrorFile, { bigint: true }).mtimeNs;
				savedContentBeforeThrow = readFileSync(mirrorFile, "utf8");
				throw new SciDbBlockedError(longMsg, {
					allMirrorsExhausted: true,
					infraBlocked: true,
					blockCategory: "network_reset",
					shortReason: "annas-archive.gl (ECONNRESET)",
				});
			},
		});
		assert.equal(statSync(mirrorFile, { bigint: true }).mtimeNs, savedMtimeBeforeThrow, "must not rewrite scidb-mirror.json when already infra-blocked");
		assert.equal(readFileSync(mirrorFile, "utf8"), savedContentBeforeThrow);

		const breakerLog = qLogEconn.find((q) => q.source === "scidb" && q.status === "blocked")!;
		assert.ok(breakerLog);
		assert.equal(breakerLog.reason.includes("devre kesici"), true);
		assert.equal(breakerLog.reason.includes("ECONNRESET"), true);
		assert.equal(/çerez/iu.test(breakerLog.reason), false, "pure ECONNRESET must NOT say çerez engeli");

		const errLog = qLogEconn.find((q) => q.source === "scidb" && q.status === "error")!;
		assert.ok(errLog.reason.length <= 280);
		assert.equal(errLog.reason.endsWith("…"), true);
		assert.equal(/\s…$/u.test(errLog.reason), false, "no trailing whitespace before ellipsis");
		assert.equal(/Ağ\s*…$/u.test(errLog.reason) || !errLog.reason.includes("kesilmemeli"), true);

		const econnStats = summarizeAccessChannelStats(recsEconn, { unpaywallEmail: "", skipSciDb: false, integrityErrors: 0 });
		assert.equal(econnStats.scidb.status, "blocked");
		assert.match(econnStats.scidb.detail, /1 hata, 2 devre kesiciyle atlandı\) — ağ\/TLS sıfırlaması \(ECONNRESET\)/);

		// 5b: allMirrorsExhausted:true, infraBlocked:false must STILL not set global isScidbInfraBlocked()
		resetSciDbTransportForTests();
		const recsNoGlobal = [1, 2].map((n) => makeRecord({ recordId: `NG${n}`, title: `NoGlobal ${n}`, doi: `10.1000/ng.${n}` }));
		await reconcileWaveB({
			records: recsNoGlobal,
			unpaywallEmail: "",
			queryLog: [],
			logReceipt: () => undefined,
			searchFn: async () => {
				throw new SciDbBlockedError("all mirrors failed without interactive browser", {
					allMirrorsExhausted: true,
					infraBlocked: false,
				});
			},
		});
		assert.equal(isScidbInfraBlocked(), false);

		// 5c: Partial circuit-breaker masking: not_found >= 1 + blocked >= 1 => "blocked" (never "empty"!)
		resetSciDbTransportForTests();
		const recsPartial = [1, 2, 3, 4].map((n) => makeRecord({ recordId: `P${n}`, title: `Partial ${n}`, doi: `10.1000/p.${n}` }));
		await reconcileWaveB({
			records: recsPartial,
			unpaywallEmail: "",
			queryLog: [],
			logReceipt: () => undefined,
			searchFn: async (params) => {
				if (params.query === "10.1000/p.1") return { mode: "doi", results: [], doiNotInSciDb: true };
				throw new SciDbBlockedError("annas-archive.gl (ECONNRESET)", { allMirrorsExhausted: true, infraBlocked: true, blockCategory: "network_reset" });
			},
		});
		const partialStats = summarizeAccessChannelStats(recsPartial, { unpaywallEmail: "", skipSciDb: false, integrityErrors: 0 });
		assert.equal(partialStats.scidb.status, "blocked");
		assert.match(partialStats.scidb.detail, /1 bulunamadı, 1 hata, 2 devre kesiciyle atlandı\) — ağ\/TLS sıfırlaması \(ECONNRESET\)/);

		// 5d: Single blocked DOI (SciDbBlockedError) => "blocked" with cause suffix
		resetSciDbTransportForTests();
		const singleBlocked = [makeRecord({ recordId: "SB1", title: "Single Blocked", doi: "10.1000/sb.1" })];
		await reconcileWaveB({
			records: singleBlocked,
			unpaywallEmail: "",
			queryLog: [],
			logReceipt: () => undefined,
			searchFn: async () => {
				throw new SciDbBlockedError("DDoS-Guard doğrulaması gerekiyor", { blockCategory: "bot_challenge" });
			},
		});
		const singleBlockedStats = summarizeAccessChannelStats(singleBlocked, { unpaywallEmail: "", skipSciDb: false, integrityErrors: 0 });
		assert.equal(singleBlockedStats.scidb.status, "blocked");
		assert.match(singleBlockedStats.scidb.detail, /1 DOI \(0 çözüldü, 0 bulunamadı, 1 hata\) — DDoS-Guard\/Turnstile doğrulaması/);

		// 5e: Single generic non-block transport error => stays "error"
		resetSciDbTransportForTests();
		const singleGeneric = [makeRecord({ recordId: "SG1", title: "Single Generic", doi: "10.1000/sg.1" })];
		await reconcileWaveB({
			records: singleGeneric,
			unpaywallEmail: "",
			queryLog: [],
			logReceipt: () => undefined,
			searchFn: async () => {
				throw new Error("HTTP 500 internal parse failure");
			},
		});
		const singleGenericStats = summarizeAccessChannelStats(singleGeneric, { unpaywallEmail: "", skipSciDb: false, integrityErrors: 0 });
		assert.equal(singleGenericStats.scidb.status, "error");
		assert.equal(singleGenericStats.scidb.detail, "1 DOI (0 çözüldü, 0 bulunamadı, 1 hata)");

		// 5f: Single bare transport error (not SciDbBlockedError / not exhausted / threshold 1<3) also stays "error"
		resetSciDbTransportForTests();
		const singleBareReset = [makeRecord({ recordId: "SR1", title: "Single Bare Reset", doi: "10.1000/sr.1" })];
		await reconcileWaveB({
			records: singleBareReset,
			unpaywallEmail: "",
			queryLog: [],
			logReceipt: () => undefined,
			searchFn: async () => {
				throw new Error("socket hang up: ECONNRESET");
			},
		});
		const singleBareResetStats = summarizeAccessChannelStats(singleBareReset, { unpaywallEmail: "", skipSciDb: false, integrityErrors: 0 });
		assert.equal(singleBareResetStats.scidb.status, "error");
	});

	it("Req 6: prompts/derinarastir.md and prompts/arastir.md separate error vs blocked and clarify arxiv/scidb roles", () => {
		const root = join(import.meta.dirname, "..");
		const derin = readFileSync(join(root, "prompts", "derinarastir.md"), "utf8");
		const arastir = readFileSync(join(root, "prompts", "arastir.md"), "utf8");

		assert.equal(derin.includes("hatayı `blocked` olarak tabloya yaz"), false, "stale contradiction removed");
		assert.match(derin, /`error`.*`blocked`/u);
		assert.match(derin, /`arxiv`.*DOI→arXiv/u);
		assert.match(derin, /`scidb`.*ön baskı kanalı değil/u);

		assert.match(arastir, /`error`.*`blocked`/u);
		assert.match(arastir, /`arxiv`.*DOI→arXiv/u);
		assert.match(arastir, /`scidb`.*ön baskı kanalı değil/u);
	});

	it("Replay (session 01a24ba9): 144 DOIs w/ S2 429 + OpenAlex fallback reuse, R36 duplicate merge, R5 OA-without-URL Unpaywall rescue, and SciDB ECONNRESET breaker", async (t) => {
		const ws = makeTempDir("katip-01a24ba9-replay-");
		const home = mkdtempSync(join(tmpdir(), "katip-01a24ba9-replay-home-"));
		const replayS2Key = `replay-01a24ba9-${randomUUID()}`;
		const replayS2StateFile = join(tmpdir(), "katip-semantic-scholar", `${createHash("sha256").update(replayS2Key).digest("hex")}.json`);
		t.after(() => {
			rmSync(ws, { recursive: true, force: true });
			rmSync(home, { recursive: true, force: true });
			rmSync(replayS2StateFile, { force: true });
		});
		process.env.KATIP_HOME = home;
		delete process.env.KATIP_NO_REQUEST_PACING;
		process.env.SEMANTIC_SCHOLAR_API_KEY = replayS2Key;
		resetSciDbTransportForTests();

		const slug = "cmc-goz-replay";
		const records: CanonicalRecord[] = [];
		// R1..R4: normal OA records; R5: OpenAIRE oaStatus:"open" WITHOUT URL (rescued by Unpaywall)
		for (let i = 1; i <= 4; i += 1) {
			records.push(makeRecord({ recordId: `R${i}`, title: `OA Study ${i}`, doi: `10.1000/cmc.${i}`, oaStatus: "gold", openAccessPdf: `https://oa.example/${i}.pdf`, abstract: null }));
		}
		records.push(
			makeRecord({
				recordId: "R5",
				title: "OpenAIRE Sodium CMC Eye Study",
				doi: "10.35749/70r92c41",
				oaStatus: "open",
				openAccessPdf: null,
				oaLandingUrl: null,
				sources: ["openaire"],
				effectiveIndexes: ["openaire"],
			}),
		);
		// R6..R15: 10 closed-access DOIs (will hit SciDB breaker: 1 error + 9 blocked)
		for (let i = 6; i <= 15; i += 1) {
			records.push(makeRecord({ recordId: `R${i}`, title: `Closed CMC Trial ${i}`, doi: `10.1000/cmc.${i}`, oaStatus: "closed", abstract: null }));
		}
		// R16..R35: OA with PDF
		for (let i = 16; i <= 35; i += 1) {
			records.push(makeRecord({ recordId: `R${i}`, title: `CMC Study ${i}`, doi: `10.1000/cmc.${i}`, oaStatus: "gold", openAccessPdf: `https://oa.example/${i}.pdf`, abstract: null }));
		}
		// R36: CORE duplicate without initial DOI — citation lookup resolves to R140's DOI (10.2147/opth.s53822), which is one of the 7 OpenAlex-absent DOIs!
		records.push(
			makeRecord({
				recordId: "R36",
				title: "Sall 2013 Carboxymethylcellulose Duplicate Trial",
				authors: ["Sall, K."],
				year: 2013,
				doi: null,
				doiResolution: "unresolved",
				oaStatus: "gold",
				openAccessPdf: "https://oa.example/sall.pdf",
				sources: ["core"],
				effectiveIndexes: ["core"],
			}),
		);
		// R37..R139: OA with PDF (DOIs 10.1000/cmc.37..139)
		for (let i = 37; i <= 139; i += 1) {
			records.push(makeRecord({ recordId: `R${i}`, title: `CMC Study ${i}`, doi: `10.1000/cmc.${i}`, oaStatus: "gold", openAccessPdf: `https://oa.example/${i}.pdf`, abstract: null }));
		}
		// R140: PubMed copy of R36 with DOI 10.2147/opth.s53822 (absent from OpenAlex -> stays error w/ semanticscholar-batch)
		records.push(
			makeRecord({
				recordId: "R140",
				title: "Sall 2013 Carboxymethylcellulose Duplicate Trial",
				authors: ["Sall, K."],
				year: 2013,
				doi: "10.2147/opth.s53822",
				oaStatus: "gold",
				openAccessPdf: "https://oa.example/sall.pdf",
				sources: ["pubmed"],
				effectiveIndexes: ["pubmed"],
				abstract: null,
			}),
		);
		// R141..R145: 4 delta records resolving to 4 brand-new DOIs + 1 extra Wave A DOI to make exactly 144 unique queried DOIs
		records.push(makeRecord({ recordId: "R141", title: "Wave A 140th DOI", doi: "10.1000/cmc.140", oaStatus: "gold", openAccessPdf: "https://oa.example/140.pdf", abstract: null }));
		for (let d = 1; d <= 4; d += 1) {
			records.push(
				makeRecord({
					recordId: `RD${d}`,
					title: `Delta CMC Study ${d}`,
					authors: ["Kaya, M."],
					year: 2023,
					doi: null,
					doiResolution: "unresolved",
					oaStatus: "gold",
					openAccessPdf: `https://oa.example/d${d}.pdf`,
					abstract: null,
				}),
			);
		}
		// Add 2 Zenodo DOIs (skipped by isNonArxivRepoDoi, matching session 01a24ba9)
		records.push(makeRecord({ recordId: "RZ1", title: "Zenodo Dataset 1", doi: "10.5281/zenodo.999001", oaStatus: "open", openAccessPdf: "https://zenodo.org/1.pdf" }));
		records.push(makeRecord({ recordId: "RZ2", title: "Zenodo Dataset 2", doi: "10.5281/zenodo.999002", oaStatus: "open", openAccessPdf: "https://zenodo.org/2.pdf" }));

		writeInventory(ws, slug, records);

		// 7 OpenAlex-absent DOIs (including R36/R140's 10.2147/opth.s53822)
		const absentFromOpenAlex = new Set([
			"10.2147/opth.s53822",
			"10.1000/cmc.134",
			"10.1000/cmc.135",
			"10.1000/cmc.136",
			"10.1000/cmc.137",
			"10.1000/cmc.138",
			"10.1000/cmc.139",
		]);
		// 125 DOIs returned by OpenAlex enrichment directly; 12 more returned only on fallback OpenAlex GET (137 total OpenAlex-verified, 7 absent)
		const onlyInFallbackOa = new Set(Array.from({ length: 12 }, (_, i) => `10.1000/cmc.${120 + i}`));

		let s2Calls = 0;
		const fallbackOaFetchedDois: string[] = [];
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = new URL(String(input));
			if (url.hostname === "api.semanticscholar.org") {
				s2Calls += 1;
				return new Response(JSON.stringify({ message: "Too Many Requests" }), { status: 429 });
			}
			if (url.hostname === "api.openalex.org") {
				const filter = url.searchParams.get("filter") ?? "";
				const reqDois = filter
					.replace(/^doi:/, "")
					.split("|")
					.map((s) => s.replace(/^https:\/\/doi\.org\//, "").toLowerCase())
					.filter(Boolean);
				fallbackOaFetchedDois.push(...reqDois);
				const results = reqDois.filter((d) => !absentFromOpenAlex.has(d)).map((d) => ({ doi: `https://doi.org/${d}`, locations: [] }));
				return new Response(JSON.stringify({ results }), { status: 200, headers: { "content-type": "application/json" } });
			}
			throw new Error(`Unexpected fetch: ${url.toString()}`);
		}) as typeof fetch;

		const scidbQueried: string[] = [];
		const uwQueried: string[] = [];
		const res = await runBatchReconcile(
			{ workspace: ws, slug, maxSequentialCandidates: 200 },
			{
				unpaywallEmail: "researcher@example.org",
				batchOpenAlexLookupFn: async (dois) =>
					dois
						.filter((d) => !absentFromOpenAlex.has(d) && !onlyInFallbackOa.has(d))
						.map((d) => ({ doi: `https://doi.org/${d}` })),
				batchArxivLookupFn: (dois, opts) =>
					resolveArxivDoisBatch(dois, { maxAttempts: 1, baseRetryDelayMs: 0, openAlexCheckedDois: opts?.openAlexCheckedDois }),
				integrityCheckFn: async (p) => ({ results: p.query.split(",").map((doi) => ({ doi, status: "clean" })) }),
				searchFn: async (params) => {
					if (params.source === "crossref") {
						if (params.query.includes("Sall")) {
							return { results: [{ title: "Sall 2013 Carboxymethylcellulose Duplicate Trial", authors: ["Sall, K."], year: 2013, doi: "10.2147/opth.s53822" }] };
						}
						const m = /Delta CMC Study (\d+)/.exec(params.query);
						if (m) {
							return { results: [{ title: `Delta CMC Study ${m[1]}`, authors: ["Kaya, M."], year: 2023, doi: `10.1000/delta.${m[1]}` }] };
						}
						return { results: [] };
					}
					if (params.source === "unpaywall") {
						uwQueried.push(params.query);
						if (params.query === "10.35749/70r92c41") {
							return { results: [{ isOpenAccess: true, oaStatus: "hybrid", url_for_landing_page: "https://journal.example/70r92c41" }] };
						}
						return { results: [{ isOpenAccess: false }] };
					}
					if (params.source === "scidb") {
						scidbQueried.push(params.query);
						throw new SciDbBlockedError(
							"SciDB'ye hiçbir resmî ayna üzerinden ulaşılamadı: annas-archive.gl (network_reset: bağlantı sıfırlandı (ECONNRESET))",
							{ allMirrorsExhausted: true, infraBlocked: true, blockCategory: "network_reset", shortReason: "annas-archive.gl (ECONNRESET)" },
						);
					}
					return { results: [] };
				},
			},
		);

		// S2 hit once in Wave A (delta bypassed S2 via cooldown!)
		assert.equal(s2Calls, 1, "delta pass skips S2 via pre-lock cooldown check");
		// OpenAlex fallback ONLY fetched the 19 DOIs not already returned by enrichRecordsByDoiBatch (12 + 7), zero re-fetch of the 125!
		assert.equal(fallbackOaFetchedDois.length, 19, `expected 19 fallback OpenAlex DOIs, got ${fallbackOaFetchedDois.length}`);

		// arXiv channel: 137 not_found [OpenAlex yedeği], 7 hata (semanticscholar-batch) -> status "empty" (NOT 144 hata / "error"!)
		const arxivStat = res.inventory.channelStats.find((c) => c.channel === "arxiv")!;
		assert.equal(arxivStat.status, "empty");
		assert.match(arxivStat.detail, /^144 DOI sorgulandı \(0 eşleşti, 137 not_found \[OpenAlex yedeği\], 7 hata \(semanticscholar-batch\)\)$/);
		assert.match(res.summaryText, /arXiv: 0 eşleşme \/ 137 not_found \/ 7 hata \(semanticscholar-batch\)/);

		// R36 retained arxivDoiErrorSource:"semanticscholar-batch" after dedupe (7/7, NOT 6/7!)
		const mergedSall = res.inventory.records.find((r) => r.doi === "10.2147/opth.s53822")!;
		assert.equal(mergedSall.arxivDoiStatus, "error");
		assert.equal(mergedSall.arxivDoiErrorSource, "semanticscholar-batch");

		// arXiv not_found queryLog entries attributed to openalex-batch (not semanticscholar-batch)
		const nfLogs = res.inventory.queryLog.filter((q) => q.source === "arxiv" && q.status === "not_found");
		assert.ok(nfLogs.length >= 1);
		assert.equal(nfLogs.every((q) => q.effectiveSource === "openalex-batch"), true);

		// R5 rescued via Unpaywall -> never sent to SciDB
		assert.equal(uwQueried.includes("10.35749/70r92c41"), true);
		assert.equal(scidbQueried.includes("10.35749/70r92c41"), false);
		assert.equal(scidbQueried.length, 1, "breaker trips after 1st closed-access DOI");

		// SciDB channel: 10 closed DOIs (1 error + 9 circuit_breaker blocked) with ECONNRESET cause and NO "çerez engeli"
		const scidbStat = res.inventory.channelStats.find((c) => c.channel === "scidb")!;
		assert.equal(scidbStat.status, "blocked");
		assert.match(scidbStat.detail, /10 DOI \(0 çözüldü, 0 bulunamadı, 1 hata, 9 devre kesiciyle atlandı\) — ağ\/TLS sıfırlaması \(ECONNRESET\)/);
		assert.equal(res.inventory.queryLog.some((q) => q.source === "scidb" && /çerez/iu.test(q.reason)), false);
	});
});
