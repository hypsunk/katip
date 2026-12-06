export {
	canMergeRecords,
	cloneRecord,
	extractBiblioFields,
	extractOaMetadata,
	isGenericVenue,
	isPreprintDoi,
	linkPreprintRelation,
	mergePreprintIntoPublishedRecord,
	mergeRecordInto,
	preferOaStatus,
	type BiblioFields,
	type OaMetadata,
} from "./inventory-biblio.mjs";
import type { AuthorProfile } from "./author-identity.mjs";
import type { PreprintVersionEntry } from "./preprint-linker.mjs";

export declare const INVENTORY_SCHEMA_VERSION: 1;

export type RecordIntegrity =
	| "clean"
	| "corrected"
	| "expression_of_concern"
	| "retracted"
	| "reinstated"
	| "unknown";

export type CanonicalStudyDesign =
	| "rct"
	| "meta_analysis"
	| "systematic_review"
	| "clinical_trial"
	| "observational"
	| "review"
	| "preprint"
	| "thesis"
	| "article";

export type CanonicalSciDbBlockCategory =
	| "network_reset"
	| "dns_blocked"
	| "isp_blocked"
	| "tls_error"
	| "timeout"
	| "bot_challenge"
	| "http_error"
	| "unknown";

export interface IntegrityNoticeRecord {
	type: string;
	date?: string;
	noticeDoi?: string;
	source?: string;
}

export interface CanonicalRecord {
	recordId: string;
	title: string;
	authors: string[];
	authorProfiles?: AuthorProfile[];
	year: number | null;
	venue: string | null;
	abstract: string | null;
	citationCount: number | null;
	doi: string | null;
	arxivId: string | null;
	pmid: string | null;
	pmcid: string | null;
	url: string | null;
	doiUrl: string | null;
	openAccessPdf: string | null;
	scidbPdf: string | null;
	scidbUrl?: string | null;
	scidbStatus: "found" | "not_found" | "blocked" | "error" | "n/a";
	scidbSkipReason?: "circuit_breaker" | "budget_timeout" | null;
	scidbBlockCategory?: CanonicalSciDbBlockCategory | null;
	scidbBlockReason?: string | null;
	arxivDoiStatus: "found" | "not_found" | "error" | "n/a";
	arxivDoiErrorSource?: string | null;
	arxivDoiFallbackSource?: string | null;
	unpaywallStatus: "oa" | "closed" | "blocked" | "error" | "n/a";
	doiResolution: "existing" | "arxiv" | "crossref" | "openalex" | "unresolved";
	integrity: RecordIntegrity;
	integrityNotices: IntegrityNoticeRecord[];
	sources: string[];
	effectiveIndexes: string[];
	preprintOfDoi: string | null;
	publishedVersionDoi: string | null;
	preprintVersions?: PreprintVersionEntry[];
	publicationTypes?: string[];
	studyDesign?: CanonicalStudyDesign | null;
	isPreprint?: boolean;
	oaStatus?: string | null;
	oaLandingUrl?: string | null;
	referencedWorksCount?: number | null;
	citationAttempted?: boolean;
	abstractEnriched?: boolean;
	volume?: string | null;
	issue?: string | null;
	pages?: string | null;
	type?: string | null;
}

export interface QueryLogEntry {
	stage: "keşif" | "kimlik" | "erişim" | "doğrulama";
	source: string;
	query: string;
	status: "ok" | "empty" | "not_found" | "blocked" | "error" | "n/a";
	returned: number | null;
	used: number | null;
	reason: string;
	effectiveSource?: string;
}

export interface ChannelStat {
	channel: string;
	status: "ok" | "empty" | "blocked" | "error" | "n/a";
	returned: number | null;
	totalCount?: number | null;
	detail: string;
}

export interface ResearchInventory {
	schemaVersion: 1;
	slug: string;
	runId?: string;
	topic: string;
	createdAt: string;
	updatedAt: string;
	queries: {
		englishQuery: string;
		turkishDirect: string;
		turkishSynonym: string | null;
		extraEnglishQueries: string[];
	};
	channelStats: ChannelStat[];
	queryLog: QueryLogEntry[];
	rawCount: number;
	duplicates: number;
	records: CanonicalRecord[];
}

export declare function extractCanonicalRow(
	raw: unknown,
	source: string,
	effectiveIndex?: string,
): CanonicalRecord;

export declare function dedupeCanonicalRecords(
	rows: CanonicalRecord[],
	options?: { collapsePreprints?: boolean },
): { records: CanonicalRecord[]; duplicates: number; preprintsCollapsed: number };

export declare function verifyMetadataMatch(
	candidate: {
		title?: string;
		authors?: unknown[];
		firstAuthor?: string;
		year?: number | string | null;
		publicationYear?: number | null;
		publicationDate?: string;
	},
	target: {
		title: string;
		firstAuthor?: string;
		authors?: string[];
		year?: number | string | null;
	},
): { matched: boolean; score: number; reason: string };

export declare function renderCoverageTableMarkdown(channelStats: ChannelStat[]): string;

export declare function renderQueryLogMarkdown(queryLog: QueryLogEntry[]): string;

export declare function extractDoiFromUrl(url: unknown): string | undefined;

export declare function extractArxivIdFromUrl(url: unknown): string | undefined;

export declare function normalizeComparableUrl(url: unknown): string | undefined;

export interface EnrichableSource {
	id?: string;
	recordId?: string;
	title?: string;
	url?: string | null;
	authors?: string[];
	year?: number | null;
	venue?: string | null;
	doi?: string | null;
	arxivId?: string | null;
	pmid?: string | null;
	pmcid?: string | null;
	volume?: string | null;
	issue?: string | null;
	pages?: string | null;
	type?: string | null;
	integrity?: string;
	aliases?: string[];
}

export declare function enrichSourcesFromInventory<T extends EnrichableSource>(
	sources: T[],
	inventory: ResearchInventory | null | undefined,
): Array<T & EnrichableSource>;

export declare function mergeScopedPublicationSources<T extends EnrichableSource>(
	selectedFromInventory: T[],
	baseSources: T[] | null | undefined,
	inventory: ResearchInventory | null | undefined,
): Array<T & EnrichableSource>;
