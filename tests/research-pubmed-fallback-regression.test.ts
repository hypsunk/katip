import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { MAX_REPAIR_PMIDS, registerPubMedFetchFallback } from "../extensions/research-tools/databases/fetch-content-pubmed.js";

// Kaynak eşzamanlı düzenleniyor: yalnız kayıtlı `tool_result` işleyicisinin
// dışarıdan görülen sonucu (structuredContent, isError, fetch çağrıları) test edilir.

type Entry = { url: string; title: string; content: string; error: string | null; contentScope?: string };
type Event = {
	type: "tool_result";
	toolCallId: string;
	toolName: string;
	input: Record<string, unknown>;
	content: Array<{ type: "text"; text: string }>;
	structuredContent?: unknown;
	details?: unknown;
	isError?: boolean;
};
type HandlerResult = Partial<Pick<Event, "content" | "details" | "structuredContent" | "isError">>;

const originalFetch = globalThis.fetch;
const originalGap = process.env.NCBI_MIN_REQUEST_GAP_MS;

beforeEach(() => {
	process.env.NCBI_MIN_REQUEST_GAP_MS = "0";
	process.env.KATIP_NO_REQUEST_PACING = "1";
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	if (originalGap === undefined) delete process.env.NCBI_MIN_REQUEST_GAP_MS;
	else process.env.NCBI_MIN_REQUEST_GAP_MS = originalGap;
});

function chain(): (event: Event) => Promise<Event> {
	const handlers: Array<(event: Event) => unknown> = [];
	registerPubMedFetchFallback({
		on(name: string, handler: (event: Event) => unknown) {
			if (name === "tool_result") handlers.push(handler);
			return () => {};
		},
	} as never);
	return async (event) => {
		const current = { ...event };
		for (const handler of handlers) {
			const result = (await handler(current)) as HandlerResult | undefined;
			if (!result) continue;
			if (result.content !== undefined) current.content = result.content;
			if (result.details !== undefined) current.details = result.details;
			if (result.structuredContent !== undefined) current.structuredContent = result.structuredContent;
			if (result.isError !== undefined) current.isError = result.isError;
		}
		return current;
	};
}

function article(pmid: string): string {
	return `<PubmedArticle><MedlineCitation><PMID>${pmid}</PMID><Article><Journal><Title>J</Title><JournalIssue><PubDate><Year>2020</Year></PubDate></JournalIssue></Journal><ArticleTitle>Kayıt ${pmid}</ArticleTitle><Abstract><AbstractText>Özet ${pmid}.</AbstractText></Abstract></Article></MedlineCitation><PubmedData><ArticleIdList><ArticleId IdType='pubmed'>${pmid}</ArticleId></ArticleIdList></PubmedData></PubmedArticle>`;
}

/** efetch id listesine göre yanıt verir; `fail` true dönen grup 500 alır. */
function mockEfetch(fail: (ids: string[]) => boolean): string[][] {
	const groups: string[][] = [];
	globalThis.fetch = (async (input: string | URL | Request) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const ids = (url.searchParams.get("id") ?? "").split(",").filter(Boolean);
		groups.push(ids);
		if (fail(ids)) return new Response("boom", { status: 500, statusText: "Server Error" });
		return new Response(`<PubmedArticleSet>${ids.map(article).join("")}</PubmedArticleSet>`, {
			status: 200,
			headers: { "content-type": "application/xml" },
		});
	}) as typeof fetch;
	return groups;
}

function event(urls: string[]): Event {
	const entries: Entry[] = urls.map((url) => ({ url, title: "", content: "kısa", error: null }));
	return {
		type: "tool_result",
		toolCallId: "call-1",
		toolName: "fetch_content",
		input: { urls },
		content: [{ type: "text", text: "getirildi" }],
		structuredContent: { responseId: "r-1", urls: entries },
		details: { urls, urlCount: urls.length, successful: 0 },
	};
}

function entriesOf(result: Event): Entry[] {
	return (result.structuredContent as { urls: Entry[] }).urls;
}

const pmidUrl = (pmid: number): string => `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`;

test("kısmi grup hatası: başarılı grup onarılır, düşen grup hatalı kalır, isError false", async () => {
	const pmids = Array.from({ length: 150 }, (_, index) => 30_000_000 + index);
	const failing = new Set(pmids.slice(100).map(String));
	const groups = mockEfetch((ids) => ids.some((id) => failing.has(id)));

	const result = await chain()(event(pmids.map(pmidUrl)));
	const entries = entriesOf(result);

	assert.ok(groups.length >= 2, `en az iki efetch grubu bekleniyor, ${groups.length} geldi`);
	assert.equal(entries.length, 150);
	const repaired = entries.filter((entry) => entry.error === null);
	const broken = entries.filter((entry) => entry.error);
	assert.equal(repaired.length, 100, "ilk grubun 100 kaydı onarılmalı");
	assert.equal(broken.length, 50, "ikinci grubun 50 kaydı hatalı kalmalı");
	for (const entry of repaired) {
		assert.equal(entry.contentScope, "abstract");
		assert.match(entry.content, /Özet \d+\./u);
	}
	for (const entry of broken) {
		assert.ok(failing.has(/\/(\d+)\/$/.exec(entry.url)![1]!), `${entry.url} başarısız gruptan değil`);
		assert.match(entry.error!, /PubMed API isteği başarısız/u);
		assert.equal(entry.content, "");
	}
	assert.equal(result.isError, false, "en az bir girdi onarıldıysa sonuç hata değildir");
	assert.equal((result.details as { successful?: number }).successful, 100);
});

test("tüm gruplar başarısızken her girdi hatalıdır ve isError true", async () => {
	const pmids = Array.from({ length: 120 }, (_, index) => 31_000_000 + index);
	const groups = mockEfetch(() => true);

	const result = await chain()(event(pmids.map(pmidUrl)));
	const entries = entriesOf(result);

	assert.ok(groups.length >= 2);
	assert.equal(entries.length, 120);
	assert.ok(entries.every((entry) => entry.error && entry.content === ""), "hiçbir girdi başarılı görünmemeli");
	assert.equal(result.isError, true);
	assert.equal((result.details as { successful?: number }).successful, 0);
});

test("onarım üst sınırı: MAX_REPAIR_PMIDS üstü PMID için API sınırsız çağrılmaz", async () => {
	const pmids = Array.from({ length: MAX_REPAIR_PMIDS + 50 }, (_, index) => 32_000_000 + index);
	const groups = mockEfetch(() => false);
	await chain()(event(pmids.map(pmidUrl)));
	const requested = groups.flat();
	assert.ok(requested.length <= MAX_REPAIR_PMIDS, `${requested.length} PMID istendi, sınır ${MAX_REPAIR_PMIDS}`);
});

for (const url of [
	"https://pubmed.ncbi.nlm.nih.gov.evil.example/34291720/",
	"https://evil.example/pubmed.ncbi.nlm.nih.gov/34291720/",
	"https://evil.example/?u=https://pubmed.ncbi.nlm.nih.gov/34291720/",
	"https://notpubmed.ncbi.nlm.nih.gov/34291720/",
	"https://www.ncbi.nlm.nih.gov/pubmed/34291720",
	"https://pubmed.ncbi.nlm.nih.gov/34291720/related",
	"https://pubmed.ncbi.nlm.nih.gov/?term=34291720",
	"pubmed.ncbi.nlm.nih.gov/34291720",
]) {
	test(`pubmed dışı/sahte URL reddedilir, API çağrılmaz: ${url}`, async () => {
		const groups = mockEfetch(() => false);
		const original = event([url]);
		const result = await chain()(original);
		assert.equal(groups.length, 0, "PubMed kaydı olmayan URL için efetch çağrılmamalı");
		assert.deepEqual(result.structuredContent, original.structuredContent);
		assert.notEqual(result.isError, true);
	});
}
