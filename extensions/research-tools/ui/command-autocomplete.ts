import type { AutocompleteItem, AutocompleteProvider } from "@earendil-works/pi-tui";

import {
	KATIP_COMMAND_GUIDES,
	LITERATUR_MODES,
	listWorkspaceDocuments,
	listWorkspaceOutputSlugs,
	listWorkspaceThesisSlugs,
} from "./command-guide-catalog.js";

const DOCUMENT_COMMANDS = new Set(["ozetle", "incele", "denetle", "tekrarla"]);

function filterItems(items: AutocompleteItem[], query: string): AutocompleteItem[] {
	if (!query) return items;
	const lower = query.toLowerCase();
	const prefixMatches: AutocompleteItem[] = [];
	const substringMatches: AutocompleteItem[] = [];
	for (const item of items) {
		const valueLower = item.value.toLowerCase();
		if (valueLower.startsWith(lower)) {
			prefixMatches.push(item);
		} else if (valueLower.includes(lower)) {
			substringMatches.push(item);
		}
	}
	return [...prefixMatches, ...substringMatches];
}

function buildLiteraturSuggestions(argTail: string, lastToken: string, cwd: string): AutocompleteItem[] {
	const lowerToken = lastToken.toLowerCase();
	const hasAnyKip = /\bkip:[^\s]+/i.test(argTail);
	if (
		lowerToken.startsWith("kip:") ||
		lowerToken === "k" ||
		lowerToken === "ki" ||
		lowerToken === "kip" ||
		(argTail.trim() === "" && !hasAnyKip)
	) {
		const modeItems: AutocompleteItem[] = LITERATUR_MODES.map((mode) => ({
			value: `kip:${mode.value}`,
			label: `kip:${mode.value}`,
			description: mode.description,
		}));
		return filterItems(modeItems, lowerToken);
	}

	if (/\bkip:(?:guncelle|update|tazele)\b/i.test(argTail)) {
		const slugItems: AutocompleteItem[] = listWorkspaceOutputSlugs(cwd).map((slug) => ({
			value: slug,
			label: slug,
			description: "Güncellenecek mevcut çıktı slug'ı",
		}));
		return filterItems(slugItems, lastToken);
	}

	if (!/\bkip:(?:kulliyat|yazar|lab|corpus)\b/i.test(argTail)) {
		const docItems: AutocompleteItem[] = listWorkspaceDocuments(cwd).map((doc) => ({
			value: doc,
			label: doc,
			description: "Çalışma alanı belgesi",
		}));
		return filterItems(docItems, lastToken);
	}

	return [];
}

function buildDocumentCommandSuggestions(
	cmdName: string,
	lastToken: string,
	cwd: string,
): AutocompleteItem[] {
	const guide = KATIP_COMMAND_GUIDES[cmdName];
	const flagItems: AutocompleteItem[] = (guide?.flags ?? []).map((f) => ({
		value: f.flag,
		label: f.flag,
		description: f.description,
	}));

	if (lastToken.startsWith("-")) {
		return filterItems(flagItems, lastToken);
	}

	const docItems: AutocompleteItem[] = listWorkspaceDocuments(cwd).map((doc) => ({
		value: doc,
		label: doc,
		description: "Çalışma alanı belgesi",
	}));

	const filteredDocs = filterItems(docItems, lastToken);
	if (lastToken === "" && flagItems.length > 0) {
		return [...filteredDocs, ...flagItems];
	}
	return filteredDocs;
}

function buildTezSuggestions(lastToken: string, cwd: string): AutocompleteItem[] {
	const seen = new Set<string>();
	const items: AutocompleteItem[] = [];

	for (const slug of listWorkspaceThesisSlugs(cwd)) {
		seen.add(slug);
		items.push({
			value: slug,
			label: slug,
			description: "Mevcut tez çalışma alanı",
		});
	}

	for (const slug of listWorkspaceOutputSlugs(cwd)) {
		if (seen.has(slug)) continue;
		seen.add(slug);
		items.push({
			value: slug,
			label: slug,
			description: "Mevcut çıktı slug'ı",
		});
	}

	return filterItems(items, lastToken);
}

/**
 * KATIP'in 15 prompt komutu için akıllı argüman tamamlaması ekler:
 * `/literatur kip:...`, `/ozetle --...` bayrakları, çalışma alanı belgeleri ve tez slug'ları.
 * Eşleşme yoksa mevcut sağlayıcıya geri döner.
 */
export function createKatipCommandAutocomplete(
	getCwd: () => string,
): (current: AutocompleteProvider) => AutocompleteProvider {
	return (current: AutocompleteProvider): AutocompleteProvider => ({
		triggerCharacters: current.triggerCharacters,
		getSuggestions: async (lines, cursorLine, cursorCol, options) => {
			const activeLine = lines[cursorLine] ?? "";
			const beforeCursor = activeLine.slice(0, cursorCol);
			const cmdMatch = beforeCursor.match(/^\/([^\s]+)\s+(.*)$/);

			if (cmdMatch) {
				const cmdName = cmdMatch[1].toLowerCase();
				const argTail = cmdMatch[2];
				const tokenMatch = argTail.match(/([^\s]*)$/);
				const lastToken = tokenMatch ? tokenMatch[1] : "";
				const cwd = getCwd();

				let items: AutocompleteItem[] = [];
				if (cmdName === "literatur") {
					items = buildLiteraturSuggestions(argTail, lastToken, cwd);
				} else if (DOCUMENT_COMMANDS.has(cmdName)) {
					items = buildDocumentCommandSuggestions(cmdName, lastToken, cwd);
				} else if (cmdName === "tez") {
					items = buildTezSuggestions(lastToken, cwd);
				}

				if (items.length > 0) {
					return {
						items,
						prefix: lastToken,
					};
				}
			}

			return current.getSuggestions(lines, cursorLine, cursorCol, options);
		},
		applyCompletion: (lines, cursorLine, cursorCol, item, prefix) => {
			const activeLine = lines[cursorLine] ?? "";
			const beforeCursor = activeLine.slice(0, cursorCol);
			const afterCursor = activeLine.slice(cursorCol);
			const isSlashArgContext = /^\/[^\s]+\s+/.test(beforeCursor.trimStart()) && !prefix.startsWith("/");

			if (isSlashArgContext) {
				let effectivePrefix = prefix;
				const lastSpaceIdx = prefix.search(/\s[^\s]*$/);
				if (lastSpaceIdx !== -1) {
					const prefixHead = prefix.slice(0, lastSpaceIdx + 1);
					const prefixTail = prefix.slice(lastSpaceIdx + 1);
					if (!item.value.startsWith(prefixHead)) {
						effectivePrefix = prefixTail;
					}
				}
				const result = current.applyCompletion(lines, cursorLine, cursorCol, item, effectivePrefix);
				const updatedLine = result.lines[result.cursorLine] ?? "";
				const isDirectory = item.label.endsWith("/");
				const needsSpace =
					!isDirectory &&
					!item.value.endsWith(" ") &&
					!afterCursor.startsWith(" ") &&
					updatedLine[result.cursorCol] !== " ";
				if (needsSpace) {
					const nextLines = [...result.lines];
					nextLines[result.cursorLine] =
						updatedLine.slice(0, result.cursorCol) + " " + updatedLine.slice(result.cursorCol);
					return {
						lines: nextLines,
						cursorLine: result.cursorLine,
						cursorCol: result.cursorCol + 1,
					};
				}
				return result;
			}

			return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
		},
		...(current.shouldTriggerFileCompletion
			? {
					shouldTriggerFileCompletion: (lines: string[], cursorLine: number, cursorCol: number) =>
						current.shouldTriggerFileCompletion!(lines, cursorLine, cursorCol),
				}
			: {}),
	});
}
