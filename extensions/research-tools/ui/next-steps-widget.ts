import { existsSync } from "node:fs";
import { join } from "node:path";

import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, type TuiMouseEvent, type TuiMouseEventResult, visibleWidth } from "@earendil-works/pi-tui";

import { reapplyBgAfterResets } from "./assistant-card.js";
import { openSearchableOverlay } from "./overlay-picker.js";
import { canUseTuiOverlay } from "./tui-guard.js";

export const NEXT_STEPS_WIDGET_KEY = "katip-next-steps";

export interface NextStepAction {
	key: string;
	label: string;
	description: string;
	command: string;
}

export interface NextStepsState {
	title: string;
	slug?: string;
	actions: NextStepAction[];
}

export type WorkflowOutcome =
	| { kind: "hizli_yayinla"; slug: string }
	| { kind: "teslim"; slug: string; hasDocx: boolean }
	| { kind: "belge_uret"; slug: string; docKind: string; outputPath?: string }
	| { kind: "deney_kaydet"; slug?: string; ledgerPath?: string }
	| { kind: "tez_baslat"; slug: string }
	| { kind: "tez_birlestir"; slug: string }
	| { kind: "scrape"; slug: string; savedToLibrary?: boolean }
	| { kind: "docx"; slug?: string }
	| { kind: "fix_issues"; slug?: string; summary: string; command: string };

type PublishHandler = (ctx: ExtensionContext, outcome: WorkflowOutcome) => void;
const NEXT_STEPS_PUBLISHER_SYMBOL = Symbol.for("katip.nextStepsPublisher");
type GlobalWithNextStepsPublisher = typeof globalThis & {
	[NEXT_STEPS_PUBLISHER_SYMBOL]?: PublishHandler;
};

function getGlobalPublisher(): PublishHandler | undefined {
	return (globalThis as GlobalWithNextStepsPublisher)[NEXT_STEPS_PUBLISHER_SYMBOL];
}

function setGlobalPublisher(handler: PublishHandler | undefined): void {
	(globalThis as GlobalWithNextStepsPublisher)[NEXT_STEPS_PUBLISHER_SYMBOL] = handler;
}

export function publishNextSteps(ctx: ExtensionContext, outcome: WorkflowOutcome): void {
	getGlobalPublisher()?.(ctx, outcome);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function cleanStr(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function outcomePriority(kind: WorkflowOutcome["kind"]): number {
	switch (kind) {
		case "fix_issues":
			return 4;
		case "teslim":
		case "hizli_yayinla":
		case "tez_birlestir":
			return 3;
		case "belge_uret":
		case "deney_kaydet":
		case "tez_baslat":
		case "scrape":
			return 2;
		case "docx":
			return 1;
	}
}

export function extractWorkflowOutcomeFromToolResult(event: {
	toolName?: string;
	input?: unknown;
	details?: unknown;
	isError?: boolean;
}): WorkflowOutcome | undefined {
	if (event.isError) return undefined;
	const toolName = cleanStr(event.toolName);
	if (!toolName) return undefined;
	const input = asRecord(event.input);
	const details = asRecord(event.details);
	if (details && cleanStr(details.error)) return undefined;

	if (toolName === "katip_arastirma") {
		const islem = cleanStr(input?.islem) ?? cleanStr(details?.islem);
		const slug = cleanStr(details?.slug) ?? cleanStr(input?.slug);
		if (islem === "deney_kaydet") {
			const entry = asRecord(details?.entry);
			const derivedSlug = slug ?? cleanStr(entry?.slug);
			const ledgerPath = cleanStr(details?.ledgerPath) ?? cleanStr(input?.ledgerPath);
			return {
				kind: "deney_kaydet",
				...(derivedSlug ? { slug: derivedSlug } : {}),
				...(ledgerPath ? { ledgerPath } : {}),
			};
		}
		if (!slug) return undefined;
		if (islem === "hizli_yayinla") return { kind: "hizli_yayinla", slug };
		if (islem === "teslim") {
			const docxWritten = Array.isArray(details?.docxWritten) ? details.docxWritten : [];
			return { kind: "teslim", slug, hasDocx: docxWritten.length > 0 };
		}
		if (islem === "belge_uret") {
			const docKind = cleanStr(details?.docKind) ?? cleanStr(input?.docKind);
			if (!docKind) return undefined;
			return { kind: "belge_uret", slug, docKind, outputPath: cleanStr(details?.outputPath) };
		}
		return undefined;
	}

	if (toolName === "katip_tez") {
		const islem = cleanStr(input?.islem) ?? cleanStr(details?.islem);
		const slug = cleanStr(details?.slug) ?? cleanStr(input?.slug);
		if (!slug) return undefined;
		if (islem === "baslat") return { kind: "tez_baslat", slug };
		if (islem === "birlestir") return { kind: "tez_birlestir", slug };
		return undefined;
	}

	if (toolName === "katip_kaynak_tara") {
		const slug = cleanStr(details?.slug) ?? cleanStr(input?.slug);
		if (!slug) return undefined;
		return input?.saveToLibrary === false ? { kind: "scrape", slug, savedToLibrary: false } : { kind: "scrape", slug };
	}

	if (toolName === "katip_docx_kaeu" || toolName === "katip_docx_yok_tez" || toolName === "katip_docx_dergipark") {
		const slug = cleanStr(details?.slug) ?? cleanStr(input?.slug);
		return { kind: "docx", ...(slug ? { slug } : {}) };
	}

	return undefined;
}

function numbered(items: Array<Omit<NextStepAction, "key">>): NextStepAction[] {
	return items.slice(0, 5).map((item, idx) => ({ key: String(idx + 1), ...item }));
}

export function buildNextStepActions(outcome: WorkflowOutcome, cwd?: string): NextStepsState {
	const hasThesis = (slug: string): boolean =>
		Boolean(cwd && existsSync(join(cwd, "outputs", ".tez", slug, "tez.json")));
	const thesisStep = (slug: string, seedFlag?: string): Omit<NextStepAction, "key"> =>
		hasThesis(slug)
			? { label: "Tez durumu", description: "Mevcut tez çalışma alanının bölüm durumunu açar", command: `/tez durum ${slug}` }
			: { label: "Tez başlat", description: "Bu çıktıdan çok bölümlü tez çalışma alanı kurar", command: `/tez baslat ${slug}${seedFlag ? ` ${seedFlag}` : ""}` };

	switch (outcome.kind) {
		case "fix_issues":
			return {
				title: outcome.slug ? `SORUN ÇÖZÜMÜ · ${outcome.slug}` : "SORUN ÇÖZÜMÜ",
				...(outcome.slug ? { slug: outcome.slug } : {}),
				actions: numbered([
					{ label: "Bulunan sorunları düzelt", description: outcome.summary, command: outcome.command },
					{ label: "Kaynakları doğrula", description: "Kütüphanedeki tüm DOI ve bütünlük bulgularını yeniden kontrol eder", command: "/kaynak dogrula" },
					{ label: "Çıktıları incele", description: "İlgili belge ve rapor dosyalarını açar", command: "/ciktilar" },
				]),
			};
		case "hizli_yayinla":
			return {
				title: `SONRAKİ ADIMLAR · ${outcome.slug}`,
				slug: outcome.slug,
				actions: numbered([
					{ label: "Word (DOCX) üret", description: "Raporu KAEÜ/YÖK/DergiPark Word belgesine dönüştürür", command: `/docx ${outcome.slug}` },
					{ label: "Derin araştırma", description: "Aynı envanteri koruyup paralel ajanlarla derinleştirir", command: `/derinarastir ${outcome.slug}` },
					{ label: "Sistematik derleme", description: "Aynı envanteri PRISMA/sistematik derlemeye taşır", command: `/literatur ${outcome.slug}` },
					{ label: "Makale taslağı", description: "Hızlı tarama bulgularını akademik makale taslağına döker", command: `/taslak ${outcome.slug}` },
				]),
			};
		case "teslim": {
			const list: Array<Omit<NextStepAction, "key">> = [];
			if (!outcome.hasDocx) {
				list.push({ label: "Word (DOCX) üret", description: "Yayınlanan raporu KAEÜ/YÖK/DergiPark Word dosyasına çevirir", command: `/docx ${outcome.slug}` });
			}
			list.push(
				{ label: "Makale taslağı", description: "Doğrulanmış literatür bulgularından dergi makalesi taslağı yazar", command: `/taslak ${outcome.slug}` },
				thesisStep(outcome.slug, `--literatur ${outcome.slug}`),
				{ label: "Çıktıları incele", description: "Rapor, kaynak kökeni ve DOCX dosyalarını açar", command: "/ciktilar" },
			);
			return { title: `SONRAKİ ADIMLAR · ${outcome.slug}`, slug: outcome.slug, actions: numbered(list) };
		}
		case "deney_kaydet": {
			const s = outcome.slug;
			const ledgerNote = outcome.ledgerPath ? ` (${outcome.ledgerPath})` : "";
			return {
				title: s ? `SONRAKİ ADIMLAR · ${s}` : "SONRAKİ ADIMLAR · deney",
				...(s ? { slug: s } : {}),
				actions: numbered([
					{
						label: "Makale taslağı",
						description: `Deney bulgularını ve ölçütleri akademik taslağa aktarır${ledgerNote}`,
						command: s ? `/taslak ${s}` : "/taslak ",
					},
					{
						label: "Oturum günlüğü",
						description: "Deney yinelemelerini ve sonraki adımları notes/ altına kaydeder",
						command: s ? `/gunluk ${s}` : "/gunluk",
					},
					{
						label: "Çıktıları incele",
						description: "Deney günlüklerini ve üretilen çıktı dosyalarını açar",
						command: "/ciktilar",
					},
				]),
			};
		}
		case "belge_uret": {
			const s = outcome.slug;
			const docxCmd = outcome.outputPath ? `/docx --rapor ${outcome.outputPath}` : `/docx ${s}`;
			const byKind: Record<string, Array<Omit<NextStepAction, "key">>> = {
				oneri: [
					thesisStep(s, `--oneri ${s}`),
					{ label: "Literatür tara", description: "Öneri konusundaki kanıt tabanını sistematik inceler", command: `/literatur ${s}` },
					{ label: "Word (DOCX) üret", description: "Tez önerisini Word belgesi olarak dışa aktarır", command: docxCmd },
				],
				taslak: [
					{ label: "Hakem incelemesi", description: "Olası hakem itirazlarını ve zayıf noktaları çıkarır", command: `/incele ${outcome.outputPath ?? `papers/${s}.md`}` },
					{ label: "Word (DOCX) üret", description: "Makale taslağını DergiPark/KAEÜ Word biçimine çevirir", command: docxCmd },
					{ label: "Kaynakları doğrula", description: "Taslaktaki DOI ve atıf bütünlüğünü denetler", command: "/kaynak dogrula" },
				],
				incele: [
					{ label: "Taslağı revize et", description: "İnceleme bulgularına göre makale taslağını günceller", command: `/taslak ${s}` },
					thesisStep(s),
					{ label: "Çıktıları incele", description: "İnceleme raporunu ve ilgili taslak dosyalarını listeler", command: "/ciktilar" },
				],
				ozet: [
					{ label: "Karşılaştır", description: "Özetlenen kaynakları uzlaşı ve güven matrisinde kıyaslar", command: `/karsilastir ${s}` },
					{ label: "Makale taslağı", description: "Özetlenen kanıtları akademik metin taslağına aktarır", command: `/taslak ${s}` },
					{ label: "Kaynakları doğrula", description: "Kütüphaneye eklenen kaynağın DOI bütünlüğünü denetler", command: "/kaynak dogrula" },
				],
				karsilastir: [
					{ label: "Makale taslağı", description: "Karşılaştırma matrisini ilgili çalışma/tartışma bölümüne döker", command: `/taslak ${s}` },
					{ label: "Word (DOCX) üret", description: "Karşılaştırma raporunu Word belgesi olarak dışa aktarır", command: docxCmd },
					thesisStep(s),
				],
				denetle: [
					{ label: "Tekrarlama planı", description: "Denetlenen makale ve kod için tekrarlama protokolü hazırlar", command: `/tekrarla ${s}` },
					{ label: "Hakem incelemesi", description: "Kod-iddia uyumsuzluklarını eleştirel rapora dönüştürür", command: `/incele ${outcome.outputPath ?? `outputs/${s}-audit.md`}` },
					{ label: "Makale taslağı", description: "Denetim bulgularını değerlendirme makalesine döker", command: `/taslak ${s}` },
				],
				tekrarla: [
					{ label: "Deneyi çalıştır", description: "Tekrarlama planı üzerine ölçütlü hipotez deneyi kurar", command: `/deney ${s}` },
					{ label: "Makale taslağı", description: "Tekrarlama protokolü ve bulgularını taslağa aktarır", command: `/taslak ${s}` },
				],
				tarif: [
					{ label: "Tekrarlama planı", description: "Çıkarılan tarifi çalıştırılabilir tekrarlama planına dönüştürür", command: `/tekrarla ${s}` },
					{ label: "Derin araştırma", description: "Tarif edilen yöntem/veri kümesi için derin tarama yapar", command: `/derinarastir ${s}` },
				],
			};
			const list = byKind[outcome.docKind] ?? [
				{ label: "Word (DOCX) üret", description: "Üretilen belgeyi Word dosyasına dönüştürür", command: docxCmd },
				{ label: "Çıktıları incele", description: "Üretilen belge ve kaynak kökeni dosyalarını açar", command: "/ciktilar" },
			];
			return { title: `SONRAKİ ADIMLAR · ${s}`, slug: s, actions: numbered(list) };
		}
		case "tez_baslat":
			return {
				title: `SONRAKİ ADIMLAR · ${outcome.slug}`,
				slug: outcome.slug,
				actions: numbered([
					{ label: "Tez durumu", description: "Bölüm taslaklarını ve sözcük sayılarını gösterir", command: `/tez durum ${outcome.slug}` },
					{ label: "Tezi birleştir", description: "Bölümleri tekil kaynakça ve DOI denetimiyle birleştirir", command: `/tez birlestir ${outcome.slug} --dogrula` },
					{ label: "Kaynakları doğrula", description: "Tez kütüphanesindeki DOI ve geri çekilme durumunu denetler", command: "/kaynak dogrula" },
				]),
			};
		case "tez_birlestir":
			return {
				title: `SONRAKİ ADIMLAR · ${outcome.slug}`,
				slug: outcome.slug,
				actions: numbered([
					{ label: "Tez DOCX üret", description: "Birleştirilmiş tezi KAEÜ/YÖK şablonunda Word'e çevirir", command: `/docx ${outcome.slug} --tez` },
					{ label: "Kaynakları doğrula", description: "Birleştirilmiş kaynakçada DOI ve bütünlük denetimi yapar", command: "/kaynak dogrula" },
					{ label: "Çıktıları incele", description: "Birleştirilen tez ve kaynak kökeni dosyalarını açar", command: "/ciktilar" },
				]),
			};
		case "scrape": {
			const list: Array<Omit<NextStepAction, "key">> = [
				{ label: "Derin araştırma", description: "Taranan kayıtları tohum alarak derin araştırma başlatır", command: `/derinarastir ${outcome.slug} --tohum ${outcome.slug}` },
				{ label: "Sistematik derleme", description: "Toplanan kayıtları sistematik literatür derlemesine taşır", command: `/literatur ${outcome.slug} --tohum ${outcome.slug}` },
				{ label: "Hızlı sentez", description: "Taranan kaynak havuzunu okuyup Türkçe sentez raporu yazar", command: `/arastir ${outcome.slug}` },
			];
			if (outcome.savedToLibrary !== false) {
				list.push({ label: "Kaynakları doğrula", description: "Kütüphaneye aktarılan DOI'leri bütünlük denetiminden geçirir", command: "/kaynak dogrula" });
			}
			list.push({ label: "Çıktıları incele", description: "CSV, BibTeX, CSL-JSON ve tarama raporunu listeler", command: "/ciktilar" });
			return { title: `SONRAKİ ADIMLAR · ${outcome.slug}`, slug: outcome.slug, actions: numbered(list) };
		}
		case "docx":
			return {
				title: outcome.slug ? `SONRAKİ ADIMLAR · ${outcome.slug}` : "SONRAKİ ADIMLAR",
				...(outcome.slug ? { slug: outcome.slug } : {}),
				actions: numbered([
					{ label: "Çıktıları incele", description: "Üretilen Word (.docx) ve rapor dosyalarını listeler", command: "/ciktilar" },
					{ label: "DOCX ayarları", description: "Varsayılan tez profili, atıf stili veya otomatik üretimi değiştirir", command: "/docx ayar" },
				]),
			};
	}
}

function renderBentoLine(theme: Theme, width: number, content: string): string {
	const safeW = Math.max(8, Math.floor(width));
	const innerW = Math.max(1, safeW - 3);
	const rail = theme.fg("success", "▌");
	const hasBg = typeof theme.bg === "function";
	const bgAnsi = typeof theme.getBgAnsi === "function" ? theme.getBgAnsi("toolSuccessBg") : "";
	const fitted = visibleWidth(content) > innerW
		? truncateToWidth(content, innerW, innerW <= 1 ? "" : "…")
		: content;
	const rightPad = " ".repeat(Math.max(0, innerW - visibleWidth(fitted)));
	const body = reapplyBgAfterResets(`${rail} ${fitted}${rightPad} `, bgAnsi);
	const line = hasBg ? theme.bg("toolSuccessBg", body) : body;
	return visibleWidth(line) > safeW ? truncateToWidth(line, safeW, "") : line;
}

export function renderNextStepsWidgetLines(state: NextStepsState, theme: Theme, width: number): string[] {
	const safeW = Math.max(12, Math.floor(width));
	const innerW = Math.max(1, safeW - 3);
	const hint = `Alt+1..${state.actions.length} · tıkla · [×]`;
	const headerLeft = theme.fg("success", theme.bold(`◆ ${state.title}`));
	const headerRight = theme.fg("dim", hint);
	let headerContent = headerLeft;
	if (visibleWidth(headerLeft) + visibleWidth(headerRight) + 2 <= innerW) {
		const gap = " ".repeat(innerW - visibleWidth(headerLeft) - visibleWidth(headerRight));
		headerContent = `${headerLeft}${gap}${headerRight}`;
	} else if (innerW >= 36) {
		const shortHint = theme.fg("dim", "[×]");
		const gap = " ".repeat(Math.max(1, innerW - visibleWidth(headerLeft) - visibleWidth(shortHint)));
		headerContent = `${headerLeft}${gap}${shortHint}`;
	}

	const labelColW = Math.min(20, Math.max(12, ...state.actions.map((a) => visibleWidth(a.label))));
	const lines = [renderBentoLine(theme, safeW, headerContent)];

	for (const action of state.actions) {
		const badge = theme.fg("accent", theme.bold(`[${action.key}]`));
		const labelText = visibleWidth(action.label) > labelColW
			? truncateToWidth(action.label, labelColW, "…")
			: `${action.label}${" ".repeat(labelColW - visibleWidth(action.label))}`;
		const label = theme.fg("text", theme.bold(labelText));
		const cmd = theme.fg("success", action.command);
		const prefixW = visibleWidth(badge) + 1 + visibleWidth(label);
		const cmdW = visibleWidth(cmd);
		const descBudget = innerW - prefixW - cmdW - 5;

		let row: string;
		if (descBudget >= 18) {
			const clippedDesc = visibleWidth(action.description) > descBudget
				? truncateToWidth(action.description, descBudget, "…")
				: action.description;
			const desc = theme.fg("muted", `— ${clippedDesc}`);
			const usedW = prefixW + 1 + visibleWidth(desc) + cmdW;
			const gap = " ".repeat(Math.max(2, innerW - usedW));
			row = `${badge} ${label} ${desc}${gap}${cmd}`;
		} else {
			const usedW = prefixW + cmdW;
			const gap = " ".repeat(Math.max(2, innerW - usedW));
			row = `${badge} ${label}${gap}${cmd}`;
		}
		lines.push(renderBentoLine(theme, safeW, row));
	}

	return lines;
}

export function registerNextStepsWidget(pi: ExtensionAPI): void {
	let pendingOutcome: WorkflowOutcome | undefined;
	let activeState: NextStepsState | undefined;
	let lastState: NextStepsState | undefined;

	const clearWidget = (ctx?: ExtensionContext): void => {
		activeState = undefined;
		ctx?.ui?.setWidget?.(NEXT_STEPS_WIDGET_KEY, undefined);
	};

	const applyAction = (action: NextStepAction, ctx: ExtensionContext): void => {
		clearWidget(ctx);
		ctx.ui.setEditorText(action.command);
		ctx.ui.notify(`Sonraki adım düzenleyiciye yerleştirildi: ${action.command} (Enter ile çalıştırın)`, "info");
	};

	const showState = (ctx: ExtensionContext, state: NextStepsState): void => {
		if (!ctx.hasUI) return;
		activeState = state;
		lastState = state;
		ctx.ui.setWidget(
			NEXT_STEPS_WIDGET_KEY,
			(_tui, theme) => ({
				invalidate() {},
				render: (width: number) => renderNextStepsWidgetLines(state, theme, width),
				handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
					if (event.type !== "click" || event.button !== "left") return undefined;
					if (event.y === 0 && event.x >= Math.max(0, event.width - 5)) {
						clearWidget(ctx);
						lastState = undefined;
						return { handled: true };
					}
					const action = state.actions[event.y - 1];
					if (action) {
						applyAction(action, ctx);
						return { handled: true };
					}
					return undefined;
				},
			}),
			{ placement: "aboveEditor" },
		);
	};

	const publisher: PublishHandler = (ctx, outcome) => {
		showState(ctx, buildNextStepActions(outcome, ctx.cwd));
	};
	setGlobalPublisher(publisher);

	pi.on("agent_start", (_event, ctx) => {
		pendingOutcome = undefined;
		clearWidget(ctx);
	});

	pi.on("input", (_event, ctx) => {
		clearWidget(ctx);
		return { action: "continue" as const };
	});

	pi.on("session_shutdown", (_event, ctx) => {
		pendingOutcome = undefined;
		lastState = undefined;
		clearWidget(ctx);
		if (getGlobalPublisher() === publisher) {
			setGlobalPublisher(undefined);
		}
	});

	pi.on("tool_result", (event) => {
		const outcome = extractWorkflowOutcomeFromToolResult(event);
		if (!outcome) return undefined;
		if (!pendingOutcome || outcomePriority(outcome.kind) >= outcomePriority(pendingOutcome.kind)) {
			pendingOutcome = outcome;
		}
		return undefined;
	});

	pi.on("agent_end", (_event, ctx) => {
		if (!pendingOutcome) return;
		const outcome = pendingOutcome;
		pendingOutcome = undefined;
		showState(ctx, buildNextStepActions(outcome, ctx.cwd));
	});

	const shortcuts = ["alt+1", "alt+2", "alt+3", "alt+4", "alt+5"] as const;
	shortcuts.forEach((shortcutKey, idx) => {
		const keyNum = idx + 1;
		pi.registerShortcut(shortcutKey, {
			description: `Sonraki Adımlar çubuğundan ${keyNum}. seçeneği düzenleyiciye yerleştirir`,
			handler: (ctx) => {
				const action = (activeState ?? lastState)?.actions[idx];
				if (!action) return;
				applyAction(action, ctx);
			},
		});
	});

	pi.registerCommand("sonraki", {
		description: "Tamamlanan iş akışının önerilen sonraki adımlarını seçer veya çubuğu kapatır.",
		handler: async (args, ctx) => {
			const trimmed = (args ?? "").trim().toLowerCase();
			if (trimmed === "kapat" || trimmed === "temizle" || trimmed === "gizle") {
				clearWidget(ctx);
				lastState = undefined;
				ctx.ui.notify("Sonraki adımlar çubuğu kapatıldı.", "info");
				return;
			}
			const state = activeState ?? lastState;
			if (!state || state.actions.length === 0) {
				ctx.ui.notify("Etkin bir sonraki adım önerisi yok. Önce bir iş akışı çalıştırın (/arastir, /literatur, /taslak vb.).", "info");
				return;
			}
			if (trimmed.length > 0) {
				if (/^\d+$/.test(trimmed)) {
					const num = Number(trimmed);
					const chosen = num >= 1 && num <= state.actions.length ? state.actions[num - 1] : undefined;
					if (chosen) {
						applyAction(chosen, ctx);
						return;
					}
					ctx.ui.notify(
						`Geçersiz adım numarası: "${trimmed}". Geçerli aralık: 1–${state.actions.length} (veya "kapat").`,
						"warning",
					);
					return;
				}
				ctx.ui.notify(
					`Geçersiz /sonraki argümanı: "${trimmed}". Kullanım: /sonraki [1–${state.actions.length}|kapat]`,
					"warning",
				);
				return;
			}
			let chosen: NextStepAction | undefined;
			if (canUseTuiOverlay(ctx)) {
				chosen = await openSearchableOverlay<NextStepAction>(ctx, {
					title: state.title,
					placeholder: "Adım ara veya ok tuşlarıyla seçin...",
					items: state.actions.map((action) => ({
						value: action,
						label: `[${action.key}] ${action.label}  ${action.command}`,
						description: action.description,
						category: "Sonraki Adımlar",
					})),
				});
			} else if (ctx.hasUI !== false && typeof ctx.ui?.select === "function") {
				const labels = state.actions.map(
					(action) => `[${action.key}] ${action.label} — ${action.command}`,
				);
				const picked = await ctx.ui.select(state.title, labels);
				if (picked) {
					const idx = labels.indexOf(picked);
					chosen = idx >= 0 ? state.actions[idx] : undefined;
				}
			} else {
				const summary = state.actions
					.map((action) => `[${action.key}] ${action.label}: ${action.command}`)
					.join(" | ");
				ctx.ui.notify(`${state.title} — ${summary}`, "info");
				return;
			}
			if (chosen) applyAction(chosen, ctx);
		},
	});
}
