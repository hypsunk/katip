import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { readReferenceLibrary } from "../../../scripts/lib/research/reference-library.mjs";
import { getSessionResearchBinding } from "../engine/research-session-state.js";
import { sendKatipReport } from "./message-renderers.js";
import { openSearchableOverlay } from "./overlay-picker.js";

export interface SessionSummarySnapshot {
	sessionId: string;
	model: string;
	messages: number;
	toolCalls: number;
	inputTokens: number;
	outputTokens: number;
	costUsd: number;
	libraryCount: number;
	activeRunSlug?: string;
}

export function collectSessionSummary(ctx: ExtensionContext): SessionSummarySnapshot {
	const branch = ctx.sessionManager.getBranch();
	let messages = 0;
	let toolCalls = 0;
	let inputTokens = 0;
	let outputTokens = 0;
	let costUsd = 0;

	for (const entry of branch) {
		if (entry.type !== "message") continue;
		messages += 1;
		const msg = (entry as { message?: { role?: string; content?: unknown; usage?: { input?: number; output?: number; cost?: { total?: number } } } }).message;
		if (!msg) continue;
		if (Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (block && typeof block === "object" && (block as { type?: unknown }).type === "toolCall") {
					toolCalls += 1;
				}
			}
		}
		if (msg.usage) {
			inputTokens += msg.usage.input ?? 0;
			outputTokens += msg.usage.output ?? 0;
			costUsd += msg.usage.cost?.total ?? 0;
		}
	}

	let libraryCount = 0;
	try {
		libraryCount = readReferenceLibrary(ctx.cwd).entries.length;
	} catch {}
	const binding = ctx.cwd ? getSessionResearchBinding(ctx.cwd) : undefined;
	const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "seçilmedi";

	return {
		sessionId: ctx.sessionManager.getSessionName()?.trim() || ctx.sessionManager.getSessionId(),
		model,
		messages,
		toolCalls,
		inputTokens,
		outputTokens,
		costUsd,
		libraryCount,
		activeRunSlug: binding?.slug,
	};
}

export function formatSessionSummaryLines(snap: SessionSummarySnapshot): string[] {
	return [
		`Oturum: ${snap.sessionId}`,
		`Model: ${snap.model}`,
		`Mesaj: ${snap.messages} · Araç çağrısı: ${snap.toolCalls}`,
		`Jeton: ↑${snap.inputTokens.toLocaleString("tr-TR")} giriş · ↓${snap.outputTokens.toLocaleString("tr-TR")} çıkış · Tahmini maliyet: $${snap.costUsd.toFixed(4)}`,
		`Kaynak kütüphanesi: ${snap.libraryCount} kayıt`,
		`Etkin araştırma koşusu: ${snap.activeRunSlug ?? "yok"}`,
	];
}

export function registerSessionSummaryCommand(pi: ExtensionAPI): void {
	pi.registerCommand("oturum-ozeti", {
		description: "Mevcut oturumun jeton, maliyet, araç çağrısı ve araştırma durum özetini gösterir.",
		handler: async (_args, ctx) => {
			const snap = collectSessionSummary(ctx);
			const lines = formatSessionSummaryLines(snap);
			sendKatipReport(pi, ctx, {
				title: "Oturum Özeti",
				badge: snap.activeRunSlug ?? "oturum",
				lines,
				forceCard: true,
			});
			if (ctx.mode === "tui" && typeof ctx.ui.custom === "function") {
				const action = await openSearchableOverlay<string>(ctx, {
					title: `Oturum Özeti · ${snap.sessionId}`,
					placeholder: "Hızlı eylem seç...",
					items: [
						{ value: "/ciktilar", label: "Çıktıları incele (/ciktilar)", description: "Oluşturulan rapor ve belgeleri aç", category: "Hızlı Eylem" },
						{ value: "/arastirma", label: "Araştırma denetçisi (/arastirma)", description: "Koşuları ve durumlarını incele", category: "Hızlı Eylem" },
						{ value: "/kaynak panel", label: "Kaynak kütüphanesi (/kaynak panel)", description: `${snap.libraryCount} kayıtlı kaynağa göz at`, category: "Hızlı Eylem" },
						{ value: "/gunluk", label: "Oturum günlüğü kaydet (/gunluk)", description: "Bu oturumu notes/ altına özet olarak yaz", category: "Hızlı Eylem" },
					],
				});
				if (action) ctx.ui.setEditorText?.(action);
			}
		},
	});
}
