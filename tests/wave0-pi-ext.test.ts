import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";

import { buildHelpSections } from "../extensions/research-tools/commands/help.js";
import { collectArtifacts, registerOutputsCommand } from "../extensions/research-tools/commands/project.js";
import { searchExactOpenAlex } from "../extensions/research-tools/databases/science-database-openalex-exact.js";
import { scienceDatabaseSearch } from "../extensions/research-tools/databases/science-databases.js";
import { extensionCommandSpecs } from "../metadata/commands.mjs";

const originalFetch = globalThis.fetch;
const originalKatipHome = process.env.KATIP_HOME;
const isolatedKatipHome = mkdtempSync(join(tmpdir(), "katip-wave0-pi-ext-home-"));

beforeEach(() => {
	process.env.KATIP_HOME = isolatedKatipHome;
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	if (originalKatipHome === undefined) delete process.env.KATIP_HOME;
	else process.env.KATIP_HOME = originalKatipHome;
});

after(() => {
	rmSync(isolatedKatipHome, { recursive: true, force: true });
});

function jsonResponse(body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status: 200,
		headers: { "content-type": "application/json" },
	});
}

test("buildHelpSections exposes Araştırma Motoru and DOCX Dışa Aktarma sections and retains dynamic sections", () => {
	const liveNames = ["arastir", "arastirma", "docx", "docx-ayar", "yardim", "arama"];
	const pi = {
		getCommands: () => liveNames.map((name) => ({ name, description: undefined })),
	} as never;

	const sections = buildHelpSections(pi);
	const titles = sections.map((section) => section.title);

	assert.ok(titles.includes("Araştırma İş Akışları"));
	assert.ok(titles.includes("Araştırma Motoru"));
	assert.ok(titles.includes("DOCX Dışa Aktarma"));
	assert.ok(titles.indexOf("Araştırma İş Akışları") < titles.indexOf("Araştırma Motoru"));
	assert.ok(titles.indexOf("Araştırma Motoru") < titles.indexOf("DOCX Dışa Aktarma"));
	assert.ok(titles.indexOf("DOCX Dışa Aktarma") < titles.indexOf("Proje ve Oturum"));

	const engineSection = sections.find((section) => section.title === "Araştırma Motoru");
	assert.ok(engineSection?.commands.some((cmd) => cmd.usage.startsWith("/arastirma")));

	const docxSection = sections.find((section) => section.title === "DOCX Dışa Aktarma");
	assert.ok(docxSection?.commands.some((cmd) => cmd.usage.startsWith("/docx <slug|ayar>")));
	assert.equal(docxSection?.commands.some((cmd) => cmd.usage.startsWith("/docx-ayar")), false);

	const allSections = buildHelpSections(pi, { includeHidden: true });
	const allDocxSection = allSections.find((section) => section.title === "DOCX Dışa Aktarma");
	assert.ok(allDocxSection?.commands.some((cmd) => cmd.usage.startsWith("/docx-ayar")));

	// Dynamic section fallback: a newly added section outside the preferred list is still included.
	const dynamicSpec = {
		name: "gelecek-komut",
		args: "<arg>",
		section: "Dinamik Test Bölümü",
		description: "Gelecekte eklenecek örnek komut.",
		publicDocs: true,
	};
	extensionCommandSpecs.push(dynamicSpec);
	try {
		const piWithDynamic = {
			getCommands: () => [...liveNames, "gelecek-komut"].map((name) => ({ name, description: undefined })),
		} as never;
		const dynamicSections = buildHelpSections(piWithDynamic);
		const extra = dynamicSections.find((section) => section.title === "Dinamik Test Bölümü");
		assert.ok(extra, "dinamik bölüm buildHelpSections içinde görünmeli");
		assert.equal(extra?.commands[0]?.usage, "/gelecek-komut <arg>");
	} finally {
		extensionCommandSpecs.pop();
	}
});

test("/ciktilar lists .docx, .png, .bib, .jsonl and groups outputs/.tez/ under Tez Çalışma Alanları", async () => {
	const workspace = mkdtempSync(join(tmpdir(), "katip-wave0-ciktilar-"));
	try {
		mkdirSync(join(workspace, "outputs", ".plans"), { recursive: true });
		mkdirSync(join(workspace, "outputs", ".drafts"), { recursive: true });
		mkdirSync(join(workspace, "outputs", ".tez", "ornek-tez"), { recursive: true });
		mkdirSync(join(workspace, "papers"), { recursive: true });
		mkdirSync(join(workspace, "experiments"), { recursive: true });
		mkdirSync(join(workspace, "notes"), { recursive: true });

		writeFileSync(join(workspace, "outputs", "rapor.docx"), "PK\x03\x04fake-docx", "utf8");
		writeFileSync(join(workspace, "experiments", "grafik.png"), "\x89PNG\r\n", "utf8");
		writeFileSync(join(workspace, "papers", "kaynakca.bib"), "@article{k2025, title={Test}}", "utf8");
		writeFileSync(join(workspace, "notes", "olaylar.jsonl"), '{"event":"ok"}\n', "utf8");
		writeFileSync(join(workspace, "outputs", ".plans", "plan.md"), "# Plan Başlığı\n", "utf8");
		writeFileSync(join(workspace, "outputs", ".drafts", "taslak.md"), "# Taslak\n", "utf8");
		writeFileSync(
			join(workspace, "outputs", ".tez", "ornek-tez", "tez.json"),
			JSON.stringify({ title: "Örnek Yüksek Lisans Tezi", slug: "ornek-tez" }),
			"utf8",
		);
		writeFileSync(
			join(workspace, "outputs", ".tez", "ornek-tez", "bolum-01-giris.md"),
			"# 1. Giriş\nİçerik.\n",
			"utf8",
		);

		const items = await collectArtifacts(workspace);
		const byRel = new Map(items.map((item) => [item.path.replaceAll("\\", "/"), item]));

		assert.equal(byRel.get("outputs/rapor.docx")?.category, "outputs/");
		assert.equal(byRel.get("experiments/grafik.png")?.category, "experiments/");
		assert.equal(byRel.get("papers/kaynakca.bib")?.category, "papers/");
		assert.equal(byRel.get("notes/olaylar.jsonl")?.category, "notes/");
		assert.equal(byRel.get("outputs/.plans/plan.md")?.category, "outputs/.plans/");
		assert.equal(byRel.get("outputs/.drafts/taslak.md")?.category, "outputs/");

		const thesisManifest = byRel.get("outputs/.tez/ornek-tez/tez.json");
		const thesisChapter = byRel.get("outputs/.tez/ornek-tez/bolum-01-giris.md");
		assert.equal(thesisManifest?.category, "Tez Çalışma Alanları");
		assert.equal(thesisManifest?.title, "Örnek Yüksek Lisans Tezi");
		assert.equal(thesisChapter?.category, "Tez Çalışma Alanları");
		assert.equal(thesisChapter?.title, "1. Giriş");

		let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
		registerOutputsCommand({
			registerCommand(name: string, spec: { handler: (args: string, ctx: unknown) => Promise<void> }) {
				if (name === "ciktilar") handler = spec.handler;
			},
		} as never);
		assert.ok(handler);

		let selectedLabels: string[] = [];
		await handler("", {
			cwd: workspace,
			ui: {
				select: async (_title: string, labels: string[]) => {
					selectedLabels = labels;
					return undefined;
				},
				setEditorText: () => {},
				notify: () => {},
			},
		});
		assert.ok(selectedLabels.some((label) => label.includes("rapor.docx")));
		assert.ok(selectedLabels.some((label) => label.includes("tez.json")));
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});

test("OpenAlex exact modes return populated results alongside records and paginate through scienceDatabaseSearch", async () => {
	const sampleWork = {
		id: "https://openalex.org/W4386839891",
		doi: "https://doi.org/10.48550/arXiv.2309.08600",
		title: "Sparse Autoencoders Find Highly Interpretable Features",
		publication_year: 2024,
		cited_by_count: 150,
		referenced_works: ["https://openalex.org/WREF1"],
	};
	const sampleAuthor = {
		id: "https://openalex.org/A5065535610",
		display_name: "Jennifer Doudna",
		works_count: 500,
		cited_by_count: 100000,
		summary_stats: { h_index: 160, i10_index: 400 },
	};
	const sampleSource = {
		id: "https://openalex.org/S106963461",
		display_name: "Nature Biotechnology",
		issn_l: "1087-0156",
		type: "journal",
	};

	globalThis.fetch = async (input) => {
		const url = new URL(String(input));
		if (url.pathname === "/works/W4386839891") return jsonResponse(sampleWork);
		if (url.pathname === "/works" && url.searchParams.get("search") === "sparse autoencoders") {
			return jsonResponse({ meta: { count: 2 }, results: [sampleWork, { ...sampleWork, id: "https://openalex.org/W2" }] });
		}
		if (url.pathname === "/works" && url.searchParams.get("filter") === "cites:W4386839891") {
			return jsonResponse({ meta: { count: 1 }, results: [{ ...sampleWork, id: "https://openalex.org/WCITER" }] });
		}
		if (url.pathname === "/works" && url.searchParams.get("filter") === "openalex:WREF1") {
			return jsonResponse({ meta: { count: 1 }, results: [{ ...sampleWork, id: "https://openalex.org/WREF1" }] });
		}
		if (url.pathname === "/authors" && url.searchParams.get("search") === "Jennifer Doudna") {
			return jsonResponse({ meta: { count: 1 }, results: [sampleAuthor] });
		}
		if (url.pathname === "/sources/S106963461") return jsonResponse(sampleSource);
		if (url.pathname === "/sources" && url.searchParams.get("search") === "Nature Biotechnology") {
			return jsonResponse({ meta: { count: 1 }, results: [sampleSource] });
		}
		throw new Error(`unexpected URL ${url.toString()}`);
	};

	const cases = [
		{ query: "openalex_search_works:sparse autoencoders", idKey: "openalex_id", expectedId: "W4386839891" },
		{ query: "openalex_citations:W4386839891", idKey: "openalex_id", expectedId: "WCITER" },
		{ query: "openalex_references:W4386839891", idKey: "openalex_id", expectedId: "WREF1" },
		{ query: "openalex_search_authors:Jennifer Doudna", idKey: "author_id", expectedId: "A5065535610" },
		{ query: "openalex_venue_info:S106963461", idKey: "source_id", expectedId: "S106963461" },
		{ query: "openalex_venue_info:Nature Biotechnology", idKey: "source_id", expectedId: "S106963461" },
	];

	for (const entry of cases) {
		const exact = await searchExactOpenAlex(entry.query);
		assert.ok(exact, `${entry.query} sonuç döndürmeli`);
		const records = exact.records as Array<Record<string, unknown>>;
		const results = exact.results as Array<Record<string, unknown>>;
		assert.ok(Array.isArray(records) && records.length > 0, `${entry.query} records dolu olmalı`);
		assert.ok(Array.isArray(results) && results.length > 0, `${entry.query} results dolu olmalı`);
		assert.deepEqual(results, records);
		assert.equal(results[0]?.[entry.idKey], entry.expectedId);

		const dispatched = await scienceDatabaseSearch({ source: "openalex", query: entry.query, limit: 1 });
		const paged = dispatched.results as Array<Record<string, unknown>>;
		assert.equal(paged.length, 1, `${entry.query} scienceDatabaseSearch üzerinden 1 satır dönmeli`);
		assert.equal(dispatched.returned, 1);
		assert.equal(paged[0]?.[entry.idKey], entry.expectedId);
	}
});
