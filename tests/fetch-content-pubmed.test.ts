import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { registerPubMedFetchFallback } from "../extensions/research-tools/databases/fetch-content-pubmed.js";

type TextPart = { type: "text"; text: string };
type ContentPart = TextPart | { type: "image"; data: string; mimeType: string };

interface FetchEntry {
	url: string;
	title: string;
	content: string;
	error: string | null;
	contentScope?: string;
	provenance?: { endpoints: string[]; note: string };
	mimeType?: string;
	status?: number;
	duration?: number;
	extraction?: unknown;
}

interface FetchStructured {
	responseId: string | null;
	urls: FetchEntry[];
}

interface ToolResultEvent {
	type: "tool_result";
	toolCallId: string;
	toolName: string;
	input: Record<string, unknown>;
	content: ContentPart[];
	structuredContent?: unknown;
	details?: unknown;
	isError?: boolean;
}

interface HandlerResult {
	content?: ContentPart[];
	details?: unknown;
	structuredContent?: unknown;
	isError?: boolean;
}

const originalFetch = globalThis.fetch;
const originalGap = process.env.NCBI_MIN_REQUEST_GAP_MS;

beforeEach(() => {
	// NCBI aralığı testte beklemeye dönüşmesin; gerçek kota davranışı bu dosyanın konusu değil.
	process.env.NCBI_MIN_REQUEST_GAP_MS = "0";
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	if (originalGap === undefined) delete process.env.NCBI_MIN_REQUEST_GAP_MS;
	else process.env.NCBI_MIN_REQUEST_GAP_MS = originalGap;
});

// Hook bu şekli kendisi üretir; testte tek yerde adlandırılmış daraltma yeter.
function fetchStructured(event: ToolResultEvent): FetchStructured {
	return event.structuredContent as FetchStructured;
}

function detailsOf(event: ToolResultEvent): Record<string, unknown> {
	return event.details as Record<string, unknown>;
}

function modelText(event: ToolResultEvent): string {
	return event.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
}

/** Pi `tool_result` zincirini taklit eder: dönen alanlar önceki sonucun üzerine yazılır. */
function createChain(): (event: ToolResultEvent) => Promise<ToolResultEvent> {
	const handlers: ((event: ToolResultEvent) => unknown)[] = [];
	registerPubMedFetchFallback({
		on(name: string, handler: (event: ToolResultEvent) => unknown) {
			if (name === "tool_result") handlers.push(handler);
			return () => {};
		},
	} as never);
	return async (event) => {
		let current = { ...event };
		for (const handler of handlers) {
			const result = (await handler(current)) as HandlerResult | undefined;
			if (!result) continue;
			if (result.content !== undefined) {
				current.content = result.content;
				if (result.structuredContent === undefined) delete current.structuredContent;
			}
			if (result.details !== undefined) current.details = result.details;
			if (result.structuredContent !== undefined) current.structuredContent = result.structuredContent;
			if (result.isError !== undefined) current.isError = result.isError;
		}
		return current;
	};
}

function articleXml(record: { pmid: string; title: string; abstract?: string; doi?: string; pmcid?: string; year?: string }): string {
	return [
		"<PubmedArticle>",
		"<MedlineCitation>",
		`<PMID>${record.pmid}</PMID>`,
		"<Article>",
		`<Journal><Title>Test Dermatoloji Dergisi</Title><ISOAbbreviation>Test Dermatol</ISOAbbreviation><JournalIssue><Volume>12</Volume><Issue>3</Issue><PubDate><Year>${record.year ?? "2021"}</Year><Month>Mar</Month><Day>04</Day></PubDate></JournalIssue></Journal>`,
		`<ArticleTitle>${record.title}</ArticleTitle>`,
		record.abstract ? `<Abstract><AbstractText>${record.abstract}</AbstractText></Abstract>` : "",
		"<Pagination><MedlinePgn>101-110</MedlinePgn></Pagination>",
		"<AuthorList><Author><LastName>Yilmaz</LastName><ForeName>Ayse</ForeName><Initials>A</Initials></Author></AuthorList>",
		"<Language>eng</Language>",
		"</Article>",
		"</MedlineCitation>",
		`<PubmedData><ArticleIdList><ArticleId IdType='pubmed'>${record.pmid}</ArticleId>${record.doi ? `<ArticleId IdType='doi'>${record.doi}</ArticleId>` : ""}${record.pmcid ? `<ArticleId IdType='pmc'>${record.pmcid}</ArticleId>` : ""}</ArticleIdList></PubmedData>`,
		"</PubmedArticle>",
	].join("");
}

function pubmedXml(records: Parameters<typeof articleXml>[0][]): string {
	return `<PubmedArticleSet>${records.map(articleXml).join("")}</PubmedArticleSet>`;
}

function xmlResponse(body: string): Response {
	return new Response(body, { status: 200, headers: { "content-type": "application/xml" } });
}

/** Efetch isteklerini kaydeder; `respond` her istek için yanıt üretir. */
function mockFetch(respond: (url: URL) => Response | Promise<Response>): URL[] {
	const calls: URL[] = [];
	globalThis.fetch = (async (input: string | URL | Request) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		calls.push(url);
		return respond(url);
	}) as typeof fetch;
	return calls;
}

function fetchEvent(input: Record<string, unknown>, urls: FetchEntry[], extra: { details?: unknown; content?: ContentPart[] } = {}): ToolResultEvent {
	return {
		type: "tool_result",
		toolCallId: "call-fetch",
		toolName: "fetch_content",
		input,
		content: extra.content ?? [{ type: "text", text: "getirildi" }],
		structuredContent: { responseId: "fetch-1", urls },
		details: extra.details ?? { urls: urls.map((entry) => entry.url), urlCount: urls.length, successful: 0, responseId: "fetch-1" },
	};
}

function shortEntry(url: string, error: string | null = null): FetchEntry {
	return { url, title: "", content: "Kısa kabuk", error };
}

test("iki PubMed URL'si tek toplu efetch ile onarılır ve kayıtlar dönen pmid ile eşlenir", async () => {
	const calls = mockFetch(() =>
		xmlResponse(
			pubmedXml([
				{ pmid: "20956649", title: "İkinci kayıt başlığı", abstract: "İkinci kaydın özeti.", doi: "10.1000/ikinci" },
				{ pmid: "34291720", title: "Birinci kayıt başlığı", abstract: "Birinci kaydın özeti.", doi: "10.1000/birinci", pmcid: "PMC8000000" },
			]),
		),
	);
	const run = createChain();
	const result = await run(
		fetchEvent({ urls: ["https://pubmed.ncbi.nlm.nih.gov/34291720/", "https://pubmed.ncbi.nlm.nih.gov/20956649/"] }, [
			shortEntry("https://pubmed.ncbi.nlm.nih.gov/34291720/"),
			shortEntry("https://pubmed.ncbi.nlm.nih.gov/20956649/"),
		]),
	);

	assert.equal(calls.length, 1, "tek efetch isteği");
	assert.equal(calls[0]!.pathname.endsWith("/efetch.fcgi"), true);
	assert.equal(calls[0]!.searchParams.get("id"), "34291720,20956649");

	const structured = fetchStructured(result);
	assert.equal(structured.responseId, null);
	assert.equal(structured.urls.length, 2);
	const [first, second] = structured.urls;
	assert.equal(first!.url, "https://pubmed.ncbi.nlm.nih.gov/34291720/");
	assert.equal(first!.title, "Birinci kayıt başlığı");
	assert.equal(first!.error, null);
	assert.equal(first!.contentScope, "abstract");
	assert.match(first!.content, /^PubMed kaydı — özet ve üstveri; tam metin değil/u);
	assert.match(first!.content, /Birinci kaydın özeti\./u);
	assert.match(first!.content, /PMID: 34291720/u);
	assert.match(first!.content, /DOI: 10\.1000\/birinci/u);
	assert.match(first!.content, /PMCID: PMC8000000/u);
	assert.equal(second!.title, "İkinci kayıt başlığı");
	assert.match(second!.content, /İkinci kaydın özeti\./u);
	assert.equal(first!.provenance!.endpoints.length, 1);
	assert.match(first!.provenance!.endpoints[0]!, /efetch\.fcgi/u);
	assert.doesNotMatch(first!.provenance!.endpoints[0]!, /api_key=(?!\[redacted\])/u);

	const details = detailsOf(result);
	assert.equal(details.responseId, undefined);
	assert.equal(details.successful, 2);
	assert.equal(details.urlCount, 2);
	assert.equal(details.totalChars, first!.content.length + second!.content.length);
	const text = modelText(result);
	assert.doesNotMatch(text, /get_search_content/u);
	assert.match(text, /Birinci kaydın özeti\./u);
	assert.equal(result.isError, false);
});

test("sağlıklı uzun PubMed HTML sayfası API çağrısı yapmadan özet kapsamı alır", async () => {
	const calls = mockFetch(() => xmlResponse(pubmedXml([])));
	const run = createChain();
	const page = `# PubMed makalesi\n\n${"Uzun ve sağlıklı sayfa gövdesi. ".repeat(20)}`;
	const event = fetchEvent({ urls: ["https://pubmed.ncbi.nlm.nih.gov/34291720/"] }, [
		{ url: "https://pubmed.ncbi.nlm.nih.gov/34291720/", title: "Sağlıklı sayfa", content: page, error: null },
	]);
	const result = await run(event);

	assert.equal(calls.length, 0);
	const structured = fetchStructured(result);
	assert.equal(structured.responseId, "fetch-1");
	assert.equal(structured.urls[0]!.contentScope, "abstract");
	assert.equal(structured.urls[0]!.content, page);
	assert.deepEqual(result.details, event.details);
	assert.deepEqual(result.content, event.content);
});

test("başka hostlar ve answer/extract kipleri değişmez", async () => {
	const calls = mockFetch(() => xmlResponse(pubmedXml([])));
	const run = createChain();

	const otherHost = await run(fetchEvent({ urls: ["https://example.org/kisa"] }, [shortEntry("https://example.org/kisa")]));
	assert.equal(calls.length, 0);
	assert.deepEqual(fetchStructured(otherHost).urls[0], shortEntry("https://example.org/kisa"));

	for (const mode of ["answer", "extract"]) {
		const event = fetchEvent({ urls: ["https://pubmed.ncbi.nlm.nih.gov/34291720/"], mode }, [shortEntry("https://pubmed.ncbi.nlm.nih.gov/34291720/")]);
		const result = await run(event);
		assert.equal(calls.length, 0, `${mode} kipinde API çağrısı yok`);
		assert.deepEqual(result.structuredContent, event.structuredContent);
		assert.deepEqual(result.content, event.content);
	}
});

test("API hatası veya eşleşmeyen PMID, error: null kabuğu bile hatalı girdiye çevirir", async () => {
	const run = createChain();

	mockFetch(() => new Response("boom", { status: 500, statusText: "Server Error" }));
	const failed = await run(fetchEvent({ urls: ["https://pubmed.ncbi.nlm.nih.gov/34291720/"] }, [shortEntry("https://pubmed.ncbi.nlm.nih.gov/34291720/")]));
	const failedEntry = fetchStructured(failed).urls[0]!;
	assert.ok(failedEntry.error, "API hatasında error dolu olmalı");
	assert.match(failedEntry.error!, /PubMed API isteği başarısız/u);
	assert.equal(failedEntry.content, "");
	assert.equal(failedEntry.contentScope, undefined);
	assert.equal(failed.isError, true);

	mockFetch(() => xmlResponse(pubmedXml([])));
	const missing = await run(fetchEvent({ urls: ["https://pubmed.ncbi.nlm.nih.gov/34291720/"] }, [shortEntry("https://pubmed.ncbi.nlm.nih.gov/34291720/")]));
	const missingEntry = fetchStructured(missing).urls[0]!;
	assert.match(missingEntry.error!, /kayıt döndürmedi/u);
	assert.equal(missing.isError, true);
});

test("kısmi onarımda ilgisiz başarılı sayfanın tam gövdesi model metnine girer", async () => {
	mockFetch(() => xmlResponse(pubmedXml([{ pmid: "34291720", title: "Onarılan kayıt", abstract: "Onarılan özet." }])));
	const run = createChain();
	const unrelated = `İlgisiz sayfa gövdesi. ${"Ayrıntılı içerik. ".repeat(40)}`;
	const result = await run(
		fetchEvent({ urls: ["https://pubmed.ncbi.nlm.nih.gov/34291720/", "https://example.org/tam"] }, [
			shortEntry("https://pubmed.ncbi.nlm.nih.gov/34291720/"),
			{ url: "https://example.org/tam", title: "Tam sayfa", content: unrelated, error: null, status: 200, mimeType: "text/html" },
		]),
	);

	const structured = fetchStructured(result);
	assert.equal(structured.responseId, null);
	const unrelatedEntry = structured.urls[1]!;
	assert.equal(unrelatedEntry.content, unrelated);
	assert.equal(unrelatedEntry.status, 200);
	assert.equal(unrelatedEntry.mimeType, "text/html");
	assert.equal(unrelatedEntry.contentScope, undefined);

	const details = detailsOf(result);
	assert.equal(details.successful, 2);
	assert.equal(details.urlCount, 2);
	assert.equal(details.totalChars, structured.urls[0]!.content.length + unrelated.length);

	const text = modelText(result);
	assert.ok(text.includes(unrelated), "ilgisiz sayfanın tamamı model metninde olmalı");
	assert.match(text, /Onarılan özet\./u);
	assert.doesNotMatch(text, /get_search_content/u);
	assert.equal(result.isError, false);
});

test("tüm girdiler başarısızsa isError true kalır", async () => {
	mockFetch(() => new Response("boom", { status: 503, statusText: "Service Unavailable" }));
	const run = createChain();
	const result = await run(
		fetchEvent({ urls: ["https://pubmed.ncbi.nlm.nih.gov/34291720/", "https://pubmed.ncbi.nlm.nih.gov/20956649/"] }, [
			shortEntry("https://pubmed.ncbi.nlm.nih.gov/34291720/"),
			shortEntry("https://pubmed.ncbi.nlm.nih.gov/20956649/"),
		]),
	);
	const details = detailsOf(result);
	assert.equal(details.successful, 0);
	assert.equal(result.isError, true);
	assert.match(modelText(result), /Error - PubMed API isteği başarısız/u);
});

test("yanıtta hiç görünmeyen PubMed URL'si de onarılır ve özet yoksa bunu yazar", async () => {
	mockFetch(() => xmlResponse(pubmedXml([{ pmid: "34291720", title: "Özetsiz kayıt" }])));
	const run = createChain();
	const result = await run(fetchEvent({ url: "https://pubmed.ncbi.nlm.nih.gov/34291720/" }, []));
	const structured = fetchStructured(result);
	assert.equal(structured.urls.length, 1);
	assert.equal(structured.urls[0]!.title, "Özetsiz kayıt");
	assert.match(structured.urls[0]!.content, /Özet: sağlanmadı/u);
	assert.equal(structured.urls[0]!.contentScope, "abstract");
});
