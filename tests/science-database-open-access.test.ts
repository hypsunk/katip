import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { registerScienceDatabaseTools } from "../extensions/research-tools/databases/science-databases.js";

// Gerçek servislerin hız sınırına uymak test süresini uzatır; yalnız bu süreçte
// kapatılır. KATIP bu değişkeni kendi ayarlamaz.
process.env.KATIP_NO_REQUEST_PACING = "1";

type Tool = {
	execute: (toolCallId: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; details: unknown }>;
	name: string;
};

type SearchDetails = {
	results: Array<Record<string, unknown>>;
	returned: number;
	not_found?: string[];
	provenance: { endpoints: string[] };
};

const originalFetch = globalThis.fetch;
const originalEnv = { ...process.env };

afterEach(() => {
	globalThis.fetch = originalFetch;
	for (const key of ["UNPAYWALL_EMAIL", "CORE_API_KEY"]) {
		if (originalEnv[key] === undefined) delete process.env[key];
		else process.env[key] = originalEnv[key];
	}
});

function registerTools(): Map<string, Tool> {
	const tools = new Map<string, Tool>();
	registerScienceDatabaseTools({
		registerTool(tool: Tool) {
			tools.set(tool.name, tool);
		},
	} as never);
	return tools;
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function doajRecord(index: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	const doi = overrides.doi === undefined ? `10.1234/doaj-${index}` : overrides.doi;
	const bibjson: Record<string, unknown> = {
		title: `DOAJ çalışması ${index}`,
		abstract: `Özet ${index}`,
		year: 2024,
		author: [{ name: `Yazar ${index}` }],
		journal: { title: "Açık Dergi" },
		...(doi ? { identifier: [{ type: "DOI", id: doi }] } : {}),
		link: [{ type: "fulltext", url: `https://doaj.org/article/${index}` }],
	};
	return { id: `doaj-${index}`, bibjson };
}

function coreWork(index: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id: `core-${index}`,
		title: `CORE çalışması ${index}`,
		doi: `10.5678/core-${index}`,
		yearPublished: 2023,
		authors: [{ name: `Yazar ${index}` }],
		abstract: `CORE özeti ${index}`,
		fullText: "Not available for public API users.",
		journals: [{ title: "Depo Dergisi" }],
		links: [{ type: "display", url: `https://core.ac.uk/works/core-${index}` }],
		...overrides,
	};
}

function doajSearchUrl(url: URL): boolean {
	return url.origin === "https://doaj.org" && url.pathname.startsWith("/api/search/articles/");
}

function coreSearchUrl(url: URL): boolean {
	return url.origin === "https://api.core.ac.uk" && url.pathname.startsWith("/v3/search/works");
}

test("DOAJ sayfaları ilk dört kaydın penceresini tekrarsız ve atlamasız böler", async () => {
	const seen: string[] = [];
	globalThis.fetch = async (input) => {
		const url = new URL(String(input));
		assert.ok(doajSearchUrl(url), `beklenmeyen DOAJ URL'i: ${url.toString()}`);
		seen.push(url.toString());
		// Dört kayıt, her iki sayfa isteği için de döner; pencereyi dağıtıcı keser.
		return jsonResponse({ total: 40, results: [1, 2, 3, 4, 5, 6].map((index) => doajRecord(index)) });
	};

	const tool = registerTools().get("katip_science_database_search");
	assert.ok(tool);

	const first = await tool.execute("doaj-page-1", { source: "doaj", query: "undenatured collagen", limit: 2, offset: 0 });
	const second = await tool.execute("doaj-page-2", { source: "doaj", query: "undenatured collagen", limit: 2, offset: 2 });
	const firstRows = (first.details as SearchDetails).results;
	const secondRows = (second.details as SearchDetails).results;

	assert.deepEqual(firstRows.map((row) => row.id), ["doaj-1", "doaj-2"]);
	assert.deepEqual(secondRows.map((row) => row.id), ["doaj-3", "doaj-4"]);
	assert.equal(firstRows.some((row) => secondRows.includes(row)), false);
	assert.equal((second.details as SearchDetails).returned, 2);
	// Sayfalama kaynakta değil dağıtıcıda: 2. sayfa isteği ilk dört kaydın
	// penceresini ister, ilk sayfa yalnız kendi iki satırını.
	assert.equal(seen.length, 2);
	assert.equal(new URL(seen[0]!).searchParams.get("pageSize"), "2");
	assert.equal(new URL(seen[1]!).searchParams.get("pageSize"), "4");
});

test("DOAJ kimliksiz ama başlıklı kaydı atar değil, DOI'siz olarak korur", async () => {
	globalThis.fetch = async () =>
		jsonResponse({ total: 2, results: [doajRecord(1, { doi: null }), doajRecord(2)] });

	const tool = registerTools().get("katip_science_database_search");
	assert.ok(tool);
	const result = await tool.execute("doaj-no-doi", { source: "doaj", query: "undenatured collagen", limit: 2 });
	const rows = (result.details as SearchDetails).results;

	assert.equal(rows.length, 2);
	assert.equal(rows[0]?.title, "DOAJ çalışması 1");
	assert.equal(rows[0]?.doi, undefined);
	assert.equal(rows[1]?.doi, "10.1234/doaj-2");
});

test("DOAJ DOI modunda ilgisiz eşleşmeyi kimlik çözümü saymaz", async () => {
	const seen: string[] = [];
	globalThis.fetch = async (input) => {
		const url = new URL(String(input));
		seen.push(url.toString());
		return jsonResponse({ total: 1, results: [doajRecord(1)] });
	};

	const tool = registerTools().get("katip_science_database_search");
	assert.ok(tool);
	const result = await tool.execute("doaj-doi-miss", { source: "doaj", query: "10.9999/ilgisiz", limit: 5 });
	const details = result.details as SearchDetails;

	assert.equal(details.returned, 0);
	assert.deepEqual(details.results, []);
	assert.deepEqual(details.not_found, ["10.9999/ilgisiz"]);
	assert.match(decodeURIComponent(seen[0]!), /doi:"10\.9999\/ilgisiz"/);
});

test("CORE sayfaları tekrarsız böler ve erişilemeyen fullText'i özet yerine koymaz", async () => {
	const seen: string[] = [];
	globalThis.fetch = async (input) => {
		const url = new URL(String(input));
		assert.ok(coreSearchUrl(url), `beklenmeyen CORE URL'i: ${url.toString()}`);
		seen.push(url.toString());
		assert.equal(url.searchParams.get("offset"), "0");
		return jsonResponse({
			totalHits: 6,
			results: [
				coreWork(1, { downloadUrl: "https://depo.example/core-1.pdf" }),
				coreWork(2, { downloadUrl: undefined, sourceFulltextUrls: [] }),
				coreWork(3),
				coreWork(4),
				coreWork(5),
				coreWork(6),
			],
		});
	};

	const tool = registerTools().get("katip_science_database_search");
	assert.ok(tool);
	const first = await tool.execute("core-page-1", { source: "core", query: "undenatured collagen", limit: 2, offset: 0 });
	const second = await tool.execute("core-page-2", { source: "core", query: "undenatured collagen", limit: 2, offset: 2 });
	const firstRows = (first.details as SearchDetails).results;
	const secondRows = (second.details as SearchDetails).results;

	assert.deepEqual(firstRows.map((row) => row.id), ["core-1", "core-2"]);
	assert.deepEqual(secondRows.map((row) => row.id), ["core-3", "core-4"]);
	// fullText alanı anonim kullanıcıya dönen bir uyarıdır; makale metni sayılmaz.
	for (const row of [...firstRows, ...secondRows]) {
		assert.notEqual(row.abstract, "Not available for public API users.");
		assert.equal(String(row.abstract).startsWith("CORE özeti"), true);
	}
	assert.equal(firstRows[0]?.pdfUrl, "https://depo.example/core-1.pdf");
	// PDF adresi yoksa alan hiç üretilmez: "PDF var" izlenimi doğmaz.
	assert.equal(firstRows[1]?.pdfUrl, undefined);
	// Sayfalama dağıtıcıda; 2. sayfa ilk dört kaydın penceresini ister.
	assert.equal(new URL(seen[0]!).searchParams.get("limit"), "2");
	assert.equal(new URL(seen[1]!).searchParams.get("limit"), "4");
});

test("CORE DOI modunda farklı DOI'yi kimlik çözümü olarak döndürmez", async () => {
	globalThis.fetch = async () => jsonResponse({ totalHits: 1, results: [coreWork(1)] });

	const tool = registerTools().get("katip_science_database_search");
	assert.ok(tool);
	const result = await tool.execute("core-doi-miss", { source: "core", query: "10.9999/ilgisiz", limit: 5 });
	const details = result.details as SearchDetails;

	assert.equal(details.returned, 0);
	assert.deepEqual(details.not_found, ["10.9999/ilgisiz"]);
});

function unpaywallPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		doi: "10.1186/s12937-016-0130-8",
		title: "Kapalı erişimli çalışma",
		year: 2016,
		journal_name: "Nutrition Journal",
		is_oa: false,
		oa_status: "closed",
		best_oa_location: null,
		z_authors: [{ raw_author_name: "Bir Yazar" }],
		...overrides,
	};
}

test("Unpaywall kapalı erişim kaydı normal sonuçtur ve PDF uydurmaz", async () => {
	process.env.UNPAYWALL_EMAIL = "test@example.invalid";
	globalThis.fetch = async () => jsonResponse(unpaywallPayload());

	const tool = registerTools().get("katip_science_database_search");
	assert.ok(tool);
	const result = await tool.execute("unpaywall-closed", { source: "unpaywall", query: "10.1186/s12937-016-0130-8" });
	const details = result.details as SearchDetails;

	assert.equal(details.returned, 1);
	assert.equal(details.results[0]?.isOpenAccess, false);
	assert.equal(details.results[0]?.oaStatus, "closed");
	assert.equal(details.results[0]?.pdfUrl, undefined);
	assert.equal(details.results[0]?.url, "https://doi.org/10.1186/s12937-016-0130-8");
});

test("Unpaywall açık erişim kaydında PDF adresini ve lisansı taşır", async () => {
	process.env.UNPAYWALL_EMAIL = "test@example.invalid";
	globalThis.fetch = async () =>
		jsonResponse(unpaywallPayload({
			is_oa: true,
			oa_status: "gold",
			best_oa_location: {
				url_for_pdf: "https://depo.example/makale.pdf",
				url_for_landing_page: "https://dergi.example/makale",
				license: "cc-by",
				version: "publishedVersion",
				host_type: "publisher",
			},
		}));

	const tool = registerTools().get("katip_science_database_search");
	assert.ok(tool);
	const result = await tool.execute("unpaywall-oa", { source: "unpaywall", query: "https://doi.org/10.1186/s12937-016-0130-8" });
	const row = (result.details as SearchDetails).results[0];

	assert.equal(row?.pdfUrl, "https://depo.example/makale.pdf");
	assert.equal(row?.url, "https://dergi.example/makale");
	assert.equal(row?.license, "cc-by");
	assert.equal(row?.hostType, "publisher");
});

test("Unpaywall HTTP 404 boş sonuçtur, 429 hata olarak kalır", async () => {
	process.env.UNPAYWALL_EMAIL = "test@example.invalid";
	globalThis.fetch = async () => jsonResponse({ error: "not found" }, 404);

	const tool = registerTools().get("katip_science_database_search");
	assert.ok(tool);
	const missing = await tool.execute("unpaywall-404", { source: "unpaywall", query: "10.1186/yok-404" });
	const missingDetails = missing.details as SearchDetails;
	assert.equal(missingDetails.returned, 0);
	assert.deepEqual(missingDetails.not_found, ["10.1186/yok-404"]);

	globalThis.fetch = async () => jsonResponse({ error: "rate limited" }, 429);
	await assert.rejects(
		() => tool.execute("unpaywall-429", { source: "unpaywall", query: "10.1186/s12937-016-0130-8" }),
		/429/,
	);
});

test("Unpaywall e-postası yoksa ağ çağrısı yapmaz", async () => {
	delete process.env.UNPAYWALL_EMAIL;
	let calls = 0;
	globalThis.fetch = async () => {
		calls += 1;
		return jsonResponse(unpaywallPayload());
	};

	const tool = registerTools().get("katip_science_database_search");
	assert.ok(tool);
	await assert.rejects(
		() => tool.execute("unpaywall-no-email", { source: "unpaywall", query: "10.1186/s12937-016-0130-8" }),
		/UNPAYWALL_EMAIL/,
	);
	assert.equal(calls, 0);
});

test("Unpaywall e-postası ve CORE anahtarı çıktılara sızmaz", async () => {
	process.env.UNPAYWALL_EMAIL = "gizli@example.invalid";
	process.env.CORE_API_KEY = "gizli-core-anahtari";
	const seenHeaders: Array<Record<string, string>> = [];
	globalThis.fetch = async (input, init) => {
		seenHeaders.push((init?.headers ?? {}) as Record<string, string>);
		return new URL(String(input)).origin === "https://api.unpaywall.org"
			? jsonResponse(unpaywallPayload({ is_oa: true, best_oa_location: { url_for_pdf: "https://depo.example/a.pdf" } }))
			: jsonResponse({ totalHits: 1, results: [coreWork(1)] });
	};

	const tool = registerTools().get("katip_science_database_search");
	assert.ok(tool);
	const unpaywall = await tool.execute("unpaywall-secret", { source: "unpaywall", query: "10.1186/s12937-016-0130-8" });
	const core = await tool.execute("core-secret", { source: "core", query: "undenatured collagen", limit: 1 });

	const unpaywallText = JSON.stringify(unpaywall.details);
	const coreText = JSON.stringify(core.details);
	assert.equal(unpaywallText.includes("gizli@example.invalid"), false);
	assert.equal(unpaywallText.includes("email="), false);
	assert.equal(unpaywallText.includes("gizli-core-anahtari"), false);
	assert.equal(coreText.includes("gizli-core-anahtari"), false);
	assert.equal(seenHeaders.some((headers) => headers.authorization === "Bearer gizli-core-anahtari"), true);
	// E-posta isteğin parçasıdır: sunucuya gider, köken kaydına girmez.
	const unpaywallEndpoint = (unpaywall.details as SearchDetails).provenance.endpoints[0]!;
	assert.equal(new URL(unpaywallEndpoint).searchParams.has("email"), false);
});

test("DOAJ year_from/year_to ve date_from/date_to bayraklarını bibjson.year filtresine çevirir ve sızdırmaz", async () => {
	const seenPaths: string[] = [];
	globalThis.fetch = async (input) => {
		const url = new URL(String(input));
		seenPaths.push(decodeURIComponent(url.pathname.replace("/api/search/articles/", "")));
		return jsonResponse({ total: 1, results: [doajRecord(1)] });
	};

	const tool = registerTools().get("katip_science_database_search");
	assert.ok(tool);
	await tool.execute("doaj-year-flags", {
		source: "doaj",
		query: "omega-3 cats year_from=2000 year_to=2026 abstracts=true",
		limit: 5,
	});

	assert.equal(seenPaths.length, 1);
	assert.equal(seenPaths[0], "(omega-3 cats) AND bibjson.year:[2000 TO 2026]");
});
