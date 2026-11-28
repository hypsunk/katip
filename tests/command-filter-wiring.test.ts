import assert from "node:assert/strict";
import test from "node:test";

import researchTools from "../extensions/research-tools.js";
import { hiddenCommandNames } from "../extensions/research-tools/ui/command-filter.js";

type Item = { value: string; label: string };

type SessionHandler = (event: unknown, ctx: unknown) => Promise<void>;

// The entrypoint registers tools, commands, and events, so the fake absorbs any
// registration call and keeps only what this test inspects. Several modules
// subscribe to session_start, so every handler for one event is collected.
function createPi() {
	const handlers = new Map<string, SessionHandler[]>();
	const pi = new Proxy(
		{},
		{
			get: (_target, property) => {
				if (property === "on") {
					return (event: string, handler: (event: unknown, ctx: unknown) => Promise<void>) => {
						handlers.set(event, [...(handlers.get(event) ?? []), handler]);
						return () => {};
					};
				}
				if (property === "getCommands" || property === "getAllTools") return () => [];
				if (property === "getFlags") return () => ({});
				return () => {};
			},
		},
	);
	return { pi: pi as never, handlers };
}

async function runSessionStart(handlers: Map<string, SessionHandler[]>, ctx: unknown): Promise<void> {
	for (const handler of handlers.get("session_start") ?? []) await handler({}, ctx);
}

function baseProvider(items: Item[], prefix: string) {
	return {
		triggerCharacters: ["/"],
		getSuggestions: async () => ({ items, prefix }),
		applyCompletion: (lines: string[]) => ({ lines, cursorLine: 0, cursorCol: 0 }),
	};
}

test("KATIP installs the command filter in a TUI session exactly once", async () => {
	const { pi, handlers } = createPi();
	researchTools(pi);

	const wrappers: ((current: never) => never)[] = [];
	const ctx = {
		mode: "tui",
		hasUI: true,
		ui: {
			setTitle: () => {},
			setHeader: () => {},
			addAutocompleteProvider: (factory: (current: never) => never) => {
				wrappers.push(factory);
			},
		},
		model: undefined,
		cwd: process.cwd(),
		sessionManager: {
			getBranch: () => [],
			getSessionName: () => undefined,
			getSessionId: () => "session-1",
		},
	};

	assert.ok(handlers.get("session_start"), "session_start kaydedilmedi");
	await runSessionStart(handlers, ctx);
	const countAfterFirst = wrappers.length;
	assert.equal(countAfterFirst, 2, "komut filtresi ve KATIP otomatik tamamlama bir kez kurulmalı");
	// A switched or resumed session must not stack duplicate wrappers.
	await runSessionStart(handlers, ctx);

	assert.equal(wrappers.length, countAfterFirst, "yeniden başlatılan oturum ikinci kez sarmalayıcı eklememeli");

	const wrapped = wrappers[0]!(baseProvider([{ value: "arastir", label: "arastir" }, { value: "websearch", label: "websearch" }], "/") as never) as never as {
		getSuggestions: (lines: string[], line: number, col: number, options: { signal: AbortSignal }) => Promise<{ items: Item[] } | null>;
	};
	const suggestions = await wrapped.getSuggestions(["/"], 0, 1, { signal: new AbortController().signal });
	assert.deepEqual(suggestions?.items.map((item) => item.value), ["arastir"]);
	assert.equal(hiddenCommandNames().has("websearch"), true);
});

test("no autocomplete wrapper is installed outside the interactive TUI", async () => {
	const { pi, handlers } = createPi();
	researchTools(pi);

	let installed = 0;
	const ctx = {
		mode: "rpc",
		hasUI: true,
		ui: {
			setTitle: () => {},
			setHeader: () => {},
			addAutocompleteProvider: () => {
				installed += 1;
			},
		},
		model: undefined,
		cwd: process.cwd(),
		sessionManager: { getBranch: () => [], getSessionName: () => undefined, getSessionId: () => "s" },
	};
	await runSessionStart(handlers, ctx);
	assert.equal(installed, 0);
});
