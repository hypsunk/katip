import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { handleRenderAuxiliaryDoc } from "../extensions/research-tools/engine/research-auxiliary-tool.js";
import { handleRenderReport } from "../extensions/research-tools/engine/research-report-tool.js";
import { isBlockedCanonicalWrite, registerResearchRun } from "../extensions/research-tools/engine/research-run.js";
import { handleStageCommit } from "../extensions/research-tools/engine/research-stage-tool.js";
import { handleRecordExperiment } from "../extensions/research-tools/engine/research-utility-tools.js";
import {
	computeInputDigest,
	createRun,
	readRun,
	submitStage,
	writeFileAtomicSync,
	type ResearchSynthesis,
} from "../scripts/lib/research/index.mjs";

function makeWorkspace(): string {
	const root = mkdtempSync(join(tmpdir(), "katip-eng-core-"));
	mkdirSync(join(root, "outputs", ".drafts"), { recursive: true });
	return root;
}

function minimalSynthesis(): ResearchSynthesis {
	return {
		schemaVersion: 1,
		title: "Test Sentezi",
		profile: "derinarastir",
		executiveSummary: ["Bu sentez koruma testi için üretilmiştir."],
		sections: [
			{
				title: "Bulgular",
				blocks: [{ kind: "context", text: "Bağlamsal özet metni." }],
			},
		],
		consensusAndConflicts: {
			consensus: ["İlk gözlem tutarlıdır."],
			conflicts: ["Çelişkili veri raporlanmamıştır."],
		},
		evidenceGaps: ["Ek doğrulama çalışması gereklidir."],
		whatWouldChangeAnswer: ["Negatif randomize deneme bulguyu değiştirir."],
		openQuestions: ["Uzun dönem etki nedir?"],
	};
}

function createFakePi() {
	const handlers = new Map<string, (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown>();
	const pi = {
		on(name: string, fn: (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown) {
			handlers.set(name, fn);
		},
		appendEntry() {},
		registerTool() {},
		getAllTools: () => [],
		getActiveTools: () => [],
		setActiveTools() {},
	};
	return { pi: pi as unknown as ExtensionAPI, handlers };
}

function markPublished(workspace: string, slug: string): void {
	const statePath = join(workspace, "outputs", ".plans", `${slug}.state.json`);
	const state = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
	writeFileSync(statePath, JSON.stringify({ ...state, pendingPublication: { digest: `sha256:${"a".repeat(64)}` } }), "utf8");
}

describe("ENG-01: canonical write guards across engine tools", () => {
	it("isBlockedCanonicalWrite catches symlink/junction alias dirs, dangling symlinks, case variants, and keeps virtual roots working", () => {
		const ws = makeWorkspace();
		try {
			const run = createRun({ workspace: ws, workflow: "derinarastir", mode: null, topic: "Koruma Testi" });
			const slug = run.slug;
			const ledgerPath = join(ws, "outputs", ".drafts", "channel-ledger.jsonl");
			writeFileSync(ledgerPath, '{"ok":true}\n', "utf8");

			const plansAlias = join(ws, "alias-plans");
			const draftsAlias = join(ws, "alias-drafts");
			symlinkSync(join(ws, "outputs", ".plans"), plansAlias, process.platform === "win32" ? "junction" : "dir");
			symlinkSync(join(ws, "outputs", ".drafts"), draftsAlias, process.platform === "win32" ? "junction" : "dir");

			assert.equal(isBlockedCanonicalWrite(ws, `alias-plans/${slug}.state.json`).blocked, true);
			assert.equal(isBlockedCanonicalWrite(ws, "alias-plans/future-run.state.json").blocked, true);
			assert.equal(isBlockedCanonicalWrite(ws, "alias-drafts/channel-ledger.jsonl").blocked, true);
			assert.equal(isBlockedCanonicalWrite(ws, `alias-drafts/${slug}-engine/commits/x.json`).blocked, true);
			assert.equal(isBlockedCanonicalWrite(ws, "outputs/.drafts/normal-note.md").blocked, false);
			const danglingLink = join(ws, "dangling-state-link.json");
			try {
				symlinkSync(join(ws, "outputs", ".plans", "dangling-target.state.json"), danglingLink, "file");
				assert.equal(isBlockedCanonicalWrite(ws, "dangling-state-link.json").blocked, true);
			} catch (error) {
				if ((error as NodeJS.ErrnoException)?.code !== "EPERM") throw error;
			}
			if (process.platform === "win32" || process.platform === "darwin") {
				assert.equal(isBlockedCanonicalWrite(ws, "ALIAS-DRAFTS/CHANNEL-LEDGER.JSONL").blocked, true);
			}
			const virtualRoot = join(ws, "does-not-exist-virtual-root");
			assert.equal(isBlockedCanonicalWrite(virtualRoot, "outputs/.drafts/channel-ledger.jsonl").blocked, true);
			assert.equal(isBlockedCanonicalWrite(virtualRoot, "outputs/.drafts/safe-note.md").blocked, false);
		} finally {
			rmSync(ws, { recursive: true, force: true });
		}
	});

	it("handleStageCommit blocks canonical proposalPath targets and permits normal draft proposalPath", async () => {
		const ws = makeWorkspace();
		try {
			const run = createRun({ workspace: ws, workflow: "derinarastir", mode: null, topic: "Asama Koruma" });
			const slug = run.slug;
			const statePath = join(ws, "outputs", ".plans", `${slug}.state.json`);
			const originalState = readFileSync(statePath, "utf8");
			const draftsAlias = join(ws, "drafts-link");
			symlinkSync(join(ws, "outputs", ".drafts"), draftsAlias, process.platform === "win32" ? "junction" : "dir");

			for (const blockedPath of [
				`outputs/.plans/${slug}.state.json`,
				`outputs/.drafts/${slug}-engine/commits/fake.json`,
				"outputs/.drafts/channel-ledger.jsonl",
				"drafts-link/channel-ledger.jsonl",
			]) {
				const res = await handleStageCommit({
					workspace: ws,
					slug,
					stage: "plan",
					proposalPath: blockedPath,
					proposal: { queries: ["q1"], subquestions: ["s1"] },
				});
				assert.equal(res.ok, false, `expected block for ${blockedPath}`);
				assert.match(res.text, /E_CANONICAL_WRITE_BLOCKED/);
			}
			assert.equal(readFileSync(statePath, "utf8"), originalState);
			assert.equal(existsSync(join(ws, "outputs", ".drafts", "channel-ledger.jsonl")), false);
			assert.equal(existsSync(join(ws, "outputs", ".drafts", `${slug}-engine`, "commits", "fake.json")), false);

			const allowed = await handleStageCommit({
				workspace: ws,
				slug,
				stage: "plan",
				proposalPath: `outputs/.drafts/${slug}-plan-a1.proposed.json`,
				proposal: { summary: "ok", subquestions: ["s1"], queries: ["q1"] },
			});
			assert.equal(existsSync(join(ws, "outputs", ".drafts", `${slug}-plan-a1.proposed.json`)), true);
			assert.doesNotMatch(allowed.text, /E_CANONICAL_WRITE_BLOCKED/);
		} finally {
			rmSync(ws, { recursive: true, force: true });
		}
	});

	it("handleRenderAuxiliaryDoc blocks canonical outputPath/provenance targets without partial writes and permits normal outputs", () => {
		const ws = makeWorkspace();
		try {
			const run = createRun({ workspace: ws, workflow: "derinarastir", mode: null, topic: "Yardimci Koruma" });
			const slug = run.slug;
			const statePath = join(ws, "outputs", ".plans", `${slug}.state.json`);
			markPublished(ws, slug);
			const stateAfterMark = readFileSync(statePath, "utf8");
			const plansAlias = join(ws, "plans-link");
			symlinkSync(join(ws, "outputs", ".plans"), plansAlias, process.platform === "win32" ? "junction" : "dir");

			const payload = {
				title: "Koruma Özeti",
				source: "https://example.org/paper",
				tierLabel: "1",
				claims: ["Örnek iddia."],
				context: "Kısa bağlam.",
				keyPoints: ["Nokta 1."],
				limitations: ["Sınırlama 1."],
				nextQuestions: ["Soru 1?"],
				assessment: "Değerlendirme.",
				sources: [{ title: "Örnek", url: "https://example.org/paper" }],
			};

			for (const blockedPath of [
				`outputs/.plans/${slug}.state.json`,
				`outputs/.drafts/${slug}-engine/aux.md`,
				"outputs/.drafts/channel-ledger.jsonl",
				`outputs/${slug}.md`,
				`plans-link/${slug}.state.json`,
			]) {
				const res = handleRenderAuxiliaryDoc({
					workspaceRoot: ws,
					slug: "ozet-test",
					docKind: "ozet",
					payload,
					outputPath: blockedPath,
					overwrite: true,
					saveToLibrary: false,
				});
				assert.equal(res.ok, false, `expected block for ${blockedPath}`);
				assert.match(res.text, /E_CANONICAL_WRITE_BLOCKED/);
			}
			assert.equal(readFileSync(statePath, "utf8"), stateAfterMark);
			assert.equal(existsSync(join(ws, "outputs", `${slug}.md`)), false);
			assert.equal(existsSync(join(ws, "outputs", `${slug}.provenance.md`)), false);
			assert.equal(existsSync(join(ws, "outputs", ".drafts", "channel-ledger.jsonl")), false);

			const allowed = handleRenderAuxiliaryDoc({
				workspaceRoot: ws,
				slug: "ozet-test",
				docKind: "ozet",
				payload,
				outputPath: "outputs/ozet-test-normal.md",
				saveToLibrary: false,
			});
			assert.equal(allowed.ok, true, allowed.text);
			assert.equal(existsSync(join(ws, "outputs", "ozet-test-normal.md")), true);
		} finally {
			rmSync(ws, { recursive: true, force: true });
		}
	});

	it("handleRenderReport blocks canonical outputPath targets without writing provenance and permits normal draft paths", () => {
		const ws = makeWorkspace();
		try {
			const run = createRun({ workspace: ws, workflow: "derinarastir", mode: null, topic: "Rapor Koruma" });
			const slug = run.slug;
			markPublished(ws, slug);
			const statePath = join(ws, "outputs", ".plans", `${slug}.state.json`);
			const savedState = readFileSync(statePath, "utf8");
			const draftsAlias = join(ws, "drafts-link");
			symlinkSync(join(ws, "outputs", ".drafts"), draftsAlias, process.platform === "win32" ? "junction" : "dir");

			for (const blockedPath of [
				`outputs/.plans/${slug}.state.json`,
				`outputs/.drafts/${slug}-engine/report.md`,
				"outputs/.drafts/channel-ledger.jsonl",
				`outputs/${slug}.md`,
				"drafts-link/channel-ledger.jsonl",
			]) {
				const res = handleRenderReport({
					workspaceRoot: ws,
					workspace: ws,
					slug,
					synthesis: minimalSynthesis(),
					outputPath: blockedPath,
				});
				assert.equal(res.ok, false, `expected block for ${blockedPath}`);
				assert.match(res.text, /E_CANONICAL_WRITE_BLOCKED/);
			}
			assert.equal(readFileSync(statePath, "utf8"), savedState);
			assert.equal(existsSync(join(ws, "outputs", ".drafts", `${slug}-provenance.md`)), false);
			assert.equal(existsSync(join(ws, "outputs", ".drafts", "channel-ledger.jsonl")), false);

			const allowed = handleRenderReport({
				workspaceRoot: ws,
				workspace: ws,
				slug,
				synthesis: minimalSynthesis(),
				outputPath: `outputs/.drafts/${slug}-normal-report.md`,
			});
			assert.equal(allowed.ok, true, allowed.text);
			assert.equal(existsSync(join(ws, "outputs", ".drafts", `${slug}-normal-report.md`)), true);
		} finally {
			rmSync(ws, { recursive: true, force: true });
		}
	});

	it("handleRecordExperiment blocks canonical ledgerPath targets (including symlink/case variants) without appending and permits normal ledger", () => {
		const ws = makeWorkspace();
		try {
			const run = createRun({ workspace: ws, workflow: "derinarastir", mode: null, topic: "Deney Koruma" });
			const slug = run.slug;
			markPublished(ws, slug);
			const ledgerCanonical = join(ws, "outputs", ".drafts", "channel-ledger.jsonl");
			writeFileSync(ledgerCanonical, '{"channel":"pubmed"}\n', "utf8");
			const draftsAlias = join(ws, "drafts-link");
			symlinkSync(join(ws, "outputs", ".drafts"), draftsAlias, process.platform === "win32" ? "junction" : "dir");

			const exp = {
				iteration: 0,
				hypothesis: "Deneme",
				metricName: "f1",
				metricValue: 0.8,
				direction: "higher",
				decision: "baseline",
				command: "node eval.js",
			};
			const blockedTargets = [
				"outputs/.drafts/channel-ledger.jsonl",
				`outputs/.plans/${slug}.state.json`,
				`outputs/.drafts/${slug}-engine/exp.jsonl`,
				`outputs/${slug}.md`,
				"drafts-link/channel-ledger.jsonl",
				...(process.platform === "win32" || process.platform === "darwin"
					? ["OUTPUTS/.DRAFTS/CHANNEL-LEDGER.JSONL"]
					: []),
			];
			for (const ledgerPath of blockedTargets) {
				const res = handleRecordExperiment({ workspaceRoot: ws, experiment: exp, ledgerPath });
				assert.equal(res.ok, false, `expected block for ${ledgerPath}`);
				assert.match(res.text, /E_CANONICAL_WRITE_BLOCKED/);
			}
			assert.equal(readFileSync(ledgerCanonical, "utf8"), '{"channel":"pubmed"}\n');
			assert.equal(existsSync(join(ws, "outputs", `${slug}.md`)), false);

			const allowed = handleRecordExperiment({ workspaceRoot: ws, experiment: exp });
			assert.equal(allowed.ok, true, allowed.text);
			assert.equal(existsSync(join(ws, "autoresearch.jsonl")), true);
		} finally {
			rmSync(ws, { recursive: true, force: true });
		}
	});
});

describe("ENG-02: before_agent_start refreshes live run binding", () => {
	it("updates directive stage and attempt after state advances and still clears finished runs", async () => {
		const ws = makeWorkspace();
		try {
			const fake = createFakePi();
			registerResearchRun(fake.pi);
			const ctx = { cwd: ws, ui: { notify() {} }, sessionManager: { getSessionId: () => "sess-refresh" } };

			// Seed inventory so we also verify seedSlug is preserved across refresh.
			createRun({ workspace: ws, workflow: "derinarastir", mode: null, topic: "Tohum Kaynagi" });
			writeFileSync(
				join(ws, "outputs", ".drafts", "tohum-kaynagi-inventory.json"),
				JSON.stringify({ schemaVersion: 1, slug: "tohum-kaynagi", records: [{ recordId: "R1", title: "Ornek" }] }),
				"utf8",
			);
			const inputRes = fake.handlers.get("input")!(
				{ type: "input", text: "/derinarastir --tohum tohum-kaynagi Guncel Baglama", source: "user" },
				ctx,
			);
			assert.deepEqual(inputRes, { action: "transform", text: "/derinarastir Guncel Baglama" });
			const slug = "guncel-baglama";

			const fireBefore = () => {
				const event: Record<string, unknown> = {
					type: "before_agent_start",
					messageType: "user",
					prompt: "devam",
					systemPrompt: "",
					systemPromptOptions: { sections: {} },
				};
				fake.handlers.get("before_agent_start")!(event, ctx);
				return (event.systemPromptOptions as { sections: Record<string, string> }).sections.katip_research;
			};

			const initialDirective = fireBefore();
			assert.match(initialDirective ?? "", /Aşama: plan · attempt: 1/u);
			assert.match(initialDirective ?? "", new RegExp(`${slug}-<asama>-a1\\.proposed\\.json`, "u"));

			// Advance stage: plan -> evidence.
			const planProposal = `outputs/.drafts/${slug}-plan-a1.proposed.json`;
			writeFileAtomicSync(
				join(ws, planProposal),
				JSON.stringify({ schemaVersion: 1, stage: "plan", attempt: 1, questions: ["q1"], queries: ["sorgu"] }),
			);
			await submitStage({
				workspace: ws,
				slug,
				stage: "plan",
				attempt: 1,
				proposalPath: planProposal,
				inputDigest: computeInputDigest(readRun(ws, slug), "plan", 1),
			});

			const afterPlanDirective = fireBefore();
			assert.match(afterPlanDirective ?? "", /Aşama: evidence · attempt: 1/u);
			assert.match(afterPlanDirective ?? "", /tohum-kaynagi-inventory\.json/u);

			// Simulate revize bumping activeAttempt to 2 and moving next back to draft.
			const statePath = join(ws, "outputs", ".plans", `${slug}.state.json`);
			const state = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
			writeFileSync(
				statePath,
				JSON.stringify({ ...state, activeAttempt: 2, stage: "review", next: "draft" }),
				"utf8",
			);

			const afterReviseDirective = fireBefore();
			assert.match(afterReviseDirective ?? "", /Aşama: draft · attempt: 2/u);
			assert.match(afterReviseDirective ?? "", new RegExp(`${slug}-<asama>-a2\\.proposed\\.json`, "u"));
			assert.match(afterReviseDirective ?? "", /tohum-kaynagi-inventory\.json/u);

			// Completed/published run still clears binding.
			writeFileSync(statePath, JSON.stringify({ ...state, published: true, status: "completed", stage: "done" }), "utf8");
			assert.equal(fireBefore(), undefined);
		} finally {
			rmSync(ws, { recursive: true, force: true });
		}
	});
});
