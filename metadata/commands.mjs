import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

function parseFrontmatter(text) {
	const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
	if (!match) return {};

	const frontmatter = {};
	for (const line of match[1].split(/\r?\n/)) {
		const separator = line.indexOf(":");
		if (separator === -1) continue;
		const key = line.slice(0, separator).trim();
		const value = line.slice(separator + 1).trim();
		if (!key) continue;
		frontmatter[key] = value;
	}
	return frontmatter;
}

export function readPromptSpecs(appRoot) {
	const dir = resolve(appRoot, "prompts");
	return readdirSync(dir)
		.filter((f) => f.endsWith(".md"))
		.map((f) => {
			const text = readFileSync(resolve(dir, f), "utf8");
			const fm = parseFrontmatter(text);
			return {
				name: f.replace(/\.md$/, ""),
				description: fm.description ?? "",
				args: fm.args ?? "",
				section: fm.section ?? "Araştırma İş Akışları",
				topLevelCli: fm.topLevelCli === "true",
			};
		});
}

export const extensionCommandSpecs = [
	{ name: "yardim", args: "", section: "Proje ve Oturum", description: "KATIP komutlarını gruplar halinde gösterir ve seçilen komutu düzenleyiciye yerleştirir.", publicDocs: true },
	{ name: "kisayollar", args: "", section: "Proje ve Oturum", description: "KATIP klavye kısayollarını (Alt+1..5, Alt+H/O/R/K, Alt+Enter/Ctrl+J) Türkçe kart hâlinde gösterir.", publicDocs: true },
	{ name: "oturum-ozeti", args: "", section: "Proje ve Oturum", description: "Geçerli oturumun araştırma çıktıları, araç kullanımı ve token/maliyet özetini gösterir.", publicDocs: true },
	{ name: "baslat", args: "", section: "Proje ve Oturum", description: "Araştırma projesi için AGENTS.md dosyasını ve oturum günlüğü klasörlerini hazırlar.", publicDocs: true },
	{ name: "ciktilar", args: "", section: "Proje ve Oturum", description: "Tüm araştırma çıktılarını yerleşik önizleme, sistemde açma ve bağlama duyarlı eylemlerle gösterir.", publicDocs: true },
	{ name: "sonraki", args: "[1-5|kapat]", section: "Proje ve Oturum", description: "Tamamlanan iş akışının önerilen sonraki adımlarını açıklamalarıyla seçer veya çubuğu kapatır.", publicDocs: true },
	{ name: "hizmet-katmani", args: "", section: "Proje ve Oturum", description: "Desteklenen modeller için sağlayıcının hizmet katmanı tercihini gösterir veya ayarlar.", publicDocs: true },
	{ name: "araclar", args: "", section: "Proje ve Oturum", description: "Araştırma araçlarını kaynakları ve parametre özetleriyle gösterir.", publicDocs: true },
	{ name: "kurulum", args: "", section: "Proje ve Oturum", description: "Model sağlayıcılarını, araştırma erişimini, görünüm/animasyon ayarlarını ve isteğe bağlı bileşenleri yapılandırır.", publicDocs: true },
	{ name: "arama", args: "[kaynak] [--sayfa <no>] [sorgu]", section: "Kaynak Araması", description: "38 kayıtlı akademik kaynağı (OpenAlex, PubMed, Europe PMC, TR Dizin, Harman, BioC, OpenAIRE, DataCite, OSF, PsyArXiv, SocArXiv, ChemRxiv, EarthArXiv, Zenodo, ClinicalTrials, OpenCitations, cited_by, DBLP, ERIC, Lens, Dimensions, ORCID, journal_check, Internet Archive Scholar vb.) listeler veya seçilen kaynakta sayfalı arama yapar.", publicDocs: true },
	{ name: "arastirma", args: "[panel] | <liste|durum|kontrol|kanal_durum> [slug]", section: "Araştırma Motoru", description: "Argümansız veya [panel] ile etkileşimli araştırma koşusu/kanıt denetçisini açar; alt komutlarla koşuları listeler, kanal makbuzlarını ve commit tutarlılığını denetler. Model çağırmaz.", publicDocs: true },
	{ name: "kaynak", args: "<liste|ice-aktar|coz|dogrula> ...", section: "Kaynak ve Tez Yönetimi", description: "Yerel referans kütüphanesini etkileşimli panelde veya listede gösterir, BibTeX/CSL-JSON içe aktarır, tekil ekler, [@citekey] çözer ve DOI bütünlüğünü doğrular (model çağırmaz).", publicDocs: true },
	{ name: "docx", args: "<slug|ayar> [kaeu|yok-tez|dergipark|both|all] [--profil <id|yol>] [--stil <apa|isnad|ieee|vancouver|numeric>] [--dil <tr-TR|en-US>] [--kor-hakem] [--on-kontrol] [--dogrula] [--cevrimdisi] [--kati] [--rapor <yol> | --tez]", section: "DOCX Dışa Aktarma", description: "Yayınlanmış literatür veya tez çıktısını KAEÜ Tez, YÖK Tez ya da DergiPark / TR Dizin biçimli Word (.docx) belgesine dönüştürür; `ayar` alt komutuyla varsayılan DOCX ayarlarını yönetir.", publicDocs: true },
	{ name: "docx-ayar", args: "[off|kaeu|yok-tez|dergipark|both|all|otomatik ac|otomatik kapat|profil <id|yol>|stil <stil>|dil <dil>|profiller]", section: "DOCX Dışa Aktarma", description: "`/docx ayar` komutunun geriye dönük takma adı; varsayılan DOCX biçimini, tez profilini, atıf stilini, dilini ve teslimde otomatik üretimi yapılandırır.", publicDocs: true },
];

// Everything KATIP loads from pi-subagents, pi-web-access and pi-docparser.
// Pi's own built-ins are listed by `/yardim` separately, since their text
// belongs to Pi.
export const livePackageCommandGroups = [
	{
		title: "Ajanlar ve Görev Devri",
		commands: [
			{ name: "subagents", usage: "/subagents" },
			{ name: "run", usage: "/run <ajan> [gorev] [--bg] [--fork]" },
			{ name: "prompt-workflow", usage: "/prompt-workflow <şablon> [argümanlar]" },
			{ name: "subagents-fleet", usage: "/subagents-fleet" },
			{ name: "subagents-guide", usage: "/subagents-guide [konu]" },
			{ name: "subagents-models", usage: "/subagents-models" },
			{ name: "subagents-profiles", usage: "/subagents-profiles" },
			{ name: "subagents-load-profile", usage: "/subagents-load-profile [profil]" },
			{ name: "subagents-generate-profiles", usage: "/subagents-generate-profiles [saglayici]" },
			{ name: "subagents-check-profile", usage: "/subagents-check-profile [profil]" },
			{ name: "subagents-refresh-provider-models", usage: "/subagents-refresh-provider-models [saglayici]" },
			{ name: "subagents-refine", usage: "/subagents-refine <ajan>" },
			{ name: "subagents-detach", usage: "/subagents-detach" },
			{ name: "subagents-stop", usage: "/subagents-stop [calistirma-kimligi] [alt-ajan-kimligi]" },
			{ name: "subagents-steer", usage: "/subagents-steer [--child <kimlik>] <mesaj>" },
			{ name: "subagent-cost", usage: "/subagent-cost" },
			{ name: "subagents-doctor", usage: "/subagents-doctor" },
			{ name: "subagents-watchdog", usage: "/subagents-watchdog" },
			{ name: "subagents-inspect-rpc", usage: "/subagents-inspect-rpc" },
			{ name: "council", usage: "/council <konu>" },
			{ name: "parallel-research", usage: "/parallel-research <konu>" },
			{ name: "parallel-review", usage: "/parallel-review <belge-veya-depo>" },
			{ name: "parallel-cleanup", usage: "/parallel-cleanup" },
			{ name: "review-loop", usage: "/review-loop" },
			{ name: "gather-context-and-clarify", usage: "/gather-context-and-clarify [gorev]" },
		],
	},
	{
		title: "Yüklü Paket Komutları",
		commands: [
			{ name: "search", usage: "/search" },
			{ name: "websearch", usage: "/websearch" },
			{ name: "curator", usage: "/curator" },
			{ name: "google-account", usage: "/google-account" },
			{ name: "docparser:doctor", usage: "/docparser:doctor" },
			{ name: "hotkeys", usage: "/hotkeys" },
			{ name: "new", usage: "/new" },
			{ name: "quit", usage: "/quit" },
			{ name: "exit", usage: "/exit" },
		],
	},
];

export const livePackageToolGroups = [
	{
		title: "Web ve Kaynak Erişimi",
		tools: [
			{ name: "web_search" },
			{ name: "fetch_content" },
			{ name: "get_search_content" },
			{ name: "code_search" },
		],
	},
	{
		title: "Belge Erişimi",
		tools: [
			{ name: "document_parse" },
			{ name: "document_search" },
			{ name: "document_screenshot" },
		],
	},
	{
		title: "Ajanlar ve Görev Devri",
		tools: [
			{ name: "subagent" },
		],
	},
];

export function isPublicLivePackageToolName(name) {
	return livePackageToolGroups.some((group) => group.tools.some((tool) => tool.name === name));
}

export const cliCommandSections = [
	{
		title: "Temel Komutlar",
		commands: [
			{ usage: "katip", description: "Etkileşimli sohbeti başlatır." },
			{ usage: "katip sohbet [istem]", description: "İsteğe bağlı bir başlangıç istemiyle sohbeti açar." },
			{ usage: 'katip -- "- istem"', description: "Seçenek sonlandırıcısından sonra tireyle başlayan bir araştırma istemi verir." },
			{ usage: 'katip --prompt="- istem"', description: "Tireyle başlayan bir araştırma istemini bir kez çalıştırıp çıkar." },
			{ usage: "katip yardim [--tumu]", description: "Kısa komut satırı yardımını gösterir; --tumu ile tüm komut ve seçenekleri listeler." },
			{ usage: "katip kurulum", description: "Yedi bölümlü kurulum sihirbazını çalıştırır: model sağlayıcıları, araştırma erişimi, alphaXiv, paketler, önizleme, DOCX dışa aktarma ve görünüm/animasyon." },
			{ usage: "katip kurulum onizleme", description: "Önizleme bağımlılıklarını kurar veya denetler." },
			{ usage: "katip tani", description: "Yapılandırmayı, kimlik bilgilerini, Pi çalışma ortamını ve önizleme bağımlılıklarını inceler." },
			{ usage: "katip durum", description: "Geçerli kurulumun özetini gösterir." },
		],
	},
	{
		title: "Model Yönetimi",
		commands: [
			{ usage: "katip model liste", description: "Pi kimlik deposundaki kullanılabilir modelleri listeler." },
			{ usage: "katip model giris [saglayici]", description: "OAuth veya API anahtarıyla sağlayıcı oturumu açar; Evren için sohbet modellerini getirir ve seçiminizi varsayılan olarak kaydeder." },
			{ usage: "katip model cikis [saglayici]", description: "Bir model sağlayıcısının kayıtlı kimlik bilgilerini temizler." },
			{ usage: "katip model sec [saglayici/model]", description: "Varsayılan onaylı araştırma modelini seçer; saglayici:model biçimini de kabul eder, değer verilmezse liste açar." },
			{ usage: "katip model katman [deger]", description: "İsteklerin hizmet katmanını gösterir veya ayarlar; temizle ile tercihi sıfırlar." },
			{ usage: "katip model yardim", description: "Model yönetimi komutlarını gösterir." },
		],
	},
	{
		title: "alphaXiv",
		commands: [
			{ usage: "katip alpha login", description: "alphaXiv oturumu açar. alpha altındaki üçüncü taraf komutları İngilizce kalır." },
			{ usage: "katip alpha logout", description: "alphaXiv kimlik bilgilerini temizler." },
			{ usage: "katip alpha status", description: "alphaXiv oturum durumunu denetler." },
			{ usage: 'katip alpha search "sorgu"', description: "Birlikte gelen alphaXiv istemcisiyle makale arar." },
			{ usage: "katip alpha get <kimlik-veya-url>", description: "Makale içeriğini ve yerel açıklamaları getirir." },
			{ usage: 'katip alpha ask <kimlik-veya-url> "soru"', description: "Bir makale hakkında soru sorar." },
			{ usage: "katip alpha code <github-url> [yol]", description: "Bir makalenin kod deposunu inceler." },
			{ usage: "katip alpha annotate ...", description: "Yerel makale notlarını okur, yazar, listeler veya temizler." },
		],
	},
	{
		title: "Araştırma Motoru",
		commands: [
			{ usage: "katip arastirma kanit <belge-yolu> <oneri-yolu>", description: "Kanıt paketini denetler; doğrulanmış kayıt ve hüküm raporunu yazar. Model çağırmaz." },
			{ usage: "katip arastirma liste", description: "Kayıtlı araştırma koşularının slug, aşama ve son durum özetini listeler." },
			{ usage: "katip arastirma durum <slug>", description: "Kalıcı araştırma koşusunun aşama, attempt ve revizyon durumunu JSON olarak gösterir." },
			{ usage: "katip arastirma kontrol <slug>", description: "Commit manifesti, artefakt hash'leri ve aşama sırasını denetler; sorun varsa çıkış kodu 2'dir." },
			{ usage: "katip arastirma kanal_durum <slug>", description: "Koşunun gerçek veri tabanı ve web_search makbuzlarını özetler." },
			{ usage: "katip arastirma asama <slug> <asama> <attempt> <once|kaydet> [oneri-yolu | --proposal <yol>]", description: "Workflow host kapısı; aşamanın atlanacağını/çalışacağını söyler veya aşama önerisini commit eder." },
			{ usage: "katip arastirma revize <slug> <review-digest> <gerekce>", description: "FATAL inceleme bulgusu sonrası yeni taslak denemesi (attempt) açar." },
			{ usage: "katip arastirma teslim <slug> [--docx <off|kaeu|yok-tez|dergipark|both|all>] [--profil <id|yol>] [--stil <stil>] [--dil <dil>] [--kor-hakem] [--on-kontrol] [--dogrula] [--cevrimdisi] [--kati] [--no-library]", description: "Doğrulanmış belgeyi render snapshot'ı ve yayın manifestiyle outputs/ altına yazar; kaynakları varsayılan olarak kütüphaneye kaydeder (--no-library ile kapatılabilir) ve isteğe bağlı DOI doğrulaması ile DOCX dışa aktarma yapar." },
		],
	},
	{
		title: "Kaynak ve Tez Yönetimi",
		commands: [
			{ usage: "katip kaynak ice-aktar <dosya.bib|.json> [--kutuphane <yol>]", description: "BibTeX veya CSL-JSON kaynaklarını yerel kütüphaneye aktarır." },
			{ usage: "katip kaynak liste [--kutuphane <yol>] [--stil <apa|isnad|ieee|vancouver|numeric>] [--dil <tr-TR|en-US>]", description: "Kütüphanedeki kayıtlı kaynakları ve citekey anahtarlarını seçilen atıf stiliyle listeler." },
			{ usage: "katip kaynak coz <belge.md> [--cikti <yol>] [--kutuphane <yol>] [--stil <apa|isnad|ieee|vancouver|numeric>] [--dil <tr-TR|en-US>]", description: "Markdown içindeki [@citekey] atıflarını APA 7, İSNAD, IEEE, Vancouver veya sayısal kaynakçaya çözer." },
			{ usage: "katip kaynak dogrula [--kutuphane <yol>] [--cevrimdisi] [--kati]", description: "Kütüphanedeki kaynakları Crossref, OpenAlex ve Retraction Watch ile doğrular; DOI üstveri uyuşmazlığı, DOI'siz halüsinasyon şüphesi ve ISSN/dergi durumu denetimi yapar." },
			{ usage: 'katip tez baslat <slug> [--baslik "..."] [--yazar "..."] [--danisman "..."] [--kurum "..."] [--stil <apa|isnad|ieee|vancouver|numeric>] [--dil <tr-TR|en-US>] [--profil <id|yol>] [--oneri <slug>] [--literatur <slug>]', description: "outputs/.tez/<slug>/ altında çok bölümlü tez manifesti ve bölüm taslaklarını kurar; varsa öneri ve literatür çıktılarından tohum aktarır." },
			{ usage: "katip tez birlestir <slug> [--kutuphane <yol>] [--cikti <yol>] [--stil <apa|isnad|ieee|vancouver|numeric>] [--dil <tr-TR|en-US>] [--dogrula] [--cevrimdisi] [--kati]", description: "Tez bölümlerini tekilleştirilmiş kaynakça, tutarlılık denetimi ve isteğe bağlı DOI doğrulamasıyla birleştirir." },
			{ usage: "katip tez durum <slug>", description: "Tez bölümlerinin sözcük sayısı ve birleştirme durumunu gösterir." },
		],
	},
	{
		title: "DOCX Dışa Aktarma",
		commands: [
			{ usage: "katip docx durum", description: "Etkin DOCX biçimini, profilini, stilini ve KAEÜ Tez / YÖK Tez / DergiPark motor durumlarını gösterir." },
			{ usage: "katip docx profiller", description: "Yerleşik YÖK ve üniversite DOCX YAML profillerini (kaeu, yok-varsayilan, itu, odtu, hacettepe) listeler." },
			{ usage: "katip docx ayarla <off|kaeu|yok-tez|dergipark|both|all> [--otomatik|--elle] [--profil <id|yol>] [--stil <stil>] [--dil <dil>]", description: "Varsayılan DOCX biçimini, profilini, atıf stilini, dilini ve teslimde otomatik üretimi kaydeder." },
			{ usage: "katip docx uret <slug> [--bicim kaeu|yok-tez|dergipark|both|all] [--profil <id|yol>] [--stil <apa|isnad|ieee|vancouver|numeric>] [--dil <tr-TR|en-US>] [--kor-hakem] [--on-kontrol] [--dogrula] [--cevrimdisi] [--kati] [--cikti <dizin>] [--rapor <yol> | --tez]", description: "Yayınlanmış literatür veya birleştirilmiş tez çıktısını seçilen profil, atıf stili ve kontrollerle DOCX olarak dışa aktarır." },
			{ usage: "katip kurulum docx", description: "DOCX dışa aktarma biçimini ve otomatik üretimi etkileşimli olarak yapılandırır." },
		],
	},
	{
		title: "Yardımcı Araçlar",
		commands: [
			{ usage: "katip paketler liste", description: "Temel ve isteğe bağlı Pi paketlerini gösterir." },
			{ usage: "katip paketler kur <paket>", description: "İsteğe bağlı bir hazır paketi kurar." },
			{ usage: "katip paketler kaldir <paket>", description: "Kurulu bir isteğe bağlı hazır paketi kaldırır." },
			{ usage: "katip ara durum", description: "Pi web erişiminin durumunu ve yapılandırma yolunu gösterir." },
			{ usage: "katip ara ayarla <saglayici> [api-anahtari]", description: "Web arama sağlayıcısını ayarlar, verilirse API anahtarını kaydeder." },
			{ usage: "katip ara temizle", description: "API anahtarlarını koruyarak web arama sağlayıcısını otomatik seçime döndürür." },
			{ usage: "katip guncelle [paket]", description: "Kurulu isteğe bağlı Pi paketlerini günceller ve KATIP için yerel derleme adımlarını gösterir." },
		],
	},
];

export const legacyFlags = [
	{ usage: '--prompt, -p "<metin>"', description: "Bir istemi bir kez çalıştırıp çıkar." },
	{ usage: "--alpha-login", description: "alphaXiv oturumu açıp çıkar." },
	{ usage: "--alpha-logout", description: "alphaXiv kimlik bilgilerini temizleyip çıkar." },
	{ usage: "--alpha-status", description: "alphaXiv oturum durumunu gösterip çıkar." },
	{ usage: "--model <model>", description: "Onaylı araştırma modelini belirtir: saglayici/model, model kimliği veya kısa ad; düşünme düzeyi için :high gibi bir sonek ekleyin." },
	{ usage: "--service-tier <katman>", description: "Bu çalıştırma için hizmet katmanını değiştirir." },
	{ usage: "--thinking <duzey>", description: "Düşünme düzeyini ayarlar: off | minimal | low | medium | high | xhigh | max." },
	{ usage: "--devam <slug>", description: "Kesilen derinarastir/literatur koşusunu kaldığı aşamadan sürdürür; başlatmadan önce koşu durumu doğrulanır." },
	{ usage: "--cwd <yol>", description: "Araçların çalışma dizinini ayarlar." },
	{ usage: "--session-dir <yol>", description: "Oturum kayıt dizinini ayarlar." },
	{ usage: "--new-session", description: "Yeni bir kalıcı oturum başlatır." },
	{ usage: "--tui-mode <fullscreen|regular>", description: "Terminal arayüzünü tam ekranda (varsayılan) veya normal kaydırma alanında çalıştırır." },
	{ usage: "--continue, -c", description: "Son oturumu sürdürür." },
	{ usage: "--resume, -r", description: "Sürdürülecek eski bir oturum seçer." },
	{ usage: "--session <yol|kimlik>", description: "Belirli bir oturumu açar." },
	{ usage: "--fork <yol|kimlik>", description: "Bir oturumdan yeni bir oturum türetir." },
	{ usage: "--no-session", description: "Diske kaydedilmeyen, bellekte tutulan bir oturum kullanır." },
	{ usage: "--no-splash", description: "Etkileşimli açılış splash animasyonunu atlar." },
	{ usage: "--no-anim", description: "Açılış ve başlık animasyonlarını devre dışı bırakır." },
	{ usage: "--no-maximize", description: "Otomatik terminal penceresi büyütmeyi devre dışı bırakır." },
	{ usage: "--no-themes", description: "Tema yüklemeyi atlar (pi-acp gibi ACP bağdaştırıcıları tarafından aktarılır)." },
	{ usage: "--export <oturum.jsonl> [cikti.html]", description: "Bir oturum dosyasını HTML olarak dışa aktarıp çıkar." },
];

export const topLevelCommandNames = ["sohbet", "yardim", "kurulum", "tani", "durum", "model", "paketler", "ara", "guncelle", "alpha", "arastirma", "docx", "kaynak", "tez"];

export function formatSlashUsage(command) {
	return `/${command.name}${command.args ? ` ${command.args}` : ""}`;
}

export function formatCliWorkflowUsage(command) {
	return `katip ${command.name}${command.args ? ` ${command.args}` : ""}`;
}

export function getExtensionCommandSpec(name) {
	return extensionCommandSpecs.find((command) => command.name === name);
}
