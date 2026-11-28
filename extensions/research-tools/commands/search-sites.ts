// `/arama` komutunun desteklediği tüm kaynakların tek kaynak tablosu.
// `search-command.ts` bu tanımları yeniden dışa aktarır; böylece `/arama`,
// `/yardim` ve testler tek bir kayıt listesine bağlı kalır.

export type SiteMode = "topic" | "doi" | "id";

export type SearchSite = {
	id: string;
	label: string;
	description: string;
	modes: SiteMode[];
	example: string;
	// Kaynak dispatcher'ın `offset` değerini destekliyorsa true (`/arama --sayfa`).
	pageable: boolean;
};

export const SEARCH_SITES: SearchSite[] = [
	{
		id: "merge",
		label: "Tüm dizinler",
		description: "Aynı makaleyi birden çok dizinde arar, tekrarları tek kayda indirir.",
		modes: ["topic"],
		example: "federated learning radar",
		pageable: true,
	},
	{
		id: "semanticscholar",
		label: "Semantic Scholar",
		description: "Genel ML/CS makaleleri, varsayılan olarak atıf sayısına göre sıralı.",
		modes: ["topic"],
		example: "sparse autoencoders",
		pageable: true,
	},
	{
		id: "openalex",
		label: "OpenAlex",
		description: "Disiplinler arası çalışmalar, atıf grafiği ve yazarlar; `semantic:` öneki gömme araması.",
		modes: ["topic"],
		example: "semantic: test-time compute",
		pageable: true,
	},
	{
		id: "trdizin",
		label: "TR Dizin",
		description: "ULAKBİM'in Türkçe dergi dizini; yıl ve açık erişim süzgeçleri.",
		modes: ["topic", "doi"],
		example: "makine öğrenmesi year_from=2022",
		pageable: true,
	},
	{
		id: "yoktez",
		label: "YÖK Tez",
		description: "Ulusal Tez Merkezi; künye, danışman ve Türkçe/İngilizce özet, alaka sırasına göre.",
		modes: ["topic"],
		example: "makine öğrenmesi",
		pageable: true,
	},
	{
		id: "dergipark",
		label: "DergiPark",
		description: "Türk dergilerinin tam metni: konu araması OpenAlex diziniyle, makale kimliği resmî OAI-PMH kaydıyla, künye ve açık PDF DergiPark sayfasından.",
		modes: ["topic", "doi", "id"],
		example: "makine öğrenmesi year_from=2022",
		pageable: true,
	},
	{
		id: "harman",
		label: "ULAKBİM Harman",
		description: "Türkiye üniversite kurumsal açık erişim arşivlerinin ulusal harman dizini; tez, bildiri ve makaleler.",
		modes: ["topic"],
		example: "yapay zeka year_from=2022",
		pageable: true,
	},
	{
		id: "pubmed",
		label: "PubMed",
		description: "Biyomedikal arama; PMID üstverisi, ilgili makaleler, PMC tam metni.",
		modes: ["topic"],
		example: "CRISPR off-target",
		pageable: true,
	},
	{
		id: "europepmc",
		label: "Europe PMC",
		description: "Açık erişimli tam metin bölümleri; `fulltext:<PMCID>` ile doğrudan metin.",
		modes: ["topic"],
		example: "fulltext:PMC9046468",
		pageable: true,
	},
	{
		id: "bioc",
		label: "NCBI BioC",
		description: "PubMed Central açık erişimli tam metin pasajları ve yapılandırılmış bölümler; PMCID, PMID veya DOI ile.",
		modes: ["id", "doi"],
		example: "PMC7029759",
		pageable: false,
	},
	{
		id: "clinicaltrials",
		label: "ClinicalTrials.gov",
		description: "Klinik çalışma kayıtları, tasarım, faz, sonlanım ölçütleri ve sonuçları; NCT kimliği veya konu araması.",
		modes: ["topic", "id"],
		example: "NCT04280705",
		pageable: true,
	},
	{
		id: "biorxiv",
		label: "bioRxiv",
		description: "Yaşam bilimleri ön baskıları.",
		modes: ["topic"],
		example: "protein folding",
		pageable: false,
	},
	{
		id: "medrxiv",
		label: "medRxiv",
		description: "Sağlık bilimleri ön baskıları.",
		modes: ["topic"],
		example: "vaccine hesitancy",
		pageable: false,
	},
	{
		id: "osf",
		label: "OSF Preprints",
		description: "PsyArXiv, SocArXiv, EdArXiv ve diğer OSF ön baskı sunucularında konu, sağlayıcı veya DOI araması.",
		modes: ["topic", "doi", "id"],
		example: "psyarxiv: working memory",
		pageable: true,
	},
	{
		id: "openaire",
		label: "OpenAIRE Graph",
		description: "Avrupa açık bilim araştırma grafiği; yayınlar, veri kümeleri, yazılımlar, proje fonları ve DOI sorgusu.",
		modes: ["topic", "doi"],
		example: "federated learning year_from=2023",
		pageable: true,
	},
	{
		id: "datacite",
		label: "DataCite",
		description: "Araştırma veri kümeleri, yazılımlar, ön baskılar ve gri literatür için DOI ve konu araması.",
		modes: ["topic", "doi"],
		example: "climate dataset type=dataset",
		pageable: true,
	},
	{
		id: "zenodo",
		label: "Zenodo",
		description: "CERN açık bilim deposu; veri kümeleri, yazılımlar, raporlar ve makaleler için konu, DOI veya kayıt kimliği.",
		modes: ["topic", "doi", "id"],
		example: "protein folding type=dataset",
		pageable: true,
	},
	{
		id: "dblp",
		label: "DBLP",
		description: "Bilgisayar bilimleri bibliyografyası; konferans bildirileri, dergi makaleleri ve DOI araması.",
		modes: ["topic", "doi"],
		example: "transformer attention",
		pageable: true,
	},
	{
		id: "eric",
		label: "ERIC",
		description: "Eğitim bilimleri dizini; hakemli dergi makaleleri, raporlar, açık PDF bağlantıları ve ED/EJ kimliği.",
		modes: ["topic", "id"],
		example: "formative assessment",
		pageable: true,
	},
	{
		id: "crossref",
		label: "Crossref",
		description: "DOI üstverisi ve yayıncı kaydı.",
		modes: ["doi"],
		example: "10.1038/nature14539",
		pageable: true,
	},
	{
		id: "doaj",
		label: "DOAJ",
		description: "Açık erişimli dergi makaleleri; konu metni veya DOI ile arama, sayfalı.",
		modes: ["topic", "doi"],
		example: "undenatured collagen",
		pageable: true,
	},
	{
		id: "core",
		label: "CORE",
		description: "CORE v3 kurumsal depoları ve açık tam metin bağlantıları; konu (`year_from=`/`year_to=`, `language=`, `type=`), DOI veya `core:<id>`.",
		modes: ["topic", "doi", "id"],
		example: "undenatured collagen year_from=2022",
		pageable: true,
	},
	{
		id: "iascholar",
		label: "Internet Archive Scholar",
		description: "Fatcat v2 kalıcı kimlik çözümü (DOI, PMID, PMCID, arXiv, ISBN-13, `orcid:`, `issn:`) ve Wayback Machine korunmuş açık PDF adresleri.",
		modes: ["doi", "id"],
		example: "10.1038/nature12373",
		pageable: true,
	},
	{
		id: "unpaywall",
		label: "Unpaywall",
		description: "Başka bir dizinde bulduğun DOI için açık erişim konumu, PDF adresi ve lisans.",
		modes: ["doi"],
		example: "10.1186/s12937-016-0130-8",
		pageable: false,
	},
	{
		id: "arxiv",
		label: "arXiv",
		description: "arXiv kimliğiyle makale getirir; DOI verilirse önce arXiv kimliğine çözer.",
		modes: ["id", "doi"],
		example: "2309.08600",
		pageable: false,
	},
	{
		id: "scidb",
		label: "SciDB",
		description: "Sci-Hub devamı: DOI'yi kayda ve PDF görüntüleyiciye çözer (çerez gerekir).",
		modes: ["doi"],
		example: "10.1038/nature14539",
		pageable: false,
	},
	{
		id: "citations",
		label: "Atıf bağlamı",
		description: "Bir makaleyi kimin hangi cümleyle ve hangi niyetle atfettiğini gösterir.",
		modes: ["id"],
		example: "DOI:10.1038/nature14539",
		pageable: false,
	},
	{
		id: "opencitations",
		label: "OpenCitations",
		description: "Açık atıf grafiği ve Meta künyesi; DOI ile atıflar, kaynakçalar (`references:`), sayım (`count:`) veya `metadata:`.",
		modes: ["doi", "id"],
		example: "10.1108/jd-12-2013-0166",
		pageable: true,
	},
	{
		id: "integrity",
		label: "Bütünlük denetimi",
		description: "Geri çekme, ifade endişesi ve düzeltme kaydı; virgülle birden çok DOI.",
		modes: ["doi"],
		example: "10.1016/S0140-6736(97)11096-0",
		pageable: false,
	},
];

export const SITE_ALIASES: Record<string, string> = {
	tr: "trdizin",
	trdizin: "trdizin",
	"tr-dizin": "trdizin",
	"tr dizin": "trdizin",
	ulakbim: "trdizin",
	harman: "harman",
	"ulakbim harman": "harman",
	"ulakbim-harman": "harman",
	yok: "yoktez",
	"yök": "yoktez",
	"yok tez": "yoktez",
	"yök tez": "yoktez",
	"yök tezler": "yoktez",
	tez: "yoktez",
	tezler: "yoktez",
	"dergi park": "dergipark",
	"dergi-park": "dergipark",
	s2: "semanticscholar",
	"semantic scholar": "semanticscholar",
	semanticscholar: "semanticscholar",
	oa: "openalex",
	pmc: "europepmc",
	"europe pmc": "europepmc",
	bioc: "bioc",
	"pmc bioc": "bioc",
	"pmc-bioc": "bioc",
	"ncbi bioc": "bioc",
	"bioc-pmc": "bioc",
	pmcoa: "bioc",
	openaire: "openaire",
	"open aire": "openaire",
	"openaire graph": "openaire",
	"openaire-graph": "openaire",
	datacite: "datacite",
	"data cite": "datacite",
	"data-cite": "datacite",
	osf: "osf",
	"osf preprints": "osf",
	"osf-preprints": "osf",
	psyarxiv: "osf",
	socarxiv: "osf",
	edarxiv: "osf",
	metaarxiv: "osf",
	africarxiv: "osf",
	engrxiv: "osf",
	zenodo: "zenodo",
	"cern zenodo": "zenodo",
	clinicaltrials: "clinicaltrials",
	"clinical trials": "clinicaltrials",
	"clinical-trials": "clinicaltrials",
	"clinicaltrials.gov": "clinicaltrials",
	ctgov: "clinicaltrials",
	nct: "clinicaltrials",
	klinik: "clinicaltrials",
	"klinik calismalar": "clinicaltrials",
	opencitations: "opencitations",
	"open citations": "opencitations",
	"open-citations": "opencitations",
	coci: "opencitations",
	dblp: "dblp",
	"dblp.org": "dblp",
	eric: "eric",
	"ies eric": "eric",
	iascholar: "iascholar",
	"ia scholar": "iascholar",
	"ia-scholar": "iascholar",
	"archive scholar": "iascholar",
	"archive-scholar": "iascholar",
	"internet archive scholar": "iascholar",
	"scholar.archive.org": "iascholar",
	fatcat: "iascholar",
	"fatcat.wiki": "iascholar",
	"arxiv.org": "arxiv",
	crossref: "crossref",
	pubmed: "pubmed",
	biorxiv: "biorxiv",
	medrxiv: "medrxiv",
	scidb: "scidb",
	anna: "scidb",
	"anna's archive": "scidb",
	annas: "scidb",
	atif: "citations",
	"atıf": "citations",
	"atıf bağlamı": "citations",
	citations: "citations",
	butunluk: "integrity",
	"bütünlük": "integrity",
	integrity: "integrity",
	retraction: "integrity",
	hepsi: "merge",
	tumu: "merge",
	"tümü": "merge",
	"tüm dizinler": "merge",
	merge: "merge",
};

// Turkish casing folds İ→i, I→ı, so a lower-case compare alone would miss "YÖK".
export function foldSiteText(value: string): string {
	return value
		.trim()
		.toLocaleLowerCase("tr")
		.replace(/ı/g, "i")
		.replace(/[ş]/g, "s")
		.replace(/[ğ]/g, "g")
		.replace(/[ü]/g, "u")
		.replace(/[ö]/g, "o")
		.replace(/[ç]/g, "c");
}

export function resolveSite(raw: string): SearchSite | undefined {
	const folded = foldSiteText(raw);
	const id = SITE_ALIASES[folded] ?? SITE_ALIASES[raw.trim().toLowerCase()] ?? folded;
	return SEARCH_SITES.find((site) => site.id === id);
}

export function siteListLines(): string[] {
	return SEARCH_SITES.map((site) => `${site.id.padEnd(16)} ${site.label} — ${site.description}`);
}

export function sitePickerItems(): string[] {
	return SEARCH_SITES.map((site) => `${site.id} — ${site.label}: ${site.description}`);
}
