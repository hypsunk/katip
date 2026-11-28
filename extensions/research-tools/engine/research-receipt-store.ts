// Diske kalıcı makbuz deposu: `MAX_RECEIPTS = 40` bellek sınırını kaldırır ve
// `--devam` ile yeni oturum açıldığında önceki yakalanmış snapshot makbuzlarını
// `outputs/.drafts/.katip-receipts.jsonl` üzerinden geri yükler.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { sha256 } from "../../../scripts/lib/research/index.mjs";
import type { CapturedReceipt } from "./research-bundle-tool.js";

const RECEIPT_FILE_RELATIVE = "outputs/.drafts/.katip-receipts.jsonl";
const MAX_PERSISTED_RECEIPTS = 400;

function receiptPriority(toolName: string): number {
	if (toolName === "fetch_content" || toolName === "document_parse") return 3;
	if (toolName === "source_check" || toolName === "alpha_get_paper") return 2;
	return 1;
}

function receiptFingerprint(receipt: CapturedReceipt): string {
	return sha256(
		JSON.stringify({
			toolName: receipt.toolName,
			url: receipt.url,
			localLabel: receipt.localLabel,
			scope: receipt.scope,
			artifact: receipt.artifact,
		}),
	);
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

	addReceipts(workspaceRoot: string, receipts: CapturedReceipt[]): void {
		if (receipts.length === 0) return;
		const bucket = this.ensureLoaded(workspaceRoot);
		const filePath = join(workspaceRoot, RECEIPT_FILE_RELATIVE);
		let dirReady = false;
		for (const receipt of receipts) {
			const hash = receiptFingerprint(receipt);
			if (bucket.has(hash)) continue;
			if (bucket.size >= MAX_PERSISTED_RECEIPTS) {
				// Düşük öncelikli eski DB arama makbuzlarını yer açmak için çıkar.
				let evictedKey: string | undefined;
				for (const [k, existing] of bucket) {
					if (receiptPriority(existing.toolName) < receiptPriority(receipt.toolName)) {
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

	getReceipts(workspaceRoot: string): CapturedReceipt[] {
		const bucket = this.ensureLoaded(workspaceRoot);
		return [...bucket.values()].sort(
			(a, b) => receiptPriority(b.toolName) - receiptPriority(a.toolName),
		);
	}

	clear(): void {
		this.memory.clear();
	}
}
