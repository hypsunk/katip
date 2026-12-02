import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { assertSafeDocxSlug, getDocxReportCandidates, tryResolveDocxReportPath } from "../src/docx/report-paths.js";
import { parseKatipWorkspace } from "../src/docx/parser.js";
import { formatPreflightReportTurkish, runYokTezPreflight } from "../src/docx/preflight.js";
import { validateResumeRequest } from "../src/commands/research.js";
import {
	assembleThesis,
	createRun,
	formatBibliography,
	formatSingleReference,
	initThesisWorkspace,
	resolveCitekeysInMarkdown,
	verifyReferencesIntegrity,
} from "../scripts/lib/research/index.mjs";
import { searchChemRxiv } from "../extensions/research-tools/databases/science-database-chemrxiv.js";
import { runBatchScrape } from "../extensions/research-tools/engine/batch-scrape.js";

test("BUG-01 & BUG-15: path traversal slugs rejected in DOCX and thesis; scrape included in candidates", () => {
	for (const bad of ["../kacak-slug", "a/b", "a\\b", "..", "foo..bar"]) {
		assert.throws(() => assertSafeDocxSlug(bad));
	}
	const dir = mkdtempSync(join(tmpdir(), "katip-audit-bug01-"));
	try {
		assert.throws(() => tryResolveDocxReportPath(dir, "../escape"), /Geçersiz DOCX/);
		assert.throws(() => initThesisWorkspace({ workspace: dir, slug: "../escape", title: "X" }), /Geçersiz tez/u);
		assert.ok(getDocxReportCandidates("my-slug").includes("outputs/my-slug-scrape.md"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("BUG-02: thesis assembler cleans quick-scan metadata, strips integrity tags, and rewrites (#1, #2)", () => {
	const dir = mkdtempSync(join(tmpdir(), "katip-audit-bug02-"));
	try {
		mkdirSync(join(dir, "outputs"), { recursive: true });
		writeFileSync(
			join(dir, "outputs", "demo-hizli.md"),
			[
				"# Kuantum Pil İncelemesi",
				"",
				"## Doğrudan Yanıt",
				"Kuantum pillerde süper-emilim hız avantajı kanıtlanmıştır (#1, #2).",
				"",
				"## Kaynakça",
				"1. Quach, J. Q. ve ark. Superabsorption in an organic microcavity. Science Advances, 2022. https://doi.org/10.1126/sciadv.abk3160 (bütünlük: clean)",
				"2. Ferraro, D. ve ark. High-Power Collective Charging of a Solid-State Quantum Battery. Physical Review Letters, 2018. https://doi.org/10.1103/physrevlett.120.117702 (bütünlük: clean)",
			].join("\n"),
			"utf8",
		);
		initThesisWorkspace({ workspace: dir, slug: "demo-tez", title: "Demo Tez", fromLiteratureSlug: "demo", degree: "Yüksek Lisans" });
		const out = assembleThesis({ workspace: dir, slug: "demo-tez", citationStyle: "apa" });
		const md = readFileSync(join(dir, out.outputPath), "utf8");
		assert.doesNotMatch(md, /\(bütünlük:/u);
		assert.doesNotMatch(md, /\(#1, #2\)/u);
		assert.match(md, /Quach.*2022/u);
		assert.match(md, /Ferraro.*2018/u);
		assert.equal(out.consistency.stats.orphanReferences.length, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("BUG-03 & BUG-07: single-newline bibliography preserved in parser and YÖK Tez preflight omits DergiPark blind check", () => {
	const dir = mkdtempSync(join(tmpdir(), "katip-audit-bug03-"));
	try {
		mkdirSync(join(dir, "outputs"), { recursive: true });
		const reportPath = join(dir, "outputs", "test-rep.md");
		writeFileSync(
			reportPath,
			[
				"# Test Raporu",
				"",
				"## Giriş",
				"Örnek metin (LeCun, 2015).",
				"",
				"## Kaynakça",
				"LeCun, Y. (2015). Deep learning. Nature, 521, 436–444.",
				"Vaswani, A. (2017). Attention is all you need. NeurIPS.",
			].join("\n"),
			"utf8",
		);
		const ir = parseKatipWorkspace({ workspace: dir, slug: "test-rep", reportPath });
		const bib = ir.sections.find((s) => /kaynakça/i.test(s.title));
		assert.ok(bib);
		const paras = bib!.blocks.filter((b) => b.type === "paragraph");
		assert.equal(paras.length, 2);

		const pre = runYokTezPreflight(ir);
		assert.equal(pre.kind, "yok-tez");
		const formatted = formatPreflightReportTurkish(pre);
		assert.match(formatted, /YÖK Tez Ön Kontrol Raporu/u);
		assert.doesNotMatch(formatted, /Kör Hakemlik/u);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("BUG-04 & BUG-08: CSL article/review mapping, TR locale terms, sequential IEEE/Vancouver, and locator preservation", () => {
	const entries = [
		{
			citekey: "lecun2015deep",
			type: "article",
			title: "Deep learning",
			authors: ["Yann LeCun", "Yoshua Bengio", "Geoffrey Hinton"],
			year: 2015,
			venue: "Nature",
			volume: "521",
			issue: "7553",
			pages: "436--444",
			doi: "10.1038/nature14539",
		},
		{
			citekey: "vaswani2017",
			type: "review",
			title: "Attention Is All You Need",
			authors: ["Ashish Vaswani"],
			year: 2017,
			venue: "Advances in Neural Information Processing Systems",
			url: "https://arxiv.org/abs/1706.03762",
		},
	];
	const apa1 = formatSingleReference(entries[0]!, { style: "apa", locale: "tr-TR" });
	assert.doesNotMatch(apa1, /\bİçinde\b/u);
	assert.doesNotMatch(apa1, /--/u);
	assert.match(apa1, /436[-–]444/u);
	const apa2 = formatSingleReference(entries[1]!, { style: "apa", locale: "tr-TR" });
	assert.doesNotMatch(apa2, /\[G\.g\./u);
	assert.doesNotMatch(apa2, /gönderen/u);

	const ieee = formatBibliography(entries, { style: "ieee", locale: "tr-TR", nosort: true });
	assert.match(ieee.entries[0]!.text, /^\[1\].*Nature/u);
	assert.match(ieee.entries[1]!.text, /^\[2\]/u);
	const van = formatBibliography(entries, { style: "vancouver", locale: "tr-TR", nosort: true });
	assert.match(van.entries[0]!.text, /^1\./u);
	assert.match(van.entries[1]!.text, /^2\./u);

	for (const style of ["apa", "isnad", "ieee", "vancouver", "numeric"] as const) {
		const resolved = resolveCitekeysInMarkdown("Metin [@lecun2015deep, s. 438].", entries, {
			style,
			appendBibliography: false,
		});
		assert.match(resolved.markdown, /s\. 438/u, `locator dropped for style=${style}: ${resolved.markdown}`);
	}
});

test("BUG-05: validateResumeRequest auto-resolves workflow when omitted and rejects mismatch", () => {
	const dir = mkdtempSync(join(tmpdir(), "katip-audit-bug05-"));
	try {
		const created = createRun({ workspace: dir, workflow: "derinarastir", topic: "Test Topic" });
		const auto = validateResumeRequest({ workspace: dir, workflow: undefined, slug: created.slug, rest: [], sessionFlags: false });
		assert.equal(auto.workflow, "derinarastir");
		assert.throws(
			() => validateResumeRequest({ workspace: dir, workflow: "literatur", slug: created.slug, rest: [], sessionFlags: false }),
			/iş akışına ait/u,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("BUG-09: ChemRxiv Cloudflare challenge returns blocked envelope and scrape skips unconfigured lens/dimensions", async () => {
	const origFetch = globalThis.fetch;
	globalThis.fetch = (async () =>
		new Response("<html><title>Just a moment...</title><script src='/cdn-cgi/challenge-platform/'></script></html>", {
			status: 403,
			headers: { "content-type": "text/html", "cf-mitigated": "challenge" },
		})) as typeof fetch;
	try {
		const res = await searchChemRxiv({ query: "quantum battery", limit: 3 });
		assert.equal(res.blocked, true);
		assert.equal(res.status, "blocked");
	} finally {
		globalThis.fetch = origFetch;
	}

	const dir = mkdtempSync(join(tmpdir(), "katip-audit-bug09-"));
	const origLens = process.env.LENS_API_KEY;
	const origDim = process.env.DIMENSIONS_API_KEY;
	delete process.env.LENS_API_KEY;
	delete process.env.DIMENSIONS_API_KEY;
	try {
		const called: string[] = [];
		await runBatchScrape(
			{
				workspace: dir,
				slug: "battery-check",
				turkishDirect: "kuantum pil",
				englishDirect: "quantum battery",
				skipSciDb: true,
				exportFormats: [],
			},
			{
				unpaywallEmail: null,
				searchFn: async (p) => {
					called.push(p.source);
					return { results: [] };
				},
			},
		);
		assert.equal(called.includes("lens"), false);
		assert.equal(called.includes("dimensions"), false);
		assert.equal(called.includes("eric"), false);
		assert.equal(existsSync(join(dir, "outputs", "battery-check-scrape.provenance.md")), true);
	} finally {
		if (origLens !== undefined) process.env.LENS_API_KEY = origLens;
		if (origDim !== undefined) process.env.DIMENSIONS_API_KEY = origDim;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("BUG-11: DataCite arXiv verification, Crossref 429 OpenAlex fallback, and TR Dizin institutional unverified status", async () => {
	const fakeFetch = (async (input: string | URL | Request) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.hostname === "api.datacite.org") {
			return new Response(
				JSON.stringify({
					data: {
						id: "10.48550/arxiv.1706.03762",
						attributes: {
							doi: "10.48550/arxiv.1706.03762",
							titles: [{ title: "Attention Is All You Need" }],
							creators: [{ familyName: "Vaswani", givenName: "Ashish" }],
							publicationYear: 2017,
							publisher: "arXiv",
						},
					},
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}
		if (url.hostname === "api.crossref.org") {
			if (url.pathname.includes("/works") && url.search.includes("query")) {
				return new Response(JSON.stringify({ message: { items: [] } }), { status: 200, headers: { "content-type": "application/json" } });
			}
			return new Response("Too Many Requests", { status: 429 });
		}
		if (url.hostname === "api.openalex.org") {
			if (url.searchParams.get("filter")?.startsWith("doi:")) {
				return new Response(
					JSON.stringify({
						results: [
							{
								doi: "https://doi.org/10.1038/nature14539",
								title: "Deep learning",
								publication_year: 2015,
								authorships: [{ author: { display_name: "Yann LeCun" } }],
								primary_location: { source: { display_name: "Nature" } },
							},
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			return new Response(JSON.stringify({ results: [] }), { status: 200, headers: { "content-type": "application/json" } });
		}
		return new Response("not found", { status: 404 });
	}) as typeof fetch;

	const report = await verifyReferencesIntegrity(
		[
			{ citekey: "vaswani", doi: "10.48550/arXiv.1706.03762", title: "Attention Is All You Need", authors: ["Ashish Vaswani"], year: 2017 },
			{ citekey: "lecun", doi: "10.1038/nature14539", title: "Deep learning", authors: ["Yann LeCun"], year: 2015 },
			{ citekey: "trdizin1", title: "Türkiye Eğitim Raporu", url: "https://search.trdizin.gov.tr/tr/yayin/detay/12345" },
		],
		{ fetchFn: fakeFetch, cachePath: join(tmpdir(), "nonexistent-rw-cache.csv"), allowRetractionWatchDownload: false },
	);

	assert.equal(report.results[0]?.status, "verified");
	assert.ok(report.results[0]?.sourcesChecked.includes("datacite"));
	assert.equal(report.results[1]?.status, "verified");
	assert.ok(report.results[1]?.sourcesChecked.includes("openalex"));
	assert.equal(report.results[2]?.status, "unverified");
	assert.equal(report.results[2]?.suspectedHallucination, undefined);
});
