import assert from "node:assert/strict";
import { after, afterEach, test, type TestContext } from "node:test";

import { searchClinicalTrials, setClinicalTrialsTransportForTests } from "../extensions/research-tools/databases/science-database-clinicaltrials.js";
import { ScienceDatabaseRequestError } from "../extensions/research-tools/databases/science-database-http.js";

const originalFetch = globalThis.fetch;
const originalPacing = process.env.KATIP_NO_REQUEST_PACING;

process.env.KATIP_NO_REQUEST_PACING = "1";

afterEach(() => {
	globalThis.fetch = originalFetch;
	process.env.KATIP_NO_REQUEST_PACING = "1";
	setClinicalTrialsTransportForTests({});
});

after(() => {
	if (originalPacing === undefined) delete process.env.KATIP_NO_REQUEST_PACING;
	else process.env.KATIP_NO_REQUEST_PACING = originalPacing;
});

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});
}

function studyWithResultsFixture(nctId = "NCT04280705") {
	return {
		hasResults: true,
		protocolSection: {
			identificationModule: {
				nctId,
				briefTitle: "Adaptive COVID-19 Treatment Trial",
				officialTitle: "A Multicenter Adaptive Randomized Trial of Remdesivir",
				organization: { fullName: "NIAID", class: "NIH" },
			},
			statusModule: {
				overallStatus: "COMPLETED",
				startDateStruct: { date: "2020-02-21" },
				primaryCompletionDateStruct: { date: "2020-04-19" },
				completionDateStruct: { date: "2020-05-21" },
				lastUpdatePostDateStruct: { date: "2021-01-15" },
			},
			sponsorCollaboratorsModule: {
				leadSponsor: { name: "National Institute of Allergy and Infectious Diseases", class: "NIH" },
			},
			descriptionModule: {
				briefSummary: "Randomized double-blind placebo-controlled trial evaluating recovery time.",
			},
			conditionsModule: {
				conditions: ["COVID-19", "SARS-CoV-2"],
			},
			armsInterventionsModule: {
				interventions: [
					{ type: "DRUG", name: "Remdesivir", description: "200 mg loading dose" },
					{ type: "OTHER", name: "Placebo", description: "Matched saline" },
				],
			},
			designModule: {
				studyType: "INTERVENTIONAL",
				phases: ["PHASE3"],
				enrollmentInfo: { count: 1062, type: "ACTUAL" },
			},
			outcomesModule: {
				primaryOutcomes: [
					{ measure: "Time to recovery", description: "Ordinal scale <= 3", timeFrame: "Day 1 through Day 29" },
				],
				secondaryOutcomes: [
					{ measure: "28-day mortality", timeFrame: "Day 29" },
				],
			},
		},
		resultsSection: {
			outcomeMeasuresModule: {
				outcomeMeasures: [
					{
						type: "PRIMARY",
						title: "Time to Recovery",
						reportingStatus: "POSTED",
						paramType: "MEDIAN",
						unitOfMeasure: "Days",
						timeFrame: "Up to Day 29",
						groups: [
							{ id: "OG000", title: "Remdesivir" },
							{ id: "OG001", title: "Placebo" },
						],
						classes: [{ title: "Overall" }],
					},
				],
			},
			adverseEventsModule: {
				frequencyThreshold: "5",
				timeFrame: "29 days",
				eventGroups: [
					{ id: "EG000", title: "Remdesivir", seriousNumAffected: 131, seriousNumAtRisk: 532, otherNumAffected: 288, otherNumAtRisk: 532 },
				],
				seriousEvents: [{ term: "Respiratory failure", organSystem: "Respiratory", assessmentType: "SYSTEMATIC_ASSESSMENT", stats: [] }],
				otherEvents: [{ term: "Anemia", organSystem: "Blood", assessmentType: "SYSTEMATIC_ASSESSMENT", stats: [] }],
			},
		},
	};
}

function studyWithoutResultsFixture(nctId = "NCT05000001") {
	return {
		hasResults: false,
		protocolSection: {
			identificationModule: { nctId, briefTitle: "Ongoing Observational Study" },
			statusModule: { overallStatus: "RECRUITING", lastUpdatePostDateStruct: { date: "2024-06-01" } },
			sponsorCollaboratorsModule: { leadSponsor: { name: "University Hospital", class: "OTHER" } },
			conditionsModule: { conditions: ["Diabetes"] },
			outcomesModule: { primaryOutcomes: [{ measure: "HbA1c change", timeFrame: "12 weeks" }] },
		},
	};
}

async function drive<T>(t: TestContext, promise: Promise<T>): Promise<T> {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
	try {
		let settled = false;
		let value!: T;
		let caught: unknown;
		promise.then(
			(v) => { value = v; settled = true; },
			(e) => { caught = e; settled = true; },
		);
		for (let i = 0; i < 400 && !settled; i += 1) {
			await new Promise((resolve) => setImmediate(resolve));
			t.mock.timers.tick(250);
		}
		if (!settled) throw new Error("Timed out driving ClinicalTrials timer loop");
		if (caught !== undefined) throw caught;
		return value;
	} finally {
		t.mock.timers.reset();
	}
}

test("searchClinicalTrials sends inline filters, sort mapping, countTotal=true, and token pagination", async () => {
	const requestedUrls: URL[] = [];
	globalThis.fetch = async (input) => {
		const url = new URL(String(input instanceof Request ? input.url : input));
		requestedUrls.push(url);
		if (!url.searchParams.get("pageToken")) {
			return jsonResponse({
				totalCount: 3,
				studies: [studyWithResultsFixture("NCT04280705")],
				nextPageToken: "tok-page-2",
			});
		}
		return jsonResponse({
			totalCount: 3,
			studies: [studyWithoutResultsFixture("NCT05000001")],
		});
	};

	const res = await searchClinicalTrials({
		query: 'remdesivir cond="COVID-19" intr=Remdesivir status=completed has_results=true',
		limit: 2,
		sort: "pub_date",
	});

	assert.equal(res.schema, "katip.scienceDatabaseSearch.v1");
	assert.equal(res.source, "clinicaltrials");
	assert.equal(res.mode, "search");
	assert.equal(res.totalCount, 3);
	assert.equal(res.returned, 2);
	assert.equal(res.hasMore, true);

	const firstUrl = requestedUrls[0]!;
	assert.equal(firstUrl.origin + firstUrl.pathname, "https://clinicaltrials.gov/api/v2/studies");
	assert.equal(firstUrl.searchParams.get("query.term"), "remdesivir");
	assert.equal(firstUrl.searchParams.get("query.cond"), "COVID-19");
	assert.equal(firstUrl.searchParams.get("query.intr"), "Remdesivir");
	assert.equal(firstUrl.searchParams.get("filter.overallStatus"), "COMPLETED");
	assert.equal(firstUrl.searchParams.get("filter.advanced"), "AREA[HasResults]true");
	assert.equal(firstUrl.searchParams.get("countTotal"), "true");
	assert.equal(firstUrl.searchParams.get("sort"), "LastUpdatePostDate:desc");
	assert.equal(requestedUrls[1]?.searchParams.get("pageToken"), "tok-page-2");

	// Relevance sort & pinned page_token
	await searchClinicalTrials({ query: "diabetes page_token=tok-pin", limit: 1, sort: "relevance" });
	assert.equal(requestedUrls[2]?.searchParams.get("sort"), "@relevance");
	assert.equal(requestedUrls[2]?.searchParams.get("pageToken"), "tok-pin");
});

test("searchClinicalTrials extracts protocol-vs-results metadata and handles hasResults:false", async () => {
	globalThis.fetch = async () => jsonResponse({
		totalCount: 2,
		studies: [studyWithResultsFixture(), studyWithoutResultsFixture()],
	});

	const res = await searchClinicalTrials({ query: "covid", limit: 2 });
	const rows = res.results as Array<Record<string, unknown>>;

	const posted = rows[0]!;
	assert.equal(posted.nctId, "NCT04280705");
	assert.equal(posted.briefTitle, "Adaptive COVID-19 Treatment Trial");
	assert.equal(posted.officialTitle, "A Multicenter Adaptive Randomized Trial of Remdesivir");
	assert.deepEqual(posted.leadSponsor, { name: "National Institute of Allergy and Infectious Diseases", class: "NIH" });
	assert.deepEqual(posted.conditions, ["COVID-19", "SARS-CoV-2"]);
	assert.equal((posted.interventions as Array<Record<string, unknown>>).length, 2);
	assert.equal(posted.overallStatus, "COMPLETED");
	assert.equal((posted.primaryOutcomes as Array<Record<string, unknown>>)[0]?.measure, "Time to recovery");
	assert.equal((posted.secondaryOutcomes as Array<Record<string, unknown>>)[0]?.measure, "28-day mortality");
	assert.equal(posted.hasResults, true);

	const resultsSection = posted.resultsSection as Record<string, unknown>;
	assert.equal((resultsSection.outcomeMeasures as Array<Record<string, unknown>>)[0]?.title, "Time to Recovery");
	const ae = resultsSection.adverseEvents as Record<string, unknown>;
	assert.equal(ae.seriousEventsCount, 1);
	assert.equal(ae.otherEventsCount, 1);
	assert.equal((ae.eventGroups as Array<Record<string, unknown>>)[0]?.seriousNumAffected, 131);

	const noResults = rows[1]!;
	assert.equal(noResults.hasResults, false);
	assert.equal(noResults.resultsSection, undefined);
});

test("searchClinicalTrials supports single NCT lookup (ID, prefix, URL) and 404 -> not_found", async () => {
	const requestedUrls: string[] = [];
	globalThis.fetch = async (input) => {
		const url = String(input instanceof Request ? input.url : input);
		requestedUrls.push(url);
		if (url.endsWith("/NCT99999999")) return new Response("", { status: 404 });
		return jsonResponse(studyWithResultsFixture("NCT04280705"));
	};

	const byUrl = await searchClinicalTrials({ query: "https://clinicaltrials.gov/study/nct04280705" });
	assert.equal(requestedUrls[0], "https://clinicaltrials.gov/api/v2/studies/NCT04280705");
	assert.equal(byUrl.mode, "nct");
	assert.equal(byUrl.returned, 1);

	const notFound = await searchClinicalTrials({ query: "nct:NCT99999999" });
	assert.equal(notFound.returned, 0);
	assert.deepEqual(notFound.results, []);
	assert.deepEqual(notFound.not_found, ["NCT99999999"]);
});

test("searchClinicalTrials handles HTML-200, malformed JSON, empty studies, 429 retry, and body-read timeout", async () => {
	globalThis.fetch = async () => new Response("<!doctype html><html><body>Maintenance</body></html>", {
		status: 200,
		headers: { "content-type": "text/html" },
	});
	await assert.rejects(
		() => searchClinicalTrials({ query: "asthma" }),
		(err: unknown) => err instanceof ScienceDatabaseRequestError && !(err instanceof SyntaxError),
	);

	globalThis.fetch = async () => new Response("{broken", { status: 200, headers: { "content-type": "application/json" } });
	await assert.rejects(
		() => searchClinicalTrials({ query: "asthma" }),
		(err: unknown) => err instanceof ScienceDatabaseRequestError && !(err instanceof SyntaxError),
	);

	setClinicalTrialsTransportForTests({ retryDelayMs: 0, timeoutMs: 2_000 });
	let calls = 0;
	globalThis.fetch = async () => {
		calls += 1;
		if (calls === 1) return jsonResponse({ error: "rate limit" }, 429, { "retry-after": "0" });
		return jsonResponse({ totalCount: 0, studies: [] });
	};
	const empty = await searchClinicalTrials({ query: "asthma" });
	assert.equal(calls, 2);
	assert.equal(empty.returned, 0);
	assert.equal(empty.hasMore, false);

	calls = 0;
	globalThis.fetch = async () => {
		calls += 1;
		return jsonResponse({ error: "rate limit" }, 429, { "retry-after": "60" });
	};
	await assert.rejects(
		() => searchClinicalTrials({ query: "asthma" }),
		(err: unknown) => err instanceof ScienceDatabaseRequestError && err.status === 429 && err.retryAfterMs === 60_000,
	);
	assert.equal(calls, 1);

	setClinicalTrialsTransportForTests({ retryDelayMs: 0, timeoutMs: 50 });
	globalThis.fetch = async (_input, init) => {
		const signal = init?.signal;
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('{"studies":'));
				signal?.addEventListener("abort", () => {
					controller.error(new DOMException("This operation was aborted", "AbortError"));
				});
			},
		});
		return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
	};
	await assert.rejects(
		() => searchClinicalTrials({ query: "asthma" }),
		(err: unknown) => err instanceof Error && (err.name === "AbortError" || /abort/i.test(err.message)),
	);
});

test("searchClinicalTrials paces sequential calls when KATIP_NO_REQUEST_PACING is unset", async (t) => {
	if (originalPacing === "1") return;
	delete process.env.KATIP_NO_REQUEST_PACING;
	const timestamps: number[] = [];
	globalThis.fetch = async () => {
		timestamps.push(Date.now());
		return jsonResponse({ totalCount: 0, studies: [] });
	};

	await drive(t, Promise.all([
		searchClinicalTrials({ query: "trial one" }),
		searchClinicalTrials({ query: "trial two" }),
	]));

	assert.equal(timestamps.length, 2);
	assert.ok(timestamps[1]! - timestamps[0]! >= 1_250, `expected >=1250ms spacing, got ${timestamps[1]! - timestamps[0]!}ms`);
});

test("searchClinicalTrials strips cross-channel year_from/year_to/date_from/date_to/abstracts flags from query.term", async () => {
	const seenUrls: URL[] = [];
	globalThis.fetch = async (input) => {
		seenUrls.push(new URL(String(input)));
		return jsonResponse({ totalCount: 0, studies: [] });
	};

	await searchClinicalTrials({
		query: "fish oil inflammation year_from=2000 year_to=2026 date_from=2000-01-01 date_to=2026-12-31 abstracts=true",
		limit: 5,
	});

	assert.equal(seenUrls.length, 1);
	assert.equal(seenUrls[0]!.searchParams.get("query.term"), "fish oil inflammation");
});
