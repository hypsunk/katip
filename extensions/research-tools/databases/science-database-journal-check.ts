// Pi bilim veri tabanı kaynağı: `journal_check` — ISSN kontrol basamağı, dergi durumu
// (ad değişikliği / yayın durdurma) ve DOI–dergi uyuşmazlığı doğrulaması.
import { fetchCrossrefMessage, normalizeIntegrityDoi } from "../../../scripts/lib/research/doi-integrity.mjs";
import {
	lookupJournalMetadata,
	normalizeIssn,
	validateEntryJournal,
	validateIssnChecksum,
} from "../../../scripts/lib/research/journal-validation.mjs";
import { readDatabaseEnv } from "./database-env.js";
import { createRequestPacer } from "./request-pacer.js";
import { REQUEST_TIMEOUT_MS, requestSignal } from "./science-database-http.js";

export type JournalCheckParams = {
	limit?: number;
	query: string;
	signal?: AbortSignal;
};

export const JOURNAL_CHECK_DOCS =
	"https://api.crossref.org/swagger-ui/index.html ve https://docs.openalex.org/api-entities/sources";

const journalCheckPacer = createRequestPacer();

function resolveMailto(): string | undefined {
	return (
		readDatabaseEnv("CROSSREF_MAILTO") ||
		readDatabaseEnv("OPENALEX_MAILTO") ||
		readDatabaseEnv("NCBI_EMAIL") ||
		readDatabaseEnv("UNPAYWALL_EMAIL")
	);
}

function sanitizeEndpoint(rawUrl: string): string {
	try {
		const u = new URL(rawUrl);
		u.searchParams.delete("mailto");
		u.searchParams.delete("api_key");
		return u.toString();
	} catch {
		return rawUrl;
	}
}

export interface ParsedJournalCheckQuery {
	mode: "issn" | "journal_name" | "doi_journal";
	doi?: string;
	rawIssn?: string;
	venue?: string;
}

export function parseJournalCheckQuery(rawQuery: string): ParsedJournalCheckQuery {
	const trimmed = rawQuery.trim();
	if (!trimmed) {
		throw new Error(
			"Dergi doğrulaması (`journal_check`) için bir ISSN (ör. `0028-0836`), dergi adı veya `doi:<doi> venue:<dergi>` sorgusu gerekir.",
		);
	}

	// Anahtar:değer bileşenlerini çıkar (`doi:...`, `issn:...`, `venue:...` / `journal:...` / `title:...`)
	const doiMatch = trimmed.match(/(?:^|\s)doi\s*:\s*([^\s]+)/i);
	const issnMatch = trimmed.match(/(?:^|\s)(?:e-?issn|p-?issn|issn-?l|issn)\s*:\s*([^\s]+)/i);
	const hasKeyedId = Boolean(doiMatch || issnMatch);
	const venueMatch = hasKeyedId
		? trimmed.match(/(?:^|\s)(?:venue|journal|dergi|title)\s*:\s*(.+?)(?=\s+(?:doi|e-?issn|p-?issn|issn-?l|issn)\s*:|$)/i)
		: trimmed.match(/^(?:venue|journal|dergi|title)\s*:\s*(.+)$/i) ?? trimmed.match(/(?:^|\s)venue\s*:\s*(.+)$/i);

	if (doiMatch) {
		const rawDoiToken = doiMatch[1]!.trim().replace(/[,;]+$/, "");
		const normalizedDoi = normalizeIntegrityDoi(rawDoiToken);
		if (!normalizedDoi) {
			throw new Error(`Geçersiz DOI biçimi: "${rawDoiToken}". Örnek: doi:10.1038/nature14539 venue:Nature`);
		}
		const rawVenue = venueMatch?.[1]?.trim().replace(/^["']|["']$/g, "");
		const rawIssn = issnMatch?.[1]?.trim().replace(/[,;]+$/, "");
		return {
			mode: "doi_journal",
			doi: normalizedDoi,
			...(rawIssn ? { rawIssn } : {}),
			...(rawVenue ? { venue: rawVenue } : {}),
		};
	}

	if (issnMatch) {
		const rawIssn = issnMatch[1]!.trim().replace(/[,;]+$/, "");
		const rawVenue = venueMatch?.[1]?.trim().replace(/^["']|["']$/g, "");
		return {
			mode: "issn",
			rawIssn,
			...(rawVenue ? { venue: rawVenue } : {}),
		};
	}

	if (venueMatch) {
		const rawVenue = venueMatch[1]!.trim().replace(/^["']|["']$/g, "");
		return { mode: "journal_name", venue: rawVenue };
	}

	// Çıplak DOI verildiyse doi_journal kipinde çöz
	const bareDoi = normalizeIntegrityDoi(trimmed);
	if (bareDoi) {
		return { mode: "doi_journal", doi: bareDoi };
	}

	// Çıplak ISSN adayı (geçerli, portal.issn.org URL veya bozuk kontrol basamaklı 4-4 / 8 hane)
	if (
		/^https?:\/\/portal\.issn\.org\/resource\/issn\//i.test(trimmed) ||
		/^\d{4}-[\dX]{4}$/i.test(trimmed) ||
		/^\d{4}-\d{3}[\dX]$/i.test(trimmed) ||
		/^\d{7}[\dX]$/i.test(trimmed)
	) {
		return { mode: "issn", rawIssn: trimmed };
	}

	return { mode: "journal_name", venue: trimmed };
}

export async function searchJournalCheck(params: JournalCheckParams): Promise<Record<string, unknown>> {
	const parsed = parseJournalCheckQuery(params.query);
	const mailto = resolveMailto();
	const combinedSignal = requestSignal(params.signal, REQUEST_TIMEOUT_MS);
	const rawEndpoints: string[] = [];

	if (parsed.mode === "doi_journal" && parsed.doi) {
		const crEndpoints: string[] = [];
		const crossrefMessage = await fetchCrossrefMessage(parsed.doi, {
			endpoints: crEndpoints,
			mailto,
			pacer: journalCheckPacer,
			signal: combinedSignal,
			timeoutMs: REQUEST_TIMEOUT_MS,
		});
		for (const ep of crEndpoints) rawEndpoints.push(sanitizeEndpoint(ep));

		if (!crossrefMessage) {
			return {
				schema: "katip.scienceDatabaseSearch.v1",
				source: "journal_check",
				mode: "doi_journal",
				query: params.query,
				totalCount: 0,
				returned: 0,
				results: [],
				not_found: [parsed.doi],
				note: `Crossref üzerinde "${parsed.doi}" DOI kaydı bulunamadı.`,
				provenance: { docs: JOURNAL_CHECK_DOCS, endpoints: rawEndpoints },
			};
		}

		const journalEndpoints: string[] = [];
		const validation = await validateEntryJournal(
			{
				...(parsed.venue ? { venue: parsed.venue } : {}),
				...(parsed.rawIssn ? { issn: parsed.rawIssn } : {}),
			},
			crossrefMessage,
			{
				checkJournalStatus: true,
				mailto,
				pacer: journalCheckPacer,
				signal: combinedSignal,
				timeoutMs: REQUEST_TIMEOUT_MS,
				endpoints: journalEndpoints,
			},
		);
		for (const ep of journalEndpoints) rawEndpoints.push(sanitizeEndpoint(ep));

		const row: Record<string, unknown> = {
			doi: parsed.doi,
			url: `https://doi.org/${parsed.doi}`,
			ok: validation.ok,
			...(validation.claimedVenue ? { claimedVenue: validation.claimedVenue } : {}),
			...(validation.crossrefJournal ? { canonicalTitle: validation.crossrefJournal } : {}),
			...(validation.issn ? { issn: validation.issn } : {}),
			...(validation.validIssn !== undefined ? { validIssn: validation.validIssn } : {}),
			...(validation.crossrefIssns ? { crossrefIssns: validation.crossrefIssns } : {}),
			...(validation.venueSimilarity !== undefined ? { venueSimilarity: validation.venueSimilarity } : {}),
			...(validation.journalMetadata ? {
				activityStatus: validation.journalMetadata.activityStatus,
				...(validation.journalMetadata.publisher ? { publisher: validation.journalMetadata.publisher } : {}),
				...(validation.journalMetadata.lastPublishedYear !== undefined ? { lastPublishedYear: validation.journalMetadata.lastPublishedYear } : {}),
				...(validation.journalMetadata.isInDoaj !== undefined ? { isInDoaj: validation.journalMetadata.isInDoaj } : {}),
				...(validation.journalMetadata.alternateTitles.length ? { alternateTitles: validation.journalMetadata.alternateTitles } : {}),
			} : {}),
			issues: validation.issues,
			sourcesChecked: [...new Set(["crossref", ...validation.sourcesChecked])],
		};

		return {
			schema: "katip.scienceDatabaseSearch.v1",
			source: "journal_check",
			mode: "doi_journal",
			query: params.query,
			totalCount: 1,
			returned: 1,
			results: [row],
			provenance: { docs: JOURNAL_CHECK_DOCS, endpoints: rawEndpoints },
		};
	}

	const lookup = await lookupJournalMetadata(
		{
			...(parsed.rawIssn ? { issn: parsed.rawIssn } : {}),
			...(parsed.venue ? { claimedTitle: parsed.venue } : {}),
		},
		{
			mailto,
			pacer: journalCheckPacer,
			signal: combinedSignal,
			timeoutMs: REQUEST_TIMEOUT_MS,
			endpoints: rawEndpoints,
		},
	);

	if (params.signal?.aborted) {
		throw params.signal.reason instanceof Error
			? params.signal.reason
			: Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
	}
	if (!lookup.found && lookup.status === "error") {
		const detail = Array.isArray(lookup.errors) && lookup.errors.length ? lookup.errors.join("; ") : "Crossref/OpenAlex erişilemedi";
		throw new Error(`Dergi doğrulaması başarısız: ${detail}`);
	}

	const normalizedIssn = parsed.rawIssn ? normalizeIssn(parsed.rawIssn) : undefined;
	const strictChecksum = parsed.rawIssn ? validateIssnChecksum(parsed.rawIssn) : undefined;
	const results = lookup.found || lookup.status === "invalid_issn"
		? [{
			ok: lookup.issues.length === 0 && lookup.found,
			status: lookup.status,
			activityStatus: lookup.activityStatus,
			...(lookup.requestedIssn ? { requestedIssn: lookup.requestedIssn } : {}),
			...(normalizedIssn ? { issn: normalizedIssn } : {}),
			...(lookup.validIssn !== undefined ? { validIssn: lookup.validIssn } : strictChecksum !== undefined ? { validIssn: strictChecksum } : {}),
			...(lookup.claimedTitle ? { claimedTitle: lookup.claimedTitle } : {}),
			...(lookup.canonicalTitle ? { canonicalTitle: lookup.canonicalTitle } : {}),
			...(lookup.alternateTitles.length ? { alternateTitles: lookup.alternateTitles } : {}),
			...(lookup.issns.length ? { issns: lookup.issns } : {}),
			...(lookup.issnL ? { issnL: lookup.issnL } : {}),
			...(lookup.publisher ? { publisher: lookup.publisher } : {}),
			...(lookup.isInDoaj !== undefined ? { isInDoaj: lookup.isInDoaj } : {}),
			...(lookup.isOa !== undefined ? { isOa: lookup.isOa } : {}),
			...(lookup.worksCount !== undefined ? { worksCount: lookup.worksCount } : {}),
			...(lookup.citedByCount !== undefined ? { citedByCount: lookup.citedByCount } : {}),
			...(lookup.lastPublishedYear !== undefined ? { lastPublishedYear: lookup.lastPublishedYear } : {}),
			...(lookup.openAlexId ? { openAlexId: lookup.openAlexId } : {}),
			...(lookup.homepageUrl ? { url: lookup.homepageUrl } : {}),
			issues: lookup.issues,
			sourcesChecked: lookup.sourcesChecked,
		}]
		: [];

	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "journal_check",
		mode: parsed.mode,
		query: params.query,
		totalCount: results.length,
		returned: results.length,
		results,
		...(!lookup.found && lookup.status === "not_found" ? {
			not_found: [parsed.rawIssn ?? parsed.venue ?? params.query],
			note: `Dergi kaydı Crossref/OpenAlex dizinlerinde bulunamadı: "${parsed.rawIssn ?? parsed.venue ?? params.query}".`,
		} : {}),
		provenance: {
			docs: JOURNAL_CHECK_DOCS,
			endpoints: rawEndpoints.map(sanitizeEndpoint),
		},
	};
}
