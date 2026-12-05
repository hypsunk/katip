// `/arastirma [panel] | <liste|durum|kontrol|kanal_durum> [slug]` — model çağırmayan koşu denetimi.
//
// CLI'daki `katip arastirma durum|kontrol` ile aynı servisi çalıştırır; yeni bir
// araştırma turu veya model çağrısı başlatmaz.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { ResearchError, checkRun, readChannelReceipts, readRun, runStatus, summarizeChannelReceipts } from "../../../scripts/lib/research/index.mjs";
import { formatAttemptLabel, formatWebSearchLabel, labelStageTr, labelStatusTr } from "../ui/labels-tr.js";
import { sendKatipReport } from "../ui/message-renderers.js";
import { openSearchableOverlay, type OverlayPickerItem } from "../ui/overlay-picker.js";
import { canUseTuiOverlay } from "../ui/tui-guard.js";
import { collectResearchRunItems, openResearchInspectorOverlayItem, type ResearchRunInspectorItem } from "../ui/research-inspector.js";

const USAGE = "Kullanım: /arastirma [panel] · /arastirma liste · /arastirma durum <slug> · /arastirma kontrol <slug> · /arastirma kanal_durum <slug>. Diğer alt komutlar (kanit, asama, teslim) araç veya kabuktadır.";

const RESEARCH_SUBCOMMANDS = [
	{ value: "panel", label: "panel", description: "Etkileşimli araştırma koşu denetleyicisini açar" },
	{ value: "liste", label: "liste", description: "Kayıtlı araştırma koşularını listeler" },
	{ value: "durum", label: "durum", description: "Bir koşunun durumunu ve aşamalarını gösterir" },
	{ value: "kontrol", label: "kontrol", description: "Bir koşunun commit ve aşama tutarlılığını denetler" },
	{ value: "kanal_durum", label: "kanal_durum", description: "Bir koşunun kanal makbuzlarını özetler" },
] as const;

const SLUG_SUBCOMMANDS = new Set(["durum", "kontrol", "kanal_durum"]);

const RUN_COMPLETION_TTL_MS = 1_500;
let runCompletionCache: { cwd: string; at: number; items: Array<{ value: string; label: string; description: string }> } | undefined;

function listResearchRunCompletions(cwd: string): Array<{ value: string; label: string; description: string }> {
	const now = Date.now();
	if (runCompletionCache && runCompletionCache.cwd === cwd && now - runCompletionCache.at < RUN_COMPLETION_TTL_MS) {
		return [...runCompletionCache.items];
	}
	const plansDir = join(cwd, "outputs", ".plans");
	if (!existsSync(plansDir)) {
		runCompletionCache = { cwd, at: now, items: [] };
		return [];
	}
	let files: string[];
	try {
		files = readdirSync(plansDir).filter((name) => name.endsWith(".state.json")).sort();
	} catch {
		return [];
	}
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
	runCompletionCache = { cwd, at: now, items };
	return [...items];
}

function formatRunStatus(status: ReturnType<typeof runStatus>): string {
	return [
		`${status.slug} · ${status.workflow}${status.mode ? ` (${status.mode})` : ""}`,
		`Durum: ${labelStatusTr(status.status)} · Aşama: ${labelStageTr(status.stage)} · Sıradaki: ${labelStageTr(status.next)} · ${formatAttemptLabel(status.activeAttempt)} · Revizyon: ${status.revision}`,
		`Tamamlanan: ${status.completed.length > 0 ? status.completed.join(", ") : "yok"}`,
		`Yayın: ${status.published ? `${status.published.digest.slice(0, 19)}… (${status.published.files.length} dosya)` : status.pendingPublication ? "tamamlanmamış yayın niyeti var" : "yok"}`,
		`Durum dosyası: ${status.paths.state}`,
	].join("\n");
}

export function buildThesisActions(slug: string): OverlayPickerItem<string>[] {
	return [
		{ value: `/tez durum ${slug}`, label: "Tez durumunu göster", description: `/tez durum ${slug}`, category: "Tez Yönetimi" },
		{ value: `/tez birlestir ${slug} --dogrula`, label: "Tezi birleştir ve doğrula", description: `/tez birlestir ${slug} --dogrula`, category: "Tez Yönetimi" },
		{ value: `/docx ${slug} --tez`, label: "Tez DOCX üret", description: `/docx ${slug} --tez`, category: "Tez Yönetimi" },
		{ value: `/tez panel ${slug}`, label: "Tez panelini aç", description: `/tez panel ${slug}`, category: "Tez Yönetimi" },
	];
}

export function buildResearchRunActions(
	slug: string,
	status?: Pick<ReturnType<typeof runStatus>, "workflow" | "published">,
): OverlayPickerItem<string>[] {
	const isPublished = Boolean(status?.published);
	const workflow = status?.workflow?.trim() || "derinarastir";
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
	let activeCwd: string | undefined;
	if (typeof pi.on === "function") {
		const clearRunCache = () => { runCompletionCache = undefined; };
		pi.on("session_start", (_event, ctx) => {
			if (ctx?.cwd) activeCwd = ctx.cwd;
			clearRunCache();
		});
		pi.on("tool_result", clearRunCache);
		pi.on("agent_end", clearRunCache);
	}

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
			const matches = listResearchRunCompletions(activeCwd ?? process.cwd()).filter((item) => !needle || item.value.toLowerCase().startsWith(needle));
			return matches.length > 0 ? matches : null;
		},
		handler: async (args, ctx) => {
			if (ctx?.cwd) activeCwd = ctx.cwd;
			const tokens = args.trim().split(/\s+/u).filter(Boolean);
			const subcommand = tokens[0];
			let slug: string | undefined = tokens[1];

			if (!subcommand || subcommand === "panel") {
				if (tokens.length > 1) {
					ctx.ui.notify(`Eksik ya da fazla argüman.\n${USAGE}`, "warning");
					return;
				}
				const items = collectResearchRunItems(ctx.cwd);
				if (items.length === 0) {
					ctx.ui.notify("Bu çalışma alanında kayıtlı araştırma koşusu yok.", "info");
					return;
				}
				if (!canUseTuiOverlay(ctx)) {
					if (ctx.hasUI !== false && typeof ctx.ui.select === "function") {
						const options = items.map((item) => ({
							item,
							label: item.kind === "thesis"
								? `${item.slug} [tez] — ${item.thesisTitle ?? item.slug}`
								: `${item.slug} — ${item.workflow}${item.mode ? `(${item.mode})` : ""} · ${labelStatusTr(item.status)} · ${labelStageTr(item.stage)}`,
						}));
						const selected = await ctx.ui.select(
							`Araştırma Koşuları (${items.length})`,
							options.map((o) => o.label),
						);
						if (!selected) return;
						const matched = options.find((o) => o.label === selected)?.item;
						if (!matched) return;
						const cmd = matched.kind === "thesis" ? `/tez durum ${matched.slug}` : `/arastirma durum ${matched.slug}`;
						if (typeof ctx.ui.setEditorText === "function") {
							ctx.ui.setEditorText(cmd);
							ctx.ui.notify(`${cmd} düzenleyiciye yerleştirildi.`, "info");
							return;
						}
						if (matched.kind !== "thesis") {
							try {
								sendKatipReport(pi, ctx, { title: `Koşu Durumu: ${matched.slug}`, content: formatRunStatus(runStatus({ workspace: ctx.cwd, slug: matched.slug })), forceCard: true });
							} catch (error) {
								const message = error instanceof ResearchError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : String(error);
								ctx.ui.notify(message, "error");
							}
						}
						return;
					}
					const rows = items.map((item) =>
						item.kind === "thesis"
							? `- ${item.slug} [tez]: ${item.thesisTitle ?? item.slug}`
							: `- ${item.slug}: ${item.workflow}${item.mode ? `(${item.mode})` : ""} · ${labelStatusTr(item.status)} · ${labelStageTr(item.stage)}`,
					);
					sendKatipReport(pi, ctx, {
						title: "Araştırma Koşuları",
						count: rows.length,
						lines: [...rows, "", USAGE],
						forceCard: true,
					});
					return;
				}
				const rawPicked = await openResearchInspectorOverlayItem(ctx, items);
				if (!rawPicked) return;
				const picked = typeof rawPicked === "string" ? { kind: "run" as const, slug: rawPicked } : rawPicked;
				if (picked.quickAction) {
					const quickCmd = picked.kind === "thesis"
						? picked.quickAction === "docx"
							? `/docx ${picked.slug} --tez`
							: picked.quickAction === "resume"
								? `/tez birlestir ${picked.slug} --dogrula`
								: `/tez durum ${picked.slug}`
						: picked.quickAction === "docx"
							? `/docx ${picked.slug}`
							: picked.quickAction === "check"
								? `/arastirma kontrol ${picked.slug}`
								: picked.quickAction === "status"
									? `/arastirma durum ${picked.slug}`
									: `/${(() => { try { return runStatus({ workspace: ctx.cwd, slug: picked.slug }).workflow; } catch { return "derinarastir"; } })()} --devam ${picked.slug}`;
					ctx.ui.setEditorText?.(quickCmd);
					return;
				}
				if (picked.kind === "thesis") {
					const chosen = await openSearchableOverlay<string>(ctx, {
						title: `Tez Eylemleri — ${picked.slug}`,
						placeholder: "Tez eylemi filtreleyin...",
						items: buildThesisActions(picked.slug),
					});
					if (chosen) ctx.ui.setEditorText?.(chosen);
					return;
				}
				if (canUseTuiOverlay(ctx)) {
					let status: ReturnType<typeof runStatus> | undefined;
					try {
						status = runStatus({ workspace: ctx.cwd, slug: picked.slug });
					} catch {
						status = undefined;
					}
					const chosen = await openSearchableOverlay<string>(ctx, {
						title: `Koşu Eylemleri — ${picked.slug}`,
						placeholder: "Eylem filtreleyin...",
						items: buildResearchRunActions(picked.slug, status),
					});
					if (!chosen) return;
					if (typeof ctx.ui.setEditorText === "function") {
						ctx.ui.setEditorText(chosen);
						return;
					}
				}
				if (typeof ctx.ui.setEditorText === "function") {
					ctx.ui.setEditorText(`/arastirma durum ${picked.slug}`);
					return;
				}
				try {
					sendKatipReport(pi, ctx, { title: `Koşu Durumu: ${picked.slug}`, content: formatRunStatus(runStatus({ workspace: ctx.cwd, slug: picked.slug })), forceCard: true });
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
						return `- ${state.slug ?? file}: ${state.workflow ?? "?"}${state.mode ? `(${state.mode})` : ""} · ${labelStatusTr(state.status)} · sıradaki: ${labelStageTr(state.next)} · ${formatAttemptLabel(state.activeAttempt ?? 1)}`;
					} catch {
						return `- ${file}: okunamadı`;
					}
				});
				sendKatipReport(pi, ctx, { title: "Araştırma Koşuları", count: rows.length, lines: rows, forceCard: true });
				return;
			}
			if (!slug && tokens.length === 1 && SLUG_SUBCOMMANDS.has(subcommand)) {
				const runItems = collectResearchRunItems(ctx.cwd).filter((item: ResearchRunInspectorItem) => item.kind !== "thesis");
				if (runItems.length === 0) {
					ctx.ui.notify("Bu çalışma alanında kayıtlı araştırma koşusu yok.", "info");
					return;
				}
				if (canUseTuiOverlay(ctx)) {
					slug = await openSearchableOverlay<string>(ctx, {
						title: `/arastirma ${subcommand} — Koşu Seçin`,
						placeholder: "Slug veya durum filtrele...",
						items: runItems.map((item) => ({
							value: item.slug,
							label: item.slug,
							description: `${item.workflow}${item.mode ? `(${item.mode})` : ""} · ${labelStatusTr(item.status)} · ${labelStageTr(item.stage)}`,
							badge: labelStatusTr(item.status),
							category: "Araştırma Koşuları",
						})),
					});
					if (!slug) return;
				} else if (typeof ctx.ui.select === "function") {
					const options = runItems.map((item) => ({
						label: `${item.slug} — ${item.workflow}${item.mode ? `(${item.mode})` : ""} · ${labelStatusTr(item.status)}`,
						slug: item.slug,
					}));
					const selected = await ctx.ui.select(`/arastirma ${subcommand} için araştırma koşusu seçin`, options.map((o) => o.label));
					if (!selected) return;
					slug = options.find((o) => o.label === selected)?.slug ?? selected.split(" — ")[0];
				}
			}
			if (!slug || tokens.length > 2) {
				ctx.ui.notify(`Eksik ya da fazla argüman.\n${USAGE}`, "warning");
				return;
			}

			try {
				if (subcommand === "durum") {
					const status = runStatus({ workspace: ctx.cwd, slug });
					sendKatipReport(pi, ctx, {
						title: `Koşu Durumu: ${status.slug}`,
						badge: labelStatusTr(status.status),
						content: formatRunStatus(status),
						forceCard: true,
					});
					return;
				}
				if (subcommand === "kanal_durum") {
					const state = readRun(ctx.cwd, slug);
					const receipts = readChannelReceipts({ workspace: ctx.cwd, slug: state.slug, runId: state.runId, since: state.createdAt });
					const summary = summarizeChannelReceipts(receipts) as ReturnType<typeof summarizeChannelReceipts> & { blockedChannels?: string[] };
					const blocked = Array.isArray(summary.blockedChannels) ? summary.blockedChannels : [];
					const lines = [
						`${state.slug} kanal makbuzları: ${summary.topicChannels.length} konu kanalı, ${summary.channels.length} toplam kanal, ${formatWebSearchLabel(summary.web)} (${summary.receipts} makbuz).`,
						...(summary.erroredChannels.length > 0 ? [`Hatalı kanallar (${summary.erroredChannels.length}): ${summary.erroredChannels.join(", ")}`] : []),
						...(blocked.length > 0 ? [`Engelli kanallar (${blocked.length}): ${blocked.join(", ")}`] : []),
					];
					sendKatipReport(pi, ctx, {
						title: `Kanal Makbuzları: ${state.slug}`,
						count: summary.receipts,
						severity: summary.erroredChannels.length > 0 ? "warning" : "info",
						lines,
						forceCard: true,
					});
					return;
				}
				const report = checkRun({ workspace: ctx.cwd, slug });
				if (report.ok) {
					sendKatipReport(pi, ctx, {
						title: `Koşu Kontrolü: ${report.slug}`,
						badge: "temiz",
						severity: "success",
						lines: [`${report.slug}: commit manifesti ve aşama sırası tutarlı.`],
						forceCard: true,
					});
					return;
				}
				sendKatipReport(pi, ctx, {
					title: `Koşu Kontrolü: ${report.slug}`,
					badge: `${report.problems.length} sorun`,
					severity: "error",
					lines: report.problems.map((p) => `- ${p}`),
					forceCard: true,
				});
			} catch (error) {
				const message = error instanceof ResearchError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : String(error);
				ctx.ui.notify(message, "error");
			}
		},
	});
}
