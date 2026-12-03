import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
	formatIntegrityReportTurkish,
	retractionWatchIndexFromCsv,
	verifyReferencesIntegrity,
} from "../scripts/lib/research/doi-integrity.mjs";

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function makeTempCsv(rows: string[]): { dir: string; cachePath: string } {
	const dir = mkdtempSync(join(tmpdir(), "katip-doi-integrity-"));
	const cachePath = join(dir, "retraction-watch.csv");
	const header = "Record ID,Title,Subject,Institution,Date,Reason,RetractionDOI,OriginalPaperDOI,RetractionNature,Paywalled,Notes";
	writeFileSync(cachePath, [header, ...rows].join("\n"), "utf8");
	return { dir, cachePath };
}

test("verifyReferencesIntegrity: doğrulanmış DOI, uydurma/404 DOI, concern, corrected ve DOI'siz kayıt", async () => {
	const cleanDoi = "10.1038/nature14539";
	const fakeDoi = "10.9999/hallucinated-llm-2026";
	const concernDoi = "10.1136/bmj.concern.2024";
	const correctedDoi = "10.1000/erratum.2023";

	const crossrefRecords: Record<string, Record<string, unknown>> = {
		[cleanDoi]: { DOI: cleanDoi, title: ["Deep learning"] },
		[concernDoi]: {
			DOI: concernDoi,
			"updated-by": [{
				DOI: "10.1136/bmj.eoc.2025",
				type: "expression_of_concern",
				label: "Expression of Concern",
				source: "publisher",
				updated: { "date-parts": [[2025, 4, 15]] },
			}],
		},
		[correctedDoi]: {
			DOI: correctedDoi,
			"updated-by": [{
				DOI: "10.1000/erratum.notice.2024",
				type: "correction",
				label: "Correction",
				source: "publisher",
				updated: { "date-parts": [[2024, 2, 1]] },
			}],
		},
	};

	const requestedUrls: string[] = [];
	const fakeFetch = (async (input: string | URL | Request) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		requestedUrls.push(url.toString());
		if (url.hostname === "api.crossref.org") {
			if (url.pathname === "/works") {
				const dois = (url.searchParams.get("filter") ?? "")
					.split(",")
					.map((part) => part.trim())
					.filter((part) => part.toLowerCase().startsWith("doi:"))
					.map((part) => part.slice(4).toLowerCase());
				const items = dois.flatMap((d) => (crossrefRecords[d] ? [crossrefRecords[d]] : []));
				return jsonResponse({ status: "ok", message: { items } });
			}
			const doi = decodeURIComponent(url.pathname.replace(/^\/works\//, "")).toLowerCase();
			if (crossrefRecords[doi]) {
				return jsonResponse({ status: "ok", message: crossrefRecords[doi] });
			}
			return jsonResponse({ status: "error" }, 404);
		}
		if (url.hostname === "api.datacite.org") {
			return jsonResponse({ errors: [{ status: "404", title: "Not found" }] }, 404);
		}
		if (url.hostname === "api.openalex.org") {
			return jsonResponse({ results: [] });
		}
		throw new Error(`Beklenmeyen istek: ${url.toString()}`);
	}) as typeof fetch;

	const missingCache = join(tmpdir(), `katip-nonexistent-${Date.now()}.csv`);
	const report = await verifyReferencesIntegrity(
		[
			{ citekey: "lecun2015", title: "Deep learning", doi: `https://doi.org/${cleanDoi.toUpperCase()}` },
			{ citekey: "uydurma2026", title: "Uydurma Makale", doi: `doi:${fakeDoi}` },
			{ citekey: "endise2024", title: "Endişeli Çalışma", doi: concernDoi },
			{ citekey: "duzeltme2023", title: "Düzeltilmiş Çalışma", doi: correctedDoi },
			{ citekey: "kitap2020", title: "DOI'siz Kitap", url: "https://example.org/kitap" },
		],
		{ fetchFn: fakeFetch, cachePath: missingCache, mailto: "test@example.org", checkDoiLess: false },
	);

	assert.equal(report.retractionWatchLoaded, false);
	assert.equal(report.retractionWatchCount, 0);
	assert.deepEqual(report.summary, {
		total: 5,
		verified: 1,
		retracted: 0,
		concern: 1,
		corrected: 1,
		notFound: 1,
		unverified: 1,
		metadataMismatch: 0,
		journalWarnings: 0,
	});
	assert.equal(report.results[0]?.status, "verified");
	assert.equal(report.results[0]?.doi, cleanDoi);
	assert.equal(report.results[0]?.crossrefTitle, "Deep learning");
	assert.deepEqual(report.results[0]?.sourcesChecked, ["crossref"]);

	assert.equal(report.results[1]?.status, "not_found");
	assert.match(report.results[1]?.reason ?? "", /Crossref/);

	assert.equal(report.results[2]?.status, "concern");
	assert.equal(report.results[2]?.notices[0]?.type, "expression_of_concern");
	assert.equal(report.results[2]?.notices[0]?.date, "2025-04-15");

	assert.equal(report.results[3]?.status, "corrected");
	assert.equal(report.results[3]?.notices[0]?.type, "correction");

	assert.equal(report.results[4]?.status, "unverified");
	assert.equal(report.results[4]?.doi, undefined);
	assert.match(report.results[4]?.reason ?? "", /DOI eksik/);
	// 4 benzersiz Crossref DOI'si tek toplu /works?filter=... çağrısında sorgulanır;
	// Crossref'te bulunmayan fakeDoi için DataCite -> OpenAlex yedeği denenir (toplam 3 çağrı).
	assert.equal(requestedUrls.length, 3);
	assert.equal(requestedUrls.filter((u) => u.startsWith("https://api.crossref.org/works?")).length, 1);
	assert.equal(requestedUrls.filter((u) => u.startsWith("https://api.datacite.org/dois/")).length, 1);
	assert.equal(requestedUrls.filter((u) => u.startsWith("https://api.openalex.org/works?")).length, 1);

	const formatted = formatIntegrityReportTurkish(report);
	assert.match(formatted, /Kaynak Bütünlük ve DOI Doğrulama Raporu/);
	assert.match(formatted, /Toplam kaynak: 5/);
	assert.match(formatted, /@uydurma2026/);
	assert.match(formatted, /@endise2024/);
	assert.match(formatted, /@kitap2020/);
});

test("verifyReferencesIntegrity: çevrimdışı kipte yalnızca yerel Retraction Watch CSV taranır", async () => {
	const retractedDoi = "10.1002/retracted.2020";
	const concernDoi = "10.1002/concern.2021";
	const cleanDoi = "10.1038/clean.2022";
	const { dir, cachePath } = makeTempCsv([
		`1,Retracted Study,Medicine,Uni A,2021/05/06,Falsification of Data,10.1002/ret.2021,${retractedDoi.toUpperCase()},Retraction,No,`,
		`2,Concern Study,Biology,Uni B,2022/08/09,Concerns about Data,10.1002/eoc.2022,${concernDoi},Expression of concern,No,`,
	]);

	let fetchCalls = 0;
	const forbiddenFetch = (async () => {
		fetchCalls += 1;
		throw new Error("Çevrimdışı kipte ağ çağrısı yapılmamalı");
	}) as typeof fetch;

	try {
		const report = await verifyReferencesIntegrity(
			[
				{ citekey: "ret2020", title: "Retracted Study", doi: retractedDoi },
				{ citekey: "eoc2021", title: "Concern Study", doi: concernDoi },
				{ citekey: "clean2022", title: "Clean Study", doi: cleanDoi },
				{ citekey: "nodoi", title: "No DOI" },
			],
			{ offlineOnly: true, cachePath, fetchFn: forbiddenFetch },
		);

		assert.equal(fetchCalls, 0);
		assert.equal(report.retractionWatchLoaded, true);
		assert.equal(report.retractionWatchCount, 2);
		assert.deepEqual(report.summary, {
			total: 4,
			verified: 0,
			retracted: 1,
			concern: 1,
			corrected: 0,
			notFound: 0,
			unverified: 2,
			metadataMismatch: 0,
			journalWarnings: 0,
		});
		assert.equal(report.results[0]?.status, "retracted");
		assert.equal(report.results[0]?.isRetracted, true);
		assert.deepEqual(report.results[0]?.retractionWatch, {
			reason: "Falsification of Data",
			nature: "Retraction",
		});
		assert.equal(report.results[0]?.notices[0]?.source, "retraction-watch");
		assert.equal(report.results[0]?.notices[0]?.date, "2021-05-06");

		assert.equal(report.results[1]?.status, "concern");
		assert.equal(report.results[2]?.status, "unverified");
		assert.match(report.results[2]?.reason ?? "", /Çevrimdışı/);
		assert.equal(report.results[3]?.status, "unverified");

		const formatted = formatIntegrityReportTurkish(report);
		assert.match(formatted, /GERİ ÇEKİLMİŞ/);
		assert.match(formatted, /Falsification of Data/);
		assert.match(formatted, /yüklü \(2 kayıt\)/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("verifyReferencesIntegrity: Crossref ağ hatasında yerel Retraction Watch önbelleğine düşer", async () => {
	const retractedDoi = "10.1016/retracted.offline.fallback";
	const unknownOnlineDoi = "10.1016/unreachable.2025";
	const { dir, cachePath } = makeTempCsv([
		`10,Fallback Paper,Chemistry,Uni C,2023/11/02,Plagiarism of Article,10.1016/notice.2023,${retractedDoi},Retraction,No,`,
	]);

	const failingFetch = (async () => {
		throw new TypeError("fetch failed: ECONNREFUSED");
	}) as typeof fetch;

	try {
		const report = await verifyReferencesIntegrity(
			[
				{ citekey: "fallbackRet", title: "Fallback Paper", doi: retractedDoi },
				{ citekey: "unreachable", title: "Unreachable Paper", doi: unknownOnlineDoi },
			],
			{ offlineOnly: false, cachePath, fetchFn: failingFetch },
		);

		assert.equal(report.retractionWatchLoaded, true);
		assert.equal(report.retractionWatchCount, 1);
		assert.deepEqual(report.summary, {
			total: 2,
			verified: 0,
			retracted: 1,
			concern: 0,
			corrected: 0,
			notFound: 0,
			unverified: 1,
			metadataMismatch: 0,
			journalWarnings: 0,
		});
		assert.equal(report.results[0]?.status, "retracted");
		assert.equal(report.results[0]?.isRetracted, true);
		assert.match(report.results[0]?.reason ?? "", /Retraction Watch önbelleği/);
		assert.match(report.results[0]?.error ?? "", /ECONNREFUSED/);

		assert.equal(report.results[1]?.status, "unverified");
		assert.match(report.results[1]?.error ?? "", /ECONNREFUSED/);
		assert.ok(report.notes.some((note) => note.includes("yerel Retraction Watch önbelleğine düşüldü")));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("retractionWatchIndexFromCsv tırnaklı virgülleri ve BOM önekini doğru ayrıştırır", () => {
	const csv = [
		"\uFEFFRecord ID,Reason,RetractionDOI,OriginalPaperDOI,RetractionNature,RetractionDate",
		'42,"Duplication of Image, Data Fabrication",10.1000/ret.42,https://doi.org/10.1000/Orig.42,Retraction,2024/1/5',
	].join("\n");
	const index = retractionWatchIndexFromCsv(csv);
	const entry = index.get("10.1000/orig.42");
	assert.deepEqual(entry, {
		reason: "Duplication of Image, Data Fabrication",
		nature: "Retraction",
		noticeDoi: "10.1000/ret.42",
		date: "2024-01-05",
	});
});
