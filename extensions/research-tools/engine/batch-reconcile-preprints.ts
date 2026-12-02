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

/**
 * Eski envanter kayıtları veya ham `extraRecords` üzerinde eksik kalmış ön baskı
 * bağlantısı (`published`, `relation["is-preprint-of"]`, `vor.vorDoi`) ve
 * `authorProfiles` alanlarını tamamlar.
 */
export function hydratePreprintAndAuthorMetadata(records: CanonicalRecord[]): CanonicalRecord[] {
	return records.map((record) => {
		const raw = record as CanonicalRecord & Record<string, unknown>;
		const links = extractPreprintLinks(raw);
		const profiles = extractAuthorProfiles(raw);
		const next: CanonicalRecord = {
			...record,
			...(profiles.length > 0 ? { authors: profiles.map((p) => p.canonicalName), authorProfiles: profiles } : {}),
			preprintOfDoi: record.preprintOfDoi ?? links.preprintOfDoi ?? null,
			publishedVersionDoi: record.publishedVersionDoi ?? links.publishedVersionDoi ?? null,
			isPreprint: Boolean(record.isPreprint || links.isPreprint),
		};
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
