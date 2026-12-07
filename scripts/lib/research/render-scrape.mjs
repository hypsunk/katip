// `/scrape` deterministik kaynak taraması rapor ve köken dosyası üreticisi.
import {
	closeSync,
	existsSync,
	fsyncSync,
	lstatSync,
	mkdtempSync,
	openSync,
	renameSync,
	rmSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

import { formatBibliography, formatSingleReference, normalizeCitationStyle, normalizeCslLocale, parseCslAuthorName } from "./csl-formatter.mjs";
import { lintRenderedReport } from "./output-linter.mjs";
import { ResearchError, ensureDir, resolveWorkspacePath, sha256 } from "./workspace.mjs";

export const SCRAPE_DISCOVERY_CHANNELS = [
	"semanticscholar",
	"openalex",
	"crossref",
	"pubmed",
	"europepmc",
	"trdizin",
	"yoktez",
	"dergipark",
	"doaj",
	"core",
	"biorxiv",
	"medrxiv",
];

export const EN_ONLY_DISCOVERY_CHANNELS = [
	"semanticscholar",
	"pubmed",
	"europepmc",
	"biorxiv",
	"medrxiv",
	"crossref",
	"datacite",
	"osf",
	"zenodo",
	"clinicaltrials",
	"dblp",
	"eric",
	"chemrxiv",
	"eartharxiv",
	"psyarxiv",
	"socarxiv",
	"lens",
	"dimensions",
];

export const MULTILINGUAL_DISCOVERY_CHANNELS = [
	"openalex",
	"trdizin",
	"yoktez",
	"dergipark",
	"doaj",
	"core",
	"openaire",
	"harman",
];

export const SCRAPE_EXTENDED_DISCOVERY_CHANNELS = [
	...SCRAPE_DISCOVERY_CHANNELS,
	"openaire",
	"datacite",
	"harman",
	"osf",
	"zenodo",
	"clinicaltrials",
	"dblp",
	"eric",
	"chemrxiv",
	"eartharxiv",
	"psyarxiv",
	"socarxiv",
	"lens",
	"dimensions",
];

export const SCRAPE_DOI_MATRIX_CHANNELS = [
	"crossref",
	"openalex",
	"trdizin",
	"dergipark",
	"doaj",
	"core",
	"biorxiv",
	"medrxiv",
	"pubmed",
	"europepmc",
	"arxiv",
	"scidb",
	"unpaywall",
	"iascholar",
];

function escapeCell(value) {
	return String(value ?? "")
		.replace(/\r?\n/gu, " ")
		.replace(/\s+/gu, " ")
		.replace(/\|/gu, "\\|")
		.trim();
}

/** Scrape paketini oluşturan beş dosya; `report` hem rezervasyon hem tamamlanma işaretidir. */
const SCRAPE_BUNDLE_SPECS = [
	{ key: "report", suffix: "-scrape.md", label: "scrape raporu" },
	{ key: "provenance", suffix: "-scrape.provenance.md", label: "scrape kaynak kökeni" },
	{ key: "bib", suffix: "-scrape.bib", label: "scrape BibTeX kaynakçası" },
	{ key: "json", suffix: "-scrape.json", label: "scrape CSL-JSON verisi" },
	{ key: "csv", suffix: "-scrape.csv", label: "scrape CSV tablosu" },
];

function resolveScrapeBundle(workspaceRoot, candidateSlug, reportPath) {
	const bundle = {
		slug: candidateSlug,
		reportPath:
			reportPath ??
			resolveWorkspacePath({
				workspaceRoot,
				target: join("outputs", `${candidateSlug}-scrape.md`),
				label: "scrape raporu",
			}),
	};
	for (const spec of SCRAPE_BUNDLE_SPECS) {
		if (spec.key === "report") continue;
		bundle[`${spec.key}Path`] = resolveWorkspacePath({
			workspaceRoot,
			target: join("outputs", `${candidateSlug}${spec.suffix}`),
			label: spec.label,
		});
	}
	return bundle;
}

/**
 * `reportPath` dosyasını `wx` ile atomik olarak sahiplenir; aynı slug için yarışan
 * ikinci çağrı EEXIST alır ve bir sonraki `-N` ekine geçer. Diğer dört dosyadan
 * biri eski bir koşudan duruyorsa rezervasyon geri alınır, ek dolu sayılır.
 */
function reserveScrapeBundle(workspaceRoot, candidateSlug) {
	const reportPath = resolveWorkspacePath({
		workspaceRoot,
		target: join("outputs", `${candidateSlug}-scrape.md`),
		label: "scrape raporu",
	});
	ensureDir(dirname(reportPath.absolute));
	let handle;
	try {
		handle = openSync(reportPath.absolute, "wx");
	} catch (error) {
		if (error?.code === "EEXIST") return null;
		throw error;
	}
	closeSync(handle);
	try {
		const bundle = resolveScrapeBundle(workspaceRoot, candidateSlug, reportPath);
		const siblingTaken = SCRAPE_BUNDLE_SPECS.some(
			(spec) => spec.key !== "report" && existsSync(bundle[`${spec.key}Path`].absolute),
		);
		if (siblingTaken) {
			removeFileQuietly(bundle.reportPath.absolute);
			return null;
		}
		return bundle;
	} catch (error) {
		removeFileQuietly(reportPath.absolute);
		throw error;
	}
}

function removeFileQuietly(path) {
	try {
		unlinkSync(path);
	} catch {
		// dosya zaten yok veya başka bir süreç tarafından alınmış olabilir
	}
}

/**
 * Var olan `outputs/<slug>-scrape.{md,provenance.md,bib,json,csv}` dosyalarından
 * hiçbirini ezmeden ilk boş ortak eki (`-2`, `-3`, …) atomik olarak rezerve eder.
 * Rezerve edilen `.md` dosyası boş bırakılır; `writeScrapeBundle` onu gerçek içerikle değiştirir.
 */
export function allocateScrapePaths(workspaceRoot, baseSlug) {
	const initial = reserveScrapeBundle(workspaceRoot, baseSlug);
	if (initial) return initial;
	for (let suffix = 2; suffix < 1000; suffix += 1) {
		const candidate = reserveScrapeBundle(workspaceRoot, `${baseSlug}-${suffix}`);
		if (candidate) return candidate;
	}
	throw new ResearchError("E_SCRAPE_SLUG_EXHAUSTED", `"${baseSlug}" için boş scrape dosya eki bulunamadı.`);
}

/**
 * Scrape paketini (rapor, köken ve isteğe bağlı bib/json/csv) tek seferde yazar.
 * Dosyalar önce `outputs` içindeki geçici dizine yazılıp fsync edilir, sonra
 * yerlerine taşınır; rapor en son taşınır. Hata durumunda taşınmış dosyalar ve
 * `allocateScrapePaths` rezervasyonu temizlenir, geçici dizin kaldırılır:
 * diskte yarım paket kalmaz.
 */
export function writeScrapeBundle(allocated, contents) {
	if (!allocated || typeof allocated !== "object") {
		throw new ResearchError("E_SCRAPE_BUNDLE_INVALID", "scrape paketi için allocateScrapePaths çıktısı gerekli.");
	}
	const entries = [];
	for (const spec of SCRAPE_BUNDLE_SPECS) {
		const content = contents?.[spec.key];
		if (content === undefined) continue;
		const target = allocated[`${spec.key}Path`]?.absolute;
		if (typeof target !== "string" || target.length === 0) {
			throw new ResearchError("E_SCRAPE_BUNDLE_INVALID", `scrape paketinde "${spec.key}" için hedef yol yok.`);
		}
		entries.push({ key: spec.key, path: target, content });
	}
	if (entries.length === 0) {
		throw new ResearchError("E_SCRAPE_BUNDLE_INVALID", "scrape paketi en az bir dosya içermeli.");
	}

	const removeEmptyReservation = (targetPath) => {
		if (typeof targetPath !== "string" || !targetPath) return;
		try {
			const stat = lstatSync(targetPath);
			if (stat.isFile() && stat.size === 0) removeFileQuietly(targetPath);
		} catch {
			// hedef hiç oluşmamış olabilir
		}
	};

	// Dolu bir hedefin üzerine yazmak yasak: yalnızca boş rezervasyon dosyaları kabul edilir.
	for (const entry of entries) {
		if (!existsSync(entry.path)) continue;
		const stat = lstatSync(entry.path);
		if (!stat.isFile() || stat.size > 0) {
			removeEmptyReservation(allocated.reportPath?.absolute);
			throw new ResearchError("E_SCRAPE_BUNDLE_EXISTS", `scrape paketi hedefi dolu: ${entry.path}`);
		}
	}

	const directory = dirname(entries[0].path);
	ensureDir(directory);
	// Aynı dizinde hazırla: rename aynı dosya sistemi üzerinde kalır.
	const staging = mkdtempSync(join(directory, ".scrape-bundle-"));
	const renamed = [];
	try {
		for (const entry of entries) {
			const handle = openSync(join(staging, basename(entry.path)), "wx");
			try {
				writeSync(handle, entry.content);
				fsyncSync(handle);
			} finally {
				closeSync(handle);
			}
		}
		const ordered = [...entries].sort((a, b) => (a.key === "report" ? 1 : 0) - (b.key === "report" ? 1 : 0));
		for (const entry of ordered) {
			renameSync(join(staging, basename(entry.path)), entry.path);
			renamed.push(entry.path);
		}
	} catch (error) {
		for (const path of renamed) removeFileQuietly(path);
		for (const entry of entries) {
			if (!renamed.includes(entry.path)) removeEmptyReservation(entry.path);
		}
		if (allocated.reportPath?.absolute && !renamed.includes(allocated.reportPath.absolute)) {
			removeEmptyReservation(allocated.reportPath.absolute);
		}
		throw error;
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

function cleanInlineText(value) {
	return String(value ?? "").replace(/\r?\n/gu, " ").replace(/\s+/gu, " ").trim();
}

function formatSingleApaAuthor(raw, locale = "tr-TR") {
	const parsed = parseCslAuthorName(raw);
	if (!parsed) return cleanInlineText(raw);
	if (parsed.literal) return parsed.literal;
	const initials = (parsed.given ?? "")
		.split(/[\s.-]+/u)
		.filter(Boolean)
		.map((part) => `${part[0].toLocaleUpperCase(locale)}.`)
		.join(" ");
	return initials ? `${parsed.family}, ${initials}` : parsed.family;
}

function formatAuthorsApa(authors, locale = "tr-TR", options = {}) {
	const noAuthor = String(locale).toLowerCase().startsWith("en") ? "No author" : "Yazar yok";
	if (!Array.isArray(authors) || authors.length === 0) return noAuthor;
	const abbreviate = options?.abbreviateAuthors === true;
	const formatted = authors
		.map((a) => (abbreviate ? formatSingleApaAuthor(a, locale) : cleanInlineText(a)))
		.filter(Boolean);
	if (formatted.length === 0) return noAuthor;
	if (formatted.length === 1) return formatted[0];
	const conj = abbreviate && String(locale).toLowerCase().startsWith("tr") ? " ve " : ", & ";
	if (formatted.length <= 20) {
		return `${formatted.slice(0, -1).join(", ")}${conj}${formatted[formatted.length - 1]}`;
	}
	return `${formatted.slice(0, 19).join(", ")}, … ${formatted[formatted.length - 1]}`;
}

/**
 * Kaydı APA 7 biçiminde tek satırlık numaralı kaynakça maddesine dönüştürür.
 * Eksik tarih/yazar için (`t.y.`, `Yazar yok`) uydurma yapılmaz.
 */
export function formatApa7Citation(record, index, options = {}) {
	const locale = options?.locale ?? "tr-TR";
	const isEn = String(locale).toLowerCase().startsWith("en");
	const authorsText = formatAuthorsApa(record.authors, locale, options);
	const authorPart = authorsText.endsWith(".") ? authorsText : `${authorsText}.`;
	const yearPart = record.year ? `(${record.year}).` : (isEn ? "(n.d.)." : "(t.y.).");
	const cleanTitle = cleanInlineText(record.title) || (isEn ? "(Untitled record)" : "(Başlıksız kayıt)");
	const titlePart = /[.!?]$/u.test(cleanTitle) ? cleanTitle : `${cleanTitle}.`;

	const venueParts = [];
	if (record.venue) venueParts.push(cleanInlineText(record.venue));
	if (record.volume) {
		const issuePart = record.issue ? `(${cleanInlineText(record.issue)})` : "";
		venueParts.push(`${cleanInlineText(record.volume)}${issuePart}`);
	} else if (record.issue) {
		venueParts.push(`(${cleanInlineText(record.issue)})`);
	}
	if (record.pages) venueParts.push(cleanInlineText(record.pages));
	const venueJoined = venueParts.join(", ");
	const venueSection = venueJoined.length > 0 ? (/[.!?]$/u.test(venueJoined) ? venueJoined : `${venueJoined}.`) : null;

	const link = cleanInlineText(record.doiUrl) || cleanInlineText(record.url) || (isEn ? "URL not provided" : "URL sağlanmadı");
	return `[${index}] ${[authorPart, yearPart, titlePart, venueSection, link].filter(Boolean).join(" ")}`;
}

const SCRAPE_STYLE_LABELS = {
	apa: "APA 7",
	isnad: "İSNAD 2",
	ieee: "IEEE",
	vancouver: "Vancouver",
	numeric: "Sayısal",
};

function formatScrapeCslLine(ref, record, index, style, locale) {
	if (!ref) return formatApa7Citation(record, index, { locale });
	if (style === "ieee") return `[${index}] ${ref.replace(/^\[\d+\]\s*/u, "")}`;
	if (style === "vancouver") return `${index}. ${ref.replace(/^\d+\.\s*/u, "")}`;
	return `[${index}] ${ref}`;
}

function fieldOrDefault(value, fallback = "sağlanmadı") {
	if (value === null || value === undefined) return fallback;
	const str = cleanInlineText(value);
	return str.length > 0 ? str : fallback;
}

const WIN_USERS_BS_RE = /[A-Za-z]:\\Users\\[^\\\s`"')]+(?=[\\]|$)/gu;
const WIN_USERS_FS_RE = /[A-Za-z]:\/Users\/[^/\s`"')]+(?=[/]|$)/gu;
const POSIX_USERS_RE = /(?<![A-Za-z0-9._:-])\/(?:Users|home)\/[^/\s`"')]+(?=[/]|$)/gu;
const TILDE_BS_RE = /~\\([^\s`"')]+)/gu;
const REGEX_ESC_RE = /[.*+?^${}()|[\]\\]/gu;
let cachedHomeKey = null;
let cachedHomePatterns = [];
let cachedHomeHasSep = true;

function getHomePatterns(home) {
	if (home === cachedHomeKey) return cachedHomePatterns;
	cachedHomeKey = home;
	cachedHomePatterns = [];
	cachedHomeHasSep = true;
	if (home && home.length > 1) {
		const trimmedHome = home.replace(/[\\/]+$/u, "");
		cachedHomeHasSep = trimmedHome.includes("/") || trimmedHome.includes("\\");
		const variants = new Set([trimmedHome, trimmedHome.replace(/\\/gu, "/"), trimmedHome.replace(/\//gu, "\\")]);
		for (const variant of variants) {
			if (!variant) continue;
			cachedHomePatterns.push(new RegExp(`${variant.replace(REGEX_ESC_RE, "\\$&")}(?=[\\\\/]|$)`, "giu"));
		}
	}
	return cachedHomePatterns;
}

export function sanitizeHomePath(text) {
	if (typeof text !== "string" || text.length === 0) return "";
	const patterns = getHomePatterns(homedir());
	const hasSep = text.includes("/") || text.includes("\\");
	if (!hasSep && cachedHomeHasSep) return text;
	let out = text;
	for (let i = 0; i < patterns.length; i += 1) {
		out = out.replace(patterns[i], "~");
	}
	if (out.includes("\\")) out = out.replace(WIN_USERS_BS_RE, "~");
	if (out.includes("/")) out = out.replace(WIN_USERS_FS_RE, "~").replace(POSIX_USERS_RE, "~");
	if (out.includes("~\\")) out = out.replace(TILDE_BS_RE, (_m, rest) => `~/${String(rest).replace(/\\/gu, "/")}`);
	return out;
}

/**
 * `/scrape` raporu (`outputs/<slug>-scrape.md`) ile kaynak kökenini
 * (`outputs/<slug>-scrape.provenance.md`) deterministik olarak üretir.
 */
export function renderScrapeOutputs({
	slug,
	topic,
	date,
	queries,
	scopeRows,
	windowNotes,
	records,
	provenanceRows,
	doiStats,
	reportRelativePath,
	provenanceRelativePath,
	bibRelativePath,
	jsonRelativePath,
	csvRelativePath,
	citationStyle,
	locale,
	integritySummary,
	integrityWarnings,
}) {
	const reportDate = date ?? new Date().toISOString().slice(0, 10);
	const exportMeta = [
		bibRelativePath ? `BibTeX: \`${bibRelativePath}\`` : null,
		jsonRelativePath ? `CSL-JSON: \`${jsonRelativePath}\`` : null,
		csvRelativePath ? `CSV: \`${csvRelativePath}\`` : null,
	].filter(Boolean);
	const sanitizedWindowNotes = windowNotes ? sanitizeHomePath(windowNotes) : "";
	const safeTopic = cleanInlineText(topic);
	const recordList = Array.isArray(records) ? records : [];
	const formatIntegrityLine = (summary) => {
		const counts = `${summary.retracted} geri çekilmiş, ${summary.concern} endişe, ${summary.corrected} düzeltme`;
		if (summary.retractionWatchLoaded !== false) return counts;
		return summary.retracted > 0 || summary.concern > 0 || summary.corrected > 0
			? `${counts} (Retraction Watch önbelleği yok; yalnız üstveri tarandı)`
			: "Retraction Watch önbelleği yok (taranamadı)";
	};
	const lines = [
		`# Kaynak Taraması: ${safeTopic}`,
		"",
		`- **Tarih:** ${reportDate}`,
		`- **Komut:** /scrape`,
		`- **Çalıştırılan sorgular:** TR: \`${queries.turkishDirect}\`${queries.turkishSynonym ? ` / \`${queries.turkishSynonym}\`` : ""} · EN: \`${queries.englishDirect}\`${queries.englishSynonym ? ` / \`${queries.englishSynonym}\`` : ""}`,
		`- **Kapsam penceresi:** ${sanitizedWindowNotes || "Keşif çağrısı başına limit: 20, offset: 0 (tek sayfa)"}`,
		...(exportMeta.length > 0 ? [`- **Dışa aktarılan dosyalar:** ${exportMeta.join(" · ")}`] : []),
		...(integritySummary ? [`- **Bütünlük denetimi:** ${formatIntegrityLine(integritySummary)}`] : []),
		...(Array.isArray(integrityWarnings) && integrityWarnings.length > 0
			? integrityWarnings.map((w) => `- **Bütünlük uyarısı:** ${cleanInlineText(sanitizeHomePath(w))}`)
			: []),
		"",
		"## 1. Kapsam",
		"",
		"| Kaynak | Sorgu | Durum | Kayıt |",
		"| --- | --- | --- | --- |",
	];

	for (const row of scopeRows ?? []) {
		const countText = row.returned === null || row.returned === undefined ? "—" : String(row.returned);
		lines.push(`| ${escapeCell(row.label)} | ${escapeCell(row.query)} | ${escapeCell(row.status)} | ${countText} |`);
	}
	lines.push("");

	lines.push("## 2. Kayıtlar", "");
	if (!Array.isArray(records) || records.length === 0) {
		lines.push("Kaynak bulunamadı.", "");
	} else {
		records.forEach((rec, idx) => {
			const num = idx + 1;
			lines.push(`### [${num}] ${cleanInlineText(rec.title || "(Başlıksız kayıt)")}`, "");
			lines.push(`- **Yazarlar:** ${rec.authors?.length ? rec.authors.join("; ") : "sağlanmadı"}`);
			lines.push(`- **Yayın yılı:** ${rec.year ?? "sağlanmadı"}`);
			lines.push(`- **Dergi / Kurum:** ${fieldOrDefault(rec.venue)}`);
			lines.push(`- **Cilt / Sayı / Sayfa:** ${[rec.volume, rec.issue, rec.pages].filter(Boolean).join(" / ") || "sağlanmadı"}`);
			lines.push(`- **Tür:** ${fieldOrDefault(rec.type)}`);
			lines.push(
				`- **Kimlikler:** DOI: ${fieldOrDefault(rec.doi)} · arXiv: ${fieldOrDefault(rec.arxivId)} · PMID: ${fieldOrDefault(rec.pmid)} · PMCID: ${fieldOrDefault(rec.pmcid)}`,
			);
			if (rec.preprintOfDoi) lines.push(`- **Ön baskı bağı:** Ön baskı DOI \`${rec.preprintOfDoi}\``);
			if (rec.publishedVersionDoi) lines.push(`- **Yayın sürümü bağı:** Yayımlanmış DOI \`${rec.publishedVersionDoi}\``);
			if (rec.integrity) lines.push(`- **Bütünlük durumu:** ${fieldOrDefault(rec.integrity)}`);
			lines.push(`- **Dil:** ${fieldOrDefault(rec.language)}`);
			lines.push(
				`- **OA / Lisans / Sürüm:** ${fieldOrDefault(rec.oaStatus)} · Lisans: ${fieldOrDefault(rec.license)} · Sürüm: ${fieldOrDefault(rec.version)}`,
			);
			lines.push(`- **Kaynak(lar) / Sorgu varyantı:** ${(rec.sources ?? []).join(", ") || "sağlanmadı"} (${(rec.queryVariants ?? []).join(" | ") || "—"})`);
			lines.push(`- **Özgün özet:** ${fieldOrDefault(rec.abstract)}`);
			if (Array.isArray(rec.conflicts) && rec.conflicts.length > 0) {
				lines.push(`- **Çelişkili alanlar:** ${rec.conflicts.join("; ")}`);
			}
			lines.push("");
		});
	}

	lines.push("## 3. Bağlantılar", "");
	if (!Array.isArray(records) || records.length === 0) {
		lines.push("Kaynak bulunamadı.", "");
	} else {
		records.forEach((rec, idx) => {
			const num = idx + 1;
			lines.push(`**[${num}]** ${cleanInlineText(rec.title || "(Başlıksız kayıt)")}`);
			lines.push(`- Makale/yayıncı sayfası: ${fieldOrDefault(cleanInlineText(rec.publisherUrl) || cleanInlineText(rec.url))}`);
			lines.push(`- DOI resolver: ${fieldOrDefault(rec.doiUrl)}`);
			lines.push(`- Tam metin HTML: ${rec.fullTextUrls?.length ? rec.fullTextUrls.join(" · ") : "sağlanmadı"}`);
			lines.push(`- PDF: ${rec.pdfUrls?.length ? rec.pdfUrls.join(" · ") : "PDF bağlantısı bulunamadı"}`);
			lines.push(`- Depo/ön baskı sayfası: ${rec.repositoryUrls?.length ? rec.repositoryUrls.join(" · ") : "sağlanmadı"}`);
			lines.push("");
		});
	}

	const hasExplicitStyle = typeof citationStyle === "string" && citationStyle.trim().length > 0;
	const activeStyle = hasExplicitStyle ? normalizeCitationStyle(citationStyle, "apa") : null;
	const activeLocale = normalizeCslLocale(locale);
	const bibHeading = activeStyle ? `4. Kaynakça (${SCRAPE_STYLE_LABELS[activeStyle]})` : "4. Kaynakça (APA 7)";

	lines.push(`## ${bibHeading}`, "");
	if (!Array.isArray(records) || records.length === 0) {
		lines.push("Kaynak bulunamadı.", "");
	} else if (activeStyle) {
		// Toplu CSL biçimlendirme aynı yazar–yıl kayıtları için 2024a / 2024b ayrımını korur;
		// alfabetik sıralı stillerde bile her kaydı özgün sırasıyla eşleştiririz.
		const textById = new Map();
		try {
			const tagged = records.map((rec, idx) => ({ ...rec, id: `scrape-${idx}`, citekey: `scrape-${idx}` }));
			const batch = formatBibliography(tagged, { style: activeStyle, locale: activeLocale });
			for (const entry of Array.isArray(batch?.entries) ? batch.entries : []) {
				if (entry?.id && entry?.text) textById.set(entry.id, entry.text);
			}
		} catch {
			// Tekil biçimlendirmeye düşülür.
		}
		records.forEach((rec, idx) => {
			const batchText = textById.get(`scrape-${idx}`);
			const singleText = batchText || formatSingleReference(rec, { style: activeStyle, locale: activeLocale });
			lines.push(formatScrapeCslLine(singleText, rec, idx + 1, activeStyle, activeLocale));
		});
		lines.push("");
	} else {
		records.forEach((rec, idx) => {
			lines.push(formatApa7Citation(rec, idx + 1, { locale: activeLocale }));
		});
		lines.push("");
	}

	const report = lines.join("\n");
	const lint = lintRenderedReport(report, {
		requiredHeadings: ["1. Kapsam", "2. Kayıtlar", "3. Bağlantılar", bibHeading],
		requireCitations: false,
		language: "tr",
		mode: "scrape",
	});
	if (!lint.ok) {
		throw new ResearchError(
			"E_SCRAPE_LINT",
			`Üretilen scrape raporu yapısal denetimden geçemedi:\n- ${lint.errors.map((e) => e.message).join("\n- ")}`,
			{ lint },
		);
	}

	const resolvedDoiCount = doiStats?.resolved ?? recordList.filter((r) => Boolean(r?.doi)).length;
	const unresolvedDoiCount = doiStats?.unresolved ?? (recordList.length - resolvedDoiCount);
	const provLines = [
		`# Kaynak Kökeni: ${safeTopic}`,
		"",
		`- **Tarih:** ${reportDate}`,
		`- **Komut:** /scrape`,
		`- **Kapsam penceresi:** ${sanitizedWindowNotes || "Keşif çağrısı başına limit: 20, offset: 0"}`,
		`- **Bulunan tekil kayıt:** ${recordList.length}`,
		`- **DOI durumu:** çözülen/mevcut ${resolvedDoiCount}, çözülemeyen ${unresolvedDoiCount}`,
		...(integritySummary ? [`- **Bütünlük denetimi:** ${formatIntegrityLine(integritySummary)}`] : []),
		...(Array.isArray(integrityWarnings) && integrityWarnings.length > 0
			? integrityWarnings.map((w) => `- **Uyarı:** ${cleanInlineText(sanitizeHomePath(w))}`)
			: []),
		`- **Rapor:** ${reportRelativePath ?? `outputs/${slug}-scrape.md`}`,
		`- **Köken dosyası:** ${provenanceRelativePath ?? `outputs/${slug}-scrape.provenance.md`}`,
		...(bibRelativePath ? [`- **BibTeX:** ${bibRelativePath}`] : []),
		...(jsonRelativePath ? [`- **CSL-JSON:** ${jsonRelativePath}`] : []),
		...(csvRelativePath ? [`- **CSV:** ${csvRelativePath}`] : []),
		"",
		"| Aşama | Kaynak | Etkili Kaynak | Dil | Gerçek Sorgu / DOI / ID | Durum | Dönen | Kayda Bağlanan | Gerekçe |",
		"| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
	];
	for (const row of provenanceRows ?? []) {
		provLines.push(
			`| ${escapeCell(row.stage)} | ${escapeCell(row.source)} | ${escapeCell(row.effectiveSource ?? row.source)} | ${escapeCell(row.language)} | ${escapeCell(row.query)} | ${escapeCell(row.status)} | ${row.returned ?? "—"} | ${escapeCell(row.linked ?? "—")} | ${escapeCell(sanitizeHomePath(String(row.reason ?? "")))} |`,
		);
	}
	provLines.push("");

	return {
		report,
		provenance: provLines.join("\n"),
		digest: sha256(report),
		lint,
	};
}
