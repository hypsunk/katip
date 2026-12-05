import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

export interface CommandModeOption {
	value: string;
	label: string;
	description: string;
	aliases?: string[];
}

export interface CommandFlagOption {
	flag: string;
	takesValue?: boolean;
	description: string;
	values?: string[];
}

export type PromptArgKind = "topic" | "document" | "slugOrTopic" | "paperOrRepo" | "idea" | "none";

export interface CommandGuideSpec {
	name: string;
	kind: "prompt" | "extension";
	usage: string;
	shortHint: string;
	argKind: PromptArgKind;
	requiresArg: boolean;
	modes?: CommandModeOption[];
	flags?: CommandFlagOption[];
	subcommands?: CommandModeOption[];
	example: string;
}

export const LITERATUR_MODES: readonly CommandModeOption[] = [
	{
		value: "konu",
		label: "konu (varsayılan)",
		description: "Alan haritası; uzlaşı, ayrışma ve boşluk",
		aliases: ["tarama", "harita"],
	},
	{
		value: "hizli",
		label: "hizli",
		description: "Karar için hızlı ama izlenebilir kanıt",
		aliases: ["hizli-tarama", "rapid"],
	},
	{
		value: "kapsam",
		label: "kapsam",
		description: "Kavram ve kanıt türü haritası (scoping / PRISMA-ScR)",
		aliases: ["scoping", "kapsam-taramasi"],
	},
	{
		value: "sistemli",
		label: "sistemli",
		description: "Etkililik/kanıt hükmü; protokol + PRISMA 2020/S",
		aliases: ["sistematik", "systematic"],
	},
	{
		value: "kulliyat",
		label: "kulliyat",
		description: "Yazar, laboratuvar veya kurumun yayın gidişatı",
		aliases: ["yazar", "lab", "corpus"],
	},
	{
		value: "guncelle",
		label: "guncelle",
		description: "Önceki taramayı tarih kesitinden tazeleme",
		aliases: ["update", "tazele"],
	},
];

const OZETLE_FLAGS: CommandFlagOption[] = [
	{ flag: "--window-size", takesValue: true, description: "Pencere boyutu (karakter, varsayılan 6000)" },
	{ flag: "--overlap", takesValue: true, description: "Pencere örtüşmesi (karakter, varsayılan 500)" },
	{ flag: "--tier1-threshold", takesValue: true, description: "Kademe 1 doğrudan okuma eşiği (varsayılan 8000)" },
	{ flag: "--tier2-threshold", takesValue: true, description: "Kademe 2 RLM-lite eşiği (varsayılan 60000)" },
];

export const KATIP_COMMAND_GUIDES: Readonly<Record<string, CommandGuideSpec>> = {
	// 15 KATIP prompt komutu
	arastir: {
		name: "arastir",
		kind: "prompt",
		usage: "/arastir <konu>",
		shortHint: "<konu>",
		argKind: "topic",
		requiresArg: true,
		example: "/arastir kedilerde omega-3 takviyesi",
	},
	denetle: {
		name: "denetle",
		kind: "prompt",
		usage: "/denetle <makale-veya-depo>",
		shortHint: "<makale-veya-depo>",
		argKind: "paperOrRepo",
		requiresArg: true,
		example: "/denetle https://github.com/org/repo",
	},
	deney: {
		name: "deney",
		kind: "prompt",
		usage: "/deney <fikir>",
		shortHint: "<fikir>",
		argKind: "idea",
		requiresArg: true,
		example: "/deney LoRA rank 8 vs 16 karşılaştırması",
	},
	derinarastir: {
		name: "derinarastir",
		kind: "prompt",
		usage: "/derinarastir <konu>",
		shortHint: "<konu>",
		argKind: "topic",
		requiresArg: true,
		example: "/derinarastir klinik karar destek sistemlerinde LLM halüsinasyonu",
	},
	gunluk: {
		name: "gunluk",
		kind: "prompt",
		usage: "/gunluk",
		shortHint: "[isteğe bağlı not]",
		argKind: "none",
		requiresArg: false,
		example: "/gunluk",
	},
	incele: {
		name: "incele",
		kind: "prompt",
		usage: "/incele <belge>",
		shortHint: "<belge>",
		argKind: "document",
		requiresArg: true,
		example: "/incele outputs/ornek-taslak.md",
	},
	karsilastir: {
		name: "karsilastir",
		kind: "prompt",
		usage: "/karsilastir <konu>",
		shortHint: "<konu>",
		argKind: "topic",
		requiresArg: true,
		example: "/karsilastir RAG vs ince ayar tıbbi soru-cevap",
	},
	literatur: {
		name: "literatur",
		kind: "prompt",
		usage: "/literatur <konu-laboratuvar-veya-yazar> [kip:<konu|hizli|kapsam|sistemli|kulliyat|guncelle>]",
		shortHint: "<konu> [kip:konu|hizli|kapsam|sistemli|kulliyat|guncelle]",
		argKind: "topic",
		requiresArg: true,
		modes: [...LITERATUR_MODES],
		example: "/literatur uyku apnesi tanı algoritmaları kip:sistemli",
	},
	oneri: {
		name: "oneri",
		kind: "prompt",
		usage: "/oneri <konu>",
		shortHint: "<konu>",
		argKind: "topic",
		requiresArg: true,
		example: "/oneri yoğun bakımda sepsis erken uyarı modeli",
	},
	ozetle: {
		name: "ozetle",
		kind: "prompt",
		usage: "/ozetle <kaynak>",
		shortHint: "<makale-pdf-url-veya-belge>",
		argKind: "document",
		requiresArg: true,
		flags: OZETLE_FLAGS,
		example: "/ozetle papers/ornek-makale.pdf",
	},
	scrape: {
		name: "scrape",
		kind: "prompt",
		usage: "/scrape <konu> [yıl:2020-2026] [stil:apa|isnad|ieee|vancouver] [sayfa:1-5]",
		shortHint: "<konu>",
		argKind: "topic",
		requiresArg: true,
		flags: [
			{ flag: "yıl:", description: "Yıl aralığı (ör. 2020-2026)" },
			{ flag: "stil:", description: "Kaynakça stili (apa|isnad|ieee|vancouver)" },
			{ flag: "sayfa:", description: "Kanal başına sayfa sayısı (1-5)" },
		],
		example: "/scrape yapay zeka etik kuralları",
	},
	sonraki: {
		name: "sonraki",
		kind: "extension",
		usage: "/sonraki [1-5|kapat]",
		shortHint: "[1-5|kapat]",
		argKind: "none",
		requiresArg: false,
		subcommands: [
			{ value: "1", label: "1", description: "1. önerilen sonraki adımı uygular" },
			{ value: "kapat", label: "kapat", description: "Sonraki adımlar çubuğunu kapatır" },
		],
		example: "/sonraki 1",
	},
	tarif: {
		name: "tarif",
		kind: "prompt",
		usage: "/tarif <gorev-veya-makale>",
		shortHint: "<gorev-veya-makale>",
		argKind: "paperOrRepo",
		requiresArg: true,
		example: "/tarif Türkçe biyomedikal NER eğitimi",
	},
	taslak: {
		name: "taslak",
		kind: "prompt",
		usage: "/taslak <konu>",
		shortHint: "<konu>",
		argKind: "topic",
		requiresArg: true,
		example: "/taslak diyabetik retinopati tarama makalesi",
	},
	tekrarla: {
		name: "tekrarla",
		kind: "prompt",
		usage: "/tekrarla <makale>",
		shortHint: "<makale>",
		argKind: "document",
		requiresArg: true,
		example: "/tekrarla papers/attention-is-all-you-need.pdf",
	},
	tez: {
		name: "tez",
		kind: "prompt",
		usage: "/tez <konu-veya-slug> | <baslat|durum|birlestir> <slug>",
		shortHint: "<konu-veya-slug> | <baslat|durum|birlestir> <slug>",
		argKind: "slugOrTopic",
		requiresArg: true,
		subcommands: [
			{ value: "baslat", label: "baslat", description: "Çok bölümlü tez çalışma alanını kurar" },
			{ value: "durum", label: "durum", description: "Tez bölümlerinin sözcük sayısı ve durumunu gösterir" },
			{ value: "birlestir", label: "birlestir", description: "Tez bölümlerini tekilleştirilmiş kaynakçayla birleştirir" },
		],
		example: "/tez derin-ogrenme-tibbi-goruntu",
	},

	// 11 KATIP uzantı komutu
	araclar: {
		name: "araclar",
		kind: "extension",
		usage: "/araclar",
		shortHint: "Araştırma araçlarını kaynakları ve parametre özetleriyle gösterir",
		argKind: "none",
		requiresArg: false,
		example: "/araclar",
	},
	arastirma: {
		name: "arastirma",
		kind: "extension",
		usage: "/arastirma [panel] | <liste|durum|kontrol|kanal_durum> [slug]",
		shortHint: "[panel|liste|durum|kontrol|kanal_durum] [slug]",
		argKind: "slugOrTopic",
		requiresArg: false,
		subcommands: [
			{ value: "panel", label: "panel", description: "Etkileşimli araştırma koşusu denetçisini açar" },
			{ value: "liste", label: "liste", description: "Kayıtlı araştırma koşularını listeler" },
			{ value: "durum", label: "durum", description: "Koşunun aşama ve revizyon durumunu gösterir" },
			{ value: "kontrol", label: "kontrol", description: "Commit manifesti ve artefakt tutarlılığını denetler" },
			{ value: "kanal_durum", label: "kanal_durum", description: "Veritabanı ve web_search makbuzlarını özetler" },
		],
		example: "/arastirma durum ornek-kosu",
	},
	arama: {
		name: "arama",
		kind: "extension",
		usage: "/arama [kaynak] [--sayfa <no>] [sorgu]",
		shortHint: "[kaynak] [--sayfa N] [sorgu]",
		argKind: "topic",
		requiresArg: false,
		flags: [{ flag: "--sayfa", takesValue: true, description: "Sonuç sayfası numarası" }],
		example: "/arama openalex yapay zeka",
	},
	baslat: {
		name: "baslat",
		kind: "extension",
		usage: "/baslat",
		shortHint: "Araştırma projesi için AGENTS.md ve oturum klasörlerini hazırlar",
		argKind: "none",
		requiresArg: false,
		example: "/baslat",
	},
	ciktilar: {
		name: "ciktilar",
		kind: "extension",
		usage: "/ciktilar",
		shortHint: "Üretilen araştırma çıktılarını (papers, outputs, experiments, notes) gösterir",
		argKind: "none",
		requiresArg: false,
		example: "/ciktilar",
	},
	docx: {
		name: "docx",
		kind: "extension",
		usage: "/docx <slug|ayar> [kaeu|yok-tez|dergipark|both|all] [--profil <id|yol>] [--stil <apa|isnad|ieee|vancouver|numeric>] [--dil <tr-TR|en-US>] [--kor-hakem] [--on-kontrol] [--dogrula] [--cevrimdisi] [--kati] [--rapor <yol> | --tez]",
		shortHint: "<slug|ayar> [kaeu|yok-tez|dergipark|both|all] [--stil ...] [--tez]",
		argKind: "slugOrTopic",
		requiresArg: true,
		subcommands: [
			{ value: "ayar", label: "ayar", description: "Varsayılan DOCX biçimini, profilini, stilini, dilini ve otomatik üretimi yapılandırır" },
		],
		flags: [
			{ flag: "--profil", takesValue: true, description: "DOCX profil kimliği veya YAML yolu" },
			{ flag: "--stil", takesValue: true, description: "Atıf stili", values: ["apa", "isnad", "ieee", "vancouver", "numeric"] },
			{ flag: "--dil", takesValue: true, description: "Belge dili", values: ["tr-TR", "en-US"] },
			{ flag: "--kor-hakem", description: "Kör hakem anonimleştirme" },
			{ flag: "--on-kontrol", description: "Üretim öncesi biçim ön kontrolü" },
			{ flag: "--dogrula", description: "DOI bütünlük doğrulaması" },
			{ flag: "--cevrimdisi", description: "Çevrimdışı önbellekle doğrula" },
			{ flag: "--kati", description: "Doğrulama hatasında dur" },
			{ flag: "--rapor", takesValue: true, description: "Belirli Markdown rapor yolu" },
			{ flag: "--tez", description: "Birleştirilmiş tez çıktısını kullan" },
		],
		example: "/docx ornek-kosu kaeu --stil apa",
	},
	"docx-ayar": {
		name: "docx-ayar",
		kind: "extension",
		usage: "/docx-ayar [off|kaeu|yok-tez|dergipark|both|all|otomatik ac|otomatik kapat|profil <id|yol>|stil <stil>|dil <dil>|profiller]",
		shortHint: "(/docx ayar takma adı) [off|kaeu|yok-tez|dergipark|both|all|otomatik ac|otomatik kapat|profil|stil|dil|profiller]",
		argKind: "none",
		requiresArg: false,
		subcommands: [
			{ value: "off", label: "off", description: "Otomatik DOCX üretimini kapatır" },
			{ value: "kaeu", label: "kaeu", description: "Varsayılan biçimi KAEÜ Tez yapar" },
			{ value: "yok-tez", label: "yok-tez", description: "Varsayılan biçimi YÖK Tez yapar" },
			{ value: "dergipark", label: "dergipark", description: "Varsayılan biçimi DergiPark yapar" },
			{ value: "both", label: "both", description: "YÖK Tez ve DergiPark biçimlerini birlikte üretir" },
			{ value: "all", label: "all", description: "KAEÜ Tez, YÖK Tez ve DergiPark biçimlerinin tümünü üretir" },
			{ value: "otomatik ac", label: "otomatik ac", description: "Teslimde otomatik DOCX üretimini açar" },
			{ value: "otomatik kapat", label: "otomatik kapat", description: "Teslimde otomatik DOCX üretimini kapatır" },
			{ value: "profil", label: "profil", description: "Varsayılan tez/kurum profilini ayarlar" },
			{ value: "stil", label: "stil", description: "Varsayılan atıf stilini ayarlar" },
			{ value: "dil", label: "dil", description: "Varsayılan belge dilini ayarlar" },
			{ value: "profiller", label: "profiller", description: "Yerleşik DOCX profillerini listeler" },
		],
		example: "/docx ayar stil apa",
	},
	"hizmet-katmani": {
		name: "hizmet-katmani",
		kind: "extension",
		usage: "/hizmet-katmani [auto|default|flex|priority|standard_only|temizle]",
		shortHint: "[auto|default|flex|priority|standard_only|temizle]",
		argKind: "none",
		requiresArg: false,
		subcommands: [
			{ value: "auto", label: "auto", description: "Sağlayıcı varsayılanını kullanır (OpenAI / Anthropic)" },
			{ value: "default", label: "default", description: "Standart hizmet katmanı (OpenAI)" },
			{ value: "flex", label: "flex", description: "Düşük maliyetli esnek katman (OpenAI)" },
			{ value: "priority", label: "priority", description: "Düşük gecikmeli öncelikli katman (OpenAI)" },
			{ value: "standard_only", label: "standard_only", description: "Yalnızca standart kapasite (Anthropic)" },
			{ value: "temizle", label: "temizle", description: "Kayıtlı tercihi sıfırlar" },
		],
		example: "/hizmet-katmani priority",
	},
	kaynak: {
		name: "kaynak",
		kind: "extension",
		usage: "/kaynak <liste|ice-aktar|coz|dogrula> ...",
		shortHint: "<liste|ice-aktar|coz|dogrula> [yol/seçenekler]",
		argKind: "document",
		requiresArg: false,
		subcommands: [
			{ value: "liste", label: "liste", description: "Kütüphanedeki kayıtlı kaynakları ve citekey anahtarlarını listeler" },
			{ value: "ice-aktar", label: "ice-aktar", description: "BibTeX veya CSL-JSON kaynaklarını yerel kütüphaneye aktarır" },
			{ value: "coz", label: "coz", description: "Markdown içindeki [@citekey] atıflarını kaynakçaya çözer" },
			{ value: "dogrula", label: "dogrula", description: "Kütüphanedeki kaynakları Crossref/OpenAlex ile doğrular" },
		],
		flags: [
			{ flag: "--kutuphane", takesValue: true, description: "Yerel referans kütüphanesi yolu" },
			{ flag: "--stil", takesValue: true, description: "Atıf stili", values: ["apa", "isnad", "ieee", "vancouver", "numeric"] },
			{ flag: "--dil", takesValue: true, description: "Kaynakça dili", values: ["tr-TR", "en-US"] },
			{ flag: "--cikti", takesValue: true, description: "Çözülmüş belge çıktı yolu" },
			{ flag: "--cevrimdisi", description: "Çevrimdışı önbellekle doğrula" },
			{ flag: "--kati", description: "Doğrulama hatasında dur" },
		],
		example: "/kaynak liste --stil apa",
	},
	kurulum: {
		name: "kurulum",
		kind: "extension",
		usage: "/kurulum",
		shortHint: "Model sağlayıcılarını, araştırma erişimini ve bileşenleri yapılandırır",
		argKind: "none",
		requiresArg: false,
		example: "/kurulum",
	},
	yardim: {
		name: "yardim",
		kind: "extension",
		usage: "/yardim [--tumu]",
		shortHint: "[--tumu] KATIP komut rehberini açar",
		argKind: "none",
		requiresArg: false,
		flags: [{ flag: "--tumu", description: "Gizlenen KATIP ve paket komutlarını da listeler" }],
		example: "/yardim",
	},
};

export function getCommandGuide(commandName: string): CommandGuideSpec | undefined {
	const normalized = commandName.trim().replace(/^\/+/, "").toLowerCase();
	if (!normalized) return undefined;
	return KATIP_COMMAND_GUIDES[normalized];
}

function isValidMode(modes: readonly CommandModeOption[], candidate: string): boolean {
	const lower = candidate.toLowerCase();
	return modes.some(
		(mode) =>
			mode.value.toLowerCase() === lower ||
			(mode.aliases?.some((alias) => alias.toLowerCase() === lower) ?? false),
	);
}

function inspectModeTokens(
	args: string,
	modes: readonly CommandModeOption[],
): { invalidMode?: string; cleanArgsWithoutInvalidMode?: string; argsWithoutModes: string } {
	const tokens = args.split(/\s+/).filter(Boolean);
	let invalidMode: string | undefined;
	const keptForClean: string[] = [];
	const keptWithoutModes: string[] = [];

	for (const token of tokens) {
		const match = token.match(/^kip:(.*)$/i);
		if (!match) {
			keptForClean.push(token);
			keptWithoutModes.push(token);
			continue;
		}
		const modeValue = match[1] ?? "";
		if (!modeValue || !isValidMode(modes, modeValue)) {
			if (invalidMode === undefined) {
				invalidMode = modeValue;
			}
			continue;
		}
		keptForClean.push(token);
	}

	return {
		invalidMode,
		cleanArgsWithoutInvalidMode: keptForClean.join(" "),
		argsWithoutModes: keptWithoutModes.join(" "),
	};
}

export function formatLiveCommandHint(
	editorText: string,
): { command: string; hint: string; warning?: string } | undefined {
	const firstLine = editorText.split(/\r?\n/, 1)[0]?.trimStart() ?? "";
	if (!firstLine.startsWith("/")) return undefined;

	const match = firstLine.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
	if (!match) return undefined;

	const guide = getCommandGuide(match[1]);
	if (!guide) return undefined;

	const args = (match[2] ?? "").trim();
	let warning: string | undefined;

	if (guide.modes && guide.modes.length > 0 && args) {
		const modeInfo = inspectModeTokens(args, guide.modes);
		if (modeInfo.invalidMode !== undefined) {
			const validList = guide.modes.map((m) => m.value).join(", ");
			warning = `Geçersiz kip: ${modeInfo.invalidMode} · geçerliler: ${validList}`;
		}
	}

	return {
		command: guide.name,
		hint: guide.shortHint,
		...(warning ? { warning } : {}),
	};
}

export function validatePromptCommandInput(text: string):
	| {
			command: string;
			guide: CommandGuideSpec;
			args: string;
			status: "ok" | "missing_arg" | "invalid_mode";
			invalidMode?: string;
			cleanArgsWithoutInvalidMode?: string;
	  }
	| undefined {
	const trimmed = text.trimStart();
	if (!trimmed.startsWith("/")) return undefined;

	const match = trimmed.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
	if (!match) return undefined;

	const guide = getCommandGuide(match[1]);
	if (!guide || guide.kind !== "prompt") return undefined;

	const args = (match[2] ?? "").trim();

	if (guide.modes && guide.modes.length > 0 && args) {
		const modeInfo = inspectModeTokens(args, guide.modes);
		if (modeInfo.invalidMode !== undefined) {
			return {
				command: guide.name,
				guide,
				args,
				status: "invalid_mode",
				invalidMode: modeInfo.invalidMode,
				cleanArgsWithoutInvalidMode: modeInfo.cleanArgsWithoutInvalidMode,
			};
		}
		if (guide.requiresArg && !modeInfo.argsWithoutModes) {
			return {
				command: guide.name,
				guide,
				args,
				status: "missing_arg",
			};
		}
	}

	if (guide.requiresArg && !args) {
		return {
			command: guide.name,
			guide,
			args,
			status: "missing_arg",
		};
	}

	return {
		command: guide.name,
		guide,
		args,
		status: "ok",
	};
}

const GUIDE_LIST_TTL_MS = 1_500;
const GUIDE_LIST_CACHE = new Map<string, { at: number; items: string[] }>();

export function invalidateWorkspaceGuideLists(cwd?: string): void {
	if (cwd === undefined) {
		GUIDE_LIST_CACHE.clear();
		return;
	}
	const suffix = `:${cwd}`;
	for (const key of GUIDE_LIST_CACHE.keys()) {
		if (key.endsWith(suffix)) GUIDE_LIST_CACHE.delete(key);
	}
}

function cachedGuideList(key: string, loader: () => string[], fresh = false): string[] {
	const now = Date.now();
	if (!fresh) {
		const hit = GUIDE_LIST_CACHE.get(key);
		if (hit && now - hit.at < GUIDE_LIST_TTL_MS) return [...hit.items];
	}
	const items = loader();
	if (GUIDE_LIST_CACHE.size >= 48) {
		const oldest = GUIDE_LIST_CACHE.keys().next().value;
		if (oldest !== undefined) GUIDE_LIST_CACHE.delete(oldest);
	}
	GUIDE_LIST_CACHE.set(key, { at: now, items });
	return [...items];
}

export function listWorkspaceRunSlugs(cwd: string, options?: { fresh?: boolean }): string[] {
	return cachedGuideList(`run:${cwd}`, () => {
		try {
			const plansDir = join(cwd, "outputs", ".plans");
			if (!existsSync(plansDir)) return [];
			return readdirSync(plansDir, { withFileTypes: true })
				.filter((entry) => entry.isFile() && entry.name.endsWith(".state.json"))
				.map((entry) => entry.name.slice(0, -".state.json".length))
				.filter(Boolean)
				.sort((a, b) => a.localeCompare(b));
		} catch {
			return [];
		}
	}, Boolean(options?.fresh));
}

export function listWorkspaceOutputSlugs(cwd: string, options?: { fresh?: boolean }): string[] {
	return cachedGuideList(`out:${cwd}`, () => {
		try {
			const outputsDir = join(cwd, "outputs");
			if (!existsSync(outputsDir)) return [];
			return readdirSync(outputsDir, { withFileTypes: true })
				.filter(
					(entry) =>
						entry.isFile() &&
						entry.name.endsWith(".md") &&
						!entry.name.endsWith(".provenance.md"),
				)
				.map((entry) => entry.name.slice(0, -".md".length))
				.filter(Boolean)
				.sort((a, b) => a.localeCompare(b));
		} catch {
			return [];
		}
	}, Boolean(options?.fresh));
}

export function listWorkspaceThesisSlugs(cwd: string, options?: { fresh?: boolean }): string[] {
	return cachedGuideList(`tez:${cwd}`, () => {
		try {
			const tezDir = join(cwd, "outputs", ".tez");
			if (!existsSync(tezDir)) return [];
			return readdirSync(tezDir, { withFileTypes: true })
				.filter(
					(entry) =>
						entry.isDirectory() && existsSync(join(tezDir, entry.name, "tez.json")),
				)
				.map((entry) => entry.name)
				.sort((a, b) => a.localeCompare(b));
		} catch {
			return [];
		}
	}, Boolean(options?.fresh));
}

const DOCUMENT_EXTENSIONS = new Set([".md", ".pdf", ".txt"]);
const MAX_WORKSPACE_DOCUMENTS = 30;

function collectDocumentsInDir(
	baseDir: string,
	relativePrefix: string,
	results: string[],
	depth: number,
): void {
	if (depth > 3 || results.length >= MAX_WORKSPACE_DOCUMENTS) return;
	let entries;
	try {
		entries = readdirSync(baseDir, { withFileTypes: true });
	} catch {
		return;
	}
	entries.sort((a, b) => a.name.localeCompare(b.name));
	for (const entry of entries) {
		if (results.length >= MAX_WORKSPACE_DOCUMENTS) return;
		if (entry.name.startsWith(".")) continue;
		const relPath = `${relativePrefix}/${entry.name}`;
		if (entry.isDirectory()) {
			collectDocumentsInDir(join(baseDir, entry.name), relPath, results, depth + 1);
			continue;
		}
		if (!entry.isFile()) continue;
		const dotIdx = entry.name.lastIndexOf(".");
		const ext = dotIdx >= 0 ? entry.name.slice(dotIdx).toLowerCase() : "";
		if (DOCUMENT_EXTENSIONS.has(ext)) {
			results.push(relPath);
		}
	}
}

export function listWorkspaceDocuments(cwd: string, options?: { fresh?: boolean }): string[] {
	return cachedGuideList(`doc:${cwd}`, () => {
		try {
			const results: string[] = [];
			for (const root of ["outputs", "papers", "notes"]) {
				const dir = join(cwd, root);
				if (!existsSync(dir)) continue;
				collectDocumentsInDir(dir, root, results, 0);
				if (results.length >= MAX_WORKSPACE_DOCUMENTS) break;
			}
			return results.slice(0, MAX_WORKSPACE_DOCUMENTS);
		} catch {
			return [];
		}
	}, Boolean(options?.fresh));
}
