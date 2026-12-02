import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
	DEFAULT_REFERENCE_LIBRARY_RELATIVE,
	formatReferenceEntry,
	importReferencesToLibrary,
	parseBibtex,
	parseCslJson,
	readReferenceLibrary,
	resolveCitekeysInMarkdown,
	type ReferenceLibraryEntry,
} from "../scripts/lib/research/reference-library.mjs";
import { ResearchError } from "../scripts/lib/research/workspace.mjs";
import { REFERENCES_USAGE, handleReferencesCommand } from "../src/commands/references.js";

function makeTempWorkspace(): string {
	const root = mkdtempSync(join(tmpdir(), "katip-ref-lib-"));
	mkdirSync(join(root, "outputs"), { recursive: true });
	return root;
}

async function captureCommand(
	fn: () => Promise<number>,
): Promise<{ code: number; stdout: string; stderr: string }> {
	let stdout = "";
	let stderr = "";
	const origOut = process.stdout.write.bind(process.stdout);
	const origErr = process.stderr.write.bind(process.stderr);
	process.stdout.write = ((chunk: string | Uint8Array) => {
		stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
		return true;
	}) as typeof process.stdout.write;
	process.stderr.write = ((chunk: string | Uint8Array) => {
		stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
		return true;
	}) as typeof process.stderr.write;
	try {
		const code = await fn();
		return { code, stdout, stderr };
	} finally {
		process.stdout.write = origOut;
		process.stderr.write = origErr;
	}
}

describe("parseBibtex", () => {
	it("parses nested braces, quoted values, bare numbers, multi-line fields, trailing commas and Turkish LaTeX diacritics", () => {
		const bib = `
% Yorum satırı
@comment{Bu blok atlanmalı}
@string{trj = "T{\\"u}rkiye Bili{\\c{s}}im Dergisi"}

@article{yilmaz2024derin,
  title = {T{\\"u}rkiye'de {Derin} {\\"O}{\\u{g}}renme ve {\\c{C}}a\\u{g}da\\c{s} {NLP}:
           {\\.I}lk {\\c{S}}ablonlar, K{\\i}sa {\\'e}t{\\"u}d ve {\\"U}retim},
  author = {Ay{\\c{s}}e Y{\\i}lmaz and Mehmet {\\"O}z AND {World Health and Research Group}},
  journal = trj,
  year = 2024,
  volume = {14},
  number = "2",
  pages = {101--124},
  doi = {https://doi.org/10.1234/TRB.2024.01},
  url = {https://example.org/yilmaz2024},
  pmid = {39123456},
  pmcid = {PMC11223344},
}

@inproceedings{demir2023konferans,
  title = "K{\\"u}{\\c{c}}{\\"u}k Modellerde \\u{G}e\\c{c}i{\\c{s}} ve \\"Ozetleme",
  author = {Demir, Can and {\\c{S}}ahin, Elif},
  booktitle = {Ulusal Yapay Zek{\\^a} Sempozyumu},
  year = {2023},
  pages = {15-22},
}
`;
		const entries = parseBibtex(bib);
		assert.equal(entries.length, 2);

		const first = entries[0]!;
		assert.equal(first.citekey, "yilmaz2024derin");
		assert.equal(
			first.title,
			"Türkiye'de Derin Öğrenme ve Çağdaş NLP: İlk Şablonlar, Kısa étüd ve Üretim",
		);
		assert.deepEqual(first.authors, [
			"Ayşe Yılmaz",
			"Mehmet Öz",
			"World Health and Research Group",
		]);
		assert.equal(first.venue, "Türkiye Bilişim Dergisi");
		assert.equal(first.year, 2024);
		assert.equal(first.volume, "14");
		assert.equal(first.issue, "2");
		assert.equal(first.pages, "101--124");
		assert.equal(first.doi, "10.1234/trb.2024.01");
		assert.equal(first.url, "https://example.org/yilmaz2024");
		assert.equal(first.pmid, "39123456");
		assert.equal(first.pmcid, "PMC11223344");
		assert.equal(first.type, "article");
		assert.equal(first.sourceFormat, "bibtex");

		const second = entries[1]!;
		assert.equal(second.citekey, "demir2023konferans");
		assert.equal(second.title, "Küçük Modellerde Ğeçiş ve Özetleme");
		assert.deepEqual(second.authors, ["Demir, Can", "Şahin, Elif"]);
		assert.equal(second.venue, "Ulusal Yapay Zekâ Sempozyumu");
		assert.equal(second.year, 2023);
		assert.equal(second.type, "inproceedings");
	});

	it("returns empty array for empty input and throws E_REF_PARSE for unclosed entries", () => {
		assert.deepEqual(parseBibtex(""), []);
		assert.deepEqual(parseBibtex("   \n  "), []);
		assert.throws(
			() => parseBibtex("@article{broken2024, title = {Unclosed"),
			(err: unknown) => err instanceof ResearchError && err.code === "E_REF_PARSE",
		);
		assert.throws(
			() => parseBibtex("@article{missingEnd, title = {Done}"),
			(err: unknown) => err instanceof ResearchError && err.code === "E_REF_PARSE",
		);
	});
});

describe("parseCslJson", () => {
	it("parses both array and { items: [...] } formats from objects and JSON strings", () => {
		const rawItems = [
			{
				id: "item-1",
				"citation-key": "kaya2024nlp",
				type: "article-journal",
				title: "Turkish Clinical NLP Benchmarks",
				author: [
					{ family: "Kaya", given: "Zeynep" },
					{ literal: "Turkish NLP Consortium" },
				],
				issued: { "date-parts": [[2024, 5, 1]] },
				"container-title": "Journal of Biomedical Informatics",
				volume: 150,
				issue: "4",
				page: "104-118",
				DOI: "10.1016/j.jbi.2024.104118",
				URL: "https://example.org/kaya2024",
				PMID: "38111222",
				PMCID: "PMC9988776",
			},
			{
				id: "arslan2022",
				type: "paper-conference",
				title: "Retrieval Augmented Generation",
				author: [{ family: "Arslan", given: "Burak" }],
				issued: { "date-parts": [[2022]] },
				"container-title": "EMNLP 2022",
			},
		];

		const fromArray = parseCslJson(rawItems);
		assert.equal(fromArray.length, 2);
		assert.equal(fromArray[0]!.citekey, "kaya2024nlp");
		assert.deepEqual(fromArray[0]!.authors, ["Zeynep Kaya", "Turkish NLP Consortium"]);
		assert.equal(fromArray[0]!.year, 2024);
		assert.equal(fromArray[0]!.venue, "Journal of Biomedical Informatics");
		assert.equal(fromArray[0]!.volume, "150");
		assert.equal(fromArray[0]!.issue, "4");
		assert.equal(fromArray[0]!.pages, "104-118");
		assert.equal(fromArray[0]!.doi, "10.1016/j.jbi.2024.104118");
		assert.equal(fromArray[0]!.pmid, "38111222");
		assert.equal(fromArray[0]!.pmcid, "PMC9988776");
		assert.equal(fromArray[0]!.sourceFormat, "csl-json");
		assert.equal(fromArray[1]!.citekey, "arslan2022");

		const fromWrappedJson = parseCslJson(JSON.stringify({ items: rawItems }));
		assert.deepEqual(fromWrappedJson, fromArray);
	});

	it("throws E_REF_PARSE on malformed JSON or unsupported shape", () => {
		assert.throws(
			() => parseCslJson("{not-json"),
			(err: unknown) => err instanceof ResearchError && err.code === "E_REF_PARSE",
		);
		assert.throws(
			() => parseCslJson(JSON.stringify({ wrong: [] })),
			(err: unknown) => err instanceof ResearchError && err.code === "E_REF_PARSE",
		);
	});
});

describe("importReferencesToLibrary & readReferenceLibrary", () => {
	it("imports atomically, deduplicates by DOI, citekey, and title+year, and merges missing metadata", () => {
		const workspace = makeTempWorkspace();
		try {
			const initial = readReferenceLibrary(workspace);
			assert.deepEqual(initial, { schemaVersion: 1, updatedAt: null, entries: [] });

			const bibPath = join(workspace, "refs.bib");
			writeFileSync(
				bibPath,
				`
@article{smith2024,
  title = {Quantum Sensing in Medicine},
  author = {Alice Smith},
  year = {2024},
  doi = {10.1000/qsm.2024},
}
@article{yilmaz2023,
  title = {T{\\"u}rkiye'de E{\\u{g}}itim Politikalar{\\i}},
  author = {Ay{\\c{s}}e Y{\\i}lmaz},
  year = {2023},
}
`,
				"utf8",
			);

			const firstImport = importReferencesToLibrary({ workspace, inputPath: "refs.bib" });
			assert.equal(firstImport.format, "bibtex");
			assert.equal(firstImport.libraryPath, DEFAULT_REFERENCE_LIBRARY_RELATIVE);
			assert.equal(firstImport.parsed, 2);
			assert.equal(firstImport.added, 2);
			assert.equal(firstImport.updated, 0);
			assert.equal(firstImport.total, 2);

			// Second import in CSL-JSON:
			// 1) matches smith2024 by DOI (uppercase) with different citekey -> keeps smith2024 and fills venue/pages
			// 2) matches yilmaz2023 by citekey (different case) -> fills volume
			// 3) matches yilmaz2023 by normalized title+year with different citekey -> fills url
			// 4) adds one brand-new entry
			const jsonPath = join(workspace, "more.csl.json");
			writeFileSync(
				jsonPath,
				JSON.stringify({
					items: [
						{
							id: "smith-alt-key",
							title: "Quantum Sensing in Medicine",
							DOI: "https://doi.org/10.1000/QSM.2024",
							"container-title": "Nature Physics",
							page: "12-19",
						},
						{
							id: "YILMAZ2023",
							title: "Türkiye'de Eğitim Politikaları",
							volume: "9",
						},
						{
							id: "completely-other-key",
							title: "Turkiye'de Egitim Politikalari",
							issued: { "date-parts": [[2023]] },
							URL: "https://example.org/egitim2023",
						},
						{
							id: "brandnew2025",
							title: "New Horizon Study",
							author: [{ family: "Lee", given: "Min" }],
							issued: { "date-parts": [[2025]] },
						},
					],
				}),
				"utf8",
			);

			const secondImport = importReferencesToLibrary({ workspace, inputPath: "more.csl.json" });
			assert.equal(secondImport.format, "csl-json");
			assert.equal(secondImport.parsed, 4);
			assert.equal(secondImport.added, 1);
			assert.equal(secondImport.updated, 3);
			assert.equal(secondImport.total, 3);

			const persisted = readReferenceLibrary(workspace);
			assert.equal(persisted.schemaVersion, 1);
			assert.ok(persisted.updatedAt);
			assert.equal(persisted.entries.length, 3);

			const smith = persisted.entries.find((e) => e.citekey === "smith2024");
			assert.ok(smith);
			assert.equal(smith.venue, "Nature Physics");
			assert.equal(smith.pages, "12-19");

			const yilmaz = persisted.entries.find((e) => e.citekey === "yilmaz2023");
			assert.ok(yilmaz);
			assert.equal(yilmaz.volume, "9");
			assert.equal(yilmaz.url, "https://example.org/egitim2023");

			// Empty file throws E_REF_EMPTY
			writeFileSync(join(workspace, "empty.bib"), "   \n", "utf8");
			assert.throws(
				() => importReferencesToLibrary({ workspace, inputPath: "empty.bib" }),
				(err: unknown) => err instanceof ResearchError && err.code === "E_REF_EMPTY",
			);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});
});

describe("resolveCitekeysInMarkdown & formatReferenceEntry", () => {
	const library: ReferenceLibraryEntry[] = [
		{
			citekey: "alpha2024",
			title: "Alpha Study",
			authors: ["Ayşe Yılmaz", "Mehmet Öz"],
			year: 2024,
			venue: "Science TR",
			volume: "10",
			issue: "2",
			pages: "1-15",
			doi: "10.1000/alpha",
		},
		{
			citekey: "beta2023",
			title: "Beta Methods",
			authors: ["Can Demir"],
			year: 2023,
			venue: "Nature Methods",
			url: "https://example.org/beta",
		},
	];

	it("formats APA7 entries cleanly with DOI, URL, or neither", () => {
		assert.equal(
			formatReferenceEntry(library[0]!),
			"Ayşe Yılmaz, & Mehmet Öz. (2024). Alpha Study. Science TR, 10(2), 1-15. https://doi.org/10.1000/alpha",
		);
		assert.equal(
			formatReferenceEntry({ citekey: "nolink", title: "Plain Book", authors: ["Ali Veli"], year: 2020 }),
			"Ali Veli. (2020). Plain Book.",
		);
	});

	it("skips fenced code blocks, inline code, and markdown URLs while resolving single & multi citekeys", () => {
		const md = [
			"# Rapor",
			"",
			"İlk bulgu [@alpha2024] ve karşılaştırma [@alpha2024; @beta2023] olarak raporlandı.",
			"Büyük-küçük harf duyarsız [@ALPHA2024] ve ön ekli [bkz. @beta2023, s. 5].",
			"Bilinmeyen kaynaklar [@missing2020] ve tekrar [@missing2020] korunur.",
			"Satır içi kod `[@alpha2024]` ve çift ``[@beta2023]`` dokunulmaz.",
			"Bağlantı hedefi [örnek](https://example.com/[@notcite]) ve [wiki](https://en.wikipedia.org/wiki/A_(b)/[@notcite2]) dokunulmaz.",
			"",
			"```markdown",
			"Kod bloğu içindeki [@alpha2024] ve [@ghost] değişmez.",
			"```",
			"",
			"~~~text",
			"Tilde bloğu içindeki [@beta2023] değişmez.",
			"~~~",
			"",
		].join("\n");

		const res = resolveCitekeysInMarkdown(md, library);
		assert.ok(res.markdown.includes("İlk bulgu [1] ve karşılaştırma [1, 2] olarak raporlandı."));
		assert.ok(res.markdown.includes("Büyük-küçük harf duyarsız [1] ve ön ekli [bkz. 2, s. 5]."));
		assert.ok(res.markdown.includes("Bilinmeyen kaynaklar [@missing2020] ve tekrar [@missing2020] korunur."));
		assert.ok(res.markdown.includes("Satır içi kod `[@alpha2024]` ve çift ``[@beta2023]`` dokunulmaz."));
		assert.ok(res.markdown.includes("[örnek](https://example.com/[@notcite])"));
		assert.ok(res.markdown.includes("[wiki](https://en.wikipedia.org/wiki/A_(b)/[@notcite2])"));
		assert.ok(res.markdown.includes("Kod bloğu içindeki [@alpha2024] ve [@ghost] değişmez."));
		assert.ok(res.markdown.includes("Tilde bloğu içindeki [@beta2023] değişmez."));

		assert.deepEqual(res.unresolvedCitekeys, ["missing2020"]);
		assert.deepEqual(res.citekeyToIndex, { alpha2024: 1, beta2023: 2 });
		assert.equal(res.resolvedSources.length, 2);
		assert.ok(res.markdown.includes("## Kaynakça\n\n1. Ayşe Yılmaz, & Mehmet Öz."));
		assert.ok(res.markdown.includes("2. Can Demir. (2023). Beta Methods. Nature Methods. https://example.org/beta"));
	});

	it("replaces existing ## Kaynaklar section while keeping trailing sections and respects appendBibliography: false", () => {
		const md = [
			"# Başlık",
			"",
			"Metin [@beta2023].",
			"",
			"## Kaynaklar",
			"",
			"1. Eski kaynak",
			"",
			"## Ekler",
			"",
			"Ek içerik.",
		].join("\n");

		const replaced = resolveCitekeysInMarkdown(md, library);
		assert.ok(!replaced.markdown.includes("Eski kaynak"));
		assert.ok(replaced.markdown.includes("## Kaynakça\n\n1. Can Demir."));
		assert.ok(replaced.markdown.includes("## Ekler\n\nEk içerik."));

		const noBib = resolveCitekeysInMarkdown("Sadece [@beta2023] ve [@alpha2024].", library, {
			appendBibliography: false,
			startingIndex: 5,
		});
		assert.equal(noBib.markdown, "Sadece [5] ve [6].");
		assert.ok(!noBib.markdown.includes("## Kaynakça"));
		assert.deepEqual(noBib.citekeyToIndex, { beta2023: 5, alpha2024: 6 });
	});
});

describe("handleReferencesCommand", () => {
	it("supports yardim, invalid subcommand, ice-aktar, liste, and coz", async () => {
		const workspace = makeTempWorkspace();
		try {
			const helpRes = await captureCommand(() =>
				handleReferencesCommand({ subcommand: "yardim", args: [], cwd: workspace }),
			);
			assert.equal(helpRes.code, 0);
			assert.equal(helpRes.stdout.trim(), REFERENCES_USAGE.trim());

			const missingSub = await captureCommand(() =>
				handleReferencesCommand({ subcommand: undefined, args: [], cwd: workspace }),
			);
			assert.equal(missingSub.code, 0);
			assert.ok(missingSub.stdout.includes("katip kaynak"));

			const invalidSub = await captureCommand(() =>
				handleReferencesCommand({ subcommand: "bilinmeyen", args: [], cwd: workspace }),
			);
			assert.equal(invalidSub.code, 1);
			assert.ok(invalidSub.stderr.includes("Bilinmeyen kaynak alt komutu"));

			const emptyList = await captureCommand(() =>
				handleReferencesCommand({ subcommand: "liste", args: [], cwd: workspace }),
			);
			assert.equal(emptyList.code, 0);
			assert.ok(emptyList.stdout.includes("boş"));

			writeFileSync(
				join(workspace, "sources.bib"),
				`@article{k1, title={Test Makalesi}, author={Ali Kaya}, year={2024}, doi={10.1000/k1}}\n`,
				"utf8",
			);
			const importRes = await captureCommand(() =>
				handleReferencesCommand({ subcommand: "ice-aktar", args: ["sources.bib"], cwd: workspace }),
			);
			assert.equal(importRes.code, 0);
			assert.ok(importRes.stdout.includes("1 eklendi"));

			const listRes = await captureCommand(() =>
				handleReferencesCommand({ subcommand: "liste", args: [], cwd: workspace }),
			);
			assert.equal(listRes.code, 0);
			assert.ok(listRes.stdout.includes("[@k1]"));
			assert.ok(listRes.stdout.includes("Test Makalesi"));

			writeFileSync(
				join(workspace, "outputs/draft.md"),
				"# Deneme\n\nBulgular [@k1] ve [@yok] ile desteklenir.\n",
				"utf8",
			);
			const resolveRes = await captureCommand(() =>
				handleReferencesCommand({
					subcommand: "coz",
					args: ["outputs/draft.md", "--cikti", "outputs/resolved.md"],
					cwd: workspace,
				}),
			);
			assert.equal(resolveRes.code, 0);
			assert.ok(resolveRes.stdout.includes("Çözülen kaynak: 1"));
			assert.ok(resolveRes.stderr.includes("@yok"));

			const resolvedText = readFileSync(join(workspace, "outputs/resolved.md"), "utf8");
			assert.ok(resolvedText.includes("Bulgular [1] ve [@yok] ile desteklenir."));
			assert.ok(resolvedText.includes("## Kaynakça"));
			assert.ok(resolvedText.includes("1. Ali Kaya. (2024). Test Makalesi. https://doi.org/10.1000/k1"));

			// In-place overwrite when --cikti is omitted
			const inPlaceRes = await captureCommand(() =>
				handleReferencesCommand({ subcommand: "coz", args: ["outputs/draft.md"], cwd: workspace }),
			);
			assert.equal(inPlaceRes.code, 0);
			const overwritten = readFileSync(join(workspace, "outputs/draft.md"), "utf8");
			assert.ok(overwritten.includes("Bulgular [1] ve [@yok]"));
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});
});
