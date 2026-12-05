// A multi-source search returns the same paper from several indexes. Without a
// fingerprint the model reads one paper three times and counts three findings, so
// records are collapsed here before the model ever sees them.
import {
	authorsMatch,
	canonicalizeCorpusAuthors,
	extractAuthorProfiles,
	unifyAuthors,
	type AuthorProfile,
} from "../../../scripts/lib/research/author-identity.mjs";
import {
	foldTurkish,
	normalizeArxivId,
	normalizeDoi,
	normalizePmcid,
	normalizePmid,
	recordFingerprint,
} from "../../../scripts/lib/research/identity.mjs";
import {
	collapsePreprintPairs,
	type PreprintVersionEntry,
} from "../../../scripts/lib/research/preprint-linker.mjs";

export type SourceResult = {
	source: string;
	results?: unknown[];
	returned?: number;
	not_found?: string[];
	[key: string]: unknown;
};

function recordValue(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function numberValue(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
	return undefined;
}

const MERGE_TITLE_STOPWORDS = new Set([
	"a", "an", "the", "of", "on", "in", "for", "and", "or", "to", "with", "from",
	"bir", "ve", "ile", "icin", "uzerine", "uzerinde", "de", "da",
]);

function fullTitleTokens(row: Record<string, unknown>): string[] {
	const raw = typeof row.title === "string" ? row.title : typeof row.orderTitle === "string" ? row.orderTitle : "";
	if (!raw.trim()) return [];
	return foldTurkish(raw)
		.replace(/[^\p{L}\p{N}\s]/gu, " ")
		.split(/\s+/)
		.filter((w) => w && !MERGE_TITLE_STOPWORDS.has(w));
}

function extractStrongKeys(row: Record<string, unknown>): string[] {
	const keys: string[] = [];
	const doi = normalizeDoi(row.doi) ?? normalizeDoi(row.doiUrl) ?? normalizeDoi(row.DOI);
	if (doi) keys.push(`doi:${doi}`);
	else {
		const rawDoi = typeof row.doi === "string" ? row.doi.trim().toLowerCase() : typeof row.DOI === "string" ? row.DOI.trim().toLowerCase() : "";
		if (rawDoi.startsWith("10.") && rawDoi.includes("/") && !/\s/.test(rawDoi)) keys.push(`rawdoi:${rawDoi}`);
	}
	const arxiv = normalizeArxivId(row.arxivId) ?? normalizeArxivId(row.arxiv_id);
	if (arxiv) keys.push(`arxiv:${arxiv}`);
	const pmid = normalizePmid(row.pmid);
	if (pmid) keys.push(`pmid:${pmid}`);
	const pmcid = normalizePmcid(row.pmcid);
	if (pmcid) keys.push(`pmcid:${pmcid}`);
	return keys;
}

function hasConflictingStrongKeys(keysA: string[], keysB: string[]): boolean {
	if (!keysA.length || !keysB.length) return false;
	const byKind = new Map<string, string>();
	for (const k of keysA) {
		const sep = k.indexOf(":");
		if (sep <= 0) continue;
		const kind = k.slice(0, sep) === "rawdoi" ? "doi" : k.slice(0, sep);
		byKind.set(kind, k.slice(sep + 1));
	}
	for (const k of keysB) {
		const sep = k.indexOf(":");
		if (sep <= 0) continue;
		const kind = k.slice(0, sep) === "rawdoi" ? "doi" : k.slice(0, sep);
		const prev = byKind.get(kind);
		if (prev !== undefined && prev !== k.slice(sep + 1)) return true;
	}
	return false;
}

function rowYear(row: Record<string, unknown>): number | undefined {
	const direct = numberValue(row.year) ?? numberValue(row.publicationYear) ?? numberValue(row.pubYear);
	if (direct !== undefined && direct >= 1500 && direct <= 3000) return Math.trunc(direct);
	const pubDate = typeof row.publicationDate === "string" ? row.publicationDate : typeof row.date === "string" ? row.date : "";
	const m = /^(\d{4})\b/.exec(pubDate.trim());
	return m ? Number(m[1]) : undefined;
}

function rowCitations(row: Record<string, unknown>): number {
	return numberValue(row.citationCount) ?? numberValue(row.citedByCount) ?? 0;
}

function nativeRowId(row: Record<string, unknown>): string | undefined {
	for (const key of ["harmanId", "tezNo", "trDizinId", "paperId", "openalexId", "id"] as const) {
		const val = row[key];
		if (typeof val === "string" && val.trim()) return `${key}:${val.trim()}`;
		if (typeof val === "number" && Number.isFinite(val)) return `${key}:${val}`;
	}
	return undefined;
}

function isMissingField(value: unknown): boolean {
	return value === undefined || value === null || (typeof value === "string" && value.trim() === "");
}

const BACKFILL_KEYS = [
	"doi", "doiUrl", "pdfUrl", "openAccessPdf", "pdfViewerUrl", "oaStatus",
	"abstract", "abstractTr", "abstractEn", "venue", "journal", "container",
	"year", "publicationYear", "publicationDate", "pmid", "pmcid", "arxivId",
	"keywords", "publishedVersionDoi", "preprintOfDoi",
] as const;

const MAX_COUNT_KEYS = ["citationCount", "influentialCitationCount", "citedByCount"] as const;

const PREPRINT_OMIT_BACKFILL_KEYS: ReadonlySet<string> = new Set([
	"doi", "doiUrl", "publishedVersionDoi", "preprintOfDoi",
]);

function backfillFields(
	target: Record<string, unknown>,
	incoming: Record<string, unknown>,
	omitKeys?: ReadonlySet<string>,
): void {
	if (incoming.isRetracted === true) target.isRetracted = true;
	if (incoming.isOpenAccess === true) target.isOpenAccess = true;
	else if (target.isOpenAccess === undefined && typeof incoming.isOpenAccess === "boolean") target.isOpenAccess = incoming.isOpenAccess;
	for (const key of MAX_COUNT_KEYS) {
		const incNum = numberValue(incoming[key]);
		if (incNum === undefined) continue;
		const curNum = numberValue(target[key]);
		if (curNum === undefined || incNum > curNum) target[key] = incNum;
	}
	for (const key of BACKFILL_KEYS) {
		if (omitKeys?.has(key)) continue;
		const val = incoming[key];
		if (isMissingField(target[key]) && !isMissingField(val)) target[key] = val;
	}
}

export type MergedRecord = Record<string, unknown> & {
	sources: string[];
	fingerprint: string;
	alsoIn: string[];
	authorProfiles?: AuthorProfile[];
	preprintOfDoi?: string | null;
	preprintVersions?: PreprintVersionEntry[];
};

const TR_COLLATOR = new Intl.Collator("tr");

function surnameTokensOf(profile: AuthorProfile): string[] {
	const out: string[] = [];
	const pushToken = (rawToken: string, minLen = 1): void => {
		const key = rawToken
			.replace(/[.,;]+$/g, "")
			.normalize("NFKD")
			.replace(/[\u0300-\u036f]/g, "")
			.replace(/ı/g, "i")
			.replace(/İ/g, "i")
			.toLowerCase();
		if (key.length >= minLen && !out.includes(key)) out.push(key);
	};
	const addName = (raw: string | undefined): void => {
		const trimmed = (raw ?? "").trim();
		if (!trimmed) return;
		if (trimmed.includes(",")) { pushToken(trimmed.split(",")[0]!.trim(), 1); return; }
		const firstSpace = trimmed.indexOf(" ");
		if (firstSpace < 0) { pushToken(trimmed, 1); return; }
		pushToken(trimmed.slice(0, firstSpace), 1);
		pushToken(trimmed.slice(trimmed.lastIndexOf(" ") + 1), 1);
	};
	addName(profile.canonicalName);
	for (const alias of profile.aliases ?? []) addName(alias);
	return out;
}

function mergeAuthorsOnRecord(
	target: MergedRecord,
	incoming: Record<string, unknown>,
	precomputedIncoming?: AuthorProfile[],
): void {
	const targetProfiles = Array.isArray(target.authorProfiles) ? target.authorProfiles : extractAuthorProfiles(target);
	const incomingProfiles = precomputedIncoming ?? extractAuthorProfiles(incoming);
	if (incomingProfiles.length === 0) return;
	if (targetProfiles.length === 0) {
		target.authors = incomingProfiles.map((p) => p.canonicalName);
		target.authorProfiles = incomingProfiles;
		return;
	}
	const useIndex = targetProfiles.length * incomingProfiles.length > 36;
	let byOrcid: Map<string, AuthorProfile> | undefined;
	let byFamily: Map<string, AuthorProfile[]> | undefined;
	if (useIndex) {
		byOrcid = new Map();
		byFamily = new Map();
		for (const iProf of incomingProfiles) {
			if (iProf.orcid && !byOrcid.has(iProf.orcid)) byOrcid.set(iProf.orcid, iProf);
			for (const key of surnameTokensOf(iProf)) {
				const bucket = byFamily.get(key);
				if (bucket) bucket.push(iProf);
				else byFamily.set(key, [iProf]);
			}
		}
	}
	const enriched = targetProfiles.map((tProf) => {
		let match: AuthorProfile | undefined;
		if (useIndex) {
			if (tProf.orcid) {
				const oHit = byOrcid!.get(tProf.orcid);
				if (oHit && authorsMatch(tProf, oHit)) match = oHit;
			}
			if (!match) {
				const seen = new Set<AuthorProfile>();
				for (const key of surnameTokensOf(tProf)) {
					const bucket = byFamily!.get(key);
					if (!bucket) continue;
					for (const iProf of bucket) {
						if (seen.has(iProf)) continue;
						seen.add(iProf);
						if (authorsMatch(tProf, iProf)) { match = iProf; break; }
					}
					if (match) break;
				}
			}
		} else {
			match = incomingProfiles.find((iProf) => authorsMatch(tProf, iProf));
		}
		return match ? (unifyAuthors([tProf, match]).authorProfiles[0] ?? tProf) : tProf;
	});
	target.authors = enriched.map((p) => p.canonicalName);
	target.authorProfiles = enriched;
}

// Keeps the first record seen for a fingerprint and records which other sources
// carried it, so a paper's index coverage becomes visible instead of duplicated.
export function mergeSourceResults(
	sources: SourceResult[],
	options: { limit?: number } = {},
): {
	results: MergedRecord[];
	duplicates: number;
	preprintsCollapsed: number;
	bySource: Record<string, number>;
	totalCounts: Record<string, number | undefined>;
} {
	const byFingerprint = new Map<string, MergedRecord>();
	const strongKeysByFingerprint = new Map<string, string[]>();
	const keyToPrimary = new Map<string, string>();
	const byFullTitle = new Map<string, MergedRecord[]>();
	// Channel labels are what the model asked for; the index behind a channel is what
	// supports the record. A preprint topic row arrives through Europe PMC, so a DOI
	// seen as `europepmc` and as `biorxiv` is one index, not two.
	const indexIdsByFingerprint = new Map<string, Set<string>>();
	const bySource: Record<string, number> = {};
	const totalCounts: Record<string, number | undefined> = {};
	let duplicates = 0;
	let collisionSeq = 0;

	for (const source of sources) {
		const rows = Array.isArray(source.results) ? source.results : [];
		const indexId = recordValue(source.provenance).resolvedVia === "europepmc" ? "europepmc" : source.source;
		if (typeof source.totalCount === "number") totalCounts[source.source] = source.totalCount;
		bySource[source.source] = Array.isArray(source.results) ? source.results.length : 0;
		for (const row of rows) {
			const baseFingerprint = recordFingerprint(row);
			if (!baseFingerprint) continue;
			const rowObj = recordValue(row);
			const strongKeys = extractStrongKeys(rowObj);
			if (baseFingerprint.startsWith("doi:")) strongKeys.unshift(baseFingerprint);
			const tokens = fullTitleTokens(rowObj);
			const fullTitle = tokens.join(" ");
			const isStrongTitle = tokens.length >= 2 || fullTitle.length >= 12;

			let existing: MergedRecord | undefined;
			for (const k of strongKeys) {
				const pk = keyToPrimary.get(k);
				if (pk) { existing = byFingerprint.get(pk); break; }
			}
			let cachedProfiles: AuthorProfile[] | undefined;
			const getProfiles = (): AuthorProfile[] => {
				if (cachedProfiles === undefined) cachedProfiles = extractAuthorProfiles(rowObj);
				return cachedProfiles;
			};
			if (!existing && fullTitle && isStrongTitle) {
				const candidates = byFullTitle.get(fullTitle);
				if (candidates && candidates.length > 0) {
					const incYear = rowYear(rowObj);
					const incFirst = getProfiles()[0];
					const incNative = nativeRowId(rowObj);
					for (const cand of candidates) {
						const candKeys = strongKeysByFingerprint.get(cand.fingerprint) ?? extractStrongKeys(cand);
						if (hasConflictingStrongKeys(strongKeys, candKeys)) continue;
						const cYear = rowYear(cand);
						if (incYear !== undefined && cYear !== undefined && incYear !== cYear) continue;
						const cFirst = cand.authorProfiles?.[0];
						if (incFirst && cFirst && !authorsMatch(incFirst, cFirst, { allowSurnameOnly: true })) continue;
						const cNative = nativeRowId(cand);
						if (cand.sources.includes(source.source) && incNative && cNative && incNative !== cNative) continue;
						existing = cand;
						break;
					}
				}
			}

			if (existing) {
				duplicates += 1;
				if (!existing.sources.includes(source.source)) existing.sources.push(source.source);
				indexIdsByFingerprint.get(existing.fingerprint)?.add(indexId);
				for (const k of strongKeys) keyToPrimary.set(k, existing.fingerprint);
				if (fullTitle) {
					const bucket = byFullTitle.get(fullTitle);
					if (!bucket) byFullTitle.set(fullTitle, [existing]);
					else if (!bucket.includes(existing)) bucket.push(existing);
				}
				backfillFields(existing, rowObj);
				strongKeysByFingerprint.set(existing.fingerprint, extractStrongKeys(existing));
				mergeAuthorsOnRecord(existing, rowObj, cachedProfiles);
				continue;
			}
			const fingerprint = byFingerprint.has(baseFingerprint) ? `${baseFingerprint}#${++collisionSeq}` : baseFingerprint;
			const profiles = getProfiles();
			const merged: MergedRecord = {
				...rowObj,
				...(profiles.length > 0 ? { authors: profiles.map((p) => p.canonicalName), authorProfiles: profiles } : {}),
				fingerprint,
				sources: [source.source],
				alsoIn: [],
			};
			byFingerprint.set(fingerprint, merged);
			strongKeysByFingerprint.set(fingerprint, strongKeys);
			for (const k of strongKeys) keyToPrimary.set(k, fingerprint);
			if (fullTitle) {
				const bucket = byFullTitle.get(fullTitle);
				if (bucket) bucket.push(merged);
				else byFullTitle.set(fullTitle, [merged]);
			}
			indexIdsByFingerprint.set(fingerprint, new Set([indexId]));
		}
	}

	const collapsed = collapsePreprintPairs([...byFingerprint.values()], (published, preprint) => {
		const pubIndexes = indexIdsByFingerprint.get(published.fingerprint);
		const preIndexes = indexIdsByFingerprint.get(preprint.fingerprint);
		if (pubIndexes && preIndexes) {
			for (const idx of preIndexes) pubIndexes.add(idx);
		}
		backfillFields(published, preprint, PREPRINT_OMIT_BACKFILL_KEYS);
	});

	const preprintsCollapsed = collapsed.collapsedCount;
	duplicates += preprintsCollapsed;

	const merged = canonicalizeCorpusAuthors(collapsed.records) as MergedRecord[];
	const sortEntries = new Array<{ record: MergedRecord; coverage: number; citations: number; year: number; title: string }>(merged.length);
	for (let i = 0; i < merged.length; i += 1) {
		const record = merged[i]!;
		record.alsoIn = record.sources.slice(1);
		sortEntries[i] = {
			record,
			coverage: indexIdsByFingerprint.get(record.fingerprint)?.size ?? 0,
			citations: rowCitations(record),
			year: rowYear(record) ?? 0,
			title: String(record.title ?? ""),
		};
	}

	// Deterministic order: papers carried by more indexes first, then citations,
	// then newest, then Turkish-collated title.
	sortEntries.sort((left, right) => {
		const coverage = right.coverage - left.coverage;
		if (coverage !== 0) return coverage;
		const citations = right.citations - left.citations;
		if (citations !== 0) return citations;
		const year = right.year - left.year;
		if (year !== 0) return year;
		return TR_COLLATOR.compare(left.title, right.title);
	});
	for (let i = 0; i < sortEntries.length; i += 1) merged[i] = sortEntries[i]!.record;

	const hasFiniteLimit = options.limit !== undefined && Number.isFinite(options.limit);
	const results = hasFiniteLimit
		? options.limit! <= 0
			? []
			: merged.slice(0, Math.floor(options.limit!))
		: merged;
	return {
		results,
		duplicates,
		preprintsCollapsed,
		bySource,
		totalCounts,
	};
}
