import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import type { Tool } from "@earendil-works/pi-ai";

import {
	checkIntegrity,
	isDataCiteOrArxivDoi,
	resolveCrossrefMailto,
} from "../extensions/research-tools/databases/science-database-integrity.js";
import { setEuropePmcTransportForTests } from "../extensions/research-tools/databases/science-database-europepmc-http.js";
import {
	isScidbInfraBlocked,
	markScidbInfraBlocked,
	resetScidbInfraBlockForTests,
	SciDbBlockedError,
} from "../extensions/research-tools/databases/science-database-scidb.js";
import {
	registerBatchReconcileTool,
	runBatchReconcile,
} from "../extensions/research-tools/engine/batch-reconcile.js";
import {
	enrichRecordsByDoiBatch,
	isBiomedicalRecord,
	OPENALEX_DOI_BATCH_SIZE,
	summarizeAccessChannelStats,
	type ReconcileRecord,
} from "../extensions/research-tools/engine/batch-reconcile-abstracts.js";
import {
	hasAlternativeAccess,
	INTEGRITY_BATCH_SIZE,
	reconcileWaveA,
	reconcileWaveB,
	SCIDB_COLD_FIRST_DOI_TIMEOUT_MS,
	SCIDB_PER_DOI_TIMEOUT_MS,
	SCIDB_STAGE_BUDGET_MS,
} from "../extensions/research-tools/engine/batch-reconcile-access.js";
import {
	ARXIV_ID_BATCH_SIZE,
	resolveArxivIdsFromRecords,
	resolveMissingDoisByCitation,
} from "../extensions/research-tools/engine/batch-reconcile-citation.js";
import {
	INVENTORY_SCHEMA_VERSION,
	writeFileAtomicSync,
	type CanonicalRecord,
	type QueryLogEntry,
	type ResearchInventory,
} from "../scripts/lib/research/index.mjs";

process.env.KATIP_NO_REQUEST_PACING = "1";
// Breaker/infra-block assertions here model the HTTP transport; the browser
// fallback is on by default and intentionally ignores persisted HTTP cooldowns.
process.env.KATIP_SCIDB_BROWSER = "0";
// Interactive clearance adds a 195s human-wait headroom to SciDB budgets; these
// abort/breaker assertions exercise the non-interactive path.
process.env.KATIP_SCIDB_INTERACTIVE = "0";

const originalFetch = globalThis.fetch;
const envKeys = ["CROSSREF_MAILTO", "NCBI_EMAIL", "UNPAYWALL_EMAIL", "OPENALEX_MAILTO", "KATIP_RETRACTION_WATCH", "KATIP_HOME"] as const;
const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

afterEach(() => {
	globalThis.fetch = originalFetch;
	setEuropePmcTransportForTests({});
	resetScidbInfraBlockForTests();
	for (const key of envKeys) {
		if (savedEnv[key] === undefined) delete process.env[key];
		else process.env[key] = savedEnv[key];
	}
});

function makeTempWorkspace(prefix = "katip-doi-perf-w1-"): string {
	const ws = mkdtempSync(join(tmpdir(), prefix));
	mkdirSync(join(ws, "outputs", ".drafts"), { recursive: true });
	return ws;
}

function makeRecord(overrides: Partial<ReconcileRecord> & { recordId: string; title: string }): ReconcileRecord {
	const doi = overrides.doi ?? null;
	return {
		authors: ["Ada, L."],
		year: 2024,
		venue: "Journal of Testing",
		abstract: "Detailed experimental study abstract.",
		citationCount: 12,
		doi,
		arxivId: null,
		pmid: null,
		pmcid: null,
		url: doi ? `https://doi.org/${doi}` : null,
		doiUrl: doi ? `https://doi.org/${doi}` : null,
		openAccessPdf: null,
		scidbPdf: null,
		scidbStatus: "n/a",
		arxivDoiStatus: "n/a",
		unpaywallStatus: "n/a",
		doiResolution: doi ? "existing" : "unresolved",
		integrity: "unknown",
		integrityNotices: [],
		sources: ["openalex"],
		effectiveIndexes: ["openalex"],
		preprintOfDoi: null,
		publishedVersionDoi: null,
		...overrides,
	};
}

function writeSeedInventory(workspace: string, slug: string, records: CanonicalRecord[]): void {
	const inv: ResearchInventory = {
		schemaVersion: INVENTORY_SCHEMA_VERSION,
		slug,
		topic: "DOI reconciliation perf test",
		createdAt: "2026-11-28T10:00:00.000Z",
		updatedAt: "2026-11-28T10:00:00.000Z",
		queries: { englishQuery: "test query", turkishDirect: "test sorgu", turkishSynonym: null, extraEnglishQueries: [] },
		channelStats: [],
		queryLog: [],
		rawCount: records.length,
		duplicates: 0,
		records,
	};
	writeFileAtomicSync(join(workspace, "outputs", ".drafts", `${slug}-inventory.json`), `${JSON.stringify(inv, null, 2)}\n`);
}

function jsonResp(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("Wave 1 dw1-reconcile-pipe: integrity scoping, phased pipeline, OA/SciDB diet, arXiv batching", () => {
	it("1. checkIntegrity resolves UNPAYWALL_EMAIL/OPENALEX_MAILTO mailto, skips DataCite/arXiv Crossref calls, scopes Europe PMC to biomedical DOIs with synonym=FALSE, and falls back on EBI timeout", async (t) => {
		const fakeHome = makeTempWorkspace("katip-env-");
		t.after(() => rmSync(fakeHome, { recursive: true, force: true }));
		process.env.KATIP_HOME = fakeHome;
		delete process.env.CROSSREF_MAILTO;
		delete process.env.NCBI_EMAIL;
		delete process.env.OPENALEX_MAILTO;
		delete process.env.KATIP_RETRACTION_WATCH;
		process.env.UNPAYWALL_EMAIL = "unpaywall-user@example.org";
		assert.equal(resolveCrossrefMailto(), "unpaywall-user@example.org");

		delete process.env.UNPAYWALL_EMAIL;
		process.env.OPENALEX_MAILTO = "openalex-user@example.org";
		assert.equal(resolveCrossrefMailto(), "openalex-user@example.org");

		assert.equal(isDataCiteOrArxivDoi("10.48550/arXiv.2401.00001"), true);
		assert.equal(isDataCiteOrArxivDoi("10.5281/zenodo.17970579"), true);
		assert.equal(isDataCiteOrArxivDoi("10.6084/m9.figshare.12345"), true);
		assert.equal(isDataCiteOrArxivDoi("10.17605/OSF.IO/ABCD"), true);
		assert.equal(isDataCiteOrArxivDoi("10.13140/RG.2.2.12345"), true);
		assert.equal(isDataCiteOrArxivDoi("10.1038/nature14539"), false);

		const crossrefCalls: Array<{ url: string; ua: string }> = [];
		const epmcCalls: Array<{ url: string; body?: string }> = [];
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			const headers = new Headers(init?.headers);
			if (url.hostname === "api.crossref.org") {
				crossrefCalls.push({ url: url.toString(), ua: headers.get("user-agent") ?? "" });
				const filter = url.searchParams.get("filter") ?? "";
				const dois = filter.split(",").map((p) => p.replace(/^doi:/i, "")).filter(Boolean);
				return jsonResp({ status: "ok", message: { items: dois.map((d) => ({ DOI: d, type: "journal-article" })) } });
			}
			if (url.hostname === "www.ebi.ac.uk") {
				epmcCalls.push({ url: url.toString(), body: typeof init?.body === "string" ? init.body : undefined });
				return jsonResp({ hitCount: 0, resultList: { result: [] } });
			}
			throw new Error(`Unexpected fetch: ${url.toString()}`);
		}) as typeof fetch;

		const payload = await checkIntegrity({
			query: [
				"10.1038/nature14539",
				"10.1109/cs.2024.1",
				"10.48550/arXiv.2401.00001",
				"10.5281/zenodo.99999",
			].join(", "),
			limit: 40,
			biomedicalDois: new Set(["10.1038/nature14539"]),
		});

		assert.equal(crossrefCalls.length, 1);
		assert.match(crossrefCalls[0]!.ua, /mailto:openalex-user@example\.org/);
		assert.equal(crossrefCalls[0]!.url.includes("10.48550"), false);
		assert.equal(crossrefCalls[0]!.url.includes("10.5281"), false);
		assert.equal(crossrefCalls[0]!.url.includes("10.1038"), true);
		assert.equal(crossrefCalls[0]!.url.includes("10.1109"), true);

		// Only the 1 biomedical DOI hits Europe PMC, with synonym=FALSE!
		assert.equal(epmcCalls.length, 1);
		assert.match(epmcCalls[0]!.url, /synonym=FALSE/);
		assert.equal(epmcCalls[0]!.url.includes("10.1038"), true);
		assert.equal(epmcCalls[0]!.url.includes("10.1109"), false);
		assert.equal((payload.results as unknown[]).length, 4);

		// Empty biomedicalDois makes 0 Europe PMC calls
		epmcCalls.length = 0;
		await checkIntegrity({
			query: "10.1109/cs.2024.1, 10.5281/zenodo.99999",
			biomedicalDois: new Set(),
		});
		assert.equal(epmcCalls.length, 0);

		// Europe PMC stall triggers soft timeout fallback without throwing Crossref results away
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.hostname === "api.crossref.org") {
				return jsonResp({ status: "ok", message: { DOI: "10.1038/nature14539", type: "journal-article" } });
			}
			if (url.hostname === "www.ebi.ac.uk") {
				return await new Promise<Response>((_resolve, reject) => {
					const onAbort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
					if (init?.signal?.aborted) onAbort();
					else init?.signal?.addEventListener("abort", onAbort, { once: true });
				});
			}
			throw new Error(`Unexpected fetch: ${url.toString()}`);
		}) as typeof fetch;

		const fallbackPayload = await checkIntegrity({
			query: "10.1038/nature14539",
			biomedicalDois: new Set(["10.1038/nature14539"]),
			europePmcTimeoutMs: 40,
		});
		assert.equal((fallbackPayload.results as Array<{ status: string }>)[0]?.status, "clean");
		assert.match(String(fallbackPayload.note ?? ""), /zaman aşımı/i);
	});

	it("2. runIntegrityPipeline chunks at 40 DOIs with concurrency >= 2 and passes biomedicalDois per chunk", async () => {
		assert.equal(INTEGRITY_BATCH_SIZE, 40);
		const records = Array.from({ length: 90 }, (_, i) =>
			makeRecord({
				recordId: `R${i + 1}`,
				title: `Integrity Study Number ${i + 1}`,
				doi: `10.1000/int.${i + 1}`,
				pmid: i % 10 === 0 ? String(300000 + i) : null,
				sources: i % 10 === 0 ? ["pubmed"] : ["openalex"],
			}),
		);
		let active = 0;
		let peakActive = 0;
		const chunkSizes: number[] = [];
		const bioCounts: number[] = [];
		const queryLog: QueryLogEntry[] = [];

		await reconcileWaveA({
			records,
			attemptedArxivIds: new Set(),
			queryLog,
			batchArxivLookupFn: async (dois) => new Map(dois.map((d) => [d, { status: "not_found" as const, method: "semanticscholar-batch" as const }])),
			integrityCheckFn: async (params) => {
				active += 1;
				if (active > peakActive) peakActive = active;
				const dois = params.query.split(",");
				chunkSizes.push(dois.length);
				bioCounts.push(params.biomedicalDois instanceof Set ? params.biomedicalDois.size : 0);
				await new Promise((resolve) => setTimeout(resolve, 25));
				active -= 1;
				return { results: dois.map((doi) => ({ doi, status: "clean", isRetracted: false, notices: [] })) };
			},
			searchFn: async () => ({ results: [] }),
			logReceipt: () => undefined,
		});

		assert.deepEqual(chunkSizes.sort((a, b) => b - a), [40, 40, 10]);
		assert.ok(peakActive >= 2, `expected concurrent integrity chunks (>=2), got peak=${peakActive}`);
		assert.equal(bioCounts.reduce((a, b) => a + b, 0), 9);
	});

	it("3. OpenAlex batch captures is_retracted, chunks at 50 concurrently, and skips complete non-biomedical records without pmid", async () => {
		assert.equal(OPENALEX_DOI_BATCH_SIZE, 50);
		const completeNonBio = makeRecord({
			recordId: "R0",
			title: "Complete Computer Science Paper",
			doi: "10.1145/complete.cs",
			venue: "NeurIPS",
			abstract: "Full abstract present.",
			oaStatus: "green",
			citationCount: 42,
			pmid: null,
			sources: ["openalex"],
		});
		assert.equal(isBiomedicalRecord(completeNonBio), false);

		const biomedMissingPmid = makeRecord({
			recordId: "Rbio",
			title: "Biomedical Record Missing PMID",
			doi: "10.1000/biomed.nopmid",
			venue: "Nature Medicine",
			abstract: "Full abstract present.",
			oaStatus: "gold",
			openAccessPdf: "https://example.org/bio.pdf",
			citationCount: 15,
			pmid: null,
			sources: ["europepmc"],
		});
		assert.equal(isBiomedicalRecord(biomedMissingPmid), true);

		const needsEnrich = Array.from({ length: 109 }, (_, i) =>
			makeRecord({
				recordId: `RE${i + 1}`,
				title: `Paper Missing Abstract ${i + 1}`,
				doi: `10.1000/oa.${i + 1}`,
				abstract: null,
				oaStatus: null,
				sources: ["openalex"],
			}),
		);

		let active = 0;
		let peakActive = 0;
		const chunkSizes: number[] = [];
		const seenDois = new Set<string>();
		const queryLog: QueryLogEntry[] = [];

		await enrichRecordsByDoiBatch({
			records: [completeNonBio, biomedMissingPmid, ...needsEnrich],
			batchOpenAlexLookupFn: async (dois) => {
				active += 1;
				if (active > peakActive) peakActive = active;
				chunkSizes.push(dois.length);
				for (const d of dois) seenDois.add(d);
				await new Promise((resolve) => setTimeout(resolve, 20));
				active -= 1;
				return dois.includes("10.1000/oa.1")
					? [{ doi: "https://doi.org/10.1000/oa.1", is_retracted: true, open_access: { oa_status: "gold" } }]
					: [];
			},
			logReceipt: () => undefined,
			queryLog,
		});

		assert.equal(seenDois.has("10.1145/complete.cs"), false, "complete non-biomed record must skip OpenAlex");
		assert.equal(seenDois.has("10.1000/biomed.nopmid"), true, "biomedical record without pmid must still enter OpenAlex");
		assert.deepEqual(chunkSizes.sort((a, b) => b - a), [50, 50, 10]);
		assert.ok(peakActive >= 2, `expected concurrent OpenAlex batches (>=2), got peak=${peakActive}`);

		const retractedRec = needsEnrich[0]!;
		assert.equal(retractedRec.retracted, true);
		assert.equal(retractedRec.integrity, "retracted");
		assert.equal(retractedRec.integrityNotices.some((n) => n.type === "retraction" && n.source === "openalex"), true);
	});

	it("4. Phased pipeline runs OpenAlex BEFORE Unpaywall (skipping OA/repo/pmcid DOIs with concurrency >= 2), runs delta pass for citation-resolved DOIs, and exposes details.stageTimingsMs (not in summaryText)", async (t) => {
		const ws = makeTempWorkspace();
		t.after(() => rmSync(ws, { recursive: true, force: true }));
		const slug = "phased-perf";

		const records: CanonicalRecord[] = [
			makeRecord({ recordId: "R1", title: "OpenAlex Gold OA Paper", doi: "10.1000/oa.gold", abstract: null, oaStatus: null }),
			makeRecord({ recordId: "R2", title: "Zenodo Dataset Preprint", doi: "10.5281/zenodo.111111", abstract: "Zenodo abstract.", oaStatus: null }),
			makeRecord({ recordId: "R3", title: "arXiv Official Prefix Paper", doi: "10.48550/arXiv.2401.12345", abstract: "arXiv abstract.", oaStatus: null }),
			makeRecord({ recordId: "R4", title: "PMC Indexed Paper", doi: "10.1000/pmc.paper", pmcid: "PMC999999", abstract: "PMC abstract.", oaStatus: null }),
			makeRecord({ recordId: "R5", title: "Closed Paper Alpha", doi: "10.1000/closed.1", abstract: null, oaStatus: null }),
			makeRecord({ recordId: "R6", title: "Closed Paper Beta", doi: "10.1000/closed.2", abstract: null, oaStatus: null }),
			makeRecord({ recordId: "R7", title: "Closed Paper Gamma", doi: "10.1000/closed.3", abstract: null, oaStatus: null }),
			makeRecord({
				recordId: "R8",
				title: "Novel Citation Lookup Breakthrough Study",
				authors: ["Yılmaz, A."],
				year: 2024,
				doi: null,
				doiResolution: "unresolved",
				abstract: null,
			}),
		];
		writeSeedInventory(ws, slug, records);

		const timeline: string[] = [];
		const arxivBatchInputs: string[][] = [];
		const unpaywallQueried: string[] = [];
		const integrityQueried: string[] = [];
		let uwActive = 0;
		let uwPeak = 0;

		const result = await runBatchReconcile(
			{ workspace: ws, slug, skipSciDb: true },
			{
				unpaywallEmail: "researcher@example.org",
				batchOpenAlexLookupFn: async (dois) => {
					timeline.push(`openalex_start:${dois.join(",")}`);
					await new Promise((resolve) => setTimeout(resolve, 25));
					timeline.push(`openalex_end:${dois.join(",")}`);
					return dois.includes("10.1000/oa.gold")
						? [{ doi: "https://doi.org/10.1000/oa.gold", open_access: { oa_status: "gold" }, best_oa_location: { pdf_url: "https://example.org/gold.pdf" } }]
						: [];
				},
				batchArxivLookupFn: async (dois) => {
					arxivBatchInputs.push(dois);
					return new Map(dois.map((d) => [d, { status: "not_found" as const, method: "semanticscholar-batch" as const }]));
				},
				integrityCheckFn: async (params) => {
					const dois = params.query.split(",");
					integrityQueried.push(...dois);
					return { results: dois.map((doi) => ({ doi, status: "clean", isRetracted: false, notices: [] })) };
				},
				searchFn: async (params) => {
					if (params.source === "crossref") {
						return {
							results: [{ title: "Novel Citation Lookup Breakthrough Study", authors: ["Yılmaz, A."], year: 2024, doi: "10.1000/newly.solved" }],
						};
					}
					if (params.source === "unpaywall") {
						timeline.push(`unpaywall:${params.query}`);
						unpaywallQueried.push(params.query);
						uwActive += 1;
						if (uwActive > uwPeak) uwPeak = uwActive;
						await new Promise((resolve) => setTimeout(resolve, 25));
						uwActive -= 1;
						return { results: [{ isOpenAccess: false }] };
					}
					return { results: [] };
				},
			},
		);

		// OpenAlex completed BEFORE any Unpaywall request started
		const lastOpenAlexEnd = timeline.map((e, idx) => (e.startsWith("openalex_end:") ? idx : -1)).filter((i) => i >= 0).pop()!;
		const firstUnpaywall = timeline.findIndex((e) => e.startsWith("unpaywall:"));
		assert.ok(lastOpenAlexEnd < firstUnpaywall, `OpenAlex must finish before Unpaywall; timeline=${timeline.join(" -> ")}`);

		// Unpaywall skipped OpenAlex-OA (R1), Zenodo (R2), arXiv prefix (R3), PMCID (R4) — queried only closed + delta!
		assert.equal(unpaywallQueried.includes("10.1000/oa.gold"), false);
		assert.equal(unpaywallQueried.includes("10.5281/zenodo.111111"), false);
		assert.equal(unpaywallQueried.includes("10.48550/arXiv.2401.12345"), false);
		assert.equal(unpaywallQueried.includes("10.1000/pmc.paper"), false);
		assert.deepEqual([...unpaywallQueried].sort(), ["10.1000/closed.1", "10.1000/closed.2", "10.1000/closed.3", "10.1000/newly.solved"]);
		assert.ok(uwPeak >= 2, `expected concurrent Unpaywall workers (>=2), got peak=${uwPeak}`);

		// runArxivPipeline skipped Zenodo prefix
		assert.equal(arxivBatchInputs.flat().includes("10.5281/zenodo.111111"), false);

		// Delta pass ran Integrity for newly citation-resolved DOI
		assert.equal(integrityQueried.includes("10.1000/newly.solved"), true);

		// stageTimingsMs present on result and absent from LLM summaryText
		assert.equal(typeof result.stageTimingsMs.totalMs, "number");
		assert.equal(typeof result.stageTimingsMs.waveAMs, "number");
		assert.equal(typeof result.stageTimingsMs.waveBMs, "number");
		assert.equal(typeof result.stageTimingsMs.openAlexBatchMs, "number");
		assert.equal(result.summaryText.includes("stageTimingsMs"), false);

		// Also verify registered Pi tool returns details.stageTimingsMs
		const tools = new Map<string, Tool & { execute?: (...args: unknown[]) => Promise<{ details: Record<string, unknown>; content: Array<{ text: string }> }> }>();
		registerBatchReconcileTool({ registerTool(tool: Tool) { tools.set(tool.name, tool as never); } } as never);
		writeSeedInventory(ws, "tool-timings", [makeRecord({ recordId: "R1", title: "Tool Timings Check Paper", doi: null, doiResolution: "unresolved", sources: ["yoktez"] })]);
		const execRes = await tools.get("katip_kimlik_uzlastir")!.execute!("tc-1", { slug: "tool-timings", skipSciDb: true }, undefined, undefined, { cwd: ws });
		assert.ok(execRes.details.stageTimingsMs && typeof (execRes.details.stageTimingsMs as Record<string, unknown>).totalMs === "number");
		assert.equal(execRes.content[0]!.text.includes("stageTimingsMs"), false);
	});

	it("5. SciDB diet skips OA/repo prefixes and oaLandingUrl, skips immediately when infra-blocked, trips immediately on ISP network block, and enforces stage time budget", async () => {
		const landingRec = makeRecord({ recordId: "R1", title: "Has OA Landing", doi: "10.1000/has.landing", oaLandingUrl: "https://repo.example.org/landing" });
		assert.equal(hasAlternativeAccess(landingRec), true);

		// 5a. Prefix filtering + oaLandingUrl exclusion + immediate trip on ISP network block (1 call, not 3)
		const recordsA = [
			landingRec,
			makeRecord({ recordId: "R2", title: "arXiv DOI", doi: "10.48550/arXiv.2401.55555" }),
			makeRecord({ recordId: "R3", title: "Zenodo DOI", doi: "10.5281/zenodo.77777" }),
			makeRecord({ recordId: "R4", title: "Figshare DOI", doi: "10.6084/m9.figshare.7" }),
			makeRecord({ recordId: "R5", title: "OSF DOI", doi: "10.17605/OSF.IO/XYZ" }),
			makeRecord({ recordId: "R6", title: "Paywalled One", doi: "10.1000/pay.1" }),
			makeRecord({ recordId: "R7", title: "Paywalled Two", doi: "10.1000/pay.2" }),
			makeRecord({ recordId: "R8", title: "Paywalled Three", doi: "10.1000/pay.3" }),
		];
		const scidbQueriedA: string[] = [];
		const waveBA = await reconcileWaveB({
			records: recordsA,
			unpaywallEmail: "",
			queryLog: [],
			logReceipt: () => undefined,
			searchFn: async (params) => {
				if (params.source === "scidb") {
					scidbQueriedA.push(params.query);
					throw new SciDbBlockedError("SciDB'ye hiçbir resmî ayna üzerinden ulaşılamadı: annas-archive.gl (ECONNRESET)");
				}
				return { results: [] };
			},
		});
		assert.deepEqual(scidbQueriedA, ["10.1000/pay.1"]);
		assert.equal(waveBA.scidbErrors, 1);
		assert.equal(waveBA.scidbBlocked, 2);

		// 5b. Shared infra-block cooldown causes 0 SciDB calls on next reconcile
		const recordsB = [
			makeRecord({ recordId: "R9", title: "Paywalled Four", doi: "10.1000/pay.4" }),
			makeRecord({ recordId: "R10", title: "Paywalled Five", doi: "10.1000/pay.5" }),
		];
		let scidbCallsB = 0;
		const waveBB = await reconcileWaveB({
			records: recordsB,
			unpaywallEmail: "",
			queryLog: [],
			logReceipt: () => undefined,
			searchFn: async (params) => {
				if (params.source === "scidb") scidbCallsB += 1;
				return { results: [] };
			},
		});
		assert.equal(scidbCallsB, 0);
		assert.equal(waveBB.scidbBlocked, 2);

		// Explicit markScidbInfraBlocked also skips immediately after reset
		resetScidbInfraBlockForTests();
		markScidbInfraBlocked("ISP reset");
		let scidbCallsC = 0;
		await reconcileWaveB({
			records: [makeRecord({ recordId: "R11", title: "Paywalled Six", doi: "10.1000/pay.6" })],
			unpaywallEmail: "",
			queryLog: [],
			logReceipt: () => undefined,
			searchFn: async (params) => {
				if (params.source === "scidb") scidbCallsC += 1;
				return { results: [] };
			},
		});
		assert.equal(scidbCallsC, 0);

		// 5c. Stage time budget enforcement (aborts promptly within budget)
		resetScidbInfraBlockForTests();
		const recordsBudget = [1, 2, 3, 4].map((n) => makeRecord({ recordId: `RB${n}`, title: `Slow SciDB ${n}`, doi: `10.1000/slow.${n}` }));
		const t0 = Date.now();
		let budgetCalls = 0;
		const waveBBudget = await reconcileWaveB({
			records: recordsBudget,
			unpaywallEmail: "",
			scidbBudgetMs: 60,
			queryLog: [],
			logReceipt: () => undefined,
			searchFn: async (params) => {
				if (params.source === "scidb") {
					budgetCalls += 1;
					await new Promise((resolve) => setTimeout(resolve, 250));
					return { mode: "doi", results: [], doiNotInSciDb: true };
				}
				return { results: [] };
			},
		});
		const elapsed = Date.now() - t0;
		assert.equal(budgetCalls, 1);
		assert.ok(elapsed < 220, `SciDB budget should abort well before 250ms mock delay, elapsed=${elapsed}ms`);
		assert.equal(waveBBudget.scidbBlocked, 4);
		assert.equal(waveBBudget.scidbBudgetSkipped, 4);
		const budgetStats = summarizeAccessChannelStats(recordsBudget, { unpaywallEmail: "", skipSciDb: false, integrityErrors: 0 });
		assert.match(budgetStats.scidb.detail, /4 süre bütçesiyle atlandı/);
		assert.equal(budgetStats.scidb.detail.includes("devre kesiciyle atlandı"), false);
	});

	it("6. resolveArxivIdsFromRecords batches 55 arXiv IDs into 2 calls (50+5) and maps DOIs back by normalized ID; resolveMissingDoisByCitation enforces soft budget", async () => {
		assert.equal(ARXIV_ID_BATCH_SIZE, 50);
		const candidates = Array.from({ length: 55 }, (_, i) => {
			const id = `2401.${String(i + 1).padStart(5, "0")}`;
			return makeRecord({
				recordId: `A${i + 1}`,
				title: `Preprint Paper ${i + 1}`,
				doi: null,
				arxivId: i === 0 ? `${id}v2` : id,
			});
		});

		const calls: Array<{ query: string; limit?: number }> = [];
		const queryLog: QueryLogEntry[] = [];
		const attempted = await resolveArxivIdsFromRecords({
			candidates,
			totalWork: candidates.length,
			queryLog,
			logReceipt: () => undefined,
			searchFn: async (params) => {
				calls.push({ query: params.query, limit: params.limit });
				const ids = params.query.split(",");
				return {
					results: ids.map((id) => ({
						arxiv_id: id,
						doi: `10.1000/arxiv.${id}`,
						venue: "Published Venue",
					})),
				};
			},
		});

		assert.equal(calls.length, 2);
		assert.equal(calls[0]!.query.split(",").length, 50);
		assert.equal(calls[0]!.limit, 50);
		assert.equal(calls[1]!.query.split(",").length, 5);
		assert.equal(calls[1]!.limit, 5);
		assert.equal(candidates[0]!.doi, "10.1000/arxiv.2401.00001");
		assert.equal(candidates[54]!.doi, "10.1000/arxiv.2401.00055");
		assert.equal(attempted.has("2401.00001"), true);

		// Citation lookup soft budget stops early when slow
		const slowCandidates = Array.from({ length: 12 }, (_, i) =>
			makeRecord({ recordId: `C${i + 1}`, title: `Long Enough Citation Study Title Number ${i + 1}`, doi: null, doiResolution: "unresolved" }),
		);
		let citCalls = 0;
		const citRes = await resolveMissingDoisByCitation({
			records: slowCandidates,
			totalMissing: slowCandidates.length,
			queryLog: [],
			budgetMs: 45,
			logReceipt: () => undefined,
			searchFn: async () => {
				citCalls += 1;
				await new Promise((resolve) => setTimeout(resolve, 35));
				return { results: [] };
			},
		});
		assert.equal(citRes.budgetExhausted, true);
		assert.ok(citCalls < 12, `expected citation budget to stop early, got ${citCalls} calls`);
	});

	it("7. SciDB passes per-DOI AbortSignal, aborts on timeout & outer cancel, trips on 1 cold timeout, and survives 1 warm timeout", async () => {
		const records = [1, 2].map((n) => makeRecord({ recordId: `AS${n}`, title: `Abort Test ${n}`, doi: `10.1000/abort.${n}` }));
		const receivedSignals: AbortSignal[] = [];
		const abortedOnCall: boolean[] = [];
		const summary = await reconcileWaveB({
			records,
			unpaywallEmail: "",
			scidbBudgetMs: 500,
			scidbPerDoiTimeoutMs: 40,
			queryLog: [],
			logReceipt: () => undefined,
			searchFn: async (params) => {
				if (params.source !== "scidb") return { results: [] };
				assert.ok(params.signal instanceof AbortSignal, "SciDB searchFn must receive a per-DOI AbortSignal");
				receivedSignals.push(params.signal);
				return await new Promise((_resolve, reject) => {
					params.signal!.addEventListener(
						"abort",
						() => {
							abortedOnCall.push(true);
							reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
						},
						{ once: true },
					);
				});
			},
		});
		assert.equal(receivedSignals.length, 1, "1 cold timeout must trip breaker immediately");
		assert.equal(receivedSignals[0]!.aborted, true, "DOI #1 AbortSignal must be aborted on timeout");
		assert.deepEqual(abortedOnCall, [true]);
		assert.equal(summary.scidbErrors, 1);
		assert.equal(summary.scidbBlocked, 1);
		assert.equal(isScidbInfraBlocked(), true);

		// Outer AbortSignal cancels child DOI signal and rejects cleanly
		resetScidbInfraBlockForTests();
		const outer = new AbortController();
		let childSignal: AbortSignal | undefined;
		await assert.rejects(
			() =>
				reconcileWaveB({
					records: [makeRecord({ recordId: "AO1", title: "Outer Cancel", doi: "10.1000/outer.1" })],
					unpaywallEmail: "",
					queryLog: [],
					signal: outer.signal,
					logReceipt: () => undefined,
					searchFn: async (params) => {
						childSignal = params.signal;
						setTimeout(() => outer.abort(), 15);
						return await new Promise(() => undefined);
					},
				}),
			/iptal edildi/u,
		);
		assert.equal(childSignal?.aborted, true);
	});

	it("8. SciDB uses larger cold-start timeout for DOI #1 and shorter warm timeout for subsequent DOIs", async () => {
		assert.equal(SCIDB_STAGE_BUDGET_MS, 30_000, `expected bounded 30s stage budget, got ${SCIDB_STAGE_BUDGET_MS}`);
		assert.equal(SCIDB_COLD_FIRST_DOI_TIMEOUT_MS, 10_000, `expected bounded 10s cold DOI #1 timeout, got ${SCIDB_COLD_FIRST_DOI_TIMEOUT_MS}`);
		assert.ok(SCIDB_PER_DOI_TIMEOUT_MS === 8_000 && SCIDB_PER_DOI_TIMEOUT_MS < SCIDB_COLD_FIRST_DOI_TIMEOUT_MS);

		const records = [1, 2, 3].map((n) => makeRecord({ recordId: `CW${n}`, title: `Cold Warm ${n}`, doi: `10.1000/cw.${n}` }));
		const seenSignals: AbortSignal[] = [];
		const summary = await reconcileWaveB({
			records,
			unpaywallEmail: "",
			scidbBudgetMs: 1_000,
			scidbColdFirstDoiTimeoutMs: 140,
			scidbPerDoiTimeoutMs: 40,
			queryLog: [],
			logReceipt: () => undefined,
			searchFn: async (params) => {
				if (params.source !== "scidb") return { results: [] };
				seenSignals.push(params.signal!);
				if (params.query === "10.1000/cw.1") {
					await new Promise((resolve) => setTimeout(resolve, 75));
					return { mode: "doi", results: [{ pdfUrl: "https://example.org/cold1.pdf" }] };
				}
				if (params.query === "10.1000/cw.2") {
					await new Promise((resolve) => setTimeout(resolve, 120));
					return { mode: "doi", results: [{ pdfUrl: "https://example.org/late2.pdf" }] };
				}
				return { mode: "doi", results: [], doiNotInSciDb: true };
			},
		});
		assert.equal(summary.scidbFound, 1);
		assert.equal(summary.scidbErrors, 1);
		assert.equal(summary.scidbNotFound, 1);
		assert.equal(summary.scidbBlocked, 0);
		assert.equal(seenSignals[0]!.aborted, false);
		assert.equal(seenSignals[1]!.aborted, true);
		assert.equal(seenSignals[2]!.aborted, false);
	});

	it("9. Single transient ECONNRESET/ETIMEDOUT does not trip breaker after 1 DOI; 3 consecutive or allMirrorsExhausted opens breaker", async () => {
		const recsRecover = [1, 2, 3].map((n) => makeRecord({ recordId: `TR${n}`, title: `Transient ${n}`, doi: `10.1000/tr.${n}` }));
		const queriedRecover: string[] = [];
		const resRecover = await reconcileWaveB({
			records: recsRecover,
			unpaywallEmail: "",
			queryLog: [],
			logReceipt: () => undefined,
			searchFn: async (params) => {
				if (params.source !== "scidb") return { results: [] };
				queriedRecover.push(params.query);
				if (params.query === "10.1000/tr.1") throw new Error("fetch failed: ECONNRESET");
				if (params.query === "10.1000/tr.2") return { mode: "doi", results: [{ pdfUrl: "https://example.org/tr2.pdf" }] };
				throw new Error("ETIMEDOUT on single mirror");
			},
		});
		assert.deepEqual(queriedRecover, ["10.1000/tr.1", "10.1000/tr.2", "10.1000/tr.3"]);
		assert.equal(resRecover.scidbErrors, 2);
		assert.equal(resRecover.scidbFound, 1);
		assert.equal(resRecover.scidbBlocked, 0);
		assert.equal(isScidbInfraBlocked(), false);

		const recsThree = [1, 2, 3, 4, 5].map((n) => makeRecord({ recordId: `T3_${n}`, title: `Three Fail ${n}`, doi: `10.1000/t3.${n}` }));
		const queriedThree: string[] = [];
		const resThree = await reconcileWaveB({
			records: recsThree,
			unpaywallEmail: "",
			queryLog: [],
			logReceipt: () => undefined,
			searchFn: async (params) => {
				if (params.source !== "scidb") return { results: [] };
				queriedThree.push(params.query);
				throw new Error("socket hang up: ECONNRESET");
			},
		});
		assert.deepEqual(queriedThree, ["10.1000/t3.1", "10.1000/t3.2", "10.1000/t3.3"]);
		assert.equal(resThree.scidbErrors, 3);
		assert.equal(resThree.scidbBlocked, 2);
		assert.equal(resThree.scidbBudgetSkipped, 0);
		assert.equal(isScidbInfraBlocked(), false);
		const cbStats = summarizeAccessChannelStats(recsThree, { unpaywallEmail: "", skipSciDb: false, integrityErrors: 0 });
		assert.match(cbStats.scidb.detail, /3 hata, 2 devre kesiciyle atlandı/);

		const recsExhausted = [1, 2, 3].map((n) => makeRecord({ recordId: `EX${n}`, title: `Exhausted ${n}`, doi: `10.1000/ex.${n}` }));
		const queriedExhausted: string[] = [];
		const resExhausted = await reconcileWaveB({
			records: recsExhausted,
			unpaywallEmail: "",
			queryLog: [],
			logReceipt: () => undefined,
			searchFn: async (params) => {
				if (params.source !== "scidb") return { results: [] };
				queriedExhausted.push(params.query);
				throw Object.assign(new SciDbBlockedError("all mirrors failed without interactive browser"), {
					allMirrorsExhausted: true,
					infraBlocked: false,
				});
			},
		});
		assert.deepEqual(queriedExhausted, ["10.1000/ex.1"]);
		assert.equal(resExhausted.scidbErrors, 1);
		assert.equal(resExhausted.scidbBlocked, 2);
		assert.equal(isScidbInfraBlocked(), false);
	});
});
