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
	const monthMap: Record<string, string> = {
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
	};
	const medlineDate = textValue(record.MedlineDate);
	const year = textValue(record.Year) ?? medlineDate?.match(/\b(\d{4})\b/)?.[1];
	const monthRaw = textValue(record.Month);
	const day = textValue(record.Day);
	const month = monthRaw ? (monthMap[monthRaw.toLowerCase()] ?? (/^\d+$/.test(monthRaw) ? monthRaw.padStart(2, "0") : monthRaw)) : undefined;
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

function parsePubmedArticle(value: unknown, orderedArticle: unknown): Record<string, unknown> {
	const articleRoot = recordValue(value);
	const citation = recordValue(articleRoot.MedlineCitation);
	const article = recordValue(citation.Article);
	const journal = recordValue(article.Journal);
	const issue = recordValue(journal.JournalIssue);
	const orderedCitation = orderedChildren(orderedArticle, "MedlineCitation")[0];
	const orderedContent = orderedChildren(orderedCitation, "Article")[0];
	const orderedAbstract = orderedChildren(orderedContent, "Abstract")[0];
	const abstractParts = orderedChildren(orderedAbstract, "AbstractText")
		.map((part) => orderedTextValue(part))
		.filter((part): part is string => Boolean(part));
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
		title: orderedTextValue(orderedChildren(orderedContent, "ArticleTitle")[0]),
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

function parsePubmedBookArticle(value: unknown, orderedBook: unknown): Record<string, unknown> {
	const root = recordValue(value);
	const doc = recordValue(root.BookDocument);
	const book = recordValue(doc.Book);
	const orderedDoc = orderedChildren(orderedBook, "BookDocument")[0];
	const orderedAbstract = orderedChildren(orderedDoc, "Abstract")[0];
	const abstractParts = orderedChildren(orderedAbstract, "AbstractText")
		.map((part) => orderedTextValue(part))
		.filter((part): part is string => Boolean(part));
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
		title: orderedTextValue(orderedChildren(orderedDoc, "ArticleTitle")[0]) ?? textValue(book.BookTitle),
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
	const orderedSet = orderedPubmedSet(xml);
	const orderedArticles = orderedChildren(orderedSet, "PubmedArticle");
	const orderedBooks = orderedChildren(orderedSet, "PubmedBookArticle");
	return [
		...listValue(set.PubmedArticle).map((article, index) => parsePubmedArticle(article, orderedArticles[index])),
		...listValue(set.PubmedBookArticle).map((book, index) => parsePubmedBookArticle(book, orderedBooks[index])),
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

export function parseFullTextXml(xml: string, pmcid: string, fallback: Record<string, unknown> = {}): Record<string, unknown> {
	const trimmed = xml.trimStart();
	if (/^<!doctype\s+html\b|^<html[\s>]/i.test(trimmed)) {
		throw new ScienceDatabaseRequestError("Europe PMC fullTextXML yerine HTML sayfası döndürdü.", 200);
	}
	const parsed = recordValue(xmlParser.parse(trimmed));
	const article = recordValue(parsed.article);
	const meta = recordValue(recordValue(article.front)["article-meta"]);
	const orderedArticle = orderedChildren(orderedTextParser.parse(trimmed), "article")[0];
	const orderedFront = orderedChildren(orderedArticle, "front")[0];
	const orderedMeta = orderedChildren(orderedFront, "article-meta")[0];
	const orderedBody = orderedChildren(orderedArticle, "body")[0];
	const orderedSecs = orderedChildren(orderedBody, "sec");
	const sections = orderedSecs.length
		? orderedSecs
			.map((sec, index) => {
				const title = orderedTextValue(orderedChildren(sec, "title")[0], JATS_EXCLUDED_TAGS, true) ?? `Bölüm ${index + 1}`;
				const bodyText = orderedTextValue(sec, JATS_EXCLUDED_TAGS, true);
				return {
					index: index + 1,
					title,
					textSnippet: truncateText(bodyText, SECTION_TEXT_SNIPPET_CHARS),
				};
			})
			.filter((section) => section.textSnippet)
			.slice(0, MAX_SECTIONS_RETURNED)
		: (() => {
			const plainBody = orderedTextValue(orderedBody, JATS_EXCLUDED_TAGS, true);
			return plainBody ? [{ index: 1, title: "Bölüm 1", textSnippet: truncateText(plainBody, SECTION_TEXT_SNIPPET_CHARS) }] : [];
		})();
	const orderedAbstracts = orderedElements(orderedMeta, "abstract");
	const primaryAbstract = orderedAbstracts.find((el) => !NON_PRIMARY_ABSTRACT_TYPES.has(String(el.attrs["@_abstract-type"] ?? "").toLowerCase()))
		?? orderedAbstracts[0];
	const orderedTitleGroup = orderedChildren(orderedMeta, "title-group")[0];
	const orderedTitle = orderedTextValue(orderedChildren(orderedTitleGroup, "article-title")[0]);
	const orderedAbstractText = primaryAbstract ? orderedTextValue(primaryAbstract.children, JATS_EXCLUDED_TAGS, true) : undefined;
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

export function copyrightFromPubmedXml(xml: string): Map<string, Record<string, unknown>> {
	const map = new Map<string, Record<string, unknown>>();
	const parsed = recordValue(xmlParser.parse(xml));
	const set = recordValue(parsed.PubmedArticleSet);
	const orderedArticles = orderedChildren(orderedPubmedSet(xml), "PubmedArticle");
	for (const [index, rawArticle] of listValue(set.PubmedArticle).entries()) {
		const article = parsePubmedArticle(rawArticle, orderedArticles[index]);
		const pmid = stringValue(article.pmid);
		if (!pmid) continue;
		const pubmedArticle = recordValue(rawArticle);
		const copyright = textValue(recordValue(recordValue(recordValue(pubmedArticle.MedlineCitation).Article).Abstract).CopyrightInformation);
		map.set(pmid, { article, copyright });
	}
	return map;
}
