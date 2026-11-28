export type CslStyle = "apa" | "isnad" | "ieee" | "numeric" | "vancouver";
export type CslLocale = "tr-TR" | "en-US";

export declare const CSL_STYLES: readonly ["apa", "isnad", "ieee", "numeric", "vancouver"];
export declare const DEFAULT_CSL_LOCALE = "tr-TR";
export declare const SUPPORTED_CSL_LOCALES: readonly ["tr-TR", "en-US"];

export interface CslAuthorName {
	family?: string;
	given?: string;
	literal?: string;
}

export interface CslDate {
	"date-parts"?: (number | string)[][];
	raw?: string;
	literal?: string;
}

export interface CslJsonItem {
	id: string;
	type: string;
	title: string;
	author?: CslAuthorName[];
	issued?: CslDate;
	accessed?: CslDate;
	"container-title"?: string;
	publisher?: string;
	"publisher-place"?: string;
	edition?: string;
	genre?: string;
	volume?: string;
	issue?: string;
	page?: string;
	DOI?: string;
	URL?: string;
	PMID?: string;
	PMCID?: string;
	"citation-key"?: string;
}

export interface CslRecordInput {
	id?: string | null;
	citekey?: string | null;
	"citation-key"?: string | null;
	title?: string | null;
	authors?: readonly (string | { family?: string; given?: string; literal?: string; name?: string })[] | null;
	author?: readonly (string | { family?: string; given?: string; literal?: string; name?: string })[] | null;
	year?: number | string | null;
	issued?: CslDate | null;
	accessed?: CslDate | string | null;
	venue?: string | null;
	journal?: string | null;
	"container-title"?: string | null;
	"collection-title"?: string | null;
	publisher?: string | null;
	"publisher-place"?: string | null;
	publisherPlace?: string | null;
	edition?: string | number | null;
	genre?: string | null;
	volume?: string | number | null;
	issue?: string | number | null;
	number?: string | number | null;
	pages?: string | null;
	page?: string | null;
	doi?: string | null;
	DOI?: string | null;
	doiUrl?: string | null;
	url?: string | null;
	URL?: string | null;
	publisherUrl?: string | null;
	pmid?: string | null;
	PMID?: string | null;
	pmcid?: string | null;
	PMCID?: string | null;
	type?: string | null;
	abstract?: string | null;
}

export type CitationIndexMap = Map<string, number> | Record<string, number>;

export interface FormatCitationClusterOptions {
	style?: string | null;
	locale?: string | null;
	indexMap?: CitationIndexMap | null;
}

export interface FormatBibliographyOptions {
	style?: string | null;
	locale?: string | null;
	indexMap?: CitationIndexMap | null;
	nosort?: boolean;
}

export interface FormattedBibliographyEntry {
	id: string;
	index: number;
	text: string;
}

export interface FormattedBibliographyResult {
	style: CslStyle;
	locale: CslLocale;
	entries: FormattedBibliographyEntry[];
	text: string;
}

export declare function normalizeCitationStyle(raw?: string | null, fallback?: CslStyle): CslStyle;

export declare function normalizeCslLocale(raw?: string | null): CslLocale;

export declare function parseCslAuthorName(
	raw: string | { family?: string; given?: string; literal?: string; name?: string } | null | undefined,
): CslAuthorName | null;

export declare function recordToCslItem(record: CslRecordInput, id?: string): CslJsonItem;

export declare function formatCitationCluster(
	items: readonly (CslRecordInput | CslJsonItem)[] | CslRecordInput | CslJsonItem,
	options?: FormatCitationClusterOptions,
): string;

export declare function formatBibliography(
	items: readonly (CslRecordInput | CslJsonItem)[],
	options?: FormatBibliographyOptions,
): FormattedBibliographyResult;

export declare function formatSingleReference(
	entry: CslRecordInput | CslJsonItem,
	options?: FormatBibliographyOptions,
): string;
