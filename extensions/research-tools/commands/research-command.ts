// `/arastirma [panel] | <liste|durum|kontrol|kanal_durum> [slug]` — model çağırmayan koşu denetimi.
//
// CLI'daki `katip arastirma durum|kontrol` ile aynı servisi çalıştırır; yeni bir
// araştırma turu veya model çağrısı başlatmaz.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { ResearchError, checkRun, readChannelReceipts, readRun, runStatus, summarizeChannelReceipts } from "../../../scripts/lib/research/index.mjs";
import { collectResearchRunItems, openResearchInspectorOverlay } from "../ui/research-inspector.js";

const USAGE = "Kullanım: /arastirma [panel] · /arastirma liste · /arastirma durum <slug> · /arastirma kontrol <slug> · /arastirma kanal_durum <slug>. Diğer alt komutlar (kanit, asama, teslim) araç veya kabuktadır.";

function formatRunStatus(status: ReturnType<typeof runStatus>): string {
	return [
		`${status.slug} · ${status.workflow}${status.mode ? ` (${status.mode})` : ""}`,
		`Durum: ${status.status} · Aşama: ${status.stage} · Sıradaki: ${status.next} · Attempt: ${status.activeAttempt} · Revizyon: ${status.revision}`,
		`Commit edilen: ${status.completed.length > 0 ? status.completed.join(", ") : "yok"}`,
		`Yayın: ${status.published ? `${status.published.digest.slice(0, 19)}… (${status.published.files.length} dosya)` : status.pendingPublication ? "tamamlanmamış yayın niyeti var" : "yok"}`,
		`Durum dosyası: ${status.paths.state}`,
	].join("\n");
}

export function registerResearchCommand(pi: ExtensionAPI): void {
	pi.registerCommand("arastirma", {
		description: "Kalıcı araştırma koşularını etkileşimli [panel] görünümünde inceler, listeler, durum/kanal makbuzlarını gösterir veya commit tutarlılığını denetler (model çağırmaz).",
		handler: async (args, ctx) => {
			const tokens = args.trim().split(/\s+/u).filter(Boolean);
			const subcommand = tokens[0];
			const slug = tokens[1];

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
