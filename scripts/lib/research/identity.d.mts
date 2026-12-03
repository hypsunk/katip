// Kayıt kimliği normalizasyonu.
export declare function foldTurkish(text: string): string;
export declare function isZenodoDoi(value: unknown): boolean;
export declare function extractZenodoConceptDoi(record: unknown): string | undefined;
export declare function areZenodoEquivalent(a: unknown, b: unknown): boolean;
export declare function normalizeDoi(value: unknown): string | undefined;
export declare function normalizeArxivId(value: unknown): string | undefined;
export declare function normalizePmid(value: unknown): string | undefined;
export declare function normalizePmcid(value: unknown): string | undefined;
export declare function normalizeTitle(value: unknown): string | undefined;
export declare function recordFingerprint(record: unknown): string | undefined;
export declare function strongIdentityKey(record: unknown): string | undefined;
export declare function publishedVersionKey(record: unknown): string | undefined;
