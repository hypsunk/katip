// Research credentials KATIP can write to the project `.env`. The web and
// document rows below are the exact environment names pi-web-access reads; a
// guessed name would silently configure nothing.

export type ResearchField = { key: string; label: string; kind: "secret" | "email" | "url" | "text" };

export type ResearchService = {
	id: string;
	label: string;
	fields: readonly ResearchField[];
	// ENV name → the `web-search.json` credential field it backs.
	credentialConfigFields?: Readonly<Record<string, string>>;
};

export type ResearchGroup = { id: "science" | "web" | "document" | "scidb"; label: string; services: readonly ResearchService[] };

function secret(key: string, label: string): ResearchField {
	return { key, label, kind: "secret" };
}

function email(key: string, label: string): ResearchField {
	return { key, label, kind: "email" };
}

function url(key: string, label: string): ResearchField {
	return { key, label, kind: "url" };
}

function text(key: string, label: string): ResearchField {
	return { key, label, kind: "text" };
}

// One provider, one key: pi-web-access reads the environment variable first and
// only then the literal value in web-search.json.
function webKeyService(id: string, label: string, envKey: string, configField: string): ResearchService {
	return {
		id,
		label,
		fields: [secret(envKey, `${label} API anahtarı`)],
		credentialConfigFields: { [envKey]: configField },
	};
}

export const KEYLESS_RESEARCH_SERVICES: readonly string[] = [
	"TR Dizin",
	"DergiPark",
	"YÖK Tez",
	"ULAKBİM Harman",
	"arXiv",
	"bioRxiv",
	"medRxiv",
	"Europe PMC",
	"NCBI BioC",
	"DOAJ",
	"ClinicalTrials.gov",
	"DBLP",
	"ERIC",
	"Internet Archive Scholar (Fatcat v2)",
];

export const KEYLESS_RESEARCH_NOTE = `Anahtar gerektirmeyen kaynaklar: ${KEYLESS_RESEARCH_SERVICES.join(", ")}.`;

// Status detection also accepts these older names; new values always go to the
// canonical key.
export const RESEARCH_LEGACY_KEYS: Readonly<Record<string, readonly string[]>> = {
	huggingface: ["HUGGINGFACE_HUB_TOKEN"],
};

export const RESEARCH_SERVICE_HINTS: Readonly<Record<string, string>> = {
	unpaywall: "E-posta olmadan bu kanal çalışmaz; boş bırakılırsa atlandı olarak raporlanır.",
	huggingface: "Eski HUGGINGFACE_HUB_TOKEN değeri durum tespitinde tanınır; yeni değer HF_TOKEN'a yazılır.",
};

export const RESEARCH_GROUP_NOTES: Readonly<Record<ResearchGroup["id"], string>> = {
	science: KEYLESS_RESEARCH_NOTE,
	web: "Seçim anahtar yapılandırmasıdır; arama kanalını açıp kapatmaz. auto, all ve DuckDuckGo kimlik gerektirmez.",
	document:
		"pi-docparser yerel LiteParse/Tesseract kullanır ve anahtar istemez. Cloudflare Clairic, cloudflare-workers-ai model sağlayıcı kimliğini kullanır; model adımında ayarlanır.",
	scidb: "SciDB isteğe bağlı bir kapalı erişim PDF yedeğidir (ön baskı kanalı değildir). Tarayıcı yedeği varsayılan olarak açıktır; KATIP_SCIDB_BROWSER=0 ile kapatılır. Doğrulama sayfaları otomatik çözülmez; manuel DDoS-Guard/Turnstile doğrulaması veya tüm aynalarda ECONNRESET sıfırlaması algılandığında KATIP kalıcı profilde görünür bir Chrome penceresi açar, kullanıcı kontrolü tamamlayınca çerezler yakalanır ve aynı koşu sürer. Pencere açılmazsa bir kez `npm run scidb:clearance` çalıştırılır. Sci-Hub/Sci-Net yedeği varsayılan olarak açıktır (`KATIP_SCIHUB_FALLBACK=0` kapatır); DOI önce `sci-hub.ru` üzerinden çözülür, bulunamazsa SciDB yolu çalışır. Kendi oturum çerezinizi de isteğe bağlı verebilirsiniz (atlamak için KATIP_SKIP_SCIDB=1).",
};

export const RESEARCH_GROUPS: readonly ResearchGroup[] = [
	{
		id: "science",
		label: "Bilimsel kaynaklar",
		services: [
			{
				id: "openalex",
				label: "OpenAlex",
				fields: [secret("OPENALEX_API_KEY", "OpenAlex API anahtarı")],
			},
			{
				id: "semanticscholar",
				label: "Semantic Scholar",
				fields: [secret("SEMANTIC_SCHOLAR_API_KEY", "Semantic Scholar API anahtarı")],
			},
			{
				id: "pubmed",
				label: "PubMed / NCBI",
				fields: [
					email("NCBI_EMAIL", "NCBI iletişim e-postası"),
					secret("NCBI_API_KEY", "NCBI API anahtarı"),
				],
			},
			{
				id: "crossref",
				label: "Crossref",
				fields: [email("CROSSREF_MAILTO", "Crossref iletişim e-postası")],
			},
			{
				id: "unpaywall",
				label: "Unpaywall",
				fields: [email("UNPAYWALL_EMAIL", "Unpaywall e-postası")],
			},
			{
				id: "core",
				label: "CORE",
				fields: [secret("CORE_API_KEY", "CORE API anahtarı")],
			},
			{
				id: "huggingface",
				label: "Hugging Face",
				fields: [secret("HF_TOKEN", "Hugging Face token")],
			},
			{
				id: "openaire",
				label: "OpenAIRE",
				fields: [secret("OPENAIRE_API_TOKEN", "OpenAIRE API token (isteğe bağlı)")],
			},
			{
				id: "datacite",
				label: "DataCite",
				fields: [email("DATACITE_MAILTO", "DataCite iletişim e-postası (isteğe bağlı)")],
			},
			{
				id: "zenodo",
				label: "Zenodo",
				fields: [secret("ZENODO_TOKEN", "Zenodo token (isteğe bağlı)")],
			},
			{
				id: "osf",
				label: "OSF",
				fields: [secret("OSF_TOKEN", "OSF token (isteğe bağlı)")],
			},
			{
				id: "opencitations",
				label: "OpenCitations",
				fields: [secret("OPENCITATIONS_TOKEN", "OpenCitations token (isteğe bağlı)")],
			},
		],
	},
	{
		id: "web",
		label: "Web araması",
		services: [
			webKeyService("openai", "OpenAI", "OPENAI_API_KEY", "openaiApiKey"),
			webKeyService("brave", "Brave", "BRAVE_API_KEY", "braveApiKey"),
			// Parallel and Parallel MCP share one credential.
			webKeyService("parallel", "Parallel", "PARALLEL_API_KEY", "parallelApiKey"),
			webKeyService("tinyfish", "TinyFish", "TINYFISH_API_KEY", "tinyfishApiKey"),
			webKeyService("search1api", "Search1API", "SEARCH1API_KEY", "search1apiApiKey"),
			webKeyService("searchinfinity", "Searchinfinity", "SEARCHINFINITY_API_KEY", "searchinfinityApiKey"),
			webKeyService("querit", "Querit", "QUERIT_API_KEY", "queritApiKey"),
			webKeyService("tavily", "Tavily", "TAVILY_API_KEY", "tavilyApiKey"),
			webKeyService("you", "You.com", "YDC_API_KEY", "youApiKey"),
			webKeyService("firecrawl", "Firecrawl", "FIRECRAWL_API_KEY", "firecrawlApiKey"),
			webKeyService("jina", "Jina", "JINA_API_KEY", "jinaApiKey"),
			webKeyService("degoog", "degoog", "DEGOOG_API_KEY", "degoogApiKey"),
			webKeyService("perplexity", "Perplexity", "PERPLEXITY_API_KEY", "perplexityApiKey"),
			webKeyService("gemini", "Gemini", "GEMINI_API_KEY", "geminiApiKey"),
			webKeyService("exa", "Exa", "EXA_API_KEY", "exaApiKey"),
			webKeyService("serpdive", "SERPdive", "SERPDIVE_API_KEY", "serpdiveApiKey"),
			webKeyService("kagi", "Kagi", "KAGI_API_KEY", "kagiApiKey"),
			webKeyService("ollama", "Ollama", "OLLAMA_API_KEY", "ollamaApiKey"),
			webKeyService("anysearch", "AnySearch", "ANYSEARCH_API_KEY", "anysearchApiKey"),
			webKeyService("xai", "xAI", "XAI_API_KEY", "xaiApiKey"),
			webKeyService("mistral", "Mistral", "MISTRAL_API_KEY", "mistralApiKey"),
			{
				id: "brightdata",
				label: "Bright Data",
				fields: [
					secret("BRIGHTDATA_API_KEY", "Bright Data API anahtarı"),
					text("BRIGHTDATA_SERP_ZONE", "Bright Data SERP zone adı (isteğe bağlı)"),
					text("BRIGHTDATA_UNLOCKER_ZONE", "Bright Data Unlocker zone adı (isteğe bağlı)"),
				],
				credentialConfigFields: {
					BRIGHTDATA_API_KEY: "brightdataApiKey",
					BRIGHTDATA_SERP_ZONE: "brightdataSerpZone",
					BRIGHTDATA_UNLOCKER_ZONE: "brightdataUnlockerZone",
				},
			},
			webKeyService("serpbase", "SerpBase", "SERPBASE_API_KEY", "serpbaseApiKey"),
			webKeyService("serpapi", "SerpApi", "SERPAPI_KEY", "serpapiApiKey"),
			webKeyService("serper", "Serper", "SERPER_API_KEY", "serperApiKey"),
			webKeyService("serply", "Serply", "SERPLY_API_KEY", "serplyApiKey"),
			webKeyService("valyu", "Valyu", "VALYU_API_KEY", "valyuApiKey"),
			webKeyService("bocha", "Bocha", "BOCHA_API_KEY", "bochaApiKey"),
			webKeyService("xcrawl", "XCrawl", "XCRAWL_API_KEY", "xcrawlApiKey"),
			webKeyService("baizhi", "Baizhi", "BAIZHI_API_KEY", "baizhiApiKey"),
			webKeyService("zai", "Z.AI", "ZAI_API_KEY", "zaiApiKey"),
			webKeyService("keenable", "Keenable", "KEENABLE_API_KEY", "keenableApiKey"),
			webKeyService("ceramic", "Ceramic", "CERAMIC_API_KEY", "ceramicApiKey"),
			webKeyService("deepseek", "DeepSeek", "DEEPSEEK_API_KEY", "deepseekApiKey"),
			webKeyService("linkup", "Linkup", "LINKUP_API_KEY", "linkupApiKey"),
			{
				id: "searxng",
				label: "SearXNG",
				fields: [url("SEARXNG_BASE_URL", "SearXNG taban adresi")],
				credentialConfigFields: { SEARXNG_BASE_URL: "searxngBaseUrl" },
			},
			{
				id: "ninerouter",
				label: "NineRouter",
				fields: [
					url("NINEROUTER_BASE_URL", "NineRouter taban adresi"),
					secret("NINEROUTER_API_KEY", "NineRouter API anahtarı (isteğe bağlı)"),
				],
				credentialConfigFields: {
					NINEROUTER_BASE_URL: "ninerouterBaseUrl",
					NINEROUTER_API_KEY: "ninerouterApiKey",
				},
			},
		],
	},
	{
		id: "document",
		label: "Belge/PDF erişimi",
		services: [
			{
				id: "datalab",
				label: "Datalab",
				fields: [secret("DATALAB_API_KEY", "Datalab API anahtarı")],
				credentialConfigFields: { DATALAB_API_KEY: "datalabApiKey" },
			},
			{
				id: "crawl4ai",
				label: "Crawl4AI",
				fields: [
					url("CRAWL4AI_BASE_URL", "Crawl4AI taban adresi"),
					secret("CRAWL4AI_API_TOKEN", "Crawl4AI API token'ı (isteğe bağlı)"),
				],
				credentialConfigFields: {
					CRAWL4AI_BASE_URL: "crawl4aiBaseUrl",
					CRAWL4AI_API_TOKEN: "crawl4aiApiToken",
				},
			},
		],
	},
	{
		id: "scidb",
		label: "SciDB gelişmiş erişim",
		services: [
			{
				id: "annas-archive",
				label: "Anna's Archive / SciDB",
				fields: [
					secret("ANNAS_ARCHIVE_COOKIE", "Anna's Archive çerezi (isteğe bağlı)"),
					text("ANNAS_ARCHIVE_USER_AGENT", "Anna's Archive User-Agent"),
					url("ANNAS_ARCHIVE_MIRROR", "Anna's Archive ayna adresi"),
					text("KATIP_CHROME_PATH", "Chrome/Edge yürütülebilir yolu"),
				],
			},
		],
	},
];
