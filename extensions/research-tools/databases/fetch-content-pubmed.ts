// `fetch_content` PubMed düzeltmesi — PubMed HTML sayfası kısa, boş veya tarayıcı
// doğrulama kabuğu olarak döndüğünde kaydın gerçek başlık/özet/üstverisini
// NCBI E-utilities üzerinden getirir. Pi'nin belgelenmiş `tool_result`
// dönüşümü kullanılır; web paketi yamalanmaz ve ikinci bir araç kaydedilmez.
import type { ExtensionAPI, ToolResultEventResult } from "@earendil-works/pi-coding-agent";

import { mapWithConcurrency } from "./database-utils.js";
import { collectInputUrls, DOMAIN_POLICY_ERROR_PATTERNS, PDF_STUB_PATTERNS, stripPiWebFallbackOptions } from "./fetch-content-helpers.js";

const PUBMED_HOST = "pubmed.ncbi.nlm.nih.gov";
const PUBMED_PATH = /^\/(\d+)\/?$/;
const PMC_HOSTS = new Set(["pmc.ncbi.nlm.nih.gov", "www.ncbi.nlm.nih.gov", "ncbi.nlm.nih.gov"]);
const PMC_ARTICLE_PATH = /^\/(?:pmc\/)?articles\/(PMC\d+)(?:\/.*)?$/i;
// Bu eşiğin altındaki gövde gerçek bir PubMed sayfası olamaz; sayfa iskeleti ya da hata metnidir.
const MIN_HEALTHY_CONTENT_CHARS = 200;
const BOT_SHELL_MARKERS = ["Checking your browser", "reCAPTCHA", "DDoS-Guard", "cf-browser-verification"];
// NCBI efetch tek istekte en fazla 100 kimlik kabul eder.
const PMID_BATCH_SIZE = 100;
// Tek hook çağrısında onarılacak en fazla PMID; fazlası açık hatayla işaretlenir.
export const MAX_REPAIR_PMIDS = 200;
export const MAX_REPAIR_PMCIDS = 8;
const ABSTRACT_HEADING = "PubMed kaydı — özet ve üstveri; tam metin değil";
const API_NOTE = "PubMed HTML sayfası kullanılabilir içerik vermedi; kayıt NCBI E-utilities üstveri/özet API'sinden alındı. Bu bir özet ve üstveri kaydıdır, açılmış tam metin değildir.";
const PMC_FULLTEXT_NOTE = "PMC HTML sayfası dinamik/JS engeli verdi; tam metin KATIP Europe PMC / NCBI BioC açık erişim API'sinden alındı.";
const PMC_ABSTRACT_NOTE = "PMC HTML sayfası dinamik/JS engeli verdi ve tam metin XML açık erişimde değildi; özet ve üstveri Europe PMC API'sinden alındı (tam metin değil).";

type FetchEntry = Record<string, unknown>;

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function stringField(record: Record<string, unknown> | undefined, key: string): string | undefined {
	const value = record?.[key];
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Yalnız tam host `pubmed.ncbi.nlm.nih.gov` ve `/<pmid>` yolu PubMed kaydıdır. */
function pubmedPmid(url: string): string | undefined {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return undefined;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
	if (parsed.hostname.toLowerCase() !== PUBMED_HOST) return undefined;
	return PUBMED_PATH.exec(parsed.pathname)?.[1];
}

/** `pmc.ncbi.nlm.nih.gov/articles/PMC...` ve `ncbi.nlm.nih.gov/pmc/articles/PMC...` yollarını tanır. */
export function pmcIdFromUrl(url: string): string | undefined {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return undefined;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
	const host = parsed.hostname.toLowerCase();
	if (!PMC_HOSTS.has(host)) return undefined;
	const match = PMC_ARTICLE_PATH.exec(parsed.pathname);
	if (!match?.[1]) return undefined;
	if (host !== "pmc.ncbi.nlm.nih.gov" && !parsed.pathname.toLowerCase().startsWith("/pmc/")) return undefined;
	return match[1].toUpperCase();
}

function looksLikeBotShell(content: string): boolean {
	if (content.length >= 1_500) return false;
	const lower = content.toLowerCase();
	return BOT_SHELL_MARKERS.some((marker) => lower.includes(marker.toLowerCase()));
}

/** Kayıt yoksa, hata taşıyorsa, gövde boş/kısaysa ya da tarayıcı doğrulama kabuğuysa onarım gerekir. */
function needsRepair(entry: FetchEntry | undefined, mode?: string, eventIsError?: boolean): boolean {
	if (!entry) return true;
	const error = stringField(entry, "error");
	if (error) return !DOMAIN_POLICY_ERROR_PATTERNS.some((p) => p.test(error));
	const content = typeof entry.content === "string" ? entry.content : "";
	if (PDF_STUB_PATTERNS.some((p) => p.test(content))) return false;
	if (looksLikeBotShell(content)) return true;
	if (mode === "answer") {
		return Boolean(eventIsError && content.length < MIN_HEALTHY_CONTENT_CHARS);
	}
	return content.length < MIN_HEALTHY_CONTENT_CHARS;
}

function authorLine(value: unknown): string | undefined {
	if (!Array.isArray(value)) return undefined;
	const names = value
		.map((item) => {
			const author = asRecord(item);
			if (!author) return undefined;
			const collective = stringField(author, "collectiveName");
			if (collective) return collective;
			const last = stringField(author, "lastName");
			const fore = stringField(author, "foreName") ?? stringField(author, "initials");
			if (last && fore) return `${last} ${fore}`;
			return last ?? fore;
		})
		.filter((name): name is string => Boolean(name));
	return names.length ? names.join(", ") : undefined;
}

function journalLine(record: Record<string, unknown>): string | undefined {
	const journal = asRecord(record.journal);
	const title = stringField(journal, "title") ?? stringField(journal, "isoAbbreviation");
	const date = asRecord(record.publicationDate);
	const stamp = date
		? [stringField(date, "year"), stringField(date, "month"), stringField(date, "day")].filter(Boolean).join("-")
		: undefined;
	if (title && stamp) return `${title} (${stamp})`;
	return title ?? stamp;
}

/** Gerçek PubMed kaydından modelin okuyacağı özet/üstveri metni. */
function recordContent(record: Record<string, unknown>): string {
	const lines: string[] = [ABSTRACT_HEADING, ""];
	lines.push(`Başlık: ${stringField(record, "title") ?? "sağlanmadı"}`);
	lines.push(`Yazarlar: ${authorLine(record.authors) ?? "sağlanmadı"}`);
	lines.push(`Dergi/tarih: ${journalLine(record) ?? "sağlanmadı"}`);
	lines.push(`PMID: ${stringField(record, "pmid") ?? "sağlanmadı"}`);
	lines.push(`DOI: ${stringField(record, "doi") ?? "sağlanmadı"}`);
	const pmcid = stringField(record, "pmcid");
	if (pmcid) lines.push(`PMCID: ${pmcid}`);
	lines.push("");
	const abstract = stringField(record, "abstract");
	lines.push(abstract ? `Özet:\n${abstract}` : "Özet: sağlanmadı (PubMed kaydında özet metni yok).");
	return lines.join("\n");
}

/** Onarım gereken PMID'ler için tek toplu efetch; kayıtlar dönen `pmid` ile eşlenir. */
async function fetchRecords(pmids: string[], signal?: AbortSignal): Promise<{ records: Map<string, Record<string, unknown>>; endpoints: string[]; failedPmids: Map<string, string> }> {
	const records = new Map<string, Record<string, unknown>>();
	const endpoints: string[] = [];
	const failedPmids = new Map<string, string>();
	const { searchPubMed } = pmids.length > 0 ? await import("./science-database-pubmed.js") : { searchPubMed: undefined };
	const batches: string[][] = [];
	for (let index = 0; index < pmids.length; index += PMID_BATCH_SIZE) {
		batches.push(pmids.slice(index, index + PMID_BATCH_SIZE));
	}
	const batchOutcomes = await mapWithConcurrency(batches, 3, async (batch) => {
		if (signal?.aborted) return { batch, error: "İstek iptal edildi" as string };
		try {
			const payload = await searchPubMed!({ query: `pmid:${batch.join(",")}`, limit: batch.length, signal });
			return { batch, payload };
		} catch (error) {
			return { batch, error: error instanceof Error ? error.message : String(error) };
		}
	});
	for (const outcome of batchOutcomes) {
		if ("error" in outcome) {
			for (const id of outcome.batch) failedPmids.set(id, outcome.error!);
			continue;
		}
		const results = Array.isArray(outcome.payload.results) ? outcome.payload.results : [];
		for (const item of results) {
			const record = asRecord(item);
			const pmid = stringField(record, "pmid");
			if (record && pmid) records.set(pmid, record);
		}
		const provenance = asRecord(outcome.payload.provenance);
		for (const endpoint of Array.isArray(provenance?.endpoints) ? provenance.endpoints : []) {
			if (typeof endpoint === "string" && !endpoints.includes(endpoint)) endpoints.push(endpoint);
		}
	}
	return { records, endpoints, failedPmids };
}

/** Modelin gördüğü metin: her URL için tek satır, ardından başarılı her gövdenin tamamı. */
function rebuildText(entries: FetchEntry[]): string {
	const lines: string[] = ["## Fetched URLs", ""];
	for (const entry of entries) {
		const url = stringField(entry, "url") ?? "";
		const error = stringField(entry, "error");
		if (error) {
			lines.push(`- ${url}: Error - ${error}`);
			continue;
		}
		const content = typeof entry.content === "string" ? entry.content : "";
		lines.push(`- ${stringField(entry, "title") ?? url} (${content.length} chars)`);
	}
	lines.push("", "---", "");
	for (const entry of entries) {
		if (stringField(entry, "error")) continue;
		lines.push(`## ${stringField(entry, "title") ?? stringField(entry, "url") ?? "İçerik"}`, "", typeof entry.content === "string" ? entry.content : "", "");
	}
	return lines.join("\n");
}

function formatPmcSections(record: Record<string, unknown>, sourceLabel: string): string {
	const isFullText = record.fullTextAvailable === true && Array.isArray(record.sections) && record.sections.length > 0;
	const lines: string[] = [
		isFullText
			? `PMC tam metin kaydı (${sourceLabel})`
			: "PMC kaydı — özet ve üstveri; tam metin XML açık erişimde değil",
		"",
	];
	lines.push(`Başlık: ${stringField(record, "title") ?? "sağlanmadı"}`);
	const authors = Array.isArray(record.authors)
		? record.authors.filter((a): a is string => typeof a === "string" && Boolean(a.trim())).join(", ")
		: stringField(record, "authors");
	lines.push(`Yazarlar: ${authors || "sağlanmadı"}`);
	const journal = stringField(record, "journal");
	const year = record.publicationYear ?? record.year;
	if (journal || year) lines.push(`Dergi/yıl: ${[journal, year ? `(${year})` : ""].filter(Boolean).join(" ")}`);
	const pmcid = stringField(record, "pmcid");
	const pmid = stringField(record, "pmid");
	const doi = stringField(record, "doi");
	if (pmcid) lines.push(`PMCID: ${pmcid}`);
	if (pmid) lines.push(`PMID: ${pmid}`);
	if (doi) lines.push(`DOI: ${doi}`);
	lines.push("");
	const abstract = stringField(record, "abstract");
	if (abstract) lines.push(`## Özet`, "", abstract, "");
	if (isFullText && Array.isArray(record.sections)) {
		for (const rawSec of record.sections) {
			const sec = asRecord(rawSec);
			const snippet = stringField(sec, "textSnippet");
			if (!snippet) continue;
			const heading = stringField(sec, "title") ?? stringField(sec, "sectionType") ?? "Bölüm";
			lines.push(`## ${heading}`, "", snippet, "");
		}
	}
	return lines.join("\n").trim();
}

async function fetchPmcArticle(
	pmcid: string,
	signal?: AbortSignal,
): Promise<{ title?: string; content: string; contentScope: "fulltext" | "abstract"; endpoints: string[]; note: string } | { error: string }> {
	const endpoints: string[] = [];
	let epmcRecord: Record<string, unknown> | undefined;
	const errors: string[] = [];

	try {
		const { searchEuropePmcFullText } = await import("./science-database-europepmc-fulltext.js");
		const payload = await searchEuropePmcFullText({ query: `fulltext:${pmcid}`, limit: 1, signal });
		const prov = asRecord(payload.provenance);
		for (const ep of Array.isArray(prov?.endpoints) ? prov.endpoints : []) {
			if (typeof ep === "string" && !endpoints.includes(ep)) endpoints.push(ep);
		}
		const first = Array.isArray(payload.results) ? asRecord(payload.results[0]) : undefined;
		if (first) {
			epmcRecord = first;
			if (first.fullTextAvailable === true && Array.isArray(first.sections) && first.sections.length > 0) {
				return {
					title: stringField(first, "title"),
					content: formatPmcSections(first, "Europe PMC JATS XML"),
					contentScope: "fulltext",
					endpoints,
					note: PMC_FULLTEXT_NOTE,
				};
			}
		}
	} catch (error) {
		errors.push(`Europe PMC: ${error instanceof Error ? error.message : String(error)}`);
	}

	try {
		const { searchBioc } = await import("./science-database-bioc.js");
		const biocPayload = await searchBioc({ query: pmcid, limit: 1, signal });
		const prov = asRecord(biocPayload.provenance);
		for (const ep of Array.isArray(prov?.endpoints) ? prov.endpoints : []) {
			if (typeof ep === "string" && !endpoints.includes(ep)) endpoints.push(ep);
		}
		const first = Array.isArray(biocPayload.results) ? asRecord(biocPayload.results[0]) : undefined;
		if (first && first.fullTextAvailable === true && Array.isArray(first.sections) && first.sections.length > 0) {
			return {
				title: stringField(first, "title") ?? stringField(epmcRecord, "title"),
				content: formatPmcSections(first, "NCBI BioC OA"),
				contentScope: "fulltext",
				endpoints,
				note: PMC_FULLTEXT_NOTE,
			};
		}
	} catch (error) {
		errors.push(`NCBI BioC: ${error instanceof Error ? error.message : String(error)}`);
	}

	if (epmcRecord && epmcRecord.found === true && (stringField(epmcRecord, "abstract") || stringField(epmcRecord, "title"))) {
		return {
			title: stringField(epmcRecord, "title"),
			content: formatPmcSections(epmcRecord, "Europe PMC"),
			contentScope: "abstract",
			endpoints,
			note: PMC_ABSTRACT_NOTE,
		};
	}

	return {
		error: errors.length
			? `PMC tam metin kurtarma başarısız (${pmcid}): ${errors.join("; ")}`
			: `Europe PMC ve NCBI BioC, ${pmcid} için açık erişimli tam metin veya kayıt döndürmedi.`,
	};
}

export function registerPubMedFetchFallback(pi: ExtensionAPI): void {
	pi.on("tool_result", async (event, ctx) => {
		if (event.toolName !== "fetch_content") return undefined;
		const input = asRecord(event.input) ?? {};
		const mode = typeof input.mode === "string" ? input.mode : undefined;
		if (mode !== undefined && mode !== "readable" && mode !== "answer") return undefined;

		const inputUrls = collectInputUrls(input);
		const structured = asRecord(event.structuredContent);
		const rawEntries = Array.isArray(structured?.urls) ? structured.urls : [];
		const entries: FetchEntry[] = rawEntries.map((raw) => ({ ...(asRecord(raw) ?? {}) }));

		// Girdi listesinde olup yanıtta hiç görünmeyen PubMed ve PMC URL'leri de onarılır (kanonik yönlendirmeler yinelenmez).
		const knownUrls = new Set<string>();
		const knownPmids = new Set<string>();
		const knownPmcids = new Set<string>();
		for (const entry of entries) {
			const existingUrl = stringField(entry, "url");
			if (!existingUrl) continue;
			knownUrls.add(existingUrl);
			const existingPmid = pubmedPmid(existingUrl);
			if (existingPmid) knownPmids.add(existingPmid);
			const existingPmcid = pmcIdFromUrl(existingUrl);
			if (existingPmcid) knownPmcids.add(existingPmcid);
		}
		for (const url of inputUrls) {
			const pmid = pubmedPmid(url);
			const pmcid = pmcIdFromUrl(url);
			if (knownUrls.has(url) || (!pmid && !pmcid) || (pmid && knownPmids.has(pmid)) || (pmcid && knownPmcids.has(pmcid))) continue;
			entries.push({ url, title: "", content: "", error: null });
			knownUrls.add(url);
			if (pmid) knownPmids.add(pmid);
			if (pmcid) knownPmcids.add(pmcid);
		}

		const pubmedIndexes: { index: number; pmid: string }[] = [];
		const pmcIndexes: { index: number; pmcid: string }[] = [];
		entries.forEach((entry, index) => {
			const url = stringField(entry, "url") ?? "";
			const pmid = pubmedPmid(url);
			if (pmid) {
				pubmedIndexes.push({ index, pmid });
				return;
			}
			const pmcid = pmcIdFromUrl(url);
			if (pmcid) pmcIndexes.push({ index, pmcid });
		});
		if (pubmedIndexes.length === 0 && pmcIndexes.length === 0) return undefined;

		const repairPubMedIndexes = pubmedIndexes.filter((item) => needsRepair(entries[item.index], mode, event.isError)).map((item) => item.index);
		const repairPmcItems = pmcIndexes.filter((item) => needsRepair(entries[item.index], mode, event.isError));
		if (repairPubMedIndexes.length === 0 && repairPmcItems.length === 0) {
			// Sağlıklı answer yanıtı veya uzun sayfa: API çağrısı yok; readable kipinde PubMed kapsamı işaretlenir.
			if (mode === "answer") return undefined;
			const healthyPubMed = pubmedIndexes.filter((item) => !stringField(entries[item.index], "error"));
			if (healthyPubMed.length === 0 || healthyPubMed.every((item) => stringField(entries[item.index], "contentScope") === "abstract")) return undefined;
			for (const item of healthyPubMed) entries[item.index] = { ...entries[item.index]!, contentScope: "abstract" };
			return { structuredContent: { ...(structured ?? {}), urls: entries } as ToolResultEventResult["structuredContent"] };
		}

		const signal = (ctx as { signal?: AbortSignal } | undefined)?.signal;
		if (repairPubMedIndexes.length > 0) {
			const pmids: string[] = [];
			for (const index of repairPubMedIndexes) {
				const pmid = pubmedPmid(stringField(entries[index], "url") ?? "");
				if (pmid && !pmids.includes(pmid)) pmids.push(pmid);
			}
			const requested = pmids.slice(0, MAX_REPAIR_PMIDS);
			const overLimit = new Set(pmids.slice(MAX_REPAIR_PMIDS));
			const { records, endpoints, failedPmids } = await fetchRecords(requested, signal);

			for (const index of repairPubMedIndexes) {
				const entry = entries[index]!;
				const url = stringField(entry, "url") ?? "";
				const pmid = pubmedPmid(url);
				const record = pmid ? records.get(pmid) : undefined;
				if (!record) {
					const batchError = pmid ? failedPmids.get(pmid) : undefined;
					const reason = pmid && overLimit.has(pmid)
						? `PubMed onarım sınırı (${MAX_REPAIR_PMIDS} PMID) aşıldı; PMID ${pmid} getirilmedi.`
						: batchError
						? `PubMed API isteği başarısız: ${batchError}`
						: `PubMed API'si ${pmid ? `PMID ${pmid}` : "bu URL"} için kayıt döndürmedi.`;
					const previous = stringField(entry, "error");
					const cleanedPrev = previous ? stripPiWebFallbackOptions(previous).cleaned : undefined;
					entries[index] = { ...entry, url, title: stringField(entry, "title") ?? "", content: "", error: cleanedPrev ? `${reason} Önceki hata: ${cleanedPrev}` : reason };
					continue;
				}
				entries[index] = {
					...entry,
					url,
					title: stringField(record, "title") ?? stringField(entry, "title") ?? url,
					content: recordContent(record),
					error: null,
					contentScope: "abstract",
					provenance: { endpoints, note: API_NOTE },
				};
			}
		}

		if (repairPmcItems.length > 0) {
			const uniquePmcids: string[] = [];
			for (const item of repairPmcItems) {
				if (!uniquePmcids.includes(item.pmcid)) uniquePmcids.push(item.pmcid);
			}
			const overLimitPmc = new Set(uniquePmcids.slice(MAX_REPAIR_PMCIDS));
			const pmcResults = new Map<string, Awaited<ReturnType<typeof fetchPmcArticle>>>();
			const targetPmcids = uniquePmcids.slice(0, MAX_REPAIR_PMCIDS);
			const fetchedPmc = await mapWithConcurrency(targetPmcids, 3, async (pmcid) => {
				if (signal?.aborted) return undefined;
				return { pmcid, outcome: await fetchPmcArticle(pmcid, signal) };
			});
			for (const item of fetchedPmc) {
				if (item) pmcResults.set(item.pmcid, item.outcome);
			}
			for (const item of repairPmcItems) {
				const entry = entries[item.index]!;
				const url = stringField(entry, "url") ?? "";
				const outcome = pmcResults.get(item.pmcid);
				if (!outcome || "error" in outcome) {
					const reason = outcome && "error" in outcome
						? outcome.error
						: overLimitPmc.has(item.pmcid)
						? `PMC onarım sınırı (${MAX_REPAIR_PMCIDS} PMCID) aşıldı; ${item.pmcid} getirilmedi.`
						: `PMC tam metin kurtarma iptal edildi (${item.pmcid}).`;
					const previous = stringField(entry, "error");
					const cleanedPrev = previous ? stripPiWebFallbackOptions(previous).cleaned : undefined;
					entries[item.index] = { ...entry, url, title: stringField(entry, "title") ?? "", content: "", error: cleanedPrev ? `${reason} Önceki hata: ${cleanedPrev}` : reason };
					continue;
				}
				entries[item.index] = {
					...entry,
					url,
					title: outcome.title ?? stringField(entry, "title") ?? url,
					content: outcome.content,
					error: null,
					contentScope: outcome.contentScope,
					provenance: { endpoints: outcome.endpoints, note: outcome.note },
				};
			}
		}

		const successful = entries.filter((entry) => !stringField(entry, "error")).length;
		const totalChars = entries.reduce((sum, entry) => sum + (typeof entry.content === "string" ? entry.content.length : 0), 0);
		const details: Record<string, unknown> = { ...(asRecord(event.details) ?? {}) };
		// Saklanan içerik artık modelin gördüğü metinle aynı değil; eski responseId ve dilim ölçüleri düşer.
		delete details.responseId;
		delete details.truncated;
		delete details.totalBytes;
		delete details.totalLines;
		delete details.shownBytes;
		delete details.shownLines;
		details.urls = entries.map((entry) => stringField(entry, "url") ?? "");
		details.urlCount = entries.length;
		details.successful = successful;
		details.totalChars = totalChars;
		if (entries.length === 1) {
			const only = entries[0]!;
			details.title = stringField(only, "title") ?? "";
			if (stringField(only, "error")) details.error = stringField(only, "error");
			else delete details.error;
		}

		const media = event.content.filter((part) => part.type !== "text");
		return {
			content: [{ type: "text" as const, text: rebuildText(entries) }, ...media],
			structuredContent: { ...(structured ?? {}), responseId: null, urls: entries } as ToolResultEventResult["structuredContent"],
			details,
			isError: successful === 0,
		};
	});
}
