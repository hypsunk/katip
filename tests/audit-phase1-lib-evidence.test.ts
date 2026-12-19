import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { formatBibliography } from "../scripts/lib/research/csl-formatter.mjs";
import { verifyReferencesIntegrity } from "../scripts/lib/research/doi-integrity.mjs";
import {
	lintRenderedReport,
	sha256,
	validateEvidenceBundleSync,
} from "../scripts/lib/research/index.mjs";

const DOC_TEXT = "İddia: Model MMLU testinde güçlüdür.";
const PAGE_TEXT = "Giriş satırı. Model MMLU testinde güçlüdür. Sonuç satırı.";
const QUOTE = "Model MMLU testinde güçlüdür.";

function createEvidenceWorkspace() {
	const root = mkdtempSync(join(tmpdir(), "katip-phase1-evidence-"));
	writeFileSync(join(root, "draft.md"), DOC_TEXT, "utf8");
	mkdirSync(join(root, "draft.md.sources"), { recursive: true });
	const artifactText = JSON.stringify({ kind: "pages", pages: [{ page: 1, text: PAGE_TEXT }] });
	writeFileSync(join(root, "draft.md.sources", "page1.json"), artifactText, "utf8");
	return { root, artifactHash: sha256(artifactText) };
}

function makeEvidenceBundle(ws: { artifactHash: string }, overrides: Record<string, unknown> = {}) {
	const start = PAGE_TEXT.indexOf(QUOTE);
	return {
		schemaVersion: 1,
		documentDigest: sha256(DOC_TEXT),
		sources: [
			{ id: "s1", url: "https://example.org/a", title: "Çalışma A", integrity: "clean", integrityEvidenceRef: "n0" },
		],
		snapshots: [
			{
				id: "n0",
				sourceId: "s1",
				origin: "tool_output",
				scope: "selected_passages",
				capturedAt: "2026-11-02T09:00:00Z",
				artifactPath: "draft.md.sources/page1.json",
				contentHash: ws.artifactHash,
				complete: false,
				completenessEvidence: "bütünlük makbuzu",
				toolCallId: "tc0",
			},
			{
				id: "n1",
				sourceId: "s1",
				origin: "tool_output",
				scope: "full_text",
				capturedAt: "2026-11-02T09:00:01Z",
				artifactPath: "draft.md.sources/page1.json",
				contentHash: ws.artifactHash,
				complete: true,
				completenessEvidence: "tam metin",
				toolCallId: "tc1",
			},
		],
		passages: [
			{
				id: "p1",
				snapshotId: "n1",
				quote: QUOTE,
				quoteHash: sha256(QUOTE),
				locator: { kind: "page_text", page: 1, start, end: start + QUOTE.length },
			},
		],
		claims: [{ id: "c1", text: "Model başka bir veri kümesinde de güçlüdür.", critical: false }],
		assessments: [
			{
				id: "a1",
				claimId: "c1",
				sourceId: "s1",
				snapshotId: "n1",
				assessment: "assessed",
				verdict: "does_not_address",
				scope: "full_text",
				rationale: "Tam metin incelendi; iddiayı ele almıyor.",
				passageRefs: ["p1"],
				assessedCoverage: 1,
				assessor: { kind: "agent", id: "verifier" },
			},
		],
		...overrides,
	};
}

function validate(ws: { root: string }, bundle: unknown) {
	writeFileSync(join(ws.root, "draft.md.claims.proposed.json"), JSON.stringify(bundle), "utf8");
	return validateEvidenceBundleSync({
		workspace: ws.root,
		documentPath: "draft.md",
		proposalPath: "draft.md.claims.proposed.json",
	});
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

test("LIB-01: does_not_address validates passage existence, snapshotId, and verified match", () => {
	const ws = createEvidenceWorkspace();
	try {
		const validRes = validate(ws, makeEvidenceBundle(ws));
		assert.equal(validRes.verdict, "PASS");
		assert.deepEqual(validRes.diagnostics, []);

		const missingRef = validate(ws, makeEvidenceBundle(ws, {
			assessments: [{ ...makeEvidenceBundle(ws).assessments[0], passageRefs: ["p-fabricated"] }],
		}));
		assert.notEqual(missingRef.verdict, "PASS");
		assert.ok(missingRef.diagnostics.some((d) => d.code === "E_REF_PASSAGE_MISSING"));

		const wrongSnapshot = validate(ws, makeEvidenceBundle(ws, {
			passages: [{ ...makeEvidenceBundle(ws).passages[0], id: "p0", snapshotId: "n0" }],
			assessments: [{ ...makeEvidenceBundle(ws).assessments[0], passageRefs: ["p0"] }],
		}));
		assert.notEqual(wrongSnapshot.verdict, "PASS");
		assert.ok(wrongSnapshot.diagnostics.some((d) => d.code === "E_PASSAGE_REF_INVALID"));

		const fabricatedQuote = "Tam metinde olmayan uydurma cümle.";
		const unverified = validate(ws, makeEvidenceBundle(ws, {
			passages: [{
				id: "p-bad",
				snapshotId: "n1",
				quote: fabricatedQuote,
				quoteHash: sha256(fabricatedQuote),
				locator: { kind: "page_text", page: 1, start: 0, end: fabricatedQuote.length },
			}],
			assessments: [{ ...makeEvidenceBundle(ws).assessments[0], passageRefs: ["p-bad"] }],
		}));
		assert.notEqual(unverified.verdict, "PASS");
		assert.ok(unverified.diagnostics.some((d) => d.code === "E_PASSAGE_UNVERIFIED"));
	} finally {
		rmSync(ws.root, { recursive: true, force: true });
	}
});

test("LIB-02: DOI-less branch honors metadataRetracted and Retraction Watch lookup on resolvedDoi", async () => {
	const dir = mkdtempSync(join(tmpdir(), "katip-phase1-doi-"));
	const cachePath = join(dir, "retraction-watch.csv");
	const retDoi = "10.1000/ret-fuzzy.2022";
	const eocDoi = "10.1000/eoc-fuzzy.2023";
	const mismatchRetDoi = "10.1000/mismatch-ret.2021";
	writeFileSync(
		cachePath,
		[
			"Record ID,Title,Subject,Institution,Date,Reason,RetractionDOI,OriginalPaperDOI,RetractionNature,Paywalled,Notes",
			`1,Fuzzy Retracted Paper,CS,Uni A,2023/04/10,Data Fabrication,10.1000/notice.1,${retDoi},Retraction,No,`,
			`2,Fuzzy Concern Paper,CS,Uni B,2024/01/05,Concerns about Results,10.1000/notice.2,${eocDoi},Expression of concern,No,`,
			`3,Mismatch Retracted Paper,CS,Uni C,2022/09/15,Plagiarism,10.1000/notice.3,${mismatchRetDoi},Retraction,No,`,
		].join("\n"),
		"utf8",
	);

	try {
		// !fuzzy offline branch respects metadataRetracted (retracted / isRetracted + invalid rawDoi)
		const offlineReport = await verifyReferencesIntegrity(
			[
				{ citekey: "metaNoDoi", title: "Offline Retracted", retracted: true },
				{ citekey: "metaBadDoi", title: "Invalid DOI Retracted", doi: "not-a-doi", isRetracted: true },
			],
			{ offlineOnly: true, cachePath, checkJournals: false },
		);
		assert.equal(offlineReport.summary.retracted, 2);
		assert.equal(offlineReport.summary.unverified, 0);
		for (const item of offlineReport.results) {
			assert.equal(item.status, "retracted");
			assert.equal(item.isRetracted, true);
			assert.ok(item.notices.some((n) => n.type === "retraction" && n.source === "metadata"));
		}

		// fuzzy online branch checks Retraction Watch on resolvedDoi and metadataRetracted
		const cleanDoi = "10.1000/clean-fuzzy.2024";
		const crItems = [
			{ DOI: retDoi, title: ["Fuzzy Retracted Paper"], author: [{ family: "Alpha", given: "A" }], issued: { "date-parts": [[2022]] } },
			{ DOI: eocDoi, title: ["Fuzzy Concern Paper"], author: [{ family: "Beta", given: "B" }], issued: { "date-parts": [[2023]] } },
			{ DOI: cleanDoi, title: ["Clean Title Metadata Retracted"], author: [{ family: "Gamma", given: "C" }], issued: { "date-parts": [[2024]] } },
			{ DOI: mismatchRetDoi, title: ["Mismatch Retracted Paper"], author: [{ family: "Actual", given: "Z" }], issued: { "date-parts": [[2021]] } },
		];
		const fakeFetch = (async (input: string | URL | Request) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.hostname === "api.crossref.org") {
				const q = (url.searchParams.get("query.bibliographic") ?? "").toLowerCase();
				const matched = crItems.filter((item) => q.includes(item.title[0].toLowerCase().slice(0, 12)));
				return jsonResponse({ status: "ok", message: { items: matched } });
			}
			if (url.hostname === "api.openalex.org") return jsonResponse({ results: [] });
			throw new Error(`Unexpected fetch: ${url.toString()}`);
		}) as typeof fetch;

		const onlineReport = await verifyReferencesIntegrity(
			[
				{ citekey: "fRet", title: "Fuzzy Retracted Paper", authors: ["A Alpha"], year: 2022 },
				{ citekey: "fEoc", title: "Fuzzy Concern Paper", authors: ["B Beta"], year: 2023 },
				{ citekey: "fMeta", title: "Clean Title Metadata Retracted", authors: ["C Gamma"], year: 2024, isRetracted: true },
				{ citekey: "fMis", title: "Mismatch Retracted Paper", authors: ["WrongAuthor"], year: 2021 },
			],
			{ offlineOnly: false, cachePath, fetchFn: fakeFetch, mailto: "test@example.org", checkJournals: false },
		);

		assert.equal(onlineReport.summary.retracted, 3);
		assert.equal(onlineReport.summary.concern, 1);

		const fRet = onlineReport.results[0];
		assert.equal(fRet?.status, "retracted");
		assert.equal(fRet?.isRetracted, true);
		assert.equal(fRet?.resolvedDoi, retDoi);
		assert.equal(fRet?.retractionWatch?.reason, "Data Fabrication");
		assert.ok(fRet?.sourcesChecked.includes("retraction-watch"));
		assert.ok(fRet?.notices.some((n) => n.type === "retraction" && n.source === "retraction-watch"));

		const fEoc = onlineReport.results[1];
		assert.equal(fEoc?.status, "concern");
		assert.equal(fEoc?.isRetracted, false);
		assert.ok(fEoc?.notices.some((n) => n.type === "expression_of_concern" && n.source === "retraction-watch"));

		const fMeta = onlineReport.results[2];
		assert.equal(fMeta?.status, "retracted");
		assert.equal(fMeta?.isRetracted, true);
		assert.ok(fMeta?.notices.some((n) => n.type === "retraction" && n.source === "metadata"));

		const fMis = onlineReport.results[3];
		assert.equal(fMis?.status, "retracted");
		assert.equal(fMis?.isRetracted, true);
		assert.ok(fMis?.notices.some((n) => n.type === "retraction" && n.source === "retraction-watch"));
		assert.ok(fMis?.notices.some((n) => n.type === "metadata_mismatch"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("LIB-02b: DOI-less Retraction Watch lookup never downgrades metadata_mismatch below its rank", async () => {
	const dir = mkdtempSync(join(tmpdir(), "katip-phase1-doi-rank-"));
	const cachePath = join(dir, "retraction-watch.csv");
	const corrDoi = "10.1000/mismatch-corr.2022";
	const eocDoi = "10.1000/mismatch-eoc.2023";
	const retDoi = "10.1000/mismatch-ret.2021";
	writeFileSync(
		cachePath,
		[
			"Record ID,Title,Subject,Institution,Date,Reason,RetractionDOI,OriginalPaperDOI,RetractionNature,Paywalled,Notes",
			`1,Mismatch Corrected Paper,CS,Uni A,2023/02/01,Error in Data,10.1000/notice.c,${corrDoi},Correction,No,`,
			`2,Mismatch Concern Paper,CS,Uni B,2024/03/01,Concerns about Results,10.1000/notice.e,${eocDoi},Expression of concern,No,`,
			`3,Mismatch Retracted Paper,CS,Uni C,2022/09/15,Plagiarism,10.1000/notice.r,${retDoi},Retraction,No,`,
		].join("\n"),
		"utf8",
	);
	try {
		const crItems = [
			{ DOI: corrDoi, title: ["Mismatch Corrected Paper"], author: [{ family: "Actual", given: "A" }], issued: { "date-parts": [[2022]] } },
			{ DOI: eocDoi, title: ["Mismatch Concern Paper"], author: [{ family: "Actual", given: "B" }], issued: { "date-parts": [[2023]] } },
			{ DOI: retDoi, title: ["Mismatch Retracted Paper"], author: [{ family: "Actual", given: "C" }], issued: { "date-parts": [[2021]] } },
		];
		const fakeFetch = (async (input: string | URL | Request) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.hostname === "api.crossref.org") {
				const q = (url.searchParams.get("query.bibliographic") ?? "").toLowerCase();
				return jsonResponse({ status: "ok", message: { items: crItems.filter((item) => q.includes(item.title[0].toLowerCase())) } });
			}
			if (url.hostname === "api.openalex.org") return jsonResponse({ results: [] });
			throw new Error(`Unexpected fetch: ${url.toString()}`);
		}) as typeof fetch;

		const report = await verifyReferencesIntegrity(
			[
				{ citekey: "misCorr", title: "Mismatch Corrected Paper", authors: ["WrongAuthor"], year: 2022 },
				{ citekey: "misEoc", title: "Mismatch Concern Paper", authors: ["WrongAuthor"], year: 2023 },
				{ citekey: "misRet", title: "Mismatch Retracted Paper", authors: ["WrongAuthor"], year: 2021 },
			],
			{ offlineOnly: false, cachePath, fetchFn: fakeFetch, mailto: "test@example.org", checkJournals: false },
		);

		assert.equal(report.summary.metadataMismatch, 2);
		assert.equal(report.summary.retracted, 1);
		assert.equal(report.summary.concern, 0);
		assert.equal(report.summary.corrected, 0);

		const misCorr = report.results[0];
		assert.equal(misCorr?.status, "metadata_mismatch");
		assert.equal(misCorr?.isRetracted, false);
		assert.ok(misCorr?.notices.some((n) => n.type === "correction" && n.source === "retraction-watch"));
		assert.ok(misCorr?.notices.some((n) => n.type === "metadata_mismatch"));

		const misEoc = report.results[1];
		assert.equal(misEoc?.status, "metadata_mismatch");
		assert.equal(misEoc?.isRetracted, false);
		assert.ok(misEoc?.notices.some((n) => n.type === "expression_of_concern" && n.source === "retraction-watch"));
		assert.ok(misEoc?.notices.some((n) => n.type === "metadata_mismatch"));

		const misRet = report.results[2];
		assert.equal(misRet?.status, "retracted");
		assert.equal(misRet?.isRetracted, true);
		assert.ok(misRet?.notices.some((n) => n.type === "retraction" && n.source === "retraction-watch"));
		assert.ok(misRet?.notices.some((n) => n.type === "metadata_mismatch"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("LIB-04: output-linter accepts IEEE [N] bibliography entries alongside N. entries", () => {
	const formatted = formatBibliography(
		[
			{ id: "__bib_1", title: "Birinci Çalışma", authors: ["Ayşe Yılmaz"], year: 2024, venue: "IEEE Access" },
			{ id: "__bib_2", title: "İkinci Çalışma", authors: ["Mehmet Kaya"], year: 2025, venue: "NeurIPS" },
		],
		{ style: "ieee", locale: "tr", nosort: true },
	);
	const ieeeReport = [
		"# Sistemli Literatür İncelemesi",
		"",
		"## Sentez",
		"",
		"Birinci bulgu doğrulandı [1]. İkinci bulgu tutarlıydı [2].",
		"",
		"## Kaynakça",
		"",
		`${formatted.entries[0]?.text} — bütünlük: clean`,
		`${formatted.entries[1]?.text} — bütünlük: clean`,
	].join("\n");

	const okRes = lintRenderedReport(ieeeReport, { requireCitations: true, language: "tr" });
	assert.equal(okRes.ok, true, `Unexpected errors: ${JSON.stringify(okRes.errors)}`);
	assert.deepEqual(okRes.errors.filter((e) => e.code === "E_LINT_ORPHAN_CITATION"), []);

	const orphanReport = [
		"# Rapor",
		"",
		"## Sentez",
		"",
		"Yalnız birinci ve olmayan üçüncü kaynak anıldı [1, 3].",
		"",
		"## Kaynakça",
		"",
		"[1] A. Yılmaz, \"Birinci Çalışma,\" 2024.",
		"[2] M. Kaya, \"Yetim Çalışma,\" 2025.",
		"[3](https://example.org/link-not-entry)",
		"[4]: https://example.org/ref-def-not-entry",
		"[5]   ",
	].join("\n");
	const orphanRes = lintRenderedReport(orphanReport, { requireCitations: true, language: "tr" });
	const orphanMsgs = orphanRes.errors.filter((e) => e.code === "E_LINT_ORPHAN_CITATION").map((e) => e.message);
	assert.ok(orphanMsgs.some((m) => m.includes("[3]")));
	assert.ok(orphanMsgs.some((m) => m.includes("#2")));

	const mixedReport = [
		"# Rapor",
		"",
		"## Sentez",
		"",
		"Her iki numaralandırma da tanınır [1, 2].",
		"",
		"## Kaynakça",
		"",
		"1. Yılmaz A. Birinci. 2024.",
		"  [2] M. Kaya, \"İkinci,\" 2025.",
	].join("\n");
	const mixedRes = lintRenderedReport(mixedReport, { requireCitations: true, language: "tr" });
	assert.equal(mixedRes.ok, true, `Unexpected errors: ${JSON.stringify(mixedRes.errors)}`);
});
