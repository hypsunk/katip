// Diske kalıcı makbuz deposu: `MAX_RECEIPTS = 40` bellek sınırını kaldırır,
// makbuzları etkin koşu bağlamıyla (`slug`, `runId`, `sessionId`, `recordedAt`)
// etiketler ve `--devam` ile yeni oturum açıldığında `outputs/.drafts/.katip-receipts.jsonl`
// üzerinden yalnızca ilgili koşunun makbuzlarını geri yükler.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { activeResearchRun, foldSlugText, readRun, sha256 } from "../../../scripts/lib/research/index.mjs";
import type { CapturedReceipt } from "./research-bundle-tool.js";
import { getSessionResearchBinding } from "./research-session-state.js";

const RECEIPT_FILE_RELATIVE = "outputs/.drafts/.katip-receipts.jsonl";
const MAX_PERSISTED_RECEIPTS = 400;

export interface ReceiptScopeContext {
	slug?: string | null;
	runId?: string | null;
	sessionId?: string | null;
	recordedAt?: string;
}

export interface ReceiptFilter {
	slug?: string | null;
	runId?: string | null;
	sessionId?: string | null;
	since?: string | null;
}

function receiptPriority(toolName: string): number {
	if (toolName === "fetch_content" || toolName === "document_parse") return 3;
	if (toolName === "source_check" || toolName === "alpha_get_paper") return 2;
	return 1;
}

function receiptFingerprint(receipt: CapturedReceipt): string {
	return sha256(
		JSON.stringify({
			slug: receipt.slug ?? null,
			runId: receipt.runId ?? null,
			toolName: receipt.toolName,
			url: receipt.url,
			localLabel: receipt.localLabel,
			scope: receipt.scope,
			artifact: receipt.artifact,
		}),
	);
}

function resolveSessionId(ctx: unknown): string | null {
	try {
		const id = (ctx as { sessionManager?: { getSessionId?: () => string } } | undefined)?.sessionManager?.getSessionId?.();
		return typeof id === "string" && id.length > 0 ? id : null;
	} catch {
		return null;
	}
}

function inferSlugFromDocumentPath(documentPath: string | undefined): string | null {
	if (!documentPath) return null;
	const base = (documentPath.replace(/\\/gu, "/").split("/").pop() ?? "").replace(/\.md$/iu, "");
	if (!base) return null;
	const stripped = base.replace(
		/(?:-draft|-cited|-hizli|-evidence|-verification|-review|-summary|-comparison|-audit|-recipe|-reproduction|-oneri)(?:-\d+)?$/iu,
		"",
	);
	return foldSlugText(stripped || base) || null;
}

function readInventoryCreatedAt(workspaceRoot: string, slug: string | null): string | null {
	if (!slug || slug === "__arastir__") return null;
	const path = join(workspaceRoot, "outputs", ".drafts", `${slug}-inventory.json`);
	if (!existsSync(path)) return null;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as { createdAt?: unknown };
		return typeof parsed?.createdAt === "string" && Number.isFinite(Date.parse(parsed.createdAt)) ? parsed.createdAt : null;
	} catch {
		return null;
	}
}

/** `tool_result` anında etkin koşu ve oturum etiketini çözer. */
export function resolveRecordingScope(workspaceRoot: string, ctx?: unknown): ReceiptScopeContext {
	const sessionId = resolveSessionId(ctx);
	const recordedAt = new Date().toISOString();
	const binding = getSessionResearchBinding(workspaceRoot);
	if (binding && binding.slug && binding.runId) {
		return { slug: binding.slug, runId: binding.runId, sessionId, recordedAt };
	}
	const active = activeResearchRun(workspaceRoot);
	if (active) {
		return { slug: active.slug, runId: active.runId, sessionId, recordedAt };
	}
	return { slug: null, runId: null, sessionId, recordedAt };
}

/**
 * `kaynak_hazirla`, `kanit_paketi_kur` ve `hizli_yayinla` için koşuya bağlı
 * makbuz filtresini çözer. Etkin koşu veya oturum bağı yoksa `undefined` döner
 * (bağımsız birim testlerinde filtresiz erişim korunur).
 */
export function resolveReceiptFilter(input: {
	workspaceRoot: string;
	slug?: string;
	documentPath?: string;
	ctx?: unknown;
}): ReceiptFilter | undefined {
	const sessionId = resolveSessionId(input.ctx);
	const explicitSlug = input.slug ? foldSlugText(input.slug) || null : null;
	const pathSlug = inferSlugFromDocumentPath(input.documentPath);
	const binding = getSessionResearchBinding(input.workspaceRoot);
	const bindingSlug = binding && binding.slug && binding.slug !== "__arastir__" ? binding.slug : null;

	const tryRunState = (candidate: string | null): ReceiptFilter | undefined => {
		if (!candidate || candidate === "__arastir__") return undefined;
		try {
			const state = readRun(input.workspaceRoot, candidate);
			return { slug: state.slug, runId: state.runId, since: state.createdAt, sessionId };
		} catch {
			return undefined;
		}
	};

	const fromExplicit = tryRunState(explicitSlug);
	if (fromExplicit) return fromExplicit;

	const fromPath = tryRunState(pathSlug);
	if (fromPath) return fromPath;

	if (binding && binding.runId) {
		if (!explicitSlug || binding.slug === explicitSlug || binding.slug === "__arastir__") {
			const fromBindingState = tryRunState(bindingSlug);
			if (fromBindingState) return fromBindingState;
			const targetSlug = explicitSlug ?? bindingSlug ?? binding.slug;
			return {
				slug: targetSlug,
				runId: binding.runId,
				since: readInventoryCreatedAt(input.workspaceRoot, explicitSlug ?? bindingSlug),
				sessionId,
			};
		}
	}

	if (!explicitSlug && !pathSlug) {
		const active = activeResearchRun(input.workspaceRoot);
		const fromActive = tryRunState(active?.slug ?? null);
		if (fromActive) return fromActive;
	}

	return undefined;
}

function matchesFilter(receipt: CapturedReceipt, filter: ReceiptFilter): boolean {
	const filterRunId = typeof filter.runId === "string" && filter.runId.length > 0 ? filter.runId : null;
	const filterSlug = typeof filter.slug === "string" && filter.slug.length > 0 ? filter.slug : null;
	const sinceMs = typeof filter.since === "string" ? Date.parse(filter.since) : Number.NaN;
	if (!filterRunId && !filterSlug && !Number.isFinite(sinceMs)) return true;

	const recRunId = typeof receipt.runId === "string" && receipt.runId.length > 0 ? receipt.runId : null;
	const recSlug = typeof receipt.slug === "string" && receipt.slug.length > 0 ? receipt.slug : null;
	const tsStr = receipt.recordedAt ?? receipt.capturedAt;
	const tsMs = typeof tsStr === "string" ? Date.parse(tsStr) : Number.NaN;

	if (recRunId) {
		if (filterRunId) return recRunId === filterRunId;
		if (filterSlug) return recSlug === filterSlug;
		return !Number.isFinite(sinceMs) || (Number.isFinite(tsMs) && tsMs >= sinceMs);
	}
	if (recSlug) {
		if (filterSlug) {
			if (recSlug !== filterSlug) return false;
			return !Number.isFinite(sinceMs) || (Number.isFinite(tsMs) && tsMs >= sinceMs);
		}
		if (filterRunId) return false;
		return !Number.isFinite(sinceMs) || (Number.isFinite(tsMs) && tsMs >= sinceMs);
	}
	// Eski/etiketsiz makbuz (slug ve runId yok): yalnız recordedAt >= runCreatedAt ise uyumludur.
	if (Number.isFinite(sinceMs)) {
		return Number.isFinite(tsMs) && tsMs >= sinceMs;
	}
	return false;
}

export class WorkspaceReceiptStore {
	private readonly memory = new Map<string, Map<string, CapturedReceipt>>();

	private ensureLoaded(workspaceRoot: string): Map<string, CapturedReceipt> {
		let bucket = this.memory.get(workspaceRoot);
		if (bucket) return bucket;
		bucket = new Map<string, CapturedReceipt>();
		const filePath = join(workspaceRoot, RECEIPT_FILE_RELATIVE);
		if (existsSync(filePath)) {
			try {
				for (const line of readFileSync(filePath, "utf8").split("\n")) {
					if (!line.trim()) continue;
					try {
						const parsed = JSON.parse(line) as { hash?: string; receipt?: CapturedReceipt };
						if (parsed?.receipt && typeof parsed.receipt.toolName === "string") {
							const key = typeof parsed.hash === "string" ? parsed.hash : receiptFingerprint(parsed.receipt);
							bucket.set(key, parsed.receipt);
						}
					} catch {
						// Bozuk satırı atla.
					}
				}
			} catch {
				// Okunamazsa boş başla.
			}
		}
		this.memory.set(workspaceRoot, bucket);
		return bucket;
	}

	addReceipts(workspaceRoot: string, receipts: CapturedReceipt[], scope?: ReceiptScopeContext): void {
		if (receipts.length === 0) return;
		const bucket = this.ensureLoaded(workspaceRoot);
		const filePath = join(workspaceRoot, RECEIPT_FILE_RELATIVE);
		const defaultRecordedAt = scope?.recordedAt ?? new Date().toISOString();
		let dirReady = false;
		for (const rawReceipt of receipts) {
			const receipt: CapturedReceipt = {
				...rawReceipt,
				recordedAt: rawReceipt.recordedAt ?? defaultRecordedAt,
				...(rawReceipt.slug !== undefined || scope?.slug !== undefined ? { slug: rawReceipt.slug ?? scope?.slug ?? null } : {}),
				...(rawReceipt.runId !== undefined || scope?.runId !== undefined ? { runId: rawReceipt.runId ?? scope?.runId ?? null } : {}),
				...(rawReceipt.sessionId !== undefined || scope?.sessionId !== undefined
					? { sessionId: rawReceipt.sessionId ?? scope?.sessionId ?? null }
					: {}),
			};
			const hash = receiptFingerprint(receipt);
			if (bucket.has(hash)) continue;
			if (bucket.size >= MAX_PERSISTED_RECEIPTS) {
				// Önce başka/eski koşulara ait veya daha düşük öncelikli makbuzları çıkar.
				let evictedKey: string | undefined;
				for (const [k, existing] of bucket) {
					const differentRun = Boolean(receipt.runId && existing.runId && existing.runId !== receipt.runId);
					if (differentRun || receiptPriority(existing.toolName) < receiptPriority(receipt.toolName)) {
						evictedKey = k;
						break;
					}
				}
				if (!evictedKey) continue;
				bucket.delete(evictedKey);
			}
			bucket.set(hash, receipt);
			try {
				if (!dirReady) {
					mkdirSync(dirname(filePath), { recursive: true });
					dirReady = true;
				}
				appendFileSync(filePath, `${JSON.stringify({ hash, receipt })}\n`, "utf8");
			} catch {
				// Disk yazılamazsa bellek içi kalır.
			}
		}
	}

	getReceipts(workspaceRoot: string, filter?: ReceiptFilter): CapturedReceipt[] {
		const bucket = this.ensureLoaded(workspaceRoot);
		const values = filter ? [...bucket.values()].filter((receipt) => matchesFilter(receipt, filter)) : [...bucket.values()];
		return values.sort((a, b) => receiptPriority(b.toolName) - receiptPriority(a.toolName));
	}

	clear(): void {
		this.memory.clear();
	}
}
