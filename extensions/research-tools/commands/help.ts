import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	extensionCommandSpecs,
	formatSlashUsage,
	getExtensionCommandSpec,
	livePackageCommandGroups,
	readPromptSpecs,
} from "../../../metadata/commands.mjs";
import { APP_ROOT } from "../shared.js";
import { hiddenCommandNames } from "../ui/command-filter.js";
import { openSearchableOverlay } from "../ui/overlay-picker.js";

export type HelpCommand = { usage: string; description: string };
export type HelpSection = { title: string; commands: HelpCommand[] };

const PREFERRED_SECTION_ORDER = [
	"Araştırma İş Akışları",
	"Araştırma Motoru",
	"DOCX Dışa Aktarma",
	"Proje ve Oturum",
	"Kaynak Araması",
	"Ajanlar ve Görev Devri",
	"Yüklü Paket Komutları",
	"Web ve Kaynak Erişimi",
	"Belge Erişimi",
];

// Pi itself renders the autocomplete descriptions of package commands in the
// package's language. KATIP's own help is Turkish, so it carries a Turkish
// description for every command it ships.
const PACKAGE_COMMAND_DESCRIPTIONS: Record<string, string> = {
	subagents: "Alt ajanların bilgilerini inceler; model, düşünme ve istem ayarlarını yönetir.",
	run: "Bir alt ajanı iş akışı betiğiyle çalıştırır; --bg ve --fork seçeneklerini destekler.",
	"prompt-workflow": "Bir istem şablonunu yerel alt ajanlar üzerinden çalıştırır.",
	"subagents-fleet": "Çalışan alt ajanların canlı denetleyicisini açar.",
	"subagents-guide": "Paketle gelen alt ajan kılavuzundan bir konu gösterir.",
	"subagents-models": "Keşfedilen alt ajanların model eşlemelerini gösterir.",
	"subagents-profiles": "Kaydedilmiş alt ajan profillerini listeler.",
	"subagents-load-profile": "Bir alt ajan profilini ayarlara yükler.",
	"subagents-generate-profiles": "Bir sağlayıcı için kota ve kalite alt ajan profilleri üretir.",
	"subagents-check-profile": "Kaydedilmiş bir profilin hâlâ kullanılabilir modelleri gösterip göstermediğini denetler.",
	"subagents-refresh-provider-models": "Bir sağlayıcının önbelleğe alınmış model kataloğunu yeniler.",
	"subagents-refine": "Bir alt ajan için proje içi, sınırlı bir iyileştirme katmanı üretir.",
	"subagents-detach": "Ön planda çalışan tek alt ajanı sonlandırmadan ayırır.",
	"subagents-stop": "Bu oturumdaki eşzamansız bir alt ajan çalıştırmasını veya tek bir alt sürecini durdurur.",
	"subagents-steer": "Çalışan eşzamansız bir alt ajana mesaj göndererek yönlendirir.",
	"subagent-cost": "Bu oturumda ana ajanın ve alt ajanların maliyetini gösterir.",
	"subagents-doctor": "Alt ajan tanılama bilgilerini gösterir.",
	"subagents-watchdog": "Varsayılan olarak kapalı olan alt ajan gözcüsünü gösterir veya açar.",
	"subagents-inspect-rpc": "Barındırma köprüsü: eşzamansız bir alt süreç denetleme isteğini yanıtlar.",
	council: "Sınırlı, yönetici aracılı bir danışma kurulu çalıştırır ve karar notu yazar.",
	"parallel-research": "Birden çok alt ajanla paralel araştırma yürütür.",
	"parallel-review": "Birden çok alt ajanla paralel inceleme yürütür.",
	"parallel-cleanup": "Paralel temizlik incelemesi yürütür.",
	"review-loop": "Temiz sonuç alınana kadar inceleme ve düzeltme döngüsü çalıştırır.",
	"gather-context-and-clarify": "Alt ajanlarla bağlam toplar, ardından açıklayıcı sorular sorar.",
	search: "Kaydedilmiş web arama sonuçlarını gösterir.",
	websearch: "Web arama sonuçlarını inceleme arayüzünü açar.",
	curator: "Arama sonuçlarını inceleme iş akışını açar, kapatır veya yapılandırır.",
	"google-account": "Gemini Web için etkin Google hesabını gösterir.",
	"docparser:doctor": "Belge ayrıştırma bağımlılıklarını denetler ve eksikleri kurmayı dener.",
	hotkeys: "Tüm klavye kısayollarını gösterir.",
	new: "Yeni bir oturum başlatır.",
	quit: "Pi oturumunu kapatır.",
	exit: "Pi oturumunu kapatır.",
};

export function buildHelpSections(pi: ExtensionAPI): HelpSection[] {
	const liveCommands = new Map(pi.getCommands().map((command) => [command.name, command]));
	const hidden = hiddenCommandNames();
	const promptSpecs = readPromptSpecs(APP_ROOT);
	const sections = new Map<string, HelpCommand[]>();

	for (const command of promptSpecs.filter((entry) => entry.section !== "Dahili")) {
		const live = liveCommands.get(command.name);
		if (!live || hidden.has(command.name)) continue;
		const items = sections.get(command.section) ?? [];
		items.push({
			usage: formatSlashUsage(command),
			description: live.description ?? command.description,
		});
		sections.set(command.section, items);
	}

	for (const command of extensionCommandSpecs.filter((entry) => entry.publicDocs)) {
		const live = liveCommands.get(command.name);
		if (!live || hidden.has(command.name)) continue;
		const items = sections.get(command.section) ?? [];
		items.push({
			usage: formatSlashUsage(command),
			description: live.description ?? command.description,
		});
		sections.set(command.section, items);
	}

	const ownedNames = new Set([
		...promptSpecs.filter((entry) => entry.section !== "Dahili").map((entry) => entry.name),
		...extensionCommandSpecs.filter((entry) => entry.publicDocs).map((entry) => entry.name),
	]);

	for (const group of livePackageCommandGroups) {
		const commands: HelpCommand[] = [];
		for (const spec of group.commands) {
			const command = liveCommands.get(spec.name);
			if (!command || ownedNames.has(command.name) || hidden.has(spec.name)) continue;
			commands.push({
				usage: spec.usage,
				description: PACKAGE_COMMAND_DESCRIPTIONS[command.name] ?? command.description ?? "",
			});
		}

		if (commands.length > 0) {
			sections.set(group.title, commands);
		}
	}

	const preferredSet = new Set(PREFERRED_SECTION_ORDER);
	const orderedTitles = [
		...PREFERRED_SECTION_ORDER,
		...[...sections.keys()].filter((title) => !preferredSet.has(title)),
	];

	return orderedTitles
		.map((title) => ({ title, commands: sections.get(title) ?? [] }))
		.filter((section) => section.commands.length > 0);
}

export function toEditableCommandPrefix(usage: string): string {
	const trimmed = usage.trim();
	if (!trimmed) return "";
	const placeholderIndex = trimmed.search(/\s+(?:<|\[|\.\.\.)/u);
	if (placeholderIndex === -1) {
		return trimmed;
	}
	return `${trimmed.slice(0, placeholderIndex).trimEnd()} `;
}

export function registerHelpCommand(pi: ExtensionAPI): void {
	pi.registerCommand("yardim", {
		description:
			getExtensionCommandSpec("yardim")?.description ??
			"KATIP komutlarını gruplar halinde gösterir ve seçilen komutu düzenleyiciye yerleştirir.",
		handler: async (_args, ctx) => {
			const sections = buildHelpSections(pi);
			let usage: string | undefined;

			if (ctx.mode === "tui" && typeof ctx.ui.custom === "function") {
				const overlayItems = sections.flatMap((section) =>
					section.commands.map((cmd) => ({
						value: cmd.usage,
						label: cmd.usage,
						description: cmd.description,
						category: section.title,
					})),
				);
				usage = await openSearchableOverlay(ctx, {
					title: "KATIP Yardım",
					items: overlayItems,
					placeholder: "Komut veya açıklama ara (ör. arastir, cikti)...",
				});
			} else {
				const items = sections.flatMap((section) => [
					`--- ${section.title} ---`,
					...section.commands.map((cmd) => `${cmd.usage} — ${cmd.description}`),
				]);

				const selected = await ctx.ui.select("KATIP Yardım", items);
				if (!selected || selected.startsWith("---")) return;
				usage = selected.split(" — ")[0];
			}

			if (!usage) return;
			const editorText = toEditableCommandPrefix(usage);
			ctx.ui.setEditorText(editorText);
			ctx.ui.notify(`${editorText.trim()} düzenleyiciye yerleştirildi.`, "info");
		},
	});
}
