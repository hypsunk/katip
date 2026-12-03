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
import { sendKatipReport } from "../ui/message-renderers.js";
import { openSearchableOverlay } from "../ui/overlay-picker.js";

const KATIP_SHORTCUTS_TR: ReadonlyArray<{ key: string; description: string; category: string }> = [
	{ key: "Enter", description: "İstemi gönderir veya seçimi onaylar", category: "Düzenleyici" },
	{ key: "Alt+Enter / Ctrl+J", description: "Düzenleyicide yeni satır ekler", category: "Düzenleyici" },
	{ key: "Shift+Enter", description: "Ajan çalışırken takip mesajını sıraya alır", category: "Düzenleyici" },
	{ key: "Esc", description: "Çalışan işlemi durdurur veya açılır pencereyi kapatır", category: "Düzenleyici" },
	{ key: "Tab", description: "Komut, kip, bayrak veya dosya adını tamamlar", category: "Düzenleyici" },
	{ key: "Ctrl+O", description: "Araç ve rapor kartlarını açar / daraltır", category: "Görünüm" },
	{ key: "Ctrl+T", description: "Modelin düşünme sürecini gösterir / gizler", category: "Görünüm" },
	{ key: "Alt+1..5", description: "Sonraki Adımlar çubuğundan ilgili adımı seçer", category: "Hızlı Erişim" },
	{ key: "Alt+H", description: "/yardim komut rehberini düzenleyiciye yerleştirir", category: "Hızlı Erişim" },
	{ key: "Alt+O", description: "/ciktilar eylem merkezini düzenleyiciye yerleştirir", category: "Hızlı Erişim" },
	{ key: "Alt+R", description: "/arastirma denetçi panelini düzenleyiciye yerleştirir", category: "Hızlı Erişim" },
	{ key: "Alt+K", description: "/kaynak kütüphanesini düzenleyiciye yerleştirir", category: "Hızlı Erişim" },
];

export type HelpCommand = { usage: string; description: string };
export type HelpSection = { title: string; commands: HelpCommand[] };
export type BuildHelpSectionsOptions = { includeHidden?: boolean };

const PREFERRED_SECTION_ORDER = [
	"Araştırma İş Akışları",
	"Araştırma Motoru",
	"Kaynak ve Tez Yönetimi",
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

export function buildHelpSections(
	pi: ExtensionAPI,
	options: BuildHelpSectionsOptions = {},
): HelpSection[] {
	const liveCommands = new Map(pi.getCommands().map((command) => [command.name, command]));
	const hidden = options.includeHidden ? new Set<string>() : hiddenCommandNames();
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

function wantsAllHelpCommands(args: unknown): boolean {
	const raw =
		typeof args === "string"
			? args
			: Array.isArray(args)
				? args.filter((part): part is string => typeof part === "string").join(" ")
				: "";
	const tokens = raw.trim().toLowerCase().split(/\s+/).filter(Boolean);
	return tokens.includes("--tumu") || tokens.includes("tumu");
}

export function registerHelpCommand(pi: ExtensionAPI): void {
	pi.registerCommand("yardim", {
		description:
			getExtensionCommandSpec("yardim")?.description ??
			"KATIP komutlarını gruplar halinde gösterir ve seçilen komutu düzenleyiciye yerleştirir.",
		getArgumentCompletions: (prefix: string) => {
			const normalized = prefix.trim().toLowerCase();
			const options = [
				{
					value: "--tumu",
					label: "--tumu",
					description: "Gizlenen KATIP ve paket komutlarını da gösterir",
				},
			];
			return normalized ? options.filter((item) => item.value.includes(normalized)) : options;
		},
		handler: async (args, ctx) => {
			const includeHidden = wantsAllHelpCommands(args);
			const rawTokens = (Array.isArray(args) ? args.join(" ") : typeof args === "string" ? args : "")
				.trim()
				.split(/\s+/u)
				.filter(Boolean);
			const queryTokens = rawTokens.filter((token) => !/^(--tumu|--tümü|--all|tumu|tümü|all)$/iu.test(token));
			const queryText = queryTokens.join(" ").trim();
			const needle = queryText.replace(/^\/+/u, "").toLocaleLowerCase("tr-TR");
			const allSections = buildHelpSections(pi, { includeHidden });
			const sections = needle
				? allSections
					.map((section) => ({
						...section,
						commands: section.commands.filter((cmd) => {
							const u = cmd.usage.toLocaleLowerCase("tr-TR");
							const d = cmd.description.toLocaleLowerCase("tr-TR");
							return u.includes(needle) || d.includes(needle);
						}),
					}))
					.filter((section) => section.commands.length > 0)
				: allSections;
			if (needle && sections.length === 0) {
				ctx.ui.notify(
					`"${queryText}" ile eşleşen komut bulunamadı. Tüm komutlar için /yardim veya /yardim --tumu kullanın.`,
					"warning",
				);
				return;
			}
			const baseTitle = includeHidden ? "KATIP Yardım (Tümü)" : "KATIP Yardım";
			const title = queryText ? `${baseTitle} · "${queryText}"` : baseTitle;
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
					title,
					items: overlayItems,
					placeholder: "Komut veya açıklama ara (ör. arastir, cikti)...",
				});
			} else {
				const items = sections.flatMap((section) =>
					section.commands.map((cmd) => `${cmd.usage} — ${cmd.description} [${section.title}]`),
				);

				const selected = await ctx.ui.select(title, items);
				if (!selected) return;
				usage = selected.split(" — ")[0];
			}

			if (!usage) return;
			const editorText = toEditableCommandPrefix(usage);
			ctx.ui.setEditorText(editorText);
			ctx.ui.notify(`${editorText.trim()} düzenleyiciye yerleştirildi.`, "info");
		},
	});

	pi.registerCommand("kisayollar", {
		description: "KATIP klavye kısayollarını Türkçe olarak listeler.",
		handler: async (_args, ctx) => {
			if (ctx.mode === "tui" && typeof ctx.ui.custom === "function") {
				await openSearchableOverlay(ctx, {
					title: "KATIP Klavye Kısayolları",
					placeholder: "Kısayol veya işlem ara...",
					items: KATIP_SHORTCUTS_TR.map((s) => ({
						value: s.key,
						label: s.key,
						description: s.description,
						category: s.category,
					})),
				});
				return;
			}
			sendKatipReport(pi, ctx, {
				title: "KATIP Klavye Kısayolları",
				lines: KATIP_SHORTCUTS_TR.map((s) => `- ${s.key}: ${s.description}`),
				forceCard: true,
			});
		},
	});

	if (typeof pi.registerShortcut === "function") {
		const quickShortcuts: Array<{ key: "alt+h" | "alt+o" | "alt+r" | "alt+k"; command: string; desc: string }> = [
			{ key: "alt+h", command: "/yardim", desc: "KATIP komut yardımını açar" },
			{ key: "alt+o", command: "/ciktilar", desc: "Araştırma çıktılarını açar" },
			{ key: "alt+r", command: "/arastirma", desc: "Araştırma denetçi panelini açar" },
			{ key: "alt+k", command: "/kaynak", desc: "Kaynak kütüphanesi menüsünü açar" },
		];
		for (const sc of quickShortcuts) {
			pi.registerShortcut(sc.key, {
				description: sc.desc,
				handler: (ctx) => {
					ctx.ui?.setEditorText?.(sc.command);
					ctx.ui?.notify?.(`${sc.command} düzenleyiciye yerleştirildi (Enter ile açın).`, "info");
				},
			});
		}
	}
}
