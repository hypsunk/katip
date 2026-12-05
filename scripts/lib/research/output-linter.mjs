// Deterministik rapor kalite ve bütünlük denetçisi (output linter).
//
// Yapısal/atıf hataları (`errors`) yayını engeller ve onarım tetikler;
// üslup/uzunluk uyarıları (`warnings`) yayın belgesine engel olmaz, doğrulama
// raporunda (`PASS WITH NOTES`) kaydedilir.

import { checkDocumentConsistency } from "./consistency-check.mjs";

const PLACEHOLDER_BRACKET_RE = /\[(konu|tarih|slug|baslik|başlık|kaynak|yazar|neden|deger|değer|ozet|özet|kip)\]/iu;
const TBD_RE = /\bTBD\b/u;
const TODO_RE = /\bTODO\b(?!\s*:\s*(?:run experiment|deney(?:i|ler|sel)?\b|ölçüm\b|çalıştır\b|hesapla\b|doğrula\b|tekrarla\b))/iu;

const OVERCLAIM_PATTERNS = [
	/(?<![\p{L}\p{N}_])tüm literatür tarandı(?![\p{L}\p{N}_])/iu,
	/(?<![\p{L}\p{N}_])bütün literatür tarandı(?![\p{L}\p{N}_])/iu,
	/(?<![\p{L}\p{N}_])tüm çalışmalar tarandı(?![\p{L}\p{N}_])/iu,
	/(?<![\p{L}\p{N}_])hiçbir çalışma bulunmamaktadır(?![\p{L}\p{N}_])/iu,
	/(?<![\p{L}\p{N}_])kesin olarak kanıtlanmıştır(?![\p{L}\p{N}_])/iu,
	/(?<![\p{L}\p{N}_])kesinlikle kanıtlanmıştır(?![\p{L}\p{N}_])/iu,
	/(?<![\p{L}\p{N}_])tartışmasız biçimde kanıtlandı(?![\p{L}\p{N}_])/iu,
];

const ENGLISH_STANDARD_HEADINGS = new Set([
	"executive summary",
	"abstract",
	"introduction",
	"methodology",
	"methods",
	"results",
	"discussion",
	"limitations",
	"conclusion",
	"conclusions",
	"references",
	"bibliography",
	"open questions",
]);

const SKIP_NUMERIC_LINT_SECTIONS = /^(?:kaynakça|kaynaklar|references|kapsam tablosu|kimlik ve erişim günlüğü|sonuç listesi|kanıt karşılaştırma matrisi|program kontrolü|uygulama önerileri|pratik öneriler|sınırlılıklar|sınırlamalar|hipotezler|varsayımlar|yöntem planı|zaman çizelgesi|etik kurul)/iu;
const NUMERIC_CLAIM_RE = /(?:(?:\d+(?:[.,]\d+)?\s*%)|(?:%\s*\d+(?:[.,]\d+)?)|\bp\s*[<>=≤≥]\s*(?:0?[.,]\d+|\d+(?:[.,]\d+)?)|\bn\s*=\s*\d+)/iu;
const AUTHOR_DATE_ITEM_SRC =
	"(?:(?:[bB]kz\\.|[kK]rş\\.|[cC]f\\.|[sS]ee|[öÖ]rn\\.)\\s+)?" +
	"\\p{Lu}[\\p{L}'’\\-]+(?:(?:,\\s*|\\s+)(?:(?:ve|and|&|de|da|van|von|der|den|la|le|al|el|bin|ibn)\\s+)?\\p{L}[\\p{L}'’\\-]*){0,5}" +
	"(?:\\s+(?:vd\\.|et\\s+al\\.|ve\\s+ark\\.))?" +
	"\\s*,\\s*(?:(?:1[89]|20)\\d{2}[a-z]?(?:\\s*,\\s*(?:1[89]|20)\\d{2}[a-z]?)*|t\\.y\\.|n\\.d\\.)" +
	"(?:\\s*(?:[,:]\\s*(?:s\\.|ss\\.|p\\.|pp\\.|sh\\.|böl\\.|par\\.)?\\s*\\d+(?:\\s*[-–]\\s*\\d+)?))?";
const NARRATIVE_AUTHOR_DATE_SRC =
	"(?<![\\p{L}\\p{N}_])\\p{Lu}[\\p{L}'’\\-]+(?:\\s+(?:ve|&|and)\\s+\\p{Lu}[\\p{L}'’\\-]+|\\s+(?:vd\\.|et\\s+al\\.|ve\\s+ark\\.))?(?:['’]\\p{L}+)?\\s*\\(\\s*(?:1[89]|20)\\d{2}[a-z]?(?:\\s*[,:]\\s*(?:s\\.|ss\\.|p\\.|pp\\.)?\\s*\\d+(?:\\s*[-–]\\s*\\d+)?)?\\s*\\)";
const CITATION_ANCHOR_RE = new RegExp(
	`(?:\\[\\s*\\d+(?:\\s*[,;]\\s*(?:[çÇ]elişki:\\s*)?\\d+)*\\s*\\]|\\(\\s*(?:[çÇ]elişki:\\s*)?#\\d+(?:\\s*[,;]\\s*(?:[çÇ]elişki:\\s*)?#\\d+)*\\s*\\)|\\(\\s*${AUTHOR_DATE_ITEM_SRC}(?:\\s*;\\s*${AUTHOR_DATE_ITEM_SRC})*\\s*\\)|${NARRATIVE_AUTHOR_DATE_SRC})`,
	"u",
);
const SENTENCE_ABBREV_RE = /(?:^|[\s(])(?:vd|ark|al|bkz|krş|örn|dr|prof|doç|fig|tab|cf|pp?|ss?)$/iu;

function splitProseSentences(text) {
	const sentences = [];
	let start = 0;
	let parenDepth = 0;
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i];
		if (ch === "(") { parenDepth += 1; continue; }
		if (ch === ")" && parenDepth > 0) { parenDepth -= 1; continue; }
		if (parenDepth > 0 || (ch !== "." && ch !== "!" && ch !== "?")) continue;
		const prev = i > 0 ? text[i - 1] : "";
		if (ch === "." && /\d/u.test(prev)) continue;
		let end = i;
		while (end + 1 < text.length && (text[end + 1] === "." || text[end + 1] === "!" || text[end + 1] === "?")) end += 1;
		const next = end + 1 < text.length ? text[end + 1] : "";
		if (next && !/\s/u.test(next)) continue;
		if (ch === "." && SENTENCE_ABBREV_RE.test(text.slice(start, i))) continue;
		const part = text.slice(start, i).trim();
		if (part) sentences.push(part);
		start = end + 1;
		i = end;
	}
	const tail = text.slice(start).trim();
	if (tail) sentences.push(tail);
	return sentences;
}

const HEADING_LINE_RE = /^#{1,6}\s+/u;
const STUDY_CARD_HEADING_RE = /^###\s+#\d+\b/u;
const INLINE_CODE_SPAN_RE = /`[^`]*`/gu;
const MD_LINK_TEXT_RE = /\[([^\]]*)\]\([^)]*\)/gu;
const HTTP_URL_RE = /https?:\/\/\S+/giu;
let cachedTrailingCitationRe = null;

function trailingCitationRe() {
	if (!cachedTrailingCitationRe) {
		cachedTrailingCitationRe = new RegExp(
			`${CITATION_ANCHOR_RE.source}(?:\\s*[.!?]?|\\s*—\\s*_[^_]+_)?\\s*$`,
			"u",
		);
	}
	return cachedTrailingCitationRe;
}

function findUncitedNumericClaims(sections) {
	const hits = [];
	const trailingRe = trailingCitationRe();
	for (const sec of sections) {
		if (SKIP_NUMERIC_LINT_SECTIONS.test(sec.title.trim())) continue;
		let inStudyCard = false;
		for (const rawLine of sec.lines) {
			if (splitTableCells(rawLine) !== null) continue;
			const trimmed = rawLine.trim();
			if (!trimmed) continue;
			if (HEADING_LINE_RE.test(trimmed)) {
				inStudyCard = STUDY_CARD_HEADING_RE.test(trimmed);
				continue;
			}
			if (inStudyCard) continue;
			let clean = trimmed;
			if (clean.includes("`")) clean = clean.replace(INLINE_CODE_SPAN_RE, " ");
			if (clean.includes("[")) clean = clean.replace(MD_LINK_TEXT_RE, "$1");
			if (clean.includes("://")) clean = clean.replace(HTTP_URL_RE, " ");
			// Paragraf veya madde sonunda kaynak göndermesi varsa (ör. `... (#2, #1)` veya `... (#1) — _kanıt: orta_`),
			// paragraf düzeyindeki atıf aynı paragraftaki sayısal bulguları kapsar.
			if (trailingRe.test(clean)) continue;
			const sentences = splitProseSentences(clean);
			for (const sentence of sentences) {
				const match = NUMERIC_CLAIM_RE.exec(sentence);
				if (match && !CITATION_ANCHOR_RE.test(sentence)) {
					hits.push({ section: sec.title, token: match[0] });
					if (hits.length >= 5) return hits;
				}
			}
		}
	}
	return hits;
}

function stripFencedCode(markdown) {
	const lines = markdown.split(/\r?\n/u);
	const out = [];
	let inFence = false;
	for (const line of lines) {
		if (/^\s*```/u.test(line) || /^\s*~~~/u.test(line)) {
			inFence = !inFence;
			continue;
		}
		if (!inFence) out.push(line);
	}
	return out.join("\n");
}

function splitTableCells(line) {
	const trimmed = line.trim();
	if (!trimmed.startsWith("|")) return null;
	const inner = trimmed.replace(/^\|/u, "").replace(/\|$/u, "");
	const cells = [];
	let current = "";
	for (let index = 0; index < inner.length; index += 1) {
		const char = inner[index];
		if (char === "\\" && inner[index + 1] === "|") {
			current += "\\|";
			index += 1;
			continue;
		}
		if (char === "|") {
			cells.push(current.trim());
			current = "";
			continue;
		}
		current += char;
	}
	cells.push(current.trim());
	return cells;
}

function isSeparatorLine(line) {
	const cells = splitTableCells(line);
	if (!cells || cells.length === 0) return false;
	return cells.every((cell) => /^:?-{3,}:?$/u.test(cell));
}

function parseSections(prose) {
	const lines = prose.split(/\r?\n/u);
	const sections = [];
	let current = null;
	for (const line of lines) {
		const headingMatch = /^##\s+(.+?)\s*$/u.exec(line);
		if (headingMatch) {
			if (current) sections.push(current);
			current = { title: headingMatch[1].trim(), lines: [] };
			continue;
		}
		if (current) current.lines.push(line);
	}
	if (current) sections.push(current);
	return sections;
}

function collectSectionsWithFencedContent(markdown) {
	const hasFence = new Set();
	let currentIdx = -1;
	let inFence = false;
	for (const line of markdown.split(/\r?\n/u)) {
		if (/^\s*```/u.test(line) || /^\s*~~~/u.test(line)) {
			inFence = !inFence;
			continue;
		}
		if (inFence) {
			if (currentIdx >= 0 && line.trim().length > 0) hasFence.add(currentIdx);
			continue;
		}
		if (/^##\s+.+?\s*$/u.test(line)) currentIdx += 1;
	}
	return hasFence;
}

function extractBodyCitationNumbers(proseWithoutRefs) {
	// Markdown bağlantı hedeflerini ve link etiketlerini ([metin](url)) çıkar ki
	// örneğin [10] yanlışlıkla sayısal atıf sanılmasın; [1], [1, 2], [1; çelişki: 2] yakalansın.
	const scrubbed = proseWithoutRefs.replace(/\[[^\]]*\]\([^)]*\)/gu, " ");
	const numbers = new Set();
	for (const match of scrubbed.matchAll(/(?<![\p{L}\p{N}_$])\[([0-9][0-9,\s;çelişki:]*)\](?![\p{L}\p{N}_])/giu)) {
		const inner = match[1];
		if (/\d,\d/u.test(inner) && inner.includes(";")) continue;
		for (const numMatch of inner.matchAll(/\b(\d+)\b/gu)) {
			const num = Number.parseInt(numMatch[1], 10);
			if (num > 0) numbers.add(num);
		}
	}
	return numbers;
}

function extractReferenceNumbers(sectionLines) {
	const numbers = new Set();
	for (const line of sectionLines) {
		const match = /^\s*(\d+)\.\s+\S/u.exec(line);
		if (match) numbers.add(Number.parseInt(match[1], 10));
	}
	return numbers;
}

function extractHashRefs(prose) {
	const scrubbed = prose.replace(/\[[^\]]*\]\([^)]*\)/gu, " ");
	const numbers = new Set();
	for (const match of scrubbed.matchAll(/(?:^|[\s(,#])#(\d+)\b/gu)) {
		const num = Number.parseInt(match[1], 10);
		if (num > 0) numbers.add(num);
	}
	return numbers;
}

function extractResultRowNumbers(sections) {
	const resultSection = sections.find((sec) => /^sonuç listesi/iu.test(sec.title));
	if (!resultSection) return null;
	const numbers = new Set();
	for (const line of resultSection.lines) {
		const cells = splitTableCells(line);
		if (!cells || isSeparatorLine(line)) continue;
		const match = /^(\d+)/u.exec(cells[0]);
		if (match) numbers.add(Number.parseInt(match[1], 10));
	}
	return numbers;
}

/**
 * Üretilen Markdown raporunu yapısal/atıf hataları ve üslup uyarıları için
 * denetler.
 */
export function lintRenderedReport(markdown, options = {}) {
	const errors = [];
	const warnings = [];

	if (typeof markdown !== "string" || markdown.trim().length === 0) {
		errors.push({ code: "E_LINT_EMPTY_DOCUMENT", message: "Rapor metni boş." });
		return { ok: false, errors, warnings };
	}

	const prose = stripFencedCode(markdown);
	const sections = parseSections(prose);
	const sectionsWithFence = collectSectionsWithFencedContent(markdown);
	const headingTitles = sections.map((sec) => sec.title);
	const headingLower = headingTitles.map((title) => title.toLowerCase());

	// 1) Zorunlu başlıklar
	for (const required of options.requiredHeadings ?? []) {
		const target = required.trim().toLowerCase();
		const found = headingLower.some((title) => title === target || title.startsWith(`${target} `) || title.startsWith(`${target}(`));
		if (!found) {
			errors.push({
				code: "E_LINT_MISSING_HEADING",
				message: `Zorunlu bölüm başlığı eksik: "## ${required}".`,
			});
		}
	}

	// 2) Tablo sütun tutarlılığı
	const lines = prose.split(/\r?\n/u);
	for (let index = 0; index < lines.length; index += 1) {
		const cells = splitTableCells(lines[index]);
		if (!cells) continue;
		if (index + 1 < lines.length && isSeparatorLine(lines[index + 1])) {
			const headerCols = cells.length;
			const sepCols = splitTableCells(lines[index + 1])?.length ?? 0;
			if (sepCols !== headerCols) {
				errors.push({
					code: "E_LINT_BROKEN_TABLE",
					message: `Satır ${index + 2}: Tablo ayraç sütun sayısı (${sepCols}) başlıkla (${headerCols}) uyuşmuyor.`,
				});
			}
			let rowIndex = index + 2;
			while (rowIndex < lines.length) {
				const rowCells = splitTableCells(lines[rowIndex]);
				if (!rowCells) break;
				if (rowCells.length !== headerCols) {
					errors.push({
						code: "E_LINT_BROKEN_TABLE",
						message: `Satır ${rowIndex + 1}: Tablo satırı ${rowCells.length} sütun içeriyor; beklenen ${headerCols}.`,
					});
				}
				rowIndex += 1;
			}
			index = rowIndex - 1;
		}
	}

	// 3) Yer tutucu kalıplar (scrape modunda dış makale başlık/özetleri taramayı çökertmez, uyarıya düşer)
	const isScrapeMode = options.mode === "scrape";
	for (const [lineIdx, line] of lines.entries()) {
		if (PLACEHOLDER_BRACKET_RE.test(line) || TBD_RE.test(line) || TODO_RE.test(line)) {
			const finding = {
				code: isScrapeMode ? "W_LINT_EXTERNAL_PLACEHOLDER" : "E_LINT_PLACEHOLDER",
				message: `Satır ${lineIdx + 1}: Çözümlenmemiş şablon yer tutucusu tespit edildi.`,
			};
			if (isScrapeMode) warnings.push(finding);
			else errors.push(finding);
		}
	}

	// 4) Atıf ve kaynakça / sonuç referans tutarlılığı
	const refSection = sections.find((sec) => /^(kaynakça|kaynaklar|references)$/iu.test(sec.title));
	if (options.requireCitations) {
		const nonRefProse = sections
			.filter((sec) => sec !== refSection)
			.map((sec) => sec.lines.join("\n"))
			.join("\n");
		const citedNumbers = extractBodyCitationNumbers(nonRefProse);
		const refNumbers = refSection ? extractReferenceNumbers(refSection.lines) : new Set();
		for (const num of citedNumbers) {
			if (!refNumbers.has(num)) {
				errors.push({
					code: "E_LINT_ORPHAN_CITATION",
					message: `Metin içi atıf [${num}] Kaynakça listesinde bulunamadı.`,
				});
			}
		}
		for (const num of refNumbers) {
			if (!citedNumbers.has(num)) {
				errors.push({
					code: "E_LINT_ORPHAN_CITATION",
					message: `Kaynakça kaydı #${num} metin içinde hiç atıf almadı.`,
				});
			}
		}
	}

	const resultRowNumbers = extractResultRowNumbers(sections);
	if (resultRowNumbers) {
		const takeawaysSection = sections.find((sec) => /^çıkarımlar/iu.test(sec.title));
		if (takeawaysSection) {
			for (const num of extractHashRefs(takeawaysSection.lines.join("\n"))) {
				if (!resultRowNumbers.has(num)) {
					errors.push({
						code: "E_LINT_ORPHAN_CITATION",
						message: `Çıkarımlar bölümündeki #${num} göndermesi Sonuç Listesinde bulunamadı.`,
					});
				}
			}
		}
	}

	// 5) Üslup / dil / uzunluk uyarıları
	for (const pattern of OVERCLAIM_PATTERNS) {
		const match = pattern.exec(prose);
		if (match) {
			warnings.push({
				code: "W_LINT_OVERCLAIM",
				message: `Aşırı kesinlik ifadesi: "${match[0]}".`,
			});
		}
	}

	const language = options.language ?? "tr";
	if (language === "tr") {
		for (const title of headingTitles) {
			if (ENGLISH_STANDARD_HEADINGS.has(title.toLowerCase())) {
				warnings.push({
					code: "W_LINT_ENGLISH_HEADING",
					message: `Türkçe raporda İngilizce bölüm başlığı: "## ${title}".`,
				});
			}
		}
	}

	if (options.requireCitations !== false) {
		for (const hit of findUncitedNumericClaims(sections)) {
			warnings.push({
				code: "W_LINT_UNCITED_NUMERIC",
				message: `"## ${hit.section}" bölümünde atıfsız sayısal ifade (${hit.token}): [N] veya (#N) kaynak göndermesi ekleyin.`,
			});
		}
	}

	const minSentences = options.minSectionSentences ?? 1;
	for (const [secIdx, section] of sections.entries()) {
		const body = section.lines.join("\n").trim();
		const hasFencedBlock = sectionsWithFence.has(secIdx);
		if (!body && !hasFencedBlock) {
			errors.push({
				code: "E_LINT_EMPTY_SECTION",
				message: `"## ${section.title}" bölümü boş.`,
			});
			continue;
		}
		if (!body && hasFencedBlock) continue;
		if (minSentences > 1 && !/^(kapsam|kimlik|sonuç listesi|kaynakça|sınırlamalar|program kontrolü)/iu.test(section.title)) {
			const sentences = body.split(/[.!?]+(?:\s|$)/u).filter((item) => item.trim().length > 0).length;
			if (sentences < minSentences) {
				warnings.push({
					code: "W_LINT_SHORT_SECTION",
					message: `"## ${section.title}" bölümü çok kısa (${sentences} cümle; önerilen en az ${minSentences}).`,
				});
			}
		}
	}

	// 6) Belge içi çapraz tutarlılık denetimi (citekey, kaynakça, Şekil/Tablo)
	// Kritik tutarlılık hataları (`E_CONSISTENCY_UNDEFINED_CITATION`,
	// `E_CONSISTENCY_UNRESOLVED_CITEKEY`) her zaman `errors` içinde kalır;
	// yalnız uyarılar (`consistency.warnings`) `strictConsistency` ile yükselir.
	const consistency = checkDocumentConsistency(markdown, {
		knownCitekeys: options.knownCitekeys,
		expectedCitationCount: options.expectedCitationCount,
	});
	const allowExternalNumericRefs = isScrapeMode || options.mode === "ozet";
	if (allowExternalNumericRefs) {
		// Harici makale özetlerindeki veya tek kaynaklı /ozetle çıktılarındaki [42] / [3] sayıları yayını çökertmemeli.
		for (const err of consistency.errors) {
			if (err.code === "E_CONSISTENCY_UNDEFINED_CITATION") warnings.push(err);
			else errors.push(err);
		}
	} else {
		errors.push(...consistency.errors);
	}
	const filteredConsistencyWarnings =
		options.requireCitations === false
			? consistency.warnings.filter((w) => w.code !== "W_CONSISTENCY_ORPHAN_REFERENCE")
			: consistency.warnings;
	if (options.strictConsistency) {
		errors.push(...filteredConsistencyWarnings);
	} else {
		warnings.push(...filteredConsistencyWarnings);
	}

	return {
		ok: errors.length === 0,
		errors,
		warnings,
	};
}
