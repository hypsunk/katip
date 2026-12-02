import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { detectSeedInventory, readDiscoverySeed } from "../extensions/research-tools/engine/discovery-seed.js";
import { buildCleanPrompt, parseResearchCommand } from "../extensions/research-tools/engine/research-run.js";
import {
	buildResearchWorkflowScript,
	validateResearchWorkflowArgs,
} from "../extensions/research-tools/engine/research-workflow.js";
import { buildNextStepActions, type WorkflowOutcome } from "../extensions/research-tools/ui/next-steps-widget.js";
import { serializeScrapeCslJson } from "../scripts/lib/research/export-scrape.mjs";
import {
	allocateSlug,
	createRun,
	LITERATUR_MODE_ALIASES,
	normalizeLiteraturMode,
	stripSlugRunSuffix,
} from "../scripts/lib/research/store.mjs";
import { initThesisWorkspace } from "../scripts/lib/research/thesis-assembler.mjs";
import { evaluateStrictGate, verifySourcesGate } from "../scripts/lib/research/verify-gate.mjs";
import { resolveDocxReportPath, tryResolveDocxReportPath } from "../src/docx/report-paths.js";

function makeWorkspace(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	mkdirSync(join(dir, "outputs"), { recursive: true });
	mkdirSync(join(dir, "papers"), { recursive: true });
	return dir;
}

test("W1 & W3: /literatur defaults to 'konu', normalizes all 11 kip aliases, and --devam preserves topic/mode", (t) => {
	const workspace = makeWorkspace("katip-w1-mode-");
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	const bare = parseResearchCommand("/literatur yapay zeka egitim");
	assert.ok(bare);
	assert.equal(bare.command, "literatur");
	const defaultRun = createRun({ workspace, workflow: "literatur", topic: bare.topic, mode: bare.mode });
	assert.equal(defaultRun.mode, "konu");

	for (const [alias, canonical] of Object.entries(LITERATUR_MODE_ALIASES)) {
		assert.equal(normalizeLiteraturMode(alias), canonical);
		const parsed = parseResearchCommand(`/literatur klinik yapay zeka kip:${alias}`);
		assert.ok(parsed, `alias ${alias} should parse`);
		assert.equal(parsed.mode, canonical);
	}

	const resumeParsed = parseResearchCommand("/derinarastir --devam klinik-ai");
	assert.ok(resumeParsed);
	assert.equal(resumeParsed.resumeSlug, "klinik-ai");
	const clean = buildCleanPrompt(resumeParsed, { topic: "Klinik yapay zekâ değerlendirmesi", mode: null });
	assert.ok(clean.includes("Klinik yapay zekâ değerlendirmesi"));
});

test("W6 & W8: kip:guncelle allocates deterministic <base>-guncel slug and stripSlugRunSuffix recovers base slug", (t) => {
	const workspace = makeWorkspace("katip-w6-guncel-");
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	writeFileSync(join(workspace, "outputs", "klinik-ai.md"), "# Klinik AI\n\nÖnceki rapor.\n", "utf8");
	const guncelSlug = allocateSlug(workspace, "klinik-ai", { mode: "guncelle" });
	assert.equal(guncelSlug, "klinik-ai-guncel");

	const created = createRun({
		workspace,
		workflow: "literatur",
		topic: "klinik-ai",
		mode: "guncelle",
	});
	assert.equal(created.slug, "klinik-ai-guncel");
	assert.equal((created as unknown as { parentSlug?: string }).parentSlug, "klinik-ai");
	assert.equal(stripSlugRunSuffix("klinik-ai-1a2b3c4d"), "klinik-ai");
	assert.equal(stripSlugRunSuffix("klinik-ai-guncel"), "klinik-ai");
});

test("W5 & W8: discovery-seed reads -scrape.json CSL-JSON with custom.katip enrichment across base/suffixed slugs", (t) => {
	const workspace = makeWorkspace("katip-w5-seed-");
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	const csl = serializeScrapeCslJson([
		{
			title: "Seed Paper From Scrape",
			authors: ["Deniz Arslan"],
			year: 2025,
			venue: "AI Journal",
			doi: "10.1000/seed.2025",
			doiUrl: "https://doi.org/10.1000/seed.2025",
			arxivId: null,
			pmid: null,
			pmcid: "PMC555111",
			abstract: "Summary text.",
			url: "https://doi.org/10.1000/seed.2025",
			pdfUrls: ["https://example.org/seed.pdf"],
			integrity: "clean",
			sources: ["openalex"],
			queryVariants: ["en"],
		},
	]);
	writeFileSync(join(workspace, "outputs", "ai-egitim-scrape.json"), csl, "utf8");

	const detected = detectSeedInventory(workspace, "ai-egitim-1a2b3c4d");
	assert.ok(detected);
	assert.equal(detected.kind, "scrape");
	const loaded = readDiscoverySeed(workspace, "ai-egitim-1a2b3c4d", join(workspace, "outputs", ".drafts", "ai-egitim-1a2b3c4d-inventory.json"));
	assert.equal(loaded.length, 1);
	assert.equal(loaded[0]?.doi, "10.1000/seed.2025");
	assert.equal((loaded[0] as unknown as { pdfUrls?: string[] })?.pdfUrls?.[0], "https://example.org/seed.pdf");
});

test("W10: unified DOCX report-paths resolves artifact kinds with deterministic priority", (t) => {
	const workspace = makeWorkspace("katip-w10-paths-");
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	writeFileSync(join(workspace, "outputs", "ornek-oneri.md"), "# Öneri\n", "utf8");
	assert.equal(
		tryResolveDocxReportPath(workspace, "ornek"),
		join(workspace, "outputs", "ornek-oneri.md"),
	);

	writeFileSync(join(workspace, "papers", "ornek.md"), "# Taslak\n", "utf8");
	assert.equal(
		resolveDocxReportPath(workspace, "ornek"),
		join(workspace, "papers", "ornek.md"),
	);

	writeFileSync(join(workspace, "outputs", "ornek-guncel.md"), "# Güncel\n", "utf8");
	assert.equal(
		resolveDocxReportPath(workspace, "ornek"),
		join(workspace, "outputs", "ornek-guncel.md"),
	);

	writeFileSync(join(workspace, "outputs", "ornek-tez.md"), "# Tez\n", "utf8");
	assert.equal(
		resolveDocxReportPath(workspace, "ornek", { preferThesis: true }),
		join(workspace, "outputs", "ornek-tez.md"),
	);
});

test("W11: initThesisWorkspace seeds ## Kaynakça from proposal and rejects missing --oneri with E_SEED_MISSING", (t) => {
	const workspace = makeWorkspace("katip-w11-tez-");
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	assert.throws(
		() => initThesisWorkspace({ workspace, slug: "missing-seed", fromProposalSlug: "olmayan-oneri" }),
		(err: unknown) => (err as { code?: string })?.code === "E_SEED_MISSING",
	);

	writeFileSync(
		join(workspace, "outputs", "tez-oneri-oneri.md"),
		[
			"# Örnek Tez Önerisi",
			"",
			"## Problem Durumu",
			"Eğitimde yapay zekâ değerlendirmesi [1].",
			"",
			"## Yöntem Planı",
			"Karma desen kullanılacaktır.",
			"",
			"## Kaynakça",
			"1. Yılmaz, A. (2025). Klinik Yapay Zekâ. https://doi.org/10.1000/tez.1",
		].join("\n"),
		"utf8",
	);

	const init = initThesisWorkspace({ workspace, slug: "ornek-tez", fromProposalSlug: "tez-oneri" });
	assert.ok(init.chapters.length >= 4);
	assert.ok(init.manifestPath.endsWith("tez.json"));
});

test("W12: verifySourcesGate enforces consistent strict policy including metadataMismatch", async () => {
	const evalRes = evaluateStrictGate(
		{
			summary: {
				total: 2,
				verified: 1,
				retracted: 0,
				expressionOfConcern: 0,
				notFound: 0,
				metadataMismatch: 1,
				suspectedHallucinations: 0,
				journalWarnings: 0,
				errors: 0,
			},
			entries: [],
		} as never,
		{ offlineOnly: false },
	);
	assert.equal(evalRes.passed, false);
	assert.ok(evalRes.failureReasons.length >= 1);

	const gate = await verifySourcesGate(
		[{ title: "Test", doi: "10.1000/test.1" }],
		{
			strict: true,
			verifyFn: async () =>
				({
					summary: {
						total: 1,
						verified: 1,
						retracted: 0,
						expressionOfConcern: 0,
						notFound: 0,
						metadataMismatch: 0,
						suspectedHallucinations: 0,
						journalWarnings: 0,
						errors: 0,
					},
					entries: [],
				}) as never,
		},
	);
	assert.equal(gate.passed, true);
	assert.equal(gate.strictBlocked, false);
});

test("W18: katip.research.v1 splits into pre_draft and post_draft and never delegates draft synthesis to researcher", () => {
	const baseArgs = {
		slug: "ornek",
		workflow: "derinarastir",
		planDigest: `sha256:${"a".repeat(64)}`,
		candidateAttempt: 1,
		evidenceTasks: [
			{
				key: "t1",
				briefPath: "outputs/.plans/ornek-T1.md",
				outputPath: "outputs/.drafts/ornek-research-t1.md",
			},
		],
	};
	const pre = validateResearchWorkflowArgs({ ...baseArgs, phase: "pre_draft" });
	assert.equal(pre.ok, true);
	if (!pre.ok) return;
	const preBuilt = buildResearchWorkflowScript(pre.plan, { execPath: "node", katipJs: "bin/katip.js" });
	assert.equal(preBuilt.hostCommands.length, 4);
	assert.equal(
		preBuilt.hostCommands.some((h) => /\bdraft\b/u.test(h.command)),
		false,
		"pre_draft must not execute draft stage",
	);

	const post = validateResearchWorkflowArgs({ ...baseArgs, phase: "post_draft" });
	assert.equal(post.ok, true);
	if (!post.ok) return;
	const postBuilt = buildResearchWorkflowScript(post.plan, { execPath: "node", katipJs: "bin/katip.js" });
	assert.ok(postBuilt.script.includes("verifier"));
	assert.ok(postBuilt.script.includes("reviewer"));
});

test("W15 & W24: next-steps-widget emits valid KATIP commands for every workflow outcome", (t) => {
	const workspace = makeWorkspace("katip-w15-next-");
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	const outcomes: WorkflowOutcome[] = [
		{ kind: "scrape", slug: "klinik-ai" },
		{ kind: "scrape", slug: "klinik-ai", savedToLibrary: false },
		{ kind: "hizli_yayinla", slug: "klinik-ai" },
		{ kind: "teslim", slug: "klinik-ai", hasDocx: true },
		{ kind: "belge_uret", docKind: "oneri", slug: "klinik-ai", outputPath: "outputs/klinik-ai-oneri.md" },
		{ kind: "belge_uret", docKind: "taslak", slug: "klinik-ai", outputPath: "papers/klinik-ai.md" },
		{ kind: "deney_kaydet", slug: "klinik-ai" },
		{ kind: "fix_issues", slug: "klinik-ai", summary: "2 sorun bulundu", command: "Bulunan sorunları düzelt." },
	];

	for (const outcome of outcomes) {
		const state = buildNextStepActions(outcome, workspace);
		assert.ok(state.actions.length >= 1, `${outcome.kind} must produce at least 1 action`);
		for (const action of state.actions) {
			assert.ok(action.command.trim().length > 0);
			if (outcome.kind !== "fix_issues") {
				assert.ok(action.command.startsWith("/"), `${outcome.kind} action must be a slash command: ${action.command}`);
			}
		}
	}

	const unsavedScrape = buildNextStepActions({ kind: "scrape", slug: "klinik-ai", savedToLibrary: false }, workspace);
	assert.equal(
		unsavedScrape.actions.some((a) => a.command.includes("/kaynak dogrula")),
		false,
		"saveToLibrary:false scrape must not suggest /kaynak dogrula",
	);
});
