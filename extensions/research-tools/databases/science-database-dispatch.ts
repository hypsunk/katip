import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runWithAdapterSignal } from "./adapter-signal.js";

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
	"chemrxiv",
	"eartharxiv",
	"psyarxiv",
	"socarxiv",
	"lens",
	"dimensions",
	"orcid",
	"cited_by",
	"journal_check",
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
	"chemrxiv",
	"eartharxiv",
	"psyarxiv",
	"socarxiv",
	"lens",
	"dimensions",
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
	sources?: string;
};

const EXTENDED_SOURCE_SET = new Set<string>(EXTENDED_SCIENCE_DATABASE_SOURCE_IDS);
// Bu kaynaklar sayfalama kaydırmasını doğrudan API/adaptör düzeyinde uygular;
// dış dispatcher'ın ikinci kez `rows.slice(offset)` yapmaması gerekir.
const NATIVE_OFFSET_EXTENDED_SOURCES = new Set<string>([
	"openaire",
	"datacite",
	"dblp",
	"eric",
	"iascholar",
	"chemrxiv",
	"eartharxiv",
	"lens",
	"dimensions",
	"orcid",
	"cited_by",
]);

const EVIDENCE_LAYER_SOURCE_SET = new Set<string>([
	"citations",
	"integrity",
	"opencitations",
	"cited_by",
	"journal_check",
]);

export function isExtendedScienceDatabaseSource(source: string): source is ExtendedScienceDatabaseSource {
	return EXTENDED_SOURCE_SET.has(source);
}

export function isNativeOffsetExtendedSource(source: string): boolean {
	return NATIVE_OFFSET_EXTENDED_SOURCES.has(source);
}

export function isEvidenceLayerSource(source: string): boolean {
	return EVIDENCE_LAYER_SOURCE_SET.has(source);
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
		case "chemrxiv":
			return "ChemRxiv kimya ön baskıları sorgulanıyor";
		case "eartharxiv":
			return "EarthArXiv yer bilimleri ön baskıları sorgulanıyor";
		case "psyarxiv":
			return "PsyArXiv psikoloji ön baskıları sorgulanıyor";
		case "socarxiv":
			return "SocArXiv sosyal bilimler ön baskıları sorgulanıyor";
		case "lens":
			return "Lens.org akademik ve patent atıfları sorgulanıyor";
		case "dimensions":
			return "Dimensions atıf ve etki metrikleri sorgulanıyor";
		case "orcid":
			return "ORCID araştırmacı profilleri sorgulanıyor";
		case "cited_by":
			return "Çok kaynaklı ileri atıf (cited-by) grafiği sorgulanıyor";
		case "journal_check":
			return "Dergi ISSN ve yayın durumu doğrulanıyor";
	}
}

export const SCIENCE_DATABASE_TOOL_DOCS = {
	description:
		"Salt okunur 38 bilimsel yayın veri tabanı ve kanıt kaynağında arama yapar: Semantic Scholar, OpenAlex, arXiv, PubMed, Europe PMC, NCBI BioC (`bioc`), ClinicalTrials.gov (`clinicaltrials`), ön baskılar (`biorxiv`, `medrxiv`, `chemrxiv`, `eartharxiv`, `osf`, `psyarxiv`, `socarxiv`), OpenAIRE Graph (`openaire`), DataCite (`datacite`), Zenodo (`zenodo`), DBLP (`dblp`), ERIC (`eric`), Internet Archive Scholar (`iascholar`), Lens.org (`lens`, patent atıfı ve ORCID), Dimensions (`dimensions`, anahtarsız DOI RCR/FCR metrikleri + DSL v2), ORCID (`orcid`, araştırmacı profili ve yayınları), Crossref, DOAJ, CORE v3 (`core`), Unpaywall, SciDB, Türkçe kaynaklar (`trdizin`, `yoktez`, `dergipark`, `harman`) ve kanıt/doğrulama katmanları: `citations`, `opencitations`, `cited_by`, `integrity`, `journal_check` ve `merge` (ön baskı→yayın eşlemesi ve ORCID yazar birleştirme dahil). Kalıcı kimlikleri, bölüm alıntılarını, kaynak URL'lerini ve uç nokta köken bilgisini döndürür.",
	promptSnippet:
		"Kaynaklara dayalı literatür kanıtı için Semantic Scholar, OpenAlex, PubMed, Europe PMC, BioC, ClinicalTrials.gov, bioRxiv/medRxiv/ChemRxiv/EarthArXiv/OSF/PsyArXiv/SocArXiv, OpenAIRE, DataCite, Zenodo, DBLP, ERIC, Lens.org, Dimensions, Crossref, DOAJ, CORE v3, SciDB, TR Dizin, YÖK Tez, DergiPark veya ULAKBİM Harman üzerinde arama yapın; yazar kimliği için `orcid`, korunmuş açık PDF için Unpaywall, `iascholar` ve arXiv kullanın; `citations`, `opencitations`, `cited_by`, `integrity`, `journal_check` ve `merge` ile ileri atıf, geri çekme, dergi ISSN doğrulaması ve tekilleştirmeyi denetleyin.",
	promptGuidelines: [
		"Kaynaklara dayalı iddialardan önce katip_science_database_search ile makaleleri bulun ve kesinleştirin: genel keşif için Semantic Scholar (öncü çalışmaları öne çıkaran varsayılan atıf sıralamasını tercih edin; güncellik için sort=pub_date); disiplinler arası çalışmalar, atıf grafikleri ve gömme araması (`semantic:`) için OpenAlex; yalnızca bilinen arXiv kimlikleri/DOI eşlemesi için arXiv; biyomedikal arama için PubMed; tam metin bölümleri için Europe PMC ve `bioc` (PMCID/PMID/DOI); klinik çalışmalar için `clinicaltrials` (NCT veya konu); ön baskılar için `biorxiv`, `medrxiv`, `chemrxiv` (kimya), `eartharxiv` (yer bilimleri), `osf`, `psyarxiv` (psikoloji) ve `socarxiv` (sosyal bilimler); açık bilim/veri/yazılım için `openaire`, `datacite` ve `zenodo`; bilgisayar bilimleri için `dblp`; eğitim bilimleri için `eric`; patent atıfları için `lens` (`LENS_API_KEY`); DOI etki metrikleri (RCR/FCR, anahtarsız) ve DSL v2 için `dimensions`; araştırmacı kimliği için `orcid`; DOI üstverisi için Crossref.",
		"Ön baskı (`biorxiv`/`medrxiv`): normal konu sorgusu Europe PMC ön baskı indeksinde tarih sınırı olmadan yürür. Tarih daraltması `date_from=`/`date_to=`, `YYYY-MM-DD..YYYY-MM-DD` veya `recent_days=` ile yapılır; `category=` ve `recent_count=` yalnız tek native sayfayı süzerek döner. `chemrxiv`, `eartharxiv`, `psyarxiv` ve `socarxiv` yayınlanmış sürüm DOI'si (`publishedVersionDoi`) ve yazar ORCID alanlarını döndürür; `merge` ön baskı–yayın çiftlerini otomatik daraltır.",
		"SciDB (`source: \"scidb\"`) isteğe bağlı bir kapalı erişim DOI/PDF yedeğidir (ön baskı veya konu keşif kanalı değildir). Tarayıcı yedeği varsayılan olarak açıktır; `KATIP_SCIDB_BROWSER=0` ile kapatılır. DDoS-Guard/Turnstile doğrulamaları otomatik atlanmaz/çözülmez; manuel doğrulama veya tüm aynalarda `ECONNRESET` sıfırlaması algılandığında KATIP kalıcı profilde görünür bir Chrome penceresi açar, kullanıcı kontrolü tamamlayınca çerezler yakalanır ve aynı istek/koşu sürer. Pencere açılmazsa veya başarısız olursa kullanıcıdan `npm run scidb:clearance` komutunu bir kez çalıştırmasını isteyin (görünür Chrome, aynı profil), ardından isteği yineleyin. Sci-Hub/Sci-Net yedeği varsayılan olarak açıktır (`KATIP_SCIHUB_FALLBACK=0` kapatır): DOI sorgusunda önce `sci-hub.ru` denenir, `sci-net.xyz` yönlendirmesi izlenir ve PDF bağlantısı çözülür; bulunamazsa SciDB yolu çalışır. Erişilemediğinde veya engellendiğinde açık erişimli kaynaklara (`unpaywall`, `iascholar`, `core`, `europepmc`) veya `fetch_content` aracına dönün.",
		"Kanıt katmanı kipleri: `merge` (varsayılan: semanticscholar, openalex, crossref; `sources` ile en fazla 5 kaynak, yeni ön baskı ve metrik dizinleri dahil) tekrarları, ön baskı→yayın çiftlerini ve ORCID yazarlarını tek kayda indirir. `citations` cümle düzeyinde atıf bağlamı, `opencitations` DOI tabanlı açık atıf/kaynakça grafiği (`references:`, `count:`, `metadata:`), `cited_by` 4 açık kaynaktan (OpenCitations, Semantic Scholar, OpenAlex, Europe PMC) tekilleştirilmiş ileri atıf listesi, `integrity` geri çekme/düzeltme denetimi (en fazla 20 DOI), `journal_check` ise ISSN kontrol basamağı, dergi adı değişikliği/yayın durdurma ve DOI–dergi uyuşmazlığı denetimi sağlar; `status: retracted` kayıtları sentezde kullanmayın.",
		"Türkçe literatür: `trdizin` (ULAKBİM dergi dizini; `isRetracted` bayrağını dikkate alın), `yoktez` (YÖK Tez), `dergipark` (konu, DOI veya `article:<id>` OAI-PMH), `harman` (ULAKBİM Harman üniversite kurumsal açık erişim arşivleri).",
		"Kesin literatür kipleri: `openalex_search_works`, `openalex_get_work`, `openalex_citations`, `openalex_references`, `openalex_search_authors`, `openalex_get_author`, `openalex_venue_info`, `arxiv_get_papers`, PubMed (`pmid:`, `convert:`, `related:`, `fulltext:`, `copyright:`, `citation`), Europe PMC (`fulltext:`/`sections:`) ve `orcid` (ORCID ID ile profil + yayınlar veya `family:`/`given:`/`affiliation:` yazar araması).",
		"Açık erişim ve kimlikler: `doaj`, `core` (v3 konu, `year_from=`/`year_to=`, `language=`, `type=`, `sort=pub_date`, DOI ve `core:<id>`), `openaire`, `datacite`, `zenodo` konu ve DOI araması yapar; `iascholar` (Internet Archive Scholar / Fatcat v2) anahtarsız olarak DOI, PMID, PMCID, arXiv, ISBN-13, Wikidata QID, CORE ID, `orcid:...` ve `issn:...` kimliklerini ve Wayback Machine'de korunmuş PDF adreslerini çözer; `unpaywall` yalnız DOI alır (`UNPAYWALL_EMAIL` gerekir); `bioc`, `opencitations`, `cited_by` ve `iascholar` serbest metin almaz. Dönen tüm kalıcı kimlikleri (DOI, PMID, PMCID, arXiv, NCT, ED/EJ, ORCID, ISSN, OpenAlex W/A/S) ve uç nokta köken bilgisini koruyun; belirleyici iddiaları tam metinden doğrulayın.",
	],
};

export async function dispatchExtendedScienceDatabaseSource(
	params: ExtendedScienceDatabaseDispatchParams,
): Promise<Record<string, unknown> | undefined> {
	if (!isExtendedScienceDatabaseSource(params.source)) return undefined;
	return runWithAdapterSignal(params.signal, async () => {
	const forwarded = {
		query: params.query,
		...(params.limit !== undefined ? { limit: params.limit } : {}),
		...(params.offset !== undefined ? { offset: params.offset } : {}),
		...(params.sort !== undefined ? { sort: params.sort } : {}),
		...(params.abstractChars !== undefined ? { abstractChars: params.abstractChars } : {}),
	};
	const withSignal = {
		...forwarded,
		...(params.signal ? { signal: params.signal } : {}),
	};
	switch (params.source) {
		case "bioc":
			return (await import("./science-database-bioc.js")).searchBioc(withSignal);
		case "openaire":
			return (await import("./science-database-openaire.js")).searchOpenAire(withSignal);
		case "datacite":
			return (await import("./science-database-datacite.js")).searchDataCite(withSignal);
		case "harman":
			return (await import("./science-database-harman.js")).searchHarman(withSignal);
		case "osf":
			return (await import("./science-database-osf.js")).searchOsf(withSignal);
		case "psyarxiv":
			return (await import("./science-database-osf.js")).searchPsyArxiv(withSignal);
		case "socarxiv":
			return (await import("./science-database-osf.js")).searchSocArxiv(withSignal);
		case "chemrxiv":
			return (await import("./science-database-chemrxiv.js")).searchChemRxiv(withSignal);
		case "eartharxiv":
			return (await import("./science-database-eartharxiv.js")).searchEarthArxiv(withSignal);
		case "zenodo":
			return (await import("./science-database-zenodo.js")).searchZenodo(withSignal);
		case "clinicaltrials":
			return (await import("./science-database-clinicaltrials.js")).searchClinicalTrials(withSignal);
		case "opencitations":
			return (await import("./science-database-opencitations.js")).searchOpenCitations(withSignal);
		case "dblp":
			return (await import("./science-database-dblp.js")).searchDblp(withSignal);
		case "eric":
			return (await import("./science-database-eric.js")).searchEric(withSignal);
		case "iascholar":
			return (await import("./science-database-iascholar.js")).searchIaScholar(withSignal);
		case "lens":
			return (await import("./science-database-lens.js")).searchLens(withSignal);
		case "dimensions":
			return (await import("./science-database-dimensions.js")).searchDimensions(withSignal);
		case "orcid":
			return (await import("./science-database-orcid.js")).searchOrcid(withSignal);
		case "cited_by":
			return (await import("./science-database-cited-by.js")).searchCitedBy({
				query: params.query,
				...(params.limit !== undefined ? { limit: params.limit } : {}),
				...(params.offset !== undefined ? { offset: params.offset } : {}),
				...(params.sort !== undefined ? { sort: params.sort } : {}),
				...(params.sources !== undefined ? { sources: params.sources } : {}),
				...(params.signal ? { signal: params.signal } : {}),
			});
		case "journal_check":
			return (await import("./science-database-journal-check.js")).searchJournalCheck({
				query: params.query,
				...(params.limit !== undefined ? { limit: params.limit } : {}),
				...(params.signal ? { signal: params.signal } : {}),
			});
	}
	});
}

export const MAX_SCIENCE_DATABASE_INLINE_BYTES = 14 * 1024;
const INLINE_TRIM_TEXT_CHARS = 240;
const INLINE_TRIM_KEYS = new Set(["abstract", "abstractTr", "abstractEn", "abstractText", "preprintAbstract", "summary", "description", "snippet", "textSnippet"]);
const INLINE_OMIT_KEYS = new Set(["abstract_inverted_index", "counts_by_year", "countsByYear", "funding", "jatsXmlPath"]);
const INLINE_ARRAY_CAPS: Record<string, number> = {
	authors: 6,
	authorProfiles: 6,
	authorAffiliations: 6,
	keywords: 5,
	references: 6,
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
		const candidateBase = { ...base, inlineTruncated: true, inlineNote, results: [] as unknown[] };
		const candidateBaseBytes = Buffer.byteLength(JSON.stringify(candidateBase), "utf8");
		const rowBytes = new Array<number>(trimmedRows.length);
		let totalRowBytes = 0;
		let allFit = candidateBaseBytes <= MAX_SCIENCE_DATABASE_INLINE_BYTES;
		for (let i = 0; i < trimmedRows.length; i += 1) {
			const serialized = JSON.stringify(trimmedRows[i]) ?? "null";
			const rb = Buffer.byteLength(serialized, "utf8") + (i > 0 ? 1 : 0);
			rowBytes[i] = rb;
			totalRowBytes += rb;
			if (candidateBaseBytes + totalRowBytes > MAX_SCIENCE_DATABASE_INLINE_BYTES) {
				allFit = false;
				break;
			}
		}
		if (allFit) {
			candidateBase.results = trimmedRows;
			const candidateText = JSON.stringify(candidateBase);
			if (Buffer.byteLength(candidateText, "utf8") <= MAX_SCIENCE_DATABASE_INLINE_BYTES) return candidateText;
		}

		const kept: unknown[] = [];
		const envelope = {
			...base,
			inlineTruncated: true,
			inlineReturned: 0,
			totalReturned: rawRows.length,
			inlineNote,
			results: kept,
		};
		const emptyEnvelopeBytes = Buffer.byteLength(JSON.stringify(envelope), "utf8");
		if (emptyEnvelopeBytes <= MAX_SCIENCE_DATABASE_INLINE_BYTES) {
			// `inlineReturned` grows from "0" (1 digit) to `String(n).length` digits.
			let usedBytes = emptyEnvelopeBytes;
			for (let i = 0; i < trimmedRows.length; i += 1) {
				let rb = rowBytes[i];
				if (rb === undefined) {
					const serialized = JSON.stringify(trimmedRows[i]) ?? "null";
					rb = Buffer.byteLength(serialized, "utf8") + (i > 0 ? 1 : 0);
				}
				const nextCount = i + 1;
				const digitDelta = nextCount < 10 ? 0 : String(nextCount).length - 1;
				if (usedBytes + rb + digitDelta > MAX_SCIENCE_DATABASE_INLINE_BYTES) break;
				kept.push(trimmedRows[i]);
				usedBytes += rb;
			}
			envelope.inlineReturned = kept.length;
			let bounded = JSON.stringify(envelope);
			while (Buffer.byteLength(bounded, "utf8") > MAX_SCIENCE_DATABASE_INLINE_BYTES && kept.length > 0) {
				kept.pop();
				envelope.inlineReturned = kept.length;
				bounded = JSON.stringify(envelope);
			}
			if (Buffer.byteLength(bounded, "utf8") <= MAX_SCIENCE_DATABASE_INLINE_BYTES) return bounded;
		}
	}

	const buildSummary = (queryVal: unknown): string => JSON.stringify({
		schema: result.schema,
		source: result.source,
		query: queryVal,
		mode: result.mode,
		returned: result.returned,
		totalCount: result.totalCount,
		inlineTruncated: true,
		...(fullResultPath ? { fullResultPath } : {}),
		inlineNote,
	});
	const summary = buildSummary(result.query);
	if (Buffer.byteLength(summary, "utf8") <= MAX_SCIENCE_DATABASE_INLINE_BYTES) return summary;
	const rawQuery = typeof result.query === "string" ? result.query : "";
	let lo = 0;
	let hi = rawQuery.length;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		const safeMid = mid > 0 && rawQuery.charCodeAt(mid - 1) >= 0xd800 && rawQuery.charCodeAt(mid - 1) <= 0xdbff ? mid - 1 : mid;
		const probe = buildSummary(`${rawQuery.slice(0, safeMid)}…`);
		if (Buffer.byteLength(probe, "utf8") <= MAX_SCIENCE_DATABASE_INLINE_BYTES) lo = mid;
		else hi = mid - 1;
	}
	const end = lo > 0 && rawQuery.charCodeAt(lo - 1) >= 0xd800 && rawQuery.charCodeAt(lo - 1) <= 0xdbff ? lo - 1 : lo;
	const fitted = buildSummary(rawQuery ? `${rawQuery.slice(0, end)}…` : undefined);
	if (Buffer.byteLength(fitted, "utf8") <= MAX_SCIENCE_DATABASE_INLINE_BYTES) return fitted;
	return JSON.stringify({ source: result.source, returned: result.returned, inlineTruncated: true, ...(fullResultPath ? { fullResultPath } : {}) });
}
