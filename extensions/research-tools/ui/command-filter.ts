import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { AutocompleteProvider } from "@earendil-works/pi-tui";

import { APP_ROOT } from "../shared.js";

type HiddenCommandGroups = Record<string, string[]>;

/**
 * KATIP-only command names hidden from the `/` list and `/yardim`.
 * Missing or malformed config hides nothing, so a broken file never removes commands.
 */
export function hiddenCommandNames(appRoot: string = APP_ROOT): Set<string> {
	try {
		const raw = JSON.parse(readFileSync(resolve(appRoot, ".katip", "config", "commands.json"), "utf8")) as {
			hidden?: HiddenCommandGroups;
		};
		if (raw.hidden && typeof raw.hidden === "object") {
			return new Set(Object.values(raw.hidden).flat().filter((name): name is string => typeof name === "string"));
		}
	} catch {
		// No KATIP command config: nothing is hidden.
	}
	return new Set();
}

/**
 * Pi builds the `/` list inside its autocomplete provider, so hiding happens there:
 * disabling the extensions instead would also remove the tools KATIP depends on
 * (the `subagent` tool, web search) and the original `/` line stays reachable by typing it.
 * Also hides `skill:*` commands from `/` autocomplete without disabling skill loading.
 */
export function hideCommandsFromAutocomplete(hidden: Set<string>) {
	return (current: AutocompleteProvider): AutocompleteProvider => ({
		triggerCharacters: current.triggerCharacters,
		getSuggestions: async (lines, cursorLine, cursorCol, options) => {
			const suggestions = await current.getSuggestions(lines, cursorLine, cursorCol, options);
			if (!suggestions) return suggestions;
			// Command names only: argument completions carry a space in their prefix.
			const commandPrefix = suggestions.prefix.trimStart();
			if (!commandPrefix.startsWith("/") || commandPrefix.includes(" ")) return suggestions;
			const items = suggestions.items.filter(
				(item) => !hidden.has(item.value) && !item.value.startsWith("skill:"),
			);
			return items.length > 0 ? { ...suggestions, items } : null;
		},
		applyCompletion: (lines, cursorLine, cursorCol, item, prefix) =>
			current.applyCompletion(lines, cursorLine, cursorCol, item, prefix),
		...(current.shouldTriggerFileCompletion
			? {
					shouldTriggerFileCompletion: (lines: string[], cursorLine: number, cursorCol: number) =>
						current.shouldTriggerFileCompletion!(lines, cursorLine, cursorCol),
				}
			: {}),
	});
}
