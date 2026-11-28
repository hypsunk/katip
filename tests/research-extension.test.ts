import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach, beforeEach } from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { registerPubMedFetchFallback } from "../extensions/research-tools/databases/fetch-content-pubmed.js";
import { registerResearchEngine } from "../extensions/research-tools/engine/research-engine.js";
import { createRun, readRun, sha256 } from "../scripts/lib/research/index.mjs";

type RegisteredTool = Parameters<ExtensionAPI["registerTool"]>[0];
type ToolResponse = { content: { type: string; text: string }[]; details?: unknown; isError?: boolean };
type ToolResultHandler = (event: unknown, ctx: unknown) => unknown;

interface Engine {
	call: (params: Record<string, unknown>) => Promise<ToolResponse>;
	emit: (event: Record<string, unknown>) => Promise<Record<string, unknown>>;
	rpcRequests: { requestId: string; params: { args: Record<string, unknown> } }[];
}

const DOCUMENT = "Bulgu: Transformer modelleri MMLU testinde yüksek başarı gösterir.";

const originalFetch = globalThis.fetch;
const originalNcbiGap = process.env.NCBI_MIN_REQUEST_GAP_MS;

beforeEach(() => {
	// NCBI aralığı testte beklemeye dönüşmesin.
	process.env.NCBI_MIN_REQUEST_GAP_MS = "0";
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	if (originalNcbiGap === undefined) delete process.env.NCBI_MIN_REQUEST_GAP_MS;
	else process.env.NCBI_MIN_REQUEST_GAP_MS = originalNcbiGap;
});

function pubmedArticleXml(pmid: string, title: string, abstract: string): string {
	return [
		"<PubmedArticle><MedlineCitation>",
		`<PMID>${pmid}</PMID>`,
		"<Article>",
		`<Journal><Title>Kanıt Dergisi</Title><ISOAbbreviation>Kanit Derg</ISOAbbreviation><JournalIssue><Volume>3</Volume><PubDate><Year>2021</Year><Month>May</Month></PubDate></JournalIssue></Journal>`,
		`<ArticleTitle>${title}</ArticleTitle>`,
		`<Abstract><AbstractText>${abstract}</AbstractText></Abstract>`,
		"<AuthorList><Author><LastName>Demir</LastName><ForeName>Elif</ForeName><Initials>E</Initials></Author></AuthorList>",
		"</Article></MedlineCitation>",
		`<PubmedData><ArticleIdList><ArticleId IdType='pubmed'>${pmid}</ArticleId><ArticleId IdType='doi'>10.1000/${pmid}</ArticleId></ArticleIdList></PubmedData>`,
		"</PubmedArticle>",
	].join("");
}

function mockEfetch(xml: string): URL[] {
	const calls: URL[] = [];
	globalThis.fetch = (async (input: string | URL | Request) => {
		calls.push(new URL(input instanceof Request ? input.url : String(input)));
		return new Response(xml, { status: 200, headers: { "content-type": "application/xml" } });
	}) as typeof fetch;
	return calls;
}

interface PubMedStructured {
	responseId: string | null;
	urls: { url: string; title: string; content: string; error: string | null; contentScope?: string; provenance?: { endpoints: string[]; note: string } }[];
}

// Hook bu şekli kendisi üretir; daraltma tek yerde adlandırılır.
function pubmedStructured(event: Record<string, unknown>): PubMedStructured {
	return event.structuredContent as PubMedStructured;
}

function createEngine(root: string): Engine {
	const tools = new Map<string, RegisteredTool>();
	const handlers = new Map<string, ToolResultHandler[]>();
	const rpcRequests: Engine["rpcRequests"] = [];
	const rpcHandlers = new Map<string, (data: unknown) => void>();
	const fakePi = {
		on(name: string, handler: ToolResultHandler) {
			const list = handlers.get(name) ?? [];
			list.push(handler);
			handlers.set(name, list);
			return () => {};
		},
		registerTool(tool: RegisteredTool) {
			tools.set(tool.name, tool);
		},
		// RPC yanıtı senkron taklit edilir; gerçek alt-ajan başlatılmaz.
		events: {
			emit(channel: string, data: unknown) {
				if (channel !== "subagents:rpc:v1:request") return;
				const request = data as { requestId?: unknown };
				if (typeof request.requestId !== "string") return;
				rpcRequests.push(data as Engine["rpcRequests"][number]);
				rpcHandlers.get(`subagents:rpc:v1:reply:${request.requestId}`)?.({ version: 1, requestId: request.requestId, success: true, data: { runId: "run-test" } });
			},
			on(channel: string, handler: (data: unknown) => void) {
				rpcHandlers.set(channel, handler);
				return () => rpcHandlers.delete(channel);
			},
		},
	};
	// Pi'deki sıra: PubMed düzeltmesi gözlemciden önce kurulur.
	registerPubMedFetchFallback(fakePi as unknown as ExtensionAPI);
	registerResearchEngine(fakePi as unknown as ExtensionAPI);
	const tool = tools.get("katip_arastirma");
	assert.ok(tool, "katip_arastirma kayıtlı olmalı");
	const execute = tool.execute as unknown as (
		toolCallId: string,
		params: Record<string, unknown>,
		signal: undefined,
		onUpdate: undefined,
		ctx: unknown,
	) => Promise<ToolResponse>;
	return {
		call: (params) => execute("call-1", params, undefined, undefined, { cwd: root }),
		// Pi `tool_result` zinciri: her işleyicinin döndürdüğü alanlar öncekinin üzerine yazılır.
		emit: async (event) => {
			const list = handlers.get("tool_result");
			assert.ok(list && list.length > 0);
			let current = { ...event };
			for (const handler of list) {
				const result = (await handler(current, { cwd: root })) as
					| { content?: unknown; details?: unknown; structuredContent?: unknown; isError?: boolean }
					| undefined;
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
		},
		rpcRequests,
	};
}

function createWorkspace(): { root: string; documentPath: string } {
	const root = mkdtempSync(join(tmpdir(), "katip-engine-"));
	writeFileSync(join(root, "draft.md"), DOCUMENT, "utf8");
	mkdirSync(join(root, "outputs"), { recursive: true });
	return { root, documentPath: "draft.md" };
}

function sourceCheckEvent(text: string) {
	return {
		type: "tool_result",
		toolCallId: "tc-source-check",
		toolName: "source_check",
		input: { claim: "Transformer modelleri MMLU'da yüksektir." },
		isError: false,
		content: [{ type: "text", text: "kaynak kontrolü" }],
		details: {
			responseId: "research-1",
			artifact: {
				id: "research-1",
				type: "research",
				timestamp: 1,
				query: "Transformer modelleri MMLU'da yüksektir.",
				sources: [{ rank: 1, url: "https://example.org/a", title: "Örnek A", snippet: "snippet", quality: "unknown", fetched: true }],
				passages: [
					{
						passage_id: "p-1-1",
						source_url: "https://example.org/a",
						source_rank: 1,
						text,
						extraction_span: { start: 0, end: text.length },
						content_hash: sha256(text),
					},
				],
				claims: [{ claim: "Transformer modelleri MMLU'da yüksektir.", status: "unclear", supporting_passages: [], contradicting_passages: [], rationale: "otomatik anlamsal değerlendirme yok", confidence: 0.3 }],
			},
		},
	};
}

test("source_check artefaktı seçili pasaj snapshot'ına dönüşür ve pasaj konumu birebir hesaplanır", async () => {
	const workspace = createWorkspace();
	const engine = createEngine(workspace.root);
	const passageText = "Önce bağlam. " + DOCUMENT;
	await engine.emit(sourceCheckEvent(passageText));

	const prepared = await engine.call({ islem: "kaynak_hazirla", documentPath: workspace.documentPath });
	assert.equal(prepared.isError, undefined);
	const details = prepared.details as {
		documentDigest: string;
		sources: { id: string; url: string | null; title: string }[];
		snapshots: { id: string; scope: string; complete: boolean; artifactPath: string; contentHash: string }[];
		inspection: { snapshotId: string; sections: { section: string; length: number }[]; pages: number[] }[];
	};
	assert.equal(details.snapshots.length, 1);
	const snapshot = details.snapshots[0]!;
	assert.equal(snapshot.scope, "selected_passages");
	assert.equal(snapshot.complete, false);
	assert.equal(details.sources.length, 1);
	assert.equal(details.sources[0]!.url, "https://example.org/a");
	const skeletonPath = join(workspace.root, `${workspace.documentPath}.claims.proposed.json`);
	assert.equal(existsSync(skeletonPath), true);
	const skeleton = JSON.parse(readFileSync(skeletonPath, "utf8")) as {
		documentDigest: string;
		sources: unknown[];
		snapshots: unknown[];
		claims: unknown[];
		assessments: unknown[];
	};
	assert.equal(skeleton.documentDigest, details.documentDigest);
	assert.equal(skeleton.sources.length, 1);
	assert.equal(skeleton.snapshots.length, 1);
	assert.deepEqual([skeleton.claims, skeleton.assessments], [[], []]);
	const artifactText = readFileSync(join(workspace.root, snapshot.artifactPath), "utf8");
	assert.equal(sha256(artifactText), snapshot.contentHash);
	assert.deepEqual(details.inspection[0]!.sections, [{ section: "secili-pasaj-1", length: passageText.length }]);

	const located = await engine.call({
		islem: "pasaj_bul",
		documentPath: workspace.documentPath,
		snapshotId: snapshot.id,
		quote: DOCUMENT,
	});
	assert.equal(located.isError, undefined);
	const locator = located.details as { quoteHash: string; locator: { kind: string; section: string; start: number; end: number } };
	assert.equal(locator.quoteHash, sha256(DOCUMENT));
	assert.equal(locator.locator.kind, "section_text");
	assert.equal(locator.locator.start, passageText.indexOf(DOCUMENT));
	assert.equal(locator.locator.end, passageText.length);

	const ambiguous = await engine.call({ islem: "pasaj_bul", documentPath: workspace.documentPath, snapshotId: snapshot.id, quote: "a" });
	assert.equal(ambiguous.isError, true);

	const proposal = {
		schemaVersion: 1,
		documentDigest: details.documentDigest,
		sources: [
			{
				id: "s1",
				url: "https://example.org/a",
				title: "Örnek A",
				integrity: "unknown",
				integrityEvidenceRef: null,
			},
		],
		snapshots: [{ ...snapshot, id: "n1", sourceId: "s1" }],
		passages: [
			{
				id: "p1",
				snapshotId: "n1",
				quote: DOCUMENT,
				quoteHash: sha256(DOCUMENT),
				locator: { kind: "section_text", section: "secili-pasaj-1", start: locator.locator.start, end: locator.locator.end },
			},
		],
		claims: [{ id: "c1", text: "Transformer modelleri MMLU'da yüksek başarı gösterir.", critical: true }],
		assessments: [
			{
				id: "a1",
				claimId: "c1",
				sourceId: "s1",
				snapshotId: "n1",
				assessment: "assessed",
				verdict: "supports",
				scope: "selected_passages",
				rationale: "Pasaj iddiayı destekliyor.",
				passageRefs: ["p1"],
				assessedCoverage: 1,
				assessor: { kind: "agent", id: "verifier" },
			},
		],
	};
	writeFileSync(join(workspace.root, "draft.md.claims.proposed.json"), JSON.stringify(proposal, null, 2), "utf8");
	const checked = await engine.call({
		islem: "kanit_kontrol",
		documentPath: workspace.documentPath,
		proposalPath: "draft.md.claims.proposed.json",
	});
	assert.equal(checked.isError, false);
	const checkedDetails = checked.details as { verdict: string; written: { validatedPath: string; reportPath: string } };
	assert.equal(checkedDetails.verdict, "PASS WITH NOTES");
	assert.ok(readFileSync(join(workspace.root, checkedDetails.written.validatedPath), "utf8").includes('"verdict"'));
});

test("boş claims kanıt paketi E_CLAIMS_EMPTY ile reddedilir", async () => {
	const workspace = createWorkspace();
	const engine = createEngine(workspace.root);
	await engine.emit(sourceCheckEvent(DOCUMENT));
	await engine.call({ islem: "kaynak_hazirla", documentPath: workspace.documentPath });
	const checked = await engine.call({
		islem: "kanit_kontrol",
		documentPath: workspace.documentPath,
		proposalPath: `${workspace.documentPath}.claims.proposed.json`,
	});
	assert.equal(checked.isError, true);
	assert.match(checked.content[0]!.text, /E_CLAIMS_EMPTY/);
});

test("fetch_content tam metni full_text snapshot olur, kısaltılmış gövde complete sayılmaz", async () => {
	const workspace = createWorkspace();
	const engine = createEngine(workspace.root);
	const page = "Tam sayfa metni. " + DOCUMENT;
	await engine.emit({
		type: "tool_result",
		toolCallId: "tc-fetch",
		toolName: "fetch_content",
		input: { url: "https://example.org/full" },
		isError: false,
		content: [{ type: "text", text: "getirildi" }],
		details: { urls: ["https://example.org/full"] },
		structuredContent: { responseId: "fetch-1", urls: [{ url: "https://example.org/full", title: "Tam metin", content: page, error: null }] },
	});
	const prepared = await engine.call({ islem: "kaynak_hazirla", documentPath: workspace.documentPath });
	const details = prepared.details as { snapshots: { scope: string; complete: boolean; artifactPath: string }[] };
	assert.equal(details.snapshots.length, 1);
	assert.equal(details.snapshots[0]!.scope, "full_text");
	assert.equal(details.snapshots[0]!.complete, true);
	const stored = JSON.parse(readFileSync(join(workspace.root, details.snapshots[0]!.artifactPath), "utf8")) as { kind: string; text: string };
	assert.deepEqual(stored, { kind: "text", text: page });
});

test("Europe PMC bölüm parçaları seçili pasaj kapsamında ve tam olmayan snapshot olarak saklanır", async () => {
	const workspace = createWorkspace();
	const engine = createEngine(workspace.root);
	await engine.emit({
		type: "tool_result",
		toolCallId: "tc-europepmc",
		toolName: "katip_science_database_search",
		input: { source: "europepmc", query: "fulltext:PMC1" },
		isError: false,
		content: [{ type: "text", text: "bölümler" }],
		details: {
			source: "europepmc",
			url: "https://europepmc.org/article/PMC/PMC1",
			sections: [{ title: "Methods", textSnippet: DOCUMENT }],
		},
	});
	const prepared = await engine.call({ islem: "kaynak_hazirla", documentPath: workspace.documentPath });
	const details = prepared.details as {
		snapshots: { scope: string; complete: boolean }[];
		inspection: { sections: { section: string; length: number }[] }[];
	};
	assert.equal(details.snapshots.length, 2);
	assert.equal(details.snapshots[0]!.scope, "selected_passages");
	assert.equal(details.snapshots[0]!.complete, false);
	assert.deepEqual(details.inspection[0]!.sections, [{ section: "Methods", length: DOCUMENT.length }]);
	assert.equal(details.snapshots[1]!.scope, "selected_passages");
	assert.equal(details.snapshots[1]!.complete, false);
});

test("document_parse geçici çıktısı kalıcı sayfa snapshot'ına alınır", async () => {
	const workspace = createWorkspace();
	const engine = createEngine(workspace.root);
	const tempDir = mkdtempSync(join(tmpdir(), "katip-docparser-"));
	const outputPath = join(tempDir, "parsed.json");
	writeFileSync(outputPath, JSON.stringify({ pages: [{ pageNum: 1, text: "Birinci sayfa." }, { pageNum: 2, text: DOCUMENT }] }), "utf8");
	await engine.emit({
		type: "tool_result",
		toolCallId: "tc-parse",
		toolName: "document_parse",
		input: { sourcePath: "makale.pdf" },
		isError: false,
		content: [{ type: "text", text: "ayrıştırıldı" }],
		details: { sourcePath: "makale.pdf", resolvedPath: "makale.pdf", outputFormat: "json", outputPath, outputDir: tempDir, pageCount: 2 },
	});
	const prepared = await engine.call({ islem: "kaynak_hazirla", documentPath: workspace.documentPath });
	const details = prepared.details as {
		snapshots: { scope: string; complete: boolean; artifactPath: string; sourceId: string }[];
		sources: { id: string; url: string | null; localLabel: string | null }[];
		inspection: { pages: number[] }[];
	};
	assert.equal(details.snapshots.length, 1);
	assert.equal(details.snapshots[0]!.scope, "full_text");
	assert.equal(details.snapshots[0]!.complete, true);
	assert.deepEqual(details.inspection[0]!.pages, [1, 2]);
	assert.equal(details.sources[0]!.url, null);
	assert.equal(details.sources[0]!.localLabel, "makale.pdf");
	const stored = JSON.parse(readFileSync(join(workspace.root, details.snapshots[0]!.artifactPath), "utf8")) as { kind: string; pages: unknown[] };
	assert.equal(stored.kind, "pages");
	assert.equal(stored.pages.length, 2);
});

test("kaynak makbuzu yakalanamazsa kanıt paketi eksik snapshot nedeniyle reddedilir", async () => {
	const workspace = createWorkspace();
	const engine = createEngine(workspace.root);
	await engine.emit({
		type: "tool_result",
		toolCallId: "tc-fetch-error",
		toolName: "fetch_content",
		input: { url: "https://example.org/dead" },
		isError: true,
		content: [{ type: "text", text: "403" }],
		details: { urls: ["https://example.org/dead"], successful: 0 },
		structuredContent: { responseId: null, urls: [{ url: "https://example.org/dead", title: "", content: "", error: "403" }] },
	});
	const prepared = await engine.call({ islem: "kaynak_hazirla", documentPath: workspace.documentPath });
	const details = prepared.details as { snapshots: unknown[] };
	assert.equal(details.snapshots.length, 0);

	const proposal = {
		schemaVersion: 1,
		documentDigest: sha256(DOCUMENT),
		sources: [{ id: "s1", url: "https://example.org/dead", title: "Ölü", integrity: "unknown", integrityEvidenceRef: null }],
		snapshots: [
			{
				id: "n1",
				sourceId: "s1",
				origin: "tool_output",
				scope: "full_text",
				capturedAt: "2026-11-02T09:00:00Z",
				artifactPath: "draft.md.sources/yok.json",
				contentHash: sha256("yok"),
				complete: true,
				completenessEvidence: "uydurma",
				toolCallId: "tc-fetch-error",
			},
		],
		passages: [],
		claims: [{ id: "c1", text: "İddia", critical: true }],
		assessments: [
			{
				id: "a1",
				claimId: "c1",
				sourceId: "s1",
				snapshotId: "n1",
				assessment: "assessed",
				verdict: "supports",
				scope: "full_text",
				rationale: "dayanaksız",
				passageRefs: [],
				assessedCoverage: 1,
				assessor: { kind: "agent", id: "verifier" },
			},
		],
	};
	writeFileSync(join(workspace.root, "draft.md.claims.proposed.json"), JSON.stringify(proposal, null, 2), "utf8");
	const checked = await engine.call({
		islem: "kanit_kontrol",
		documentPath: workspace.documentPath,
		proposalPath: "draft.md.claims.proposed.json",
	});
	assert.equal(checked.isError, true);
	const codes = (checked.details as { diagnostics: { code: string }[] }).diagnostics.map((item) => item.code);
	assert.ok(codes.includes("E_PATH_MISSING"));
	assert.ok(codes.includes("E_EVIDENCE_REQUIRED"));
});

test("baslat korumalı derin hedefi reddeder, .drafts hedefini kabul eder", async () => {
	const workspace = createWorkspace();
	createRun({ workspace: workspace.root, workflow: "derinarastir", mode: null, topic: "Baslat hedefi" });
	const engine = createEngine(workspace.root);
	const base = {
		islem: "baslat",
		slug: "baslat-hedefi",
		planDigest: `sha256:${"a".repeat(64)}`,
		candidateAttempt: 1,
	};

	const blocked = await engine.call({ ...base, evidenceTasks: [{ key: "t1", briefPath: "outputs/.drafts/b.md", outputPath: "outputs/.drafts/baslat-hedefi-engine/x.json" }] });
	assert.equal(blocked.isError, true);
	assert.match(blocked.content[0]!.text, /korumalı/u);
	assert.equal(readRun(workspace.root, "baslat-hedefi").pendingLaunch ?? null, null);
	assert.equal(engine.rpcRequests.length, 0);

	const accepted = await engine.call({ ...base, evidenceTasks: [{ key: "t1", briefPath: "outputs/.drafts/b.md", outputPath: "outputs/.drafts/baslat-hedefi-research-t1.md" }] });
	assert.equal(accepted.isError, undefined);
	assert.equal((accepted.details as { runId?: string }).runId, "run-test");
	assert.equal(engine.rpcRequests.length, 1);
	assert.deepEqual(engine.rpcRequests[0]!.params.args.evidenceTasks, [{ key: "t1", briefPath: "outputs/.drafts/b.md", outputPath: "outputs/.drafts/baslat-hedefi-research-t1.md" }]);
	assert.equal(engine.rpcRequests[0]!.params.args.workflow, "derinarastir");
});

test("PubMed fetch_content sonucu gerçek zincirden abstract snapshot olarak geçer, hatalı girdi snapshot üretmez", async () => {
	const workspace = createWorkspace();
	const engine = createEngine(workspace.root);
	const first = "https://pubmed.ncbi.nlm.nih.gov/34291720/";
	const second = "https://pubmed.ncbi.nlm.nih.gov/20956649/";
	const broken = "https://example.org/erisilemez";
	const calls = mockEfetch(
		`<PubmedArticleSet>${pubmedArticleXml("20956649", "İkinci PubMed kaydı", "İkinci kaydın özeti.")}${pubmedArticleXml("34291720", "Birinci PubMed kaydı", "Birinci kaydın özeti.")}</PubmedArticleSet>`,
	);

	// İki kısa PubMed kabuğu onarılır; hata taşıyan üçüncü girdi dokunulmadan kalır.
	const event = await engine.emit({
		type: "tool_result",
		toolCallId: "tc-pubmed",
		toolName: "fetch_content",
		input: { urls: [first, second, broken] },
		isError: false,
		content: [{ type: "text", text: "getirildi" }],
		details: { urls: [first, second, broken], urlCount: 3, successful: 0 },
		structuredContent: {
			responseId: "fetch-1",
			urls: [
				{ url: first, title: "", content: "Kısa kabuk", error: null },
				{ url: second, title: "", content: "Kısa kabuk", error: null },
				{ url: broken, title: "", content: "", error: "403" },
			],
		},
	});

	assert.equal(calls.length, 1, "tek toplu efetch");
	const structured = pubmedStructured(event);
	assert.equal(structured.responseId, null);
	assert.equal(structured.urls[0]!.title, "Birinci PubMed kaydı");
	assert.equal(structured.urls[0]!.contentScope, "abstract");
	assert.match(structured.urls[0]!.provenance!.endpoints[0]!, /efetch\.fcgi/u);
	assert.equal(structured.urls[2]!.error, "403");

	const prepared = await engine.call({ islem: "kaynak_hazirla", documentPath: workspace.documentPath });
	assert.equal(prepared.isError, undefined);
	const details = prepared.details as {
		snapshots: { id: string; scope: string; complete: boolean; completenessEvidence: string; artifactPath: string; sourceId: string }[];
		sources: { id: string; url: string | null; title: string }[];
	};
	assert.equal(details.snapshots.length, 2, "hatalı girdi snapshot üretmez");
	assert.deepEqual(
		details.snapshots.map((snapshot) => snapshot.scope),
		["abstract", "abstract"],
	);
	for (const snapshot of details.snapshots) {
		assert.equal(snapshot.complete, false);
		assert.match(snapshot.completenessEvidence, /tam metin değil/u);
	}
	assert.deepEqual(
		details.sources.map((source) => source.url),
		[first, second],
	);
	const stored = JSON.parse(readFileSync(join(workspace.root, details.snapshots[0]!.artifactPath), "utf8")) as { kind: string; text: string };
	assert.equal(stored.kind, "text");
	assert.match(stored.text, /^PubMed kaydı — özet ve üstveri; tam metin değil/u);
	assert.match(stored.text, /Birinci kaydın özeti\./u);
});
