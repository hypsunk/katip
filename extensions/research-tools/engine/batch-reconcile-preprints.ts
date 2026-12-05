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
const RAW_HINT_KEYS = [
	"published", "relation", "vor", "publishedDoi", "journalDoi", "vorDoi", "preprintDoi",
	"DOI", "doi_url", "arxiv_id", "journal", "server",
	"authorships", "author", "creators", "authorList", "contributors",
	"authorString", "firstAuthor", "first_author", "leadSponsor", "organization",
] as const;
const TYPE_KEYS = [
	"type", "type_crossref", "pubType", "publicationType", "publicationTypes", "articleTypes", "studyDesign",
] as const;

function encodeOptStr(v: unknown): string | null {
	if (v === undefined) return "u";
	if (v === null) return "n";
	if (typeof v !== "string") return null;
	return `s${v.length}:${v}`;
}

function encodeOptStrList(v: unknown, allowSingleString: boolean): string | null {
	if (v === undefined) return "u";
	if (v === null) return "n";
	if (typeof v === "string") return allowSingleString ? `s${v.length}:${v}` : null;
	if (!Array.isArray(v)) return null;
	let out = `[${v.length}`;
	for (let i = 0; i < v.length; i += 1) {
		const item = v[i];
		if (typeof item !== "string") return null;
		out += `,${item.length}:${item}`;
	}
	return `${out}]`;
}

function isPlainObject(v: object): boolean {
	const proto = Object.getPrototypeOf(v);
	return proto === Object.prototype || proto === null;
}

function encodeAuthorProfiles(v: unknown): string | null {
	if (v === undefined) return "u";
	if (v === null) return "n";
	if (!Array.isArray(v)) return null;
	let out = `[${v.length}`;
	for (let i = 0; i < v.length; i += 1) {
		const item = v[i];
		if (!item || typeof item !== "object" || Array.isArray(item) || !isPlainObject(item)) return null;
		const rec = item as Record<string, unknown>;
		for (const key in rec) {
			if (Object.hasOwn(rec, key) && key !== "canonicalName" && key !== "orcid" && key !== "aliases") return null;
		}
		const name = encodeOptStr(rec.canonicalName);
		const orcid = Object.hasOwn(rec, "orcid") ? encodeOptStr(rec.orcid) : "a";
		const aliases = encodeOptStrList(rec.aliases, false);
		if (name === null || orcid === null || aliases === null) return null;
		out += `{${name}|${orcid}|${aliases}}`;
	}
	return `${out}]`;
}

function hydrationFingerprint(record: CanonicalRecord): string | null {
	if (!record || typeof record !== "object" || !isPlainObject(record)) return null;
	const raw = record as CanonicalRecord & Record<string, unknown>;
	for (let i = 0; i < RAW_HINT_KEYS.length; i += 1) {
		if (raw[RAW_HINT_KEYS[i]!] !== undefined) return null;
	}
	if (typeof raw.isPreprint !== "boolean") return null;
	const parts: string[] = [raw.isPreprint ? "1" : "0"];
	for (const field of [raw.doi, raw.doiUrl, raw.url, raw.arxivId, raw.venue, raw.preprintOfDoi, raw.publishedVersionDoi, raw.source]) {
		const enc = encodeOptStr(field);
		if (enc === null) return null;
		parts.push(enc);
	}
	for (let i = 0; i < TYPE_KEYS.length; i += 1) {
		const enc = encodeOptStrList(raw[TYPE_KEYS[i]!], true);
		if (enc === null) return null;
		parts.push(enc);
	}
	const sourcesEnc = encodeOptStrList(raw.sources, false);
	const authorsEnc = encodeOptStrList(raw.authors, false);
	const profilesEnc = encodeAuthorProfiles(raw.authorProfiles);
	if (sourcesEnc === null || authorsEnc === null || profilesEnc === null) return null;
	parts.push(sourcesEnc, authorsEnc, profilesEnc);
	return parts.join("|");
}

/**
 * Eski envanter kayıtları veya ham `extraRecords` üzerinde eksik kalmış ön baskı
 * bağlantısı (`published`, `relation["is-preprint-of"]`, `vor.vorDoi`) ve
 * `authorProfiles` alanlarını tamamlar. Değişmeyen kayıtları yeniden ayrıştırmaz.
 */
export function hydratePreprintAndAuthorMetadata(records: CanonicalRecord[]): CanonicalRecord[] {
	return records.map((record) => {
		const raw = record as CanonicalRecord & Record<string, unknown>;
		const fp = hydrationFingerprint(record);
		if (fp !== null && HYDRATED_FP.get(record) === fp) {
			const copy: CanonicalRecord = { ...record };
			HYDRATED_FP.set(copy, fp);
			return copy;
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
		const nextFp = hydrationFingerprint(next);
		if (nextFp !== null) HYDRATED_FP.set(next, nextFp);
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
