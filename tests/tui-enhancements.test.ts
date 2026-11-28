import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AssistantMessageComponent, initTheme } from "@earendil-works/pi-coding-agent";
import { Key, MouseRegion, resetCapabilitiesCache, setCapabilities, Text, visibleWidth } from "@earendil-works/pi-tui";

import {
	installKatipAssistantCard,
	reapplyBgAfterResets,
	uninstallKatipAssistantCard,
} from "../extensions/research-tools/ui/assistant-card.js";
import { fitBorder, installKatipEditor, installKatipWorkingIndicator, KatipEditor } from "../extensions/research-tools/ui/editor.js";
import { transformKatipMarkdown } from "../extensions/research-tools/ui/markdown-polish.js";
import { createOverlayPickerComponent } from "../extensions/research-tools/ui/overlay-picker.js";
import {
	collectResearchRunItems,
	createResearchInspectorComponent,
} from "../extensions/research-tools/ui/research-inspector.js";
import { registerKatipToolRenderers, resolveKatipToolRenderer } from "../extensions/research-tools/ui/tool-renderers.js";

const mockTheme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as any;

test("resolveKatipToolRenderer renders compact, expanded, partial, and error states within width", () => {
	const discovery = resolveKatipToolRenderer("katip_kesif_yurut");
	assert.ok(discovery);
	assert.equal(resolveKatipToolRenderer("unknown_tool_xyz"), undefined);

	const callComp = discovery.renderCall!({ englishQuery: "RAG hallucinations", slug: "rag-hal" }, mockTheme, {} as any);
	assert.ok(callComp.render(80).join("\n").includes("RAG hallucinations"));

	const partialComp = discovery.renderResult!(
		{ content: [{ type: "text", text: "" }], details: undefined },
		{ expanded: false, isPartial: true },
		mockTheme,
		{ args: {}, toolCallId: "1", cwd: "." } as any,
	);
	assert.match(partialComp.render(80).join("\n"), /çalışıyor/);

	const compactComp = discovery.renderResult!(
		{
			content: [{ type: "text", text: "ok" }],
			details: { uniqueCount: 24, duplicates: 5, inventoryPath: "outputs/.drafts/rag-inventory.json", channelStats: { arxiv: 12 } },
		},
		{ expanded: false, isPartial: false },
		mockTheme,
		{ args: {}, toolCallId: "1", cwd: ".", durationMs: 1240 } as any,
	);
	const compactOut = compactComp.render(80).join("\n");
	assert.ok(compactOut.includes("24 tekil kayıt"));
	assert.ok(compactOut.includes("Ctrl+O"));

	const expandedComp = discovery.renderResult!(
		{
			content: [{ type: "text", text: "ok" }],
			details: { uniqueCount: 24, duplicates: 5, inventoryPath: "outputs/.drafts/rag-inventory.json", channelStats: { arxiv: 12 } },
		},
		{ expanded: true, isPartial: false },
		mockTheme,
		{ args: {}, toolCallId: "1", cwd: ".", durationMs: 1240 } as any,
	);
	const expandedOut = expandedComp.render(80).join("\n");
	assert.ok(expandedOut.includes("outputs/.drafts/rag-inventory.json"));

	const scienceDb = resolveKatipToolRenderer("katip_science_database_search")!;
	const retractedComp = scienceDb.renderResult!(
		{
			content: [{ type: "text", text: "ok" }],
			details: { source: "openalex", returned: 1, results: [{ title: "Retracted Paper", year: 2023, isRetracted: true }] },
		},
		{ expanded: true, isPartial: false },
		mockTheme,
		{ args: { source: "openalex" }, toolCallId: "2", cwd: "." } as any,
	);
	assert.ok(retractedComp.render(80).join("\n").includes("GERİ ÇEKİLMİŞ"));

	const engine = resolveKatipToolRenderer("katip_arastirma")!;
	const verdictComp = engine.renderResult!(
		{
			content: [{ type: "text", text: "ok" }],
			details: { verdict: "PASS WITH NOTES", written: { reportPath: "outputs/rag.md" } },
		},
		{ expanded: false, isPartial: false },
		mockTheme,
		{ args: { islem: "kanit_kontrol" }, toolCallId: "3", cwd: "." } as any,
	);
	assert.ok(verdictComp.render(80).join("\n").includes("PASS WITH NOTES"));
});

test("fitBorder and KatipEditor never exceed terminal width across narrow and wide panes", () => {
	for (const width of [20, 48, 80, 120]) {
		const line = fitBorder(" ⠋ Bilimsel kaynaklar keşfediliyor... ", " ↑ 3 satır ", width, (s) => s, ["╭", "╮"]);
		assert.ok(visibleWidth(line) <= width, `width=${width} got=${visibleWidth(line)}`);
	}

	const fakeTui = { requestRender: () => undefined, terminal: { rows: 24, columns: 80 } } as any;
	const editorTheme = {
		borderColor: (s: string) => s,
		selectList: {
			selectedPrefix: (s: string) => s,
			selectedText: (s: string) => s,
			description: (s: string) => s,
			scrollInfo: (s: string) => s,
			noMatch: (s: string) => s,
		},
	};
	const fakeKeybindings = { matches: () => false } as any;
	const fakeCtx = {
		cwd: process.cwd(),
		model: { provider: "openai", id: "gpt-5" },
		ui: { theme: mockTheme },
		getContextUsage: () => ({ tokens: 1000, contextWindow: 200000, percent: 1 }),
	} as any;

	const editor = new KatipEditor(fakeTui, editorTheme, fakeKeybindings, fakeCtx);
	for (const width of [20, 48, 80, 120]) {
		const lines = editor.render(width);
		assert.ok(lines.length >= 3);
		for (const line of lines) {
			assert.ok(visibleWidth(line) <= width, `KatipEditor line exceeds width=${width}: ${visibleWidth(line)}`);
		}
	}
	editor.dispose();
});

test("createOverlayPickerComponent supports Turkish search, Focusable propagation, keyboard, and mouse", () => {
	const fakeTui = { requestRender: () => undefined, terminal: { rows: 24, columns: 80 } } as any;
	const keybindings = {
		matches: (data: string, action: string) => {
			if (action === "tui.select.up") return data === Key.up;
			if (action === "tui.select.down") return data === Key.down;
			if (action === "tui.select.confirm") return data === "\r";
			if (action === "tui.select.cancel") return data === "\x1b";
			return false;
		},
	} as any;

	let resolved: string | undefined;
	const picker = createOverlayPickerComponent(
		{
			title: "KATIP Yardım",
			items: [
				{ value: "/arastir", label: "/arastir", description: "Hızlı araştırma", category: "İş Akışları" },
				{ value: "/ciktilar", label: "/ciktilar", description: "Çıktıları listeler", category: "Proje" },
			],
		},
		fakeTui,
		mockTheme,
		keybindings,
		(val) => { resolved = val; },
	);

	picker.focused = true;
	assert.equal(picker.focused, true);

	for (const width of [46, 80, 120]) {
		for (const line of picker.render(width)) {
			assert.ok(visibleWidth(line) <= width, `overlay line exceeds width=${width}: ${visibleWidth(line)}`);
		}
	}

	// ASCII query "ciktilar" matches Turkish "/ciktilar"
	for (const ch of "cikti") picker.handleInput!(ch);
	const rendered = picker.render(80).join("\n");
	assert.ok(rendered.includes("/ciktilar"));
	assert.equal(rendered.includes("/arastir"), false);

	picker.handleInput!("\r");
	assert.equal(resolved, "/ciktilar");
});

test("builtin tool renderers use self shell, Ctrl+O hint, and fit within width", () => {
	for (const name of ["bash", "powershell", "grep", "find", "ls", "read", "edit", "write"]) {
		const renderer = resolveKatipToolRenderer(name);
		assert.ok(renderer, `missing renderer for ${name}`);
		assert.equal(renderer.renderShell, "self");
	}

	const bash = resolveKatipToolRenderer("bash")!;
	const bashCall = bash.renderCall!({ command: "grep -iE model .env" }, mockTheme, { outputPad: 1 } as any);
	const bashRes = bash.renderResult!(
		{ content: [{ type: "text", text: "line1\nline2\nexit code: 0" }], details: undefined },
		{ expanded: false, isPartial: false },
		mockTheme,
		{ args: { command: "grep -iE model .env" }, toolCallId: "b1", cwd: ".", durationMs: 120, outputPad: 1 } as any,
	);
	assert.ok(bashCall.render(80)[0]!.includes("grep -iE model"));
	assert.ok(bashRes.render(80)[0]!.includes("Ctrl+O"));
	for (const width of [36, 80, 120]) {
		for (const line of [...bashCall.render(width), ...bashRes.render(width)]) {
			assert.ok(visibleWidth(line) <= width);
		}
	}

	const edit = resolveKatipToolRenderer("edit")!;
	const editRes = edit.renderResult!(
		{ content: [{ type: "text", text: "ok" }], details: { diff: "--- a\n+++ b\n+added\n-removed" } },
		{ expanded: false, isPartial: false },
		mockTheme,
		{ args: { path: "src/index.ts" }, toolCallId: "e1", cwd: ".", outputPad: 0 } as any,
	);
	const editText = editRes.render(80).join("\n");
	assert.ok(editText.includes("+1"));
	assert.ok(editText.includes("-1"));
});

test("KatipEditor bottom border is continuous without double rail and empty editor shows placeholder", () => {
	const fakeTui = { requestRender: () => undefined, terminal: { rows: 24, columns: 80 } } as any;
	const editorTheme = {
		borderColor: (s: string) => s,
		selectList: {
			selectedPrefix: (s: string) => s,
			selectedText: (s: string) => s,
			description: (s: string) => s,
			scrollInfo: (s: string) => s,
			noMatch: (s: string) => s,
		},
	};
	const editor = new KatipEditor(fakeTui, editorTheme, { matches: () => false } as any, {
		cwd: process.cwd(),
		model: { provider: "openai", id: "gpt-5" },
		ui: { theme: mockTheme },
		getContextUsage: () => ({ tokens: 1000, contextWindow: 200000, percent: 1 }),
	} as any);

	const lines = editor.render(80);
	const bottom = lines[lines.length - 1]!;
	assert.ok(bottom.startsWith("╰─"));
	assert.equal(bottom.includes("▌"), false);
	assert.ok(lines[1]!.includes("Bir araştırma sorusu yazın"), lines[1]);
	for (const line of lines) {
		assert.ok(visibleWidth(line) <= 80);
	}
	editor.dispose();
});

test("transformKatipMarkdown formats Taslak B user card, thinking blockquote, assistant heading/divider, and cleans empty tables", () => {
	assert.equal(
		transformKatipMarkdown("sen hangi modelsin", { messageType: "user", isStreaming: false, availableWidth: 80 }),
		"**▌ Siz**  \nsen hangi modelsin",
	);
	assert.equal(
		transformKatipMarkdown("▌ zaten var", { messageType: "user", isStreaming: false, availableWidth: 80 }),
		"▌ zaten var",
	);

	assert.equal(
		transformKatipMarkdown("adım 1\nadım 2", { messageType: "assistant-thinking", isStreaming: false, availableWidth: 80 }),
		"> ✦ **Düşünme Süreci**\n>\n> adım 1\n> adım 2",
	);

	const tableInput = "|   |   |\n|---|---|\n| Sağlayıcı | magpie |\n| Model | deepseek |";
	const cleaned = transformKatipMarkdown(tableInput, { messageType: "assistant", isStreaming: false, availableWidth: 80 });
	assert.equal(cleaned, "| Sağlayıcı | magpie |\n|---|---|\n| Model | deepseek |");

	const fenced = "```md\n|   |   |\n|---|---|\n| a | b |\n```";
	assert.equal(
		transformKatipMarkdown(fenced, { messageType: "assistant", isStreaming: true, availableWidth: 80 }),
		fenced,
	);
});

test("filled tool cards apply toolSuccessBg/toolErrorBg/toolPendingBg with left rail and right-aligned duration", () => {
	const bgTokens: string[] = [];
	const spyTheme = {
		fg: (_color: string, text: string) => text,
		bg: (token: string, text: string) => {
			bgTokens.push(token);
			return text;
		},
		bold: (text: string) => text,
	} as any;

	const bash = resolveKatipToolRenderer("bash")!;
	const partial = bash.renderResult!(
		{ content: [{ type: "text", text: "" }], details: undefined },
		{ expanded: false, isPartial: true },
		spyTheme,
		{ args: {}, toolCallId: "p1", cwd: ".", outputPad: 1 } as any,
	);
	const ok = bash.renderResult!(
		{ content: [{ type: "text", text: "a\nb\nexit code: 0" }], details: undefined },
		{ expanded: false, isPartial: false },
		spyTheme,
		{ args: {}, toolCallId: "p2", cwd: ".", durationMs: 84, outputPad: 1 } as any,
	);
	const err = bash.renderResult!(
		{ content: [{ type: "text", text: "head: unknown option -- 0" }], details: undefined, isError: true },
		{ expanded: false, isPartial: false },
		spyTheme,
		{ args: {}, toolCallId: "p3", cwd: ".", durationMs: 42, isError: true, outputPad: 1 } as any,
	);

	const partialLine = partial.render(80)[0]!;
	const okLine = ok.render(80)[0]!;
	const errLine = err.render(80)[0]!;
	assert.ok(partialLine.includes("▌"));
	assert.ok(okLine.includes("▌") && okLine.includes("84 ms · Ctrl+O"));
	assert.ok(errLine.includes("▌") && errLine.includes("42 ms"));
	const uniqueTokens = bgTokens.filter((token, idx) => idx === 0 || bgTokens[idx - 1] !== token);
	assert.deepEqual(uniqueTokens, ["toolPendingBg", "toolSuccessBg", "toolErrorBg"]);
});

test("installKatipEditor hides Pi built-in working row and skips duplicate setWorkingMessage calls", () => {
	const handlers = new Map<string, Array<(event?: unknown) => void>>();
	const fakePi = {
		on(event: string, cb: (event?: unknown) => void) {
			const list = handlers.get(event) ?? [];
			list.push(cb);
			handlers.set(event, list);
		},
	} as any;

	const workingVisibleCalls: boolean[] = [];
	const workingMessageCalls: Array<string | undefined> = [];
	const fakeCtx = {
		hasUI: true,
		mode: "tui",
		ui: {
			theme: mockTheme,
			setEditorComponent: () => undefined,
			setWorkingVisible: (visible: boolean) => { workingVisibleCalls.push(visible); },
			setWorkingMessage: (msg?: string) => { workingMessageCalls.push(msg); },
			setWorkingIndicator: () => undefined,
			setHiddenThinkingLabel: () => undefined,
		},
	} as any;

	const installed = installKatipEditor(fakePi, fakeCtx);
	assert.equal(installed, true);
	installKatipWorkingIndicator(fakePi, fakeCtx, { embeddedInEditor: installed });

	assert.deepEqual(workingVisibleCalls, [false, false]);

	for (const cb of handlers.get("agent_start") ?? []) cb();
	for (const cb of handlers.get("tool_execution_start") ?? []) cb({ toolName: "bash" });
	for (const cb of handlers.get("agent_settled") ?? []) cb();
	for (const cb of handlers.get("session_shutdown") ?? []) cb();

	assert.deepEqual(workingMessageCalls, []);
});

test("reapplyBgAfterResets restores card bg after SGR resets without touching RGB 0 params", () => {
	const bgAnsi = "\x1b[48;2;35;37;53m";
	const input = "\x1b[38;2;0;128;255mblue\x1b[0m plain \x1b[49mrestored\x1b[m";
	const output = reapplyBgAfterResets(input, bgAnsi);

	assert.ok(output.includes("\x1b[38;2;0;128;255mblue"), "RGB 0 inside 38;2;0;128;255 must not trigger bg re-apply");
	assert.ok(output.includes(`\x1b[0m${bgAnsi} plain`));
	assert.ok(output.includes(`\x1b[49m${bgAnsi}restored`));
	assert.ok(output.endsWith(`\x1b[m${bgAnsi}`));
});

test("installKatipAssistantCard wraps assistant text in a filled card with left rail and clean header", () => {
	initTheme("dark");
	const bgTokens: string[] = [];
	const spyTheme = {
		fg: (_color: string, text: string) => text,
		bg: (token: string, text: string) => {
			bgTokens.push(token);
			return text;
		},
		bold: (text: string) => text,
		getBgAnsi: () => "\x1b[48;2;35;37;53m",
	} as any;

	const installed = installKatipAssistantCard({
		hasUI: true,
		mode: "tui",
		ui: { theme: spyTheme },
	} as any);
	assert.equal(installed, true);

	try {
		const mdTheme = {
			heading: (s: string) => s,
			link: (s: string) => s,
			linkUrl: (s: string) => s,
			code: (s: string) => `\x1b[33m${s}\x1b[0m`,
			codeBlock: (s: string) => s,
			codeBlockBorder: (s: string) => s,
			quote: (s: string) => s,
			quoteBorder: (s: string) => s,
			hr: (s: string) => s,
			listBullet: (s: string) => s,
			bold: (s: string) => s,
			italic: (s: string) => s,
			strikethrough: (s: string) => s,
			underline: (s: string) => s,
		} as any;

		const message = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "İç düşünme adımı" },
				{
					type: "text",
					text: "Merhaba!\n\n| Alan | Değer |\n|---|---|\n| Model | `deepseek` |\n\n```ts\nconst x = 1;\n```",
				},
			],
			stopReason: "stop",
		} as any;

		const comp = new AssistantMessageComponent(message, false, mdTheme, "Düşünme...", 1);
		const children = (comp as any).contentContainer.children as unknown[];
		assert.ok(children.some((c) => c instanceof MouseRegion), "thinking block must remain a MouseRegion");

		const rendered = comp.render(80);
		const joined = rendered.join("\n");
		assert.ok(joined.includes("▌ ◆ KATIP"), "assistant card header should include left rail and ◆ KATIP");
		assert.equal(joined.includes("### ◆ KATIP"), false, "literal ### hashes must not appear");
		assert.ok(joined.includes("const x = 1;"));
		assert.ok(bgTokens.includes("customMessageBg"));

		for (const width of [40, 80, 120]) {
			for (const line of comp.render(width)) {
				assert.ok(visibleWidth(line) <= width, `assistant card line exceeds width=${width}: ${visibleWidth(line)}`);
			}
		}

		bgTokens.length = 0;
		comp.updateContent(message, true);
		const streamingJoined = comp.render(80).join("\n");
		assert.ok(streamingJoined.includes("yazılıyor…"), "streaming card should show yazılıyor… indicator");
	} finally {
		uninstallKatipAssistantCard();
	}
});

test("web_search and fetch_content render Taslak B filled cards for call, partial, success, expanded, and error", () => {
	const bgTokens: string[] = [];
	const spyTheme = {
		fg: (_color: string, text: string) => text,
		bg: (token: string, text: string) => {
			bgTokens.push(token);
			return text;
		},
		bold: (text: string) => text,
		getBgAnsi: () => "",
	} as any;

	const webSearch = resolveKatipToolRenderer("web_search")!;
	assert.equal(webSearch.renderShell, "self");

	const singleCall = webSearch.renderCall!({ query: "RAG hallucinations", provider: "exa" }, spyTheme, { outputPad: 1 } as any);
	const singleCallOut = singleCall.render(80).join("\n");
	assert.ok(singleCallOut.includes("▌ Web Arama"));
	assert.ok(singleCallOut.includes("RAG hallucinations"));
	assert.ok(singleCallOut.includes("(exa)"));

	const multiCall = webSearch.renderCall!({ queries: ["q1", "q2", "q3"] }, spyTheme, { outputPad: 1 } as any);
	assert.ok(multiCall.render(80).join("\n").includes("3 sorgu"));

	const partial = webSearch.renderResult!(
		{ content: [{ type: "text", text: "" }], details: { progress: 0.4, currentQuery: "q1" } },
		{ expanded: false, isPartial: true },
		spyTheme,
		{ args: {}, toolCallId: "ws1", cwd: ".", outputPad: 1 } as any,
	);
	assert.ok(partial.render(80).join("\n").includes("████░░░░░░"));

	const curatorPartial = webSearch.renderResult!(
		{ content: [{ type: "text", text: "" }], details: { phase: "curator-fallback", curatorUrl: "http://127.0.0.1:4321" } },
		{ expanded: false, isPartial: true },
		spyTheme,
		{ args: {}, toolCallId: "ws2", cwd: ".", outputPad: 1 } as any,
	);
	assert.ok(curatorPartial.render(80).join("\n").includes("http://127.0.0.1:4321"));

	const searchRes = webSearch.renderResult!(
		{
			content: [{ type: "text", text: "Provider: exa\nResult 1\nResult 2" }],
			details: {
				queryCount: 2,
				successfulQueries: 2,
				totalResults: 5,
				fetchId: "f123",
				curatedQueries: [{ query: "q1", provider: "exa", sources: [{ title: "Frontiers 2026", url: "https://frontiersin.org/a" }] }],
			},
		},
		{ expanded: false, isPartial: false },
		spyTheme,
		{ args: {}, toolCallId: "ws3", cwd: ".", durationMs: 850, outputPad: 1 } as any,
	);
	const searchOut = searchRes.render(80).join("\n");
	assert.ok(searchOut.includes("2/2 sorgu · 5 kaynak"));
	assert.ok(searchOut.includes("exa"));
	assert.ok(searchOut.includes("850 ms · Ctrl+O"));

	const searchErr = webSearch.renderResult!(
		{ content: [{ type: "text", text: "timeout" }], details: { error: "Search failed" }, isError: true },
		{ expanded: false, isPartial: false },
		spyTheme,
		{ args: {}, toolCallId: "ws4", cwd: ".", durationMs: 300, isError: true, outputPad: 1 } as any,
	);
	assert.ok(searchErr.render(80).join("\n").includes("✗ Search failed"));

	const fetchTool = resolveKatipToolRenderer("fetch_content")!;
	assert.equal(fetchTool.renderShell, "self");

	const singleFetch = fetchTool.renderResult!(
		{
			content: [{ type: "text", text: "## Abstract\nSample body" }],
			details: { urlCount: 1, title: "Dietary sodium hyaluronate", totalChars: 105471, truncated: true },
		},
		{ expanded: false, isPartial: false },
		spyTheme,
		{ args: { url: "https://frontiersin.org/a" }, toolCallId: "fc1", cwd: ".", durationMs: 1200, outputPad: 1 } as any,
	);
	const singleFetchOut = singleFetch.render(80).join("\n");
	assert.ok(singleFetchOut.includes("✓ Dietary sodium hyaluronate"));
	assert.ok(singleFetchOut.includes("105471 karakter"));
	assert.ok(singleFetchOut.includes("[kırpıldı]"));

	const multiFetch = fetchTool.renderResult!(
		{
			content: [{ type: "text", text: "stored" }],
			details: { urlCount: 3, successful: 1 },
		},
		{ expanded: false, isPartial: false },
		spyTheme,
		{ args: { urls: ["https://a.org", "https://b.org", "https://c.org"] }, toolCallId: "fc2", cwd: ".", durationMs: 400, outputPad: 1 } as any,
	);
	assert.ok(multiFetch.render(80).join("\n").includes("✓ 1/3 URL"));

	const failedMultiFetch = fetchTool.renderResult!(
		{
			content: [{ type: "text", text: "all failed" }],
			details: { urlCount: 3, successful: 0 },
		},
		{ expanded: false, isPartial: false },
		spyTheme,
		{ args: { urls: ["https://a.org", "https://b.org", "https://c.org"] }, toolCallId: "fc3", cwd: ".", durationMs: 400, outputPad: 1 } as any,
	);
	assert.ok(failedMultiFetch.render(80).join("\n").includes("✗ 0/3 URL"));
	assert.ok(bgTokens.includes("toolErrorBg"));
});

test("web/doc renderers and registerKatipToolRenderers wrap upstream tools and fit within width", () => {
	const spyTheme = {
		fg: (_color: string, text: string) => text,
		bg: (_token: string, text: string) => text,
		bold: (text: string) => text,
		getBgAnsi: () => "",
	} as any;

	for (const name of ["get_search_content", "source_check", "web_enable", "document_parse", "document_search", "document_screenshot"]) {
		const renderer = resolveKatipToolRenderer(name);
		assert.ok(renderer, `missing renderer for ${name}`);
		assert.equal(renderer.renderShell, "self");
		const callComp = renderer.renderCall!({ path: "paper.pdf", phrase: "attention", claim: "claim", query: "q" }, spyTheme, { outputPad: 1 } as any);
		const resComp = renderer.renderResult!(
			{ content: [{ type: "text", text: "ok line" }], details: { pageCount: 4, hits: [{ page: 2, snippet: "hit" }], screenshots: [{ path: "p1.png" }] } },
			{ expanded: true, isPartial: false },
			spyTheme,
			{ args: {}, toolCallId: name, cwd: ".", durationMs: 55, outputPad: 1 } as any,
		);
		for (const width of [40, 80, 120]) {
			for (const line of [...callComp.render(width), ...resComp.render(width)]) {
				assert.ok(line.includes("▌"), `${name} line missing rail at width=${width}`);
				assert.ok(visibleWidth(line) <= width, `${name} line exceeds width=${width}: ${visibleWidth(line)}`);
			}
		}
	}

	let resolver: ((toolName: string, next: () => any) => any) | undefined;
	registerKatipToolRenderers({
		registerToolRenderer(fn: (toolName: string, next: () => any) => any) {
			resolver = fn;
		},
	} as any);
	assert.ok(resolver);

	const overridden = resolver!("web_search", () => ({ renderShell: "default" }));
	assert.equal(overridden.renderShell, "self");

	const wrapped = resolver!("custom_wrapped_tool", () => ({
		renderCall: () => new Text("custom run", 0, 0),
		renderResult: () => new Text("custom running", 0, 0),
	}));
	assert.equal(wrapped.renderShell, "self");
	const wrappedCall = wrapped.renderCall!({}, spyTheme, { outputPad: 1 } as any).render(80).join("\n");
	const wrappedRes = wrapped.renderResult!({ content: [] }, { expanded: false, isPartial: false }, spyTheme, { durationMs: 90, outputPad: 1 } as any).render(80).join("\n");
	assert.ok(wrappedCall.includes("▌ custom run"));
	assert.ok(wrappedRes.includes("▌ custom running"));
	assert.ok(wrappedRes.includes("90 ms"));

	const selfUpstream = { renderShell: "self", renderCall: () => new Text("native", 0, 0) };
	assert.equal(resolver!("custom_self_tool", () => selfUpstream), selfUpstream);
});

test("upgraded collapsed cards show rich previews, source feedback, and fit widths 40, 80, 120", () => {
	const assertFitsWidths = (comp: { render(width: number): string[] }, label: string) => {
		for (const width of [40, 80, 120]) {
			const lines = comp.render(width);
			assert.ok(lines.length >= 1, `${label} should render at least 1 line at width=${width}`);
			for (const line of lines) {
				assert.ok(visibleWidth(line) <= width, `${label} exceeds width=${width}: ${visibleWidth(line)} -> ${line}`);
			}
		}
	};

	// 1. katip_kesif_yurut collapsed preview: source chips, empty/blocked/error explanations, inventoryPath
	const discovery = resolveKatipToolRenderer("katip_kesif_yurut")!;
	const discoveryComp = discovery.renderResult!(
		{
			content: [{ type: "text", text: "ok" }],
			details: {
				uniqueCount: 18,
				duplicates: 4,
				rawCount: 22,
				inventoryPath: "outputs/.drafts/rag-inventory.json",
				channelStats: [
					{ channel: "openalex", status: "ok", returned: 12 },
					{ channel: "arxiv", status: "ok", returned: 6 },
					{ channel: "crossref", status: "empty", returned: 0 },
					{ channel: "semanticscholar", status: "blocked", detail: "429 rate limit" },
					{ channel: "pubmed", status: "error", detail: "timeout 10s" },
				],
			},
		},
		{ expanded: false, isPartial: false },
		mockTheme,
		{ args: {}, toolCallId: "d1", cwd: ".", durationMs: 920 } as any,
	);
	const discoveryOut = discoveryComp.render(80).join("\n");
	assert.ok(discoveryOut.includes("openalex(12)"));
	assert.ok(discoveryOut.includes("sonuç dönmedi"));
	assert.ok(discoveryOut.includes("erişim engeli"));
	assert.ok(discoveryOut.includes("kaynak hatası"));
	assert.ok(discoveryOut.includes("outputs/.drafts/rag-inventory.json"));
	assertFitsWidths(discoveryComp, "katip_kesif_yurut");

	// 2. katip_science_database_search collapsed preview: top 3 titles + [GERİ ÇEKİLMİŞ], and 0-result explanation
	const scienceDb = resolveKatipToolRenderer("katip_science_database_search")!;
	const scienceComp = scienceDb.renderResult!(
		{
			content: [{ type: "text", text: "ok" }],
			details: {
				source: "openalex",
				returned: 4,
				totalCount: 40,
				results: [
					{ title: "Alpha Paper on Retrieval", year: 2024 },
					{ title: "Beta Paper Retracted", year: 2023, isRetracted: true },
					{ title: "Gamma Paper on Grounding", year: 2025 },
					{ title: "Delta Paper Hidden In Preview", year: 2022 },
				],
			},
		},
		{ expanded: false, isPartial: false },
		mockTheme,
		{ args: { source: "openalex" }, toolCallId: "s1", cwd: ".", durationMs: 310 } as any,
	);
	const scienceOut = scienceComp.render(120).join("\n");
	assert.ok(scienceOut.includes("Alpha Paper on Retrieval"));
	assert.ok(scienceOut.includes("Beta Paper Retracted"));
	assert.ok(scienceOut.includes("Gamma Paper on Grounding"));
	assert.equal(scienceOut.includes("Delta Paper Hidden In Preview"), false);
	assert.ok(scienceOut.includes("[GERİ ÇEKİLMİŞ]"));
	assertFitsWidths(scienceComp, "katip_science_database_search(results)");

	const scienceEmptyComp = scienceDb.renderResult!(
		{
			content: [{ type: "text", text: "empty" }],
			details: {
				source: "crossref",
				returned: 0,
				results: [],
				warning: "Dar tarih aralığı nedeniyle kayıt eşleşmedi",
			},
		},
		{ expanded: false, isPartial: false },
		mockTheme,
		{ args: { source: "crossref" }, toolCallId: "s2", cwd: ".", durationMs: 180 } as any,
	);
	const scienceEmptyOut = scienceEmptyComp.render(80).join("\n");
	assert.ok(scienceEmptyOut.includes("eşleşen kayıt döndürmedi"));
	assert.ok(scienceEmptyOut.includes("Dar tarih aralığı"));
	assertFitsWidths(scienceEmptyComp, "katip_science_database_search(empty)");

	// 3. web_search collapsed preview: top sources (title · domain), query/provider feedback, 0-result explanation
	const webSearch = resolveKatipToolRenderer("web_search")!;
	const webResComp = webSearch.renderResult!(
		{
			content: [{ type: "text", text: "Provider: exa\n---\nFallback line" }],
			details: {
				queryCount: 2,
				successfulQueries: 1,
				totalResults: 3,
				curatedQueries: [
					{
						query: "rag eval",
						provider: "exa",
						sources: [
							{ title: "RAG Survey 2026", url: "https://arxiv.org/abs/2601.0001" },
							{ title: "Benchmarks Guide", url: "https://huggingface.co/blog/rag" },
						],
					},
					{
						query: "obscure query",
						provider: "tavily",
						error: "rate limited",
						sources: [],
					},
				],
			},
		},
		{ expanded: false, isPartial: false },
		mockTheme,
		{ args: {}, toolCallId: "w1", cwd: ".", durationMs: 540, outputPad: 1 } as any,
	);
	const webResOut = webResComp.render(120).join("\n");
	assert.ok(webResOut.includes("RAG Survey 2026 · arxiv.org"));
	assert.ok(webResOut.includes("Benchmarks Guide · huggingface.co"));
	assert.ok(webResOut.includes("obscure query"));
	assert.ok(webResOut.includes("rate limited"));
	assertFitsWidths(webResComp, "web_search(results)");

	const webEmptyComp = webSearch.renderResult!(
		{
			content: [{ type: "text", text: "Provider: exa\nNo results" }],
			details: { queryCount: 1, successfulQueries: 1, totalResults: 0 },
		},
		{ expanded: false, isPartial: false },
		mockTheme,
		{ args: { provider: "exa" }, toolCallId: "w2", cwd: ".", durationMs: 210, outputPad: 1 } as any,
	);
	const webEmptyOut = webEmptyComp.render(80).join("\n");
	assert.ok(webEmptyOut.includes("eşleşen kaynak döndürmedi"));
	assertFitsWidths(webEmptyComp, "web_search(empty)");

	// 4. fetch_content collapsed preview: single-URL excerpt lines + multi-URL partial failure explanation
	const fetchTool = resolveKatipToolRenderer("fetch_content")!;
	const singleFetchComp = fetchTool.renderResult!(
		{
			content: [{ type: "text", text: "```md\n---\nFirst meaningful excerpt line\nSecond meaningful excerpt line" }],
			details: { urlCount: 1, title: "Attention Is All You Need", totalChars: 4200 },
		},
		{ expanded: false, isPartial: false },
		mockTheme,
		{ args: { url: "https://arxiv.org/abs/1706.03762" }, toolCallId: "f1", cwd: ".", durationMs: 410, outputPad: 1 } as any,
	);
	const singleFetchOut = singleFetchComp.render(120).join("\n");
	assert.ok(singleFetchOut.includes("arxiv.org/abs/1706.03762"));
	assert.ok(singleFetchOut.includes("First meaningful excerpt line"));
	assert.ok(singleFetchOut.includes("Second meaningful excerpt line"));
	assertFitsWidths(singleFetchComp, "fetch_content(single)");

	const multiFetchComp = fetchTool.renderResult!(
		{
			content: [{ type: "text", text: "partial" }],
			details: { urlCount: 3, successful: 1 },
		},
		{ expanded: false, isPartial: false },
		mockTheme,
		{ args: { urls: ["https://a.org/1", "https://b.org/2", "https://c.org/3"] }, toolCallId: "f2", cwd: ".", durationMs: 620, outputPad: 1 } as any,
	);
	const multiFetchOut = multiFetchComp.render(120).join("\n");
	assert.ok(multiFetchOut.includes("1/3 URL"));
	assert.ok(multiFetchOut.includes("2/3 bağlantıdan içerik alınamadı"));
	assertFitsWidths(multiFetchComp, "fetch_content(multi-partial)");

	// 5. Built-ins (read, grep, bash, edit) collapsed 2-3 line default previews
	const readComp = resolveKatipToolRenderer("read")!.renderResult!(
		{ content: [{ type: "text", text: "import { x } from './x';\nexport const y = 42;\nreturn y;\n// line 4" }], details: undefined },
		{ expanded: false, isPartial: false },
		mockTheme,
		{ args: { path: "src/app.ts" }, toolCallId: "b_read", cwd: ".", durationMs: 15, outputPad: 1 } as any,
	);
	const readOut = readComp.render(80).join("\n");
	assert.ok(readOut.includes("import { x } from './x';"));
	assert.ok(readOut.includes("export const y = 42;"));
	assertFitsWidths(readComp, "read");

	const grepComp = resolveKatipToolRenderer("grep")!.renderResult!(
		{ content: [{ type: "text", text: "src/a.ts:10: match one\nsrc/b.ts:22: match two\nsrc/c.ts:33: match three" }], details: undefined },
		{ expanded: false, isPartial: false },
		mockTheme,
		{ args: { pattern: "match" }, toolCallId: "b_grep", cwd: ".", durationMs: 25, outputPad: 1 } as any,
	);
	const grepOut = grepComp.render(80).join("\n");
	assert.ok(grepOut.includes("src/a.ts:10: match one"));
	assert.ok(grepOut.includes("src/b.ts:22: match two"));
	assertFitsWidths(grepComp, "grep");

	const bashComp = resolveKatipToolRenderer("bash")!.renderResult!(
		{ content: [{ type: "text", text: "stdout line 1\nstdout line 2\nexit code: 0" }], details: undefined },
		{ expanded: false, isPartial: false },
		mockTheme,
		{ args: { command: "echo test" }, toolCallId: "b_bash", cwd: ".", durationMs: 35, outputPad: 1 } as any,
	);
	const bashOut = bashComp.render(80).join("\n");
	assert.ok(bashOut.includes("stdout line 1"));
	assert.ok(bashOut.includes("stdout line 2"));
	assertFitsWidths(bashComp, "bash");

	const editComp = resolveKatipToolRenderer("edit")!.renderResult!(
		{ content: [{ type: "text", text: "ok" }], details: { diff: "--- a/f.ts\n+++ b/f.ts\n+const addedLine = 1;\n+const secondAdded = 2;\n-const removedLine = 0;" } },
		{ expanded: false, isPartial: false },
		mockTheme,
		{ args: { path: "f.ts" }, toolCallId: "b_edit", cwd: ".", durationMs: 20, outputPad: 1 } as any,
	);
	const editOut = editComp.render(80).join("\n");
	assert.ok(editOut.includes("+const addedLine = 1;"));
	assert.ok(editOut.includes("+const secondAdded = 2;"));
	assertFitsWidths(editComp, "edit");
});

test("collectResearchRunItems and createResearchInspectorComponent handle healthy/corrupt runs, widths, and keys", () => {
	const dir = mkdtempSync(join(tmpdir(), "katip-inspector-"));
	try {
		const plansDir = join(dir, "outputs", ".plans");
		mkdirSync(plansDir, { recursive: true });
		writeFileSync(
			join(plansDir, "alpha-rag.state.json"),
			JSON.stringify({
				slug: "alpha-rag",
				workflow: "derinarastir",
				mode: "fast",
				status: "running",
				stage: "evidence",
				next: "verify",
				activeAttempt: 1,
				revision: 0,
				completed: ["discover"],
			}),
		);
		writeFileSync(
			join(plansDir, "beta-eval.state.json"),
			JSON.stringify({
				slug: "beta-eval",
				workflow: "literatur",
				mode: "deep",
				status: "completed",
				stage: "deliver",
				next: "done",
				activeAttempt: 1,
				revision: 1,
				completed: ["discover", "draft", "verify"],
			}),
		);
		writeFileSync(join(plansDir, "corrupt-run.state.json"), "{broken json");

		const items = collectResearchRunItems(dir);
		assert.equal(items.length, 3);
		const corruptItem = items.find((i) => i.slug === "corrupt-run");
		assert.ok(corruptItem?.corrupt);
		assert.equal(corruptItem?.status, "corrupt");

		let renderCount = 0;
		const results: Array<string | undefined> = [];
		const comp = createResearchInspectorComponent(
			items,
			{ requestRender: () => { renderCount += 1; } } as any,
			mockTheme,
			{ matches: () => false } as any,
			(res) => { results.push(res); },
		);

		for (const width of [46, 80, 120]) {
			const lines = comp.render(width);
			assert.ok(lines.length >= 3, `expected inspector lines at width=${width}`);
			for (const line of lines) {
				assert.ok(visibleWidth(line) <= width, `inspector line exceeds width=${width}: ${visibleWidth(line)}`);
			}
		}

		// Navigate down -> Enter selects 2nd item, then navigate up -> Enter selects 1st item, Esc closes
		comp.handleInput!("\x1b[B");
		assert.ok(renderCount >= 1);
		comp.handleInput!("\r");
		assert.equal(results[0], items[1]!.slug);

		comp.handleInput!("\x1b[A");
		comp.handleInput!("\r");
		assert.equal(results[1], items[0]!.slug);

		comp.handleInput!("\x1b");
		assert.equal(results[2], undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("resolveKatipToolRenderer('document_screenshot') shows metadata, imageFallback, and Kitty inline graphics", () => {
	const PNG_1X1_BASE64 =
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
	const renderer = resolveKatipToolRenderer("document_screenshot")!;
	assert.ok(renderer);
	assert.equal(renderer.renderShell, "self");

	const result = {
		content: [{ type: "image", data: PNG_1X1_BASE64, mimeType: "image/png" }],
		details: {
			screenshots: [{ outputPath: "outputs/shot-p2.png", pageNum: 2, bytes: 145408 }],
		},
	};

	const fallbackComp = renderer.renderResult!(
		result as any,
		{ expanded: false, isPartial: false },
		mockTheme,
		{ args: {}, toolCallId: "ds1", cwd: ".", durationMs: 42, showImages: false, outputPad: 1 } as any,
	);
	const fallbackOut = fallbackComp.render(100).join("\n");
	assert.ok(fallbackOut.includes("outputs/shot-p2.png"));
	assert.ok(fallbackOut.includes("Sayfa 2"));
	assert.ok(fallbackOut.includes("142 KB"));
	assert.ok(fallbackOut.includes("image/png"));
	assert.equal(fallbackOut.includes("\x1b_G"), false);

	const prevTerm = process.env.TERM;
	try {
		process.env.TERM = "xterm-kitty";
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
		const kittyComp = renderer.renderResult!(
			result as any,
			{ expanded: false, isPartial: false },
			mockTheme,
			{ args: {}, toolCallId: "ds2", cwd: ".", durationMs: 42, showImages: true, outputPad: 1 } as any,
		);
		const kittyOut = kittyComp.render(100).join("\n");
		assert.ok(kittyOut.includes("outputs/shot-p2.png"));
		assert.ok(kittyOut.includes("\x1b_G"), "expected Kitty graphics escape sequence");
	} finally {
		if (prevTerm === undefined) delete process.env.TERM;
		else process.env.TERM = prevTerm;
		resetCapabilitiesCache();
	}
});

test("transformKatipMarkdown renders inline and block LaTeX while preserving code, currency, and unsupported macros", () => {
	const sample = [
		"Satır içi formül: $x^2 + y_i$",
		"",
		"$$\\sum_{i=1}^n x_i$$",
		"",
		"Satır içi kod `$x^2$` korunur.",
		"",
		"```",
		"$x^2 + y_i$",
		"```",
		"",
		"Bütçe: $100 ile $200 arası.",
		"",
		"Bilinmeyen makro: $\\unknownkatipmacro{x}$",
	].join("\n");

	const out = transformKatipMarkdown(sample, { messageType: "assistant", isStreaming: false, availableWidth: 80 });
	assert.ok(out.includes("x²"), `expected inline LaTeX unicode in: ${out}`);
	assert.equal(out.includes("$x^2 + y_i$\n"), true, "fenced code block should keep raw $x^2 + y_i$");
	assert.ok(out.includes("`$x^2$`"), "inline code should keep raw `$x^2$`");
	assert.ok(out.includes("$100 ile $200 arası"), "currency should be preserved");
	assert.ok(out.includes("$\\unknownkatipmacro{x}$"), "unsupported macro should keep raw text");
	assert.ok(out.includes("∑"), `expected block LaTeX summation symbol in: ${out}`);
});

test("resolveKatipToolRenderer('subagent') renders single, parallel, chain, streaming, completed, and error cards within width", () => {
	const sub = resolveKatipToolRenderer("subagent")!;
	assert.ok(sub);
	assert.equal(sub.renderShell, "self");

	const assertFits = (comp: { render(w: number): string[] }, label: string) => {
		for (const width of [36, 80, 120]) {
			const lines = comp.render(width);
			assert.ok(lines.length >= 1, `${label} should render lines at width=${width}`);
			for (const line of lines) {
				assert.ok(visibleWidth(line) <= width, `${label} exceeds width=${width}: ${visibleWidth(line)}`);
			}
		}
	};

	const singleCall = sub.renderCall!({ agent: "researcher", task: "Literatürü tara" }, mockTheme, { outputPad: 1 } as any);
	assert.ok(singleCall.render(80).join("\n").includes("Araştırmacı (researcher)"));
	assertFits(singleCall, "subagent.singleCall");

	const parallelCall = sub.renderCall!(
		{ tasks: [{ agent: "researcher", task: "A" }, { agent: "verifier", task: "B" }] },
		mockTheme,
		{ outputPad: 1 } as any,
	);
	assertFits(parallelCall, "subagent.parallelCall");

	const chainCall = sub.renderCall!(
		{ chain: [{ agent: "researcher", task: "A" }, { agent: "reviewer", task: "B" }] },
		mockTheme,
		{ outputPad: 1 } as any,
	);
	assertFits(chainCall, "subagent.chainCall");

	const partialRes = sub.renderResult!(
		{
			content: [{ type: "text", text: "" }],
			details: {
				workflowChildren: {
					children: [
						{
							agent: "researcher",
							state: "running",
							activity: { currentTool: "web_search", turnCount: 2, durationMs: 1500 },
						},
					],
				},
			},
		},
		{ expanded: false, isPartial: true },
		mockTheme,
		{ args: {}, toolCallId: "sub1", cwd: ".", outputPad: 1 } as any,
	);
	const partialOut = partialRes.render(80).join("\n");
	assert.ok(partialOut.includes("web_search") || partialOut.includes("çalışıyor"));
	assertFits(partialRes, "subagent.partial");

	const completedRes = sub.renderResult!(
		{
			content: [{ type: "text", text: "Tamamlandı" }],
			details: {
				results: [{ agent: "researcher", exitCode: 0, task: "Tara", durationMs: 820 }],
			},
		},
		{ expanded: true, isPartial: false },
		mockTheme,
		{ args: {}, toolCallId: "sub2", cwd: ".", durationMs: 820, outputPad: 1 } as any,
	);
	assert.ok(completedRes.render(80).join("\n").includes("tamamlandı"));
	assertFits(completedRes, "subagent.completed");

	const errorRes = sub.renderResult!(
		{
			content: [{ type: "text", text: "Hata" }],
			details: {
				results: [{ agent: "verifier", exitCode: 1, error: "Doğrulama başarısız" }],
			},
		},
		{ expanded: false, isPartial: false },
		mockTheme,
		{ args: {}, toolCallId: "sub3", cwd: ".", durationMs: 120, outputPad: 1 } as any,
	);
	assert.ok(errorRes.render(80).join("\n").includes("Doğrulama başarısız"));
	assertFits(errorRes, "subagent.error");
});
