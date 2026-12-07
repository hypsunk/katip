import type { CslAuthorInput, CslAuthorName, CslDate, CslJsonItem, CslLocale, CslRecordInput } from "./csl-formatter.mjs";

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
	readonly numberShort: string;
	readonly patentTerm: string;
	readonly pageSingle: string;
	readonly pageMultiple: string;
	readonly pageVancouver: string;
	readonly editorSingle: string;
	readonly editorMultiple: string;
	readonly editorIsnad: string;
	readonly editorVancouverSingle: string;
	readonly editorVancouverMultiple: string;
	readonly translatorShort: string;
	readonly translatorIsnad: string;
	readonly bcePrefix: string;
	readonly bceSuffix: string;
	readonly seasons: readonly string[];
	readonly monthsLong: readonly string[];
	readonly monthsIeee: readonly string[];
	readonly genericTypes: Readonly<Record<string, string>>;
}

export interface ParsedDateParts {
	year: number | null;
	month: number | null;
	day: number | null;
	season: number | null;
	endYear: number | null;
	endMonth: number | null;
	endDay: number | null;
	endSeason: number | null;
	raw: string | null;
}

export interface SanitizedCslItem {
	id: string;
	type: string;
	title: string;
	author: CslAuthorName[];
	editor: CslAuthorName[];
	translator: CslAuthorName[];
	issued: CslDate | null;
	accessed: CslDate | null;
	status: string;
	containerTitle: string;
	publisher: string;
	publisherPlace: string;
	edition: string;
	genre: string;
	volume: string;
	issue: string;
	number: string;
	page: string;
	DOI: string;
	URL: string;
}

export declare const NAME_PARTICLES: ReadonlySet<string>;
export declare const NAME_SUFFIXES: ReadonlySet<string>;
export declare const NUMERIC_ONLY_RE: RegExp;
export declare const CONSONANT_INITIALS_RE: RegExp;

export declare function cleanCslOutput(text: unknown): string;
export declare function getLocale(locale: CslLocale): CslLocaleData;
export declare function getCollator(locale: CslLocale): Intl.Collator;
export declare function pad2(n: number): string;
export declare function quoteText(text: string, loc: CslLocaleData): string;
export declare function caseFoldName(text: string, localeCode?: string): string;
export declare function foldIdKey(text: string): string;
export declare function isAllCapsWord(text: unknown): boolean;
export declare function safeCacheKey(style: string, locale: string, payload: unknown, extra?: string): string | null;
export declare function sanitizeName(name: unknown): CslAuthorName | null;
export declare function displayFamily(author: CslAuthorName | null | undefined): string;
export declare function parseDateParts(dateObj: unknown): ParsedDateParts | null;
export declare function sanitizeItem(item: CslJsonItem | null | undefined): SanitizedCslItem;
export declare function capitalizeFirst(text: string, localeCode: string): string;
export declare function capitalizeAllWords(text: string, localeCode: string): string;
export declare function titleCaseEn(text: string, localeCode: string): string;
export declare function formatYearNumber(year: number | null, loc?: CslLocaleData): string;
export declare function formatTextDate(dateObj: CslDate | null, loc: CslLocaleData, ieeeMode?: boolean): string;
export declare function formatMonthShortYear(dateObj: CslDate | null, loc: CslLocaleData): string;
export declare function formatYearOnly(dateObj: CslDate | null, loc?: CslLocaleData): string;
export declare function dateSortParts(item: SanitizedCslItem, fullDate: boolean): { group: number; key: string };
export declare function formatOrdinal(value: string, loc: CslLocaleData): string;
export declare function formatPageRange(page: string, loc: CslLocaleData, expand?: boolean): string;
export declare function pageLabel(page: string, loc: CslLocaleData, vancouver?: boolean): string;
export declare function appendPunct(text: string, punct: string, piq: boolean): string;
export declare function joinWithPunct(parts: readonly string[], punct: string, piq: boolean): string;
export declare function splitNonDroppingParticles(family: string): { particles: string; main: string };
export declare function initializeGiven(given: string, withPeriods: boolean, allCapsFamily?: boolean): string;
export declare function shortAuthorName(author: CslAuthorName, withGivenInitials?: boolean): string;
export declare function yearSuffixLabel(idx: number): string;
export declare function compareYearSuffix(sa: string, sb: string): number;
export declare function disambiguateEtAlCounts(
	items: readonly SanitizedCslItem[],
	renderSig: (item: SanitizedCslItem, useFirst: number) => string,
	fullAuthorKey: (item: SanitizedCslItem) => string,
): Map<string, number>;
export declare function cleanTextOnly(value: unknown): string | null;
export declare function cleanString(value: unknown): string | null;
export declare function parseCslAuthorName(raw: CslAuthorInput | null | undefined): CslAuthorName | null;
export declare function extractIssued(record: CslRecordInput | null | undefined): CslDate | null;
export declare function extractAccessed(record: CslRecordInput | null | undefined): CslDate | null;
