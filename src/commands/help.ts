import {
	cliCommandSections,
	formatCliWorkflowUsage,
	legacyFlags,
	readPromptSpecs,
} from "../../metadata/commands.mjs";
import { ASH, MAUVE, RESET, colorEnabled, printAsciiHeader, printInfo, printSection } from "../ui/terminal-core.js";

export interface PrintHelpOptions {
	showAll?: boolean;
}

export interface HelpFlagValues {
	tumu?: boolean;
	gelismis?: boolean;
}

export function isFullHelpRequested(values: HelpFlagValues, args: readonly string[] = []): boolean {
	if (values.tumu || values.gelismis) return true;
	return args.some((arg) => {
		const normalized = arg.trim().toLowerCase();
		return normalized === "tumu" || normalized === "gelismis";
	});
}

export function printHelpLine(usage: string, description: string): void {
	const width = 30;
	const padding = Math.max(1, width - usage.length);
	const gap = " ".repeat(padding);
	if (!colorEnabled(process.stdout)) {
		console.log(`  ${usage}${gap}${description}`);
		return;
	}
	console.log(`  ${MAUVE}${usage}${RESET}${gap}${ASH}${description}${RESET}`);
}

const COMPACT_BASIC_COMMANDS: ReadonlyArray<{ usage: string; description: string }> = [
	{ usage: "katip", description: "Etkileşimli sohbeti başlatır." },
	{ usage: "katip kurulum", description: "Model sağlayıcıları ve araştırma erişimini yapılandırır." },
	{ usage: "katip durum", description: "Geçerli kurulumun özetini gösterir." },
	{ usage: "katip tani", description: "Yapılandırma, kimlik bilgileri ve çalışma ortamını denetler." },
	{ usage: "katip model sec [model]", description: "Varsayılan onaylı araştırma modelini seçer." },
];

const COMPACT_ACADEMIC_COMMANDS: ReadonlyArray<{ usage: string; description: string }> = [
	{ usage: "katip arastir <konu>", description: "Hızlı akademik tarama yapar ve Türkçe sentez üretir." },
	{ usage: "katip literatur <konu>", description: "Kapsamlı veya sistemli literatür taraması yürütür." },
	{ usage: "katip derinarastir <konu>", description: "Çok kaynaklı, doğrulanmış derin araştırma raporu yazar." },
	{ usage: "katip ozetle <kaynak>", description: "Makale, PDF, rapor veya depoyu özetler." },
	{ usage: "katip karsilastir <konu>", description: "Kaynakları uzlaşı ve farklara göre karşılaştırır." },
	{ usage: "katip oneri <konu>", description: "Tez veya makale için yapılandırılmış araştırma önerisi hazırlar." },
	{ usage: "katip tez <konu-veya-slug>", description: "Çok bölümlü tez kurar, birleştirir ve DOCX'e hazırlar." },
	{ usage: "katip taslak <konu>", description: "Bulguları makale biçimli taslağa dönüştürür." },
	{ usage: "katip incele <belge>", description: "Araştırma belgesini eleştirip düzeltme planı çıkarır." },
	{ usage: "katip docx uret <slug>", description: "Çıktıyı KAEÜ/YÖK Tez veya DergiPark DOCX'e aktarır." },
	{ usage: "katip kaynak <alt-komut>", description: "Yerel referans kütüphanesini yönetir ve DOI doğrular." },
];

export function printHelp(appRoot: string, options: PrintHelpOptions = {}): void {
	const showAll = options.showAll === true;

	printAsciiHeader([
		"Açık kaynaklı yapay zekâ araştırma ajanı.",
		"Yeni bir makinede önce `katip kurulum` komutunu çalıştırın.",
	]);

	if (!showAll) {
		printSection("Temel");
		for (const command of COMPACT_BASIC_COMMANDS) {
			printHelpLine(command.usage, command.description);
		}

		printSection("Akademik Akışlar");
		for (const command of COMPACT_ACADEMIC_COMMANDS) {
			printHelpLine(command.usage, command.description);
		}

		printSection("Devam & Tüm Komutlar");
		printHelpLine("katip --devam <slug>", "Kesilen derinarastir veya literatur koşusunu kaldığı aşamadan sürdürür.");
		printInfo("Tüm komutlar, uzman akışları, alphaXiv ve dahili motor seçenekleri için: katip yardim --tumu");
		return;
	}

	const workflowCommands = readPromptSpecs(appRoot).filter((command) => command.topLevelCli);

	for (const section of cliCommandSections) {
		printSection(section.title);
		for (const command of section.commands) {
			printHelpLine(command.usage, command.description);
		}
	}

	printSection("Araştırma İş Akışları");
	for (const command of workflowCommands) {
		printHelpLine(formatCliWorkflowUsage(command), command.description);
	}

	printSection("Seçenekler");
	for (const flag of legacyFlags) {
		printHelpLine(flag.usage, flag.description);
	}

	printSection("Etkileşimli Oturum");
	printInfo("Oturumda /yardim komutuyla yüklü iş akışlarını, uzantı komutlarını ve paket komutlarını Türkçe açıklamalarıyla görebilirsiniz. Pi'nin kendi yerleşik komutları ve paketlerin otomatik tamamlama metinleri İngilizce kalır.");
}
