// Diske kalıcı makbuz deposu: `MAX_RECEIPTS = 40` bellek sınırını kaldırır,
// makbuzları etkin koşu bağlamıyla (`slug`, `runId`, `sessionId`, `recordedAt`)
// etiketler ve `--devam` ile yeni oturum açıldığında `outputs/.drafts/.katip-receipts.jsonl`
// üzerinden yalnızca ilgili koşunun makbuzlarını geri yükler.
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync } from "node:fs";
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

function receiptFingerprint(receipt: CapturedReceipt, preSerializedArtifact?: string): string {
	const artifactJson = preSerializedArtifact ?? JSON.stringify(receipt.artifact);
	const header = JSON.stringify({
		slug: receipt.slug ?? null,
		runId: receipt.runId ?? null,
		toolName: receipt.toolName,
		url: receipt.url,
		localLabel: receipt.localLabel,
		scope: receipt.scope,
	});
	return sha256(`${header.slice(0, -1)},"artifact":${artifactJson}}`);
}

function serializePersistedLine(hash: string, receipt: CapturedReceipt, artifactJson: string): string {
	const { artifact: _omit, ...rest } = receipt;
	const restJson = JSON.stringify(rest);
	const receiptJson = restJson.length === 2 ? `{"artifact":${artifactJson}}` : `${restJson.slice(0, -1)},"artifact":${artifactJson}}`;
	return `{"hash":${JSON.stringify(hash)},"receipt":${receiptJson}}\n`;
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

const CREATED_AT_HEAD_RE = /"createdAt"\s*:\s*"([^"\\]+)"/;

function readInventoryCreatedAt(workspaceRoot: string, slug: string | null): string | null {
	if (!slug || slug === "__arastir__") return null;
	const path = join(workspaceRoot, "outputs", ".drafts", `${slug}-inventory.json`);
	if (!existsSync(path)) return null;
	let fd: number | undefined;
	try {
		fd = openSync(path, "r");
		const buf = Buffer.allocUnsafe(1024);
		const bytes = readSync(fd, buf, 0, 1024, 0);
		const head = buf.toString("utf8", 0, bytes);
		const m = CREATED_AT_HEAD_RE.exec(head);
		if (m?.[1] && Number.isFinite(Date.parse(m[1]))) return m[1];
		if (bytes < 1024) return null;
	} catch {
		return null;
	} finally {
		if (fd !== undefined) {
			try { closeSync(fd); } catch {}
		}
	}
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

interface CompiledReceiptFilter {
	runId: string | null;
	slug: string | null;
	sinceMs: number;
	hasSince: boolean;
	matchAll: boolean;
}

function compileReceiptFilter(filter: ReceiptFilter): CompiledReceiptFilter {
	const runId = typeof filter.runId === "string" && filter.runId.length > 0 ? filter.runId : null;
	const slug = typeof filter.slug === "string" && filter.slug.length > 0 ? filter.slug : null;
	const sinceMs = typeof filter.since === "string" ? Date.parse(filter.since) : Number.NaN;
	const hasSince = Number.isFinite(sinceMs);
	return { runId, slug, sinceMs, hasSince, matchAll: !runId && !slug && !hasSince };
}

function receiptTsOk(receipt: CapturedReceipt, sinceMs: number): boolean {
	const tsStr = receipt.recordedAt ?? receipt.capturedAt;
	if (typeof tsStr !== "string") return false;
	const tsMs = Date.parse(tsStr);
	return Number.isFinite(tsMs) && tsMs >= sinceMs;
}

function matchesCompiledFilter(receipt: CapturedReceipt, f: CompiledReceiptFilter): boolean {
	if (f.matchAll) return true;
	const recRunId = typeof receipt.runId === "string" && receipt.runId.length > 0 ? receipt.runId : null;
	if (recRunId) {
		if (f.runId) return recRunId === f.runId;
		if (f.slug) return (typeof receipt.slug === "string" && receipt.slug.length > 0 ? receipt.slug : null) === f.slug;
		return !f.hasSince || receiptTsOk(receipt, f.sinceMs);
	}
	const recSlug = typeof receipt.slug === "string" && receipt.slug.length > 0 ? receipt.slug : null;
	if (recSlug) {
		if (f.slug) {
			if (recSlug !== f.slug) return false;
			return !f.hasSince || receiptTsOk(receipt, f.sinceMs);
		}
		if (f.runId) return false;
		return !f.hasSince || receiptTsOk(receipt, f.sinceMs);
	}
	// Eski/etiketsiz makbuz (slug ve runId yok): yalnız recordedAt >= runCreatedAt ise uyumludur.
	return f.hasSince && receiptTsOk(receipt, f.sinceMs);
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
		const pendingLines: string[] = [];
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
			const artifactJson = JSON.stringify(receipt.artifact);
			const hash = receiptFingerprint(receipt, artifactJson);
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
			pendingLines.push(serializePersistedLine(hash, receipt, artifactJson));
		}
		if (pendingLines.length > 0) {
			try {
				mkdirSync(dirname(filePath), { recursive: true });
				appendFileSync(filePath, pendingLines.join(""), "utf8");
			} catch {
				// Disk yazılamazsa bellek içi kalır.
			}
		}
	}

	getReceipts(workspaceRoot: string, filter?: ReceiptFilter): CapturedReceipt[] {
		const bucket = this.ensureLoaded(workspaceRoot);
		const compiled = filter ? compileReceiptFilter(filter) : undefined;
		const values: CapturedReceipt[] = [];
		if (!compiled || compiled.matchAll) {
			for (const receipt of bucket.values()) values.push(receipt);
		} else {
			for (const receipt of bucket.values()) {
				if (matchesCompiledFilter(receipt, compiled)) values.push(receipt);
			}
		}
		return values.sort((a, b) => receiptPriority(b.toolName) - receiptPriority(a.toolName));
	}

	clear(): void {
		this.memory.clear();
	}
}
