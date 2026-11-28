import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runBatchScrape } from "../extensions/research-tools/engine/batch-scrape.js";
import { YEAR_FLAG_CHANNELS as COVERAGE_YEAR_FLAG_CHANNELS } from "../scripts/lib/research/coverage.mjs";
import {
	TOPIC_CHANNELS,
	YEAR_FLAG_CHANNELS,
	validateChannelCoverage,
	validateChannelReceipts,
} from "../scripts/lib/research/index.mjs";
import { CHANNEL_COVERAGE } from "./fixtures/research-channel-coverage.js";
import { channelReceipts } from "./fixtures/research-channel-receipts.js";

test("tam kanal kapsamı geçer", () => {
	const result = validateChannelCoverage(CHANNEL_COVERAGE);
	assert.equal(result.ok, true, result.problems.join("\n"));
	assert.equal(result.summary?.topicAttempted, 6);
	assert.equal(result.summary?.attempted, 10);
	assert.equal(result.summary?.webAttempted, true);
});

test("eksik kanal kaydı reddedilir", () => {
	const result = validateChannelCoverage(CHANNEL_COVERAGE.filter((item) => item.channel !== "scidb"));
	assert.equal(result.ok, false);
	assert.match(result.problems.join("\n"), /Kanal eksik: scidb/);
});

test("beşten az konu kanalı reddedilir", () => {
	const result = validateChannelCoverage(
		CHANNEL_COVERAGE.map((item) =>
			["pubmed", "europepmc"].includes(item.channel) ? item : { ...item, status: "n/a", reason: "test" },
		),
	);
	assert.equal(result.ok, false);
	assert.match(result.problems.join("\n"), /en az 5 gerekli/);
});

test("web_search denemesi zorunlu", () => {
	const result = validateChannelCoverage(
		CHANNEL_COVERAGE.map((item) => (item.channel === "web_search" ? { ...item, status: "n/a", reason: "test" } : item)),
	);
	assert.equal(result.ok, false);
	assert.match(result.problems.join("\n"), /web_search denenmedi/);
});

test("n/a kanal gerekçesiz olamaz", () => {
	const result = validateChannelCoverage(
		CHANNEL_COVERAGE.map((item) => (item.channel === "arxiv" ? { channel: "arxiv", status: "n/a" } : item)),
	);
	assert.equal(result.ok, false);
	assert.match(result.problems.join("\n"), /gerekçesi yok: arxiv/);
});

test("beyan edilen kanalların gerçek makbuzu varsa geçer", () => {
	const result = validateChannelReceipts({ receipts: channelReceipts("run-1", "run-id-1"), coverage: CHANNEL_COVERAGE });
	assert.equal(result.ok, true, result.problems.join("\n"));
	assert.equal(result.summary.topicActual, 6);
	assert.equal(result.summary.webActual, true);
});

test("beyan var ama makbuz yoksa reddedilir", () => {
	const receipts = channelReceipts("run-1", "run-id-1").filter((entry) => entry.source !== "pubmed");
	const result = validateChannelReceipts({ receipts, coverage: CHANNEL_COVERAGE });
	assert.equal(result.ok, false);
	assert.match(result.problems.join("\n"), /Beyan edilen "pubmed" için makbuz yok/);
});

test("error makbuzu kanal kapsamı saymaz", () => {
	const receipts = channelReceipts("run-1", "run-id-1").map((entry) =>
		entry.source === "pubmed" ? { ...entry, status: "error" as const } : entry,
	);
	const result = validateChannelReceipts({ receipts, coverage: CHANNEL_COVERAGE });
	assert.equal(result.ok, false);
	assert.match(result.problems.join("\n"), /Beyan edilen "pubmed" için makbuz yok/);
});

test("web_search makbuzu yoksa reddedilir", () => {
	const receipts = channelReceipts("run-1", "run-id-1").filter((entry) => entry.tool !== "web_search");
	const result = validateChannelReceipts({ receipts, coverage: CHANNEL_COVERAGE });
	assert.equal(result.ok, false);
	assert.match(result.problems.join("\n"), /web_search makbuzu yok/);
});

function openAccessCoverage() {
	// DOAJ/CORE konu kanalıdır; Unpaywall değildir. Üçü de gerçekten denenmiş gibi
	// beyan edilir, çünkü asıl soru sayacın hangisini konu saydığıdır.
	return CHANNEL_COVERAGE.map((item) =>
		["doaj", "core", "unpaywall"].includes(item.channel)
			? { channel: item.channel, status: "ok" as const, query: "test", results: 1, used: 1 }
			: item,
	);
}

test("DOAJ ve CORE konu sayacına katılır, Unpaywall katılmaz", () => {
	const result = validateChannelCoverage(openAccessCoverage());
	assert.equal(result.ok, true, result.problems.join("\n"));
	// Altı eski konu kanalı + doaj + core; unpaywall kimlik/erişim kanalı.
	assert.equal(result.summary?.topicAttempted, 8);
	assert.equal(result.summary?.attempted, 13);
});

test("yeni açık erişim kanallarının gerçek makbuzu varsa kapsam geçer", () => {
	const ts = new Date().toISOString();
	const receipts = ["doaj", "core", "unpaywall"].map((source) => ({
		schemaVersion: 1,
		ts,
		run: "run-1",
		runId: "run-id-1",
		tool: "katip_science_database_search",
		source,
		query: "test",
		results: 1,
		status: "ok" as const,
		channels: [source],
	}));
	const result = validateChannelReceipts({
		receipts: [...channelReceipts("run-1", "run-id-1"), ...receipts],
		coverage: openAccessCoverage(),
	});
	assert.equal(result.ok, true, result.problems.join("\n"));
	assert.equal(result.summary.topicActual, 8);
	// Unpaywall makbuzu konu kanalı sayılmaz: 6 + doaj + core.
	assert.equal(result.summary.actualChannels.includes("unpaywall"), true);
});

test("blocked kanal gerekçe ile geçer ve denenen kanal sayılır; gerekçesiz reddedilir", () => {
	const withBlocked = CHANNEL_COVERAGE.map((item) =>
		item.channel === "scidb"
			? { channel: "scidb", status: "blocked" as const, reason: "bot koruması" }
			: item,
	);
	const okResult = validateChannelCoverage(withBlocked);
	assert.equal(okResult.ok, true, okResult.problems.join("\n"));
	assert.equal(okResult.summary?.attempted, 11);

	const withoutReason = CHANNEL_COVERAGE.map((item) =>
		item.channel === "scidb" ? { channel: "scidb", status: "blocked" as const, reason: "   " } : item,
	);
	const badResult = validateChannelCoverage(withoutReason);
	assert.equal(badResult.ok, false);
	assert.match(badResult.problems.join("\n"), /blocked kanalın gerekçesi yok: scidb/);
});

test("YEAR_FLAG_CHANNELS tek kaynaktan 16 yıl bayrağı kanalını ve core v3 kanalını içerir", () => {
	const expected = [
		"semanticscholar",
		"openalex",
		"crossref",
		"europepmc",
		"trdizin",
		"yoktez",
		"dergipark",
		"doaj",
		"core",
		"harman",
		"openaire",
		"datacite",
		"osf",
		"zenodo",
		"dblp",
		"eric",
	];
	assert.deepEqual(YEAR_FLAG_CHANNELS, expected);
	assert.equal(YEAR_FLAG_CHANNELS, COVERAGE_YEAR_FLAG_CHANNELS);
	assert.equal(new Set(YEAR_FLAG_CHANNELS).size, 16);
	for (const added of ["crossref", "europepmc", "doaj", "core", "yoktez"] as const) {
		assert.equal(YEAR_FLAG_CHANNELS.includes(added), true, `${added} eksik`);
	}
	for (const existing of [
		"semanticscholar", "openalex", "trdizin", "dergipark", "harman",
		"openaire", "datacite", "osf", "zenodo", "dblp", "eric",
	] as const) {
		assert.equal(YEAR_FLAG_CHANNELS.includes(existing), true, `${existing} eksik`);
	}
	for (const channel of YEAR_FLAG_CHANNELS) {
		assert.equal(TOPIC_CHANNELS.includes(channel), true, `Bilinmeyen konu kanalı: ${channel}`);
	}
	for (const nonYearFlag of ["pubmed", "biorxiv", "medrxiv", "clinicaltrials"] as const) {
		assert.equal(YEAR_FLAG_CHANNELS.includes(nonYearFlag), false, `${nonYearFlag} year_from listesinde olmamalı`);
	}
});

test("runBatchScrape yearFrom/yearTo bayraklarını doaj ve yoktez'e iletirken pubmed ve preprint date_from/date_to biçimini korur", async () => {
	const workspace = mkdtempSync(join(tmpdir(), "katip-coverage-scrape-"));
	mkdirSync(join(workspace, "outputs"), { recursive: true });
	const seenQueries: Array<{ source: string; query: string }> = [];
	try {
		await runBatchScrape(
			{
				workspace,
				slug: "year-flag-parity",
				turkishDirect: "uyku apnesi",
				englishDirect: "sleep apnea",
				yearFrom: 2020,
				yearTo: 2025,
				channels: ["doaj", "yoktez", "pubmed", "biorxiv", "medrxiv"],
				skipSciDb: true,
			},
			{
				unpaywallEmail: null,
				searchFn: async (params) => {
					seenQueries.push({ source: params.source, query: params.query });
					return { results: [] };
				},
			},
		);

		for (const ch of ["doaj", "yoktez"] as const) {
			const calls = seenQueries.filter((q) => q.source === ch);
			assert.ok(calls.length > 0, `${ch} çağrısı bekleniyordu`);
			assert.equal(
				calls.every((c) => c.query.includes("year_from=2020") && c.query.includes("year_to=2025")),
				true,
				`${ch} için year_from/year_to eksik: ${calls.map((c) => c.query).join(" | ")}`,
			);
		}
		const pubmedCalls = seenQueries.filter((q) => q.source === "pubmed");
		assert.ok(pubmedCalls.length > 0);
		assert.equal(
			pubmedCalls.every((c) => c.query.includes("date_from=2020/01/01") && c.query.includes("date_to=2025/12/31")),
			true,
		);
		for (const preprint of ["biorxiv", "medrxiv"] as const) {
			const calls = seenQueries.filter((q) => q.source === preprint);
			assert.ok(calls.length > 0);
			assert.equal(
				calls.every((c) => c.query.includes("date_from=2020-01-01") && c.query.includes("date_to=2025-12-31")),
				true,
			);
		}
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});
