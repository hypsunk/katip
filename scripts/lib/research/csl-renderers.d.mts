import type { CslAuthorName, CslDate, CslJsonItem, CslLocale, FormattedBibliographyEntry } from "./csl-formatter.mjs";

export interface CslLocaleData {
	readonly code: CslLocale;
	readonly punctuationInQuote: boolean;
	readonly openQuote: string;
	readonly closeQuote: string;
	readonly pageRangeDelimiter: string;
	readonly and: string;
	readonly etAl: string;
	readonly etAlVancouver: string;
	readonly noDateShort: string;
	readonly noDateIsnad: string;
	readonly inTerm: string;
	readonly inVancouver: string;
	readonly onTerm: string;
	readonly retrieved: string;
	readonly from: string;
	readonly accessed: string;
	readonly accessedVancouver: string;
	readonly availableAt: string;
	readonly availableAtVancouver: string;
	readonly online: string;
	readonly internet: string;
	readonly editionShort: string;
	readonly editionIsnad: string;
	readonly volumeShort: string;
	readonly issueShort: string;
	readonly issueLong: string;
	readonly pageSingle: string;
	readonly pageMultiple: string;
	readonly pageVancouver: string;
	readonly editorSingle: string;
	readonly editorMultiple: string;
	readonly editorIsnad: string;
	readonly monthsLong: readonly string[];
	readonly monthsIeee: readonly string[];
	readonly genericTypes: Readonly<Record<string, string>>;
}

export interface SanitizedCslItem {
	id: string;
	type: string;
	title: string;
	author: CslAuthorName[];
	editor: CslAuthorName[];
	issued: CslDate | null;
	accessed: CslDate | null;
	containerTitle: string;
	publisher: string;
	publisherPlace: string;
	edition: string;
	genre: string;
	volume: string;
	issue: string;
	page: string;
	DOI: string;
	URL: string;
}

export declare const NAME_PARTICLES: ReadonlySet<string>;
export declare const NUMERIC_ONLY_RE: RegExp;

export declare function cleanCslOutput(text: string): string;
export declare function getLocale(locale: CslLocale): CslLocaleData;
export declare function quoteText(text: string, loc: CslLocaleData): string;
export declare function sanitizeItem(item: CslJsonItem): SanitizedCslItem;
export declare function capitalizeFirst(text: string, localeCode: string): string;
export declare function titleCaseEn(text: string, localeCode: string): string;
export declare function formatTextDate(dateObj: CslDate | null, loc: CslLocaleData, ieeeMode?: boolean): string;
export declare function formatMonthShortYear(dateObj: CslDate | null, loc: CslLocaleData): string;
export declare function formatYearOnly(dateObj: CslDate | null): string;
export declare function formatOrdinal(value: string, loc: CslLocaleData): string;
export declare function formatPageRange(page: string, loc: CslLocaleData, expand?: boolean): string;
export declare function pageLabel(page: string, loc: CslLocaleData, vancouver?: boolean): string;
export declare function appendPunct(text: string, punct: string, piq: boolean): string;
export declare function joinWithPunct(parts: readonly string[], punct: string, piq: boolean): string;
export declare function initializeGiven(given: string, withPeriods: boolean): string;

export declare function renderApaCitationCluster(cslItems: readonly CslJsonItem[], locale: CslLocale): string;
export declare function renderApaBibliography(
	cslItems: readonly CslJsonItem[],
	locale: CslLocale,
	nosort?: boolean,
): FormattedBibliographyEntry[];

export declare function renderIsnadCitationCluster(cslItems: readonly CslJsonItem[], locale: CslLocale): string;
export declare function renderIsnadBibliography(
	cslItems: readonly CslJsonItem[],
	locale: CslLocale,
	nosort?: boolean,
): FormattedBibliographyEntry[];
