// SciDB stage/per-DOI timeout budgets, including the interactive-clearance and
// Sci-Hub headrooms. Kept separate from batch-reconcile-access.ts so the budget
// math stays unit-testable and the access module stays under its line limit.
export const SCIDB_STAGE_BUDGET_MS = 30_000;
export const SCIDB_COLD_FIRST_DOI_TIMEOUT_MS = 10_000;
export const SCIDB_PER_DOI_TIMEOUT_MS = 8_000;

export type SciDbBudgetInput = {
	scidbBudgetMs?: number;
	scidbPerDoiTimeoutMs?: number;
	scidbColdFirstDoiTimeoutMs?: number;
};

export type SciDbBudgetHeadrooms = {
	interactiveHeadroomMs: number;
	sciHubHeadroomMs: number;
	sciHubEnabled: boolean;
};

export type SciDbBudgets = {
	scidbBudgetMs: number;
	warmPerDoiTimeoutMs: number;
	coldFirstDoiTimeoutMs: number;
	// Extra stage budget per DOI when the caller did not set an explicit budget.
	stageHeadroomMs: number;
};

const isPositive = (value: number | undefined): value is number =>
	typeof value === "number" && Number.isFinite(value) && value > 0;

export function computeSciDbBudgets(input: SciDbBudgetInput, headrooms: SciDbBudgetHeadrooms): SciDbBudgets {
	const sciHubHeadroomMs = headrooms.sciHubEnabled ? headrooms.sciHubHeadroomMs : 0;
	const explicitStageBudget = isPositive(input.scidbBudgetMs) ? input.scidbBudgetMs : undefined;
	const explicitPerDoiTimeout = isPositive(input.scidbPerDoiTimeoutMs) ? input.scidbPerDoiTimeoutMs : undefined;
	const scidbBudgetMs = explicitStageBudget ?? SCIDB_STAGE_BUDGET_MS + headrooms.interactiveHeadroomMs;
	const warmPerDoiTimeoutMs = explicitPerDoiTimeout ?? SCIDB_PER_DOI_TIMEOUT_MS + sciHubHeadroomMs;
	const coldFirstDoiTimeoutMs = isPositive(input.scidbColdFirstDoiTimeoutMs)
		? input.scidbColdFirstDoiTimeoutMs
		: (explicitPerDoiTimeout ?? SCIDB_COLD_FIRST_DOI_TIMEOUT_MS + sciHubHeadroomMs) + headrooms.interactiveHeadroomMs;
	return {
		scidbBudgetMs,
		warmPerDoiTimeoutMs,
		coldFirstDoiTimeoutMs,
		stageHeadroomMs: explicitStageBudget === undefined ? sciHubHeadroomMs : 0,
	};
}
