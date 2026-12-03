import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export interface IntegritySnapshot {
	byDoi: Map<string, string>;
	byCitekey: Map<string, string>;
	byUrl: Map<string, string>;
	byTitle: Map<string, string>;
}

function normDoi(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const cleaned = value.trim().toLowerCase().replace(/^https?:\/\/(?:dx\.)?doi\.org\//iu, "");
	return cleaned || undefined;
}

function normStr(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const cleaned = value.trim().toLowerCase();
	return cleaned || undefined;
}

function isStampedIntegrity(value: unknown): value is string {
	const s = normStr(value);
	return Boolean(s && s !== "unknown" && s !== "unverified");
}

function resolveInventoryPath(workspace: string, slug: string, explicitRel?: string): string {
	return explicitRel
		? resolve(workspace, explicitRel)
		: resolve(workspace, join("outputs", ".drafts", `${slug.trim()}-tez-inventory.json`));
}

/**
 * `assembleThesis` yeniden çağrılmadan önce mevcut `-tez-inventory.json` içindeki
 * damgalanmış (unknown dışı) bütünlük (`integrity`) alanlarını saklar.
 */
export function snapshotThesisInventoryIntegrity(workspace: string, slug: string): IntegritySnapshot {
	const snap: IntegritySnapshot = {
		byDoi: new Map(),
		byCitekey: new Map(),
		byUrl: new Map(),
		byTitle: new Map(),
	};
	const invPath = resolveInventoryPath(workspace, slug);
	if (!existsSync(invPath)) return snap;
	try {
		const raw = JSON.parse(readFileSync(invPath, "utf8")) as {
			sources?: Array<Record<string, unknown>>;
			records?: Array<Record<string, unknown>>;
		};
		const list = Array.isArray(raw.sources)
			? raw.sources
			: Array.isArray(raw.records)
				? raw.records
				: [];
		for (const item of list) {
			if (!item || typeof item !== "object" || !isStampedIntegrity(item.integrity)) continue;
			const stamped = item.integrity.trim();
			const doi = normDoi(item.doi);
			const key = normStr(item.citekey);
			const url = normStr(item.url);
			const title = normStr(item.title);
			if (doi) snap.byDoi.set(doi, stamped);
			if (key) snap.byCitekey.set(key, stamped);
			if (url) snap.byUrl.set(url, stamped);
			if (title) snap.byTitle.set(title, stamped);
		}
	} catch {
		// Bozuk envanter yoksayılır; taze birleştirme devam eder.
	}
	return snap;
}

/**
 * `assembleThesis` sonrasında `unknown` olarak sıfırlanan girdilere önceki damgalı
 * bütünlük (`integrity`) değerlerini geri yazar.
 */
export function restoreThesisInventoryIntegrity(
	workspace: string,
	slug: string,
	snapshot: IntegritySnapshot,
	inventoryRelPath?: string,
): number {
	if (
		snapshot.byDoi.size === 0 &&
		snapshot.byCitekey.size === 0 &&
		snapshot.byUrl.size === 0 &&
		snapshot.byTitle.size === 0
	) {
		return 0;
	}
	const invPath = resolveInventoryPath(workspace, slug, inventoryRelPath);
	if (!existsSync(invPath)) return 0;
	try {
		const raw = JSON.parse(readFileSync(invPath, "utf8")) as Record<string, unknown>;
		let restored = 0;
		const patchList = (list: unknown): void => {
			if (!Array.isArray(list)) return;
			for (const entry of list) {
				if (!entry || typeof entry !== "object") continue;
				const rec = entry as Record<string, unknown>;
				if (isStampedIntegrity(rec.integrity)) continue;
				const doi = normDoi(rec.doi);
				const key = normStr(rec.citekey);
				const url = normStr(rec.url);
				const title = normStr(rec.title);
				const hit =
					(doi ? snapshot.byDoi.get(doi) : undefined) ??
					(key ? snapshot.byCitekey.get(key) : undefined) ??
					(url ? snapshot.byUrl.get(url) : undefined) ??
					(title ? snapshot.byTitle.get(title) : undefined);
				if (hit) {
					rec.integrity = hit;
					restored += 1;
				}
			}
		};
		patchList(raw.sources);
		patchList(raw.records);
		if (restored > 0) {
			writeFileSync(invPath, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
		}
		return restored;
	} catch {
		return 0;
	}
}
