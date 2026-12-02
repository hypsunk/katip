import assert from "node:assert/strict";
import test from "node:test";

import { hideCommandsFromAutocomplete, hiddenCommandNames } from "../extensions/research-tools/ui/command-filter.js";

type Item = { value: string; label: string; description?: string };

function provider(items: Item[], prefix: string) {
	return {
		triggerCharacters: ["/"],
		getSuggestions: async () => ({ items, prefix }),
		applyCompletion: (lines: string[], cursorLine: number, cursorCol: number, item: Item) => ({
			lines: [...lines, item.value],
			cursorLine,
			cursorCol,
		}),
	};
}

const slashItems = (names: string[]): Item[] => names.map((name) => ({ value: name, label: name }));

test("KATIP command config hides the chosen package command groups without personal or removed entries", () => {
	const hidden = hiddenCommandNames(process.cwd());
	assert.equal(hidden.size, 44);
	for (const name of [
		"subagents",
		"subagents-doctor",
		"websearch",
		"llama",
		"mcp",
		"docparser:doctor",
		"docx-ayar",
		"bug",
		"share",
		"reload",
	]) {
		assert.ok(hidden.has(name), `${name} gizli değil`);
	}
	for (const removed of ["btw", "skill:btw", "skill:ponytail", "skill:reverse-engineer-anything"]) {
		assert.equal(hidden.has(removed), false, `${removed} commands.json içinde kalmamalı`);
	}
	// KATIP's own research surface (all 15 prompts + core commands) and user-facing Pi built-ins stay visible.
	for (const name of [
		"arastir",
		"deney",
		"tekrarla",
		"tarif",
		"denetle",
		"gunluk",
		"scrape",
		"yardim",
		"arama",
		"docx",
		"model",
		"thinking",
		"hotkeys",
		"new",
		"quit",
		"import",
		"export",
		"compact",
		"login",
		"logout",
		"settings",
		"session",
		"resume",
	]) {
		assert.equal(hidden.has(name), false, `${name} yanlışlıkla gizli`);
	}
});

test("missing or unreadable KATIP command config hides nothing", () => {
	assert.equal(hiddenCommandNames("/tmp/katip-yok-boyle-bir-dizin").size, 0);
});

test("autocomplete drops hidden commands and skill:* entries while keeping the rest", async () => {
	const current = provider(
		slashItems([
			"arastir",
			"websearch",
			"subagents",
			"docparser:doctor",
			"docx-ayar",
			"skill:alpha-research",
			"skill:literature-review",
			"literatur",
		]),
		"/",
	);
	const wrapped = hideCommandsFromAutocomplete(hiddenCommandNames(process.cwd()))(current as never);

	const suggestions = await wrapped.getSuggestions(["/"], 0, 1, { signal: new AbortController().signal });
	assert.deepEqual(
		suggestions?.items.map((item) => item.value),
		["arastir", "literatur"],
	);
	assert.equal(suggestions?.prefix, "/");
});

test("autocomplete hides skill:* commands even when the hidden set is empty", async () => {
	const current = provider(slashItems(["arastir", "skill:alpha-research", "skill:docx-export"]), "/");
	const wrapped = hideCommandsFromAutocomplete(new Set())(current as never);

	const suggestions = await wrapped.getSuggestions(["/"], 0, 1, { signal: new AbortController().signal });
	assert.deepEqual(
		suggestions?.items.map((item) => item.value),
		["arastir"],
	);
});

test("autocomplete keeps argument completions intact", async () => {
	const current = provider(slashItems(["gpt-5.5", "search"]), "/model ");
	const wrapped = hideCommandsFromAutocomplete(hiddenCommandNames(process.cwd()))(current as never);

	const suggestions = await wrapped.getSuggestions(["/model s"], 0, 9, { signal: new AbortController().signal });
	assert.deepEqual(suggestions?.items.map((item) => item.value), ["gpt-5.5", "search"]);
});

test("an all-hidden command prefix returns no suggestion list", async () => {
	const current = provider(slashItems(["subagents", "subagents-doctor"]), "/subagents");
	const wrapped = hideCommandsFromAutocomplete(hiddenCommandNames(process.cwd()))(current as never);

	const suggestions = await wrapped.getSuggestions(["/subagents"], 0, 10, { signal: new AbortController().signal });
	assert.equal(suggestions, null);
});

test("the wrapper delegates completion and trigger characters", () => {
	const current = provider([], "/");
	const wrapped = hideCommandsFromAutocomplete(new Set(["websearch"]))(current as never);

	assert.deepEqual(wrapped.triggerCharacters, ["/"]);
	assert.deepEqual(
		wrapped.applyCompletion(["x"], 1, 2, { value: "arastir", label: "arastir" }, "/"),
		{ lines: ["x", "arastir"], cursorLine: 1, cursorCol: 2 },
	);
});
