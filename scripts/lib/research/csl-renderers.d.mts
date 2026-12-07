import type { CslJsonItem, CslLocale, FormattedBibliographyEntry } from "./csl-formatter.mjs";
export type { CslLocaleData, SanitizedCslItem } from "./csl-utils.mjs";
export {
	appendPunct,
	capitalizeFirst,
	cleanCslOutput,
	formatMonthShortYear,
	formatOrdinal,
	formatPageRange,
	formatTextDate,
	formatYearOnly,
	getLocale,
	initializeGiven,
	joinWithPunct,
	NAME_PARTICLES,
	NUMERIC_ONLY_RE,
	pageLabel,
	quoteText,
	sanitizeItem,
	titleCaseEn,
} from "./csl-utils.mjs";

export interface RenderClusterOptions {
	suppressAuthor?: boolean;
}

export declare function renderApaCitationCluster(
	cslItems: readonly CslJsonItem[],
	locale: CslLocale,
	options?: RenderClusterOptions,
): string;

export declare function renderApaBibliography(
	cslItems: readonly CslJsonItem[],
	locale: CslLocale,
	nosort?: boolean,
): FormattedBibliographyEntry[];

export declare function renderIsnadCitationCluster(
	cslItems: readonly CslJsonItem[],
	locale: CslLocale,
	options?: RenderClusterOptions,
): string;

export declare function renderIsnadBibliography(
	cslItems: readonly CslJsonItem[],
	locale: CslLocale,
	nosort?: boolean,
): FormattedBibliographyEntry[];
