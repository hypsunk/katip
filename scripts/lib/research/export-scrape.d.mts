import type { ScrapeRecord } from "./render-scrape.mjs";

export declare const SCRAPE_CSV_HEADERS: readonly string[];

export interface ScrapeCsvOptions {
	bom?: boolean;
}

export interface CitationKeyInput {
	title?: string | null;
	authors?: readonly string[] | null;
	year?: number | null;
}

export declare function allocateCitationKey(record: CitationKeyInput, usedKeys?: Set<string>): string;
export declare function serializeScrapeBibtex(records: readonly ScrapeRecord[]): string;
export declare function serializeScrapeCslJson(records: readonly ScrapeRecord[]): string;
export declare function serializeScrapeCsv(records: readonly ScrapeRecord[], options?: ScrapeCsvOptions): string;
