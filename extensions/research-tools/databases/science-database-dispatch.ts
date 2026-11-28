import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { searchBioc } from "./science-database-bioc.js";
import { searchClinicalTrials } from "./science-database-clinicaltrials.js";
import { searchDataCite } from "./science-database-datacite.js";
import { searchDblp } from "./science-database-dblp.js";
import { searchEric } from "./science-database-eric.js";
import { searchHarman } from "./science-database-harman.js";
import { searchIaScholar } from "./science-database-iascholar.js";
import { searchOpenAire } from "./science-database-openaire.js";
import { searchOpenCitations } from "./science-database-opencitations.js";
import { searchOsf } from "./science-database-osf.js";
import { searchZenodo } from "./science-database-zenodo.js";

// Yeni açık akademik kaynak bağdaştırıcıları için modüler yönlendirici.
// `science-databases.ts` dosyasının boyut sınırının altında kalması için
// genişletilmiş kaynak dağıtımı bu modülde toplanır.
export const EXTENDED_SCIENCE_DATABASE_SOURCE_IDS = [
	"bioc",
	"openaire",
	"datacite",
	"harman",
	"osf",
	"zenodo",
	"clinicaltrials",
	"opencitations",
	"dblp",
	"eric",
	"iascholar",
] as const;

export const EXTENDED_MERGEABLE_SOURCE_IDS = [
	"openaire",
	"datacite",
	"harman",
	"osf",
	"zenodo",
	"clinicaltrials",
	"dblp",
	"eric",
] as const;

export type ExtendedScienceDatabaseSource = (typeof EXTENDED_SCIENCE_DATABASE_SOURCE_IDS)[number];

export type ExtendedScienceDatabaseDispatchParams = {
	abstractChars?: number;
	limit?: number;
	offset?: number;
	query: string;
	signal?: AbortSignal;
	sort?: "pub_date" | "relevance";
	source: string;
};

const EXTENDED_SOURCE_SET = new Set<string>(EXTENDED_SCIENCE_DATABASE_SOURCE_IDS);
// DBLP (SPARQL OFFSET / REST f), ERIC (start) ve Internet Archive Scholar (offset)
// sayfalama kaydırmasını doğrudan API düzeyinde uygular; dış dispatcher'ın ikinci kez
// `rows.slice(offset)` yapmaması gerekir.
const NATIVE_OFFSET_EXTENDED_SOURCES = new Set<string>(["dblp", "eric", "iascholar"]);

export function isExtendedScienceDatabaseSource(source: string): source is ExtendedScienceDatabaseSource {
	return EXTENDED_SOURCE_SET.has(source);
}

export function isNativeOffsetExtendedSource(source: string): boolean {
	return NATIVE_OFFSET_EXTENDED_SOURCES.has(source);
}

export function extendedSourcePhaseLabel(source: ExtendedScienceDatabaseSource): string {
	switch (source) {
		case "bioc":
			return "NCBI BioC tam metin pasajları sorgulanıyor";
		case "openaire":
			return "OpenAIRE Graph sorgulanıyor";
		case "datacite":
			return "DataCite DOI/veri kümesi araması yürütülüyor";
		case "harman":
			return "ULAKBİM Harman arşivi sorgulanıyor";
		case "osf":
			return "OSF Preprints sorgulanıyor";
		case "zenodo":
			return "Zenodo kayıtları sorgulanıyor";
		case "clinicaltrials":
			return "ClinicalTrials.gov klinik çalışmaları sorgulanıyor";
		case "opencitations":
			return "OpenCitations atıf grafiği sorgulanıyor";
		case "dblp":
			return "DBLP bilgisayar bilimleri dizini sorgulanıyor";
		case "eric":
			return "ERIC eğitim bilimleri dizini sorgulanıyor";
		case "iascholar":
			return "Internet Archive Scholar (Fatcat v2) sorgulanıyor";
	}
}

export const SCIENCE_DATABASE_TOOL_DOCS = {
	description:
		"Salt okunur bilimsel yayın veri tabanlarında arama yapar: Semantic Scholar, OpenAlex, arXiv, PubMed, Europe PMC, NCBI BioC (`bioc`, PMC tam metin pasajları), ClinicalTrials.gov (`clinicaltrials`, NCT ve klinik çalışma kayıtları), bioRxiv/medRxiv, OSF Preprints (`osf`: PsyArXiv/SocArXiv/EdArXiv), OpenAIRE Graph (`openaire`), DataCite (`datacite`), Zenodo (`zenodo`), DBLP (`dblp`, bilgisayar bilimleri), ERIC (`eric`, eğitim bilimleri), Internet Archive Scholar (`iascholar`, Fatcat v2 kalıcı kimlik/Wayback PDF çözümü), Crossref, DOAJ, CORE v3 (`core`), Unpaywall, SciDB, Türkçe kaynaklar (TR Dizin, YÖK Tez, DergiPark, ULAKBİM Harman `harman`), ayrıca kanıt katmanları: `citations`, `opencitations`, `integrity` ve `merge`. Kalıcı kimlikleri, bölüm alıntılarını, kaynak URL'lerini ve uç nokta köken bilgisini döndürür.",
	promptSnippet:
		"Kaynaklara dayalı literatür kanıtı için Semantic Scholar, OpenAlex, PubMed, Europe PMC, BioC, ClinicalTrials.gov, bioRxiv/medRxiv, OSF, OpenAIRE, DataCite, Zenodo, DBLP, ERIC, Crossref, DOAJ, CORE v3, SciDB, TR Dizin, YÖK Tez, DergiPark veya ULAKBİM Harman üzerinde arama yapın; kimlik ve korunmuş açık PDF için Unpaywall, Internet Archive Scholar (`iascholar`), arXiv ve OpenCitations kullanın; `citations`, `integrity` ve `merge` ile atıf bağlamını, geri çekmeyi ve dizin kapsamını denetleyin.",
	promptGuidelines: [
		"Kaynaklara dayalı iddialardan önce katip_science_database_search ile makaleleri bulun ve kesinleştirin: genel keşif için Semantic Scholar (öncü çalışmaları öne çıkaran varsayılan atıf sıralamasını tercih edin; güncellik için sort=pub_date); disiplinler arası çalışmalar, atıf grafikleri ve gömme araması (`semantic:`) için OpenAlex; yalnızca bilinen arXiv kimlikleri/DOI eşlemesi için arXiv; biyomedikal arama için PubMed; tam metin bölümleri için Europe PMC ve `bioc` (PMCID/PMID/DOI); klinik çalışmalar için `clinicaltrials` (NCT veya konu); ön baskılar için bioRxiv/medRxiv ve `osf` (PsyArXiv/SocArXiv/EdArXiv); açık bilim/veri/yazılım için `openaire`, `datacite` ve `zenodo`; bilgisayar bilimleri için `dblp`; eğitim bilimleri için `eric`; DOI üstverisi için Crossref.",
		"Ön baskı (`biorxiv`/`medrxiv`): normal konu sorgusu Europe PMC ön baskı indeksinde tarih sınırı olmadan yürür. Tarih daraltması `date_from=`/`date_to=`, `YYYY-MM-DD..YYYY-MM-DD` veya `recent_days=` ile yapılır; `category=` ve `recent_count=` yalnız tek native sayfayı süzerek döner. Sonuçtaki `searchMode` ve `provenance.resolvedVia` alanlarını kaydedin.",
		"SciDB (`source: \"scidb\"`) açık erişimli olmayan DOI kayıtlarını ve PDF görüntüleyici adresini çözer; DDoS-Guard durumunda kullanıcının tarayıcısını otomatik açar. Açılamazsa açık erişimli kaynaklara (`unpaywall`, `iascholar`, `core`) veya fetch_content'e dönün.",
		"Kanıt katmanı kipleri: `merge` (varsayılan: semanticscholar, openalex, crossref; `sources` ile en fazla 5 kaynak, yeni aranabilir dizinler dahil) tekrarları tek kayda indirir. `citations` cümle düzeyinde atıf bağlamı, `opencitations` DOI tabanlı açık atıf/kaynakça grafiği ve Meta künyesi (`references:`, `count:`, `metadata:`), `integrity` ise geri çekme/düzeltme denetimi (en fazla 20 DOI) sağlar; `status: retracted` kayıtları sentezde kullanmayın.",
		"Türkçe literatür: `trdizin` (ULAKBİM dergi dizini; `isRetracted` bayrağını dikkate alın), `yoktez` (YÖK Tez), `dergipark` (konu, DOI veya `article:<id>` OAI-PMH), `harman` (ULAKBİM Harman üniversite kurumsal açık erişim arşivleri).",
		"Kesin literatür kipleri: `openalex_search_works`, `openalex_get_work`, `openalex_citations`, `openalex_references`, `openalex_search_authors`, `openalex_get_author`, `openalex_venue_info`, `arxiv_get_papers`, PubMed (`pmid:`, `convert:`, `related:`, `fulltext:`, `copyright:`, `citation`) ve Europe PMC (`fulltext:`/`sections:`).",
		"Açık erişim ve kimlikler: `doaj`, `core` (v3 konu, `year_from=`/`year_to=`, `language=`, `type=`, `sort=pub_date`, DOI ve `core:<id>`), `openaire`, `datacite`, `zenodo` konu ve DOI araması yapar; `iascholar` (Internet Archive Scholar / Fatcat v2) anahtarsız olarak DOI, PMID, PMCID, arXiv, ISBN-13, Wikidata QID, CORE ID, `orcid:...` ve `issn:...` kimliklerini ve Wayback Machine'de korunmuş PDF adreslerini çözer; `unpaywall` yalnız DOI alır (`UNPAYWALL_EMAIL` gerekir); `bioc`, `opencitations` ve `iascholar` serbest metin almaz. Dönen tüm kalıcı kimlikleri (DOI, PMID, PMCID, arXiv, NCT, ED/EJ, OpenAlex W/A/S) ve uç nokta köken bilgisini koruyun; belirleyici iddiaları tam metinden doğrulayın.",
	],
};

export async function dispatchExtendedScienceDatabaseSource(
	params: ExtendedScienceDatabaseDispatchParams,
): Promise<Record<string, unknown> | undefined> {
	if (!isExtendedScienceDatabaseSource(params.source)) return undefined;
	const forwarded = {
		query: params.query,
		...(params.limit !== undefined ? { limit: params.limit } : {}),
		...(params.offset !== undefined ? { offset: params.offset } : {}),
		...(params.sort !== undefined ? { sort: params.sort } : {}),
		...(params.abstractChars !== undefined ? { abstractChars: params.abstractChars } : {}),
	};
	switch (params.source) {
		case "bioc":
			return searchBioc(forwarded);
		case "openaire":
			return searchOpenAire(forwarded);
		case "datacite":
			return searchDataCite({ ...forwarded, ...(params.signal ? { signal: params.signal } : {}) });
		case "harman":
			return searchHarman(forwarded);
		case "osf":
			return searchOsf(forwarded);
		case "zenodo":
			return searchZenodo(forwarded);
		case "clinicaltrials":
			return searchClinicalTrials(forwarded);
		case "opencitations":
			return searchOpenCitations(forwarded);
		case "dblp":
			return searchDblp({ ...forwarded, ...(params.signal ? { signal: params.signal } : {}) });
		case "eric":
			return searchEric(forwarded);
		case "iascholar":
			return searchIaScholar({ ...forwarded, ...(params.signal ? { signal: params.signal } : {}) });
	}
}

export const MAX_SCIENCE_DATABASE_INLINE_BYTES = 14 * 1024;
const INLINE_TRIM_TEXT_CHARS = 240;
const INLINE_TRIM_KEYS = new Set(["abstract", "abstractText", "preprintAbstract", "summary", "description", "snippet", "textSnippet"]);
const INLINE_OMIT_KEYS = new Set(["abstract_inverted_index", "counts_by_year", "countsByYear", "funding", "jatsXmlPath"]);
const INLINE_ARRAY_CAPS: Record<string, number> = {
	authors: 6,
	keywords: 5,
	referenced_works: 8,
	referencedWorks: 8,
	reference_ids: 8,
	referenceIds: 8,
};

function spillRawResult(result: Record<string, unknown>, cwd: string | undefined, toolCallId: string | undefined): string | undefined {
	if (!cwd) return undefined;
	try {
		const cacheDir = join(cwd, "outputs", ".drafts", ".tool-cache");
		mkdirSync(cacheDir, { recursive: true });
		const src = (typeof result.source === "string" ? result.source : "db").replace(/[^a-z0-9_-]+/gi, "-").slice(0, 24);
		const tag = (toolCallId ?? `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`).replace(/[^a-z0-9_-]+/gi, "-").slice(0, 36);
		const relPath = `outputs/.drafts/.tool-cache/sd-${src}-${tag}.json`;
		writeFileSync(join(cwd, relPath), JSON.stringify(result, null, 2), "utf8");
		return relPath;
	} catch {
		return undefined;
	}
}

function compactInlineRow(row: unknown): unknown {
	if (!row || typeof row !== "object" || Array.isArray(row)) return row;
	const out: Record<string, unknown> = {};
	for (const [key, val] of Object.entries(row as Record<string, unknown>)) {
		if (INLINE_OMIT_KEYS.has(key) || val === undefined) continue;
		if (INLINE_TRIM_KEYS.has(key) && typeof val === "string" && val.length > INLINE_TRIM_TEXT_CHARS) {
			out[key] = `${val.slice(0, INLINE_TRIM_TEXT_CHARS).trimEnd()}…`;
			continue;
		}
		const cap = INLINE_ARRAY_CAPS[key];
		if (cap !== undefined && Array.isArray(val) && val.length > cap) {
			out[key] = val.slice(0, cap);
			continue;
		}
		out[key] = val;
	}
	return out;
}

export function formatScienceDatabaseToolText(result: Record<string, unknown>, cwd?: string, toolCallId?: string): string {
	const compact = JSON.stringify(result);
	if (Buffer.byteLength(compact, "utf8") <= MAX_SCIENCE_DATABASE_INLINE_BYTES) return compact;

	const fullResultPath = spillRawResult(result, cwd, toolCallId);
	const rawRows = Array.isArray(result.results) ? result.results : undefined;
	const base: Record<string, unknown> = {};
	for (const [key, val] of Object.entries(result)) {
		if (key === "results" || INLINE_OMIT_KEYS.has(key) || val === undefined) continue;
		const cap = INLINE_ARRAY_CAPS[key];
		if (cap !== undefined && Array.isArray(val) && val.length > cap) base[key] = val.slice(0, cap);
		else if (INLINE_TRIM_KEYS.has(key) && typeof val === "string" && val.length > INLINE_TRIM_TEXT_CHARS) {
			base[key] = `${val.slice(0, INLINE_TRIM_TEXT_CHARS).trimEnd()}…`;
		} else base[key] = val;
	}
	if (fullResultPath) base.fullResultPath = fullResultPath;
	const inlineNote = fullResultPath
		? `Bağlam bütçesi için satır içi yanıt kısaltıldı; tam ham JSON: ${fullResultPath}`
		: "Bağlam bütçesi için satır içi yanıt kısaltıldı; tam kayıtlar araç ayrıntılarında korunur.";

	if (rawRows) {
		const trimmedRows = rawRows.map(compactInlineRow);
		const candidate = { ...base, inlineTruncated: true, inlineNote, results: trimmedRows };
		const candidateText = JSON.stringify(candidate);
		if (Buffer.byteLength(candidateText, "utf8") <= MAX_SCIENCE_DATABASE_INLINE_BYTES) return candidateText;

		const kept: unknown[] = [];
		const envelope = {
			...base,
			inlineTruncated: true,
			inlineReturned: 0,
			totalReturned: rawRows.length,
			inlineNote,
			results: kept,
		};
		for (const row of trimmedRows) {
			kept.push(row);
			envelope.inlineReturned = kept.length;
			if (Buffer.byteLength(JSON.stringify(envelope), "utf8") > MAX_SCIENCE_DATABASE_INLINE_BYTES) {
				kept.pop();
				envelope.inlineReturned = kept.length;
				break;
			}
		}
		const bounded = JSON.stringify(envelope);
		if (Buffer.byteLength(bounded, "utf8") <= MAX_SCIENCE_DATABASE_INLINE_BYTES) return bounded;
	}

	const summary = JSON.stringify({
		schema: result.schema,
		source: result.source,
		query: result.query,
		mode: result.mode,
		returned: result.returned,
		totalCount: result.totalCount,
		inlineTruncated: true,
		...(fullResultPath ? { fullResultPath } : {}),
		inlineNote,
	});
	return summary.length <= MAX_SCIENCE_DATABASE_INLINE_BYTES ? summary : `${summary.slice(0, MAX_SCIENCE_DATABASE_INLINE_BYTES - 1)}…`;
}
