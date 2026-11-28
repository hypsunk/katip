import { readDatabaseEnv } from "./database-env.js";
import {
	fetchSemanticScholar,
	ScienceDatabaseRequestError,
	SEMANTIC_SCHOLAR_BASE,
	SEMANTIC_SCHOLAR_KEY_URL,
} from "./science-database-http.js";

export type CitationContextParams = {
	query: string;
	limit?: number;
};

const SEMANTIC_SCHOLAR_DOCS = "https://api.semanticscholar.org/api-docs/graph";
const CITATION_FIELDS = [
	"contexts",
	"intents",
	"isInfluential",
	"citingPaper.title",
	"citingPaper.year",
	"citingPaper.venue",
	"citingPaper.externalIds",
	"citingPaper.citationCount",
].join(",");
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const CITATION_CONTEXT_CHARS = 400;
const ACCEPTED_ID_FORMS = "DOI:10.xxxx/yyy, ARXIV:2309.08600, CorpusId:123, PMID:12345678 veya 40 karakterlik Semantic Scholar paperId";

const DOI_PATTERN = /^10\.\d{4,9}\/[^\s?#]+$/;
const ARXIV_NEW_PATTERN = /^\d{4}\.\d{4,5}(?:v\d+)?$/i;
const ARXIV_OLD_PATTERN = /^[a-z][a-z-]*(?:\.[A-Z]{2})?\/\d{7}(?:v\d+)?$/;
const NUMERIC_ID_PATTERN = /^\d+$/;
const PAPER_ID_PATTERN = /^[0-9a-f]{40}$/i;

function recordValue(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function arrayValue(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function stringValue(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function numberValue(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
	return undefined;
}

function strings(value: unknown): string[] {
	return arrayValue(value)
		.map((item) => stringValue(item))
		.filter((item): item is string => Boolean(item));
}

function safeLimit(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value)) return DEFAULT_LIMIT;
	return Math.max(1, Math.min(Math.floor(value), MAX_LIMIT));
}

// The endpoint takes a single Semantic Scholar paper id, not free text, so the
// model's query must already name a paper. Accepted forms mirror the docs.
function semanticScholarPaperId(raw: string): string {
	const clean = typeof raw === "string" ? raw.trim() : "";
	if (!clean) {
		throw new Error(`Atıf bağlamları için makale kimliği gerekir. Kabul edilen biçimler: ${ACCEPTED_ID_FORMS}.`);
	}
	const prefixed = /^(doi|arxiv|corpusid|pmid)\s*:\s*(.+)$/i.exec(clean);
	if (prefixed) {
		const prefix = prefixed[1].toLowerCase();
		const value = prefixed[2].trim();
		if (prefix === "doi" && DOI_PATTERN.test(value)) return `DOI:${value}`;
		if (prefix === "arxiv" && (ARXIV_NEW_PATTERN.test(value) || ARXIV_OLD_PATTERN.test(value))) return `ARXIV:${value.toLowerCase()}`;
		if (prefix === "corpusid" && NUMERIC_ID_PATTERN.test(value)) return `CorpusId:${value}`;
		if (prefix === "pmid" && NUMERIC_ID_PATTERN.test(value)) return `PMID:${value}`;
	}
	if (PAPER_ID_PATTERN.test(clean)) return clean.toLowerCase();
	throw new Error(`Geçersiz makale kimliği: "${clean}". Kabul edilen biçimler: ${ACCEPTED_ID_FORMS}.`);
}

// Atıf isteği ortak Semantic Scholar taşımasını kullanır: kota/retry/Retry-After
// davranışı tek yerde. Burada yalnız 404, "atıf kaydı yok" anlamına eşlenir;
// 403/429/5xx ortak hata sınıfıyla yukarı çıkar.
async function fetchCitations(url: URL): Promise<unknown> {
	try {
		return await fetchSemanticScholar(url);
	} catch (error) {
		if (error instanceof ScienceDatabaseRequestError && error.status === 404) {
			throw new Error("Semantic Scholar bu makale kimliği için atıf kaydı bulamadı (HTTP 404). Kimliği ve makalenin Semantic Scholar'da bulunduğunu kontrol edin.");
		}
		throw error;
	}
}

function truncateContext(value: string): string {
	const clean = value.trim();
	if (clean.length <= CITATION_CONTEXT_CHARS) return clean;
	return `${clean.slice(0, CITATION_CONTEXT_CHARS - 1).trimEnd()}…`;
}

function citationRow(value: unknown): Record<string, unknown> {
	const row = recordValue(value);
	const citing = recordValue(row.citingPaper);
	const externalIds = recordValue(citing.externalIds);
	const citingDoi = stringValue(externalIds.DOI);
	const citingArxivId = stringValue(externalIds.ArXiv);
	const year = numberValue(citing.year);
	const venue = stringValue(citing.venue);
	const citationCount = numberValue(citing.citationCount);
	return {
		...(citingDoi ? { citingDoi } : {}),
		...(citingArxivId ? { citingArxivId } : {}),
		citingPaperId: stringValue(citing.paperId) ?? "",
		title: stringValue(citing.title) ?? "",
		...(year !== undefined ? { year } : {}),
		...(venue ? { venue } : {}),
		...(citationCount !== undefined ? { citationCount } : {}),
		intents: strings(row.intents),
		isInfluential: row.isInfluential === true,
		contexts: strings(row.contexts).map(truncateContext),
	};
}

function countIntents(rows: Array<Record<string, unknown>>): { background: number; method: number; result: number } {
	const byIntent = { background: 0, method: 0, result: 0 };
	for (const row of rows) {
		for (const intent of strings(row.intents)) {
			if (intent === "background" || intent === "method" || intent === "result") byIntent[intent] += 1;
		}
	}
	return byIntent;
}

// Plain arithmetic over already-mapped rows: no thresholds, no model calls.
export function summarizeContexts(rows: Array<Record<string, unknown>>): { influential: number; withContext: number; distinctCiting: number; note?: string } {
	const citing = new Set<string>();
	let influential = 0;
	let withContext = 0;
	for (const row of rows) {
		const record = recordValue(row);
		if (record.isInfluential === true) influential += 1;
		if (strings(record.contexts).length > 0) withContext += 1;
		const citingId = stringValue(record.citingPaperId) ?? stringValue(record.citingDoi) ?? stringValue(record.title);
		if (citingId) citing.add(citingId);
	}
	const summary: { influential: number; withContext: number; distinctCiting: number; note?: string } = {
		influential,
		withContext,
		distinctCiting: citing.size,
	};
	if (rows.length === 0) summary.note = "Özetlenecek atıf satırı yok.";
	else if (withContext === 0) summary.note = "Atıf satırlarının hiçbiri bağlam cümlesi içermiyor; yalnızca atıf sayısı biliniyor.";
	return summary;
}

export async function citationContexts(params: CitationContextParams): Promise<Record<string, unknown>> {
	const paperId = semanticScholarPaperId(params.query);
	const limit = safeLimit(params.limit);
	const url = new URL(`${SEMANTIC_SCHOLAR_BASE}/paper/${paperId}/citations`);
	url.searchParams.set("fields", CITATION_FIELDS);
	url.searchParams.set("limit", String(limit));

	const payload = recordValue(await fetchCitations(url));
	const rows = arrayValue(payload.data).map(citationRow);
	const notes: string[] = [];
	const nextCursor = numberValue(payload.next) ?? stringValue(payload.next);
	if (rows.length === 0) notes.push("Semantic Scholar bu makale için atıf bağlamı döndürmedi.");
	if (nextCursor !== undefined) notes.push("Semantic Scholar daha fazla atıf için bir imleç döndürdü; daha fazlası için limit artırın veya sayfalama kullanın.");
	if (!readDatabaseEnv("SEMANTIC_SCHOLAR_API_KEY")) notes.push(`Anonim havuz saniyede yaklaşık bir istekle sınırlı; SEMANTIC_SCHOLAR_API_KEY ayarlamak hız sınırını azaltır: ${SEMANTIC_SCHOLAR_KEY_URL}`);

	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "semanticscholar",
		mode: "citations",
		query: params.query,
		totalCount: rows.length,
		returned: rows.length,
		...(notes.length > 0 ? { note: notes.join(" ") } : {}),
		counts: {
			total: rows.length,
			returned: rows.length,
			influential: rows.filter((row) => row.isInfluential === true).length,
			byIntent: countIntents(rows),
		},
		summary: summarizeContexts(rows),
		results: rows,
		provenance: {
			docs: SEMANTIC_SCHOLAR_DOCS,
			endpoints: [url.toString()],
			note: "`contexts` alanı atıf yapan makaledeki cümlelerdir; her cümle 400 karaktere kısaltılır.",
		},
	};
}
