import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { Type } from "typebox";

import { checkDocumentConsistency } from "../scripts/lib/research/consistency-check.mjs";
import { formatBibliography, recordToCslItem } from "../scripts/lib/research/csl-formatter.mjs";
import {
	fetchCrossrefMessage,
	loadRetractionWatch,
	verifyReferencesIntegrity,
} from "../scripts/lib/research/doi-integrity.mjs";
import {
	areZenodoEquivalent,
	extractZenodoConceptDoi,
	foldTurkish,
	isZenodoDoi,
	recordFingerprint,
	strongIdentityKey,
} from "../scripts/lib/research/identity.mjs";
import { compareJournalNames, validateEntryJournal } from "../scripts/lib/research/journal-validation.mjs";
import { formatRepairFeedback } from "../scripts/lib/research/normalize-json.mjs";
import { lintRenderedReport } from "../scripts/lib/research/output-linter.mjs";
import {
	computeTitleSimilarity,
	extractAuthorSurnames,
	verifyDoiLessReference,
	verifyDoiMetadataMatch,
} from "../scripts/lib/research/reference-hallucination.mjs";
import {
	collectPublishedLibraryRecords,
	parseBibtex,
	parseCslJson,
	readReferenceLibrary,
	upsertRecordsToLibrary,
} from "../scripts/lib/research/reference-library.mjs";
import { renderAuxiliaryDoc } from "../scripts/lib/research/render-auxiliary.mjs";
import { checkAuxiliaryCitationBounds } from "../scripts/lib/research/render-auxiliary-extra.mjs";
import { assembleThesis, initThesisWorkspace } from "../scripts/lib/research/thesis-assembler.mjs";
import type { RunState } from "../scripts/lib/research/types.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");

function urlOf(input: string | URL | Request): string {
	return input instanceof Request ? input.url : String(input);
}

function makeTempWorkspace(prefix: string): string {
	return mkdtempSync(join(tmpdir(), `katip-${prefix}-`));
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});
}

describe("Lane 4 audit fixes — identity, references, integrity, linter, renderers, thesis, prompts", () => {
	it("BUG-WRT-01: treats Mermaid-only section as non-empty while still rejecting empty section or empty fence", () => {
		const rendered = renderAuxiliaryDoc({
			docKind: "karsilastir",
			slug: "kv-cache-compare",
			date: "2026-12-03",
			payload: {
				schemaVersion: 1,
				title: "KV Cache Yöntemleri",
				topic: "Uzun bağlam çıkarımı",
				matrix: [
					{
						source: "StreamingLLM [1]",
						claim: "Attention sink tokenlarını korur.",
						evidenceType: "Deneysel",
						caveats: "Uzun menzilli geri çağırma sınırlıdır.",
						confidence: "Yüksek",
					},
				],
				consensus: ["Bellek darboğazı KV önbelleğinden kaynaklanır [1]."],
				disagreements: ["Sıkıştırma oranı görevlere göre değişir."],
				uncertainties: ["1M bağlamda uzun dönem kararlılık."],
				diagramMermaid: "flowchart LR\n  A[Prompt] --> B[Sink Tokens]\n  B --> C[Window]",
				sources: [
					{
						title: "Efficient Streaming Language Models with Attention Sinks",
						url: "https://arxiv.org/abs/2309.17453",
						authors: ["Guangxuan Xiao"],
						year: 2023,
						venue: "ICLR",
						doi: "10.48550/arXiv.2309.17453",
					},
				],
			},
		});
		assert.equal(rendered.lint.ok, true);
		assert.match(rendered.markdown, /## Yöntem \/ Mimari Karşılaştırması/);
		assert.match(rendered.markdown, /```mermaid/);
		// BUG-WRT-18: pushSources reuses formatAuxSourceLine preserving full metadata
		assert.match(rendered.markdown, /Guangxuan Xiao — ICLR — 2023 — doi:10\.48550\/arXiv\.2309\.17453/);

		const emptySection = lintRenderedReport("# Başlık\n\n## Boş Bölüm\n\n## Dolu Bölüm\n\nGeçerli içerik cümlesi.\n", {
			requireCitations: false,
			language: "tr",
		});
		assert.equal(emptySection.ok, false);
		assert.ok(emptySection.errors.some((e: { code: string }) => e.code === "E_LINT_EMPTY_SECTION"));

		const emptyFence = lintRenderedReport("# Başlık\n\n## Şema\n\n```mermaid\n   \n```\n\n## Sonuç\n\nÖzet metni.\n", {
			requireCitations: false,
			language: "tr",
		});
		assert.equal(emptyFence.ok, false);
		assert.ok(emptyFence.errors.some((e: { code: string }) => e.code === "E_LINT_EMPTY_SECTION"));
	});

	it("BUG-WRT-03 & BUG-DEEP-15: folds NFD/combining-dot Turkish chars cleanly and resolves Zenodo concept/version DOIs", () => {
		const nfd = "Di\u0307abetes ve I\u0307stanbul Öğrencileri";
		const upper = "DİABETES VE İSTANBUL ÖĞRENCİLERİ";
		assert.equal(foldTurkish(nfd), foldTurkish(upper));
		assert.equal(foldTurkish(nfd).includes("\u0307"), false);
		assert.equal(computeTitleSimilarity("TİP 2 DİYABET YÖNETİMİ", "Ti\u0307p 2 Di\u0307yabet Yönetimi"), 1);

		assert.equal(isZenodoDoi("10.5281/zenodo.1234567"), true);
		assert.equal(isZenodoDoi("10.1038/s41586-024-00001-1"), false);

		const recV1 = {
			title: "Open Battery SOH Dataset",
			year: 2025,
			authors: ["Ahmet Yılmaz"],
			doi: "10.5281/zenodo.1000002",
			relatedIdentifiers: [{ relation: "isVersionOf", identifier: "10.5281/zenodo.1000001" }],
		};
		const recConcept = {
			title: "Open Battery SOH Dataset",
			year: 2025,
			authors: ["Ahmet Yılmaz"],
			doi: "10.5281/zenodo.1000001",
		};
		const recV2NoLink = {
			title: "Open Battery SOH Dataset",
			year: 2025,
			authors: ["Ahmet Yılmaz"],
			doi: "10.5281/zenodo.1000099",
		};
		assert.equal(extractZenodoConceptDoi(recV1), "10.5281/zenodo.1000001");
		assert.equal(areZenodoEquivalent(recV1, recConcept), true);
		assert.equal(areZenodoEquivalent(recConcept, recV2NoLink), true);
		assert.equal(recordFingerprint(recV1), recordFingerprint(recConcept));
		assert.equal(strongIdentityKey(recV1), strongIdentityKey(recConcept));
	});

	it("BUG-WRT-02 & BUG-WRT-04(a/b/d): strips affiliation parens, supports bilingual/original-title DOI matches, arXiv DataCite lookup, upstream error safety, and local/thesis priority", async () => {
		// BUG-WRT-02: strip parenthesized institution blocks
		const surnames = extractAuthorSurnames(["Ayşe Demir (Ankara Üniversitesi)", "Mehmet Kaya (TÜBİTAK)"]);
		assert.deepEqual(surnames, ["demir", "kaya"]);

		// BUG-WRT-04(a): original-title match + bilingual TR/EN journal match
		const origMatch = verifyDoiMetadataMatch(
			{
				title: "Yükseköğretimde Üretken Yapay Zekâ Kullanımı",
				authors: ["Ali Yılmaz", "Fatma Kaya"],
				year: 2024,
			},
			{
				title: ["Use of Generative Artificial Intelligence in Higher Education"],
				"original-title": ["Yükseköğretimde Üretken Yapay Zekâ Kullanımı"],
				author: [{ family: "Yılmaz", given: "Ali" }, { family: "Kaya", given: "Fatma" }],
				issued: { "date-parts": [[2024]] },
			},
			{ registry: "crossref" },
		);
		assert.equal(origMatch.matched, true);

		const bilingualMatch = verifyDoiMetadataMatch(
			{
				title: "Hemşirelik Öğrencilerinde Klinik Karar Verme Becerileri",
				authors: ["Elif Arslan", "Can Öztürk"],
				year: 2024,
			},
			{
				title: ["Clinical Decision Making Skills Among Nursing Students"],
				author: [{ family: "Arslan", given: "Elif" }, { family: "Öztürk", given: "Can" }],
				issued: { "date-parts": [[2024]] },
			},
			{ registry: "crossref" },
		);
		assert.equal(bilingualMatch.matched, true);
		assert.equal(bilingualMatch.bilingualMatch, true);

		// Same-language unrelated title MUST still trigger critical mismatch
		const mismatch = verifyDoiMetadataMatch(
			{
				title: "Quantum Error Correction on Surface Codes",
				authors: ["Jane Smith"],
				year: 2024,
			},
			{
				title: ["Marine Biodiversity in Mediterranean Seagrass Meadows"],
				author: [{ family: "Smith", given: "Jane" }],
				issued: { "date-parts": [[2024]] },
			},
			{ registry: "datacite" },
		);
		assert.equal(mismatch.matched, false);
		assert.equal(mismatch.status, "metadata_mismatch");
		assert.match(mismatch.reason ?? "", /DataCite/);

		// BUG-WRT-04(b): arXiv URL derives 10.48550/arxiv.<id> via DataCite
		const arxivRes = await verifyDoiLessReference(
			{
				title: "Direct Preference Optimization: Your Language Model is Secretly a Reward Model",
				authors: ["Rafael Rafailov", "Archit Sharma"],
				year: 2023,
				url: "https://arxiv.org/abs/2305.18290v2",
			},
			{
				fetchFn: (async (input: string | URL | Request) => {
					const u = urlOf(input);
					if (u.includes("api.datacite.org/dois/10.48550/arxiv.2305.18290")) {
						return jsonResponse({
							data: {
								attributes: {
									doi: "10.48550/arxiv.2305.18290",
									titles: [{ title: "Direct Preference Optimization: Your Language Model is Secretly a Reward Model" }],
									creators: [{ familyName: "Rafailov", givenName: "Rafael" }, { familyName: "Sharma", givenName: "Archit" }],
									publicationYear: 2023,
									publisher: "arXiv",
								},
							},
						});
					}
					return jsonResponse({}, 404);
				}) as typeof fetch,
			},
		);
		assert.equal(arxivRes.status, "verified");
		assert.equal(arxivRes.suspectedHallucination, false);

		// BUG-WRT-04(b): upstream rate-limit/errors yield unverified, NOT suspectedHallucination
		const erroredRes = await verifyDoiLessReference(
			{
				title: "Some Obscure Conference Paper Title Without DOI",
				authors: ["Ada Lovelace"],
				year: 2024,
			},
			{
				fetchFn: async () => new Response("rate limited", { status: 429 }),
			},
		);
		assert.equal(erroredRes.status, "unverified");
		assert.equal(erroredRes.suspectedHallucination, false);

		// BUG-WRT-04(d): local Turkish gov/thesis reference checked BEFORE partial conflict
		const govRes = await verifyDoiLessReference(
			{
				title: "Eğitimde Yapay Zekâ Politika Belgesi ve Eylem Planı",
				authors: ["Millî Eğitim Bakanlığı"],
				year: 2025,
				url: "https://www.meb.gov.tr/yapay-zeka-eylem-plani.pdf",
				publisher: "T.C. Millî Eğitim Bakanlığı",
			},
			{
				fetchFn: (async (input: string | URL | Request) => {
					const u = urlOf(input);
					if (u.includes("api.crossref.org")) {
						return jsonResponse({
							message: {
								items: [
									{
										DOI: "10.9999/unrelated",
										title: ["Eğitimde Yapay Zekâ Politika Belgesi İncelemesi"],
										author: [{ family: "UnrelatedAuthor", given: "X" }],
										issued: { "date-parts": [[2019]] },
									},
								],
							},
						});
					}
					return jsonResponse({ results: [], data: [] });
				}) as typeof fetch,
			},
		);
		assert.equal(govRes.suspectedHallucination, false);
		assert.notEqual(govRes.status, "metadata_mismatch");

		const thesisRes = await verifyDoiLessReference(
			{
				title: "Okul Öncesi Eğitimde Dijital Hikâyelerin Etkisi",
				authors: ["Zeynep Aydın"],
				year: 2023,
				type: "thesis",
				venue: "Gazi Üniversitesi Eğitim Bilimleri Enstitüsü",
			},
			{
				fetchFn: async () => jsonResponse({ message: { items: [] }, results: [], data: [] }),
			},
		);
		assert.equal(thesisRes.suspectedHallucination, false);
		assert.equal(thesisRes.status, "unverified");
	});

	it("BUG-LAB-03, BUG-WRT-04(c) & BUG-WRT-19b: retries single Crossref 429, falls back to DataCite/OpenAlex on 404, and sanitizes home path", async () => {
		const delays: number[] = [];
		let attempts = 0;
		const msg = await fetchCrossrefMessage("10.1000/test-retry", {
			maxAttempts: 3,
			baseDelayMs: 10,
			maxDelayMs: 50,
			sleepFn: async (ms: number) => { delays.push(ms); },
			fetchFn: async () => {
				attempts += 1;
				if (attempts === 1) return new Response("too many", { status: 429, headers: { "retry-after": "0" } });
				if (attempts === 2) return new Response("bad gateway", { status: 503 });
				return jsonResponse({ message: { DOI: "10.1000/test-retry", title: ["Retried OK"] } });
			},
		});
		assert.equal(attempts, 3);
		assert.equal(delays.length, 2);
		assert.deepEqual(msg?.title, ["Retried OK"]);

		// Crossref 404 -> DataCite fallback for unlisted DOI prefix (e.g. 10.17863/*)
		const integrity = await verifyReferencesIntegrity(
			[
				{
					title: "Cambridge Repository Dataset",
					authors: ["Alan Turing"],
					year: 2024,
					doi: "10.17863/cam.99999",
					venue: "Apollo - University of Cambridge Repository",
				},
			],
			{
				allowRetractionWatchDownload: false,
				cachePath: join(tmpdir(), "katip-missing-rw-cache.csv"),
				checkJournals: false,
				checkDoiLess: false,
				fetchFn: (async (input: string | URL | Request) => {
					const u = urlOf(input);
					if (u.includes("api.crossref.org")) return new Response("not found", { status: 404 });
					if (u.includes("api.datacite.org/dois/10.17863/cam.99999")) {
						return jsonResponse({
							data: {
								attributes: {
									doi: "10.17863/cam.99999",
									titles: [{ title: "Cambridge Repository Dataset" }],
									creators: [{ familyName: "Turing", givenName: "Alan" }],
									publicationYear: 2024,
									publisher: "Apollo - University of Cambridge Repository",
								},
							},
						});
					}
					return jsonResponse({ results: [] });
				}) as typeof fetch,
			},
		);
		assert.equal(integrity.results[0]?.status, "verified");
		assert.notEqual(integrity.results[0]?.status, "not_found");

		// BUG-WRT-19b: sanitize Windows, Linux & macOS absolute home dir paths regardless of host OS
		for (const samplePath of [
			"C:\\Users\\alice_secret\\.katip\\cache\\retraction-watch.csv",
			"/home/alice_secret/.katip/cache/retraction-watch.csv",
			"/Users/alice_secret/.katip/cache/retraction-watch.csv",
		]) {
			const rw = await loadRetractionWatch({ offlineOnly: true, cachePath: samplePath });
			assert.ok(rw.note, `expected offline note for ${samplePath}`);
			assert.equal(rw.note.includes("alice_secret"), false, `leaked username for ${samplePath}: ${rw.note}`);
			assert.match(rw.note, /~\/\.katip\/cache\/retraction-watch\.csv/);
		}
	});

	it("BUG-WRT-05, BUG-LAB-07 & BUG-DEEP-05: deduplicates doi.org/arXiv/local/missing-year library records and collects scoped/synthesis published records", () => {
		const ws = makeTempWorkspace("reflib");
		try {
			upsertRecordsToLibrary({
				workspace: ws,
				records: [
					{ title: "DPO Paper", url: "https://arxiv.org/html/2305.18290v1" },
					{ title: "Local Policy Report", url: "docs/policy.pdf" },
					{ title: "DOI URL Study", url: "https://doi.org/10.1145/1234567.1234568" },
				],
			});
			const lib1 = readReferenceLibrary(ws);
			assert.equal(lib1.entries.length, 3);
			assert.equal(lib1.entries.find((e: { title: string }) => e.title === "DOI URL Study")?.doi, "10.1145/1234567.1234568");

			// Enrich with canonical metadata, arXiv DataCite DOI, missing year filled, explicit citekey upgrading anon*
			upsertRecordsToLibrary({
				workspace: ws,
				records: [
					{
						citekey: "rafailov2023dpo",
						title: "Direct Preference Optimization",
						authors: ["Rafael Rafailov"],
						year: 2023,
						doi: "10.48550/arXiv.2305.18290",
						url: "https://arxiv.org/abs/2305.18290",
					},
					{
						citekey: "policy2025",
						title: "Local Policy Report",
						authors: ["MEB"],
						year: 2025,
						url: "docs/policy.pdf",
					},
					{
						title: "DOI URL Study",
						authors: ["Grace Hopper"],
						year: 2024,
						doi: "10.1145/1234567.1234568",
					},
				],
			});
			const lib2 = readReferenceLibrary(ws);
			assert.equal(lib2.entries.length, 3);
			const dpo = lib2.entries.find((e) => e.doi === "10.48550/arxiv.2305.18290");
			assert.equal(dpo?.citekey, "rafailov2023dpo");
			assert.equal(dpo?.year, 2023);

			// BUG-DEEP-05: collectPublishedLibraryRecords resolves synthesis included/cited IDs + scopedSources, excludes retracted
			const state = {
				slug: "test-run",
				steps: [],
			} as unknown as RunState;
			const inventory = {
				records: [
					{ recordId: "R1", title: "Included Study One", authors: ["A. One"], year: 2023, doi: "10.1000/r1", integrity: "clean" },
					{ recordId: "R2", title: "Cited Study Two", authors: ["B. Two"], year: 2024, doi: "10.1000/r2", integrity: "unknown" },
					{ recordId: "R3", title: "Retracted Study Three", authors: ["C. Three"], year: 2022, doi: "10.1000/r3", integrity: "retracted" },
					{ recordId: "R4", title: "Unselected Candidate Four", authors: ["D. Four"], year: 2021, doi: "10.1000/r4", integrity: "clean" },
				],
			};
			const collected = collectPublishedLibraryRecords(ws, state, {
				inventory,
				synthesis: { includedRecordIds: ["R1", "R3"], citedRecordIds: ["R2"] },
				scopedSources: [{ title: "Scoped Extra Study", doi: "10.1000/scoped", year: 2025 }],
			});
			const titles = collected.map((r) => r.title ?? "");
			assert.equal(titles.includes("Included Study One"), true);
			assert.equal(titles.includes("Cited Study Two"), true);
			assert.equal(titles.includes("Scoped Extra Study"), true);
			assert.equal(titles.includes("Retracted Study Three"), false);
			assert.equal(titles.includes("Unselected Candidate Four"), false);
		} finally {
			rmSync(ws, { recursive: true, force: true });
		}
	});

	it("BUG-WRT-12 & BUG-WRT-18: preserves thesis publisher/genre through library + thesis assembler + APA 7 CSL and validates thesis profile upfront", () => {
		const csl = recordToCslItem({
			title: "Yapay Zekâ Destekli Öğrenme Analitiği",
			authors: ["Ahmet Yılmaz"],
			year: 2024,
			type: "thesis",
			venue: "Ankara Üniversitesi",
			genre: "Yüksek Lisans Tezi",
		});
		assert.equal(csl.publisher, "Ankara Üniversitesi");
		assert.equal(csl["container-title"], undefined);
		const bib = formatBibliography([csl], { style: "apa", locale: "tr-TR" });
		assert.match(bib.entries[0]?.text ?? "", /Yüksek Lisans Tezi/);
		assert.match(bib.entries[0]?.text ?? "", /Ankara Üniversitesi/);

		const fromBib = parseBibtex(`@mastersthesis{yilmaz2024,
  author = {Yılmaz, Ahmet},
  title = {Yapay Zekâ Destekli Öğrenme Analitiği},
  school = {Ankara Üniversitesi},
  address = {Ankara},
  type = {Yüksek Lisans Tezi},
  year = {2024}
}`);
		assert.equal(fromBib[0]?.publisher, "Ankara Üniversitesi");
		assert.equal(fromBib[0]?.publisherPlace, "Ankara");
		assert.equal(fromBib[0]?.genre, "Yüksek Lisans Tezi");

		const fromCsl = parseCslJson([
			{
				id: "k1",
				type: "book",
				title: "Araştırma Yöntemleri",
				author: [{ family: "Karasar", given: "Niyazi" }],
				issued: { "date-parts": [[2020]] },
				publisher: "Nobel Akademik Yayıncılık",
				"publisher-place": "Ankara",
				edition: "35",
			},
		]);
		assert.equal(fromCsl[0]?.publisher, "Nobel Akademik Yayıncılık");
		assert.equal(fromCsl[0]?.edition, "35");

		const ws = makeTempWorkspace("thesis");
		try {
			assert.throws(
				() => initThesisWorkspace({ workspace: ws, slug: "deneme-tez", title: "Deneme", profile: "yok-tez" }),
				(err: { code?: string; message?: string }) =>
					err?.code === "E_THESIS_PROFILE_INVALID" && String(err?.message).includes("yok-varsayilan"),
			);

			writeFileSync(join(ws, "custom-profile.yaml"), "id: custom\nname: Custom\n", "utf8");
			const customInit = initThesisWorkspace({ workspace: ws, slug: "ozel-tez", title: "Özel Tez", profile: "custom-profile.yaml" });
			assert.equal(customInit.slug, "ozel-tez");

			const apaInit = initThesisWorkspace({ workspace: ws, slug: "apa-tez", title: "APA Tez", profile: "yok-varsayilan", citationStyle: "apa" });
			upsertRecordsToLibrary({
				workspace: ws,
				records: [
					{
						citekey: "yilmaz2024tez",
						title: "Türkçe Dil Modellerinde İnce Ayar",
						authors: ["Ahmet Yılmaz"],
						year: 2024,
						type: "thesis",
						publisher: "Kırşehir Ahi Evran Üniversitesi",
						genre: "Yüksek Lisans Tezi",
					},
				],
			});
			writeFileSync(
				join(ws, apaInit.dir, "bolum-01-giris.md"),
				"# 1. Giriş\n\nBu çalışma önemli bulgular sunar [@yilmaz2024tez].\n",
				"utf8",
			);
			const assembled = assembleThesis({ workspace: ws, slug: "apa-tez", citationStyle: "apa", locale: "tr-TR" });
			const outMd = readFileSync(join(ws, assembled.outputPath), "utf8");
			assert.match(outMd, /Yüksek Lisans Tezi/);
			assert.match(outMd, /Kırşehir Ahi Evran Üniversitesi/);
		} finally {
			rmSync(ws, { recursive: true, force: true });
		}
	});

	it("BUG-LAB-02 & BUG-WRT-07: skips Turkish decimal CIs, identifier brackets, unit-suffixed sizes, fenced Mermaid arrays, math, and single-source ozet refs", () => {
		const body = [
			"# Rapor",
			"",
			"## Bulgular",
			"",
			"Güven aralığı %95 GA [52,2; 63,8] ve aralık [12,5-18,9] olarak hesaplandı [1].",
			"Model boyutları LLaMA-[7,13,70]B ile `arr[0]` ve arr[99] indeksleri kullanıldı.",
			"Matematiksel ifade: $x_{[42]} + y_{[55]}$ ve blok:",
			"$$\\sum_{i \\in [10, 20]} a_i$$",
			"",
			"```mermaid",
			"xychart-beta",
			"  bar [118, 640, 245, 812]",
			"```",
			"",
			"## Kaynaklar",
			"",
			"1. Tek Kaynak — https://example.org/paper",
			"",
		].join("\n");

		const consistency = checkDocumentConsistency(body, { expectedCitationCount: 1 });
		assert.equal(consistency.ok, true);
		assert.equal(consistency.errors.length, 0);
		const bounds = checkAuxiliaryCitationBounds(body, 1, { docKind: "incele" });
		assert.equal(bounds.length, 0);

		// Genuine out-of-range citation [99] in multi-source doc is STILL caught
		const badBounds = checkAuxiliaryCitationBounds("## Bulgular\n\nDesteksiz atıf [99].\n\n## Kaynaklar\n\n1. A — https://a.test\n2. B — https://b.test\n", 2, { docKind: "karsilastir" });
		assert.equal(badBounds.length, 1);
		assert.equal(badBounds[0]?.code, "E_AUX_CITATION_OUT_OF_RANGE");

		// Single-source /ozetle allows quoted internal paper references [3], [6]
		const ozet = renderAuxiliaryDoc({
			docKind: "ozet",
			slug: "tek-makale",
			date: "2026-12-03",
			payload: {
				schemaVersion: 1,
				title: "Örnek Makale",
				source: "https://arxiv.org/abs/2305.18290",
				tierLabel: "Tam metin",
				claims: ["Makale önceki RLHF çalışmalarına [3], [6] atıf yaparak PPO adımını kaldırır."],
				context: "Önceki yaklaşımlar [11] ödül modeli gerektiriyordu.",
				keyPoints: ["Kapalı form kayıp fonksiyonu kullanılır."],
				limitations: ["Dağılım dışı tercihlerde aşırı uyum riski."],
				nextQuestions: ["Çevrimiçi DPO farkı nedir?"],
				assessment: "Güçlü ve tekrarlanabilir bir yöntem sunar.",
				sources: [{ title: "DPO", url: "https://arxiv.org/abs/2305.18290" }],
			},
		});
		assert.equal(ozet.lint.ok, true);
	});

	it("BUG-LAB-06 & BUG-DEEP-16: formats union literal errors concisely and replaces raw 'schema is false' with Turkish message", () => {
		const schema = Type.Object(
			{
				status: Type.Union([Type.Literal("uyumlu"), Type.Literal("uyumsuz"), Type.Literal("eksik")]),
				items: Type.Array(
					Type.Object({ name: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
				),
			},
			{ additionalProperties: false },
		);
		const res = formatRepairFeedback(schema, {
			status: "hatali",
			extraTop: 1,
			items: [{ name: "ok", bogusField: 2 }],
		});
		assert.equal(res.ok, false);
		assert.equal(res.feedback.includes("schema is false"), false);
		assert.match(res.feedback, /izin verilmeyen alan: extraTop/i);
		assert.match(res.feedback, /izin verilmeyen alan: bogusField/i);
		assert.match(res.feedback, /"uyumlu"/);
		assert.match(res.feedback, /"uyumsuz"/);
		assert.match(res.feedback, /"eksik"/);

		// Standalone `schema is false` (e.g. tuple overflow) is also mapped to clean Turkish
		const tupleSchema = Type.Tuple([Type.String()]);
		const tupleRes = formatRepairFeedback(tupleSchema, ["ok", "overflow"]);
		assert.equal(tupleRes.ok, false);
		assert.equal(tupleRes.feedback.includes("schema is false"), false);
	});

	it("BUG-LAB-13 & BUG-WRT-13: strips/demotes leading duplicate ## headings inside renderTaslak, renderDenetle, and renderOneri prose", () => {
		const taslak = renderAuxiliaryDoc({
			docKind: "taslak",
			slug: "baslik-temizligi",
			date: "2026-12-03",
			payload: {
				schemaVersion: 1,
				title: "Örnek Taslak",
				abstract: "## Özet\n\nBu makale yeni bir yöntem sunar.",
				problemStatement: "## 1. Problem Tanımı\n\nMevcut sistemler yavaştır.\n\n## Alt Başlık\n\nAyrıntılar burada yer alır.",
				relatedWork: "İlgili çalışmalar [1] incelenmiştir.",
				methodOrSynthesis: "Yöntem akışı tanımlanmıştır.",
				evidenceOrExperiments: "Deney sonuçları sunulmuştur.",
				limitations: "Örneklem sınırlıdır.",
				conclusion: "Sonuç olarak yöntem etkilidir.",
				sources: [{ title: "Kaynak 1", url: "https://example.org/1", year: 2024 }],
			},
		});
		assert.equal(taslak.lint.ok, true);
		assert.equal((taslak.markdown.match(/^## Özet$/gmu) ?? []).length, 1);
		assert.match(taslak.markdown, /^### Alt Başlık$/mu);

		const denetle = renderAuxiliaryDoc({
			docKind: "denetle",
			slug: "kod-denetim",
			date: "2026-12-03",
			payload: {
				schemaVersion: 1,
				title: "Kod Denetimi",
				paperRef: "paper.md",
				repoRef: "src/",
				summary: "## Özet\n\nAna kayıp fonksiyonunda bir tutarsızlık saptandı.",
				checks: [{ claim: "gamma=2", reported: "2.0", actualCode: "1.0", status: "uyumsuz", risk: "Yüksek" }],
				missingCode: [],
				unclearDefaults: [],
				reproductionRisks: [],
				sources: [{ title: "Depo", url: "https://example.org/repo" }],
			},
		});
		assert.equal(denetle.lint.ok, true);
	});

	it("BUG-WRT-17: matches dated/multi-token conference acronyms, bilingual/arXiv containers, and prints actual registry label", async () => {
		assert.equal(compareJournalNames("EMNLP 2024", ["Proceedings of the 2024 Conference on Empirical Methods in Natural Language Processing"]).matched, true);
		assert.equal(compareJournalNames("NAACL-HLT", ["Proceedings of the Conference of the North American Chapter of the Association for Computational Linguistics: Human Language Technologies"]).matched, true);
		assert.equal(compareJournalNames("SIGIR-AP 2024", ["Proceedings of the 2024 Annual International ACM SIGIR Conference on Research and Development in Information Retrieval in the Asia Pacific Region"]).matched, true);
		assert.equal(compareJournalNames("EACL 2024 Demo", ["Proceedings of the 18th Conference of the European Chapter of the Association for Computational Linguistics: System Demonstrations"]).matched, true);
		assert.equal(compareJournalNames("NLLP 2023", ["Proceedings of the Natural Legal Language Processing Workshop 2023"]).matched, true);

		const arxivJournal = await validateEntryJournal(
			{ title: "DPO", venue: "arXiv", doi: "10.48550/arXiv.2305.18290" },
			{ "container-title": ["arXiv Preprint Server"], publisher: "arXiv" },
			{ doi: "10.48550/arXiv.2305.18290", registry: "datacite", offlineOnly: true },
		);
		assert.equal(arxivJournal.issues.some((f) => f.code === "journal_mismatch"), false);

		const dcMismatch = await validateEntryJournal(
			{ title: "Some Paper", venue: "Nature Medicine", doi: "10.5281/zenodo.999999" },
			{ "container-title": ["Zenodo Software Archive"] },
			{ doi: "10.5281/zenodo.999999", registry: "datacite", offlineOnly: true },
		);
		const jm = dcMismatch.issues.find((f) => f.code === "journal_mismatch");
		assert.ok(jm);
		assert.match(jm.message, /DataCite/);
		assert.equal(jm.message.includes("Crossref"), false);
	});

	it("BUG-LAB-12 & BUG-WRT-19a: skips uncited numeric warnings when requireCitations is false or in planning sections, and allows Turkish TODO experiment placeholders", () => {
		const proposalMd = [
			"# Öneri",
			"",
			"## Hipotezler / Varsayımlar",
			"",
			"Yeni yöntem doğruluğu en az %10 artıracak ve %95 güven düzeyinde test edilecektir.",
			"",
			"## Yöntem Planı",
			"",
			"Toplam 120 katılımcı ile 12 hafta sürecek değerlendirme planlanmaktadır.",
			"TODO: deney sonuçları çalıştırıldıktan sonra eklenecek.",
			"",
		].join("\n");

		const lintNoCite = lintRenderedReport(proposalMd, { requireCitations: false, language: "tr" });
		assert.equal(lintNoCite.ok, true);
		assert.equal(lintNoCite.warnings.some((w: { code: string }) => w.code === "W_LINT_UNCITED_NUMERIC"), false);

		const lintWithCite = lintRenderedReport(proposalMd, { requireCitations: true, language: "tr" });
		assert.equal(lintWithCite.warnings.some((w: { code: string }) => w.code === "W_LINT_UNCITED_NUMERIC"), false);

		const bareTodo = lintRenderedReport("# Test\n\n## Bulgular\n\nBuraya TODO eklenecek.\n", { requireCitations: false, language: "tr" });
		assert.equal(bareTodo.ok, false);
		assert.ok(bareTodo.errors.some((e: { code: string }) => e.code === "E_LINT_PLACEHOLDER"));
	});

	it("Prompts & agent contracts include required audit additions (BUG-LAB-05/06/08/09/14, BUG-DEEP-07/08/09/13, BUG-WRT-19c)", () => {
		const readRel = (rel: string) => readFileSync(join(REPO_ROOT, rel), "utf8");

		const gunluk = readRel("prompts/gunluk.md");
		assert.match(gunluk, /^args:/m);
		assert.match(gunluk, /\$@/);

		const denetle = readRel("prompts/denetle.md");
		assert.match(denetle, /file:\/\//);
		assert.match(denetle, /actualCode/);

		const incele = readRel("prompts/incele.md");
		assert.match(incele, /strengths:\s*string\[\]/);
		assert.match(incele, /verificationStatus/);

		const tekrarla = readRel("prompts/tekrarla.md");
		assert.match(tekrarla, /outputs\/\.plans\/<slug>-reproduction-plan\.md/);
		assert.match(tekrarla, /claimsMatrix:\s*\[\{[^}]*codePath/);

		const tarif = readRel("prompts/tarif.md");
		assert.match(tarif, /codeOrDocs/);
		assert.match(tarif, /katip_kesif_yurut/);
		assert.match(tarif, /Yakınsama bütçesi/i);

		const deney = readRel("prompts/deney.md");
		assert.match(deney, /"baseline"\s*\|\s*"keep"\s*\|\s*"discard"\s*\|\s*"crash"/);
		assert.match(deney, /autoresearch\.mjs/);
		assert.match(deney, /kapat/);

		const karsilastir = readRel("prompts/karsilastir.md");
		assert.match(karsilastir, /kaynak_hazirla/);
		assert.match(karsilastir, /evidenceJudgment/);

		const derinarastir = readRel("prompts/derinarastir.md");
		assert.match(derinarastir, /"stage":\s*"plan"/);
		assert.match(derinarastir, /"stage":\s*"evidence"/);
		assert.match(derinarastir, /katip\.research\.v1/);
		assert.match(derinarastir, /candidateDigest alanını boş bırak/);

		const literatur = readRel("prompts/literatur.md");
		assert.match(literatur, /excluded_title_abstract/);
		assert.match(literatur, /quality\[\]/);
		assert.match(literatur, /grade\[\]/);
		assert.match(literatur, /assessor:\s*\{\s*id\s*\}/);

		const systemMd = readRel(".katip/SYSTEM.md");
		assert.match(systemMd, /bg_wait`?\s+çağırma/);

		const researcherMd = readRel(".katip/agents/researcher.md");
		assert.match(researcherMd, /outputs\/\.drafts\/downloads\//);
		assert.match(researcherMd, /DIMENSIONS_API_KEY/);

		const reviewerMd = readRel(".katip/agents/reviewer.md");
		assert.match(reviewerMd, /candidateDigest\?/);

		const verifierMd = readRel(".katip/agents/verifier.md");
		assert.match(verifierMd, /file:\/\//);
		assert.match(verifierMd, /outputs\/\.drafts\//);
	});

	it("renderAuxiliaryDoc avoids duplicate docKind suffixes while keeping normal slugs unchanged", () => {
		const tarifPayload = {
			schemaVersion: 1, title: "QLoRA", targetTask: "Hukuk QA", recommendation: "Tek tarif.",
			recipes: [{ name: "R1", source: "Paper", result: "82", dataset: "DS", method: "QLoRA", hyperparameters: "lr=2e-4", compute: "1x4090", codeOrDocs: "repo", status: "verified" }],
			datasetNotes: ["Not."], implementationPlan: ["Eğit."], knownGaps: [], sources: [{ title: "S", url: "https://example.org" }],
		};
		const dupTarif = renderAuxiliaryDoc({ docKind: "tarif", slug: "turkce-hukuk-qlora-recipe", payload: tarifPayload, date: "2026-12-04" });
		assert.equal(dupTarif.defaultOutputPath, "outputs/turkce-hukuk-qlora-recipe.md");
		assert.equal(dupTarif.defaultProvenancePath, "outputs/turkce-hukuk-qlora-recipe.provenance.md");
		assert.match(dupTarif.provenance ?? "", /Rapor:\*\* outputs\/turkce-hukuk-qlora-recipe\.md$/m);
		const normTarif = renderAuxiliaryDoc({ docKind: "tarif", slug: "turkce-hukuk-qlora", payload: tarifPayload, date: "2026-12-04" });
		assert.equal(normTarif.defaultOutputPath, "outputs/turkce-hukuk-qlora-recipe.md");

		const denetleDup = renderAuxiliaryDoc({
			docKind: "denetle", slug: "bm25-audit", date: "2026-12-04",
			payload: { schemaVersion: 1, title: "D", paperRef: "p", repoRef: "r", summary: "Özet.", checks: [{ claim: "c", reported: "1", actualCode: "1", status: "uyumlu", risk: "yok" }], missingCode: [], unclearDefaults: [], reproductionRisks: [], sources: [{ title: "S", url: "https://example.org" }] },
		});
		assert.equal(denetleDup.defaultOutputPath, "outputs/bm25-audit.md");
		assert.equal(denetleDup.defaultProvenancePath, "outputs/bm25-audit.provenance.md");

		const ozetDup = renderAuxiliaryDoc({
			docKind: "ozet", slug: "mistral-summary", date: "2026-12-04",
			payload: { schemaVersion: 1, title: "M", source: "s", tierLabel: "T1", claims: ["c"], context: "ctx", keyPoints: ["k"], limitations: [], nextQuestions: ["q"], assessment: "ok", sources: [{ title: "S", url: "https://example.org" }] },
		});
		assert.equal(ozetDup.defaultOutputPath, "outputs/mistral-summary.md");
		const cmpDup = renderAuxiliaryDoc({
			docKind: "karsilastir", slug: "rag-comparison", date: "2026-12-04",
			payload: { schemaVersion: 1, title: "K", topic: "t", matrix: [{ source: "s", claim: "c", evidenceType: "e", caveats: "k", confidence: "y" }], consensus: [], disagreements: [], uncertainties: [], sources: [{ title: "S", url: "https://example.org" }] },
		});
		assert.equal(cmpDup.defaultOutputPath, "outputs/rag-comparison.md");
		const inceleDup = renderAuxiliaryDoc({
			docKind: "incele", slug: "dpo-review", date: "2026-12-04",
			payload: { schemaVersion: 1, title: "I", documentRef: "d", overallAssessment: "ok", strengths: ["s"], criticalIssues: [], majorIssues: [], minorIssues: [], reproducibility: "r", recommendation: "rec", sources: [{ title: "S", url: "https://example.org" }] },
		});
		assert.equal(inceleDup.defaultOutputPath, "outputs/dpo-review.md");
		const tekDup = renderAuxiliaryDoc({
			docKind: "tekrarla", slug: "ridge-reproduction", date: "2026-12-04",
			payload: { schemaVersion: 1, title: "T", paperRef: "p", repoRef: "r", environment: "py", claimsMatrix: [{ claim: "c", dataset: "d", metric: "m", codePath: "a.py", status: "ok" }], checks: [], rawOutputPaths: [], gaps: [], sources: [{ title: "S", url: "https://example.org" }] },
		});
		assert.equal(tekDup.defaultOutputPath, "outputs/ridge-reproduction.md");
		const oneriDup = renderAuxiliaryDoc({
			docKind: "oneri", slug: "tez-oneri", date: "2026-12-04",
			payload: { schemaVersion: 1, title: "O", degreeLevel: "doktora", problemStatement: "p", purposeAndSignificance: "a", researchQuestions: ["q"], hypothesesOrAssumptions: [], literatureGapSummary: "l", methodologyPlan: "m", ethicsAndKvkkChecklist: { ethicsApprovalRequired: false, kvkkScope: "k", informedConsentPlan: "i", dataRetentionPlan: "d" }, timeline: [{ phase: "1", period: "Q1", deliverable: "x" }], expectedContributions: [], limitations: [], sources: [{ title: "S", url: "https://example.org" }] },
		});
		assert.equal(oneriDup.defaultOutputPath, "outputs/tez-oneri.md");
		assert.equal(oneriDup.defaultProvenancePath, "outputs/tez-oneri.provenance.md");

		// thesis-assembler fromProposalSlug falls back to outputs/<slug>.md when slug ends with -oneri
		const ws = makeTempWorkspace("oneri-seed");
		try {
			const seeded = initThesisWorkspace({ workspace: ws, slug: "base", title: "Base" });
			assert.ok(seeded.slug);
			writeFileSync(join(ws, "outputs", "tez-oneri.md"), oneriDup.markdown, "utf8");
			const fromSeed = initThesisWorkspace({ workspace: ws, slug: "seeded-tez", title: "Seeded", fromProposalSlug: "tez-oneri" });
			assert.equal(fromSeed.slug, "seeded-tez");
		} finally {
			rmSync(ws, { recursive: true, force: true });
		}
	});
});
