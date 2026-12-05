import { XMLParser } from "fast-xml-parser";

import { ScienceDatabaseRequestError } from "./science-database-http.js";

const SECTION_TEXT_SNIPPET_CHARS = 1_200;
const MAX_SECTIONS_RETURNED = 10;

const xmlParser = new XMLParser({
	ignoreAttributes: false,
	removeNSPrefix: true,
	htmlEntities: true,
	parseTagValue: false,
});

// Object-mode parsing groups tags and loses the order of mixed inline text.
const orderedTextParser = new XMLParser({
	ignoreAttributes: false,
	preserveOrder: true,
	removeNSPrefix: true,
	trimValues: false,
	htmlEntities: true,
	parseTagValue: false,
});

const JATS_BLOCK_TAGS = new Set(["p", "title", "sec", "tr", "td", "th", "li", "list-item", "caption", "label", "def", "term", "break", "br"]);
const JATS_EXCLUDED_TAGS = new Set(["fig", "table-wrap", "ref-list"]);
const NON_PRIMARY_ABSTRACT_TYPES = new Set(["graphical", "toc", "key-points", "teaser"]);
const MONTH_MAP: Record<string, string> = Object.assign(Object.create(null) as Record<string, string>, {
	jan: "01",
	feb: "02",
	mar: "03",
	apr: "04",
	may: "05",
	jun: "06",
	jul: "07",
	aug: "08",
	sep: "09",
	oct: "10",
	nov: "11",
	dec: "12",
});
const TAG_BLOCK_RE_CACHE = new Map<string, RegExp>();
const DIRECT_CHILD_TOKEN_RE = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<!DOCTYPE\b(?:\[[\s\S]*?\]|[^>])*>|<(\/?)(?:[a-zA-Z_][\w.-]*:)?([a-zA-Z_][\w.-]*)(?=[\s/>])(?:"[^"]*"|'[^']*'|[^>"'])*?(\/?)>/g;

function getTagTokenRegex(tagName: string): RegExp {
	let re = TAG_BLOCK_RE_CACHE.get(tagName);
	if (!re) {
		re = new RegExp(`<!--[\\s\\S]*?-->|<!\\[CDATA\\[[\\s\\S]*?\\]\\]>|<(\\/?)(?:[a-zA-Z_][\\w.-]*:)?${tagName}(?=[\\s/>])(?:"[^"]*"|'[^']*'|[^>"'])*?(\\/?)>`, "g");
		TAG_BLOCK_RE_CACHE.set(tagName, re);
	}
	re.lastIndex = 0;
	return re;
}

function extractDirectChildBlocks(parentXml: string, tagName: string, maxBlocks = Number.POSITIVE_INFINITY): string[] {
	if (maxBlocks <= 0) return [];
	DIRECT_CHILD_TOKEN_RE.lastIndex = 0;
	const openMatch = DIRECT_CHILD_TOKEN_RE.exec(parentXml);
	if (!openMatch || openMatch[0].charCodeAt(1) === 33 || openMatch[0].charCodeAt(1) === 63 || openMatch[1] === "/" || openMatch[3] === "/") {
		return [];
	}
	const blocks: string[] = [];
	let depth = 0;
	let captureStart = -1;
	let m: RegExpExecArray | null;
	while ((m = DIRECT_CHILD_TOKEN_RE.exec(parentXml)) !== null) {
		const c1 = m[0].charCodeAt(1);
		if (c1 === 33 || c1 === 63) continue;
		const isClose = m[1] === "/";
		const name = m[2];
		const isSelfClosing = m[3] === "/";
		if (isSelfClosing) {
			if (depth === 0 && name === tagName) {
				blocks.push(m[0]);
				if (blocks.length >= maxBlocks) break;
			}
			continue;
		}
		if (!isClose) {
			if (depth === 0 && name === tagName) captureStart = m.index;
			depth += 1;
		} else {
			if (depth === 0) break;
			depth -= 1;
			if (depth === 0 && captureStart >= 0) {
				blocks.push(parentXml.slice(captureStart, m.index + m[0].length));
				captureStart = -1;
				if (blocks.length >= maxBlocks) break;
			}
		}
	}
	return blocks;
}

function extractRootElementBlock(xml: string, tagName: string): string | undefined {
	DIRECT_CHILD_TOKEN_RE.lastIndex = 0;
	let m: RegExpExecArray | null;
	while ((m = DIRECT_CHILD_TOKEN_RE.exec(xml)) !== null) {
		const c1 = m[0].charCodeAt(1);
		if (c1 === 33 || c1 === 63) continue;
		if (m[1] === "/" || m[2] !== tagName) return undefined;
		if (m[3] === "/") return m[0];
		return extractTopLevelBlocks(xml.slice(m.index), tagName, 1)[0];
	}
	return undefined;
}

function collapseWhitespace(value: string | undefined): string | undefined {
	if (!value) return undefined;
	const collapsed = value.replace(/\s+/g, " ").trim();
	return collapsed || undefined;
}

function extractTopLevelBlocks(xml: string, tagName: string, maxBlocks = Number.POSITIVE_INFINITY): string[] {
	if (maxBlocks <= 0) return [];
	const blocks: string[] = [];
	const re = getTagTokenRegex(tagName);
	let depth = 0;
	let start = -1;
	let m: RegExpExecArray | null;
	while ((m = re.exec(xml)) !== null) {
		const full = m[0];
		if (full.charCodeAt(1) === 33) continue; // <!-- comment or <![CDATA[
		const isClose = m[1] === "/";
		const isSelfClosing = m[2] === "/";
		if (isSelfClosing) {
			if (depth === 0) {
				blocks.push(full);
				if (blocks.length >= maxBlocks) break;
			}
			continue;
		}
		if (!isClose) {
			if (depth === 0) start = m.index;
			depth += 1;
		} else if (depth > 0) {
			depth -= 1;
			if (depth === 0 && start >= 0) {
				blocks.push(xml.slice(start, m.index + full.length));
				start = -1;
				if (blocks.length >= maxBlocks) break;
			}
		}
	}
	return blocks;
}

function hasInlineChildTags(value: unknown): boolean {
	if (!value || typeof value !== "object") return false;
	if (Array.isArray(value)) return value.some(hasInlineChildTags);
	for (const key of Object.keys(value as Record<string, unknown>)) {
		if (key !== "#text" && !key.startsWith("@_")) return true;
	}
	return false;
}

function parseOrderedFragmentText(fragment: string, tagName: string, excluded?: ReadonlySet<string>, blockSpaces = false): string | undefined {
	const parsed = orderedTextParser.parse(fragment);
	return orderedTextValue(orderedChildren(parsed, tagName)[0], excluded, blockSpaces);
}

function recordValue(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function listValue(value: unknown): unknown[] {
	if (value === undefined || value === null) return [];
	return Array.isArray(value) ? value : [value];
}

function stringValue(value: unknown): string | undefined {
	if (typeof value === "string" && value.trim()) return value.trim();
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	return undefined;
}

function numberValue(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
	return undefined;
}

function prune<T extends Record<string, unknown>>(record: T): Record<string, unknown> {
	return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined));
}

function textValue(value: unknown): string | undefined {
	if (typeof value === "string" || typeof value === "number") return stringValue(value);
	if (typeof value === "boolean") return String(value);
	if (Array.isArray(value)) {
		const parts = value.map((item) => textValue(item)).filter((item): item is string => Boolean(item));
		return parts.length ? parts.join(" ").replace(/\s+/g, " ").trim() : undefined;
	}
	const record = recordValue(value);
	const childEntries = Object.entries(record).filter(([key]) => !key.startsWith("@_"));
	if (childEntries.length === 1 && childEntries[0]?.[0] === "#text") {
		return stringValue(record["#text"]);
	}
	const parts = childEntries
		.map(([, item]) => textValue(item))
		.filter((item): item is string => Boolean(item));
	return parts.length ? parts.join(" ").replace(/\s+/g, " ").trim() : undefined;
}

function orderedChildren(value: unknown, tag: string): unknown[] {
	return listValue(value).flatMap((node) => {
		const children = recordValue(node)[tag];
		return children === undefined ? [] : [children];
	});
}

function orderedElements(value: unknown, tag: string): Array<{ attrs: Record<string, unknown>; children: unknown }> {
	return listValue(value).flatMap((node) => {
		const rec = recordValue(node);
		if (rec[tag] === undefined) return [];
		return [{ attrs: recordValue(rec[":@"]), children: rec[tag] }];
	});
}

function orderedText(value: unknown, excluded?: ReadonlySet<string>, blockSpaces = false): string {
	if (typeof value === "string" || typeof value === "number") return String(value);
	if (typeof value === "boolean") return String(value);
	if (Array.isArray(value)) return value.map((node) => orderedText(node, excluded, blockSpaces)).join("");
	let out = "";
	for (const [key, children] of Object.entries(recordValue(value))) {
		if (key === ":@" || key.startsWith("?")) continue;
		if (excluded?.has(key.toLowerCase())) continue;
		const inner = orderedText(children, excluded, blockSpaces);
		out += blockSpaces && JATS_BLOCK_TAGS.has(key.toLowerCase()) ? ` ${inner} ` : inner;
	}
	return out;
}

function orderedTextValue(value: unknown, excluded?: ReadonlySet<string>, blockSpaces = false): string | undefined {
	return orderedText(value, excluded, blockSpaces).replace(/\s+/g, " ").trim() || undefined;
}

function orderedPubmedSet(xml: string): unknown {
	return orderedChildren(orderedTextParser.parse(xml), "PubmedArticleSet")[0];
}

function dateObject(value: unknown): Record<string, string> | undefined {
	const record = recordValue(value);
	const medlineDate = textValue(record.MedlineDate);
	const year = textValue(record.Year) ?? medlineDate?.match(/\b(\d{4})\b/)?.[1];
	const monthRaw = textValue(record.Month);
	const day = textValue(record.Day);
	const month = monthRaw ? (MONTH_MAP[monthRaw.toLowerCase()] ?? (/^\d+$/.test(monthRaw) ? monthRaw.padStart(2, "0") : monthRaw)) : undefined;
	const output = prune({
		year,
		month,
		day: day && /^\d+$/.test(day) ? day.padStart(2, "0") : day,
		...(medlineDate && !textValue(record.Year) ? { medlineDate } : {}),
	});
	return Object.keys(output).length ? output as Record<string, string> : undefined;
}

function parseArticleIds(article: Record<string, unknown>): Record<string, string> {
	const identifiers: Record<string, string> = {};
	const citation = recordValue(article.MedlineCitation);
	const pmid = textValue(citation.PMID);
	if (pmid) identifiers.pmid = pmid;
	const articleIds = recordValue(recordValue(article.PubmedData).ArticleIdList).ArticleId;
	for (const item of listValue(articleIds)) {
		const record = recordValue(item);
		const idType = stringValue(record["@_IdType"])?.toLowerCase();
		const value = textValue(item);
		if (!idType || !value) continue;
		if (idType === "pubmed") identifiers.pmid = value;
		else if (idType === "pmc") identifiers.pmc = value;
		else if (idType === "doi") identifiers.doi = value;
		else if (idType === "pii") identifiers.pii = value;
	}
	return identifiers;
}

function parseAuthors(value: unknown): Array<Record<string, unknown>> {
	return listValue(value).map((item) => {
		const author = recordValue(item);
		const collective = textValue(author.CollectiveName);
		const affiliations = listValue(author.AffiliationInfo)
			.flatMap((info) => listValue(recordValue(info).Affiliation))
			.map((affiliation) => textValue(affiliation))
			.filter((affiliation): affiliation is string => Boolean(affiliation));
		if (collective) return { collectiveName: collective, affiliations };
		return prune({
			lastName: textValue(author.LastName),
			foreName: textValue(author.ForeName),
			initials: textValue(author.Initials),
			affiliations,
		});
	});
}

function resolveInlineTitle(rawTitle: unknown, rawXmlBlock: string | undefined, orderedNode: unknown): string | undefined {
	if (orderedNode !== undefined) return orderedTextValue(orderedNode);
	if (rawTitle === undefined || rawTitle === null) return undefined;
	if (!hasInlineChildTags(rawTitle)) return collapseWhitespace(textValue(rawTitle));
	if (rawXmlBlock) {
		const frag = extractDirectChildBlocks(rawXmlBlock, "ArticleTitle", 1)[0];
		if (frag) return parseOrderedFragmentText(frag, "ArticleTitle");
	}
	return collapseWhitespace(textValue(rawTitle));
}

function resolveInlineAbstractParts(rawAbstractText: unknown, rawXmlBlock: string | undefined, orderedAbstract: unknown): string[] {
	if (orderedAbstract !== undefined) {
		return orderedChildren(orderedAbstract, "AbstractText")
			.map((part) => orderedTextValue(part))
			.filter((part): part is string => Boolean(part));
	}
	const items = listValue(rawAbstractText);
	if (!items.length) return [];
	if (!items.some(hasInlineChildTags)) {
		return items.map((part) => collapseWhitespace(textValue(part))).filter((part): part is string => Boolean(part));
	}
	if (rawXmlBlock) {
		const absFrag = extractDirectChildBlocks(rawXmlBlock, "Abstract", 1)[0];
		if (absFrag) {
			const parsed = orderedChildren(orderedTextParser.parse(absFrag), "Abstract")[0];
			return orderedChildren(parsed, "AbstractText")
				.map((part) => orderedTextValue(part))
				.filter((part): part is string => Boolean(part));
		}
	}
	return items.map((part) => collapseWhitespace(textValue(part))).filter((part): part is string => Boolean(part));
}

function parsePubmedArticle(value: unknown, orderedArticle: unknown, rawBlock?: string): Record<string, unknown> {
	const articleRoot = recordValue(value);
	const citation = recordValue(articleRoot.MedlineCitation);
	const article = recordValue(citation.Article);
	const journal = recordValue(article.Journal);
	const issue = recordValue(journal.JournalIssue);
	const orderedCitation = orderedArticle !== undefined ? orderedChildren(orderedArticle, "MedlineCitation")[0] : undefined;
	const orderedContent = orderedCitation !== undefined ? orderedChildren(orderedCitation, "Article")[0] : undefined;
	const orderedAbstract = orderedContent !== undefined ? orderedChildren(orderedContent, "Abstract")[0] : undefined;
	const citationBlock = rawBlock ? extractDirectChildBlocks(rawBlock, "MedlineCitation", 1)[0] : undefined;
	const articleBlock = citationBlock ? extractDirectChildBlocks(citationBlock, "Article", 1)[0] : undefined;
	const abstractParts = resolveInlineAbstractParts(recordValue(article.Abstract).AbstractText, articleBlock, orderedAbstract);
	const publicationTypes = listValue(recordValue(article.PublicationTypeList).PublicationType)
		.map((item) => textValue(item))
		.filter((item): item is string => Boolean(item));
	const meshTerms = listValue(recordValue(citation.MeshHeadingList).MeshHeading)
		.map((heading) => textValue(recordValue(heading).DescriptorName))
		.filter((term): term is string => Boolean(term));
	const identifiers = parseArticleIds(articleRoot);
	const citationRecord = prune({
		volume: textValue(issue.Volume),
		issue: textValue(issue.Issue),
		pages: textValue(recordValue(article.Pagination).MedlinePgn),
	});
	return prune({
		identifiers,
		pmid: identifiers.pmid,
		pmcid: identifiers.pmc,
		doi: identifiers.doi,
		title: resolveInlineTitle(
			article.ArticleTitle,
			articleBlock,
			orderedContent !== undefined ? orderedChildren(orderedContent, "ArticleTitle")[0] : undefined,
		),
		abstract: abstractParts.length ? abstractParts.join("\n") : undefined,
		journal: prune({
			title: textValue(journal.Title),
			isoAbbreviation: textValue(journal.ISOAbbreviation),
		}),
		authors: parseAuthors(recordValue(article.AuthorList).Author),
		publicationDate: dateObject(issue.PubDate) ?? dateObject(article.ArticleDate),
		meshTerms,
		articleTypes: publicationTypes,
		language: textValue(article.Language),
		citation: citationRecord,
		url: identifiers.pmid ? `https://pubmed.ncbi.nlm.nih.gov/${identifiers.pmid}/` : undefined,
		doiUrl: identifiers.doi ? `https://doi.org/${identifiers.doi}` : undefined,
	});
}

function parsePubmedBookArticle(value: unknown, orderedBook: unknown, rawBlock?: string): Record<string, unknown> {
	const root = recordValue(value);
	const doc = recordValue(root.BookDocument);
	const book = recordValue(doc.Book);
	const orderedDoc = orderedBook !== undefined ? orderedChildren(orderedBook, "BookDocument")[0] : undefined;
	const orderedAbstract = orderedDoc !== undefined ? orderedChildren(orderedDoc, "Abstract")[0] : undefined;
	const docBlock = rawBlock ? extractDirectChildBlocks(rawBlock, "BookDocument", 1)[0] : undefined;
	const abstractParts = resolveInlineAbstractParts(recordValue(doc.Abstract).AbstractText, docBlock, orderedAbstract);
	const pmid = textValue(doc.PMID);
	const identifiers: Record<string, string> = pmid ? { pmid } : {};
	for (const item of listValue(recordValue(root.PubmedBookData).ArticleIdList ? recordValue(recordValue(root.PubmedBookData).ArticleIdList).ArticleId : recordValue(doc.ArticleIdList).ArticleId)) {
		const rec = recordValue(item);
		const idType = stringValue(rec["@_IdType"])?.toLowerCase();
		const val = textValue(item);
		if (idType && val && ["pubmed", "pmc", "doi", "pii"].includes(idType)) {
			identifiers[idType === "pubmed" ? "pmid" : idType] = val;
		}
	}
	const authorList = listValue(doc.AuthorList).flatMap((l) => listValue(recordValue(l).Author));
	return prune({
		identifiers,
		pmid: identifiers.pmid,
		pmcid: identifiers.pmc,
		doi: identifiers.doi,
		title: resolveInlineTitle(
			doc.ArticleTitle,
			docBlock,
			orderedDoc !== undefined ? orderedChildren(orderedDoc, "ArticleTitle")[0] : undefined,
		) ?? textValue(book.BookTitle),
		abstract: abstractParts.length ? abstractParts.join("\n") : undefined,
		journal: prune({ title: textValue(book.BookTitle) }),
		authors: parseAuthors(authorList),
		publicationDate: dateObject(book.PubDate) ?? dateObject(doc.ContributionDate),
		meshTerms: [],
		articleTypes: listValue(doc.PublicationType).map((item) => textValue(item)).filter((item): item is string => Boolean(item)),
		language: textValue(doc.Language),
		citation: {},
		url: identifiers.pmid ? `https://pubmed.ncbi.nlm.nih.gov/${identifiers.pmid}/` : undefined,
		doiUrl: identifiers.doi ? `https://doi.org/${identifiers.doi}` : undefined,
	});
}

export function parsePubmedArticles(xml: string): Record<string, unknown>[] {
	const parsed = recordValue(xmlParser.parse(xml));
	const set = recordValue(parsed.PubmedArticleSet);
	const rawArticles = listValue(set.PubmedArticle);
	const rawBooks = listValue(set.PubmedBookArticle);
	const articleBlocks = rawArticles.length ? extractTopLevelBlocks(xml, "PubmedArticle") : [];
	const bookBlocks = rawBooks.length ? extractTopLevelBlocks(xml, "PubmedBookArticle") : [];
	const needFullOrdered = (rawArticles.length > 0 && articleBlocks.length !== rawArticles.length)
		|| (rawBooks.length > 0 && bookBlocks.length !== rawBooks.length);
	if (needFullOrdered) {
		const orderedSet = orderedPubmedSet(xml);
		const orderedArticles = orderedChildren(orderedSet, "PubmedArticle");
		const orderedBooks = orderedChildren(orderedSet, "PubmedBookArticle");
		return [
			...rawArticles.map((article, index) => parsePubmedArticle(article, orderedArticles[index])),
			...rawBooks.map((book, index) => parsePubmedBookArticle(book, orderedBooks[index])),
		];
	}
	return [
		...rawArticles.map((article, index) => parsePubmedArticle(article, undefined, articleBlocks[index])),
		...rawBooks.map((book, index) => parsePubmedBookArticle(book, undefined, bookBlocks[index])),
	];
}

function jatsArticleId(meta: Record<string, unknown>, type: string): string | undefined {
	for (const item of listValue(meta["article-id"])) {
		const record = recordValue(item);
		if (stringValue(record["@_pub-id-type"])?.toLowerCase() === type) return textValue(item);
	}
	return undefined;
}

function truncateText(value: string | undefined, limit: number): string | undefined {
	if (!value) return undefined;
	const clean = value.replace(/\s+/g, " ").trim();
	return clean.length > limit ? `${clean.slice(0, limit).trimEnd()}...` : clean;
}

function isOpenLicense(licenseType: string | undefined, licenseUrl: string | undefined): boolean {
	const t = (licenseType ?? "").trim().toLowerCase();
	const u = (licenseUrl ?? "").toLowerCase();
	if (
		t
		&& !/(?:^|[\s_-])(?:no|non|not)[\s_-]*(?:open[-_ ]?access|public[-_ ]?domain|pmc[-_ ]?open|cc(?=$|[\s_-]))/.test(t)
		&& /(?:^|[\s_-])(?:cc[-_ ]?(?:by|zero|0)|cc(?=$|\s)|open[-_ ]?access|public[-_ ]?domain|pmc[-_ ]?open)(?=$|[\s_/-])/.test(t)
	) {
		return true;
	}
	if (/creativecommons\.org\/(?:licenses\/by|publicdomain\/(?:zero|mark))/.test(u)) return true;
	return false;
}

function selectJatsLicense(meta: Record<string, unknown>): { permissions: Record<string, unknown>; type?: string; url?: string; isOpenAccess: boolean } {
	const permList = listValue(meta.permissions).map(recordValue);
	const firstPerm = permList[0] ?? {};
	const candidates: Array<{ type?: string; url?: string; isOpenAccess: boolean }> = [];
	for (const perm of permList) {
		for (const rawLic of listValue(perm.license)) {
			const lic = recordValue(rawLic);
			const type = stringValue(lic["@_license-type"]);
			const extLinks = listValue(lic["license-p"]).flatMap((p) => listValue(recordValue(p)["ext-link"])).map(recordValue);
			const extLink = extLinks.find((link) => isOpenLicense(undefined, stringValue(link["@_href"])))
				?? extLinks.find((link) => stringValue(link["@_href"]));
			const url = stringValue(lic["@_href"]) ?? stringValue(extLink?.["@_href"]) ?? textValue(lic.license_ref);
			if (type || url) candidates.push({ type, url, isOpenAccess: isOpenLicense(type, url) });
		}
	}
	const best = candidates.find((c) => c.isOpenAccess) ?? candidates[0];
	return { permissions: firstPerm, type: best?.type, url: best?.url, isOpenAccess: best?.isOpenAccess ?? false };
}

function assertNotHtmlJats(xml: string): string {
	const trimmed = xml.trimStart();
	if (/^<!doctype\s+html\b|^<html[\s>]/i.test(trimmed)) {
		throw new ScienceDatabaseRequestError("Europe PMC fullTextXML yerine HTML sayfası döndürdü.", 200);
	}
	return trimmed;
}

/** Lightweight permissions-only parser for `copyrightStatus()`: slices root `<article>`'s direct `<front>` to skip body & back references. */
export function parseJatsPermissionsXml(xml: string): { license: Record<string, unknown>; copyright: Record<string, unknown> } {
	const trimmed = assertNotHtmlJats(xml);
	const articleBlock = extractRootElementBlock(trimmed, "article");
	const frontBlock = articleBlock ? extractDirectChildBlocks(articleBlock, "front", 1)[0] : undefined;
	const parsed = articleBlock
		? recordValue(xmlParser.parse(frontBlock ? `<article>${frontBlock}</article>` : "<article/>"))
		: recordValue(xmlParser.parse(trimmed));
	const article = recordValue(parsed.article);
	const meta = recordValue(recordValue(article.front)["article-meta"]);
	const { permissions, type: licenseType, url: licenseUrl, isOpenAccess } = selectJatsLicense(meta);
	return {
		license: prune({ type: licenseType, url: licenseUrl, isOpenAccess }),
		copyright: prune({
			statement: textValue(permissions["copyright-statement"]),
			year: numberValue(textValue(permissions["copyright-year"])),
		}),
	};
}

export function parseFullTextXml(xml: string, pmcid: string, fallback: Record<string, unknown> = {}): Record<string, unknown> {
	const trimmed = assertNotHtmlJats(xml);
	const articleBlock = extractRootElementBlock(trimmed, "article");
	const frontBlock = articleBlock ? extractDirectChildBlocks(articleBlock, "front", 1)[0] : undefined;
	const bodyBlock = articleBlock ? extractDirectChildBlocks(articleBlock, "body", 1)[0] : undefined;
	const useSlices = Boolean(articleBlock && (frontBlock || bodyBlock));
	const parsed = recordValue(xmlParser.parse(frontBlock ? `<article>${frontBlock}</article>` : useSlices ? "<article/>" : trimmed));
	const article = recordValue(parsed.article);
	const meta = recordValue(recordValue(article.front)["article-meta"]);

	const sections: Array<{ index: number; title: string; textSnippet: string | undefined }> = [];
	let orderedTitle: string | undefined;
	let orderedAbstractText: string | undefined;

	if (useSlices) {
		if (bodyBlock) {
			const secBlocks = extractDirectChildBlocks(bodyBlock, "sec");
			if (secBlocks.length) {
				for (let index = 0; index < secBlocks.length && sections.length < MAX_SECTIONS_RETURNED; index += 1) {
					const secNode = orderedChildren(orderedTextParser.parse(secBlocks[index]!), "sec")[0];
					const bodyText = orderedTextValue(secNode, JATS_EXCLUDED_TAGS, true);
					const textSnippet = truncateText(bodyText, SECTION_TEXT_SNIPPET_CHARS);
					if (!textSnippet) continue;
					const title = orderedTextValue(orderedChildren(secNode, "title")[0], JATS_EXCLUDED_TAGS, true) ?? `Bölüm ${index + 1}`;
					sections.push({ index: index + 1, title, textSnippet });
				}
			} else {
				const orderedBody = orderedChildren(orderedTextParser.parse(bodyBlock), "body")[0];
				const plainBody = orderedTextValue(orderedBody, JATS_EXCLUDED_TAGS, true);
				if (plainBody) sections.push({ index: 1, title: "Bölüm 1", textSnippet: truncateText(plainBody, SECTION_TEXT_SNIPPET_CHARS) });
			}
		}
		if (frontBlock) {
			const metaBlock = extractDirectChildBlocks(frontBlock, "article-meta", 1)[0];
			const titleGroupBlock = metaBlock ? extractDirectChildBlocks(metaBlock, "title-group", 1)[0] : undefined;
			const titleBlock = titleGroupBlock ? extractDirectChildBlocks(titleGroupBlock, "article-title", 1)[0] : undefined;
			if (titleBlock) orderedTitle = parseOrderedFragmentText(titleBlock, "article-title");
			const absBlocks = metaBlock ? extractDirectChildBlocks(metaBlock, "abstract") : [];
			if (absBlocks.length) {
				const orderedAbstracts = orderedElements(orderedTextParser.parse(`<r>${absBlocks.join("")}</r>`), "r")
					.flatMap((root) => orderedElements(root.children, "abstract"));
				const primaryAbstract = orderedAbstracts.find((el) => !NON_PRIMARY_ABSTRACT_TYPES.has(String(el.attrs["@_abstract-type"] ?? "").toLowerCase()))
					?? orderedAbstracts[0];
				if (primaryAbstract) orderedAbstractText = orderedTextValue(primaryAbstract.children, JATS_EXCLUDED_TAGS, true);
			}
		}
	} else {
		const orderedArticle = orderedChildren(orderedTextParser.parse(trimmed), "article")[0];
		const orderedFront = orderedChildren(orderedArticle, "front")[0];
		const orderedMeta = orderedChildren(orderedFront, "article-meta")[0];
		const orderedBody = orderedChildren(orderedArticle, "body")[0];
		const orderedSecs = orderedChildren(orderedBody, "sec");
		if (orderedSecs.length) {
			for (let index = 0; index < orderedSecs.length && sections.length < MAX_SECTIONS_RETURNED; index += 1) {
				const sec = orderedSecs[index];
				const bodyText = orderedTextValue(sec, JATS_EXCLUDED_TAGS, true);
				const textSnippet = truncateText(bodyText, SECTION_TEXT_SNIPPET_CHARS);
				if (!textSnippet) continue;
				const title = orderedTextValue(orderedChildren(sec, "title")[0], JATS_EXCLUDED_TAGS, true) ?? `Bölüm ${index + 1}`;
				sections.push({ index: index + 1, title, textSnippet });
			}
		} else {
			const plainBody = orderedTextValue(orderedBody, JATS_EXCLUDED_TAGS, true);
			if (plainBody) sections.push({ index: 1, title: "Bölüm 1", textSnippet: truncateText(plainBody, SECTION_TEXT_SNIPPET_CHARS) });
		}
		const orderedAbstracts = orderedElements(orderedMeta, "abstract");
		const primaryAbstract = orderedAbstracts.find((el) => !NON_PRIMARY_ABSTRACT_TYPES.has(String(el.attrs["@_abstract-type"] ?? "").toLowerCase()))
			?? orderedAbstracts[0];
		const orderedTitleGroup = orderedChildren(orderedMeta, "title-group")[0];
		orderedTitle = orderedTextValue(orderedChildren(orderedTitleGroup, "article-title")[0]);
		orderedAbstractText = primaryAbstract ? orderedTextValue(primaryAbstract.children, JATS_EXCLUDED_TAGS, true) : undefined;
	}
	const { permissions, type: licenseType, url: licenseUrl, isOpenAccess } = selectJatsLicense(meta);
	return prune({
		inputId: pmcid,
		pmcid,
		pmid: jatsArticleId(meta, "pmid") ?? stringValue(fallback.pmid),
		doi: jatsArticleId(meta, "doi") ?? stringValue(fallback.doi),
		title: orderedTitle ?? textValue(recordValue(meta["title-group"])["article-title"]) ?? stringValue(fallback.title),
		abstract: truncateText(orderedAbstractText, 2_000) ?? stringValue(fallback.abstractText),
		fullTextStatus: "retrieved",
		fullTextAvailable: true,
		sectionCount: sections.length,
		sections,
		license: prune({
			type: licenseType,
			url: licenseUrl,
			isOpenAccess,
		}),
		copyright: prune({
			statement: textValue(permissions["copyright-statement"]),
			year: numberValue(textValue(permissions["copyright-year"])),
		}),
		rawXmlBytes: Buffer.byteLength(xml, "utf8"),
		url: `https://pmc.ncbi.nlm.nih.gov/articles/${pmcid}/`,
		contentPolicy: "Döndürülen bölüm alıntıları sınırlıdır; ham fullTextXML araç çıktısına dahil edilmez.",
	});
}

/** Lightweight copyright-statement map keyed by PMID for `copyrightStatus()` without parsing authors/MeSH/abstracts. */
export function copyrightOnlyFromPubmedXml(xml: string): Map<string, string | undefined> {
	const map = new Map<string, string | undefined>();
	if (!xml.includes("CopyrightInformation")) return map;
	for (const block of extractTopLevelBlocks(xml, "PubmedArticle")) {
		if (!block.includes("CopyrightInformation")) continue;
		const citation = extractDirectChildBlocks(block, "MedlineCitation", 1)[0];
		const pmidFrag = citation ? extractDirectChildBlocks(citation, "PMID", 1)[0] : undefined;
		const pmid = pmidFrag ? textValue(recordValue(xmlParser.parse(pmidFrag)).PMID) : undefined;
		const pubmedData = extractDirectChildBlocks(block, "PubmedData", 1)[0];
		const idListFrag = pubmedData ? extractDirectChildBlocks(pubmedData, "ArticleIdList", 1)[0] : undefined;
		const resolvedPmid = parseArticleIds({
			MedlineCitation: pmid ? { PMID: pmid } : {},
			PubmedData: idListFrag ? recordValue(xmlParser.parse(idListFrag)) : {},
		}).pmid;
		if (!resolvedPmid) continue;
		const articleFrag = citation ? extractDirectChildBlocks(citation, "Article", 1)[0] : undefined;
		const abstractFrag = articleFrag ? extractDirectChildBlocks(articleFrag, "Abstract", 1)[0] : undefined;
		const copyFrag = abstractFrag ? extractDirectChildBlocks(abstractFrag, "CopyrightInformation", 1)[0] : undefined;
		const copyright = copyFrag ? textValue(recordValue(xmlParser.parse(copyFrag)).CopyrightInformation) : undefined;
		if (copyright) map.set(resolvedPmid, copyright);
	}
	return map;
}

export function copyrightFromPubmedXml(xml: string): Map<string, Record<string, unknown>> {
	const map = new Map<string, Record<string, unknown>>();
	const parsed = recordValue(xmlParser.parse(xml));
	const set = recordValue(parsed.PubmedArticleSet);
	const rawArticles = listValue(set.PubmedArticle);
	const articleBlocks = rawArticles.length ? extractTopLevelBlocks(xml, "PubmedArticle") : [];
	const orderedArticles = articleBlocks.length === rawArticles.length
		? undefined
		: orderedChildren(orderedPubmedSet(xml), "PubmedArticle");
	for (let index = 0; index < rawArticles.length; index += 1) {
		const rawArticle = rawArticles[index];
		const article = orderedArticles
			? parsePubmedArticle(rawArticle, orderedArticles[index])
			: parsePubmedArticle(rawArticle, undefined, articleBlocks[index]);
		const pmid = stringValue(article.pmid);
		if (!pmid) continue;
		const pubmedArticle = recordValue(rawArticle);
		const copyright = textValue(recordValue(recordValue(recordValue(pubmedArticle.MedlineCitation).Article).Abstract).CopyrightInformation);
		map.set(pmid, { article, copyright });
	}
	return map;
}
