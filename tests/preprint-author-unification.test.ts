import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { mergeSourceResults } from "../extensions/research-tools/databases/science-database-merge.js";
import { runBatchReconcile } from "../extensions/research-tools/engine/batch-reconcile.js";
import {
	authorsMatch,
	canonicalizeCorpusAuthors,
	extractAuthorProfiles,
	normalizeOrcid,
	unifyAuthors,
} from "../scripts/lib/research/author-identity.mjs";
import {
	INVENTORY_SCHEMA_VERSION,
	dedupeCanonicalRecords,
	extractCanonicalRow,
	importReferencesToLibrary,
	parseCslJson,
	readReferenceLibrary,
	upsertRecordsToLibrary,
	writeFileAtomicSync,
	type ResearchInventory,
} from "../scripts/lib/research/index.mjs";
import { canMergeRecords } from "../scripts/lib/research/inventory-biblio.mjs";
import {
	PREPRINT_DOI_PREFIXES,
	collapsePreprintPairs,
	extractPreprintLinks,
	isPreprintDoi,
	isPreprintPublishedPair,
} from "../scripts/lib/research/preprint-linker.mjs";

const VALID_ORCID_1 = "0000-0002-1825-0097";
const VALID_ORCID_2 = "0000-0001-5109-3700";
const VALID_ORCID_X = "0000-0002-1694-233X";

function makeTempWorkspace(prefix = "katip-preprint-auth-"): string {
	const ws = mkdtempSync(join(tmpdir(), prefix));
	mkdirSync(join(ws, "outputs", ".drafts"), { recursive: true });
	return ws;
}

describe("author-identity: ORCID validation, extraction, Turkish matching & corpus unification", () => {
	it("normalizeOrcid validates ISO 7064 Mod 11-2 checksums and strips URLs/prefixes", () => {
		assert.equal(normalizeOrcid(`https://orcid.org/${VALID_ORCID_1}`), VALID_ORCID_1);
		assert.equal(normalizeOrcid(`http://orcid.org/${VALID_ORCID_2}/`), VALID_ORCID_2);
		assert.equal(normalizeOrcid(`orcid:${VALID_ORCID_X.toLowerCase()}`), VALID_ORCID_X);
		assert.equal(normalizeOrcid("0000000218250097"), VALID_ORCID_1);

		// Invalid checksums & malformed values
		assert.equal(normalizeOrcid("0000-0002-1825-0098"), undefined);
		assert.equal(normalizeOrcid("0000-0000-0000-0000"), undefined);
		assert.equal(normalizeOrcid("0000-0001"), undefined);
		assert.equal(normalizeOrcid("not-an-orcid"), undefined);
		assert.equal(normalizeOrcid(null), undefined);
	});

	it("extractAuthorProfiles extracts authors and ORCIDs from Crossref, OpenAlex, Europe PMC, and DataCite shapes", () => {
		const crossref = extractAuthorProfiles({
			author: [
				{ given: "Oğuzhan", family: "Yüksel", ORCID: `https://orcid.org/${VALID_ORCID_1}` },
				{ given: "Ömer", family: "Yılmaz" },
			],
		});
		assert.equal(crossref.length, 2);
		assert.equal(crossref[0]?.canonicalName, "Oğuzhan Yüksel");
		assert.equal(crossref[0]?.orcid, VALID_ORCID_1);
		assert.equal(crossref[1]?.canonicalName, "Ömer Yılmaz");

		const openalex = extractAuthorProfiles({
			authorships: [
				{ author: { display_name: "Ahmet Berk Demir", orcid: `https://orcid.org/${VALID_ORCID_X}` } },
			],
		});
		assert.equal(openalex[0]?.canonicalName, "Ahmet Berk Demir");
		assert.equal(openalex[0]?.orcid, VALID_ORCID_X);

		const epmc = extractAuthorProfiles({
			authorList: {
				author: [
					{ fullName: "Yüksel O", firstName: "Oğuzhan", lastName: "Yüksel", authorId: { type: "ORCID", value: VALID_ORCID_1 } },
				],
			},
		});
		assert.equal(epmc[0]?.canonicalName, "Oğuzhan Yüksel");
		assert.equal(epmc[0]?.orcid, VALID_ORCID_1);
		assert.ok(epmc[0]?.aliases.includes("Yüksel O"));

		const datacite = extractAuthorProfiles({
			creators: [
				{
					name: "Yüksel, Oğuzhan",
					givenName: "Oğuzhan",
					familyName: "Yüksel",
					nameIdentifiers: [{ nameIdentifier: `https://orcid.org/${VALID_ORCID_1}`, nameIdentifierScheme: "ORCID" }],
				},
			],
		});
		assert.equal(datacite[0]?.canonicalName, "Oğuzhan Yüksel");
		assert.equal(datacite[0]?.orcid, VALID_ORCID_1);
		assert.ok(datacite[0]?.aliases.includes("Yüksel, Oğuzhan"));
	});

	it("authorsMatch supports Turkish diacritics, initials, ORCID precedence, and rejects conflicting given names", () => {
		// Turkish initial & comma matches
		assert.equal(authorsMatch("O. Yüksel", "Oğuzhan Yüksel"), true);
		assert.equal(authorsMatch("Yüksel, O.", "Oğuzhan Yüksel"), true);
		assert.equal(authorsMatch("O. Yuksel", "Oğuzhan Yüksel"), true);
		assert.equal(authorsMatch("Ö. Yılmaz", "Ömer Yılmaz"), true);
		assert.equal(authorsMatch("A. B. Demir", "Ahmet Berk Demir"), true);
		assert.equal(authorsMatch("Yüksel O", "Oğuzhan Yüksel"), true);

		// Conflicting given names MUST be rejected
		assert.equal(authorsMatch("Ahmet Yüksel", "Mehmet Yüksel"), false);
		assert.equal(authorsMatch("Ali Yüksel", "Ahmet Yüksel"), false);
		assert.equal(authorsMatch("A. C. Demir", "Ahmet Berk Demir"), false);
		assert.equal(authorsMatch("B. Demir", "Ahmet Berk Demir"), false);

		// ORCID takes absolute precedence
		assert.equal(
			authorsMatch(
				{ canonicalName: "O. Yuksel", orcid: VALID_ORCID_1, aliases: [] },
				{ canonicalName: "Oğuzhan Kaya-Yüksel", orcid: VALID_ORCID_1, aliases: [] },
			),
			true,
		);
		assert.equal(
			authorsMatch(
				{ canonicalName: "Ahmet Yüksel", orcid: VALID_ORCID_1, aliases: [] },
				{ canonicalName: "Ahmet Yüksel", orcid: VALID_ORCID_2, aliases: [] },
			),
			false,
		);
	});

	it("unifyAuthors and canonicalizeCorpusAuthors pick fullest Turkish names while refusing ambiguous initial merges", () => {
		const unified = unifyAuthors([
			["O. Yuksel", "A. B. Demir"],
			[{ canonicalName: "Oğuzhan Yüksel", orcid: VALID_ORCID_1, aliases: [] }, "Ahmet Berk Demir"],
			["Yüksel, O."],
		]);
		assert.deepEqual(unified.authors, ["Oğuzhan Yüksel", "Ahmet Berk Demir"]);
		assert.equal(unified.authorProfiles[0]?.orcid, VALID_ORCID_1);
		assert.ok(unified.authorProfiles[0]?.aliases.includes("O. Yuksel"));
		assert.ok(unified.authorProfiles[0]?.aliases.includes("Yüksel, O."));
		assert.ok(unified.authorProfiles[1]?.aliases.includes("A. B. Demir"));

		// Corpus-level unambiguous unification
		const corpus = canonicalizeCorpusAuthors([
			{ id: "A", authors: ["O. Yüksel", "Ahmet Yüksel"] },
			{
				id: "B",
				authors: ["Oğuzhan Yüksel", "Mehmet Yüksel"],
				authorProfiles: [{ canonicalName: "Oğuzhan Yüksel", orcid: VALID_ORCID_1, aliases: [] }],
			},
		]);
		assert.deepEqual(corpus[0]?.authors, ["Oğuzhan Yüksel", "Ahmet Yüksel"]);
		assert.equal(corpus[0]?.authorProfiles?.[0]?.orcid, VALID_ORCID_1);
		assert.ok(corpus[0]?.authorProfiles?.[0]?.aliases.includes("O. Yüksel"));
		assert.deepEqual(corpus[1]?.authors, ["Oğuzhan Yüksel", "Mehmet Yüksel"]);

		// Ambiguous corpus: both Oğuzhan Yüksel and Osman Yüksel exist -> bare "O. Yüksel" stays unmerged!
		const ambiguous = canonicalizeCorpusAuthors([
			{ id: "1", authors: ["O. Yüksel"] },
			{ id: "2", authors: ["Oğuzhan Yüksel"] },
			{ id: "3", authors: ["Osman Yüksel"] },
		]);
		assert.deepEqual(ambiguous[0]?.authors, ["O. Yüksel"]);

		// Same corpus, but "O. Yüksel" carries matching ORCID -> resolves unambiguously to Oğuzhan Yüksel
		const orcidResolved = canonicalizeCorpusAuthors([
			{ id: "1", authorProfiles: [{ canonicalName: "O. Yüksel", orcid: VALID_ORCID_1, aliases: [] }] },
			{ id: "2", authorProfiles: [{ canonicalName: "Oğuzhan Yüksel", orcid: VALID_ORCID_1, aliases: [] }] },
			{ id: "3", authors: ["Osman Yüksel"] },
		]);
		assert.deepEqual(orcidResolved[0]?.authors, ["Oğuzhan Yüksel"]);
	});
});

describe("preprint-linker: prefixes, explicit DOI relations, title+first-author pairing & collapsing", () => {
	it("recognizes all 9 preprint DOI prefixes and extracts explicit bioRxiv/ChemRxiv/Crossref links", () => {
		assert.equal(PREPRINT_DOI_PREFIXES.length, 9);
		for (const sample of [
			"10.1101/2024.01.01.123456",
			"10.48550/arXiv.2401.00001",
			"10.26434/chemrxiv-2024-abc12",
			"10.31223/X5AA11",
			"10.31219/osf.io/abc12",
			"10.31234/osf.io/psy99",
			"10.31235/osf.io/soc88",
			"10.21203/rs.3.rs-123456/v1",
			"10.20944/preprints202401.0001.v1",
		]) {
			assert.equal(isPreprintDoi(sample), true, `Expected preprint DOI: ${sample}`);
		}
		assert.equal(isPreprintDoi("10.1038/s41586-024-00001-1"), false);

		const biorxiv = extractPreprintLinks({
			doi: "10.1101/2024.01.10.555000",
			published: "10.1038/s41591-024-0001-x",
		});
		assert.equal(biorxiv.isPreprint, true);
		assert.equal(biorxiv.publishedVersionDoi, "10.1038/s41591-024-0001-x");

		const biorxivNa = extractPreprintLinks({ doi: "10.1101/2024.01.10.555001", published: "NA" });
		assert.equal(biorxivNa.isPreprint, true);
		assert.equal(biorxivNa.publishedVersionDoi, undefined);

		const chemrxiv = extractPreprintLinks({
			doi: "10.26434/chemrxiv-2024-xyz",
			vor: { vorDoi: "10.1021/jacs.4c00001" },
		});
		assert.equal(chemrxiv.isPreprint, true);
		assert.equal(chemrxiv.publishedVersionDoi, "10.1021/jacs.4c00001");

		const crossrefPublished = extractPreprintLinks({
			doi: "10.1016/j.epsl.2024.118001",
			relation: { "has-preprint": [{ "id-type": "doi", id: "10.31223/x5earth1" }] },
		});
		assert.equal(crossrefPublished.isPreprint, false);
		assert.equal(crossrefPublished.preprintOfDoi, "10.31223/x5earth1");
	});

	it("collapses bioRxiv, OSF, ChemRxiv, EarthArXiv & title+first-author preprints into peer-reviewed primary records", () => {
		// 1) Explicit bioRxiv `published` DOI link (even with slightly revised title)
		const bioPre = {
			doi: "10.1101/2024.02.01.111111",
			published: "10.1038/s41586-024-11111-1",
			title: "Draft Title: CRISPR Editing in Primary T Cells",
			authors: [{ given: "Oğuzhan", family: "Yüksel", ORCID: VALID_ORCID_1 }],
			venue: "bioRxiv",
			year: 2024,
			pdfUrl: "https://www.biorxiv.org/content/10.1101/2024.02.01.111111.full.pdf",
			abstract: "Preprint abstract with full details.",
			sources: ["biorxiv"],
		};
		const naturePub = {
			doi: "10.1038/s41586-024-11111-1",
			title: "Precision CRISPR Base Editing in Human Primary T Cells",
			authors: ["O. Yüksel"],
			venue: "Nature",
			year: 2025,
			sources: ["crossref"],
		};
		const pair1 = isPreprintPublishedPair(bioPre, naturePub);
		assert.equal(pair1?.reason, "explicit_published_doi");
		assert.equal(pair1?.published, naturePub);

		const collapsed1 = collapsePreprintPairs<Record<string, unknown>>([bioPre, naturePub]);
		assert.equal(collapsed1.collapsedCount, 1);
		assert.equal(collapsed1.records.length, 1);
		const primary1 = collapsed1.records[0]!;
		assert.equal(primary1.doi, "10.1038/s41586-024-11111-1");
		assert.equal(primary1.venue, "Nature");
		assert.equal(primary1.year, 2025);
		assert.equal(primary1.preprintOfDoi, "10.1101/2024.02.01.111111");
		assert.equal(primary1.pdfUrl, "https://www.biorxiv.org/content/10.1101/2024.02.01.111111.full.pdf");
		assert.equal(primary1.abstract, "Preprint abstract with full details.");
		assert.deepEqual(primary1.authors, ["Oğuzhan Yüksel"]);
		assert.equal(primary1.authorProfiles?.[0]?.orcid, VALID_ORCID_1);
		assert.deepEqual(primary1.sources, ["crossref", "biorxiv"]);
		assert.equal(primary1.preprintVersions?.[0]?.doi, "10.1101/2024.02.01.111111");

		// 2) ChemRxiv, EarthArXiv, OSF/PsyArXiv title+first-author & explicit links
		const chemPre = {
			doi: "10.26434/chemrxiv-2024-cat99",
			vor: { vorDoi: "10.1021/jacs.4c09999" },
			title: "Electrocatalytic CO2 Reduction on Copper Nanoclusters",
			authors: ["Ö. Yılmaz"],
			venue: "ChemRxiv",
			year: 2024,
			sources: ["chemrxiv"],
		};
		const jacsPub = {
			doi: "10.1021/jacs.4c09999",
			title: "Electrocatalytic CO2 Reduction on Copper Nanoclusters",
			authors: ["Ömer Yılmaz"],
			venue: "JACS",
			year: 2025,
			sources: ["openalex"],
		};
		const earthPre = {
			doi: "10.31223/x5geo77",
			title: "Seismic Tomography of the Anatolian Fault Zone Using Ambient Noise",
			authors: ["A. B. Demir"],
			venue: "EarthArXiv",
			year: 2023,
			sources: ["eartharxiv"],
		};
		const epslPub = {
			doi: "10.1016/j.epsl.2024.118777",
			title: "Seismic Tomography of the Anatolian Fault Zone Using Ambient Noise",
			authors: ["Ahmet Berk Demir"],
			venue: "Earth and Planetary Science Letters",
			year: 2024,
			sources: ["crossref"],
		};
		const osfPre = {
			doi: "10.31234/osf.io/psy42",
			publishedVersionDoi: "10.1037/amp0000999",
			title: "Open Science Replication Metrics in Social Psychology",
			authors: ["Yüksel, O."],
			venue: "PsyArXiv",
			year: 2023,
			sources: ["psyarxiv"],
		};
		const ampPub = {
			doi: "10.1037/amp0000999",
			title: "Open Science Replication Metrics in Social Psychology",
			authors: ["Oğuzhan Yüksel"],
			venue: "American Psychologist",
			year: 2024,
			sources: ["semanticscholar"],
		};
		// Non-matching author pair MUST NOT collapse!
		const unrelatedPre = {
			doi: "10.31219/osf.io/diff1",
			title: "Neural Decoding of Auditory Speech Signals in Humans",
			authors: ["Ahmet Yüksel"],
			venue: "OSF Preprints",
			year: 2024,
			sources: ["osf"],
		};
		const unrelatedPub = {
			doi: "10.1000/neuro.2025.1",
			title: "Neural Decoding of Auditory Speech Signals in Humans",
			authors: ["Mehmet Yüksel"],
			venue: "NeuroImage",
			year: 2025,
			sources: ["pubmed"],
		};

		const batch = collapsePreprintPairs<Record<string, unknown>>([
			chemPre, jacsPub, earthPre, epslPub, osfPre, ampPub, unrelatedPre, unrelatedPub,
		]);
		assert.equal(batch.collapsedCount, 3);
		assert.equal(batch.records.length, 5);
		assert.equal(batch.records.find((r) => r.doi === "10.1021/jacs.4c09999")?.preprintOfDoi, "10.26434/chemrxiv-2024-cat99");
		assert.equal(batch.records.find((r) => r.doi === "10.1016/j.epsl.2024.118777")?.preprintOfDoi, "10.31223/x5geo77");
		assert.equal(batch.records.find((r) => r.doi === "10.1037/amp0000999")?.preprintOfDoi, "10.31234/osf.io/psy42");
		// Ahmet vs Mehmet stayed separate!
		assert.ok(batch.records.find((r) => r.doi === "10.31219/osf.io/diff1"));
		assert.ok(batch.records.find((r) => r.doi === "10.1000/neuro.2025.1"));
	});
});

describe("End-to-end integration: mergeSourceResults, inventory, batch-reconcile & reference-library", () => {
	it("science-database-merge collapses preprints, counts preprintsCollapsed, and unifies corpus authors", () => {
		const merged = mergeSourceResults([
			{
				source: "biorxiv",
				results: [
					{
						doi: "10.1101/2024.05.01.555555",
						published: "10.1038/s41598-025-55555-0",
						title: "Adaptive Cooling for Lithium-Ion Battery Modules",
						authors: ["O. Yüksel"],
						year: 2024,
						venue: "bioRxiv",
						pdfUrl: "https://biorxiv.org/555555.pdf",
					},
				],
			},
			{
				source: "openalex",
				results: [
					{
						doi: "10.1038/s41598-025-55555-0",
						title: "Adaptive Cooling for Lithium-Ion Battery Modules",
						authorships: [{ author: { display_name: "Oğuzhan Yüksel", orcid: `https://orcid.org/${VALID_ORCID_1}` } }],
						year: 2025,
						venue: "Scientific Reports",
						citationCount: 12,
					},
					{
						doi: "10.1016/j.apenergy.2025.100001",
						title: "Second Paper on Thermal Pack Control",
						authors: ["Yüksel, O."],
						year: 2025,
						venue: "Applied Energy",
						citationCount: 5,
					},
				],
			},
		]);

		assert.equal(merged.preprintsCollapsed, 1);
		assert.equal(merged.duplicates, 1);
		assert.equal(merged.results.length, 2);

		const main = merged.results.find((r) => r.doi === "10.1038/s41598-025-55555-0")!;
		assert.equal(main.venue, "Scientific Reports");
		assert.equal(main.year, 2025);
		assert.equal(main.preprintOfDoi, "10.1101/2024.05.01.555555");
		assert.equal(main.pdfUrl, "https://biorxiv.org/555555.pdf");
		assert.deepEqual(main.sources, ["openalex", "biorxiv"]);
		assert.deepEqual(main.alsoIn, ["biorxiv"]);
		assert.deepEqual(main.authors, ["Oğuzhan Yüksel"]);
		assert.equal(main.authorProfiles?.[0]?.orcid, VALID_ORCID_1);

		// Second paper's "Yüksel, O." unified across corpus to "Oğuzhan Yüksel" with ORCID!
		const second = merged.results.find((r) => r.doi === "10.1016/j.apenergy.2025.100001")!;
		assert.deepEqual(second.authors, ["Oğuzhan Yüksel"]);
		assert.equal(second.authorProfiles?.[0]?.orcid, VALID_ORCID_1);
	});

	it("inventory dedupeCanonicalRecords collapses preprints & unifies authors while keeping canMergeRecords strict", () => {
		assert.equal(canMergeRecords({ doi: "10.1101/a" }, { doi: "10.1038/b" }), false);

		const preRow = extractCanonicalRow(
			{
				doi: "10.26434/chemrxiv-2024-777",
				vor: { vorDoi: "10.1039/d4sc00777a" },
				title: "Catalytic Water Splitting Over Perovskite Oxides",
				authors: ["Ö. Yılmaz"],
				year: 2024,
				openAccessPdf: "https://chemrxiv.org/777.pdf",
				abstract: "Detailed electrocatalysis preprint abstract.",
			},
			"chemrxiv",
		);
		const pubRow = extractCanonicalRow(
			{
				doi: "10.1039/d4sc00777a",
				title: "Catalytic Water Splitting Over Perovskite Oxides",
				author: [{ given: "Ömer", family: "Yılmaz", ORCID: VALID_ORCID_2 }],
				year: 2025,
				venue: "Chemical Science",
			},
			"crossref",
		);
		const otherRow = extractCanonicalRow(
			{
				doi: "10.1039/d5sc00888b",
				title: "Follow-up Perovskite Stability Study",
				authors: ["Yılmaz, Ö.", "Ahmet Yüksel"],
				year: 2025,
				venue: "Chemical Science",
			},
			"openalex",
		);
		const distinctAuthorRow = extractCanonicalRow(
			{
				doi: "10.1039/d5sc00999c",
				title: "Unrelated Perovskite Study",
				authors: ["Mehmet Yüksel"],
				year: 2025,
				venue: "Chemical Science",
			},
			"openalex",
		);

		const res = dedupeCanonicalRecords([preRow, pubRow, otherRow, distinctAuthorRow]);
		assert.equal(res.preprintsCollapsed, 1);
		assert.equal(res.records.length, 3);

		const primary = res.records.find((r) => r.doi === "10.1039/d4sc00777a")!;
		assert.equal(primary.venue, "Chemical Science");
		assert.equal(primary.year, 2025);
		assert.equal(primary.isPreprint, false);
		assert.equal(primary.preprintOfDoi, "10.26434/chemrxiv-2024-777");
		assert.equal(primary.openAccessPdf, "https://chemrxiv.org/777.pdf");
		assert.equal(primary.abstract, "Detailed electrocatalysis preprint abstract.");
		assert.deepEqual(primary.authors, ["Ömer Yılmaz"]);
		assert.equal(primary.authorProfiles?.[0]?.orcid, VALID_ORCID_2);

		const followUp = res.records.find((r) => r.doi === "10.1039/d5sc00888b")!;
		assert.deepEqual(followUp.authors, ["Ömer Yılmaz", "Ahmet Yüksel"]);
		assert.equal(followUp.authorProfiles?.[0]?.orcid, VALID_ORCID_2);

		const distinct = res.records.find((r) => r.doi === "10.1039/d5sc00999c")!;
		assert.deepEqual(distinct.authors, ["Mehmet Yüksel"]);
	});

	it("runBatchReconcile collapses preprint↔published pairs and canonicalizes authors/ORCIDs without network calls", async (t) => {
		const ws = makeTempWorkspace();
		t.after(() => rmSync(ws, { recursive: true, force: true }));
		const slug = "reconcile-preprint-unify";

		const preRecord = extractCanonicalRow(
			{
				title: "Anatolian Geothermal Reservoir Modeling with Deep Learning",
				doi: "10.31223/x5geo2024",
				authors: ["O. Yüksel"],
				year: 2024,
				venue: "EarthArXiv",
				openAccessPdf: "https://eartharxiv.org/x5geo2024.pdf",
			},
			"eartharxiv",
		);
		preRecord.recordId = "R1";

		const pubRecord = extractCanonicalRow(
			{
				title: "Anatolian Geothermal Reservoir Modeling with Deep Learning",
				doi: "10.1016/j.geothermics.2025.102999",
				author: [{ given: "Oğuzhan", family: "Yüksel", ORCID: VALID_ORCID_1 }],
				year: 2025,
				venue: "Geothermics",
				abstract: "Peer-reviewed geothermal modeling results.",
			},
			"crossref",
		);
		pubRecord.recordId = "R2";

		const secondPaper = extractCanonicalRow(
			{
				title: "Geothermal Heat Exchanger Optimization in Central Anatolia",
				doi: "10.1016/j.geothermics.2025.103000",
				authors: ["Yüksel, O."],
				year: 2025,
				venue: "Geothermics",
				abstract: "Follow-up geothermal heat exchanger optimization.",
			},
			"openalex",
		);
		secondPaper.recordId = "R3";

		const inv: ResearchInventory = {
			schemaVersion: INVENTORY_SCHEMA_VERSION,
			slug,
			topic: "Anatolian geothermal modeling",
			createdAt: "2026-12-01T10:00:00.000Z",
			updatedAt: "2026-12-01T10:00:00.000Z",
			queries: {
				englishQuery: "Anatolian geothermal modeling",
				turkishDirect: "Anadolu jeotermal modelleme",
				turkishSynonym: null,
				extraEnglishQueries: [],
			},
			channelStats: [{ channel: "crossref", status: "ok", returned: 3, detail: "" }],
			queryLog: [],
			rawCount: 3,
			duplicates: 0,
			records: [preRecord, pubRecord, secondPaper],
		};
		writeFileAtomicSync(join(ws, "outputs", ".drafts", `${slug}-inventory.json`), `${JSON.stringify(inv, null, 2)}\n`);

		const result = await runBatchReconcile(
			{ workspace: ws, slug, skipSciDb: true },
			{
				unpaywallEmail: "",
				batchArxivLookupFn: async (dois) =>
					new Map(dois.map((d) => [d, { status: "not_found" as const, method: "semanticscholar-batch" as const }])),
				batchOpenAlexLookupFn: async () => [],
				integrityCheckFn: async (params) => ({
					results: params.query
						.split(",")
						.map((d) => d.trim())
						.filter(Boolean)
						.map((doi) => ({ doi, status: "clean" as const, notices: [] })),
				}),
				searchFn: async () => ({ results: [] }),
			},
		);

		assert.equal(result.inventory.records.length, 2);
		const primary = result.inventory.records.find((r) => r.doi === "10.1016/j.geothermics.2025.102999")!;
		assert.equal(primary.venue, "Geothermics");
		assert.equal(primary.year, 2025);
		assert.equal(primary.isPreprint, false);
		assert.equal(primary.preprintOfDoi, "10.31223/x5geo2024");
		assert.equal(primary.openAccessPdf, "https://eartharxiv.org/x5geo2024.pdf");
		assert.deepEqual(primary.authors, ["Oğuzhan Yüksel"]);
		assert.equal(primary.authorProfiles?.[0]?.orcid, VALID_ORCID_1);
		assert.equal(primary.preprintVersions?.[0]?.doi, "10.31223/x5geo2024");

		const second = result.inventory.records.find((r) => r.doi === "10.1016/j.geothermics.2025.103000")!;
		assert.deepEqual(second.authors, ["Oğuzhan Yüksel"]);
		assert.equal(second.authorProfiles?.[0]?.orcid, VALID_ORCID_1);
	});

	it("reference-library stores optional authorProfiles and unifies authors on import and upsert", (t) => {
		const ws = makeTempWorkspace("katip-ref-unify-");
		t.after(() => rmSync(ws, { recursive: true, force: true }));

		const cslItems = [
			{
				id: "yuksel2025",
				title: "Turkish Academic Author Disambiguation",
				author: [{ given: "Oğuzhan", family: "Yüksel", ORCID: `https://orcid.org/${VALID_ORCID_1}` }],
				issued: { "date-parts": [[2025]] },
				DOI: "10.1000/tr.auth.1",
			},
		];
		const parsed = parseCslJson(cslItems);
		assert.equal(parsed[0]?.authorProfiles?.[0]?.orcid, VALID_ORCID_1);

		writeFileSync(join(ws, "first.csl.json"), JSON.stringify({ items: cslItems }), "utf8");
		importReferencesToLibrary({ workspace: ws, inputPath: "first.csl.json" });

		// Upsert a second paper with initial-only "O. Yüksel" + a third with "Ahmet Yüksel" and "Mehmet Yüksel"
		upsertRecordsToLibrary({
			workspace: ws,
			records: [
				{
					citekey: "yuksel2024short",
					title: "Earlier Study on Citation Graphs",
					authors: ["O. Yüksel", "Ahmet Yüksel"],
					year: 2024,
					doi: "10.1000/tr.auth.2",
				},
				{
					citekey: "yuksel2024other",
					title: "Separate Study by Different Yüksel",
					authors: ["Mehmet Yüksel"],
					year: 2024,
					doi: "10.1000/tr.auth.3",
				},
			],
		});

		const lib = readReferenceLibrary(ws);
		assert.equal(lib.entries.length, 3);
		const second = lib.entries.find((e) => e.citekey === "yuksel2024short")!;
		assert.deepEqual(second.authors, ["Oğuzhan Yüksel", "Ahmet Yüksel"]);
		assert.equal(second.authorProfiles?.[0]?.orcid, VALID_ORCID_1);
		assert.ok(second.authorProfiles?.[0]?.aliases.includes("O. Yüksel"));

		const third = lib.entries.find((e) => e.citekey === "yuksel2024other")!;
		assert.deepEqual(third.authors, ["Mehmet Yüksel"]);
	});
});
