// Uzlaştırma aşamasında ön baskı ↔ hakemli yayın indirgeme ve külliyat düzeyinde
// ORCID/baş harf yazar kanonikleştirmesi.
import {
	canonicalizeCorpusAuthors,
	extractAuthorProfiles,
} from "../../../scripts/lib/research/author-identity.mjs";
import { mergePreprintIntoPublishedRecord } from "../../../scripts/lib/research/inventory-biblio.mjs";
import {
	collapsePreprintPairs,
	extractPreprintLinks,
	type PreprintPairReason,
} from "../../../scripts/lib/research/preprint-linker.mjs";
import type { CanonicalRecord } from "../../../scripts/lib/research/index.mjs";

const HYDRATED_FP = new WeakMap<CanonicalRecord, string>();

function hydrationFingerprint(record: CanonicalRecord): string {
	const raw = record as CanonicalRecord & Record<string, unknown>;
	const authors = Array.isArray(record.authors) ? record.authors.join("\x1f") : "";
	const ft = Array.isArray(raw.fullTextUrls) ? raw.fullTextUrls.join("\x1f") : "";
	const profiles = Array.isArray(raw.authorProfiles) ? raw.authorProfiles.length : 0;
	return `${record.doi ?? ""}\0${record.url ?? ""}\0${record.arxivId ?? ""}\0${record.venue ?? ""}\0${record.preprintOfDoi ?? ""}\0${record.publishedVersionDoi ?? ""}\0${record.isPreprint ? 1 : 0}\0${profiles}\0${authors}\0${ft}`;
}

/**
 * Eski envanter kayıtları veya ham `extraRecords` üzerinde eksik kalmış ön baskı
 * bağlantısı (`published`, `relation["is-preprint-of"]`, `vor.vorDoi`) ve
 * `authorProfiles` alanlarını tamamlar. Değişmeyen kayıtları yeniden ayrıştırmaz.
 */
export function hydratePreprintAndAuthorMetadata(records: CanonicalRecord[]): CanonicalRecord[] {
	return records.map((record) => {
		const raw = record as CanonicalRecord & Record<string, unknown>;
		const hasRawLinkHints = raw.published !== undefined || raw.relation !== undefined || raw.vor !== undefined || raw.authorships !== undefined || raw.author !== undefined;
		const fp = !hasRawLinkHints ? hydrationFingerprint(record) : "";
		if (!hasRawLinkHints && HYDRATED_FP.get(record) === fp) {
			return record;
		}
		const links = extractPreprintLinks(raw);
		const profiles = extractAuthorProfiles(raw);
		const next: CanonicalRecord = {
			...record,
			...(profiles.length > 0 ? { authors: profiles.map((p) => p.canonicalName), authorProfiles: profiles } : {}),
			preprintOfDoi: record.preprintOfDoi ?? links.preprintOfDoi ?? null,
			publishedVersionDoi: record.publishedVersionDoi ?? links.publishedVersionDoi ?? null,
			isPreprint: Boolean(record.isPreprint || links.isPreprint),
		};
		if (!hasRawLinkHints) HYDRATED_FP.set(next, hydrationFingerprint(next));
		return next;
	});
}

/**
 * Uzlaştırılmış envanter üzerinde eşleşen ön baskı ↔ hakemli yayın çiftlerini tek
 * hakemli kayda indirger ve tüm külliyatın yazar adları ile `authorProfiles`
 * kayıtlarını ORCID ve Türkçe duyarlı baş harf eşleşmesiyle birleştirir.
 */
export function reconcilePreprintsAndAuthors(records: CanonicalRecord[]): {
	records: CanonicalRecord[];
	preprintsCollapsed: number;
	pairs: Array<{ publishedDoi?: string; preprintDoi?: string; reason: PreprintPairReason }>;
} {
	const hydrated = hydratePreprintAndAuthorMetadata(records);
	const collapsed = collapsePreprintPairs(
		hydrated as Array<CanonicalRecord & Record<string, unknown>>,
		(published, preprint) => {
			mergePreprintIntoPublishedRecord(published, preprint);
		},
	);
	const unified = canonicalizeCorpusAuthors(collapsed.records) as CanonicalRecord[];
	return {
		records: unified,
		preprintsCollapsed: collapsed.collapsedCount,
		pairs: collapsed.pairs,
	};
}
