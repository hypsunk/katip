import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
	buildCleanPrompt,
	buildResearchDirective,
	isBlockedCanonicalWrite,
	parseResearchCommand,
	registerResearchRun,
} from "../extensions/research-tools/engine/research-run.js";
import {
	buildResearchHostCommand,
	buildResearchWorkflowScript,
	validateResearchWorkflowArgs,
} from "../extensions/research-tools/engine/research-workflow.js";
import type { ResearchWorkflowPlan } from "../extensions/research-tools/engine/research-workflow.js";
import { buildWorkflowSpawnRequest, correlateSpawn, requestWorkflowSpawn } from "../extensions/research-tools/engine/research-engine.js";
import { registerChannelLedger } from "../extensions/research-tools/engine/channel-ledger.js";
import { getSessionResearchBinding } from "../extensions/research-tools/engine/research-session-state.js";
import { readChannelReceipts } from "../scripts/lib/research/index.mjs";
import { validateResumeRequest } from "../src/commands/research.js";
import { RESEARCH_CHANNELS } from "../scripts/lib/research/coverage.mjs";
import { computeInputDigest, createRun, readRun } from "../scripts/lib/research/index.mjs";
import { writeChannelReceipts } from "./fixtures/research-channel-receipts.js";

const REPO_ROOT = resolve(import.meta.dirname, "..");

function createWorkspace(): string {
	const root = mkdtempSync(join(tmpdir(), "katip-resume-"));
	mkdirSync(join(root, "outputs", ".drafts"), { recursive: true });
	return root;
}

interface FakePi {
	handlers: Map<string, (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown>;
	entries: unknown[];
	pi: ExtensionAPI;
}

function createFakePi(): FakePi {
	const handlers = new Map<string, (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown>();
	const entries: unknown[] = [];
	const fake = {
		on(name: string, handler: (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown) {
			handlers.set(name, handler);
			return () => {};
		},
		appendEntry(_type: string, data: unknown) {
			entries.push(data);
		},
		registerTool() {},
		events: { emit() {}, on: () => () => {} },
	};
	return { handlers, entries, pi: fake as unknown as ExtensionAPI };
}

function createContext(workspace: string) {
	const notifications: { message: string; type: string }[] = [];
	return {
		notifications,
		ctx: {
			cwd: workspace,
			ui: { notify: (message: string, type: string) => notifications.push({ message, type }) },
			sessionManager: { getSessionId: () => "session-1" },
		},
	};
}

/** Derin koşu planı; testler yalnız gerekli alanları geçersiz kılar. */
function deepPlan(overrides: Partial<ResearchWorkflowPlan> = {}): ResearchWorkflowPlan {
	return {
		slug: "migren-glp1",
		planDigest: `sha256:${"a".repeat(64)}`,
		candidateAttempt: 1,
		workflow: "derinarastir",
		evidenceTasks: [
			{ key: "t1", briefPath: "outputs/.drafts/migren-glp1-T1.md", outputPath: "outputs/.drafts/migren-glp1-research-t1.md" },
			{ key: "t2", briefPath: "outputs/.drafts/migren-glp1-T2.md", outputPath: "outputs/.drafts/migren-glp1-research-t2.md" },
		],
		...overrides,
	};
}

interface WorkflowHarnessConfig {
	actions?: Record<string, "run" | "skip" | "blocked">;
	runResults?: Record<string, unknown | (() => unknown)>;
	allResults?: () => unknown[] | Promise<unknown[]>;
}

/**
 * `runs` taşıyıcısının model tarafı: gerçek alt-ajan çağrısı yapmaz, olay
 * sırasını ve host komutlarını kaydeder.
 */
function createWorkflowHarness(config: WorkflowHarnessConfig = {}) {
	const events: string[] = [];
	const runCalls: { key: string; params: Record<string, unknown> }[] = [];
	const hostCalls: { key: string; command: string }[] = [];
	const allCalls: Record<string, unknown>[][] = [];
	const runs = {
		async host(key: string, params: { command: string }) {
			events.push(`host:${key}`);
			hostCalls.push({ key, command: params.command });
			const match = / arastirma asama \S+ (\S+) \d+ (once|kaydet)$/u.exec(params.command);
			if (!match) throw new Error(`beklenmeyen host komutu: ${params.command}`);
			const stage = match[1]!;
			if (match[2] === "once") {
				const action = config.actions?.[stage] ?? "run";
				const payload = action === "blocked" ? { action, reason: `${stage} engellendi` } : { action };
				return { ok: true, stdout: JSON.stringify(payload) };
			}
			return { ok: true, stdout: JSON.stringify({ step: `${stage}-a1` }) };
		},
		async run(key: string, params: Record<string, unknown>) {
			events.push(`run:${key}`);
			runCalls.push({ key, params });
			const configured = config.runResults?.[key];
			if (typeof configured === "function") return (configured as () => unknown)();
			if (configured !== undefined) return configured;
			return { ok: true, output: `${key} çıktısı` };
		},
		async all(items: { key: string }[]) {
			const keys = items.map((item) => item.key).join(",");
			events.push(`all:start:${keys}`);
			allCalls.push(items as unknown as Record<string, unknown>[]);
			const results = config.allResults ? await config.allResults() : items.map((item) => ({ ok: true, output: `${item.key} çıktısı` }));
			events.push(`all:end:${keys}`);
			return results;
		},
	};
	return { events, runs, runCalls, hostCalls, allCalls };
}

function compileWorkflow(script: string) {
	const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...args: string[]) => (runs: unknown, args: unknown) => Promise<unknown>;
	return new AsyncFunction("runs", "args", script);
}

const HOST_PATHS = { execPath: "node", katipJs: "/repo/bin/katip.js" } as const;

test("slash metni ayrıştırılır ve temiz isteme dönüştürülür", () => {
	assert.deepEqual(parseResearchCommand("/derinarastir GLP-1 ve migren"), {
		command: "derinarastir",
		resumeSlug: null,
		mode: null,
		topic: "GLP-1 ve migren",
	});
	assert.deepEqual(parseResearchCommand("/literatur sistemli migren çalışmaları"), {
		command: "literatur",
		resumeSlug: null,
		mode: "sistemli",
		topic: "migren çalışmaları",
	});
	assert.deepEqual(parseResearchCommand("/derinarastir --devam migren-glp1"), {
		command: "derinarastir",
		resumeSlug: "migren-glp1",
		mode: null,
		topic: "",
	});
	assert.equal(parseResearchCommand("/arama dergipark x"), null);
	assert.equal(parseResearchCommand("merhaba"), null);
	assert.equal(buildCleanPrompt({ command: "literatur", resumeSlug: null, mode: "hizli", topic: "x" }), "/literatur hizli x");
});

test("motor yönergesi slug, attempt ve gate komutlarını taşır", () => {
	const directive = buildResearchDirective({
		slug: "migren-glp1",
		workflow: "derinarastir",
		mode: null,
		attempt: 2,
		stage: "draft",
		next: "verify",
		statePath: "outputs/.plans/migren-glp1.state.json",
	});
	assert.match(directive, /katip arastirma asama migren-glp1 <asama> 2 once/u);
	assert.match(directive, /outputs\/\.drafts\/migren-glp1-<asama>-a2\.proposed\.json/u);
	assert.match(directive, /bilimsel doğruluk sertifikası değildir/u);
});

test("input hook yeni koşu açar, --devam ile sürdürür ve hatayı handled döner", () => {
	const workspace = createWorkspace();
	const fake = createFakePi();
	registerResearchRun(fake.pi);
	const input = fake.handlers.get("input")!;
	const { ctx, notifications } = createContext(workspace);

	const created = input({ type: "input", text: "/derinarastir Migren ve GLP-1", source: "user" }, ctx);
	assert.deepEqual(created, { action: "transform", text: "/derinarastir Migren ve GLP-1" });
	const state = readRun(workspace, "migren-ve-glp-1");
	assert.equal(state.workflow, "derinarastir");
	assert.equal((fake.entries.at(-1) as { slug: string }).slug, "migren-ve-glp-1");

	const resumed = input({ type: "input", text: "/derinarastir --devam migren-ve-glp-1", source: "user" }, ctx);
	assert.deepEqual(resumed, { action: "transform", text: "/derinarastir" });

	const conflict = input({ type: "input", text: "/derinarastir --devam migren-ve-glp-1 yeni konu", source: "user" }, ctx);
	assert.deepEqual(conflict, { action: "handled" });
	assert.match(notifications.at(-1)!.message, /yeni konu verilemez/u);

	const missing = input({ type: "input", text: "/literatur --devam yok-boyle-bir-kosu", source: "user" }, ctx);
	assert.deepEqual(missing, { action: "handled" });
	assert.match(notifications.at(-1)!.message, /E_RUN_MISSING/u);

	const other = input({ type: "input", text: "/arama dergipark transformers", source: "user" }, ctx);
	assert.deepEqual(other, { action: "continue" });

	const before = fake.handlers.get("before_agent_start")!;
	const event: Record<string, unknown> = {
		type: "before_agent_start",
		messageType: "user",
		prompt: "/derinarastir Migren ve GLP-1",
		systemPrompt: "",
		systemPromptOptions: { sections: {} },
	};
	before(event, ctx);
	const sections = (event.systemPromptOptions as { sections: Record<string, string> }).sections;
	assert.match(sections.katip_research ?? "", /migren-ve-glp-1/u);
});

test("canonical state, commit dizini ve yayın hedefleri doğrudan yazılamaz", () => {
	const workspace = createWorkspace();
	createRun({ workspace, workflow: "derinarastir", mode: null, topic: "Yazma kilidi" });
	assert.equal(isBlockedCanonicalWrite(workspace, "outputs/.plans/yazma-kilidi.state.json").blocked, true);
	assert.equal(isBlockedCanonicalWrite(workspace, "outputs/.drafts/yazma-kilidi-engine/commits/x.json").blocked, true);
	assert.equal(isBlockedCanonicalWrite(workspace, "outputs/.drafts/channel-ledger.jsonl").blocked, true);
	assert.equal(isBlockedCanonicalWrite(workspace, "outputs/yazma-kilidi.md").blocked, false);
	assert.equal(isBlockedCanonicalWrite(workspace, "../kacis.md").blocked, false);

	const statePath = join(workspace, "outputs", ".plans", "yazma-kilidi.state.json");
	const state = JSON.parse(readFileSync(statePath, "utf8"));
	writeFileSync(statePath, JSON.stringify({ ...state, pendingPublication: { digest: "sha256:" + "a".repeat(64) } }), "utf8");
	const publishedGuard = isBlockedCanonicalWrite(workspace, "outputs/yazma-kilidi.md");
	assert.equal(publishedGuard.blocked, true);
	if (publishedGuard.blocked) assert.match(publishedGuard.reason, /teslim/u);
	assert.equal(isBlockedCanonicalWrite(workspace, "outputs/yazma-kilidi.provenance.md").blocked, true);
	assert.equal(isBlockedCanonicalWrite(workspace, "outputs/yazma-kilidi-verification.md").blocked, true);
	assert.equal(isBlockedCanonicalWrite(workspace, "OUTPUTS/YAZMA-KILIDI.PROVENANCE.MD").blocked, true);
});

test("--devam isteği Pi başlatılmadan önce katı biçimde doğrulanır", () => {
	const workspace = createWorkspace();
	createRun({ workspace, workflow: "derinarastir", mode: null, topic: "Devam testi" });
	const slug = "devam-testi";
	const base = { workspace, workflow: "derinarastir", slug, rest: [], prompt: undefined, mode: undefined, sessionFlags: false };

	assert.deepEqual(validateResumeRequest(base), { workflow: "derinarastir", slug });
	assert.throws(() => validateResumeRequest({ ...base, workflow: "ozetle" }), /yalnız/u);
	assert.throws(() => validateResumeRequest({ ...base, rest: ["konu"] }), /yeni konu/u);
	assert.throws(() => validateResumeRequest({ ...base, prompt: "x" }), /--prompt/u);
	assert.throws(() => validateResumeRequest({ ...base, mode: "json" }), /--mode/u);
	assert.throws(() => validateResumeRequest({ ...base, sessionFlags: true }), /--continue/u);
	assert.throws(() => validateResumeRequest({ ...base, slug: "Yok-Boyle" }), /geçerli bir çalışma adı/u);
	assert.throws(() => validateResumeRequest({ ...base, slug: "bulunmayan-kosu" }), /E_RUN_MISSING/u);
});

test("host kapısı komutu kurulu node ve mutlak katip yoluna sabitlenir", () => {
	const command = buildResearchHostCommand({
		execPath: "C:\\Program Files\\nodejs\\node.exe",
		katipJs: "C:\\KATIP kurulum\\bin\\katip.js",
		slug: "migren-glp1",
		stage: "plan",
		attempt: 2,
		mode: "once",
	});
	assert.equal(command, '"C:\\Program Files\\nodejs\\node.exe" "C:\\KATIP kurulum\\bin\\katip.js" arastirma asama migren-glp1 plan 2 once');
	assert.throws(() => buildResearchHostCommand({ execPath: "node", katipJs: "katip.js", slug: "kötü slug", stage: "plan", attempt: 1, mode: "once" }), /Geçersiz slug/u);
	assert.throws(() => buildResearchHostCommand({ execPath: "node", katipJs: "katip.js", slug: "x", stage: "plan; rm -rf /", attempt: 1, mode: "once" }), /Geçersiz aşama/u);
	assert.throws(() => buildResearchHostCommand({ execPath: "node", katipJs: "katip.js", slug: "x", stage: "plan", attempt: 0, mode: "once" }), /Geçersiz attempt/u);
});

test("workflow argümanları dar doğrulanır ve derin hedef kısıtı uygulanır", () => {
	const good = {
		slug: "migren-glp1",
		planDigest: `sha256:${"a".repeat(64)}`,
		candidateAttempt: 1,
		workflow: "derinarastir" as const,
		evidenceTasks: [{ key: "t1", briefPath: "outputs/.drafts/migren-glp1-T1.md", outputPath: "outputs/.drafts/migren-glp1-research-t1.md" }],
	};
	const validated = validateResearchWorkflowArgs(good);
	assert.equal(validated.ok, true);

	assert.equal(validateResearchWorkflowArgs({ ...good, extra: 1 }).ok, false);
	assert.equal(validateResearchWorkflowArgs({ ...good, slug: "Büyük Slug" }).ok, false);
	assert.equal(validateResearchWorkflowArgs({ ...good, evidenceTasks: [] }).ok, false);
	assert.equal(validateResearchWorkflowArgs({ ...good, evidenceTasks: [{ key: "t1", briefPath: "../kacis.md", outputPath: "outputs/x.json" }] }).ok, false);
	assert.equal(validateResearchWorkflowArgs({ ...good, evidenceTasks: [{ key: "t1", briefPath: "briefs/t1.md", outputPath: "tmp/x.json" }] }).ok, false);

	// Derin koşuda çocuk hedefi motorun korumalı yollarına veya ayrılmış
	// öneri/manifest yollarına çakılamaz.
	const deepOutput = (outputPath: string) => validateResearchWorkflowArgs({ ...good, evidenceTasks: [{ key: "t1", briefPath: "outputs/.drafts/b.md", outputPath }] });
	assert.equal(deepOutput("outputs/.drafts/migren-glp1-engine/x.json").ok, false);
	assert.equal(deepOutput("outputs/.plans/migren-glp1.state.json").ok, false);
	assert.equal(deepOutput("outputs/.drafts/channel-ledger.jsonl").ok, false);
	assert.equal(deepOutput("outputs/.drafts/migren-glp1-evidence-a1.proposed.json").ok, false);
	assert.equal(deepOutput("outputs/.drafts/migren-glp1-reconcile-a1.manifest.json").ok, false);
	assert.equal(deepOutput("outputs/migren-glp1.md").ok, false);
	assert.equal(deepOutput("outputs/.drafts/migren-glp1-research-t1.md").ok, true);

	// İş akışı belirtilmediğinde eski kabul davranışı korunur.
	const unscoped = validateResearchWorkflowArgs({ ...good, workflow: undefined, evidenceTasks: [{ key: "t1", briefPath: "briefs/t1.md", outputPath: "outputs/x.json" }] });
	assert.equal(unscoped.ok, true);

	const script = buildResearchWorkflowScript(deepPlan(), { execPath: "node", katipJs: "/repo/bin/katip.js" });
	// Üretilen script geçerli async JavaScript olmalı.
	const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
	assert.doesNotThrow(() => new AsyncFunction("runs", "args", script.script));
	assert.equal(script.hostCommands.length, 10);
	assert.ok(script.hostCommands.every((grant) => grant.command.includes("/repo/bin/katip.js") || grant.command.startsWith("node")));
});

test("derin workflow keşif çocukları bitmeden uzlaştırma ve commit çalıştırmaz", async () => {
	const first = Promise.withResolvers<unknown>();
	const second = Promise.withResolvers<unknown>();
	const allEntered = Promise.withResolvers<void>();
	const harness = createWorkflowHarness({
		allResults: async () => {
			allEntered.resolve();
			return Promise.all([first.promise, second.promise]);
		},
		runResults: { "evidence-reconcile-a1": { ok: true, structuredOutput: { status: "ready", reason: "uzlaştırma tamam" } } },
	});
	const pending = compileWorkflow(buildResearchWorkflowScript(deepPlan(), HOST_PATHS).script)(harness.runs, {});

	await allEntered.promise;
	assert.deepEqual(harness.events.filter((event) => event.startsWith("run:evidence-reconcile")), []);
	assert.equal(harness.events.includes("host:commit-evidence"), false);
	assert.equal(harness.events.includes("run:draft-a1"), false);

	first.resolve({ ok: true, output: "birinci" });
	await first.promise;
	await Promise.resolve();
	assert.deepEqual(harness.events.filter((event) => event.startsWith("run:evidence-reconcile")), []);
	assert.equal(harness.events.includes("host:commit-evidence"), false);

	second.resolve({ ok: true, output: "ikinci" });
	await pending;

	const tail = harness.events.slice(harness.events.indexOf("all:end:evidence-t1,evidence-t2"));
	assert.deepEqual(tail, [
		"all:end:evidence-t1,evidence-t2",
		"run:evidence-reconcile-a1",
		"host:commit-evidence",
		"host:gate-draft",
		"run:draft-a1",
		"host:commit-draft",
		"host:gate-verify",
		"run:verify-a1",
		"host:commit-verify",
		"host:gate-review",
		"run:review-a1",
		"host:commit-review",
	]);
});

test("keşif çocuğu başarısızsa uzlaştırma ve evidence commit'i çalışmaz", async () => {
	const harness = createWorkflowHarness({ allResults: () => [{ ok: false }, { ok: true }] });
	await assert.rejects(compileWorkflow(buildResearchWorkflowScript(deepPlan(), HOST_PATHS).script)(harness.runs, {}), /evidence alt-ajanları başarısız/u);
	assert.equal(harness.events.some((event) => event.startsWith("run:evidence-reconcile")), false);
	assert.equal(harness.events.includes("host:commit-evidence"), false);
	assert.equal(harness.events.includes("run:draft-a1"), false);
});

test("uzlaştırıcı hazır değilse evidence commit'i ve sonraki aşamalar çalışmaz", async () => {
	const cases: { label: string; result: unknown | (() => unknown) }[] = [
		{ label: "ok:false", result: { ok: false } },
		{ label: "undefined sonuç", result: () => undefined },
		{ label: "status failed", result: { ok: true, structuredOutput: { status: "failed", reason: "bayat" } } },
		{ label: "structuredOutput eksik", result: { ok: true } },
		{ label: "status bozuk", result: { ok: true, structuredOutput: { status: "hazır" } } },
	];
	for (const item of cases) {
		const harness = createWorkflowHarness({ runResults: { "evidence-reconcile-a1": item.result } });
		await assert.rejects(compileWorkflow(buildResearchWorkflowScript(deepPlan(), HOST_PATHS).script)(harness.runs, {}), /evidence kimlik\/erişim uzlaştırması başarısız/u, item.label);
		assert.equal(harness.events.includes("host:commit-evidence"), false, item.label);
		assert.equal(harness.events.includes("run:draft-a1"), false, item.label);
	}

	const rejecting = createWorkflowHarness({
		runResults: {
			"evidence-reconcile-a1": () => {
				throw new Error("çocuk çöktü");
			},
		},
	});
	await assert.rejects(compileWorkflow(buildResearchWorkflowScript(deepPlan(), HOST_PATHS).script)(rejecting.runs, {}), /çocuk çöktü/u);
	assert.equal(rejecting.events.includes("host:commit-evidence"), false);
	assert.equal(rejecting.events.includes("run:draft-a1"), false);
});

test("gate skip keşif ve uzlaştırmayı atlar, blocked model çağrısından önce durur", async () => {
	const skipping = createWorkflowHarness({ actions: { evidence: "skip" } });
	await compileWorkflow(buildResearchWorkflowScript(deepPlan(), HOST_PATHS).script)(skipping.runs, {});
	assert.equal(skipping.events.some((event) => event.startsWith("run:evidence-")), false);
	assert.equal(skipping.events.includes("host:commit-evidence"), false);
	assert.equal(skipping.events.includes("run:draft-a1"), true);

	const blocked = createWorkflowHarness({ actions: { evidence: "blocked" } });
	await assert.rejects(compileWorkflow(buildResearchWorkflowScript(deepPlan(), HOST_PATHS).script)(blocked.runs, {}), /evidence engellendi/u);
	assert.equal(blocked.events.some((event) => event.startsWith("run:evidence-")), false);
	assert.equal(blocked.events.includes("run:draft-a1"), false);
});

test("literatur ve iş akışsız üretimlerde uzlaştırma düğümü yoktur", async () => {
	for (const workflow of ["literatur", null] as const) {
		const plan = deepPlan({
			workflow,
			evidenceTasks: [{ key: "t1", briefPath: "outputs/.drafts/migren-glp1-T1.md", outputPath: "outputs/.drafts/migren-glp1-research-t1.md" }],
		});
		const resolved = buildResearchWorkflowScript(plan, HOST_PATHS);
		assert.equal(resolved.script.includes("evidence-reconcile"), false, String(workflow));
		const harness = createWorkflowHarness();
		await compileWorkflow(resolved.script)(harness.runs, {});
		assert.deepEqual(harness.events.filter((event) => event.startsWith("run:evidence-reconcile")), []);
		assert.equal(harness.events.includes("host:commit-evidence"), true);
		assert.equal(harness.events.includes("run:draft-a1"), true);
	}
});

test("attempt 2 üretiminde uzlaştırma anahtarı attempt 2'dir", async () => {
	const plan = deepPlan({ candidateAttempt: 2 });
	const harness = createWorkflowHarness({ runResults: { "evidence-reconcile-a2": { ok: true, structuredOutput: { status: "ready", reason: "tamam" } } } });
	await compileWorkflow(buildResearchWorkflowScript(plan, HOST_PATHS).script)(harness.runs, {});
	assert.equal(harness.events.includes("run:evidence-reconcile-a2"), true);
	assert.equal(harness.events.includes("run:evidence-reconcile-a1"), false);
	const reconcile = harness.runCalls.find((call) => call.key === "evidence-reconcile-a2")!;
	assert.equal(reconcile.params.agent, "researcher");
	assert.equal(reconcile.params.output, "outputs/.drafts/migren-glp1-reconcile-a2.manifest.json");
	assert.equal(reconcile.params.outputMode, "file-only");
});

test("çocuk yollarındaki tırnak ve yeni satır script'i bozmaz, veri olarak taşınır", async () => {
	const quoted = 'outputs/.drafts/t1-"alıntı".md';
	const multiline = "outputs/.drafts/migren-glp1-T2\n.md";
	const tasks = [
		{ key: "t1", briefPath: quoted, outputPath: "outputs/.drafts/migren-glp1-research-t1.md" },
		{ key: "t2", briefPath: multiline, outputPath: "outputs/.drafts/migren-glp1-research-t2.md" },
	];
	const validated = validateResearchWorkflowArgs({ slug: "migren-glp1", planDigest: `sha256:${"a".repeat(64)}`, candidateAttempt: 1, workflow: "derinarastir", evidenceTasks: tasks });
	assert.equal(validated.ok, true);

	const harness = createWorkflowHarness({ runResults: { "evidence-reconcile-a1": { ok: true, structuredOutput: { status: "ready", reason: "tamam" } } } });
	await compileWorkflow(buildResearchWorkflowScript(deepPlan({ evidenceTasks: tasks }), HOST_PATHS).script)(harness.runs, {});
	const children = harness.allCalls[0]!;
	assert.equal(String(children[0]!.task).includes(quoted), true);
	assert.equal(String(children[1]!.task).includes(multiline), true);
	const reconcile = harness.runCalls.find((call) => call.key === "evidence-reconcile-a1")!;
	const task = String(reconcile.params.task);
	assert.ok(task.includes(JSON.stringify(quoted).slice(1, -1)));
	assert.ok(task.includes(JSON.stringify(multiline).slice(1, -1)));
	assert.equal(harness.hostCalls.some((call) => call.command.includes("alıntı") || call.command.includes("\n")), false);
});

test("uzlaştırıcı gerçek çocuk referanslarını veri olarak alır", async () => {
	const harness = createWorkflowHarness({
		allResults: () => [
			{
				ok: true,
				output: "birinci",
				savedOutputPath: "outputs/.drafts/gercek-1.md",
				outputArtifactPath: "C:/tmp/art-1.md",
				outputPathMapping: { savedPath: "outputs/.drafts/gercek-1.md" },
				artifactPaths: { outputPath: "C:/tmp/art-1.md" },
				outputReference: "Output saved to: C:/tmp/art-1.md",
			},
			{ ok: true, output: "ikinci", savedOutputPath: "outputs/.drafts/gercek-2.md", outputArtifactPath: "C:/tmp/art-2.md" },
		],
		runResults: { "evidence-reconcile-a1": { ok: true, structuredOutput: { status: "ready", reason: "tamam" } } },
	});
	await compileWorkflow(buildResearchWorkflowScript(deepPlan(), HOST_PATHS).script)(harness.runs, {});
	const reconcile = harness.runCalls.find((call) => call.key === "evidence-reconcile-a1")!;
	const task = String(reconcile.params.task);
	for (const expected of ["gercek-1.md", "gercek-2.md", "C:/tmp/art-1.md", "C:/tmp/art-2.md", "outputs/.drafts/migren-glp1-research-t1.md"]) {
		assert.ok(task.includes(expected), expected);
	}
	const schema = reconcile.params.outputSchema as { required: string[]; additionalProperties: boolean };
	assert.deepEqual(schema.required, ["status", "reason"]);
	assert.equal(schema.additionalProperties, false);
});

test("downstream görevleri commit edilmiş evidence kaydını okur", async () => {
	const harness = createWorkflowHarness({ runResults: { "evidence-reconcile-a1": { ok: true, structuredOutput: { status: "ready", reason: "tamam" } } } });
	await compileWorkflow(buildResearchWorkflowScript(deepPlan(), HOST_PATHS).script)(harness.runs, {});
	for (const key of ["draft-a1", "verify-a1", "review-a1"]) {
		const call = harness.runCalls.find((entry) => entry.key === key)!;
		const task = String(call.params.task);
		assert.ok(task.includes("artifacts.evidence"), key);
		assert.ok(task.includes("markdown"), key);
		assert.equal(task.includes("-evidence-a1.proposed.json"), false, key);
	}
});

test("RPC spawn zarfı kurulur; yanıt kaybı yeniden dispatch etmez", async () => {
	const request = buildWorkflowSpawnRequest({ requestId: "req-1", workflow: "katip.research.v1", args: { slug: "x" }, cwd: "/w" });
	assert.deepEqual(request, {
		version: 1,
		requestId: "req-1",
		method: "spawn",
		params: { workflow: "katip.research.v1", args: { slug: "x" }, async: true, cwd: "/w" },
	});

	const emitted: unknown[] = [];
	const handlers = new Map<string, (data: unknown) => void>();
	const events = {
		emit(channel: string, data: unknown) {
			emitted.push({ channel, data });
			if (channel === "subagents:rpc:v1:request") {
				const reply = handlers.get(`subagents:rpc:v1:reply:req-2`);
				reply?.({ version: 1, requestId: "req-2", success: true, data: { runId: "run-42" } });
			}
		},
		on(channel: string, handler: (data: unknown) => void) {
			handlers.set(channel, handler);
			return () => handlers.delete(channel);
		},
	};
	const started = await requestWorkflowSpawn(events, buildWorkflowSpawnRequest({ requestId: "req-2", workflow: "w", args: {}, cwd: "/w" }), { timeoutMs: 1000 });
	assert.deepEqual(started, { status: "started", runId: "run-42" });

	emitted.length = 0;
	const silent = { emit(channel: string, data: unknown) { emitted.push({ channel, data }); }, on: () => () => {} };
	const unknown = await requestWorkflowSpawn(silent, buildWorkflowSpawnRequest({ requestId: "req-3", workflow: "w", args: {}, cwd: "/w" }), { timeoutMs: 20 });
	assert.equal(unknown.status, "unknown");
	assert.equal(emitted.length, 1);
	assert.equal((emitted[0] as { channel: string }).channel, "subagents:rpc:v1:request");

	const correlationHandlers = new Map<string, (data: unknown) => void>();
	const correlating = {
		emit(channel: string) {
			correlationHandlers.get(channel.replace("v1:request", "v1:reply:rpc-spawn-req-4"))?.({ success: true, data: { details: { runId: "run-99" } } });
		},
		on(channel: string, handler: (data: unknown) => void) {
			correlationHandlers.set(channel, handler);
			return () => correlationHandlers.delete(channel);
		},
	};
	assert.equal(await correlateSpawn(correlating, "req-4", { timeoutMs: 200 }), "run-99");
	assert.equal(await correlateSpawn({ emit() {}, on: () => () => {} }, "req-5", { timeoutMs: 20 }), null);
});

test("asama CLI'si gerçek süreçte kapıyı çalıştırır, commit eder ve sonra skip döner", () => {
	const workspace = createWorkspace();
	createRun({ workspace, workflow: "derinarastir", mode: null, topic: "Asama kapisi" });
	const env = { ...process.env, KATIP_TELEMETRY: "0", PI_OFFLINE: "1", KATIP_HOME: join(workspace, "home") };
	const run = (...args: string[]) =>
		spawnSync(process.execPath, ["--import", "tsx", join(REPO_ROOT, "src", "index.ts"), "--cwd", workspace, ...args], {
			cwd: REPO_ROOT,
			env,
			encoding: "utf8",
		});

	const first = run("arastirma", "asama", "asama-kapisi", "plan", "1", "once");
	assert.equal(first.status, 0, first.stderr);
	assert.equal(JSON.parse(first.stdout).action, "run");

	const state = readRun(workspace, "asama-kapisi");
	const digest = computeInputDigest(state, "plan", 1);
	writeFileSync(
		join(workspace, "outputs", ".drafts", "asama-kapisi-plan-a1.proposed.json"),
		JSON.stringify({ schemaVersion: 1, stage: "plan", attempt: 1, sections: [] }),
		"utf8",
	);
	void digest;

	const commit = run("arastirma", "asama", "asama-kapisi", "plan", "1", "kaydet");
	assert.equal(commit.status, 0, commit.stderr);
	assert.equal(JSON.parse(commit.stdout).step, "plan-a1");

	const skip = run("arastirma", "asama", "asama-kapisi", "plan", "1", "once");
	assert.equal(JSON.parse(skip.stdout).action, "skip");
	assert.equal(readRun(workspace, "asama-kapisi").next, "evidence");

	const durum = run("arastirma", "durum", "asama-kapisi");
	assert.equal(durum.status, 0, durum.stderr);
	assert.equal(JSON.parse(durum.stdout).next, "evidence");

	const kontrol = run("arastirma", "kontrol", "asama-kapisi");
	assert.equal(kontrol.status, 0, kontrol.stderr);
	assert.equal(JSON.parse(kontrol.stdout).ok, true);

	const missing = run("arastirma", "durum", "olmayan-kosu");
	assert.equal(missing.status, 1);
	assert.match(missing.stderr, /E_RUN_MISSING|koşusu yok/u);
});

test("evidence commit'i eksik öneriyi reddeder, dosya hazırlanınca markdown'ı dondurur", () => {
	const workspace = createWorkspace();
	const state = createRun({ workspace, workflow: "derinarastir", mode: null, topic: "Kanit kesintisi" });
	const slug = state.slug;
	writeChannelReceipts(workspace, slug, state.runId);
	const env = { ...process.env, KATIP_TELEMETRY: "0", PI_OFFLINE: "1", KATIP_HOME: join(workspace, "home") };
	const run = (...args: string[]) =>
		spawnSync(process.execPath, ["--import", "tsx", join(REPO_ROOT, "src", "index.ts"), "--cwd", workspace, ...args], {
			cwd: REPO_ROOT,
			env,
			encoding: "utf8",
		});

	writeFileSync(
		join(workspace, "outputs", ".drafts", `${slug}-plan-a1.proposed.json`),
		JSON.stringify({ schemaVersion: 1, stage: "plan", attempt: 1, sections: [] }),
		"utf8",
	);
	assert.equal(run("arastirma", "asama", slug, "plan", "1", "kaydet").status, 0);
	assert.equal(JSON.parse(run("arastirma", "asama", slug, "plan", "1", "once").stdout).action, "skip");
	assert.equal(JSON.parse(run("arastirma", "asama", slug, "evidence", "1", "once").stdout).action, "run");

	// Öneri yokken kaydet hata verir; state evidence aşamasında kalır.
	const missing = run("arastirma", "asama", slug, "evidence", "1", "kaydet");
	assert.notEqual(missing.status, 0);
	assert.equal(readRun(workspace, slug).next, "evidence");
	assert.equal(readRun(workspace, slug).completed.includes("evidence-a1"), false);

	// Öneri hazırlanınca commit edilir ve markdown canonical kayda donar.
	const markdown = `# ${slug} uzlaştırması\n\n| aşama | kaynak | durum |\n|---|---|---|\n| keşif | openalex | ok |\n`;
	const proposalPath = join(workspace, "outputs", ".drafts", `${slug}-evidence-a1.proposed.json`);
	writeFileSync(
		proposalPath,
		JSON.stringify({
			schemaVersion: 1,
			stage: "evidence",
			attempt: 1,
			channelCoverage: [...RESEARCH_CHANNELS, "web_search"].map((channel) => ({ channel, query: `${channel} sorgu`, results: 1, used: 1 })),
			markdown,
		}),
		"utf8",
	);
	const committed = run("arastirma", "asama", slug, "evidence", "1", "kaydet");
	assert.equal(committed.status, 0, committed.stderr);
	const afterCommit = readRun(workspace, slug);
	assert.equal(afterCommit.next, "draft");
	assert.equal(JSON.parse(readFileSync(join(workspace, afterCommit.artifacts.evidence), "utf8")).markdown, markdown);

	// Öneri dosyası silinse de canonical evidence okunabilir kalır.
	rmSync(proposalPath);
	assert.equal(JSON.parse(readFileSync(join(workspace, readRun(workspace, slug).artifacts.evidence), "utf8")).markdown, markdown);
});

test("Faz 2: iki aktif koşu varken oturuma bağlı runId web_search makbuzunu eşler ve session_start geri yükler", () => {
	const workspace = createWorkspace();
	try {
		const run1 = createRun({ workspace, workflow: "derinarastir", mode: null, topic: "Birinci Aktif Koşu" });
		const run2 = createRun({ workspace, workflow: "derinarastir", mode: null, topic: "İkinci Aktif Koşu" });

		const handlers = new Map<string, (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown>();
		const fakePi = {
			on(name: string, fn: (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown) {
				handlers.set(name, fn);
			},
			appendEntry() {},
			registerTool() {},
		} as never;
		registerResearchRun(fakePi);
		registerChannelLedger(fakePi);

		const ctx = {
			cwd: workspace,
			ui: { notify() {} },
			sessionManager: {
				getSessionId: () => "sess-multi",
				getBranch: () => [
					{
						type: "custom",
						customType: "katip:research-run",
						data: { slug: run2.slug, runId: run2.runId, workflow: "derinarastir" },
					},
				],
			},
		};
		handlers.get("session_start")!({}, ctx);
		assert.equal(getSessionResearchBinding(workspace)?.runId, run2.runId);

		handlers.get("tool_result")!(
			{
				toolCallId: "tc-web-2",
				toolName: "web_search",
				input: { query: "test query" },
				isError: false,
				structuredContent: { results: [{ url: "https://example.org", title: "x" }] },
			},
			ctx,
		);
		const receiptsRun2 = readChannelReceipts({ workspace, slug: run2.slug, runId: run2.runId });
		const receiptsRun1 = readChannelReceipts({ workspace, slug: run1.slug, runId: run1.runId });
		assert.equal(receiptsRun2.length, 1);
		assert.equal(receiptsRun1.length, 0);
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});

test("buildResearchWorkflowScript hiçbir aşamada writer zamanlamaz ve yalnız kayıtlı rolleri kullanır", async () => {
	const allowedAgents = new Set(["researcher", "verifier", "reviewer"]);
	const { script } = buildResearchWorkflowScript(deepPlan(), HOST_PATHS);
	assert.equal(script.includes('"writer"'), false);
	const harness = createWorkflowHarness({
		allResults: () => [{ ok: true }, { ok: true }],
		runResults: {
			"evidence-reconcile-a1": { ok: true, structuredOutput: { status: "ready" } },
		},
	});
	const fn = compileWorkflow(script);
	await fn(harness.runs, {});
	const scheduledAgents = [
		...harness.runCalls.map((call) => call.params.agent),
		...harness.allCalls.flatMap((items) => items.map((item) => item.agent)),
	];
	assert.ok(scheduledAgents.length > 0);
	for (const agent of scheduledAgents) {
		assert.notEqual(agent, "writer");
		assert.ok(allowedAgents.has(String(agent)), `beklenmeyen ajan rolü: ${String(agent)}`);
	}
});
