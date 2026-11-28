import { searchBioc } from "./science-database-bioc.js";
import { searchClinicalTrials } from "./science-database-clinicaltrials.js";
import { searchDataCite } from "./science-database-datacite.js";
import { searchDblp } from "./science-database-dblp.js";
import { searchEric } from "./science-database-eric.js";
import { searchHarman } from "./science-database-harman.js";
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
	sort?: "pub_date" | "relevance";
	source: string;
};

const EXTENDED_SOURCE_SET = new Set<string>(EXTENDED_SCIENCE_DATABASE_SOURCE_IDS);
// DBLP (SPARQL OFFSET / REST f) ve ERIC (start) offset'i doğrudan API düzeyinde
// uygular; dış dispatcher'ın ikinci kez `rows.slice(offset)` yapmaması gerekir.
const NATIVE_OFFSET_EXTENDED_SOURCES = new Set<string>(["dblp", "eric"]);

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
	}
}

export const SCIENCE_DATABASE_TOOL_DOCS = {
	description:
		"Salt okunur bilimsel yayın veri tabanlarında arama yapar: Semantic Scholar, OpenAlex, arXiv, PubMed, Europe PMC, NCBI BioC (`bioc`, PMC tam metin pasajları), ClinicalTrials.gov (`clinicaltrials`, NCT ve klinik çalışma kayıtları), bioRxiv/medRxiv, OSF Preprints (`osf`: PsyArXiv/SocArXiv/EdArXiv), OpenAIRE Graph (`openaire`), DataCite (`datacite`), Zenodo (`zenodo`), DBLP (`dblp`, bilgisayar bilimleri), ERIC (`eric`, eğitim bilimleri), Crossref, DOAJ, CORE, Unpaywall, SciDB, Türkçe kaynaklar (TR Dizin, YÖK Tez, DergiPark, ULAKBİM Harman `harman`), ayrıca kanıt katmanları: `citations`, `opencitations`, `integrity` ve `merge`. Kalıcı kimlikleri, bölüm alıntılarını, kaynak URL'lerini ve uç nokta köken bilgisini döndürür.",
	promptSnippet:
		"Kaynaklara dayalı literatür kanıtı için Semantic Scholar, OpenAlex, PubMed, Europe PMC, BioC, ClinicalTrials.gov, bioRxiv/medRxiv, OSF, OpenAIRE, DataCite, Zenodo, DBLP, ERIC, Crossref, DOAJ, CORE, SciDB, TR Dizin, YÖK Tez, DergiPark veya ULAKBİM Harman üzerinde arama yapın; DOI için Unpaywall, arXiv ve OpenCitations kullanın; `citations`, `integrity` ve `merge` ile atıf bağlamını, geri çekmeyi ve dizin kapsamını denetleyin.",
	promptGuidelines: [
		"Kaynaklara dayalı iddialardan önce katip_science_database_search ile makaleleri bulun ve kesinleştirin: genel keşif için Semantic Scholar (öncü çalışmaları öne çıkaran varsayılan atıf sıralamasını tercih edin; güncellik için sort=pub_date); disiplinler arası çalışmalar, atıf grafikleri ve gömme araması (`semantic:`) için OpenAlex; yalnızca bilinen arXiv kimlikleri/DOI eşlemesi için arXiv; biyomedikal arama için PubMed; tam metin bölümleri için Europe PMC ve `bioc` (PMCID/PMID/DOI); klinik çalışmalar için `clinicaltrials` (NCT veya konu); ön baskılar için bioRxiv/medRxiv ve `osf` (PsyArXiv/SocArXiv/EdArXiv); açık bilim/veri/yazılım için `openaire`, `datacite` ve `zenodo`; bilgisayar bilimleri için `dblp`; eğitim bilimleri için `eric`; DOI üstverisi için Crossref.",
		"Ön baskı (`biorxiv`/`medrxiv`): normal konu sorgusu Europe PMC ön baskı indeksinde tarih sınırı olmadan yürür. Tarih daraltması `date_from=`/`date_to=`, `YYYY-MM-DD..YYYY-MM-DD` veya `recent_days=` ile yapılır; `category=` ve `recent_count=` yalnız tek native sayfayı süzerek döner. Sonuçtaki `searchMode` ve `provenance.resolvedVia` alanlarını kaydedin.",
		"SciDB (`source: \"scidb\"`) açık erişimli olmayan DOI kayıtlarını ve PDF görüntüleyici adresini çözer; DDoS-Guard durumunda kullanıcının tarayıcısını otomatik açar. Açılamazsa açık erişimli kaynaklara veya fetch_content'e dönün.",
		"Kanıt katmanı kipleri: `merge` (varsayılan: semanticscholar, openalex, crossref; `sources` ile en fazla 5 kaynak, yeni aranabilir dizinler dahil) tekrarları tek kayda indirir. `citations` cümle düzeyinde atıf bağlamı, `opencitations` DOI tabanlı açık atıf/kaynakça grafiği ve Meta künyesi (`references:`, `count:`, `metadata:`), `integrity` ise geri çekme/düzeltme denetimi (en fazla 20 DOI) sağlar; `status: retracted` kayıtları sentezde kullanmayın.",
		"Türkçe literatür: `trdizin` (ULAKBİM dergi dizini; `isRetracted` bayrağını dikkate alın), `yoktez` (YÖK Tez), `dergipark` (konu, DOI veya `article:<id>` OAI-PMH), `harman` (ULAKBİM Harman üniversite kurumsal açık erişim arşivleri).",
		"Kesin literatür kipleri: `openalex_search_works`, `openalex_get_work`, `openalex_citations`, `openalex_references`, `openalex_search_authors`, `openalex_get_author`, `openalex_venue_info`, `arxiv_get_papers`, PubMed (`pmid:`, `convert:`, `related:`, `fulltext:`, `copyright:`, `citation`) ve Europe PMC (`fulltext:`/`sections:`).",
		"Açık erişim ve kimlikler: `doaj`, `core`, `openaire`, `datacite`, `zenodo` konu ve DOI araması yapar; `unpaywall` yalnız DOI alır (`UNPAYWALL_EMAIL` gerekir); `bioc` ve `opencitations` serbest metin almaz. Dönen tüm kalıcı kimlikleri (DOI, PMID, PMCID, arXiv, NCT, ED/EJ, OpenAlex W/A/S) ve uç nokta köken bilgisini koruyun; belirleyici iddiaları tam metinden doğrulayın.",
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
			return searchDataCite(forwarded);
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
			return searchDblp(forwarded);
		case "eric":
			return searchEric(forwarded);
	}
}
