import type { AutocompleteItem, AutocompleteProvider } from "@earendil-works/pi-tui";

import {
	KATIP_COMMAND_GUIDES,
	LITERATUR_MODES,
	listWorkspaceDocuments,
	listWorkspaceOutputSlugs,
	listWorkspaceRunSlugs,
	listWorkspaceThesisSlugs,
} from "./command-guide-catalog.js";

const DOCUMENT_COMMANDS = new Set(["ozetle", "incele", "denetle", "tekrarla"]);
const SLUG_WORKFLOW_COMMANDS = new Set(["taslak", "karsilastir", "oneri", "arastir", "scrape", "deney", "tarif"]);

const TEZ_PROFILE_ITEMS: readonly AutocompleteItem[] = [
	{ value: "kaeu", label: "kaeu", description: "Kırşehir Ahi Evran Üniversitesi (varsayılan)" },
	{ value: "yok-varsayilan", label: "yok-varsayilan", description: "YÖK Genel Tez Yazım Kılavuzu" },
	{ value: "itu", label: "itu", description: "İstanbul Teknik Üniversitesi" },
	{ value: "odtu", label: "odtu", description: "Orta Doğu Teknik Üniversitesi" },
	{ value: "hacettepe", label: "hacettepe", description: "Hacettepe Üniversitesi" },
];

const SONRAKI_ITEMS: readonly AutocompleteItem[] = [
	{ value: "1", label: "1", description: "1. önerilen sonraki adımı uygula" },
	{ value: "2", label: "2", description: "2. önerilen sonraki adımı uygula" },
	{ value: "3", label: "3", description: "3. önerilen sonraki adımı uygula" },
	{ value: "4", label: "4", description: "4. önerilen sonraki adımı uygula" },
	{ value: "5", label: "5", description: "5. önerilen sonraki adımı uygula" },
	{ value: "kapat", label: "kapat", description: "Sonraki adımlar çubuğunu kapat" },
];

const RESEARCH_RUN_FLAGS: readonly AutocompleteItem[] = [
	{ value: "--devam", label: "--devam", description: "Yarıda kalan koşuyu slug ile sürdür" },
	{ value: "--tohum", label: "--tohum", description: "Önceki /scrape veya /arastir çıktısını tohum olarak aktar" },
];

const TEZ_SUBCOMMANDS: readonly AutocompleteItem[] = [
	{ value: "panel", label: "panel", description: "Tez bölümlerini ilerleme çubuğu ve önizlemeyle açar" },
	{ value: "durum", label: "durum", description: "Tez bölümlerinin sözcük sayısı ve durumunu gösterir" },
	{ value: "birlestir", label: "birlestir", description: "Tez bölümlerini tekil kaynakça ile birleştirir" },
	{ value: "baslat", label: "baslat", description: "Yeni tez çalışma alanı ve bölüm taslakları kurar" },
	{ value: "yardim", label: "yardim", description: "/tez yazım ve yönetim kullanımını gösterir" },
];

const TEZ_STYLE_ITEMS: readonly AutocompleteItem[] = [
	{ value: "apa", label: "apa", description: "APA 7 atıf stili" },
	{ value: "isnad", label: "isnad", description: "İSNAD 2 atıf stili" },
	{ value: "ieee", label: "ieee", description: "IEEE atıf stili" },
	{ value: "vancouver", label: "vancouver", description: "Vancouver atıf stili" },
	{ value: "numeric", label: "numeric", description: "Numaralı [1] atıf stili" },
];

const TEZ_LOCALE_ITEMS: readonly AutocompleteItem[] = [
	{ value: "tr-TR", label: "tr-TR", description: "Türkçe kaynakça biçimi" },
	{ value: "en-US", label: "en-US", description: "İngilizce kaynakça biçimi" },
];

const TEZ_BASLAT_FLAGS: readonly AutocompleteItem[] = [
	{ value: "--baslik", label: "--baslik", description: "Tez başlığı" },
	{ value: "--yazar", label: "--yazar", description: "Yazar adı" },
	{ value: "--danisman", label: "--danisman", description: "Danışman adı" },
	{ value: "--kurum", label: "--kurum", description: "Üniversite / kurum adı" },
	{ value: "--derece", label: "--derece", description: "Derece türü (Yüksek Lisans / Doktora)" },
	{ value: "--stil", label: "--stil", description: "Atıf stili (apa|isnad|ieee|vancouver|numeric)" },
	{ value: "--dil", label: "--dil", description: "Dil ayarı (tr-TR|en-US)" },
	{ value: "--profil", label: "--profil", description: "DOCX kurum profili" },
	{ value: "--oneri", label: "--oneri", description: "Kaynak öneri slug'ı" },
	{ value: "--literatur", label: "--literatur", description: "Kaynak literatür taraması slug'ı" },
];

const TEZ_BIRLESTIR_FLAGS: readonly AutocompleteItem[] = [
	{ value: "--kutuphane", label: "--kutuphane", description: "Alternatif kütüphane JSON yolu" },
	{ value: "--cikti", label: "--cikti", description: "Birleşik tez çıktı yolu" },
	{ value: "--stil", label: "--stil", description: "Atıf stili (apa|isnad|ieee|vancouver|numeric)" },
	{ value: "--dil", label: "--dil", description: "Dil ayarı (tr-TR|en-US)" },
	{ value: "--dogrula", label: "--dogrula", description: "DOI bütünlük doğrulaması çalıştır" },
	{ value: "--cevrimdisi", label: "--cevrimdisi", description: "Doğrulamayı çevrimdışı önbellekle çalıştır" },
	{ value: "--kati", label: "--kati", description: "Doğrulama bulgusunda hata bildir" },
];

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

function buildResearchRunSuggestions(cmdName: string, argTail: string, lastToken: string, cwd: string): AutocompleteItem[] {
	const endsWithSpace = /\s$/u.test(argTail);
	const rawTokens = argTail.trim() ? argTail.trim().split(/\s+/u) : [];
	const completedTokens = endsWithSpace ? rawTokens : rawTokens.slice(0, -1);
	const prevToken = completedTokens.at(-1)?.toLowerCase();

	if (prevToken === "--devam") {
		const runs = listWorkspaceRunSlugs(cwd).map((slug) => ({
			value: slug,
			label: slug,
			description: "Sürdürülebilecek araştırma koşusu",
		}));
		return filterItems(runs, lastToken);
	}
	if (prevToken === "--tohum") {
		const seeds = listWorkspaceOutputSlugs(cwd).map((slug) => ({
			value: slug,
			label: slug,
			description: "Tohum olarak aktarılacak çıktı slug'ı",
		}));
		return filterItems(seeds, lastToken);
	}
	if (lastToken.startsWith("-")) {
		return filterItems([...RESEARCH_RUN_FLAGS], lastToken);
	}
	if (cmdName === "literatur") {
		const litItems = buildLiteraturSuggestions(argTail, lastToken, cwd);
		return litItems.length > 0 ? litItems : lastToken === "" ? [...RESEARCH_RUN_FLAGS] : [];
	}
	return lastToken === "" ? [...RESEARCH_RUN_FLAGS] : [];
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

function buildTezSuggestions(argTail: string, lastToken: string, cwd: string): AutocompleteItem[] {
	const endsWithSpace = /\s$/u.test(argTail);
	const rawTokens = argTail.trim() ? argTail.trim().split(/\s+/u) : [];
	const completedTokens = endsWithSpace ? rawTokens : rawTokens.slice(0, -1);

	if (completedTokens.length === 0) {
		const seen = new Set<string>(TEZ_SUBCOMMANDS.map((item) => item.value));
		const items: AutocompleteItem[] = [...TEZ_SUBCOMMANDS];

		for (const slug of listWorkspaceThesisSlugs(cwd)) {
			if (seen.has(slug)) continue;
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

	const sub = completedTokens[0]!.toLowerCase();
	const prevToken = completedTokens.at(-1);

	if (sub === "durum" || sub === "panel") {
		if (completedTokens.length > 1) return [];
		const thesisItems: AutocompleteItem[] = listWorkspaceThesisSlugs(cwd).map((slug) => ({
			value: slug,
			label: slug,
			description: "Mevcut tez çalışma alanı",
		}));
		return filterItems(thesisItems, lastToken);
	}

	if (sub === "birlestir") {
		if (prevToken === "--stil") return filterItems([...TEZ_STYLE_ITEMS], lastToken);
		if (prevToken === "--dil") return filterItems([...TEZ_LOCALE_ITEMS], lastToken);
		if (lastToken.startsWith("-")) return filterItems([...TEZ_BIRLESTIR_FLAGS], lastToken);
		if (completedTokens.length === 1) {
			const thesisItems: AutocompleteItem[] = listWorkspaceThesisSlugs(cwd).map((slug) => ({
				value: slug,
				label: slug,
				description: "Birleştirilecek tez çalışma alanı",
			}));
			return filterItems(thesisItems, lastToken);
		}
		return lastToken === "" ? [...TEZ_BIRLESTIR_FLAGS] : [];
	}

	if (sub === "baslat") {
		if (prevToken === "--stil") return filterItems([...TEZ_STYLE_ITEMS], lastToken);
		if (prevToken === "--dil") return filterItems([...TEZ_LOCALE_ITEMS], lastToken);
		if (prevToken === "--profil") return filterItems([...TEZ_PROFILE_ITEMS], lastToken);
		if (prevToken === "--oneri" || prevToken === "--literatur") {
			const slugs: AutocompleteItem[] = listWorkspaceOutputSlugs(cwd).map((slug) => ({
				value: slug,
				label: slug,
				description: "Mevcut çıktı slug'ı",
			}));
			return filterItems(slugs, lastToken);
		}
		if (lastToken.startsWith("-")) return filterItems([...TEZ_BASLAT_FLAGS], lastToken);
		return [];
	}

	return [];
}

function buildSlugWorkflowSuggestions(argTail: string, lastToken: string, cwd: string): AutocompleteItem[] {
	const endsWithSpace = /\s$/u.test(argTail);
	const rawTokens = argTail.trim() ? argTail.trim().split(/\s+/u) : [];
	const completedTokens = endsWithSpace ? rawTokens : rawTokens.slice(0, -1);
	if (completedTokens.length > 0) return [];

	const seen = new Set<string>();
	const items: AutocompleteItem[] = [];

	for (const slug of listWorkspaceOutputSlugs(cwd)) {
		seen.add(slug);
		items.push({
			value: slug,
			label: slug,
			description: "Mevcut çıktı slug'ı",
		});
	}

	for (const slug of listWorkspaceRunSlugs(cwd)) {
		if (seen.has(slug)) continue;
		seen.add(slug);
		items.push({
			value: slug,
			label: slug,
			description: "Mevcut araştırma koşusu slug'ı",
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
				if (cmdName === "literatur" || cmdName === "derinarastir") {
					items = buildResearchRunSuggestions(cmdName, argTail, lastToken, cwd);
				} else if (cmdName === "sonraki") {
					items = filterItems([...SONRAKI_ITEMS], lastToken);
				} else if (DOCUMENT_COMMANDS.has(cmdName)) {
					items = buildDocumentCommandSuggestions(cmdName, lastToken, cwd);
				} else if (cmdName === "tez") {
					items = buildTezSuggestions(argTail, lastToken, cwd);
				} else if (SLUG_WORKFLOW_COMMANDS.has(cmdName)) {
					items = buildSlugWorkflowSuggestions(argTail, lastToken, cwd);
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
