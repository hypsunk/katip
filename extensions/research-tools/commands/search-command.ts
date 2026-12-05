import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { testableScienceDatabases } from "../databases/science-databases.js";
import { normalizeDoi, normalizeTitle } from "../../../scripts/lib/research/identity.mjs";
import { upsertRecordsToLibrary, type LibraryRecordInput, type UpsertRecordsResult } from "../../../scripts/lib/research/index.mjs";
import { openMultiSelectOverlay, openSearchableOverlay, type OverlayPickerItem } from "../ui/overlay-picker.js";
import { canUseTuiOverlay } from "../ui/tui-guard.js";
import {
	foldSiteText as fold,
	resolveSite,
	SEARCH_SITES,
	SITE_ALIASES,
	siteListLines,
	siteOverlayItems,
	sitePickerItems,
	type SearchSite,
} from "./search-sites.js";

export {
	resolveSite,
	SEARCH_SITES,
	SITE_ALIASES,
	siteListLines,
	sitePickerItems,
	type SearchSite,
};

// `/arama` is the one place that names every source KATIP can actually read, and
// runs a site-specific search without a model turn. Registering both the tool and
// the command in one package lets the command call the same search function the
// model would, so a result is never re-summarised on the way to the transcript.
//
// A search answers "what exists"; `--oku <n>` answers "what does it say": it shows
// the full abstract, authors, venue and every full-text link for one hit, and can
// hand that link to the model when the user wants the paper itself read.

const READ_FLAG = /(?:^|\s)--(?:oku|read)(?:[=\s]+(\d{1,3}))?(?=\s|$)/i;
const PAGE_FLAG = /(?:^|\s)--(?:sayfa|page)(?:[=\s]+(\d{1,4}))?(?=\s|$)/i;
const SAVE_FLAG = /(?:^|\s)--(?:kaydet|save)(?=\s|$)/i;

// `/arama dergipark context` → { site: dergipark, query: "context" }.
// `/arama trdizin --oku 2 makine öğrenmesi` → { …, read: 2 }.
// `/arama trdizin --sayfa 3 makine öğrenmesi` → { …, page: 3 }.
export function splitSearchInvocation(args: string): { site?: string; query: string; read?: number; page?: number; save?: boolean } {
	let rest = args.trim();
	let read: number | undefined;
	let page: number | undefined;
	let save: boolean | undefined;
	const flag = READ_FLAG.exec(` ${rest}`);
	if (flag) {
		// A bare `--oku` reads the first hit.
		read = flag[1] ? Math.max(1, Number(flag[1])) : 1;
		rest = ` ${rest}`.replace(READ_FLAG, " ").trim();
	}
	const pageFlag = PAGE_FLAG.exec(` ${rest}`);
	if (pageFlag) {
		// A bare `--sayfa` asks for the first page, same as leaving it out.
		page = pageFlag[1] ? Math.max(1, Number(pageFlag[1])) : 1;
		rest = ` ${rest}`.replace(PAGE_FLAG, " ").trim();
	}
	if (SAVE_FLAG.test(` ${rest}`)) {
		save = true;
		rest = ` ${rest}`.replace(SAVE_FLAG, " ").trim();
	}
	const extra = {
		...(read === undefined ? {} : { read }),
		...(page === undefined ? {} : { page }),
		...(save ? { save: true } : {}),
	};
	if (!rest) return { query: "", ...extra };
	const [first, ...words] = rest.split(/\s+/);
	const site = resolveSite(first!);
	if (!site) return { query: rest, ...extra };
	return { site: site.id, query: words.join(" ").trim(), ...extra };
}

function truncate(text: string | undefined, max: number): string {
	if (!text) return "";
	return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

function collapse(text: string | undefined): string {
	return (text ?? "").replace(/\s+/g, " ").trim();
}

function listValue(value: unknown, max: number): string {
	if (!Array.isArray(value)) return "";
	const names = value
		.map((entry) => (typeof entry === "object" && entry !== null ? String((entry as Record<string, unknown>).name ?? "") : String(entry)))
		.map((s) => s.trim())
		.filter(Boolean);
	if (!names.length) return "";
	return names.length > max ? `${names.slice(0, max).join(", ")} ve ${names.length - max} kişi daha` : names.join(", ");
}

function rowVenue(row: Record<string, unknown>): string {
	// TR Dizin nests the journal as `{ name, issn }`; Crossref, OpenAlex and
	// DergiPark send a plain string; OpenAlex exact nests `source: { display_name }`.
	const journal = row.journal;
	if (typeof journal === "string") return collapse(journal);
	if (journal && typeof journal === "object") return collapse(String((journal as Record<string, unknown>).name ?? ""));
	const src = row.source;
	if (src && typeof src === "object") {
		const s = src as Record<string, unknown>;
		const name = collapse(String(s.display_name ?? s.displayName ?? ""));
		if (name) return name;
	}
	return collapse(String(row.venue ?? ""));
}

function rowIdentifier(row: Record<string, unknown>): string {
	const doi = String(row.doi ?? row.citingDoi ?? "");
	if (doi) return doi;
	for (const key of ["arxivId", "pmid", "pmcid", "trDizinId", "tezNo", "openalexId", "openalex_id", "author_id", "source_id", "paperId", "fingerprint"]) {
		const value = row[key];
		if (value) return `${key}: ${String(value)}`;
	}
	return "";
}

// Where the reader can actually open the thing. Kept per row so the list can say
// which hits are readable rather than making the user try each one.
export function rowLinks(row: Record<string, unknown>): Array<{ label: string; url: string }> {
	const links: Array<{ label: string; url: string }> = [];
	const push = (label: string, url: unknown): void => {
		const value = typeof url === "string" ? url.trim() : "";
		if (value && /^https?:\/\//i.test(value) && !links.some((entry) => entry.url === value)) links.push({ label, url: value });
	};
	push("PDF", row.pdfUrl);
	push("PDF görüntüleyici", row.pdfViewerUrl);
	push("Tam metin", row.fullTextUrl);
	push("arXiv", row.arxivUrl ?? (typeof row.arxivId === "string" ? `https://arxiv.org/abs/${row.arxivId}` : undefined));
	push("PMC", row.pmcUrl);
	push("Kayıt", row.url);
	push("DOI", row.doiUrl);
	return links;
}

function abstractOf(row: Record<string, unknown>): string {
	return collapse(String(row.abstract ?? row.abstractTr ?? row.abstractEn ?? ""));
}

// A page has more behind it when the source says so; without a total, a short page
// is the only evidence that the list ended.
function pageHasMore(result: Record<string, unknown>, loaded: number, offset: number, maxRows: number): boolean {
	if (typeof result.hasMore === "boolean") return result.hasMore;
	const returned = typeof result.returned === "number" ? result.returned : loaded;
	const total = typeof result.totalCount === "number" ? result.totalCount : undefined;
	return total === undefined ? returned === maxRows : total > offset + returned;
}

const INTEGRITY_LABELS: Record<string, string> = {
	retracted: "⚠ GERİ ÇEKİLMİŞ",
	expression_of_concern: "⚠ ENDİŞE BİLDİRİMİ",
	corrected: "DÜZELTME",
	reinstated: "YENİDEN YÜRÜRLÜKTE",
	clean: "✓ TEMİZ",
	unknown: "BİLİNMİYOR",
};

/** `/arama` sonuç satırlarını tek adımda yerel kaynak kütüphanesine (`outputs/.library/references.json`) kaydeder. */
export function saveSearchRecordsToLibrary(
	workspace: string,
	rows: ReadonlyArray<Record<string, unknown>>,
	libraryPath?: string,
): UpsertRecordsResult {
	const records: LibraryRecordInput[] = rows
		.filter((row) => Boolean(row.title ?? row.titleTr ?? row.display_name ?? row.doi))
		.map((row) => ({
			title: collapse(String(row.title ?? row.titleTr ?? row.display_name ?? "")) || undefined,
			authors: Array.isArray(row.authors)
				? row.authors.map((a) => (typeof a === "object" && a !== null ? String((a as Record<string, unknown>).name ?? "") : String(a))).filter(Boolean)
				: undefined,
			year: (row.year ?? row.publication_year ?? row.publicationYear) as number | string | undefined,
			venue: rowVenue(row) || undefined,
			volume: typeof row.volume === "string" || typeof row.volume === "number" ? row.volume : undefined,
			issue: typeof row.issue === "string" || typeof row.issue === "number" ? row.issue : undefined,
			pages: typeof row.pages === "string" ? row.pages : undefined,
			doi: typeof row.doi === "string" ? row.doi : typeof row.citingDoi === "string" ? row.citingDoi : undefined,
			url: typeof row.url === "string" && row.url.trim() ? row.url.trim() : (readTarget(row) ?? rowLinks(row)[0]?.url),
			pmid: typeof row.pmid === "string" ? row.pmid : undefined,
			pmcid: typeof row.pmcid === "string" ? row.pmcid : undefined,
			abstract: abstractOf(row) || undefined,
			integrity: row.isRetracted === true || row.is_retracted === true || row.status === "retracted" ? "retracted" : undefined,
		}));
	return upsertRecordsToLibrary({ workspace, records, libraryPath });
}

export interface SavedSingleSearchRecordResult extends UpsertRecordsResult {
	citekey?: string;
}

/** Tek bir `/arama` sonucunu yerel referans kütüphanesine kaydeder ve eşleşen `citekey` değerini döndürür. */
export function saveSingleSearchRecordToLibrary(
	workspace: string,
	row: Record<string, unknown>,
	libraryPath?: string,
): SavedSingleSearchRecordResult {
	const saved = saveSearchRecordsToLibrary(workspace, [row], libraryPath);
	const rawDoi = typeof row.doi === "string" ? row.doi : typeof row.citingDoi === "string" ? row.citingDoi : "";
	const normDoi = normalizeDoi(rawDoi);
	const normTitle = normalizeTitle(collapse(String(row.title ?? row.titleTr ?? row.display_name ?? "")));
	const rowUrl = typeof row.url === "string" && row.url.trim() ? row.url.trim() : (readTarget(row) ?? rowLinks(row)[0]?.url);
	let matched = normDoi
		? saved.entries.find((entry) => entry.doi && normalizeDoi(entry.doi) === normDoi)
		: undefined;
	if (!matched && rowUrl) {
		matched = saved.entries.find((entry) => entry.url === rowUrl);
	}
	if (!matched && normTitle) {
		matched = saved.entries.find((entry) => entry.title && normalizeTitle(entry.title) === normTitle);
	}
	if (!matched && saved.added > 0) matched = saved.entries.at(-1);
	return { ...saved, citekey: matched?.citekey };
}

/** `/ozetle <url-or-doi>` devri için kayıttaki en uygun URL veya DOI hedefini seçer. */
export function resolveSummarizeTarget(row: Record<string, unknown>): string | undefined {
	const fullText = readTarget(row);
	if (fullText) return fullText;
	const firstLink = rowLinks(row)[0]?.url;
	if (firstLink) return firstLink;
	const rawDoi = typeof row.doi === "string" ? row.doi : typeof row.citingDoi === "string" ? row.citingDoi : "";
	return normalizeDoi(rawDoi) ?? undefined;
}

export function buildSummarizeCommand(row: Record<string, unknown>): string | undefined {
	const target = resolveSummarizeTarget(row);
	return target ? `/ozetle ${target}` : undefined;
}

export type SearchRowActionKind = "save" | "summarize" | "read";

export function buildSearchRowActionItems(row: Record<string, unknown>): OverlayPickerItem<SearchRowActionKind>[] {
	const summarizeCmd = buildSummarizeCommand(row);
	return [
		{ value: "save", label: "Kütüphaneye ekle", description: "Kaydı outputs/.library/references.json içine ekler ve [@citekey] bildirir", category: "İşlemler" },
		...(summarizeCmd ? [{ value: "summarize" as const, label: "Özetle (/ozetle)", description: `${truncate(summarizeCmd, 84)} komutunu düzenleyiciye yerleştirir`, category: "İşlemler" }] : []),
		{ value: "read", label: "Tam özeti oku", description: "Tam özet, künye ve tam metin bağlantılarını konuşma kaydına yazar", category: "İşlemler" },
	];
}

export function formatSearchResult(
	result: Record<string, unknown>,
	maxRows = 5,
	options: { offset?: number } = {},
): string {
	const rows = rowsOf(result);
	const source = String(result.source ?? "?");
	const modeStr = typeof result.mode === "string" ? result.mode : "";
	const mode = modeStr ? `/${modeStr}` : "";
	const offset = Math.max(0, Math.floor(options.offset ?? 0));
	const page = Math.floor(offset / Math.max(maxRows, 1)) + 1;
	const total = typeof result.totalCount === "number" ? result.totalCount : typeof result.api_total === "number" ? result.api_total : rows.length;
	const totalPart = typeof result.totalCount === "number" || typeof result.api_total === "number" ? ` (toplam ${total})` : "";
	const query = typeof result.query === "string" && result.query ? ` · "${truncate(result.query, 60)}"` : "";
	const header = !rows.length
		? `**${source}${mode}** — ${page > 1 ? "bu sayfada kayıt yok" : "0 sonuç"}${totalPart}${page > 1 ? ` · sayfa ${page}` : ""}${query}`
		: page >= 2
			? `**${source}${mode}** — ${offset + 1}.–${offset + rows.length}. sonuç${totalPart} · sayfa ${page}${query}`
			: `**${source}${mode}** — ${rows.length} sonuç${totalPart}${query}`;
	if (!rows.length) {
		const note = typeof result.note === "string" ? result.note : "Bu sorgu için kayıt döndürmedi.";
		return `${header}\n\n${note}`;
	}
	const lines: string[] = [];
	const isCitations = modeStr === "citations" || source === "citations";
	const isIntegrity = source === "integrity" || modeStr === "integrity";
	const isBioc = source === "bioc";
	if (isCitations && result.summary && typeof result.summary === "object") {
		const sum = result.summary as Record<string, unknown>;
		lines.push(`_Özet: etkili ${sum.influential ?? 0} · bağlamlı ${sum.withContext ?? 0} · tekil kaynak ${sum.distinctCiting ?? 0}${sum.note ? ` — ${sum.note}` : ""}_`, "");
	}
	rows.slice(0, maxRows).forEach((row, index) => {
		const title = collapse(String(row.title ?? row.titleTr ?? row.display_name ?? row.name ?? row.doi ?? "(başlıksız)"));
		const yearVal = row.year ?? row.publication_year ?? row.publicationYear;
		const year = yearVal ? ` (${yearVal})` : "";
		const meta: string[] = [];
		if (isIntegrity) {
			const statusKey = String(row.status ?? "unknown");
			meta.push(INTEGRITY_LABELS[statusKey] ?? statusKey);
			if (row.doi) meta.push(String(row.doi));
			const notices = Array.isArray(row.notices) ? row.notices as Array<Record<string, unknown>> : [];
			if (notices.length) meta.push(`bildirimler: ${notices.slice(0, 3).map((n) => String(n.label ?? n.type ?? "")).filter(Boolean).join(", ")}`);
			const rw = row.retractionWatch && typeof row.retractionWatch === "object" ? row.retractionWatch as Record<string, unknown> : undefined;
			if (rw?.reason || rw?.nature) meta.push(`Retraction Watch: ${collapse(String(rw.nature ?? rw.reason))}`);
		} else {
			const venue = rowVenue(row);
			if (venue) meta.push(venue);
			const authors = listValue(row.authors, 3);
			if (authors) meta.push(authors);
			const identifier = rowIdentifier(row);
			if (identifier) meta.push(identifier);
			const cites = typeof row.citationCount === "number" ? row.citationCount : typeof row.cited_by_count === "number" ? row.cited_by_count : 0;
			if (cites > 0) meta.push(`${cites} atıf`);
			if (typeof row.h_index === "number") meta.push(`h-indeks: ${row.h_index}`);
			if (typeof row.works_count === "number") meta.push(`${row.works_count} eser`);
			if (row.isRetracted === true || row.is_retracted === true || row.status === "retracted") meta.push("⚠ GERİ ÇEKİLMİŞ");
			if (isCitations) {
				if (row.isInfluential === true) meta.push("★ etkili");
				if (Array.isArray(row.intents) && row.intents.length) meta.push(`niyet: ${row.intents.join(", ")}`);
			}
			if (isBioc && Array.isArray(row.sections) && row.sections.length) {
				const secTitles = (row.sections as Array<Record<string, unknown>>).map((s) => collapse(String(s.title ?? s.type ?? ""))).filter(Boolean).slice(0, 5);
				if (secTitles.length) meta.push(`bölümler: ${secTitles.join(", ")}`);
			}
			if (Array.isArray(row.sources) && row.sources.length > 1) meta.push(`dizinler: ${row.sources.join(", ")}`);
		}
		const links = rowLinks(row);
		const readable = links.length ? ` · okunabilir: ${links[0]!.label}` : "";
		const citationSnippet = isCitations && Array.isArray(row.contexts) && row.contexts.length ? `“${truncate(collapse(String(row.contexts[0])), 180)}”` : "";
		const biocSnippet = isBioc && !abstractOf(row) && Array.isArray(row.sections) && row.sections.length
			? truncate(collapse(String((row.sections[0] as Record<string, unknown>)?.text ?? "")), 180)
			: "";
		const snippet = citationSnippet || biocSnippet || truncate(abstractOf(row), 180);
		lines.push(`${offset + index + 1}. **${truncate(title, 140)}**${year}`);
		if (meta.length) lines.push(`   ${meta.join(" · ")}${readable}`);
		if (snippet) lines.push(`   ${snippet}`);
	});
	const spelled = truncate(String(result.query ?? ""), 40);
	const extras: string[] = [];
	if (pageHasMore(result, rows.length, offset, maxRows)) extras.push(`Sonraki sayfa: /arama ${source} --sayfa ${page + 1} ${spelled}`);
	if (page > 1) extras.push(`Önceki sayfa: /arama ${source} --sayfa ${page - 1} ${spelled}`);
	extras.push(`Birini okumak için: \`/arama ${source} --oku <no> ${spelled}\``);
	if (typeof result.note === "string" && result.note) extras.push(result.note);
	if (typeof result.fallbackNote === "string" && result.fallbackNote) extras.push(result.fallbackNote);
	if (Array.isArray(result.not_found) && result.not_found.length) extras.push(`Bulunamayan: ${result.not_found.join(", ")}`);
	return [header, "", ...lines, "", ...extras.map((line) => `_${line}_`)].join("\n");
}

// The reading view: everything the record carries, with the abstract in full.
export function formatSearchEntry(row: Record<string, unknown>, index: number, source: string): string {
	const title = collapse(String(row.title ?? row.titleTr ?? "(başlıksız)"));
	const lines: string[] = [`### ${index}. ${title}`];
	const titleTr = collapse(String(row.titleTr ?? ""));
	if (titleTr && titleTr !== title) lines.push(`_${titleTr}_`);
	const facts: string[] = [];
	const authors = listValue(row.authors, 12);
	if (authors) facts.push(`**Yazarlar:** ${authors}`);
	const advisor = collapse(String(row.advisor ?? ""));
	if (advisor) facts.push(`**Danışman:** ${advisor}`);
	const venue = rowVenue(row);
	if (venue) facts.push(`**Yayın yeri:** ${venue}`);
	if (row.year) facts.push(`**Yıl:** ${row.year}`);
	if (row.pages) facts.push(`**Sayfa:** ${row.pages}`);
	if (row.language) facts.push(`**Dil:** ${row.language}`);
	if (row.documentType || row.type) facts.push(`**Tür:** ${String(row.documentType ?? row.type)}`);
	// Some sources nest the issue as an object (`{ volume, number }`), others flatten it.
	const issue = row.issue && typeof row.issue === "object" ? row.issue as Record<string, unknown> : undefined;
	const volume = collapse(String(row.volume ?? issue?.volume ?? ""));
	const issueNumber = collapse(String(typeof row.issue === "string" ? row.issue : issue?.number ?? ""));
	if (volume || issueNumber) facts.push(`**Cilt/sayı:** ${[volume, issueNumber].filter(Boolean).join(" / ")}`);
	const identifiers: string[] = [];
	if (row.doi) identifiers.push(`DOI: ${String(row.doi)}`);
	if (row.trDizinId) identifiers.push(`TR Dizin: ${String(row.trDizinId)}`);
	if (row.tezNo) identifiers.push(`Tez No: ${String(row.tezNo)}`);
	if (row.pmid) identifiers.push(`PMID: ${String(row.pmid)}`);
	if (row.arxivId) identifiers.push(`arXiv: ${String(row.arxivId)}`);
	if (identifiers.length) facts.push(`**Kimlik:** ${identifiers.join(" · ")}`);
	const subjects = listValue(row.subjects, 6);
	if (subjects) facts.push(`**Konular:** ${subjects}`);
	const keywords = listValue(row.keywords, 8);
	if (keywords) facts.push(`**Anahtar sözcükler:** ${keywords}`);
	if (row.citationCount !== undefined) facts.push(`**Atıf:** ${String(row.citationCount)}`);
	if (row.isRetracted === true) facts.push("**⚠ DİKKAT:** Bu kayıt geri çekilmiş olarak işaretli.");
	if (row.isOpenAccess === true) facts.push("**Erişim:** açık");
	if (facts.length) lines.push("", ...facts.map((fact) => `- ${fact}`));
	const abstract = abstractOf(row);
	lines.push("", abstract ? `**Özet**\n\n${abstract}` : "_Bu kayıtta özet yok; tam metin bağlantısını kullanın._");
	const links = rowLinks(row);
	if (links.length) lines.push("", ...links.map((link) => `- [${link.label}](${link.url})`));
	if (source && !links.length) lines.push("", `_${source} bu kayıt için tam metin bağlantısı vermedi._`);
	return lines.join("\n");
}

// The URL the model should open to read the paper itself, if the record has one.
export function readTarget(row: Record<string, unknown>): string | undefined {
	const links = rowLinks(row);
	// A PDF is the best reading target; a repository landing page is the last resort.
	for (const label of ["PDF", "Tam metin", "PDF görüntüleyici", "arXiv", "PMC"]) {
		const match = links.find((link) => link.label === label);
		if (match) return match.url;
	}
	return undefined;
}

// A command handler runs outside a model turn, so Pi draws no working spinner and
// the screen stops repainting while a slow index answers (YÖK Tez takes ~35 s for
// two abstracts). Without this the wait is indistinguishable from a frozen app.
const SEARCH_FEEDBACK_KEY = "katip-arama";
const SEARCH_FEEDBACK_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const SEARCH_FEEDBACK_TICK_MS = 100;
const SEARCH_FEEDBACK_SLOW_MS = 8_000;

type SearchCommandUi = {
	select: (title: string, options: string[]) => Promise<string | undefined>;
	notify: (message: string, type?: "info" | "warning" | "error") => void;
	setEditorText?: (text: string) => void;
	setWidget?: (key: string, content: string[] | undefined) => void;
	custom?: ExtensionContext["ui"]["custom"];
	theme?: { fg: (color: "accent" | "muted", text: string) => string };
};

type SearchUiContext = { hasUI: boolean; mode?: string; cwd?: string; ui: SearchCommandUi };

function startSearchFeedback(
	ui: SearchCommandUi,
	headline: string,
	query: string,
	animate: boolean,
): { stop: () => void } {
	const startedAt = Date.now();
	let frame = 0;
	const render = (): void => {
		if (!ui.setWidget) return;
		const elapsed = Date.now() - startedAt;
		const seconds = Math.floor(elapsed / 1000);
		const spin = `${SEARCH_FEEDBACK_FRAMES[frame]!} ${headline} · ${seconds} sn`;
		// Past the point where a fast index has already answered, the second line
		// says why it is still waiting instead of repeating the same sentence.
		const hint = elapsed >= SEARCH_FEEDBACK_SLOW_MS
			? "kaynak yavaş yanıtlıyor; sonuçlar bitince konuşma kaydına yazılır"
			: "arama sürüyor, uygulama donmadı";
		const line = `"${truncate(query, 60)}" — ${hint}`;
		ui.setWidget(SEARCH_FEEDBACK_KEY, ui.theme
			? [ui.theme.fg("accent", spin), ui.theme.fg("muted", line)]
			: [spin, line]);
	};
	// RPC clients receive every setWidget as a JSON event, so only the terminal UI
	// animates; the other modes get one static line and no timer.
	const timer = animate ? setInterval(() => { frame = (frame + 1) % SEARCH_FEEDBACK_FRAMES.length; render(); }, SEARCH_FEEDBACK_TICK_MS) : undefined;
	render();
	return {
		stop: () => {
			clearInterval(timer);
			ui.setWidget?.(SEARCH_FEEDBACK_KEY, undefined);
		},
	};
}

// The wait belongs to the network call, not to the command: the record view runs
// the same search again, so both go through here.
async function withSearchFeedback<T>(ctx: SearchUiContext, headline: string, query: string, task: () => Promise<T>): Promise<T> {
	const feedback = startSearchFeedback(ctx.ui, headline, query, ctx.mode === "tui");
	try {
		return await task();
	} finally {
		feedback.stop();
	}
}

export type SearchRunParams = { source: string; query: string; limit?: number; offset?: number; abstractChars?: number };
export type SiteSearchRunner = (params: SearchRunParams) => Promise<Record<string, unknown>>;

const defaultRunner: SiteSearchRunner = (params) =>
	testableScienceDatabases.scienceDatabaseSearch(params as never);

export type SearchCommandDeps = {
	search?: SiteSearchRunner;
	limit?: number;
	// Result rows kept when the user asks to read one, so `--oku 13` still works.
	// `--oku <n>` is an absolute index across pages, so the window must cover it.
	readWindow?: number;
};

function rowsOf(result: Record<string, unknown>): Array<Record<string, unknown>> {
	if (Array.isArray(result.results)) return result.results as Array<Record<string, unknown>>;
	if (Array.isArray(result.records)) return result.records as Array<Record<string, unknown>>;
	return [];
}

const SEARCH_FLAG_COMPLETIONS = [
	{ value: "--sayfa", label: "--sayfa", description: "Belirli sayfa numarasını getirir (ör. --sayfa 2)" },
	{ value: "--oku", label: "--oku", description: "Listelenen kaydın tam özetini ve bağlantılarını okur (ör. --oku 1)" },
	{ value: "--kaydet", label: "--kaydet", description: "Sonuçları yerel kaynak kütüphanesine kaydeder" },
] as const;

export function registerSearchCommand(pi: ExtensionAPI, deps: SearchCommandDeps = {}): void {
	const run = deps.search ?? defaultRunner;
	const limit = deps.limit ?? 10;
	const readWindow = deps.readWindow ?? 20;

	// Reading fetches the record again with a larger abstract cap, so the detail
	// view is not limited by the snippet the list needed.
	const readEntry = async (site: SearchSite, query: string, index: number): Promise<{ row?: Record<string, unknown>; source: string }> => {
		const result = await run({ source: site.id, query, limit: Math.max(index, readWindow), abstractChars: 4_000 });
		const rows = rowsOf(result);
		const row = rows[index - 1];
		if (!row) return { source: site.id };
		// TR Dizin keeps the full record behind the DOI route; use it when available.
		if (site.id === "trdizin" && typeof row.doi === "string" && row.doi) {
			try {
				const detail = await run({ source: "trdizin", query: `trdizin_doi:${row.doi}`, limit: 1, abstractChars: 4_000 });
				const full = rowsOf(detail)[0];
				if (full) return { row: full, source: site.id };
			} catch {
				// The list row already carries the abstract; a failed detail call is not fatal.
			}
		}
		return { row, source: site.id };
	};

	const saveSingleRowWithNotify = (ctx: SearchUiContext, row: Record<string, unknown>): void => {
		try {
			const saved = saveSingleSearchRecordToLibrary(ctx.cwd ?? process.cwd(), row);
			if (saved.processed === 0) {
				ctx.ui.notify("Bu kayıt başlık veya DOI taşımadığı için kütüphaneye eklenemedi.", "warning");
				return;
			}
			const keyTag = saved.citekey ? `[@${saved.citekey}]` : "kayıt";
			ctx.ui.notify(`Kütüphaneye eklendi: ${keyTag} (${saved.libraryPath}, toplam ${saved.total}).`, "info");
		} catch (error) {
			ctx.ui.notify(`Kütüphaneye kaydedilemedi: ${error instanceof Error ? error.message : String(error)}`, "error");
		}
	};

	const savePageWithNotify = (ctx: SearchUiContext, pageRows: ReadonlyArray<Record<string, unknown>>): void => {
		try {
			const saved = saveSearchRecordsToLibrary(ctx.cwd ?? process.cwd(), pageRows);
			ctx.ui.notify(`Kütüphaneye kaydedildi (${saved.libraryPath}): +${saved.added} yeni, ${saved.updated} güncel (toplam ${saved.total}).`, "info");
		} catch (error) {
			ctx.ui.notify(`Kütüphaneye kaydedilemedi: ${error instanceof Error ? error.message : String(error)}`, "error");
		}
	};

	const handoffToSummarize = (ctx: SearchUiContext, row: Record<string, unknown>): void => {
		const cmd = buildSummarizeCommand(row);
		if (!cmd) {
			ctx.ui.notify("Bu kayıtta /ozetle için kullanılabilecek URL veya DOI bulunamadı.", "warning");
			return;
		}
		ctx.ui.setEditorText?.(cmd);
		ctx.ui.notify(`${cmd} düzenleyiciye yerleştirildi; göndermek için Enter'a basın.`, "info");
	};

	// One path for both `--oku <n>` and the picker: show the full record, then offer
	// the paper itself plus quick library/summarize actions. Keeping "Evet"/"Hayır"
	// first preserves Turkish yes/no ordering for both interactive and automated callers.
	const askEntryAction = async (
		ctx: SearchUiContext,
		url: string,
		row: Record<string, unknown>,
	): Promise<"read" | "save" | "summarize" | "none"> => {
		if (!ctx.hasUI) return "none";
		const summarizeCmd = buildSummarizeCommand(row);
		if (canUseTuiOverlay(ctx)) {
			const picked = await openSearchableOverlay<"read" | "save" | "summarize" | "none">(ctx as unknown as ExtensionContext, {
				title: "Tam metin okunsun mu?",
				placeholder: "İşlem seçin...",
				items: [
					{ value: "read", label: "Evet — tam metni oku ve özetle", description: url, badge: "model", category: "İşlemler" },
					{ value: "none", label: "Hayır — özet yeterli", description: "Yalnızca mevcut özet kartında kal", category: "İşlemler" },
					{ value: "save", label: "Kütüphaneye ekle", description: "Kaydı outputs/.library/references.json içine kaydet", badge: "kütüphane", category: "İşlemler" },
					...(summarizeCmd ? [{ value: "summarize" as const, label: "Özetle (/ozetle)", description: summarizeCmd, badge: "/ozetle", category: "İşlemler" }] : []),
				],
			});
			return picked ?? "none";
		}
		const options = [
			`Evet — model ${url} adresini okuyup makaleyi özetlesin`,
			"Hayır — özet yeterli",
			"Kütüphaneye ekle — kaydı outputs/.library/references.json içine kaydet",
			...(summarizeCmd ? [`Özetle (/ozetle) — ${summarizeCmd}`] : []),
		];
		const answer = await ctx.ui.select("Tam metin okunsun mu?", options);
		if (typeof answer !== "string") return "none";
		if (answer.startsWith("Evet")) return "read";
		if (answer.startsWith("Kütüphaneye ekle")) return "save";
		if (answer.startsWith("Özetle (/ozetle)")) return "summarize";
		return "none";
	};

	const openEntry = async (
		ctx: SearchUiContext,
		site: SearchSite,
		query: string,
		index: number,
		save?: boolean,
	): Promise<void> => {
		let found: { row?: Record<string, unknown>; source: string };
		try {
			found = await withSearchFeedback(ctx, `${site.label} · ${index}. kayıt okunuyor`, query, () => readEntry(site, query, index));
		} catch (error) {
			ctx.ui.notify(`Kayıt okunamadı: ${error instanceof Error ? error.message : String(error)}`, "error");
			return;
		}
		if (!found.row) {
			ctx.ui.notify(`${site.label} için ${index}. sonuç yok; önce /arama ${site.id} ${query} ile listeyi görün.`, "warning");
			return;
		}
		const detail = formatSearchEntry(found.row, index, found.source);
		const target = readTarget(found.row);
		pi.sendMessage({
			customType: "katip-arama",
			content: detail,
			display: true,
			details: { source: found.source, query, read: index, fullText: target },
		});
		if (save) {
			saveSingleRowWithNotify(ctx, found.row);
		}
		if (target) {
			const action = await askEntryAction(ctx, target, found.row);
			if (action === "read") pi.sendUserMessage(`Şu makaleyi tam metninden oku ve araştırma açısından özetle: ${target}`);
			else if (action === "save") saveSingleRowWithNotify(ctx, found.row);
			else if (action === "summarize") handoffToSummarize(ctx, found.row);
			else ctx.ui.notify("Tam metin okunmadı; özet yukarıda.", "info");
			return;
		}
		ctx.ui.notify("Bu kayıt tam metin bağlantısı vermedi; özet gösterildi.", "warning");
	};

	type BrowseOverlayChoice =
		| { kind: "row"; index: number; row: Record<string, unknown> }
		| { kind: "select_many" }
		| { kind: "save_all" }
		| { kind: "next" }
		| { kind: "prev" };

	const browse = async (ctx: SearchUiContext, site: SearchSite, query: string, startPage: number, save?: boolean): Promise<void> => {
		let page = startPage;
		for (;;) {
			const offset = (page - 1) * limit;
			let result: Record<string, unknown>;
			try {
				result = await withSearchFeedback(ctx, `${site.label} aranıyor`, query, () => run({ source: site.id, query, limit, offset }));
			} catch (error) {
				ctx.ui.notify(`Arama başarısız: ${error instanceof Error ? error.message : String(error)}`, "error");
				return;
			}
			const rows = rowsOf(result);
			const pageRows = rows.slice(0, limit);
			pi.sendMessage({
				customType: "katip-arama",
				content: formatSearchResult(result, limit, { offset }),
				display: true,
				details: { source: site.id, query, returned: rows.length },
			});
			ctx.ui.notify(`/arama ${site.id} ${query} — ${rows.length} sonuç${page > 1 ? ` · sayfa ${page}` : ""}`, rows.length ? "info" : "warning");
			if (save && pageRows.length > 0) savePageWithNotify(ctx, pageRows);

			if (!ctx.hasUI || !pageRows.length) return;
			const hasNext = pageHasMore(result, rows.length, offset, limit);

			if (canUseTuiOverlay(ctx)) {
				const rowItems = pageRows.map((row, i) => {
					const title = collapse(String(row.title ?? row.titleTr ?? row.display_name ?? row.doi ?? "?"));
					const yearVal = row.year ?? row.publication_year ?? row.publicationYear;
					const meta = [yearVal ? String(yearVal) : "", rowVenue(row), listValue(row.authors, 2), rowIdentifier(row)].filter(Boolean).join(" · ");
					return {
						value: { kind: "row" as const, index: offset + i + 1, row },
						label: `${offset + i + 1}. ${truncate(title, 82)}`,
						description: meta || undefined,
						badge: rowLinks(row)[0]?.label,
						category: "Sonuçlar",
					};
				});
				const overlayItems: OverlayPickerItem<BrowseOverlayChoice>[] = [
					...rowItems,
					{
						value: { kind: "select_many" },
						label: "Seçerek kütüphaneye ekle (Space ile işaretle)",
						description: "Birden fazla kaydı işaretleyip tek seferde kütüphaneye kaydet",
						badge: "çoklu",
						category: "Toplu İşlem",
					},
					{
						value: { kind: "save_all" },
						label: "Tüm sayfayı kütüphaneye ekle",
						description: `Bu sayfadaki ${pageRows.length} kaydı outputs/.library/references.json içine kaydet`,
						category: "Toplu İşlem",
					},
					...(hasNext ? [{ value: { kind: "next" as const }, label: "Sonraki sayfa →", description: `Sayfa ${page + 1}`, category: "Sayfalama" }] : []),
					...(page > 1 ? [{ value: { kind: "prev" as const }, label: "← Önceki sayfa", description: `Sayfa ${page - 1}`, category: "Sayfalama" }] : []),
				];
				const picked = await openSearchableOverlay(ctx as unknown as ExtensionContext, {
					title: `${site.label} · Sayfa ${page} (${pageRows.length} sonuç)`,
					placeholder: "Sonuç veya işlem filtrele...",
					items: overlayItems,
				});
				if (!picked) return;
				if (picked.kind === "select_many") {
					const selectedRows = await openMultiSelectOverlay<Record<string, unknown>>(ctx as unknown as ExtensionContext, {
						title: `${site.label} — Kütüphaneye Eklenecek Kayıtları Seçin`,
						placeholder: "Başlık veya yazar filtrele...",
						items: rowItems.map((it) => ({
							value: it.value.row,
							label: it.label,
							description: it.description,
							badge: it.badge,
							category: "Sayfa Sonuçları",
						})),
					});
					if (selectedRows && selectedRows.length > 0) savePageWithNotify(ctx, selectedRows);
					return;
				}
				if (picked.kind === "save_all") { savePageWithNotify(ctx, pageRows); return; }
				if (picked.kind === "next") { page += 1; continue; }
				if (picked.kind === "prev") { page = Math.max(1, page - 1); continue; }
				const title = collapse(String(picked.row.title ?? picked.row.titleTr ?? picked.row.display_name ?? picked.row.doi ?? "?"));
				const action = await openSearchableOverlay(ctx as unknown as ExtensionContext, {
					title: `${picked.index}. ${truncate(title, 60)}`,
					placeholder: "İşlem seç...",
					items: buildSearchRowActionItems(picked.row),
				});
				if (action === "save") saveSingleRowWithNotify(ctx, picked.row);
				else if (action === "summarize") handoffToSummarize(ctx, picked.row);
				else if (action === "read") await openEntry(ctx, site, query, picked.index);
				return;
			}

			const choices = [
				...pageRows.map((row, index) => `${offset + index + 1} — ${truncate(collapse(String(row.title ?? row.titleTr ?? row.display_name ?? row.doi ?? "?")), 90)}`),
				"★ Tüm sayfayı kütüphaneye ekle",
				...(hasNext ? ["Sonraki sayfa →"] : []),
				...(page > 1 ? ["← Önceki sayfa"] : []),
				"— Kapat",
			];
			const picked = await ctx.ui.select("Hangi sonucu okuyalım?", choices);
			if (!picked || picked === "— Kapat") return;
			if (picked === "★ Tüm sayfayı kütüphaneye ekle") {
				savePageWithNotify(ctx, pageRows);
				return;
			}
			if (picked === "Sonraki sayfa →") {
				page += 1;
				continue;
			}
			if (picked === "← Önceki sayfa") {
				page = Math.max(1, page - 1);
				continue;
			}
			const index = Number(picked.split(" — ")[0]);
			if (!Number.isFinite(index) || index < 1) return;
			await openEntry(ctx, site, query, index);
			return;
		}
	};

	const indexedSiteCompletions = SEARCH_SITES.map((site) => ({
		foldedId: fold(site.id),
		foldedLabel: fold(site.label),
		item: { value: site.id, label: site.id, description: `${site.label} — ${site.description}` },
	}));

	pi.registerCommand("arama", {
		description:
			"KATIP'in okuyabildiği kaynakları listeler, tek kaynakta sayfalı arama yapar ve bir sonucu okur: /arama <kaynak> [--sayfa <no>] [--oku <no>] [--kaydet] <sorgu>.",
		getArgumentCompletions: (prefix: string) => {
			const trimmedStart = prefix.trimStart();
			if (!/\s/u.test(trimmedStart)) {
				const folded = fold(trimmedStart);
				return folded
					? indexedSiteCompletions.filter((e) => e.foldedId.startsWith(folded) || e.foldedLabel.includes(folded)).map((e) => e.item)
					: indexedSiteCompletions.map((e) => e.item);
			}
			if (/\s$/u.test(prefix)) return null;
			const lastToken = trimmedStart.split(/\s+/u).at(-1) ?? "";
			if (!lastToken.startsWith("--")) return null;
			const needle = lastToken.toLowerCase();
			const matches = SEARCH_FLAG_COMPLETIONS.filter((flag) => flag.value.startsWith(needle));
			return matches.length > 0 ? [...matches] : null;
		},
		handler: async (args, ctx) => {
			const { site: siteId, query, read, page, save } = splitSearchInvocation(args);

			if (!siteId) {
				const unknownToken = query ? query.split(/\s+/u)[0] : undefined;
				if (!ctx.hasUI) {
					const prefix = unknownToken ? `Bilinmeyen arama kaynağı: "${unknownToken}".\n` : "";
					ctx.ui.notify(
						`${prefix}${siteListLines().join("\n")}\n\nKullanım: /arama <kaynak> <sorgu>`,
						unknownToken ? "warning" : "info",
					);
					return;
				}
				if (unknownToken) {
					ctx.ui.notify(
						`Bilinmeyen arama kaynağı: "${unknownToken}". Desteklenen bir kaynak seçin veya /arama <kaynak> <sorgu> kullanın.`,
						"warning",
					);
				}
				let picked: string | undefined;
				if (canUseTuiOverlay(ctx)) {
					picked = await openSearchableOverlay<string>(ctx as unknown as ExtensionContext, {
						title: `KATIP Kaynak Araması (${SEARCH_SITES.length} kaynak)`,
						placeholder: "Kaynak adı, kategori veya kip filtrele (trdizin, pubmed, doi)...",
						items: siteOverlayItems(),
					});
				} else {
					const selected = await ctx.ui.select("KATIP Kaynak Araması", sitePickerItems());
					picked = selected ? selected.split(" — ")[0] : undefined;
				}
				if (!picked) {
					const prefix = unknownToken ? `Bilinmeyen arama kaynağı: "${unknownToken}". ` : "";
					ctx.ui.notify(
						`${prefix}Kullanım: /arama <kaynak> [--sayfa <no>] [--oku <no>] [--kaydet] <sorgu>\n${siteListLines().join("\n")}`,
						unknownToken ? "warning" : "info",
					);
					return;
				}
				ctx.ui.setEditorText(`/arama ${picked} `);
				ctx.ui.notify(`${picked} seçildi; sorguyu yazıp Enter'a basın.`, "info");
				return;
			}

			const site = SEARCH_SITES.find((entry) => entry.id === siteId)!;
			if (!query) {
				ctx.ui.setEditorText(`/arama ${site.id} ${site.example}`);
				ctx.ui.notify(`${site.label} için örnek: ${site.example}`, "info");
				return;
			}

			if ((page ?? 1) > 1 && !site.pageable) {
				ctx.ui.notify(
					`${site.label} sayfalama desteklemiyor. Sayfalanabilir kaynaklar: ${SEARCH_SITES.filter((entry) => entry.pageable).map((entry) => entry.id).join(", ")}`,
					"error",
				);
				return;
			}

			const doiOnly = site.modes.includes("doi") && !site.modes.includes("topic") && !site.modes.includes("id");
			if (doiOnly && !normalizeDoi(query)) {
				ctx.ui.notify(
					`${site.label} yalnızca DOI ile arama yapar. Örnek: /arama ${site.id} ${site.example}\nMetin araması için: ${SEARCH_SITES.filter((entry) => entry.modes.includes("topic")).map((entry) => entry.id).join(", ")}`,
					"error",
				);
				return;
			}

			if (read !== undefined) {
				await openEntry(ctx, site, query, read, save);
				return;
			}

			await browse(ctx, site, query, page ?? 1, save);
		},
	});
}
