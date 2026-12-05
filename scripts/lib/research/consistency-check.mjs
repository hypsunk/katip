// Deterministik Markdown belge tutarlılık denetçisi.
// Atıf anahtarları, sayısal/yazar-tarih kaynakça eşleşmesi ve Şekil/Tablo numaralandırmasını denetler.

const BIB_HEADING_RE = /^##\s+(?:\d+\.\s+)?(?:kaynakça|kaynaklar|references|bibliography)\b.*$/iu;
const CITEKEY_SEG_RE = /(?:^|\s)-?@([\p{L}\p{N}_](?:[\p{L}\p{N}_:./-]*[\p{L}\p{N}_])?)/u;
const YEAR_RE = /\b((?:1[89]|20)\d{2}[a-z]?)\b/gu;
const IMG_FIG_CAPTION_RE = /!\[[^\]]*(?<![\p{L}\p{N}_])(?:Şekil|Figure)\s+(\d+)(?!\d)[^\]]*\]\([^)]*\)/giu;
const FIG_REF_RE = /(?<![\p{L}\p{N}_])(?:Şekil|Figure)\s+(\d+)(?!\d)/giu;
const TABLE_REF_RE = /(?<![\p{L}\p{N}_])(?:Tablo|Table)\s+(\d+)(?!\d)/giu;
const HASH_REF_RE = /(?:^|[\s(,#])#(\d+)\b/gu;
const PAREN_GROUP_RE = /\(([^()]{3,240})\)/gu;
const NARRATIVE_CITE_RE = /(?<![\p{L}\p{N}_])((?:(?:van|von|de|del|della|di|da|du|la|le|der|den|ter|ten)\s+){0,2}\p{Lu}[\p{L}'’\-]+(?:\s+(?:ve|&|and)\s+(?:(?:van|von|de|del|della|di|da|du|la|le|der|den|ter|ten)\s+){0,2}\p{Lu}[\p{L}'’\-]+|\s+(?:vd\.|et\s+al\.|ve\s+ark\.))?)(?:['’]\p{L}+)?\s*\(\s*((?:1[89]|20)\d{2}[a-z]?(?:\s*,\s*(?:1[89]|20)\d{2}[a-z]?)*)(?:[^()]{0,40})\)/gu;

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/u;
const MD_IMG_RE = /!\[[^\]]*\]\([^)]*\)/gu;
const MD_LINK_RE = /\[([^\]]*)\]\([^)]*\)/gu;
const YEAR_SINGLE_RE = /\b(?:1[89]|20)\d{2}[a-z]?\b/u;
const TABLE_SEP_CELL_RE = /^:?-{3,}:?$/u;
const buildCaptionPatterns = (kind) => [
	new RegExp(`^\\s*(?:>\\s*)?(?:#{1,6}\\s+)?(?:\\*\\*|__|\\*|_)\\s*(?:${kind})\\s+(\\d+)(?:\\s*[.:—–-])?\\s*(?:\\*\\*|__|\\*|_)(?:\\s|$|[.:—–-])`, "iu"),
	new RegExp(`^\\s*(?:>\\s*)?(?:#{1,6}\\s+)?(?:${kind})\\s+(\\d+)\\s*[.:—–-](?:\\s|$)`, "iu"),
	new RegExp(`^\\s*#{1,6}\\s+(?:${kind})\\s+(\\d+)\\s*$`, "iu"),
];
const FIG_CAPTION_PATTERNS = buildCaptionPatterns("Şekil|Figure");
const TBL_CAPTION_PATTERNS = buildCaptionPatterns("Tablo|Table");

function foldTr(text) {
	return String(text ?? "").toLocaleLowerCase("tr-TR").replace(/\s+/gu, " ").trim();
}

function stepFence(line, fence) {
	const match = FENCE_RE.exec(line);
	if (!match) return { fence, toggled: false };
	const mark = match[1];
	if (!fence) return { fence: { char: mark[0], len: mark.length }, toggled: true };
	const closes = mark[0] === fence.char && mark.length >= fence.len && line.trim() === mark;
	return closes ? { fence: null, toggled: true } : { fence, toggled: false };
}

function stripInlineCode(line) {
	if (!line.includes("`")) return line;
	let out = "";
	for (let i = 0; i < line.length;) {
		if (line[i] !== "`") { out += line[i]; i += 1; continue; }
		let runEnd = i;
		while (runEnd < line.length && line[runEnd] === "`") runEnd += 1;
		const run = runEnd - i;
		let pos = runEnd, foundEnd = -1;
		while (pos < line.length) {
			if (line[pos] !== "`") { pos += 1; continue; }
			let nextEnd = pos;
			while (nextEnd < line.length && line[nextEnd] === "`") nextEnd += 1;
			if (nextEnd - pos === run) { foundEnd = nextEnd; break; }
			pos = nextEnd;
		}
		out += foundEnd !== -1 ? " " : line.slice(i, runEnd);
		i = foundEnd !== -1 ? foundEnd : runEnd;
	}
	return out;
}

function sanitizeLines(markdown) {
	let fence = null;
	const clean = [];
	for (const line of markdown.split(/\r?\n/u)) {
		const step = stepFence(line, fence);
		fence = step.fence;
		clean.push(step.toggled || fence ? "" : stripInlineCode(line));
	}
	return clean;
}

function splitBodyAndBib(lines) {
	let bibStart = -1, bibEnd = lines.length;
	for (let i = 0; i < lines.length; i += 1) {
		if (bibStart === -1 && BIB_HEADING_RE.test(lines[i])) bibStart = i;
		else if (bibStart !== -1 && /^#{1,2}\s+/u.test(lines[i])) { bibEnd = i; break; }
	}
	if (bibStart === -1) return { bodyLines: lines, bibLines: [], hasBibSection: false };
	return { bodyLines: [...lines.slice(0, bibStart), ...lines.slice(bibEnd)], bibLines: lines.slice(bibStart + 1, bibEnd), hasBibSection: true };
}

const SURNAME_PARTICLES = new Set([
	"van", "von", "de", "del", "della", "di", "da", "du", "la", "le", "der", "den", "ter", "ten", "dos", "das", "do",
	"el", "al", "bin", "ben", "ibn", "st", "st.", "saint",
]);
const NAME_PREFIXES = new Set(["dr", "dr.", "prof", "prof.", "doç", "doç.", "assoc", "assoc."]);
const NAME_SUFFIXES = new Set(["jr", "jr.", "sr", "sr.", "ii", "iii", "iv"]);
const NON_AUTHOR_DASH_SEGMENT_RE = /^(?:bütünlük:|https?:\/\/|doi:|arxiv:|pmid:|\(yerel kaynak:|(?:1[89]|20)\d{2}[a-z]?$)/iu;
const STANDALONE_YEAR_RE = /^((?:1[89]|20)\d{2}[a-z]?)$/u;
const INITIALS_ONLY_RE = /^(?:\p{Lu}\.?(?:\s*[-–]?\s*\p{Lu}\.?)*)$/u;

function cleanSurnameCandidate(value) {
	const cleaned = String(value ?? "").replace(/^[\s"'“”‘’*_(]+|[\s"'“”‘’*_.,;:)]+$/gu, "").trim();
	if (!cleaned || /\d/u.test(cleaned) || cleaned.length < 2) return null;
	return /^[\p{L}'’\-]+(?:\s+[\p{L}'’\-]+){0,3}$/u.test(cleaned) ? cleaned : null;
}

function extractSurnameFromAuthorSegment(authorSeg) {
	let seg = String(authorSeg ?? "").replace(/^\*\*|\*\*$/gu, "").trim();
	if (!seg) return null;
	seg = seg.replace(/\s+(?:et\s+al\.?|ve\s+ark\.?|vd\.?)\s*$/iu, "").trim();
	const firstAuthorPart = seg.split(/\s*;\s*|\s*,\s*(?:&|and|ve)\s+|\s+(?:&|and|ve)\s+|\s+[-–]\s+/u)[0]?.trim() ?? "";
	if (!firstAuthorPart) return null;

	const commaIdx = firstAuthorPart.indexOf(",");
	if (commaIdx > 0 && commaIdx <= 48) {
		const before = firstAuthorPart.slice(0, commaIdx).trim();
		const after = firstAuthorPart.slice(commaIdx + 1).trim();
		const beforeWords = before.split(/\s+/u).filter(Boolean);
		const firstWordLower = (beforeWords[0] ?? "").toLowerCase();
		const isParticleLead = beforeWords.length >= 2 && SURNAME_PARTICLES.has(firstWordLower);
		const isInitialsAfter = INITIALS_ONLY_RE.test(after.replace(/,.*$/u, "").trim());
		if (beforeWords.length === 1 || isParticleLead || isInitialsAfter) {
			const cand = cleanSurnameCandidate(before);
			if (cand) return cand;
		}
		// Comma separates "First Last, First2 Last2" → fall through using first author ("First Last").
		return extractSurnameFromAuthorSegment(before);
	}

	const tokens = firstAuthorPart.split(/\s+/u).map((t) => t.replace(/[.,;:]+$/u, "")).filter(Boolean);
	while (tokens.length >= 2 && NAME_PREFIXES.has(tokens[0].toLowerCase())) tokens.shift();
	while (tokens.length >= 2 && NAME_SUFFIXES.has(tokens[tokens.length - 1].toLowerCase())) tokens.pop();
	if (tokens.length === 0) return null;
	if (tokens.length === 1) return cleanSurnameCandidate(tokens[0]);

	// Vancouver-like "Yılmaz A" / "Smith JD"
	if (tokens.length === 2 && /^\p{Lu}{1,3}$/u.test(tokens[1]) && /\p{Ll}/u.test(tokens[0])) {
		const cand = cleanSurnameCandidate(tokens[0]);
		if (cand) return cand;
	}

	// "First [Middle] [particles] Last"
	let start = tokens.length - 1;
	while (start > 0 && SURNAME_PARTICLES.has(tokens[start - 1].toLowerCase())) start -= 1;
	const cand = cleanSurnameCandidate(tokens.slice(start).join(" "));
	if (cand) return cand;
	return cleanSurnameCandidate(tokens[tokens.length - 1]) ?? cleanSurnameCandidate(tokens[0]);
}

function isStandardAuthorLeadingSegment(segment) {
	if (/\((?:1[89]|20)\d{2}[a-z]?\)/u.test(segment)) return true;
	if (/^[\p{L}'’\-]+,\s*\p{Lu}\./u.test(segment)) return true;
	if (/^\p{Lu}\.\s*[\p{L}'’\-]+/u.test(segment)) return true;
	return false;
}

function splitKatipDashSegments(rawText) {
	const cleaned = rawText.replace(/^\*\*|\*\*$/gu, "").trim();
	if (!cleaned.includes(" — ")) return null;
	const segments = cleaned.split(/\s+—\s+/u).map((s) => s.trim()).filter(Boolean);
	if (segments.length < 2) return null;
	if (isStandardAuthorLeadingSegment(segments[0])) return null;
	if (NON_AUTHOR_DASH_SEGMENT_RE.test(segments[1])) return null;
	return segments;
}

function extractPrimarySurname(rawText) {
	const cleaned = rawText.replace(/^\*\*|\*\*$/gu, "").trim();
	const katipSegments = splitKatipDashSegments(cleaned);
	if (katipSegments) {
		const fromAuthor = extractSurnameFromAuthorSegment(katipSegments[1]);
		if (fromAuthor) return fromAuthor;
	}
	const commaIdx = cleaned.indexOf(",");
	if (commaIdx > 0 && commaIdx <= 40) {
		const head = cleaned.slice(0, commaIdx).trim();
		const vancouverHead = /^([\p{L}'’\-]{2,})\s+\p{Lu}{1,3}$/u.exec(head);
		if (vancouverHead && /\p{Ll}/u.test(vancouverHead[1])) return vancouverHead[1];
		if (/^[\p{L}'’\-]+(?:\s+[\p{L}'’\-]+){0,2}$/u.test(head) && !/\d/u.test(head)) return head;
	}
	return /^([\p{L}'’\-]{2,})/u.exec(cleaned)?.[1] ?? null;
}

function parseBibEntries(bibLines) {
	const entries = [];
	for (const rawLine of bibLines) {
		const trimmed = rawLine.trim();
		if (!trimmed || /^#{3,6}\s+/u.test(trimmed) || /^\|/u.test(trimmed) || /^-{3,}$/u.test(trimmed)) continue;
		if (/^_.*_$/u.test(trimmed) || /^kaynak bulunamad[ıi]\.?$/iu.test(trimmed)) continue;
		const isCont = /^\s{2,}\S/u.test(rawLine) && !/^\s*(?:\d+\.|\[\d+\]|[-*+])\s+/u.test(rawLine);
		if (isCont && entries.length > 0) { entries[entries.length - 1].raw += ` ${trimmed}`; continue; }
		let number = null, body = trimmed;
		const dotNum = /^(\d+)\.\s+(.*)$/u.exec(trimmed);
		const brkNum = /^\[(\d+)\]\s+(.*)$/u.exec(trimmed);
		const bullet = /^[-*+]\s+(.*)$/u.exec(trimmed);
		if (dotNum) { number = Number.parseInt(dotNum[1], 10); body = dotNum[2].trim(); }
		else if (brkNum) { number = Number.parseInt(brkNum[1], 10); body = brkNum[2].trim(); }
		else if (bullet) { body = bullet[1].trim(); }
		if (body) entries.push({ number, raw: body });
	}
	return entries.map((item) => {
		const katipSegments = splitKatipDashSegments(item.raw);
		const surname = katipSegments
			? (extractSurnameFromAuthorSegment(katipSegments[1]) ?? extractPrimarySurname(item.raw))
			: extractPrimarySurname(item.raw);
		const dashYear = item.raw.includes(" — ")
			? item.raw.split(/\s+—\s+/u).slice(1).map((s) => s.trim()).find((s) => STANDALONE_YEAR_RE.test(s))
			: undefined;
		const yearMatch = dashYear
			? [dashYear, dashYear]
			: (/\(((?:1[89]|20)\d{2}[a-z]?)\)/u.exec(item.raw) ?? /\b((?:1[89]|20)\d{2}[a-z]?)\b/u.exec(item.raw));
		const year = yearMatch ? yearMatch[1].toLowerCase() : null;
		const label = item.number !== null ? item.number : surname && year ? `${surname} (${year})` : item.raw.slice(0, 48);
		return { ...item, surname, surnameFolded: surname ? foldTr(surname) : null, year, label };
	});
}

function stripMathFromLines(lines) {
	return lines
		.join("\n")
		.replace(/\$\$[\s\S]*?\$\$/gu, " ")
		.replace(/(?<!\\)\$(?!\$|\s)([^$\n]*?\S)(?<!\\)\$(?!\d)/gu, (full, inner) =>
			/^\d[\d.,]*\s+/u.test(inner) ? full : " ",
		)
		.split("\n");
}

function scanBracketsInLines(lines) {
	const unresolvedCitekeys = [], unresolvedSeen = new Set(), bracketCitedNumbers = new Set();
	for (const line of stripMathFromLines(lines)) {
		if (/^\s{0,3}\[[^\]]+\]:\s/u.test(line)) continue;
		for (let i = 0; i < line.length;) {
			if (line[i] !== "[") { i += 1; continue; }
			const closeIdx = line.indexOf("]", i + 1);
			if (closeIdx === -1) break;
			const prevChar = i > 0 ? line[i - 1] : "";
			const nextChar = line[closeIdx + 1] ?? "";
			if (nextChar === "(" || nextChar === ":") { i = closeIdx + 1; continue; }
			const inner = line.slice(i + 1, closeIdx);
			if (inner.includes("[")) { i += 1; continue; }
			if (inner.includes("@")) {
				for (const seg of inner.split(";")) {
					const m = seg.match(CITEKEY_SEG_RE);
					if (m) {
						const lower = m[1].toLowerCase();
						if (!unresolvedSeen.has(lower)) { unresolvedSeen.add(lower); unresolvedCitekeys.push(m[1]); }
					} else if (/^\s*\d+\s*$/u.test(seg)) {
						const n = Number.parseInt(seg.trim(), 10);
						if (n > 0) bracketCitedNumbers.add(n);
					}
				}
			} else if (
				/^[0-9][0-9,\s;\-–çelişki:]*$/iu.test(inner)
				&& !/[\p{L}\p{N}_$]/u.test(prevChar)
				&& !/[\p{L}\p{N}_]/u.test(nextChar)
				&& !(/\d,\d/u.test(inner) && inner.includes(";"))
				&& !/^\s*\d+,\d+\s*[-–]\s*\d+,\d+\s*$/u.test(inner)
			) {
				for (const tok of inner.split(/[,;]/u)) {
					const range = /(\d+)\s*[-–]\s*(\d+)/u.exec(tok);
					if (range) {
						const a = Number.parseInt(range[1], 10), b = Number.parseInt(range[2], 10);
						if (a > 0 && b >= a && b - a <= 50) for (let k = a; k <= b; k += 1) bracketCitedNumbers.add(k);
						continue;
					}
					for (const nm of tok.matchAll(/\b(\d+)\b/gu)) {
						const n = Number.parseInt(nm[1], 10);
						if (n > 0) bracketCitedNumbers.add(n);
					}
				}
			}
			i = closeIdx + 1;
		}
	}
	return { unresolvedCitekeys, bracketCitedNumbers };
}

function extractBodyHashNumbers(bodyText) {
	const scrubbed = bodyText.replace(/\[[^\]]*\]\([^)]*\)/gu, " ");
	const numbers = new Set();
	for (const m of scrubbed.matchAll(HASH_REF_RE)) {
		const n = Number.parseInt(m[1], 10);
		if (n > 0) numbers.add(n);
	}
	return numbers;
}

function extractAuthorYearCitations(bodyText) {
	const scrubbed = bodyText.replace(MD_IMG_RE, " ").replace(MD_LINK_RE, "$1");
	const citations = [];
	const pushSegment = (authorPart, years) => {
		const folded = foldTr(authorPart.replace(/[.,;:]+/gu, " "));
		if (!folded) return;
		const words = new Set(folded.split(/\s+/u).filter(Boolean));
		for (const y of years) citations.push({ folded, words, year: y.toLowerCase(), baseYear: y.slice(0, 4) });
	};
	for (const match of scrubbed.matchAll(PAREN_GROUP_RE)) {
		for (const seg of match[1].split(";")) {
			const years = [...seg.matchAll(YEAR_RE)].map((m) => m[1]);
			const idx = years.length > 0 ? seg.search(YEAR_SINGLE_RE) : -1;
			if (idx > 0) pushSegment(seg.slice(0, idx), years);
		}
	}
	for (const match of scrubbed.matchAll(NARRATIVE_CITE_RE)) {
		const years = [...match[2].matchAll(YEAR_RE)].map((m) => m[1]);
		if (years.length > 0) pushSegment(match[1], years);
	}
	return citations;
}

function indexCitationsByBaseYear(citations) {
	const byYear = new Map();
	for (let i = 0; i < citations.length; i += 1) {
		const c = citations[i];
		let list = byYear.get(c.baseYear);
		if (!list) {
			list = [];
			byYear.set(c.baseYear, list);
		}
		list.push(c);
	}
	return byYear;
}

function isAuthorYearCited(entry, citationsByYear) {
	if (!entry.surnameFolded || !entry.year) return false;
	const baseYear = entry.year.slice(0, 4);
	const bucket = citationsByYear.get(baseYear);
	if (!bucket || bucket.length === 0) return false;
	const isMulti = entry.surnameFolded.includes(" ");
	const phraseRe = isMulti ? new RegExp(`(?:^|\\s)${entry.surnameFolded.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?:$|\\s)`, "u") : null;
	for (let i = 0; i < bucket.length; i += 1) {
		const c = bucket[i];
		if ((c.year === entry.year || c.baseYear === baseYear) && (isMulti ? phraseRe.test(c.folded) : c.words.has(entry.surnameFolded))) {
			return true;
		}
	}
	return false;
}

function matchLineCaption(line, patterns) {
	for (let i = 0; i < patterns.length; i += 1) {
		const m = patterns[i].exec(line);
		if (m) return { num: Number.parseInt(m[1], 10), endIdx: m[0].length };
	}
	return null;
}

function isTableRow(line) {
	const t = line.trim();
	return t.startsWith("|") && t.includes("|", 1);
}

function isTableSeparator(line) {
	if (!isTableRow(line)) return false;
	const cells = line.trim().replace(/^\|/u, "").replace(/\|$/u, "").split("|").map((c) => c.trim());
	return cells.length > 0 && cells.every((c) => TABLE_SEP_CELL_RE.test(c));
}

function countMarkdownTables(lines) {
	let count = 0;
	for (let i = 0; i + 1 < lines.length; i += 1) {
		if (!isTableRow(lines[i]) || !isTableSeparator(lines[i + 1])) continue;
		count += 1;
		let j = i + 2;
		while (j < lines.length && isTableRow(lines[j])) j += 1;
		i = j - 1;
	}
	return count;
}

function extractFiguresAndTables(bodyLines) {
	const figureCaptions = [], tableCaptions = [], figureRefs = new Set(), tableRefs = new Set();
	for (const line of bodyLines) {
		const hasImg = line.includes("![");
		if (hasImg) {
			for (const m of line.matchAll(IMG_FIG_CAPTION_RE)) {
				const n = Number.parseInt(m[1], 10);
				if (n > 0) figureCaptions.push(n);
			}
		}
		let forFig = hasImg ? line.replace(MD_IMG_RE, " ") : line;
		let forTbl = forFig;
		const figCap = matchLineCaption(forFig, FIG_CAPTION_PATTERNS);
		if (figCap && figCap.num > 0) { figureCaptions.push(figCap.num); forFig = forFig.slice(figCap.endIdx); }
		const tblCap = matchLineCaption(forTbl, TBL_CAPTION_PATTERNS);
		if (tblCap && tblCap.num > 0) { tableCaptions.push(tblCap.num); forTbl = forTbl.slice(tblCap.endIdx); }
		const figText = forFig.includes("[") ? forFig.replace(MD_LINK_RE, "$1") : forFig;
		for (const m of figText.matchAll(FIG_REF_RE)) {
			const n = Number.parseInt(m[1], 10);
			if (n > 0) figureRefs.add(n);
		}
		const tblText = forTbl.includes("[") ? forTbl.replace(MD_LINK_RE, "$1") : forTbl;
		for (const m of tblText.matchAll(TABLE_REF_RE)) {
			const n = Number.parseInt(m[1], 10);
			if (n > 0) tableRefs.add(n);
		}
	}
	return { figureCaptions, tableCaptions, figureRefs, tableRefs, markdownTableCount: countMarkdownTables(bodyLines) };
}

function checkCaptionSequence(kindLabel, captions) {
	if (captions.length === 0) return [];
	const issues = [];
	if (captions[0] !== 1) issues.push(`${kindLabel} numaralandırması 1 yerine ${captions[0]} ile başlıyor.`);
	const seen = new Set([captions[0]]), dupReported = new Set();
	for (let i = 1; i < captions.length; i += 1) {
		const prev = captions[i - 1], curr = captions[i];
		if (seen.has(curr)) {
			if (!dupReported.has(curr)) { dupReported.add(curr); issues.push(`${kindLabel} ${curr} başlığı birden fazla kez kullanılmış.`); }
		} else if (curr < prev) {
			issues.push(`${kindLabel} numaralandırması sıra dışı: ${kindLabel} ${prev} sonrasında ${kindLabel} ${curr} geliyor.`);
		} else if (curr > prev + 1) {
			issues.push(`${kindLabel} numaralandırmasında atlama var: ${kindLabel} ${prev} sonrasında ${kindLabel} ${curr} geliyor.`);
		}
		seen.add(curr);
	}
	return issues;
}

/** Markdown belgesindeki atıf, kaynakça ve Şekil/Tablo tutarlılığını deterministik olarak denetler. */
export function checkDocumentConsistency(markdown, options = {}) {
	const emptyStats = {
		citedNumbers: [], definedReferences: 0, orphanReferences: [], unresolvedCitekeys: [],
		tableCaptions: [], figureCaptions: [], brokenTableRefs: [], brokenFigureRefs: [], numberingIssues: [],
	};
	if (typeof markdown !== "string" || markdown.trim().length === 0) {
		return { ok: true, errors: [], warnings: [], stats: emptyStats };
	}

	const errors = [], warnings = [];
	const { bodyLines, bibLines, hasBibSection } = splitBodyAndBib(sanitizeLines(markdown));
	const bodyText = bodyLines.join("\n");

	// a) Gövdede çözümlenmemiş [@citekey] anahtarları
	const { unresolvedCitekeys, bracketCitedNumbers } = scanBracketsInLines(bodyLines);
	const hasKnownList = Array.isArray(options.knownCitekeys);
	const knownSet = hasKnownList ? new Set(options.knownCitekeys.map((k) => String(k).toLowerCase())) : null;
	for (const key of unresolvedCitekeys) {
		if (hasKnownList && !knownSet.has(key.toLowerCase())) {
			errors.push({ code: "E_CONSISTENCY_UNRESOLVED_CITEKEY", message: `Gövdede kütüphanede tanımlı olmayan atıf anahtarı: [@${key}].` });
		} else {
			warnings.push({ code: "W_CONSISTENCY_UNRESOLVED_CITEKEY", message: `Gövdede çözümlenmemiş atıf anahtarı kaldı: [@${key}].` });
		}
	}

	// b) Tanımsız sayısal atıf [k] (k > N)
	const bibEntries = parseBibEntries(bibLines);
	const definedReferences = bibEntries.length;
	const explicitRefNums = new Set(bibEntries.filter((e) => e.number !== null).map((e) => e.number));
	const expectedCount = Number.isInteger(options.expectedCitationCount) && options.expectedCitationCount >= 0 ? options.expectedCitationCount : null;
	const effectiveCount = definedReferences > 0 ? definedReferences : (expectedCount ?? (hasBibSection ? 0 : null));
	const hashCitedNumbers = extractBodyHashNumbers(bodyText);
	const citedNumbers = [...new Set([...bracketCitedNumbers, ...hashCitedNumbers])].sort((a, b) => a - b);

	if (effectiveCount !== null) {
		for (const num of [...bracketCitedNumbers].sort((a, b) => a - b)) {
			if (num > effectiveCount || (explicitRefNums.size > 0 && !explicitRefNums.has(num))) {
				errors.push({ code: "E_CONSISTENCY_UNDEFINED_CITATION", message: `Metin içi sayısal atıf [${num}] kaynakçada tanımlı değil (toplam kaynak: ${effectiveCount}).` });
			}
		}
	}

	// c) Yetim (kullanılmayan) kaynakça girdileri
	const authorYearCitationsByYear = indexCitationsByBaseYear(extractAuthorYearCitations(bodyText));
	const orphanReferences = [];
	for (const entry of bibEntries) {
		const cited = (entry.number !== null && (bracketCitedNumbers.has(entry.number) || hashCitedNumbers.has(entry.number))) || isAuthorYearCited(entry, authorYearCitationsByYear);
		if (!cited) {
			orphanReferences.push(entry.label);
			const desc = entry.number !== null ? `[${entry.number}]` : `"${entry.label}"`;
			warnings.push({ code: "W_CONSISTENCY_ORPHAN_REFERENCE", message: `Kaynakça girdisi ${desc} metin içinde hiç atıf almadı.` });
		}
	}

	// d) Karşılıksız Şekil/Tablo atıfları
	const { figureCaptions, tableCaptions, figureRefs, tableRefs, markdownTableCount } = extractFiguresAndTables(bodyLines);
	const figCapSet = new Set(figureCaptions), tblCapSet = new Set(tableCaptions);
	const brokenFigureRefs = [...figureRefs].filter((n) => !figCapSet.has(n)).sort((a, b) => a - b);
	const brokenTableRefs = [...tableRefs].filter((n) => (tblCapSet.size > 0 ? !tblCapSet.has(n) : n > markdownTableCount)).sort((a, b) => a - b);
	for (const num of brokenFigureRefs) warnings.push({ code: "W_CONSISTENCY_BROKEN_FIGURE_REF", message: `Metinde gönderme yapılan Şekil ${num} için karşılık gelen şekil başlığı bulunamadı.` });
	for (const num of brokenTableRefs) warnings.push({ code: "W_CONSISTENCY_BROKEN_TABLE_REF", message: `Metinde gönderme yapılan Tablo ${num} için karşılık gelen tablo başlığı bulunamadı.` });

	// e) Sırası bozuk / atlamalı / yinelenen numaralandırma
	const numberingIssues = [...checkCaptionSequence("Tablo", tableCaptions), ...checkCaptionSequence("Şekil", figureCaptions)];
	for (const issue of numberingIssues) warnings.push({ code: "W_CONSISTENCY_NUMBERING_GAP", message: issue });

	return {
		ok: errors.length === 0, errors, warnings,
		stats: { citedNumbers, definedReferences, orphanReferences, unresolvedCitekeys, tableCaptions, figureCaptions, brokenTableRefs, brokenFigureRefs, numberingIssues },
	};
}
