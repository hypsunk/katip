import assert from "node:assert/strict";
import test from "node:test";

import { visibleWidth } from "@earendil-works/pi-tui";

import { installKatipEditor, KatipEditor } from "../extensions/research-tools/ui/editor.js";

const mockTheme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as any;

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

function createEditor() {
	const fakeTui = { requestRender: () => undefined, terminal: { rows: 24, columns: 80 } } as any;
	const fakeKeybindings = { matches: () => false } as any;
	const fakeCtx = {
		cwd: process.cwd(),
		hasUI: true,
		mode: "tui",
		model: { provider: "openai", id: "gpt-5" },
		ui: { theme: mockTheme },
		getContextUsage: () => ({ tokens: 1000, contextWindow: 200000, percent: 1 }),
	} as any;
	return new KatipEditor(fakeTui, editorTheme, fakeKeybindings, fakeCtx);
}

test("KatipEditor shows live command hints and warnings in top border without exceeding width", () => {
	const editor = createEditor();
	const widths = [20, 48, 80, 120] as const;

	// Empty -> KATIP
	for (const width of widths) {
		const lines = editor.render(width);
		assert.ok(lines.length >= 3);
		for (const line of lines) {
			assert.ok(visibleWidth(line) <= width, `empty width=${width} got=${visibleWidth(line)}`);
		}
		if (width >= 28) {
			assert.ok(lines[0]!.includes("KATIP"), `expected KATIP at width=${width}`);
		}
	}

	// /literatur -> live hint
	editor.setText("/literatur");
	for (const width of widths) {
		const lines = editor.render(width);
		for (const line of lines) {
			assert.ok(visibleWidth(line) <= width, `/literatur width=${width} got=${visibleWidth(line)}`);
		}
		if (width >= 48) {
			assert.ok(lines[0]!.includes("/literatur"), `expected /literatur at width=${width}`);
			assert.equal(lines[0]!.includes("KATIP"), false);
		}
	}

	// /literatur konu kip:yanlis -> warning
	editor.setText("/literatur konu kip:yanlis");
	for (const width of widths) {
		const lines = editor.render(width);
		for (const line of lines) {
			assert.ok(visibleWidth(line) <= width, `warning width=${width} got=${visibleWidth(line)}`);
		}
		if (width >= 48) {
			assert.ok(lines[0]!.includes("⚠"), `expected warning icon at width=${width}`);
		}
	}

	// /ozetle -> live hint
	editor.setText("/ozetle");
	for (const width of widths) {
		const lines = editor.render(width);
		for (const line of lines) {
			assert.ok(visibleWidth(line) <= width, `/ozetle width=${width} got=${visibleWidth(line)}`);
		}
		if (width >= 48) {
			assert.ok(lines[0]!.includes("/ozetle"), `expected /ozetle at width=${width}`);
		}
	}

	// Normal text -> KATIP
	editor.setText("normal metin");
	for (const width of widths) {
		const lines = editor.render(width);
		for (const line of lines) {
			assert.ok(visibleWidth(line) <= width, `normal width=${width} got=${visibleWidth(line)}`);
		}
		if (width >= 28) {
			assert.ok(lines[0]!.includes("KATIP"), `expected KATIP for normal text at width=${width}`);
		}
	}

	editor.dispose();
});

test("KatipEditor prioritizes working spinner over live command hint when agent is active", () => {
	const handlers = new Map<string, Array<(event?: any) => void>>();
	let factory: ((tui: any, theme: any, kb: any) => KatipEditor) | undefined;

	const fakePi = {
		on: (name: string, fn: (event?: any) => void) => {
			const list = handlers.get(name) ?? [];
			list.push(fn);
			handlers.set(name, list);
		},
	} as any;

	const fakeTui = { requestRender: () => undefined, terminal: { rows: 24, columns: 80 } } as any;
	const fakeCtx = {
		cwd: process.cwd(),
		hasUI: true,
		mode: "tui",
		model: { provider: "openai", id: "gpt-5" },
		ui: {
			theme: mockTheme,
			setEditorComponent: (fn: (tui: any, theme: any, kb: any) => KatipEditor) => {
				factory = fn;
			},
			setWorkingVisible: () => undefined,
			setWorkingMessage: () => undefined,
		},
		getContextUsage: () => ({ tokens: 1000, contextWindow: 200000, percent: 1 }),
	} as any;

	assert.equal(installKatipEditor(fakePi, fakeCtx), true);
	assert.ok(factory);
	const editor = factory!(fakeTui, editorTheme, { matches: () => false } as any);
	editor.setText("/literatur");

	// Trigger agent_start -> spinner should override /literatur hint
	for (const fn of handlers.get("agent_start") ?? []) fn();
	for (const width of [20, 48, 80, 120]) {
		const lines = editor.render(width);
		for (const line of lines) {
			assert.ok(visibleWidth(line) <= width, `working width=${width} got=${visibleWidth(line)}`);
		}
		if (width >= 48) {
			assert.ok(lines[0]!.includes("Yanıt hazırlanıyor..."));
			assert.equal(lines[0]!.includes("/literatur"), false);
		}
	}

	// Trigger agent_settled -> /literatur hint returns
	for (const fn of handlers.get("agent_settled") ?? []) fn();
	assert.ok(editor.render(80)[0]!.includes("/literatur"));

	for (const fn of handlers.get("session_shutdown") ?? []) fn();
	editor.dispose();
});

test("KatipEditor renders bordered popup window above editor for /literatur and auto-triggers autocomplete on space", async () => {
	const editor = createEditor();
	const mockProvider = {
		getSuggestions: async (lines: string[], cursorLine: number, cursorCol: number) => {
			const before = (lines[cursorLine] ?? "").slice(0, cursorCol);
			if (before === "/literatur ") {
				return {
					prefix: "",
					items: [
						{ value: "kip:konu", label: "kip:konu", description: "Alan haritası" },
						{ value: "kip:hizli", label: "kip:hizli", description: "Hızlı tarama" },
						{ value: "kip:kapsam", label: "kip:kapsam", description: "Kapsam taraması" },
					],
				};
			}
			return null;
		},
		applyCompletion: (lines: string[], cursorLine: number, cursorCol: number, item: { value: string }, prefix: string) => {
			const line = lines[cursorLine] ?? "";
			const nextLine = line.slice(0, cursorCol - prefix.length) + item.value + " " + line.slice(cursorCol);
			const nextLines = [...lines];
			nextLines[cursorLine] = nextLine;
			return { lines: nextLines, cursorLine, cursorCol: cursorCol - prefix.length + item.value.length + 1 };
		},
	};
	editor.setAutocompleteProvider(mockProvider);

	// Static guide popup renders above editor even before space is pressed
	editor.setText("/literatur");
	const staticLines = editor.render(90);
	assert.ok(staticLines.length > 5, `expected bordered guide popup above editor, got ${staticLines.length} lines`);
	assert.ok(staticLines[0]!.includes("◆ /literatur"));
	assert.ok(staticLines.some((l) => l.includes("kip:hizli")));
	assert.ok(staticLines.some((l) => l.includes("kip:kapsam")));
	for (const line of staticLines) {
		assert.ok(visibleWidth(line) <= 90, `static popup overflow: ${visibleWidth(line)}`);
	}

	// Typing a space triggers real interactive autocomplete popup above the editor
	editor.handleInput(" ");
	await new Promise((resolve) => setTimeout(resolve, 25));
	assert.equal(editor.isShowingAutocomplete(), true, "typing space after /literatur should open autocomplete");
	const popupLines = editor.render(90);
	assert.ok(popupLines[0]!.includes("◆ /literatur"), `expected popup header on line 0, got: ${popupLines[0]}`);
	assert.ok(popupLines.some((l) => l.includes("kip:hizli")));
	// Popup is ABOVE the editor, so bottom border is the last line (no raw dangling lines below)
	assert.ok(popupLines[popupLines.length - 1]!.startsWith("╰"), `expected editor bottom border last, got: ${popupLines[popupLines.length - 1]}`);
	for (const line of popupLines) {
		assert.ok(visibleWidth(line) <= 90, `interactive popup overflow: ${visibleWidth(line)}`);
	}

	// Esc dismisses guide popup cleanly
	editor.setText("/literatur");
	editor.handleInput("\x1b");
	const afterEsc = editor.render(90);
	assert.equal(afterEsc.length, 3, "Esc should dismiss static guide popup");

	editor.dispose();
});
