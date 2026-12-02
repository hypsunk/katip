import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { describe, it } from "node:test";

import type { Tool, ToolCall } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai";

import { registerResearchCommand } from "../extensions/research-tools/commands/research-command.js";
import { handleQuickScanPublish } from "../extensions/research-tools/engine/research-bundle-tool.js";
import { registerResearchEngine } from "../extensions/research-tools/engine/research-engine.js";
import { createRun, writeFileAtomicSync, type ResearchInventory } from "../scripts/lib/research/index.mjs";
import { writeChannelReceipts } from "./fixtures/research-channel-receipts.js";

function makeTempWorkspace(): string {
	const root = mkdtempSync(join(tmpdir(), "katip-f4-"));
	mkdirSync(join(root, "outputs", ".drafts"), { recursive: true });
	return root;
}

describe("Faz 4: yardımcı araçlar, çakışma koruması ve slash komutları", () => {
	it("belge_parcala Markdown ve document_parse JSON dosyalarını parçalara böler ve manifest yazar", async () => {
		const workspace = makeTempWorkspace();
		try {
			const tools = new Map<string, Tool & { prepareArguments?: (args: unknown) => unknown; execute?: (...args: unknown[]) => Promise<unknown> }>();
			registerResearchEngine({
				on() {},
				registerTool(tool: Tool) {
					tools.set(tool.name, tool as never);
				},
				events: { on: () => () => undefined, emit: () => undefined },
			} as never);
			const engine = tools.get("katip_arastirma")!;

			writeFileAtomicSync(
				join(workspace, "outputs/.drafts/sample-doc.md"),
				`# Giriş\n${"İlk bölüm metni. ".repeat(80)}\n\n# Yöntem\n${"İkinci bölüm metni. ".repeat(80)}\n`,
			);
			const prepMd = engine.prepareArguments!({
				islem: "belge_parcala",
				slug: "ornek-belge",
				sourcePath: "outputs/.drafts/sample-doc.md",
				maxChunkChars: 1200,
				overlapChars: 100,
			}) as ToolCall["arguments"];
			const resMd = (await engine.execute!("tc-c1", validateToolArguments(engine, { type: "toolCall", id: "tc-c1", name: "katip_arastirma", arguments: prepMd }), undefined, undefined, { cwd: workspace })) as {
				isError?: boolean;
				details: { totalChunks: number; chunks: Array<{ path: string }> };
			};
			assert.notEqual(resMd.isError, true);
			assert.ok(resMd.details.totalChunks >= 2);
			assert.equal(existsSync(join(workspace, resMd.details.chunks[0]!.path)), true);
			assert.equal(existsSync(join(workspace, "outputs/.drafts/ornek-belge-chunks/manifest.json")), true);

			writeFileAtomicSync(
				join(workspace, "outputs/.drafts/parsed.json"),
				JSON.stringify({ pages: [{ pageNum: 1, text: "Sayfa bir. ".repeat(120) }, { pageNum: 2, text: "Sayfa iki. ".repeat(120) }] }),
			);
			const prepJson = engine.prepareArguments!({
				islem: "belge_parcala",
				slug: "pdf-belge",
				sourcePath: "outputs/.drafts/parsed.json",
				maxChunkChars: 1200,
			}) as ToolCall["arguments"];
			const resJson = (await engine.execute!("tc-c2", validateToolArguments(engine, { type: "toolCall", id: "tc-c2", name: "katip_arastirma", arguments: prepJson }), undefined, undefined, { cwd: workspace })) as {
				isError?: boolean;
				details: { totalChunks: number };
			};
			assert.notEqual(resJson.isError, true);
			assert.ok(resJson.details.totalChunks >= 2);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("belge_parcala tmpdir()/pi-web-pdf/*.md ve pi-document-parse-*/parsed.json çıktılarını okur, çıktıyı workspace içine yazar", async () => {
		const workspace = makeTempWorkspace();
		const webPdfDir = join(tmpdir(), "pi-web-pdf");
		const docParserDir = mkdtempSync(join(tmpdir(), "pi-document-parse-"));
		const pdfMdPath = join(webPdfDir, `paper-${Date.now()}.md`);
		const nestedMdPath = join(webPdfDir, "nested", `sub-${Date.now()}.md`);
		const parsedJsonPath = join(docParserDir, "parsed.json");
		try {
			mkdirSync(join(webPdfDir, "nested"), { recursive: true });
			writeFileAtomicSync(pdfMdPath, `# Özet\n${"PDF çıktısı metni. ".repeat(80)}\n\n# Bulgular\n${"Deneysel bulgu metni. ".repeat(80)}\n`);
			writeFileAtomicSync(nestedMdPath, `# Alt Bölüm\n${"Alt dizin metni. ".repeat(80)}\n`);
			writeFileAtomicSync(
				parsedJsonPath,
				JSON.stringify({ pages: [{ pageNum: 1, text: "Ayrıştırılmış sayfa bir. ".repeat(80) }, { pageNum: 2, text: "Ayrıştırılmış sayfa iki. ".repeat(80) }] }),
			);

			const tools = new Map<string, Tool & { prepareArguments?: (args: unknown) => unknown; execute?: (...args: unknown[]) => Promise<unknown> }>();
			registerResearchEngine({
				on() {},
				registerTool(tool: Tool) {
					tools.set(tool.name, tool as never);
				},
				events: { on: () => () => undefined, emit: () => undefined },
			} as never);
			const engine = tools.get("katip_arastirma")!;

			const callChunk = async (slug: string, sourcePath: string) => {
				const prep = engine.prepareArguments!({
					islem: "belge_parcala",
					slug,
					sourcePath,
					maxChunkChars: 1200,
					overlapChars: 100,
				}) as ToolCall["arguments"];
				return (await engine.execute!("tc-tmp", validateToolArguments(engine, { type: "toolCall", id: "tc-tmp", name: "katip_arastirma", arguments: prep }), undefined, undefined, { cwd: workspace })) as {
					isError?: boolean;
					content: Array<{ text: string }>;
					details: { error?: string; totalChunks?: number; chunks?: Array<{ path: string }> };
				};
			};

			const resPdf = await callChunk("temp-pdf-md", pdfMdPath);
			assert.notEqual(resPdf.isError, true);
			assert.ok((resPdf.details.totalChunks ?? 0) >= 2);
			assert.equal(existsSync(join(workspace, resPdf.details.chunks![0]!.path)), true);
			assert.equal(existsSync(join(workspace, "outputs/.drafts/temp-pdf-md-chunks/manifest.json")), true);
			assert.equal(existsSync(join(webPdfDir, "outputs")), false);

			const resNested = await callChunk("temp-pdf-nested", nestedMdPath);
			assert.notEqual(resNested.isError, true);
			assert.equal(existsSync(join(workspace, "outputs/.drafts/temp-pdf-nested-chunks/manifest.json")), true);

			const resParsed = await callChunk("temp-docparser", parsedJsonPath);
			assert.notEqual(resParsed.isError, true);
			assert.ok((resParsed.details.totalChunks ?? 0) >= 2);
			const firstChunkText = readFileSync(join(workspace, resParsed.details.chunks![0]!.path), "utf8");
			assert.match(firstChunkText, /^\[Sayfa 1\]/);
			assert.equal(existsSync(join(workspace, "outputs/.drafts/temp-docparser-chunks/manifest.json")), true);
			assert.equal(existsSync(join(docParserDir, "outputs")), false);
		} finally {
			rmSync(pdfMdPath, { force: true });
			rmSync(nestedMdPath, { force: true });
			rmSync(docParserDir, { recursive: true, force: true });
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("belge_parcala izinli geçici dizinler dışındaki yolları, .. geçişlerini ve kaçan sembolik bağlantıları E_WORKSPACE_ESCAPE ile reddeder", async () => {
		const workspace = makeTempWorkspace();
		const webPdfDir = join(tmpdir(), "pi-web-pdf");
		const docParserDir = mkdtempSync(join(tmpdir(), "pi-document-parse-"));
		const outsideDir = mkdtempSync(join(tmpdir(), "katip-outside-"));
		const spoofedPdfDir = join(tmpdir(), "pi-web-pdf-evil");
		const spoofedParseDir = join(tmpdir(), "pi-document-parse");
		const nestedParseDir = join(outsideDir, "pi-document-parse-nested");
		const escapeSubdir = join(webPdfDir, `escape-dir-${Date.now()}`);
		const escapeFileLink = join(webPdfDir, `escape-link-${Date.now()}.md`);
		const tmpSecret = join(tmpdir(), `outside-root-${Date.now()}.md`);
		const validPdf = join(webPdfDir, `valid-${Date.now()}.md`);
		try {
			mkdirSync(webPdfDir, { recursive: true });
			mkdirSync(spoofedPdfDir, { recursive: true });
			mkdirSync(spoofedParseDir, { recursive: true });
			mkdirSync(nestedParseDir, { recursive: true });

			const outsideSecret = join(outsideDir, "secret.md");
			writeFileAtomicSync(outsideSecret, "# Gizli\nDış dosya içeriği.\n");
			writeFileAtomicSync(tmpSecret, "# Kök\nGeçici kök dosyası.\n");
			writeFileAtomicSync(validPdf, "# Geçerli\nİçerik.\n");
			writeFileAtomicSync(join(spoofedPdfDir, "spoof.md"), "# Sahte\nİçerik.\n");
			writeFileAtomicSync(join(spoofedParseDir, "parsed.json"), JSON.stringify({ pages: [{ pageNum: 1, text: "Sahte" }] }));
			writeFileAtomicSync(join(nestedParseDir, "parsed.json"), JSON.stringify({ pages: [{ pageNum: 1, text: "İç içe" }] }));

			symlinkSync(outsideDir, escapeSubdir, process.platform === "win32" ? "junction" : "dir");
			let fileSymlinkCreated = false;
			try {
				symlinkSync(outsideSecret, escapeFileLink, "file");
				fileSymlinkCreated = true;
			} catch (error) {
				if ((error as NodeJS.ErrnoException)?.code !== "EPERM") throw error;
			}

			const tools = new Map<string, Tool & { prepareArguments?: (args: unknown) => unknown; execute?: (...args: unknown[]) => Promise<unknown> }>();
			registerResearchEngine({
				on() {},
				registerTool(tool: Tool) {
					tools.set(tool.name, tool as never);
				},
				events: { on: () => () => undefined, emit: () => undefined },
			} as never);
			const engine = tools.get("katip_arastirma")!;

			const expectEscape = async (sourcePath: string, label: string) => {
				const prep = engine.prepareArguments!({
					islem: "belge_parcala",
					slug: "kacis-testi",
					sourcePath,
				}) as ToolCall["arguments"];
				const res = (await engine.execute!("tc-esc", validateToolArguments(engine, { type: "toolCall", id: "tc-esc", name: "katip_arastirma", arguments: prep }), undefined, undefined, { cwd: workspace })) as {
					isError?: boolean;
					content: Array<{ text: string }>;
					details: { error?: string };
				};
				assert.equal(res.isError, true, `${label}: hata bekleniyordu`);
				assert.match(res.details.error ?? res.content[0]?.text ?? "", /^E_WORKSPACE_ESCAPE:/, `${label}: E_WORKSPACE_ESCAPE bekleniyordu`);
			};

			await expectEscape(outsideSecret, "dış tmpdir alt dizini");
			await expectEscape(tmpSecret, "tmpdir kökü");
			await expectEscape(resolve("package.json"), "tmpdir ve workspace dışı host dosyası");
			await expectEscape(`${webPdfDir}/../${basename(tmpSecret)}`, "pi-web-pdf .. geçişi");
			await expectEscape(`${docParserDir}/../${basename(tmpSecret)}`, "pi-document-parse .. geçişi");
			await expectEscape(`${webPdfDir}/nested/../${basename(validPdf)}`, "pi-web-pdf içi .. segmenti");
			await expectEscape("../outside.md", "göreli .. kaçışı");
			await expectEscape(`../pi-web-pdf/${basename(validPdf)}`, "göreli .. ile pi-web-pdf kaçışı");
			await expectEscape(join(spoofedPdfDir, "spoof.md"), "pi-web-pdf-evil öneki");
			await expectEscape(join(spoofedParseDir, "parsed.json"), "tire önekini taşımayan pi-document-parse");
			await expectEscape(join(nestedParseDir, "parsed.json"), "doğrudan tmpdir altında olmayan pi-document-parse");
			await expectEscape(join(escapeSubdir, "secret.md"), "temp dışına çıkan dizin junction/symlink");
			if (fileSymlinkCreated) {
				await expectEscape(escapeFileLink, "temp dışına çıkan dosya symlink");
			}
		} finally {
			rmSync(tmpSecret, { force: true });
			rmSync(validPdf, { force: true });
			rmSync(escapeSubdir, { recursive: true, force: true });
			rmSync(escapeFileLink, { force: true });
			rmSync(spoofedPdfDir, { recursive: true, force: true });
			rmSync(spoofedParseDir, { recursive: true, force: true });
			rmSync(docParserDir, { recursive: true, force: true });
			rmSync(outsideDir, { recursive: true, force: true });
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("deney_kaydet autoresearch.jsonl defterine delta hesaplayarak yazar ve özet tablo döndürür", async () => {
		const workspace = makeTempWorkspace();
		try {
			const tools = new Map<string, Tool & { prepareArguments?: (args: unknown) => unknown; execute?: (...args: unknown[]) => Promise<unknown> }>();
			registerResearchEngine({
				on() {},
				registerTool(tool: Tool) {
					tools.set(tool.name, tool as never);
				},
				events: { on: () => () => undefined, emit: () => undefined },
			} as never);
			const engine = tools.get("katip_arastirma")!;

			const callExp = async (experiment: Record<string, unknown>) => {
				const prep = engine.prepareArguments!({ islem: "deney_kaydet", experiment }) as ToolCall["arguments"];
				return (await engine.execute!("tc-exp", validateToolArguments(engine, { type: "toolCall", id: "tc-exp", name: "katip_arastirma", arguments: prep }), undefined, undefined, { cwd: workspace })) as {
					isError?: boolean;
					content: Array<{ text: string }>;
					details: { totalExperiments: number; entry: { deltaFromBaseline: number | null } };
				};
			};

			const r0 = await callExp({
				iteration: 0,
				hypothesis: "Baz çizgi",
				metricName: "accuracy",
				metricValue: 0.72,
				direction: "higher",
				decision: "keep",
				command: "python eval.py",
			});
			assert.notEqual(r0.isError, true);
			assert.equal(r0.details.entry.deltaFromBaseline, 0);

			const r1 = await callExp({
				iteration: 1,
				hypothesis: "LR düşürme",
				metricName: "accuracy",
				metricValue: 0.78,
				direction: "higher",
				decision: "keep",
				command: "python eval.py --lr 1e-4",
			});
			assert.notEqual(r1.isError, true);
			assert.equal(r1.details.entry.deltaFromBaseline, 0.06);
			assert.equal(r1.details.totalExperiments, 2);
			assert.match(r1.content[0]!.text, /\| 1 \| LR düşürme \| accuracy \| 0\.78 \| \+0\.06 \| keep \|/);
			assert.equal(existsSync(join(workspace, "autoresearch.jsonl")), true);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("handleQuickScanPublish mevcut çıktıyı ezmez (-2 soneki) ve /arastirma liste|kanal_durum çalışır", async () => {
		const workspace = makeTempWorkspace();
		try {
			const inv: ResearchInventory = {
				schemaVersion: 1,
				slug: "cakisma-test",
				topic: "Çakışma",
				createdAt: "2026-11-21T10:00:00Z",
				updatedAt: "2026-11-21T10:00:00Z",
				rawCount: 1,
				duplicates: 0,
				queries: { englishQuery: "x", turkishDirect: "x", turkishSynonym: null, extraEnglishQueries: [] },
				channelStats: [{ channel: "pubmed", status: "ok", returned: 1, detail: "" }],
				queryLog: [],
				records: [
					{
						recordId: "R1",
						title: "Test Paper",
						authors: ["Ali, A."],
						year: 2025,
						venue: "J",
						abstract: "A.",
						citationCount: 1,
						doi: "10.1000/c.1",
						arxivId: null,
						pmid: null,
						pmcid: null,
						url: "https://doi.org/10.1000/c.1",
						doiUrl: "https://doi.org/10.1000/c.1",
						openAccessPdf: null,
						scidbPdf: null,
						scidbStatus: "n/a",
						arxivDoiStatus: "n/a",
						unpaywallStatus: "n/a",
						doiResolution: "existing",
						integrity: "clean",
						integrityNotices: [],
						sources: ["pubmed"],
						effectiveIndexes: ["pubmed"],
						preprintOfDoi: null,
						publishedVersionDoi: null,
					},
				],
			};
			writeFileAtomicSync(join(workspace, "outputs/.drafts/cakisma-test-inventory.json"), JSON.stringify(inv));
			const judgment = {
				schemaVersion: 1,
				title: "Çakışma",
				question: "Soru?",
				scores: [{ recordId: "R1", relevance: 90, reason: "İlgili" }],
				summaries: [{ recordId: "R1", summary: "Özet." }],
				takeaways: [{ text: "Bulgu.", recordIds: ["R1"], singleSource: true }],
				limitations: ["Sınırlı."],
			};
			const p1 = handleQuickScanPublish({ workspaceRoot: workspace, workspace, slug: "cakisma-test", judgment });
			assert.equal(p1.ok, true);
			assert.equal(p1.details.finalPath, "outputs/cakisma-test-hizli.md");

			const p2 = handleQuickScanPublish({ workspaceRoot: workspace, workspace, slug: "cakisma-test", judgment });
			assert.equal(p2.ok, true);
			assert.equal(p2.details.finalPath, "outputs/cakisma-test-hizli-2.md");

			// /arastirma liste & kanal_durum
			const run = createRun({ workspace, workflow: "derinarastir", mode: null, topic: "Komut Testi" });
			writeChannelReceipts(workspace, run.slug, run.runId);
			let handler: ((args: string, ctx: { cwd: string; ui: { notify: (m: string, t?: string) => void } }) => Promise<void>) | undefined;
			registerResearchCommand({
				registerCommand(name: string, opts: { handler: typeof handler }) {
					if (name === "arastirma") handler = opts.handler;
				},
			} as never);
			const notes: string[] = [];
			const ctx = { cwd: workspace, ui: { notify: (m: string) => notes.push(m) } };
			await handler!("liste", ctx);
			assert.match(notes.at(-1) ?? "", new RegExp(run.slug));
			await handler!(`kanal_durum ${run.slug}`, ctx);
			assert.match(notes.at(-1) ?? "", /web_search=var|web araması: var/);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});
});
