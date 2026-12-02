import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { XMLValidator } from "fast-xml-parser";
import JSZip from "jszip";

import { hasBibliographySection, resolveBibliographySources } from "./parser.js";
import type { DocxProfile } from "./profiles.js";
import type { DocxBlock, DocxIr, DocxSource } from "./types.js";

export type PreflightCheckStatus = "pass" | "warn" | "fail";
export interface OrcidValidationResult { valid: boolean; normalized: string | null; reason?: string; }
export interface DergiparkPreflightOptions { blindReview?: boolean; }
export interface BlindReviewRedactionResult { ir: DocxIr; redactionCount: number; redactedFields: string[]; }
export interface StripDocxMetadataResult { stripped: string[]; }

export interface DergiparkPreflightCheck { id: string; label: string; status: PreflightCheckStatus; message: string; details?: string[]; }

export interface DergiparkPreflightReport {
	kind?: "dergipark" | "yok-tez";
	ok: boolean; readyForBlindReview: boolean; blindReviewRequested: boolean;
	checks: DergiparkPreflightCheck[]; errors: string[]; warnings: string[]; summary: string;
}

export type DocxPreflightReport = DergiparkPreflightReport;

interface LeakageFinding { location: string; kind: string; match: string; }

const BLIND_METADATA_MASK = "[Kör Hakemlik İçin Gizlendi]";
const BLIND_TEXT_MASK = "[GİZLENDİ]";
const ORCID_URL_PREFIX_RE = /^https?:\/\/(?:www\.)?orcid\.org\//iu;
const ORCID_CANONICAL_RE = /^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/u;
const ORCID_INLINE_RE = /(?:https?:\/\/(?:www\.)?orcid\.org\/)?\b\d{4}-\d{4}-\d{4}-\d{3}[\dXx]\b/gu;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gu;
const HARD_TODO_RE = /\b(?:TODO|TBD|FIXME)\b/iu;
const COVER_ETHICS_PLACEHOLDER_RE =
	/(?:\[\s*(?:enstitü\s+adı|anabilim\s+dalı|institute\s+name|department\s+name)\s*\]|\[\s*yazar\s+taraf[ıi]ndan\s+doldurulmal[ıi]d[ıi]r[^\]]*\]?|(?:unvan[ıi],?\s+)?ad[ıi]\s+soyad[ıi]\b)/iu;
const PLACEHOLDER_RE =
	/(?:\[[^\]]*(?:etik|doldurulmal[ıi]d[ıi]r|belirtilmelidir|yazar|kurul|beyan|telif|katk[ıi]|eklenecek|enstitü\s+adı|anabilim\s+dalı|institute\s+name|department\s+name)[^\]]*\]|\[\s*yazar\s+taraf[ıi]ndan\s+doldurulmal[ıi]d[ıi]r|(?:unvan[ıi],?\s+)?ad[ıi]\s+soyad[ıi]\b|\.{3}\s*(?:belirtilmelidir|doldurulmal[ıi]d[ıi]r)|yazar taraf[ıi]ndan doldurulmal[ıi]d[ıi]r|belirtilmelidir)/iu;
const PARENTHETICAL_RE = /\(([^()]{4,200})\)/gu;
const AUTHOR_YEAR_ENTRY_RE = /^\s*([^,;()]{2,80}?)\s*,\s*(?:(?:19|20)\d{2}[a-z]?|n\.d\.|t\.y\.)\b/iu;
const ACADEMIC_TITLE_RE =
	/^(?:(?:prof|doç|doc|yrd|dr|uzm|arş|ars|gör|gor|öğr|ogr|op|dt|ecz)\.?\s+|üyesi\s+|uyesi\s+)+/giu;

const IGNORED_IDENTITY_VALUES = new Set([
	"katip araştırma sentezi çalışma grubu", "katip araştırma sentezi çalışma grubu¹",
	"otomatik literatür tarama ve kanıt sentezi birimi",
	"[kör hakemlik için gizlendi]", "[gizlendi]",
]);

const SELF_IDENTIFYING_PHRASES = [
	"üniversitemiz", "fakültemiz", "enstitümüz", "bölümümüz", "kliniğimiz", "hastanemiz",
	"laboratuvarımız", "kurumumuz", "anabilim dalımız", "önceki çalışmamız", "önceki araştırmamız",
	"daha önceki çalışmamız", "kendi çalışmamız", "our university", "our clinic", "our hospital",
	"our laboratory", "our institution", "our previous study", "our previous work",
];

const CORE_XML_STRIP_TAGS = ["dc:creator", "cp:lastModifiedBy", "dc:description", "cp:keywords"] as const;
const APP_XML_STRIP_TAGS = ["Company", "Manager"] as const;
const BLIND_METADATA_FIELDS: ReadonlyArray<readonly [string, string | undefined]> = [
	["yazar", BLIND_METADATA_MASK], ["kurum", BLIND_METADATA_MASK], ["danisman", undefined],
	["orcid", undefined], ["yazarKatkisi", BLIND_METADATA_MASK], ["eposta", undefined], ["email", undefined],
];

const trLower = (value: string): string => value.toLocaleLowerCase("tr-TR");
const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

function buildTurkishInsensitiveRegex(term: string, requireEndBoundary: boolean): RegExp {
	let pattern = "";
	for (const ch of term) {
		if (ch === "i" || ch === "İ") pattern += "[iİI]";
		else if (ch === "ı" || ch === "I") pattern += "[ıI]";
		else if (/\s/u.test(ch)) pattern += "\\s+";
		else pattern += escapeRegex(ch);
	}
	return new RegExp(`(?<![\\p{L}\\p{N}_])${pattern}${requireEndBoundary ? "(?![\\p{L}\\p{N}_])" : ""}`, "giu");
}

function computeOrcidCheckDigit(baseDigits: string): string {
	let total = 0;
	for (let i = 0; i < baseDigits.length; i += 1) total = (total + Number(baseDigits[i])) * 2;
	const result = (12 - (total % 11)) % 11;
	return result === 10 ? "X" : String(result);
}

/** ORCID kimliğini biçim ve ISO 7064 Mod 11-2 sağlama basamağına göre doğrular. */
export function validateOrcid(value: string): OrcidValidationResult {
	const raw = value.trim();
	if (!raw) return { valid: false, normalized: null, reason: "ORCID değeri boş." };
	const stripped = raw.replace(ORCID_URL_PREFIX_RE, "").replace(/\/+$/u, "").toUpperCase();
	if (!ORCID_CANONICAL_RE.test(stripped)) {
		return { valid: false, normalized: null, reason: "ORCID biçimi geçersiz (beklenen: 0000-0000-0000-000X)." };
	}
	const compact = stripped.replaceAll("-", "");
	const expected = computeOrcidCheckDigit(compact.slice(0, 15));
	const actual = compact[15];
	if (actual !== expected) {
		return {
			valid: false,
			normalized: null,
			reason: `ISO 7064 Mod 11-2 sağlama basamağı geçersiz (beklenen: ${expected}, verilen: ${actual}).`,
		};
	}
	return { valid: true, normalized: stripped };
}

function isMaskedPlaceholder(value: string | undefined): boolean {
	if (!value) return false;
	const lowered = trLower(value.trim());
	return lowered === trLower(BLIND_METADATA_MASK) || lowered === trLower(BLIND_TEXT_MASK);
}

function extractIdentityTerms(raw: string | undefined, splitPeople: boolean): string[] {
	if (!raw || isMaskedPlaceholder(raw)) return [];
	const parts = splitPeople ? raw.split(/[,;\n]+|\s+ve\s+|\s*&\s*/iu) : raw.split(/[;\n]+/u);
	const terms = new Set<string>();
	for (const part of parts) {
		const cleaned = part.replace(/[¹²³⁴⁵*†‡]+$/gu, "").trim();
		if (cleaned.length < 4 || IGNORED_IDENTITY_VALUES.has(trLower(cleaned))) continue;
		terms.add(cleaned);
		if (splitPeople) {
			const withoutTitles = cleaned.replace(ACADEMIC_TITLE_RE, "").trim();
			if (withoutTitles.length >= 4 && !IGNORED_IDENTITY_VALUES.has(trLower(withoutTitles))) terms.add(withoutTitles);
		}
	}
	return [...terms].sort((a, b) => b.length - a.length);
}

function collectIdentityRules(ir: DocxIr): Array<{ kind: string; regex: RegExp }> {
	const groups = [
		{ kind: "yazar adı", values: extractIdentityTerms(ir.metadata.yazar, true) },
		{ kind: "danışman adı", values: extractIdentityTerms(ir.metadata.danisman, true) },
		{ kind: "kurum adı", values: extractIdentityTerms(ir.metadata.kurum, false) },
	];
	return groups.flatMap(({ kind, values }) =>
		values.map((term) => ({ kind, regex: buildTurkishInsensitiveRegex(term, !/\s/u.test(term)) })),
	);
}

function collectBlockTexts(block: DocxBlock): string[] {
	if (block.type === "list") return block.items;
	if (block.type === "table") return [...(block.caption ? [block.caption] : []), ...block.headers, ...block.rows.flat()];
	if (block.type === "figure") return block.altText ? [block.caption, block.altText] : [block.caption];
	return [block.text];
}

function detectBlindReviewLeakages(ir: DocxIr): LeakageFinding[] {
	const findings: LeakageFinding[] = [];
	const seen = new Set<string>();
	const identityRules = collectIdentityRules(ir);
	const phraseRules = SELF_IDENTIFYING_PHRASES.map((p) => buildTurkishInsensitiveRegex(p, false));

	const record = (location: string, kind: string, match: string): void => {
		const key = `${location}|${kind}|${trLower(match)}`;
		if (!seen.has(key)) {
			seen.add(key);
			findings.push({ location, kind, match });
		}
	};

	const scanText = (location: string, text: string | null | undefined): void => {
		if (!text?.trim()) return;
		for (const rule of identityRules) {
			rule.regex.lastIndex = 0;
			const found = rule.regex.exec(text);
			if (found) record(location, rule.kind, found[0]);
		}
		for (const m of text.matchAll(EMAIL_RE)) record(location, "e-posta", m[0]);
		for (const m of text.matchAll(ORCID_INLINE_RE)) record(location, "ORCID", m[0]);
		for (const regex of phraseRules) {
			regex.lastIndex = 0;
			const found = regex.exec(text);
			if (found) record(location, "kimlik ele veren ifade", found[0]);
		}
	};

	scanText("Başlık", ir.title);
	scanText("Öz", ir.abstractTr);
	scanText("Abstract", ir.abstractEn);
	for (const kw of ir.keywordsTr) scanText("Anahtar Kelimeler", kw);
	for (const kw of ir.keywordsEn) scanText("Keywords", kw);
	for (const sec of ir.sections) {
		const loc = `Bölüm: ${sec.title}`;
		scanText(loc, sec.title);
		for (const block of sec.blocks) {
			for (const chunk of collectBlockTexts(block)) scanText(loc, chunk);
		}
	}
	return findings;
}

function evaluateStatement(
	id: string, label: string, rawValue: string | undefined,
	missingMsg: string, placeholderMsg: string, passMsg: string, allowMaskedPass = false,
): DergiparkPreflightCheck {
	const value = (rawValue ?? "").trim();
	if (allowMaskedPass && isMaskedPlaceholder(value)) return { id, label, status: "pass", message: "Kör hakemlik için gizlendi." };
	if (!value) return { id, label, status: "warn", message: missingMsg };
	if (HARD_TODO_RE.test(value)) return { id, label, status: "fail", message: `${label} tamamlanmamış yer tutucu (TODO/TBD) içeriyor.` };
	if (PLACEHOLDER_RE.test(value)) return { id, label, status: "warn", message: placeholderMsg };
	return { id, label, status: "pass", message: passMsg };
}

function evaluateOrcidCheck(rawOrcid: string | undefined): DergiparkPreflightCheck {
	const value = (rawOrcid ?? "").trim();
	if (!value || isMaskedPlaceholder(value)) {
		return { id: "orcid", label: "ORCID Doğrulama", status: "warn", message: "ORCID belirtilmemiş; DergiPark gönderimi için yazar ORCID kimliği önerilir." };
	}
	const validList: string[] = [];
	const invalidDetails: string[] = [];
	for (const entry of value.split(/[,;\n]+/u).map((p) => p.trim()).filter(Boolean)) {
		const res = validateOrcid(entry);
		if (res.valid && res.normalized) validList.push(res.normalized);
		else invalidDetails.push(`"${entry}": ${res.reason ?? "geçersiz ORCID"}`);
	}
	if (invalidDetails.length > 0) {
		return { id: "orcid", label: "ORCID Doğrulama", status: "fail", message: `Geçersiz ORCID tespit edildi: ${invalidDetails.join("; ")}`, details: invalidDetails };
	}
	return { id: "orcid", label: "ORCID Doğrulama", status: "pass", message: `Geçerli ORCID doğrulandı (${validList.join(", ")}).` };
}

function normalizeCitationAuthorSpan(value: string): string {
	return trLower(value)
		.replace(/\s+(?:ve|and)\s+/gu, " & ")
		.replace(/\s*&\s*/gu, " & ")
		.replace(/\.+/gu, ".")
		.replace(/\s+/gu, " ")
		.trim();
}

export function findDoubledCitationsInText(text: string): string[] {
	if (!text) return [];
	const hits: string[] = [];
	const seen = new Set<string>();
	PARENTHETICAL_RE.lastIndex = 0;
	for (const match of text.matchAll(PARENTHETICAL_RE)) {
		const inner = match[1] ?? "";
		const startIdx = match.index ?? 0;
		const beforeRaw = text.slice(Math.max(0, startIdx - 120), startIdx).trimEnd();
		if (!beforeRaw) continue;
		const normBefore = normalizeCitationAuthorSpan(beforeRaw);
		const firstEntry = inner.split(";")[0] ?? "";
		const authorMatch = AUTHOR_YEAR_ENTRY_RE.exec(firstEntry);
		if (!authorMatch) continue;
		const citedAuthor = authorMatch[1].trim();
		if (!/\p{L}/u.test(citedAuthor)) continue;
		const normAuthor = normalizeCitationAuthorSpan(citedAuthor);
		if (!normAuthor || !normBefore.endsWith(normAuthor)) continue;
		const boundaryIdx = normBefore.length - normAuthor.length - 1;
		if (boundaryIdx >= 0 && /[\p{L}\p{N}_]/u.test(normBefore[boundaryIdx])) continue;
		const snippet = `${citedAuthor} (${inner.trim()})`;
		const key = trLower(snippet);
		if (!seen.has(key)) {
			seen.add(key);
			hits.push(snippet);
		}
	}
	return hits;
}

export function detectDoubledCitations(ir: DocxIr): string[] {
	const findings: string[] = [];
	const seen = new Set<string>();
	const scan = (loc: string, text: string | null | undefined): void => {
		if (!text?.trim()) return;
		for (const hit of findDoubledCitationsInText(text)) {
			const entry = `[${loc}] ${hit}`;
			const key = trLower(entry);
			if (!seen.has(key)) {
				seen.add(key);
				findings.push(entry);
			}
		}
	};
	scan("Başlık", ir.title);
	scan("Öz", ir.abstractTr);
	scan("Abstract", ir.abstractEn);
	for (const sec of ir.sections ?? []) {
		const loc = `Bölüm: ${sec.title}`;
		scan(loc, sec.title);
		for (const block of sec.blocks) {
			for (const chunk of collectBlockTexts(block)) scan(loc, chunk);
		}
	}
	return findings;
}

export function detectUnfilledCoverOrEthicsPlaceholders(
	ir: DocxIr,
	options: { includeStatementMetadata?: boolean } = {},
): string[] {
	const findings: string[] = [];
	const seen = new Set<string>();
	const scan = (loc: string, text: string | null | undefined): void => {
		if (!text?.trim()) return;
		const match = COVER_ETHICS_PLACEHOLDER_RE.exec(text);
		if (!match) return;
		const entry = `[${loc}] ${match[0]}`;
		const key = trLower(entry);
		if (!seen.has(key)) {
			seen.add(key);
			findings.push(entry);
		}
	};
	const md = ir.metadata ?? {};
	for (const key of [
		"yazar", "kurum", "danisman", "enstitu", "enstitü",
		"anabilimDali", "anabilim dalı", "bolum", "bölüm",
		"instituteEn", "departmentEn",
		...(options.includeStatementMetadata ? ["etikBeyani", "cikarCatismasi", "telifFormu", "telifHakki", "yazarKatkisi"] : []),
	]) {
		scan(`Meta veri: ${key}`, md[key]);
	}
	scan("Başlık", ir.title);
	scan("Öz", ir.abstractTr);
	scan("Abstract", ir.abstractEn);
	for (const kw of ir.keywordsTr ?? []) scan("Anahtar Kelimeler", kw);
	for (const kw of ir.keywordsEn ?? []) scan("Keywords", kw);
	for (const sec of ir.sections ?? []) {
		const loc = `Bölüm: ${sec.title}`;
		scan(loc, sec.title);
		for (const block of sec.blocks) {
			for (const chunk of collectBlockTexts(block)) scan(loc, chunk);
		}
	}
	return findings;
}

/** DergiPark gönderim öncesi zorunlu meta veri, ORCID ve kör hakemlik denetimini çalıştırır. */
export function runDergiparkPreflight(
	ir: DocxIr,
	options: DergiparkPreflightOptions = {},
): DergiparkPreflightReport {
	const blindReview = Boolean(options.blindReview);
	const md = ir.metadata;
	const copyrightRaw = md.telifFormu ?? md.telifHakki ?? md["telif formu"] ?? md["telif hakkı"];
	const leakages = detectBlindReviewLeakages(ir);
	const leakLocations = [...new Set(leakages.map((f) => f.location))].join(", ");
	const unfilledPlaceholders = detectUnfilledCoverOrEthicsPlaceholders(ir, { includeStatementMetadata: false });
	const doubledCitations = detectDoubledCitations(ir);

	const checks: DergiparkPreflightCheck[] = [
		evaluateOrcidCheck(md.orcid),
		evaluateStatement("ethics", "Etik Kurul Beyanı", md.etikBeyani, "Etik kurul beyanı (etikBeyani) belirtilmemiş.", "Etik kurul beyanı yer tutucu metin içeriyor; gönderim öncesi doldurulmalıdır.", "Etik kurul beyanı mevcut."),
		evaluateStatement("conflict", "Çıkar Çatışması Beyanı", md.cikarCatismasi, "Çıkar çatışması beyanı (cikarCatismasi) belirtilmemiş.", "Çıkar çatışması beyanı yer tutucu metin içeriyor.", "Çıkar çatışması beyanı mevcut."),
		evaluateStatement("copyright", "Telif Devir Formu", copyrightRaw, "DergiPark telif devir formu onayı (telifFormu/telifHakki) belirtilmemiş.", "Telif devir formu alanı yer tutucu metin içeriyor.", "Telif devir formu onayı mevcut."),
		evaluateStatement("author_contributions", "Yazar Katkı Oranı", md.yazarKatkisi, "Yazar katkı oranı beyanı (yazarKatkisi) belirtilmemiş.", "Yazar katkı oranı beyanı yer tutucu metin içeriyor.", "Yazar katkı oranı beyanı mevcut.", blindReview),
		leakages.length === 0
			? { id: "blind_review_leakage", label: "Kör Hakemlik Sızıntı Denetimi", status: "pass", message: "Gövde, özet ve başlıklarda kör hakemlik kimlik sızıntısı tespit edilmedi." }
			: {
					id: "blind_review_leakage",
					label: "Kör Hakemlik Sızıntı Denetimi",
					status: blindReview ? "fail" : "warn",
					message: `${leakages.length} adet kör hakemlik sızıntısı tespit edildi (${leakLocations}).`,
					details: leakages.map((f) => `[${f.location}] ${f.kind}: ${f.match}`),
				},
	];
	if (unfilledPlaceholders.length > 0) {
		checks.push({
			id: "unfilled_placeholders",
			label: "Kapak / Etik Yer Tutucuları",
			status: "warn",
			message: `${unfilledPlaceholders.length} adet doldurulmamış kapak veya etik yer tutucusu bulundu.`,
			details: unfilledPlaceholders,
		});
	}
	if (doubledCitations.length > 0) {
		checks.push({
			id: "doubled_citations",
			label: "Çift Yazar-Yıl Atıf Denetimi",
			status: "warn",
			message: `${doubledCitations.length} adet yinelenen yazar-yıl atfı tespit edildi (ör. Yazar (Yazar, 2020)).`,
			details: doubledCitations,
		});
	}

	const errors = checks.filter((c) => c.status === "fail").map((c) => `${c.label}: ${c.message}`);
	const warnings = checks.filter((c) => c.status === "warn").map((c) => `${c.label}: ${c.message}`);
	const passCount = checks.filter((c) => c.status === "pass").length;
	const readyForBlindReview = leakages.length === 0;

	return {
		kind: "dergipark",
		ok: errors.length === 0,
		readyForBlindReview,
		blindReviewRequested: blindReview,
		checks,
		errors,
		warnings,
		summary: `DergiPark ön kontrol: ${passCount} geçti, ${warnings.length} uyarı, ${errors.length} hata. Kör hakemlik hazır: ${readyForBlindReview ? "Evet" : "Hayır"}.`,
	};
}

/** Orijinal IR'yi bozmadan kör hakemlik için anonimleştirilmiş bir kopya üretir. */
export function createBlindReviewIr(ir: DocxIr): BlindReviewRedactionResult {
	const cloned = structuredClone(ir);
	const identityRules = collectIdentityRules(ir);
	const redactedFields = new Set<string>();
	let redactionCount = 0;

	for (const [key, replacement] of BLIND_METADATA_FIELDS) {
		const current = cloned.metadata[key];
		if (!current?.trim() || isMaskedPlaceholder(current)) continue;
		if (replacement === undefined) delete cloned.metadata[key];
		else cloned.metadata[key] = replacement;
		redactedFields.add(`metadata.${key}`);
		redactionCount += 1;
	}

	const patterns = [ORCID_INLINE_RE, EMAIL_RE, ...identityRules.map((r) => r.regex)];
	const redactText = (text: string, fieldName: string): string => {
		let next = text;
		for (const regex of patterns) {
			regex.lastIndex = 0;
			next = next.replace(regex, () => {
				redactionCount += 1;
				redactedFields.add(fieldName);
				return BLIND_TEXT_MASK;
			});
		}
		return next;
	};

	cloned.title = redactText(cloned.title, "title");
	if (cloned.abstractTr) cloned.abstractTr = redactText(cloned.abstractTr, "abstractTr");
	if (cloned.abstractEn) cloned.abstractEn = redactText(cloned.abstractEn, "abstractEn");
	cloned.keywordsTr = cloned.keywordsTr.map((kw) => redactText(kw, "keywordsTr"));
	cloned.keywordsEn = cloned.keywordsEn.map((kw) => redactText(kw, "keywordsEn"));

	for (const sec of cloned.sections) {
		const loc = `section:${sec.title}`;
		sec.title = redactText(sec.title, loc);
		for (const block of sec.blocks) {
			if (block.type === "list") block.items = block.items.map((item) => redactText(item, loc));
			else if (block.type === "table") {
				if (block.caption) block.caption = redactText(block.caption, loc);
				block.headers = block.headers.map((h) => redactText(h, loc));
				block.rows = block.rows.map((row) => row.map((cell) => redactText(cell, loc)));
			} else if (block.type === "figure") {
				block.caption = redactText(block.caption, loc);
				if (block.altText) block.altText = redactText(block.altText, loc);
			} else block.text = redactText(block.text, loc);
		}
	}
	for (const fig of cloned.figures ?? []) fig.caption = redactText(fig.caption, "figures");
	for (const tbl of cloned.tables ?? []) tbl.caption = redactText(tbl.caption, "tables");

	return { ir: cloned, redactionCount, redactedFields: [...redactedFields] };
}

function stripXmlTags(xml: string, tags: readonly string[], stripped: string[]): string {
	let next = xml;
	for (const tag of tags) {
		const tagRegex = new RegExp(`<(${escapeRegex(tag)})\\b([^>]*)>([\\s\\S]*?)<\\/\\1>`, "gu");
		let cleared = false;
		next = next.replace(tagRegex, (fullMatch, name: string, _attrs: string, inner: string) => {
			if (inner.trim().length === 0) return fullMatch;
			cleared = true;
			return `<${name}/>`;
		});
		if (cleared) stripped.push(tag);
	}
	return next;
}

/** DOCX arşivindeki docProps/core.xml ve docProps/app.xml kimlik etiketlerini atomik olarak temizler. */
export async function stripDocxCoreMetadata(docxPath: string): Promise<StripDocxMetadataResult> {
	const zip = await JSZip.loadAsync(readFileSync(docxPath));
	const stripped: string[] = [];

	for (const [partPath, tags] of [
		["docProps/core.xml", CORE_XML_STRIP_TAGS],
		["docProps/app.xml", APP_XML_STRIP_TAGS],
	] as const) {
		const part = zip.file(partPath);
		if (!part) continue;
		const rawXml = await part.async("string");
		const updatedXml = stripXmlTags(rawXml, tags, stripped);
		if (updatedXml !== rawXml) {
			const validation = XMLValidator.validate(updatedXml);
			if (validation !== true) {
				throw new Error(`Metadata temizliği sonrası geçersiz XML (${partPath}): ${validation.err?.msg ?? "bilinmeyen hata"}`);
			}
			zip.file(partPath, updatedXml);
		}
	}

	const outBuffer = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE", compressionOptions: { level: 6 } });
	const tmpPath = `${docxPath}.${process.pid}.${Date.now()}.tmp`;
	try {
		writeFileSync(tmpPath, outBuffer);
		renameSync(tmpPath, docxPath);
	} catch (err) {
		if (existsSync(tmpPath)) unlinkSync(tmpPath);
		throw err;
	}
	return { stripped };
}

/** Ön kontrol kaynakça denetimini belgedeki `## Kaynakça` girdileriyle sınırlar; bölüm yoksa `ir.sources`'a düşer. */
function resolvePreflightBibliographySources(ir: DocxIr): DocxSource[] {
	const irSources = ir.sources ?? [];
	const sections = ir.sections ?? [];
	if (!hasBibliographySection(sections)) return irSources;
	const scoped = resolveBibliographySources(sections, irSources);
	const matchedIds = new Set(scoped.map((s) => s.id));
	const libraryExtras = irSources.filter((s) => s.channel === "kaynak-kutuphanesi" && !matchedIds.has(s.id));
	return [...scoped, ...libraryExtras];
}

/** YÖK Tez çıktısı öncesi kapak meta verileri, özetler, anahtar kelimeler, yer tutucular ve kaynakçayı denetler. */
export function runYokTezPreflight(ir: DocxIr, profile?: DocxProfile): DocxPreflightReport {
	const md = ir.metadata ?? {};
	const coverFields: Array<[string, string | undefined]> = [
		["yazar", md.yazar],
		["kurum", md.kurum],
		["danisman", md.danisman],
	];
	const missingCover: string[] = [];
	const todoCover: string[] = [];
	const placeholderCover: string[] = [];
	for (const [key, raw] of coverFields) {
		const val = (raw ?? "").trim();
		if (!val) missingCover.push(key);
		else if (HARD_TODO_RE.test(val)) todoCover.push(`${key}: ${val}`);
		else if (PLACEHOLDER_RE.test(val)) placeholderCover.push(`${key}: ${val}`);
	}
	const optionalMetaPlaceholders: Array<[string, string | undefined]> = [
		["enstitu", md.enstitu ?? md["enstitü"]],
		["anabilimDali", md.anabilimDali ?? md["anabilim dalı"] ?? md.bolum ?? md["bölüm"]],
		["etikBeyani", md.etikBeyani],
		["cikarCatismasi", md.cikarCatismasi],
		["yazarKatkisi", md.yazarKatkisi],
	];
	for (const [key, raw] of optionalMetaPlaceholders) {
		const val = (raw ?? "").trim();
		if (!val) continue;
		if (HARD_TODO_RE.test(val)) todoCover.push(`${key}: ${val}`);
		else if (PLACEHOLDER_RE.test(val)) placeholderCover.push(`${key}: ${val}`);
	}
	const coverCheck: DergiparkPreflightCheck = todoCover.length > 0
		? { id: "cover_metadata", label: "Kapak Meta Verileri", status: "fail", message: `Kapak meta verilerinde tamamlanmamış TODO/TBD var (${todoCover.length}).`, details: todoCover }
		: missingCover.length > 0 || placeholderCover.length > 0
			? {
				id: "cover_metadata",
				label: "Kapak Meta Verileri",
				status: "warn",
				message: `Kapak meta verileri eksik veya yer tutucu içeriyor (${[...missingCover, ...placeholderCover].join(", ")}).`,
				details: [...missingCover.map((k) => `Eksik: ${k}`), ...placeholderCover.map((p) => `Yer tutucu: ${p}`)],
			}
			: { id: "cover_metadata", label: "Kapak Meta Verileri", status: "pass", message: "Yazar, kurum ve danışman kapak bilgileri mevcut." };

	const trAbs = (ir.abstractTr ?? "").trim();
	const enAbs = (ir.abstractEn ?? "").trim();
	const abstractCheck: DergiparkPreflightCheck = HARD_TODO_RE.test(trAbs) || HARD_TODO_RE.test(enAbs)
		? { id: "abstracts", label: "Türkçe / İngilizce Özet", status: "fail", message: "Özet veya Abstract metninde TODO/TBD yer tutucusu bulunuyor." }
		: !trAbs && !enAbs
			? { id: "abstracts", label: "Türkçe / İngilizce Özet", status: "fail", message: "Türkçe Özet ve İngilizce Abstract bulunamadı." }
			: !trAbs || !enAbs
				? { id: "abstracts", label: "Türkçe / İngilizce Özet", status: "warn", message: !trAbs ? "Türkçe Özet eksik." : "İngilizce Abstract eksik; yedek özet üretilecek." }
				: { id: "abstracts", label: "Türkçe / İngilizce Özet", status: "pass", message: "Türkçe Özet ve İngilizce Abstract mevcut." };

	const hasKwTr = (ir.keywordsTr ?? []).filter((k) => k.trim()).length > 0;
	const hasKwEn = (ir.keywordsEn ?? []).filter((k) => k.trim()).length > 0;
	const keywordsCheck: DergiparkPreflightCheck = hasKwTr && hasKwEn
		? { id: "keywords", label: "Anahtar Kelimeler", status: "pass", message: `Türkçe (${ir.keywordsTr.length}) ve İngilizce (${ir.keywordsEn.length}) anahtar kelimeler mevcut.` }
		: { id: "keywords", label: "Anahtar Kelimeler", status: "warn", message: `Eksik anahtar kelime listesi: ${[!hasKwTr ? "Türkçe" : null, !hasKwEn ? "İngilizce" : null].filter(Boolean).join(", ")}.` };

	const hardHits: string[] = [];
	const softHits: string[] = [];
	const scanPlaceholders = (loc: string, text: string | null | undefined): void => {
		if (!text?.trim()) return;
		const hard = HARD_TODO_RE.exec(text);
		if (hard) hardHits.push(`[${loc}] ${hard[0]}`);
		const soft = PLACEHOLDER_RE.exec(text);
		if (soft) softHits.push(`[${loc}] ${soft[0]}`);
	};
	scanPlaceholders("Başlık", ir.title);
	scanPlaceholders("Özet", ir.abstractTr);
	scanPlaceholders("Abstract", ir.abstractEn);
	for (const kw of ir.keywordsTr ?? []) scanPlaceholders("Anahtar Kelimeler", kw);
	for (const kw of ir.keywordsEn ?? []) scanPlaceholders("Keywords", kw);
	for (const sec of ir.sections ?? []) {
		const loc = `Bölüm: ${sec.title}`;
		scanPlaceholders(loc, sec.title);
		for (const block of sec.blocks) {
			for (const chunk of collectBlockTexts(block)) scanPlaceholders(loc, chunk);
		}
	}
	const placeholderCheck: DergiparkPreflightCheck = hardHits.length > 0
		? { id: "placeholders", label: "Yer Tutucu Taraması", status: "fail", message: `${hardHits.length} adet tamamlanmamış TODO/TBD ifadesi bulundu.`, details: hardHits }
		: softHits.length > 0
			? { id: "placeholders", label: "Yer Tutucu Taraması", status: "warn", message: `${softHits.length} adet doldurulması gereken yer tutucu metin bulundu.`, details: softHits }
			: { id: "placeholders", label: "Yer Tutucu Taraması", status: "pass", message: "Metinde TODO/TBD veya doldurulmamış yer tutucu tespit edilmedi." };

	const sources = resolvePreflightBibliographySources(ir);
	const incompleteSources = sources.filter((s) => !s.title?.trim() || (!s.doi?.trim() && !s.url?.trim()));
	const bibCheck: DergiparkPreflightCheck = sources.length === 0
		? { id: "bibliography", label: "Kaynakça Kontrolü", status: "fail", message: "Kaynakça boş; YÖK Tez çıktısı için en az bir kaynak beklenir." }
		: incompleteSources.length > 0
			? { id: "bibliography", label: "Kaynakça Kontrolü", status: "warn", message: `${sources.length} kaynaktan ${incompleteSources.length} tanesinde başlık veya DOI/URL eksik.` }
			: { id: "bibliography", label: "Kaynakça Kontrolü", status: "pass", message: `${sources.length} kaynak doğrulandı.` };

	const doubledCitations = detectDoubledCitations(ir);
	const checks: DergiparkPreflightCheck[] = [coverCheck, abstractCheck, keywordsCheck, placeholderCheck, bibCheck];
	if (doubledCitations.length > 0) {
		checks.push({
			id: "doubled_citations",
			label: "Çift Yazar-Yıl Atıf Denetimi",
			status: "warn",
			message: `${doubledCitations.length} adet yinelenen yazar-yıl atfı tespit edildi (ör. Yazar (Yazar, 2020)).`,
			details: doubledCitations,
		});
	}
	const errors = checks.filter((c) => c.status === "fail").map((c) => `${c.label}: ${c.message}`);
	const warnings = checks.filter((c) => c.status === "warn").map((c) => `${c.label}: ${c.message}`);
	const passCount = checks.filter((c) => c.status === "pass").length;
	const profileTag = profile?.id ? ` (${profile.id})` : "";
	return {
		kind: "yok-tez",
		ok: errors.length === 0,
		readyForBlindReview: false,
		blindReviewRequested: false,
		checks,
		errors,
		warnings,
		summary: `YÖK Tez ön kontrol${profileTag}: ${passCount} geçti, ${warnings.length} uyarı, ${errors.length} hata.`,
	};
}

/** DergiPark veya YÖK Tez ön kontrol raporunu CLI çıktısı için okunaklı Türkçe metne biçimlendirir. */
export function formatPreflightReportTurkish(report: DergiparkPreflightReport): string {
	const tag: Record<PreflightCheckStatus, string> = { pass: "[GEÇTİ]", warn: "[UYARI]", fail: "[HATA]" };
	const isYokTez = report.kind === "yok-tez" || /^YÖK Tez ön kontrol/iu.test(report.summary ?? "");
	const lines: string[] = isYokTez
		? [
			"YÖK Tez Ön Kontrol Raporu",
			`Genel Durum: ${report.ok ? "UYGUN" : "ENGEL VAR"}`,
			"",
		]
		: [
			"DergiPark Gönderim Öncesi Kontrol Raporu",
			`Genel Durum: ${report.ok ? "UYGUN" : "ENGEL VAR"} | Kör Hakemlik: ${report.readyForBlindReview ? "Hazır" : "Sızıntı Var"}`,
			"",
		];
	for (const check of report.checks) {
		lines.push(`${tag[check.status]} ${check.label}: ${check.message}`);
		for (const detail of check.details ?? []) lines.push(`  - ${detail}`);
	}
	lines.push("", report.summary);
	return lines.join("\n");
}
