import assert from "node:assert/strict";
import { test } from "node:test";

import {
	computeSciDbBudgets,
	SCIDB_COLD_FIRST_DOI_TIMEOUT_MS,
	SCIDB_PER_DOI_TIMEOUT_MS,
	SCIDB_STAGE_BUDGET_MS,
} from "../extensions/research-tools/engine/batch-reconcile-scidb-budget.js";

const INTERACTIVE_HEADROOM_MS = 270_000;
const SCIHUB_HEADROOM_MS = 8_000;

test("Sci-Hub headroom warms every DOI and extends the stage budget per DOI", () => {
	const budgets = computeSciDbBudgets({}, {
		interactiveHeadroomMs: INTERACTIVE_HEADROOM_MS,
		sciHubHeadroomMs: SCIHUB_HEADROOM_MS,
		sciHubEnabled: true,
	});
	assert.equal(budgets.warmPerDoiTimeoutMs, SCIDB_PER_DOI_TIMEOUT_MS + SCIHUB_HEADROOM_MS);
	assert.equal(budgets.warmPerDoiTimeoutMs, 16_000);
	assert.equal(budgets.coldFirstDoiTimeoutMs, SCIDB_COLD_FIRST_DOI_TIMEOUT_MS + SCIHUB_HEADROOM_MS + INTERACTIVE_HEADROOM_MS);
	assert.equal(budgets.scidbBudgetMs, SCIDB_STAGE_BUDGET_MS + INTERACTIVE_HEADROOM_MS);
	assert.equal(budgets.stageHeadroomMs, SCIHUB_HEADROOM_MS);
	// 20 closed-access DOIs: 300s base + 20 * 8s = 460s, enough for 20 * 16s warm calls.
	assert.equal(budgets.scidbBudgetMs + 20 * budgets.stageHeadroomMs, 460_000);
	assert.ok(budgets.scidbBudgetMs + 20 * budgets.stageHeadroomMs >= 20 * budgets.warmPerDoiTimeoutMs);
});

test("Sci-Hub disabled restores the original SciDB budgets", () => {
	const budgets = computeSciDbBudgets({}, {
		interactiveHeadroomMs: INTERACTIVE_HEADROOM_MS,
		sciHubHeadroomMs: SCIHUB_HEADROOM_MS,
		sciHubEnabled: false,
	});
	assert.equal(budgets.warmPerDoiTimeoutMs, SCIDB_PER_DOI_TIMEOUT_MS);
	assert.equal(budgets.coldFirstDoiTimeoutMs, SCIDB_COLD_FIRST_DOI_TIMEOUT_MS + INTERACTIVE_HEADROOM_MS);
	assert.equal(budgets.scidbBudgetMs, SCIDB_STAGE_BUDGET_MS + INTERACTIVE_HEADROOM_MS);
	assert.equal(budgets.stageHeadroomMs, 0);
});

test("explicit caller budgets are respected and not expanded", () => {
	const budgets = computeSciDbBudgets(
		{ scidbBudgetMs: 500, scidbPerDoiTimeoutMs: 40, scidbColdFirstDoiTimeoutMs: 120 },
		{ interactiveHeadroomMs: INTERACTIVE_HEADROOM_MS, sciHubHeadroomMs: SCIHUB_HEADROOM_MS, sciHubEnabled: true },
	);
	assert.equal(budgets.scidbBudgetMs, 500);
	assert.equal(budgets.warmPerDoiTimeoutMs, 40);
	assert.equal(budgets.coldFirstDoiTimeoutMs, 120);
	assert.equal(budgets.stageHeadroomMs, 0);
});

test("explicit per-DOI budget keeps the Sci-Hub headroom out of the cold path", () => {
	const budgets = computeSciDbBudgets(
		{ scidbPerDoiTimeoutMs: 40 },
		{ interactiveHeadroomMs: INTERACTIVE_HEADROOM_MS, sciHubHeadroomMs: SCIHUB_HEADROOM_MS, sciHubEnabled: true },
	);
	assert.equal(budgets.warmPerDoiTimeoutMs, 40);
	assert.equal(budgets.coldFirstDoiTimeoutMs, 40 + INTERACTIVE_HEADROOM_MS);
	assert.equal(budgets.scidbBudgetMs, SCIDB_STAGE_BUDGET_MS + INTERACTIVE_HEADROOM_MS);
	assert.equal(budgets.stageHeadroomMs, SCIHUB_HEADROOM_MS);
});
