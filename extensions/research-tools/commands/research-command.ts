// `/arastirma [panel] | <liste|durum|kontrol|kanal_durum> [slug]` — model çağırmayan koşu denetimi.
//
// CLI'daki `katip arastirma durum|kontrol` ile aynı servisi çalıştırır; yeni bir
// araştırma turu veya model çağrısı başlatmaz.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { ResearchError, checkRun, readChannelReceipts, readRun, runStatus, summarizeChannelReceipts } from "../../../scripts/lib/research/index.mjs";
import { openSearchableOverlay, type OverlayPickerItem } from "../ui/overlay-picker.js";
import { collectResearchRunItems, openResearchInspectorOverlay } from "../ui/research-inspector.js";

const USAGE = "Kullanım: /arastirma [panel] · /arastirma liste · /arastirma durum <slug> · /arastirma kontrol <slug> · /arastirma kanal_durum <slug>. Diğer alt komutlar (kanit, asama, teslim) araç veya kabuktadır.";

const RESEARCH_SUBCOMMANDS = [
	{ value: "panel", label: "panel", description: "Etkileşimli araştırma koşu denetleyicisini açar" },
	{ value: "liste", label: "liste", description: "Kayıtlı araştırma koşularını listeler" },
	{ value: "durum", label: "durum", description: "Bir koşunun durumunu ve aşamalarını gösterir" },
	{ value: "kontrol", label: "kontrol", description: "Bir koşunun commit ve aşama tutarlılığını denetler" },
	{ value: "kanal_durum", label: "kanal_durum", description: "Bir koşunun kanal makbuzlarını özetler" },
] as const;

const SLUG_SUBCOMMANDS = new Set(["durum", "kontrol", "kanal_durum"]);

function listResearchRunCompletions(cwd: string): Array<{ value: string; label: string; description: string }> {
	const plansDir = join(cwd, "outputs", ".plans");
	if (!existsSync(plansDir)) return [];
	const files = readdirSync(plansDir).filter((name) => name.endsWith(".state.json")).sort();
	const items: Array<{ value: string; label: string; description: string }> = [];
	for (const file of files) {
		try {
			const state = JSON.parse(readFileSync(join(plansDir, file), "utf8")) as {
				slug?: string;
				workflow?: string;
				mode?: string | null;
				status?: string;
			};
			const slug = typeof state.slug === "string" && state.slug.trim() ? state.slug.trim() : file.replace(/\.state\.json$/u, "");
			const workflow = state.workflow ? `${state.workflow}${state.mode ? `(${state.mode})` : ""}` : "koşu";
			const status = state.status ?? "?";
			items.push({ value: slug, label: slug, description: `${workflow} · ${status}` });
		} catch {
			const slug = file.replace(/\.state\.json$/u, "");
			items.push({ value: slug, label: slug, description: "araştırma koşusu" });
		}
	}
	return items;
}

function formatRunStatus(status: ReturnType<typeof runStatus>): string {
	return [
		`${status.slug} · ${status.workflow}${status.mode ? ` (${status.mode})` : ""}`,
		`Durum: ${status.status} · Aşama: ${status.stage} · Sıradaki: ${status.next} · Attempt: ${status.activeAttempt} · Revizyon: ${status.revision}`,
		`Commit edilen: ${status.completed.length > 0 ? status.completed.join(", ") : "yok"}`,
		`Yayın: ${status.published ? `${status.published.digest.slice(0, 19)}… (${status.published.files.length} dosya)` : status.pendingPublication ? "tamamlanmamış yayın niyeti var" : "yok"}`,
		`Durum dosyası: ${status.paths.state}`,
	].join("\n");
}

export function buildResearchRunActions(
	slug: string,
	status?: Pick<ReturnType<typeof runStatus>, "workflow" | "published">,
): OverlayPickerItem<string>[] {
	const isPublished = Boolean(status?.published);
	const workflow = status?.workflow?.trim() || "arastir";
	const primaryAction: OverlayPickerItem<string> = isPublished
		? { value: `/docx ${slug}`, label: "DOCX üret", description: `/docx ${slug}`, category: "Önerilen" }
		: {
				value: `/${workflow} --devam ${slug}`,
				label: "Kaldığı yerden devam et",
				description: `/${workflow} --devam ${slug}`,
				category: "Önerilen",
			};

	return [
		primaryAction,
		{ value: `/arastirma durum ${slug}`, label: "Durumu göster", description: `/arastirma durum ${slug}`, category: "Denetim" },
		{ value: `/arastirma kontrol ${slug}`, label: "Tutarlılığı kontrol et", description: `/arastirma kontrol ${slug}`, category: "Denetim" },
		{ value: `/arastirma kanal_durum ${slug}`, label: "Kanal makbuzları", description: `/arastirma kanal_durum ${slug}`, category: "Denetim" },
	];
}

export function registerResearchCommand(pi: ExtensionAPI): void {
	pi.registerCommand("arastirma", {
		description: "Kalıcı araştırma koşularını etkileşimli [panel] görünümünde inceler, listeler, durum/kanal makbuzlarını gösterir veya commit tutarlılığını denetler (model çağırmaz).",
		getArgumentCompletions: (prefix: string) => {
			const trimmedStart = prefix.trimStart();
			if (!/\s/u.test(trimmedStart)) {
				const needle = trimmedStart.toLowerCase();
				const matches = RESEARCH_SUBCOMMANDS.filter((item) => !needle || item.value.startsWith(needle));
				return matches.length > 0 ? [...matches] : null;
			}
			const match = /^(\S+)\s+(.*)$/u.exec(trimmedStart);
			if (!match) return null;
			const sub = match[1]!.toLowerCase();
			const rest = match[2]!;
			if (!SLUG_SUBCOMMANDS.has(sub) || /\s/u.test(rest)) return null;
			const needle = rest.toLowerCase();
			const matches = listResearchRunCompletions(process.cwd()).filter((item) => !needle || item.value.toLowerCase().startsWith(needle));
			return matches.length > 0 ? matches : null;
		},
		handler: async (args, ctx) => {
			const tokens = args.trim().split(/\s+/u).filter(Boolean);
			const subcommand = tokens[0];
			let slug = tokens[1];

			if (!subcommand || subcommand === "panel") {
				if (tokens.length > 1) {
					ctx.ui.notify(`Eksik ya da fazla argüman.\n${USAGE}`, "warning");
					return;
				}
				if (typeof ctx.ui.custom !== "function") {
					ctx.ui.notify(USAGE, "info");
					return;
				}
				const items = collectResearchRunItems(ctx.cwd);
				if (items.length === 0) {
					ctx.ui.notify("Bu çalışma alanında kayıtlı araştırma koşusu yok.", "info");
					return;
				}
				const selectedSlug = await openResearchInspectorOverlay(ctx);
				if (!selectedSlug) return;
				if (ctx.mode === "tui" && typeof ctx.ui.custom === "function") {
					let status: ReturnType<typeof runStatus> | undefined;
					try {
						status = runStatus({ workspace: ctx.cwd, slug: selectedSlug });
					} catch {
						status = undefined;
					}
					const chosen = await openSearchableOverlay<string>(ctx, {
						title: `Koşu Eylemleri — ${selectedSlug}`,
						placeholder: "Eylem filtreleyin...",
						items: buildResearchRunActions(selectedSlug, status),
					});
					if (!chosen) return;
					if (typeof ctx.ui.setEditorText === "function") {
						ctx.ui.setEditorText(chosen);
						return;
					}
				}
				if (typeof ctx.ui.setEditorText === "function") {
					ctx.ui.setEditorText(`/arastirma durum ${selectedSlug}`);
					return;
				}
				try {
					ctx.ui.notify(formatRunStatus(runStatus({ workspace: ctx.cwd, slug: selectedSlug })), "info");
				} catch (error) {
					const message = error instanceof ResearchError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : String(error);
					ctx.ui.notify(message, "error");
				}
				return;
			}

			if (!["liste", "durum", "kontrol", "kanal_durum"].includes(subcommand)) {
				ctx.ui.notify(USAGE, "warning");
				return;
			}
			if (subcommand === "liste") {
				const plansDir = join(ctx.cwd, "outputs", ".plans");
				if (!existsSync(plansDir)) {
					ctx.ui.notify("Bu çalışma alanında kayıtlı araştırma koşusu yok.", "info");
					return;
				}
				const files = readdirSync(plansDir).filter((name) => name.endsWith(".state.json")).sort();
				if (files.length === 0) {
					ctx.ui.notify("Bu çalışma alanında kayıtlı araştırma koşusu yok.", "info");
					return;
				}
				const rows = files.map((file) => {
					try {
						const state = JSON.parse(readFileSync(join(plansDir, file), "utf8")) as {
							slug?: string;
							workflow?: string;
							mode?: string | null;
							status?: string;
							next?: string;
							activeAttempt?: number;
						};
						return `- ${state.slug ?? file}: ${state.workflow ?? "?"}${state.mode ? `(${state.mode})` : ""} · ${state.status ?? "?"} · sıradaki: ${state.next ?? "?"} · attempt ${state.activeAttempt ?? 1}`;
					} catch {
						return `- ${file}: okunamadı`;
					}
				});
				ctx.ui.notify(`Araştırma koşuları (${rows.length}):\n${rows.join("\n")}`, "info");
				return;
			}
			if (!slug && tokens.length === 1 && SLUG_SUBCOMMANDS.has(subcommand) && typeof ctx.ui.select === "function") {
				const items = collectResearchRunItems(ctx.cwd);
				if (items.length === 0) {
					ctx.ui.notify("Bu çalışma alanında kayıtlı araştırma koşusu yok.", "info");
					return;
				}
				const options = items.map((item) => ({
					label: `${item.slug} — ${item.workflow}${item.mode ? `(${item.mode})` : ""} · ${item.status}`,
					slug: item.slug,
				}));
				const selected = await ctx.ui.select(
					`/${subcommand} için araştırma koşusu seçin`,
					options.map((option) => option.label),
				);
				if (!selected) return;
				slug = options.find((option) => option.label === selected)?.slug ?? selected.split(" — ")[0];
			}
			if (!slug || tokens.length > 2) {
				ctx.ui.notify(`Eksik ya da fazla argüman.\n${USAGE}`, "warning");
				return;
			}

			try {
				if (subcommand === "durum") {
					const status = runStatus({ workspace: ctx.cwd, slug });
					ctx.ui.notify(formatRunStatus(status), "info");
					return;
				}
				if (subcommand === "kanal_durum") {
					const state = readRun(ctx.cwd, slug);
					const receipts = readChannelReceipts({ workspace: ctx.cwd, slug: state.slug, runId: state.runId, since: state.createdAt });
					const summary = summarizeChannelReceipts(receipts);
					ctx.ui.notify(
						`${state.slug} kanal makbuzları: ${summary.topicChannels.length} konu kanalı, ${summary.channels.length} toplam kanal, web_search=${summary.web ? "var" : "yok"} (${summary.receipts} makbuz).`,
						"info",
					);
					return;
				}
				const report = checkRun({ workspace: ctx.cwd, slug });
				if (report.ok) {
					ctx.ui.notify(`${report.slug}: commit manifesti ve aşama sırası tutarlı.`, "info");
					return;
				}
				ctx.ui.notify(`${report.slug} tutarsız:\n- ${report.problems.join("\n- ")}`, "error");
			} catch (error) {
				const message = error instanceof ResearchError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : String(error);
				ctx.ui.notify(message, "error");
			}
		},
	});
}
