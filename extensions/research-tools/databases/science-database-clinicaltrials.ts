import { combineAdapterSignal, runWithAdapterSignal } from "./adapter-signal.js";
import { createRequestPacer } from "./request-pacer.js";
import { parseRetryAfterMs, REQUEST_TIMEOUT_MS, ScienceDatabaseRequestError } from "./science-database-http.js";

const CLINICALTRIALS_API_BASE = "https://clinicaltrials.gov/api/v2/studies";
const CLINICALTRIALS_STUDY_WEB_BASE = "https://clinicaltrials.gov/study";
const CLINICALTRIALS_DOCS = "https://clinicaltrials.gov/data-api/api";
const USER_AGENT = "katip-science-database-search/1.0 (https://github.com/hypsunk/katip)";

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 100;
const API_MAX_PAGE_SIZE = 1_000;
const MAX_PAGE_LOOPS = 10;
const DEFAULT_ABSTRACT_CHARS = 1_500;
const MIN_GAP_MS = 1_250;
const DEFAULT_RETRY_DELAY_MS = 2_000;
const MAX_SERVER_RETRY_MS = 10_000;
const MAX_ATTEMPTS = 2;
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
const MAX_ADVERSE_EVENTS = 15;

const clinicalTrialsPacer = createRequestPacer();
const NEVER_ABORTED = new AbortController().signal;

let timeoutMs = REQUEST_TIMEOUT_MS;
let retryDelayMs = DEFAULT_RETRY_DELAY_MS;

export function setClinicalTrialsTransportForTests(options: { retryDelayMs?: number; timeoutMs?: number }): void {
	timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
	retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
}

export type ClinicalTrialsSearchParams = {
	abstractChars?: number;
	limit?: number;
	offset?: number;
	query: string;
	signal?: AbortSignal;
	sort?: "pub_date" | "relevance";
	source?: string;
};

type ParsedClinicalTrialsQuery =
	| { mode: "nct"; nctId: string }
	| {
		cond?: string;
		dateFrom?: string;
		dateTo?: string;
		hasResults?: boolean;
		intr?: string;
		mode: "search";
		pageToken?: string;
		status?: string;
		term: string;
	};

function recordValue(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function arrayValue(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function stringValue(value: unknown): string | undefined {
	if (typeof value === "string" && value.trim()) return value.trim();
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	return undefined;
}

function numberValue(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
	return undefined;
}

function safeLimit(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value)) return DEFAULT_LIMIT;
	return Math.max(1, Math.min(Math.floor(value), MAX_LIMIT));
}

function safeAbstractChars(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value)) return DEFAULT_ABSTRACT_CHARS;
	return Math.max(1, Math.min(Math.floor(value), 20_000));
}

function truncateText(value: string | undefined, maxChars: number): string | undefined {
	if (!value) return undefined;
	const clean = value.replace(/\s+/g, " ").trim();
	if (!clean) return undefined;
	return clean.length > maxChars ? `${clean.slice(0, maxChars).trimEnd()}...` : clean;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (ms <= 0) return Promise.resolve();
	if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException("This operation was aborted", "AbortError"));
	const pending = Promise.withResolvers<void>();
	const onAbort = (): void => {
		clearTimeout(timer);
		pending.reject(signal!.reason ?? new DOMException("This operation was aborted", "AbortError"));
	};
	const timer = setTimeout(() => {
		signal?.removeEventListener("abort", onAbort);
		pending.resolve();
	}, ms);
	signal?.addEventListener("abort", onAbort, { once: true });
	return pending.promise;
}

function isValidCalendarDate(y: number, m: number, d: number): boolean {
	if (m < 1 || m > 12 || d < 1 || d > 31) return false;
	const dt = new Date(Date.UTC(y, m - 1, d));
	return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function monthEndDay(y: number, m: number): string {
	return String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0");
}

function normalizeDateBound(raw: string, boundary: "from" | "to"): string | undefined {
	const full = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
	if (full) {
		const [y, m, d] = [Number(full[1]), Number(full[2]), Number(full[3])];
		return isValidCalendarDate(y, m, d) ? `${full[1]}-${full[2]}-${full[3]}` : undefined;
	}
	const ym = raw.match(/^(\d{4})-(\d{2})$/);
	if (ym) {
		const [y, m] = [Number(ym[1]), Number(ym[2])];
		if (m < 1 || m > 12) return undefined;
		return `${ym[1]}-${ym[2]}-${boundary === "from" ? "01" : monthEndDay(y, m)}`;
	}
	const y = raw.match(/^(\d{4})$/);
	if (y?.[1]) return `${y[1]}-${boundary === "from" ? "01-01" : "12-31"}`;
	return undefined;
}

function startDateMatchesRange(startDate: string | undefined, dateFrom?: string, dateTo?: string): boolean {
	if (!startDate || (!dateFrom && !dateTo)) return true;
	const clean = startDate.trim();
	const ym = clean.match(/^(\d{4})-(\d{2})$/);
	const low = /^\d{4}$/.test(clean) ? `${clean}-01-01` : ym ? `${clean}-01` : /^\d{4}-\d{2}-\d{2}$/.test(clean) ? clean : undefined;
	const high = /^\d{4}$/.test(clean) ? `${clean}-12-31` : ym ? `${clean}-${monthEndDay(Number(ym[1]), Number(ym[2]))}` : low;
	if (!low || !high) return true;
	if (dateFrom && high < dateFrom) return false;
	if (dateTo && low > dateTo) return false;
	return true;
}

function parseNctId(raw: string): string | undefined {
	const trimmed = raw.trim();
	const direct = trimmed.match(/^(?:nct\s*:\s*)?(NCT\d{8})$/i);
	if (direct?.[1]) return direct[1].toUpperCase();
	const urlMatch = trimmed.match(/^https?:\/\/(?:www\.)?clinicaltrials\.gov\/(?:study|ct2\/show)\/(NCT\d{8})(?:[/?#].*)?$/i);
	if (urlMatch?.[1]) return urlMatch[1].toUpperCase();
	return undefined;
}

function parseClinicalTrialsQuery(rawQuery: string): ParsedClinicalTrialsQuery {
	const trimmed = rawQuery.trim();
	if (!trimmed) {
		throw new Error("ClinicalTrials.gov araması için boş olmayan bir sorgu veya NCT kimliği gerekir.");
	}
	const nctId = parseNctId(trimmed);
	if (nctId) return { mode: "nct", nctId };

	let cond: string | undefined;
	let intr: string | undefined;
	let status: string | undefined;
	let hasResults: boolean | undefined;
	let pageToken: string | undefined;
	let dateFrom: string | undefined;
	let dateTo: string | undefined;

	const term = trimmed
		.replace(/(?:^|\s)(cond|intr|status|has_results|page_token|pageToken|year_from|year_to|date_from|date_to|abstracts)=(?:"([^"]+)"|([^\s]+))/gi, (_match, rawKey: string, quoted?: string, unquoted?: string) => {
			const key = rawKey.toLowerCase();
			const val = (quoted ?? unquoted ?? "").trim();
			if (!val) return " ";
			if (key === "cond") cond = val;
			else if (key === "intr") intr = val;
			else if (key === "status") status = val.toUpperCase();
			else if (key === "has_results") {
				if (val.toLowerCase() === "true") hasResults = true;
				else if (val.toLowerCase() === "false") hasResults = false;
			} else if (key === "page_token" || key === "pagetoken") {
				pageToken = val;
			} else if (key === "year_from" || key === "date_from") {
				const bound = normalizeDateBound(val, "from");
				if (!bound) throw new Error(`Geçersiz ${key} değeri: "${val}". YYYY, YYYY-MM veya geçerli YYYY-MM-DD beklenir.`);
				dateFrom = bound;
			} else if (key === "year_to" || key === "date_to") {
				const bound = normalizeDateBound(val, "to");
				if (!bound) throw new Error(`Geçersiz ${key} değeri: "${val}". YYYY, YYYY-MM veya geçerli YYYY-MM-DD beklenir.`);
				dateTo = bound;
			}
			return " ";
		})
		.replace(/\s+/g, " ")
		.trim();

	if (!term && !cond && !intr && !status && hasResults === undefined && !dateFrom && !dateTo) {
		throw new Error("ClinicalTrials.gov araması için arama terimi veya filtre gerekir.");
	}
	return { cond, dateFrom, dateTo, hasResults, intr, mode: "search", pageToken, status, term };
}

function normalizeOutcomes(raw: unknown): Array<Record<string, unknown>> {
	return arrayValue(raw).map((entry) => {
		const o = recordValue(entry);
		return {
			...(stringValue(o.measure) ? { measure: stringValue(o.measure) } : {}),
			...(stringValue(o.description) ? { description: stringValue(o.description) } : {}),
			...(stringValue(o.timeFrame) ? { timeFrame: stringValue(o.timeFrame) } : {}),
		};
	}).filter((item) => Object.keys(item).length > 0);
}

function normalizeResultsSection(raw: unknown): Record<string, unknown> | undefined {
	const resultsSection = recordValue(raw);
	if (!Object.keys(resultsSection).length) return undefined;

	const omModule = recordValue(resultsSection.outcomeMeasuresModule);
	const outcomeMeasures = arrayValue(omModule.outcomeMeasures).map((entry) => {
		const m = recordValue(entry);
		const groups = arrayValue(m.groups).map((g) => {
			const group = recordValue(g);
			return {
				...(stringValue(group.id) ? { id: stringValue(group.id) } : {}),
				...(stringValue(group.title) ? { title: stringValue(group.title) } : {}),
				...(stringValue(group.description) ? { description: stringValue(group.description) } : {}),
			};
		}).filter((g) => Object.keys(g).length > 0);
		const classes = arrayValue(m.classes);
		return {
			...(stringValue(m.type) ? { type: stringValue(m.type) } : {}),
			...(stringValue(m.title) ? { title: stringValue(m.title) } : {}),
			...(stringValue(m.description) ? { description: stringValue(m.description) } : {}),
			...(stringValue(m.reportingStatus) ? { reportingStatus: stringValue(m.reportingStatus) } : {}),
			...(stringValue(m.paramType) ? { paramType: stringValue(m.paramType) } : {}),
			...(stringValue(m.unitOfMeasure) ? { unitOfMeasure: stringValue(m.unitOfMeasure) } : {}),
			...(stringValue(m.timeFrame) ? { timeFrame: stringValue(m.timeFrame) } : {}),
			...(groups.length ? { groups } : {}),
			...(classes.length ? { classesCount: classes.length } : {}),
		};
	});

	const aeModule = recordValue(resultsSection.adverseEventsModule);
	const eventGroups = arrayValue(aeModule.eventGroups).map((entry) => {
		const g = recordValue(entry);
		return {
			...(stringValue(g.id) ? { id: stringValue(g.id) } : {}),
			...(stringValue(g.title) ? { title: stringValue(g.title) } : {}),
			...(numberValue(g.seriousNumAffected) !== undefined ? { seriousNumAffected: numberValue(g.seriousNumAffected) } : {}),
			...(numberValue(g.seriousNumAtRisk) !== undefined ? { seriousNumAtRisk: numberValue(g.seriousNumAtRisk) } : {}),
			...(numberValue(g.otherNumAffected) !== undefined ? { otherNumAffected: numberValue(g.otherNumAffected) } : {}),
			...(numberValue(g.otherNumAtRisk) !== undefined ? { otherNumAtRisk: numberValue(g.otherNumAtRisk) } : {}),
		};
	}).filter((g) => Object.keys(g).length > 0);

	const mapEvents = (rawEvents: unknown) => arrayValue(rawEvents).slice(0, MAX_ADVERSE_EVENTS).map((entry) => {
		const ev = recordValue(entry);
		return {
			...(stringValue(ev.term) ? { term: stringValue(ev.term) } : {}),
			...(stringValue(ev.organSystem) ? { organSystem: stringValue(ev.organSystem) } : {}),
			...(stringValue(ev.assessmentType) ? { assessmentType: stringValue(ev.assessmentType) } : {}),
			...(Array.isArray(ev.stats) ? { stats: ev.stats } : {}),
		};
	});

	const rawSerious = arrayValue(aeModule.seriousEvents);
	const rawOther = arrayValue(aeModule.otherEvents);
	const hasAeData = Boolean(
		stringValue(aeModule.frequencyThreshold)
		|| stringValue(aeModule.timeFrame)
		|| eventGroups.length
		|| rawSerious.length
		|| rawOther.length,
	);

	const adverseEvents = hasAeData ? {
		...(stringValue(aeModule.frequencyThreshold) ? { frequencyThreshold: stringValue(aeModule.frequencyThreshold) } : {}),
		...(stringValue(aeModule.timeFrame) ? { timeFrame: stringValue(aeModule.timeFrame) } : {}),
		eventGroups,
		seriousEventsCount: rawSerious.length,
		seriousEvents: mapEvents(rawSerious),
		otherEventsCount: rawOther.length,
		otherEvents: mapEvents(rawOther),
	} : undefined;

	return {
		outcomeMeasures,
		...(adverseEvents ? { adverseEvents } : {}),
	};
}

function normalizeClinicalTrialStudy(raw: unknown, abstractChars: number): Record<string, unknown> {
	const study = recordValue(raw);
	const protocol = recordValue(study.protocolSection);
	const idMod = recordValue(protocol.identificationModule);
	const statusMod = recordValue(protocol.statusModule);
	const sponsorMod = recordValue(protocol.sponsorCollaboratorsModule);
	const descMod = recordValue(protocol.descriptionModule);
	const condMod = recordValue(protocol.conditionsModule);
	const armsMod = recordValue(protocol.armsInterventionsModule);
	const designMod = recordValue(protocol.designModule);
	const outcomesMod = recordValue(protocol.outcomesModule);

	const nctId = stringValue(idMod.nctId);
	const briefTitle = stringValue(idMod.briefTitle);
	const officialTitle = stringValue(idMod.officialTitle);
	const title = briefTitle ?? officialTitle ?? nctId;

	const orgRec = recordValue(idMod.organization);
	const organization = stringValue(orgRec.fullName)
		? { fullName: stringValue(orgRec.fullName), ...(stringValue(orgRec.class) ? { class: stringValue(orgRec.class) } : {}) }
		: undefined;

	const leadSponsorRec = recordValue(sponsorMod.leadSponsor);
	const leadSponsorName = stringValue(leadSponsorRec.name);
	const leadSponsor = leadSponsorName
		? { name: leadSponsorName, ...(stringValue(leadSponsorRec.class) ? { class: stringValue(leadSponsorRec.class) } : {}) }
		: undefined;

	const overallStatus = stringValue(statusMod.overallStatus);
	const startDate = stringValue(recordValue(statusMod.startDateStruct).date);
	const primaryCompletionDate = stringValue(recordValue(statusMod.primaryCompletionDateStruct).date);
	const completionDate = stringValue(recordValue(statusMod.completionDateStruct).date);
	const lastUpdatePostDate = stringValue(recordValue(statusMod.lastUpdatePostDateStruct).date);

	const dateForYear = lastUpdatePostDate ?? completionDate ?? startDate;
	const yearMatch = dateForYear?.match(/^(\d{4})/);
	const year = yearMatch?.[1] ? Number.parseInt(yearMatch[1], 10) : undefined;

	const briefSummary = truncateText(stringValue(descMod.briefSummary), abstractChars);
	const conditions = arrayValue(condMod.conditions).map((c) => stringValue(c)).filter((c): c is string => Boolean(c));
	const interventions = arrayValue(armsMod.interventions).map((rawInt) => {
		const intr = recordValue(rawInt);
		return {
			...(stringValue(intr.type) ? { type: stringValue(intr.type) } : {}),
			...(stringValue(intr.name) ? { name: stringValue(intr.name) } : {}),
			...(stringValue(intr.description) ? { description: stringValue(intr.description) } : {}),
		};
	}).filter((item) => Object.keys(item).length > 0);

	const studyType = stringValue(designMod.studyType);
	const phases = arrayValue(designMod.phases).map((p) => stringValue(p)).filter((p): p is string => Boolean(p));
	const enrollmentInfo = recordValue(designMod.enrollmentInfo);
	const enrollmentCount = numberValue(enrollmentInfo.count);
	const enrollmentType = stringValue(enrollmentInfo.type);

	const primaryOutcomes = normalizeOutcomes(outcomesMod.primaryOutcomes);
	const secondaryOutcomes = normalizeOutcomes(outcomesMod.secondaryOutcomes);
	const hasResults = study.hasResults === true;
	const resultsSection = normalizeResultsSection(study.resultsSection);

	return {
		...(nctId ? { id: nctId, nctId } : {}),
		...(title ? { title } : {}),
		...(briefTitle ? { briefTitle } : {}),
		...(officialTitle ? { officialTitle } : {}),
		...(organization ? { organization } : {}),
		...(leadSponsor ? { leadSponsor, authors: [leadSponsor.name] } : { authors: [] }),
		...(overallStatus ? { overallStatus } : {}),
		...(studyType ? { studyType } : {}),
		...(phases.length ? { phases } : {}),
		...(enrollmentCount !== undefined ? { enrollmentCount } : {}),
		...(enrollmentType ? { enrollmentType } : {}),
		...(startDate ? { startDate } : {}),
		...(primaryCompletionDate ? { primaryCompletionDate } : {}),
		...(completionDate ? { completionDate } : {}),
		...(lastUpdatePostDate ? { lastUpdatePostDate, publicationDate: lastUpdatePostDate } : {}),
		...(year !== undefined ? { year } : {}),
		...(briefSummary ? { briefSummary, abstract: briefSummary } : {}),
		conditions,
		interventions,
		primaryOutcomes,
		secondaryOutcomes,
		hasResults,
		...(resultsSection ? { resultsSection } : {}),
		type: "clinical_trial",
		...(nctId ? { url: `${CLINICALTRIALS_STUDY_WEB_BASE}/${nctId}` } : {}),
	};
}

async function fetchClinicalTrialsJson(
	url: URL,
	options: { allowNotFound?: boolean } = {},
): Promise<Record<string, unknown> | undefined> {
	const callerSignal = combineAdapterSignal(NEVER_ABORTED);
	let lastError: unknown;
	for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
		if (callerSignal.aborted) throw callerSignal.reason ?? new DOMException("This operation was aborted", "AbortError");
		const outcome = await clinicalTrialsPacer(MIN_GAP_MS, async (): Promise<
			| { ok: true; value: Record<string, unknown> | undefined }
			| { error: unknown; ok: false; retryable: boolean; waitMs: number }
		> => {
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), timeoutMs);
			try {
				const response = await fetch(url, {
					headers: { accept: "application/json", "user-agent": USER_AGENT },
					signal: combineAdapterSignal(controller.signal),
				});
				if (options.allowNotFound && response.status === 404) {
					await response.body?.cancel();
					return { ok: true, value: undefined };
				}
				const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
				if (!response.ok) {
					await response.body?.cancel();
					const waitMs = retryAfterMs ?? retryDelayMs;
					return {
						ok: false,
						error: new ScienceDatabaseRequestError(
							`ClinicalTrials.gov isteği başarısız: ${response.status} ${response.statusText}`,
							response.status,
							retryAfterMs,
						),
						waitMs,
						retryable: RETRY_STATUSES.has(response.status) && waitMs <= MAX_SERVER_RETRY_MS,
					};
				}
				const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
				const text = await response.text();
				const trimmed = text.trimStart();
				if (contentType.includes("text/html") || trimmed.startsWith("<")) {
					throw new ScienceDatabaseRequestError("ClinicalTrials.gov JSON yerine HTML yanıtı döndürdü.", response.status);
				}
				if (!trimmed) {
					throw new ScienceDatabaseRequestError("ClinicalTrials.gov boş yanıt döndürdü.", response.status);
				}
				let parsed: unknown;
				try {
					parsed = JSON.parse(trimmed);
				} catch {
					throw new ScienceDatabaseRequestError("ClinicalTrials.gov yanıtı geçerli JSON değil.", response.status);
				}
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
					throw new ScienceDatabaseRequestError("ClinicalTrials.gov beklenmeyen JSON kök yapısı döndürdü.", response.status);
				}
				return { ok: true, value: parsed as Record<string, unknown> };
			} catch (error) {
				if (error instanceof ScienceDatabaseRequestError) {
					return { ok: false, error, retryable: false, waitMs: retryDelayMs };
				}
				return { ok: false, error, retryable: !callerSignal.aborted, waitMs: retryDelayMs };
			} finally {
				clearTimeout(timer);
			}
		});
		if (outcome.ok) return outcome.value;
		lastError = outcome.error;
		if (callerSignal.aborted || !outcome.retryable || attempt === MAX_ATTEMPTS) break;
		await sleep(outcome.waitMs, callerSignal);
	}
	throw lastError;
}

export async function searchClinicalTrials(params: ClinicalTrialsSearchParams): Promise<Record<string, unknown>> {
	return runWithAdapterSignal(params.signal, async () => {
	const parsed = parseClinicalTrialsQuery(params.query);
	const abstractChars = safeAbstractChars(params.abstractChars);
	const sort = params.sort ?? "relevance";

	if (parsed.mode === "nct") {
		const url = new URL(`${CLINICALTRIALS_API_BASE}/${encodeURIComponent(parsed.nctId)}`);
		const payload = await fetchClinicalTrialsJson(url, { allowNotFound: true });
		if (!payload) {
			return {
				schema: "katip.scienceDatabaseSearch.v1",
				source: "clinicaltrials",
				mode: "nct",
				query: params.query,
				requestedNctId: parsed.nctId,
				sort,
				totalCount: 0,
				returned: 0,
				results: [],
				not_found: [parsed.nctId],
				provenance: { docs: CLINICALTRIALS_DOCS, endpoints: [url.toString()] },
			};
		}
		const record = normalizeClinicalTrialStudy(payload, abstractChars);
		return {
			schema: "katip.scienceDatabaseSearch.v1",
			source: "clinicaltrials",
			mode: "nct",
			query: params.query,
			requestedNctId: parsed.nctId,
			sort,
			totalCount: 1,
			returned: 1,
			results: [record],
			provenance: { docs: CLINICALTRIALS_DOCS, endpoints: [url.toString()] },
		};
	}

	const limit = safeLimit(params.limit);
	const endpoints: string[] = [];
	const results: Record<string, unknown>[] = [];
	let currentToken = parsed.pageToken;
	let nextPageToken: string | undefined;
	let totalCount: number | undefined;
	const apiSort = sort === "pub_date" ? "LastUpdatePostDate:desc" : "@relevance";

	for (let pageLoop = 0; pageLoop < MAX_PAGE_LOOPS && results.length < limit; pageLoop += 1) {
		const remaining = Math.min(limit - results.length, API_MAX_PAGE_SIZE);
		const url = new URL(CLINICALTRIALS_API_BASE);
		if (parsed.term) url.searchParams.set("query.term", parsed.term);
		if (parsed.cond) url.searchParams.set("query.cond", parsed.cond);
		if (parsed.intr) url.searchParams.set("query.intr", parsed.intr);
		if (parsed.status) url.searchParams.set("filter.overallStatus", parsed.status);
		const advClauses: string[] = [];
		if (parsed.hasResults !== undefined) {
			advClauses.push(`AREA[HasResults]${parsed.hasResults ? "true" : "false"}`);
		}
		if (parsed.dateFrom !== undefined || parsed.dateTo !== undefined) {
			const start = parsed.dateFrom ?? "MIN";
			const end = parsed.dateTo ?? "MAX";
			advClauses.push(`AREA[StartDate]RANGE[${start},${end}]`);
		}
		if (advClauses.length) {
			url.searchParams.set("filter.advanced", advClauses.join(" AND "));
		}
		url.searchParams.set("pageSize", String(remaining));
		url.searchParams.set("countTotal", "true");
		url.searchParams.set("sort", apiSort);
		if (currentToken) url.searchParams.set("pageToken", currentToken);

		endpoints.push(url.toString());
		const payload = await fetchClinicalTrialsJson(url);
		if (totalCount === undefined) {
			totalCount = numberValue(payload?.totalCount);
		}
		const studies = arrayValue(payload?.studies);
		for (const study of studies) {
			const normalized = normalizeClinicalTrialStudy(study, abstractChars);
			const studyStart = typeof normalized.startDate === "string" ? normalized.startDate : undefined;
			if (!startDateMatchesRange(studyStart, parsed.dateFrom, parsed.dateTo)) continue;
			results.push(normalized);
			if (results.length >= limit) break;
		}
		nextPageToken = stringValue(payload?.nextPageToken);
		if (!nextPageToken || !studies.length || parsed.pageToken) break;
		currentToken = nextPageToken;
	}

	const resolvedTotal = totalCount ?? results.length;
	const hasMore = Boolean(nextPageToken) || resolvedTotal > results.length;
	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "clinicaltrials",
		mode: "search",
		query: params.query,
		sort,
		totalCount: resolvedTotal,
		returned: results.length,
		hasMore,
		...(nextPageToken ? { nextPageToken } : {}),
		results,
		provenance: {
			docs: CLINICALTRIALS_DOCS,
			endpoints,
		},
	};
	});
}
