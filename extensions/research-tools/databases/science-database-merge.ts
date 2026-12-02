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
import { recordFingerprint } from "../../../scripts/lib/research/identity.mjs";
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

export type MergedRecord = Record<string, unknown> & {
	sources: string[];
	fingerprint: string;
	alsoIn: string[];
	authorProfiles?: AuthorProfile[];
	preprintOfDoi?: string | null;
	preprintVersions?: PreprintVersionEntry[];
};

function mergeAuthorsOnRecord(target: MergedRecord, incoming: Record<string, unknown>): void {
	const targetProfiles = extractAuthorProfiles(target);
	const incomingProfiles = extractAuthorProfiles(incoming);
	if (incomingProfiles.length === 0) return;
	if (targetProfiles.length === 0) {
		target.authors = incomingProfiles.map((p) => p.canonicalName);
		target.authorProfiles = incomingProfiles;
		return;
	}
	const enriched = targetProfiles.map((tProf) => {
		const match = incomingProfiles.find((iProf) => authorsMatch(tProf, iProf));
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
	// Channel labels are what the model asked for; the index behind a channel is what
	// supports the record. A preprint topic row arrives through Europe PMC, so a DOI
	// seen as `europepmc` and as `biorxiv` is one index, not two.
	const indexIdsByFingerprint = new Map<string, Set<string>>();
	const bySource: Record<string, number> = {};
	const totalCounts: Record<string, number | undefined> = {};
	let duplicates = 0;

	for (const source of sources) {
		const rows = Array.isArray(source.results) ? source.results : [];
		const indexId = recordValue(source.provenance).resolvedVia === "europepmc" ? "europepmc" : source.source;
		if (typeof source.totalCount === "number") totalCounts[source.source] = source.totalCount;
		bySource[source.source] = Array.isArray(source.results) ? source.results.length : 0;
		for (const row of rows) {
			const fingerprint = recordFingerprint(row);
			if (!fingerprint) continue;
			const rowObj = recordValue(row);
			const existing = byFingerprint.get(fingerprint);
			if (existing) {
				duplicates += 1;
				if (!existing.sources.includes(source.source)) existing.sources.push(source.source);
				indexIdsByFingerprint.get(fingerprint)?.add(indexId);
				// A later index may know a DOI or metadata field the first record lacked.
				for (const key of [
					"doi",
					"doiUrl",
					"pdfUrl",
					"isOpenAccess",
					"abstract",
					"citationCount",
					"influentialCitationCount",
					"publishedVersionDoi",
					"preprintOfDoi",
				]) {
					const incoming = rowObj[key];
					if (existing[key] === undefined && incoming !== undefined) existing[key] = incoming;
				}
				mergeAuthorsOnRecord(existing, rowObj);
				continue;
			}
			const profiles = extractAuthorProfiles(rowObj);
			const merged: MergedRecord = {
				...rowObj,
				...(profiles.length > 0 ? { authors: profiles.map((p) => p.canonicalName), authorProfiles: profiles } : {}),
				fingerprint,
				sources: [source.source],
				alsoIn: [],
			};
			byFingerprint.set(fingerprint, merged);
			indexIdsByFingerprint.set(fingerprint, new Set([indexId]));
		}
	}

	const collapsed = collapsePreprintPairs([...byFingerprint.values()], (published, preprint) => {
		const pubIndexes = indexIdsByFingerprint.get(published.fingerprint);
		const preIndexes = indexIdsByFingerprint.get(preprint.fingerprint);
		if (pubIndexes && preIndexes) {
			for (const idx of preIndexes) pubIndexes.add(idx);
		}
		for (const key of ["pdfUrl", "isOpenAccess", "abstract", "citationCount", "influentialCitationCount"]) {
			if (published[key] === undefined && preprint[key] !== undefined) {
				published[key] = preprint[key];
			}
		}
	});

	const preprintsCollapsed = collapsed.collapsedCount;
	duplicates += preprintsCollapsed;

	const merged = canonicalizeCorpusAuthors(collapsed.records) as MergedRecord[];
	for (const record of merged) {
		record.alsoIn = record.sources.slice(1);
	}

	// Deterministic order: papers carried by more indexes first (that is evidence
	// the record is well established), then by citation count, then newest, then
	// title. No model call, so the same inputs always give the same list.
	merged.sort((left, right) => {
		const coverage = (indexIdsByFingerprint.get(right.fingerprint)?.size ?? 0) - (indexIdsByFingerprint.get(left.fingerprint)?.size ?? 0);
		if (coverage !== 0) return coverage;
		const citations = (numberValue(right.citationCount) ?? 0) - (numberValue(left.citationCount) ?? 0);
		if (citations !== 0) return citations;
		const year = (numberValue(right.year) ?? 0) - (numberValue(left.year) ?? 0);
		if (year !== 0) return year;
		return String(left.title ?? "").localeCompare(String(right.title ?? ""), "tr");
	});

	const limit = options.limit && options.limit > 0 ? Math.floor(options.limit) : undefined;
	return {
		results: limit ? merged.slice(0, limit) : merged,
		duplicates,
		preprintsCollapsed,
		bySource,
		totalCounts,
	};
}
