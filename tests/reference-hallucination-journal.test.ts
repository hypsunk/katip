import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import { searchJournalCheck } from "../extensions/research-tools/databases/science-database-journal-check.js";
import { createReferenceThesisHandlers } from "../extensions/research-tools/engine/reference-thesis-tools.js";
import {
	formatIntegrityReportTurkish,
	verifyReferencesIntegrity,
} from "../scripts/lib/research/doi-integrity.mjs";
import {
	compareJournalNames,
	lookupJournalMetadata,
	normalizeIssn,
	validateEntryJournal,
	validateIssnChecksum,
} from "../scripts/lib/research/journal-validation.mjs";
import {
	authorsCompatible,
	computeTitleSimilarity,
	verifyDoiLessReference,
	verifyDoiMetadataMatch,
} from "../scripts/lib/research/reference-hallucination.mjs";
import { handleReferencesCommand } from "../src/commands/references.js";

process.env.KATIP_NO_REQUEST_PACING = "1";

const originalFetch = globalThis.fetch;
const originalCrossrefMailto = process.env.CROSSREF_MAILTO;

afterEach(() => {
	globalThis.fetch = originalFetch;
	if (originalCrossrefMailto === undefined) delete process.env.CROSSREF_MAILTO;
	else process.env.CROSSREF_MAILTO = originalCrossrefMailto;
});

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function makeTempWorkspace(): { workspace: string; cleanup: () => void } {
	const workspace = mkdtempSync(join(tmpdir(), "katip-hallucination-journal-"));
	mkdirSync(join(workspace, "outputs"), { recursive: true });
	return { workspace, cleanup: () => rmSync(workspace, { recursive: true, force: true }) };
}

async function captureCli(run: () => Promise<number>): Promise<{ code: number; stdout: string; stderr: string }> {
	let stdout = "";
	let stderr = "";
	const origOut = process.stdout.write.bind(process.stdout);
	const origErr = process.stderr.write.bind(process.stderr);
	process.stdout.write = ((chunk: unknown) => {
		stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
		return true;
	}) as typeof process.stdout.write;
	process.stderr.write = ((chunk: unknown) => {
		stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
		return true;
	}) as typeof process.stderr.write;
	try {
		const code = await run();
		return { code, stdout, stderr };
	} finally {
		process.stdout.write = origOut;
		process.stderr.write = origErr;
	}
}

describe("journal-validation: ISSN mod-11, dergi ad değişikliği, yayın durdurma ve DOI–dergi uyuşmazlığı", () => {
	it("normalizeIssn ve validateIssnChecksum ISO 3297 mod-11 kontrol basamağını doğru doğrular", () => {
		assert.equal(normalizeIssn("issn:0028-0836"), "0028-0836");
		assert.equal(normalizeIssn("1050124x"), "1050-124X");
		assert.equal(normalizeIssn("https://portal.issn.org/resource/ISSN/1476-4687"), "1476-4687");
		assert.equal(normalizeIssn("invalid-issn"), undefined);

		// Geçerli ISSN'ler (Nature print, Nature online, Science, X kontrol basamaklı)
		assert.equal(validateIssnChecksum("0028-0836"), true);
		assert.equal(validateIssnChecksum("1476-4687"), true);
		assert.equal(validateIssnChecksum("0036-8075"), true);
		assert.equal(validateIssnChecksum("1050-124X"), true);
		assert.equal(validateIssnChecksum("1050-124x"), true);

		// Hatalı kontrol basamağı ve bozuk biçimler
		assert.equal(validateIssnChecksum("0028-0837"), false);
		assert.equal(validateIssnChecksum("1050-1249"), false);
		assert.equal(validateIssnChecksum("00280836"), false);
		assert.equal(validateIssnChecksum("123-4567"), false);
		assert.equal(validateIssnChecksum(""), false);
	});

	it("compareJournalNames Türkçe diacritics, alt başlık ve kısaltmaları yanlış pozitif üretmeden karşılaştırır", () => {
		assert.equal(compareJournalNames("Nature", ["Nature"]).matched, true);
		assert.equal(compareJournalNames("Nature", ["Nature: International Weekly Journal of Science"]).matched, true);
		assert.equal(compareJournalNames("J. Med. Chem.", ["Journal of Medicinal Chemistry"]).matched, true);
		assert.equal(compareJournalNames("Turk Tip Dergisi", ["Türk Tıp Dergisi"]).matched, true);
		assert.equal(compareJournalNames("Nature", ["The Lancet"]).matched, false);
		assert.equal(compareJournalNames("Journal of Cardiology", ["Journal of Physics"]).matched, false);
	});

	it("lookupJournalMetadata: ad değişikliği (title_changed), yayın durdurma (ceased) ve geçersiz ISSN saptar", async () => {
		const invalidRes = await lookupJournalMetadata("0028-0837", {
			fetchFn: (async () => {
				throw new Error("Geçersiz ISSN için ağ çağrısı yapılmamalı");
			}) as typeof fetch,
		});
		assert.equal(invalidRes.status, "invalid_issn");
		assert.equal(invalidRes.validIssn, false);
		assert.equal(invalidRes.issues[0]?.code, "invalid_issn");

		const mockFetch = (async (input: string | URL | Request) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.hostname === "api.crossref.org" && url.pathname === "/journals/0028-0836") {
				return jsonResponse({
					status: "ok",
					message: {
						title: "Modern Biological Reviews",
						ISSN: ["0028-0836"],
						publisher: "Academic Press",
						counts: { "current-dois": 0, "backfile-dois": 420, "total-dois": 420 },
					},
				});
			}
			if (url.hostname === "api.openalex.org" && url.pathname === "/sources/issn:0028-0836") {
				return jsonResponse({
					id: "https://openalex.org/S123456",
					display_name: "Modern Biological Reviews",
					alternate_titles: ["Classic Biology Quarterly"],
					issn: ["0028-0836"],
					issn_l: "0028-0836",
					host_organization_name: "Academic Press",
					is_in_doaj: false,
					works_count: 420,
					counts_by_year: [
						{ year: 2018, works_count: 35 },
						{ year: 2017, works_count: 40 },
					],
				});
			}
			return jsonResponse({ error: "not found" }, 404);
		}) as typeof fetch;

		const res = await lookupJournalMetadata(
			{ issn: "0028-0836", claimedTitle: "Classic Biology Quarterly" },
			{ fetchFn: mockFetch, currentYear: 2026, mailto: "gizli@example.org" },
		);
		assert.equal(res.found, true);
		assert.equal(res.canonicalTitle, "Modern Biological Reviews");
		assert.equal(res.activityStatus, "ceased");
		assert.ok(res.issues.some((i) => i.code === "title_changed"));
		assert.ok(res.issues.some((i) => i.code === "ceased"));
		// Provenance endpoints içinde e-posta sızıntısı olmamalı
		assert.equal(res.endpoints.some((ep) => ep.includes("gizli@example.org")), false);
	});

	it("validateEntryJournal DOI–dergi uyuşmazlığını ve geçersiz ISSN'i çevrimdışı kipte de yakalar", async () => {
		const res = await validateEntryJournal(
			{ venue: "The Lancet", issn: "0028-0837" },
			{ "container-title": ["Nature"], ISSN: ["0028-0836", "1476-4687"] },
			{ offlineOnly: true },
		);
		assert.equal(res.ok, false);
		assert.ok(res.issues.some((i) => i.code === "invalid_issn"));
		assert.ok(res.issues.some((i) => i.code === "journal_mismatch"));
	});
});

describe("reference-hallucination: başlık/yazar uyumu, DOI–üstveri eşleşmesi ve DOI'siz doğrulama", () => {
	it("computeTitleSimilarity ve authorsCompatible Türkçe karakterleri doğru katlar", () => {
		assert.equal(
			computeTitleSimilarity("Türkçe Klinik Metinlerde Derin Öğrenme", "Turkce Klinik Metinlerde Derin Ogrenme"),
			1,
		);
		assert.ok(computeTitleSimilarity("Deep Learning for Medical Imaging", "Quantum Entanglement in Photonic Lattices") < 0.3);
		assert.equal(authorsCompatible(["Yılmaz, Şeyma", "Öztürk, Ali"], [{ family: "Yilmaz", given: "Seyma" }]), true);
		assert.equal(authorsCompatible(["Yılmaz, Şeyma"], [{ family: "Smith", given: "John" }]), false);
	});

	it("verifyDoiMetadataMatch yanlış yayına işaret eden (hijacked) DOI'yi metadata_mismatch olarak işaretler", () => {
		const mismatch = verifyDoiMetadataMatch(
			{
				title: "Deep Learning for Turkish Clinical Text Mining",
				authors: ["Ahmet Yılmaz", "Zeynep Kaya"],
				year: 2024,
			},
			{
				DOI: "10.1038/nature14539",
				title: ["Quantum Teleportation Across Optical Fiber Networks"],
				author: [{ family: "Einstein", given: "Albert" }],
				issued: { "date-parts": [[2015]] },
			},
		);
		assert.equal(mismatch.matched, false);
		assert.equal(mismatch.status, "metadata_mismatch");
		assert.match(mismatch.reason ?? "", /DOI başka bir yayına işaret ediyor olabilir/);

		const ok = verifyDoiMetadataMatch(
			{ title: "Deep learning", authors: ["LeCun, Yann", "Bengio, Yoshua"], year: 2015 },
			{
				DOI: "10.1038/nature14539",
				title: ["Deep learning"],
				author: [{ family: "LeCun", given: "Yann" }, { family: "Hinton", given: "Geoffrey" }],
				issued: { "date-parts": [[2015, 5, 28]] },
			},
		);
		assert.equal(ok.matched, true);
	});

	it("verifyDoiLessReference: gerçek DOI'siz referansı Crossref/OpenAlex bulanık eşleşmesiyle doğrular ve DOI döndürür", async () => {
		const crossrefHitFetch = (async (input: string | URL | Request) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.hostname === "api.crossref.org" && url.pathname === "/works") {
				return jsonResponse({
					status: "ok",
					message: {
						items: [{
							DOI: "10.1038/nature14539",
							title: ["Deep learning"],
							author: [{ family: "LeCun", given: "Yann" }, { family: "Bengio", given: "Yoshua" }],
							issued: { "date-parts": [[2015]] },
							"container-title": ["Nature"],
						}],
					},
				});
			}
			throw new Error(`Beklenmeyen istek: ${url.toString()}`);
		}) as typeof fetch;

		const verifiedCr = await verifyDoiLessReference(
			{ title: "Deep learning", authors: ["Yann LeCun", "Yoshua Bengio"], year: 2015 },
			{ fetchFn: crossrefHitFetch },
		);
		assert.equal(verifiedCr.status, "verified");
		assert.equal(verifiedCr.matchMethod, "fuzzy_metadata");
		assert.equal(verifiedCr.resolvedDoi, "10.1038/nature14539");
		assert.equal(verifiedCr.suspectedHallucination, false);
		assert.deepEqual(verifiedCr.sourcesChecked, ["crossref"]);

		// Crossref boş döndüğünde OpenAlex yedek aramasından doğrulama
		const openAlexFallbackFetch = (async (input: string | URL | Request) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.hostname === "api.crossref.org") return jsonResponse({ status: "ok", message: { items: [] } });
			if (url.hostname === "api.openalex.org" && url.pathname === "/works") {
				return jsonResponse({
					results: [{
						doi: "https://doi.org/10.1000/turkce.2024",
						title: "Türkçe Klinik Metinlerde Yapay Zekâ",
						publication_year: 2024,
						authorships: [{ author: { display_name: "Ayşe Yılmaz" } }],
						primary_location: { source: { display_name: "Türk Tıp Dergisi" } },
					}],
				});
			}
			throw new Error(`Beklenmeyen istek: ${url.toString()}`);
		}) as typeof fetch;

		const verifiedOa = await verifyDoiLessReference(
			{ title: "Turkce Klinik Metinlerde Yapay Zeka", authors: ["Yılmaz, Ayşe"], year: 2024 },
			{ fetchFn: openAlexFallbackFetch },
		);
		assert.equal(verifiedOa.status, "verified");
		assert.equal(verifiedOa.resolvedDoi, "10.1000/turkce.2024");
		assert.deepEqual(verifiedOa.sourcesChecked, ["crossref", "openalex"]);
	});

	it("verifyDoiLessReference: uydurma referansı not_found (suspectedHallucination), çelişeni metadata_mismatch, ağ hatasını unverified döndürür", async () => {
		const emptyFetch = (async (input: string | URL | Request) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.hostname === "api.crossref.org") return jsonResponse({ status: "ok", message: { items: [] } });
			if (url.hostname === "api.openalex.org") return jsonResponse({ results: [] });
			throw new Error(`Beklenmeyen istek: ${url.toString()}`);
		}) as typeof fetch;

		const fake = await verifyDoiLessReference(
			{ title: "Completely Fabricated Quantum Llama Syndrome in Mars 2099", authors: ["Fake, Author"], year: 2025 },
			{ fetchFn: emptyFetch },
		);
		assert.equal(fake.status, "not_found");
		assert.equal(fake.suspectedHallucination, true);
		assert.match(fake.reason ?? "", /olası uydurma referans/);

		const conflictFetch = (async (input: string | URL | Request) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.hostname === "api.crossref.org") {
				return jsonResponse({
					status: "ok",
					message: {
						items: [{
							DOI: "10.1000/real.2010",
							title: ["Attention Is All You Need for Protein Folding"],
							author: [{ family: "Different", given: "Person" }],
							issued: { "date-parts": [[2010]] },
						}],
					},
				});
			}
			return jsonResponse({ results: [] });
		}) as typeof fetch;

		const conflict = await verifyDoiLessReference(
			{ title: "Attention Is All You Need for Protein Folding", authors: ["Yılmaz, Ahmet"], year: 2024 },
			{ fetchFn: conflictFetch },
		);
		assert.equal(conflict.status, "metadata_mismatch");
		assert.equal(conflict.suspectedHallucination, false);

		const failingFetch = (async () => {
			throw new TypeError("fetch failed: ECONNREFUSED");
		}) as typeof fetch;
		const unverified = await verifyDoiLessReference(
			{ title: "Some Real Paper", authors: ["Doe, Jane"], year: 2023 },
			{ fetchFn: failingFetch },
		);
		assert.equal(unverified.status, "unverified");
		assert.equal(unverified.suspectedHallucination, false);
	});
});

describe("doi-integrity, searchJournalCheck ve strict (--kati / kati:true) entegrasyonu", () => {
	it("verifyReferencesIntegrity uçtan uca DOI-less doğrulama, uydurma referans, hijacked DOI ve dergi uyuşmazlığını raporlar", async () => {
		const mockFetch = (async (input: string | URL | Request) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.hostname === "api.crossref.org" && url.pathname === "/works") {
				const filter = url.searchParams.get("filter");
				if (filter) {
					return jsonResponse({
						status: "ok",
						message: {
							items: [
								{
									DOI: "10.1038/clean.2024",
									title: ["Clinical AI Synthesis"],
									author: [{ family: "Yılmaz", given: "Ahmet" }],
									"container-title": ["Nature Medicine"],
									ISSN: ["1078-8956"],
									issued: { "date-parts": [[2024]] },
								},
								{
									DOI: "10.1038/hijacked.2024",
									title: ["Completely Different Physics Paper About Superconductors"],
									author: [{ family: "Maxwell", given: "James" }],
									"container-title": ["Physical Review Letters"],
									ISSN: ["0031-9007"],
									issued: { "date-parts": [[2020]] },
								},
							],
						},
					});
				}
				const q = (url.searchParams.get("query.bibliographic") ?? "").toLowerCase();
				if (q.includes("deep learning")) {
					return jsonResponse({
						status: "ok",
						message: {
							items: [{
								DOI: "10.1038/nature14539",
								title: ["Deep learning"],
								author: [{ family: "LeCun", given: "Yann" }],
								issued: { "date-parts": [[2015]] },
							}],
						},
					});
				}
				return jsonResponse({ status: "ok", message: { items: [] } });
			}
			if (url.hostname === "api.openalex.org") {
				return jsonResponse({ results: [] });
			}
			throw new Error(`Beklenmeyen istek: ${url.toString()}`);
		}) as typeof fetch;

		const missingCache = join(tmpdir(), `katip-no-rw-${Date.now()}.csv`);
		const report = await verifyReferencesIntegrity(
			[
				{
					citekey: "cleanVenueMismatch",
					title: "Clinical AI Synthesis",
					authors: ["Ahmet Yılmaz"],
					year: 2024,
					venue: "The Lancet",
					doi: "10.1038/clean.2024",
				},
				{
					citekey: "hijacked2024",
					title: "Turkish Healthcare LLM Benchmark",
					authors: ["Zeynep Kaya"],
					year: 2024,
					doi: "10.1038/hijacked.2024",
				},
				{
					citekey: "nodoiReal",
					title: "Deep learning",
					authors: ["LeCun, Yann"],
					year: 2015,
				},
				{
					citekey: "nodoiHallucinated",
					title: "Hallucinated Nonexistent Paper on Imaginary Dragons",
					authors: ["Ghost, Writer"],
					year: 2026,
				},
			],
			{ fetchFn: mockFetch, cachePath: missingCache, mailto: "test@example.org" },
		);

		assert.deepEqual(report.summary, {
			total: 4,
			verified: 2,
			retracted: 0,
			concern: 0,
			corrected: 0,
			notFound: 1,
			unverified: 0,
			metadataMismatch: 1,
			journalWarnings: 1,
		});
		assert.equal(report.results[0]?.status, "verified");
		assert.equal(report.results[0]?.journalCheck?.ok, false);
		assert.equal(report.results[0]?.journalCheck?.issues[0]?.code, "journal_mismatch");
		assert.equal(report.results[1]?.status, "metadata_mismatch");
		assert.equal(report.results[2]?.status, "verified");
		assert.equal(report.results[2]?.resolvedDoi, "10.1038/nature14539");
		assert.equal(report.results[3]?.status, "not_found");
		assert.equal(report.results[3]?.suspectedHallucination, true);

		const text = formatIntegrityReportTurkish(report);
		assert.match(text, /Üstveri uyuşmazlığı \(metadata_mismatch\): 1/);
		assert.match(text, /Dergi \/ ISSN uyarıları: 1/);
		assert.match(text, /@hijacked2024/);
		assert.match(text, /@nodoiHallucinated/);
		assert.match(text, /önerilen DOI: 10\.1038\/nature14539/);
		assert.match(text, /Dergi ve ISSN Uyarıları/);
	});

	it("searchJournalCheck adaptörü ISSN, dergi adı ve doi:+venue: sorgularını standart zarfta döndürür", async () => {
		process.env.CROSSREF_MAILTO = "secret@example.org";
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.hostname === "api.crossref.org" && url.pathname === "/works/10.1038/nature14539") {
				return jsonResponse({
					status: "ok",
					message: {
						DOI: "10.1038/nature14539",
						title: ["Deep learning"],
						"container-title": ["Nature"],
						ISSN: ["0028-0836", "1476-4687"],
					},
				});
			}
			if (url.hostname === "api.crossref.org" && url.pathname === "/journals/0028-0836") {
				return jsonResponse({
					status: "ok",
					message: { title: "Nature", ISSN: ["0028-0836"], publisher: "Springer Nature", counts: { "current-dois": 1000, "total-dois": 50000 } },
				});
			}
			if (url.hostname === "api.openalex.org" && url.pathname === "/sources/issn:0028-0836") {
				return jsonResponse({
					id: "https://openalex.org/S137773608",
					display_name: "Nature",
					issn: ["0028-0836", "1476-4687"],
					issn_l: "0028-0836",
					host_organization_name: "Springer Nature",
					works_count: 400000,
					counts_by_year: [{ year: 2026, works_count: 1500 }],
				});
			}
			if (url.hostname === "api.openalex.org" && url.pathname === "/sources") {
				return jsonResponse({
					results: [{
						id: "https://openalex.org/S137773608",
						display_name: "Nature",
						issn: ["0028-0836", "1476-4687"],
						issn_l: "0028-0836",
						host_organization_name: "Springer Nature",
						works_count: 400000,
						counts_by_year: [{ year: 2026, works_count: 1500 }],
					}],
				});
			}
			return jsonResponse({ error: "not found" }, 404);
		}) as typeof fetch;

		const issnRes = await searchJournalCheck({ query: "0028-0836" });
		assert.equal(issnRes.schema, "katip.scienceDatabaseSearch.v1");
		assert.equal(issnRes.source, "journal_check");
		assert.equal(issnRes.mode, "issn");
		assert.equal(issnRes.returned, 1);
		const issnRow = (issnRes.results as Array<Record<string, unknown>>)[0]!;
		assert.equal(issnRow.ok, true);
		assert.equal(issnRow.canonicalTitle, "Nature");
		assert.equal(
			((issnRes.provenance as { endpoints: string[] }).endpoints).some((ep) => ep.includes("secret@example.org")),
			false,
		);

		const nameRes = await searchJournalCheck({ query: "Nature" });
		assert.equal(nameRes.mode, "journal_name");
		assert.equal(nameRes.returned, 1);
		assert.equal((nameRes.results as Array<Record<string, unknown>>)[0]?.canonicalTitle, "Nature");

		const doiMismatch = await searchJournalCheck({ query: "doi:10.1038/nature14539 venue:The Lancet" });
		assert.equal(doiMismatch.mode, "doi_journal");
		const doiRow = (doiMismatch.results as Array<Record<string, unknown>>)[0]!;
		assert.equal(doiRow.ok, false);
		assert.ok((doiRow.issues as Array<{ code: string }>).some((i) => i.code === "journal_mismatch"));

		const badIssn = await searchJournalCheck({ query: "0028-0837" });
		assert.equal(badIssn.returned, 1);
		assert.equal((badIssn.results as Array<Record<string, unknown>>)[0]?.status, "invalid_issn");
	});

	it("CLI (--kati) ve Pi katip_kaynak (kati:true) halüsinasyon ve metadata_mismatch durumlarında hata döndürür", async () => {
		const { workspace, cleanup } = makeTempWorkspace();
		try {
			writeFileSync(
				join(workspace, "refs.bib"),
				[
					"@article{hijacked2024,",
					"  author = {Kaya, Zeynep},",
					"  title = {Turkish Clinical NLP Benchmark},",
					"  journal = {Türk Bilişim Dergisi},",
					"  year = {2024},",
					"  doi = {10.1038/wrong.paper}",
					"}",
					"@article{ghost2026,",
					"  author = {Sahte, Yazar},",
					"  title = {Imaginary Fabricated Conference Paper on Unobtainium},",
					"  journal = {Hayali Dergi},",
					"  year = {2026}",
					"}",
				].join("\n"),
				"utf8",
			);

			const imp = await captureCli(() =>
				handleReferencesCommand({ subcommand: "ice-aktar", args: ["refs.bib"], cwd: workspace }),
			);
			assert.equal(imp.code, 0);

			const mockFetch = (async (input: string | URL | Request) => {
				const url = new URL(input instanceof Request ? input.url : String(input));
				if (url.hostname === "api.crossref.org" && url.pathname === "/works/10.1038/wrong.paper") {
					return jsonResponse({
						status: "ok",
						message: {
							DOI: "10.1038/wrong.paper",
							title: ["Astronomical Observations of Distant Exoplanets"],
							author: [{ family: "Hubble", given: "Edwin" }],
							"container-title": ["Astrophysical Journal"],
						},
					});
				}
				if (url.hostname === "api.crossref.org" && url.pathname === "/works") {
					return jsonResponse({ status: "ok", message: { items: [] } });
				}
				if (url.hostname === "api.openalex.org") {
					return jsonResponse({ results: [] });
				}
				return jsonResponse({ error: "not found" }, 404);
			}) as typeof fetch;

			const missingCache = join(workspace, "no-rw.csv");

			// CLI --kati -> exit code 1 (hem metadata_mismatch hem suspected hallucination not_found)
			const cliStrict = await captureCli(() =>
				handleReferencesCommand({
					subcommand: "dogrula",
					args: ["--kati"],
					cwd: workspace,
					integrityOptions: { fetchFn: mockFetch, cachePath: missingCache },
				}),
			);
			assert.equal(cliStrict.code, 1);
			assert.match(cliStrict.stdout, /Üstveri uyuşmazlığı \(metadata_mismatch\): 1/);
			assert.match(cliStrict.stdout, /Bulunamadı \/ olası uydurma \(not_found\): 1/);
			assert.match(cliStrict.stderr, /üstveri uyuşmazlıklı/);

			// Pi katip_kaynak kati:true -> isError: true
			const { executeKaynak } = createReferenceThesisHandlers({
				integrityOptions: { fetchFn: mockFetch, cachePath: missingCache },
			});
			const piStrict = await executeKaynak({ islem: "dogrula", kati: true }, workspace);
			assert.equal(piStrict.isError, true);
			assert.equal(piStrict.structuredContent.hasCritical, true);
			const summary = piStrict.structuredContent.summary as { metadataMismatch: number; notFound: number };
			assert.equal(summary.metadataMismatch, 1);
			assert.equal(summary.notFound, 1);
		} finally {
			cleanup();
		}
	});
});
