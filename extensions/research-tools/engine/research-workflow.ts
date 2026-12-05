// `katip.research.v1` adlandırılmış workflow kaynağı ve host kapıları.
//
// Parent planı üretir, motor plan şemasını doğrular; kaynak yalnız mevcut
// researcher/verifier/reviewer rollerini ve kalıcı brief dosyalarını
// kullanır. Her model düğümünden önce canonical aşama kapısı çalışır.
import { resolve } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { RUN_STAGES } from "../../../scripts/lib/research/store.mjs";
import { isBlockedCanonicalWrite } from "./research-run.js";

export const RESEARCH_RESOURCE_NAME = "katip.research.v1";
export const RESEARCH_RESOURCE_VERSION = 1;
const MAX_EVIDENCE_TASKS = 6;
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,79}$/u;
const STAGE_PATTERN = /^[a-z_]+$/u;

// Derin koşuda keşif çocukları yalnız taslak alanına yazar; canonical state,
// motor dizini ve kanal defteri `isBlockedCanonicalWrite` ile korunur.
const DEEP_CHILD_OUTPUT_PREFIX = "outputs/.drafts/";
const VIRTUAL_WORKSPACE_ROOT = resolve("/", "__katip_workspace__");

// Uzlaştırıcı çocuğun tek yapılandırılmış sonucu: hazır olma beyanı.
const RECONCILE_SCHEMA = {
	type: "object",
	properties: {
		status: { type: "string", enum: ["ready", "failed"] },
		reason: { type: "string" },
	},
	required: ["status", "reason"],
	additionalProperties: false,
} as const;

/** Aynı koşunun motor tarafından sahiplenilen öneri/manifest yolları. */
function reservedEvidencePaths(slug: string, attempt: number): string[] {
	return [
		`outputs/.drafts/${slug}-evidence-a${attempt}.proposed.json`,
		`outputs/.drafts/${slug}-reconcile-a${attempt}.manifest.json`,
	];
}

const SIMPLE_SHELL_ARG = /^[A-Za-z0-9_@%+=:,./\\-]+$/u;

/** Tek bir argümanı çift tırnakla sarar; boşluk/özel karakter içeren yollar için. */
export function quoteShellArg(value: string): string {
	if (value.length === 0) return '""';
	return SIMPLE_SHELL_ARG.test(value) ? value : `"${value.replace(/"/gu, '\\"')}"`;
}

export interface ResearchHostCommandInput {
	execPath: string;
	katipJs: string;
	slug: string;
	stage: string;
	attempt: number;
	mode: "once" | "kaydet";
}

/**
 * Host komutu yalnız kurulu Node yolu ve appRoot/bin/katip.js mutlak yoluna
 * sabitlenir; serbest konu/ajan metni shell'e girmez.
 */
export function buildResearchHostCommand(input: ResearchHostCommandInput): string {
	if (!SLUG_PATTERN.test(input.slug)) throw new Error(`Geçersiz slug: ${input.slug}`);
	if (!STAGE_PATTERN.test(input.stage)) throw new Error(`Geçersiz aşama: ${input.stage}`);
	if (!Number.isInteger(input.attempt) || input.attempt < 1) throw new Error(`Geçersiz attempt: ${String(input.attempt)}`);
	return [
		quoteShellArg(input.execPath),
		quoteShellArg(input.katipJs),
		"arastirma",
		"asama",
		input.slug,
		input.stage,
		String(input.attempt),
		input.mode,
	].join(" ");
}

interface EvidenceTask {
	key: string;
	briefPath: string;
	outputPath: string;
}

export type ResearchWorkflowPhase = "pre_draft" | "post_draft";

export interface ResearchWorkflowPlan {
	slug: string;
	planDigest: string;
	candidateAttempt: number;
	workflow: "derinarastir" | "literatur" | null;
	phase?: ResearchWorkflowPhase;
	evidenceTasks: EvidenceTask[];
}

export interface ResolvedResearchWorkflow {
	script: string;
	hostCommands: { key: string; command: string }[];
}

function fail(message: string): { error: string } {
	return { error: message.slice(0, 4096) };
}

/** Kaynak argümanlarını dar ve sabit alanlarla doğrular. */
export function validateResearchWorkflowArgs(args: Readonly<Record<string, unknown>>): { ok: true; plan: ResearchWorkflowPlan } | { ok: false; error: string } {
	const allowed = new Set(["slug", "planDigest", "candidateAttempt", "workflow", "phase", "evidenceTasks"]);
	const unexpected = Object.keys(args).filter((key) => !allowed.has(key));
	if (unexpected.length > 0) return { ok: false, error: `Desteklenmeyen alan: ${unexpected.join(", ")}` };
	const slug = args.slug;
	if (typeof slug !== "string" || !SLUG_PATTERN.test(slug)) return { ok: false, error: "slug geçersiz." };
	const planDigest = args.planDigest;
	if (typeof planDigest !== "string" || !/^sha256:[0-9a-f]{64}$/u.test(planDigest)) return { ok: false, error: "planDigest sha256:<64 hex> olmalı." };
	const candidateAttempt = args.candidateAttempt;
	if (typeof candidateAttempt !== "number" || !Number.isInteger(candidateAttempt) || candidateAttempt < 1) return { ok: false, error: "candidateAttempt pozitif tamsayı olmalı." };
	const workflow = args.workflow;
	if (workflow !== undefined && workflow !== "derinarastir" && workflow !== "literatur") {
		return { ok: false, error: "workflow yalnız derinarastir veya literatur olabilir." };
	}
	const phase = args.phase;
	if (phase !== undefined && phase !== "pre_draft" && phase !== "post_draft") {
		return { ok: false, error: "phase yalnız pre_draft veya post_draft olabilir." };
	}
	const tasksRaw = args.evidenceTasks;
	if (!Array.isArray(tasksRaw) || tasksRaw.length === 0 || tasksRaw.length > MAX_EVIDENCE_TASKS) {
		return { ok: false, error: `evidenceTasks 1-${MAX_EVIDENCE_TASKS} öğe içermeli.` };
	}
	const tasks: EvidenceTask[] = [];
	const keys = new Set<string>();
	const outputs = new Set<string>();
	const deep = workflow === "derinarastir";
	const reserved = deep ? reservedEvidencePaths(slug, candidateAttempt) : [];
	for (const raw of tasksRaw) {
		if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ok: false, error: "evidenceTasks öğesi nesne olmalı." };
		const task = raw as Record<string, unknown>;
		const taskKeys = Object.keys(task).filter((key) => !["key", "briefPath", "outputPath"].includes(key));
		if (taskKeys.length > 0) return { ok: false, error: `evidenceTasks desteklenmeyen alan: ${taskKeys.join(", ")}` };
		const key = task.key;
		const briefPath = task.briefPath;
		const outputPath = task.outputPath;
		if (typeof key !== "string" || !/^[a-z0-9][a-z0-9-]{0,31}$/u.test(key)) return { ok: false, error: "evidenceTasks.key geçersiz." };
		if (keys.has(key)) return { ok: false, error: `evidenceTasks.key yineleniyor: ${key}` };
		keys.add(key);
		for (const [label, value] of [["briefPath", briefPath], ["outputPath", outputPath]] as const) {
			if (typeof value !== "string" || value.length === 0 || value.length > 400) return { ok: false, error: `evidenceTasks.${label} geçersiz.` };
			if (value.includes("\0") || value.includes("..")) return { ok: false, error: `evidenceTasks.${label} güvenli değil.` };
		}
		if (!String(outputPath).startsWith(`outputs/`)) return { ok: false, error: "evidenceTasks.outputPath outputs/ altında olmalı." };
		if (deep) {
			const deepOutput = String(outputPath);
			if (!deepOutput.startsWith(DEEP_CHILD_OUTPUT_PREFIX)) {
				return { ok: false, error: `derinarastir evidenceTasks.outputPath ${DEEP_CHILD_OUTPUT_PREFIX} altında olmalı.` };
			}
			const blocked = isBlockedCanonicalWrite(VIRTUAL_WORKSPACE_ROOT, deepOutput);
			if (blocked.blocked) return { ok: false, error: `evidenceTasks.outputPath korumalı: ${blocked.reason}` };
			if (reserved.includes(deepOutput)) return { ok: false, error: `evidenceTasks.outputPath motor tarafından ayrılmış: ${deepOutput}` };
		}
		if (outputs.has(String(outputPath))) return { ok: false, error: `evidenceTasks.outputPath yineleniyor: ${String(outputPath)}` };
		outputs.add(String(outputPath));
		tasks.push({ key, briefPath: String(briefPath), outputPath: String(outputPath) });
	}
	return {
		ok: true,
		plan: {
			slug,
			planDigest,
			candidateAttempt,
			workflow: (workflow as "derinarastir" | "literatur" | undefined) ?? null,
			...(phase ? { phase: phase as ResearchWorkflowPhase } : {}),
			evidenceTasks: tasks,
		},
	};
}

function hostStep(stage: string, mode: "once" | "kaydet", command: string): string[] {
	const key = `${mode === "once" ? "gate" : "commit"}-${stage}`;
	const variable = `${stage}${mode === "once" ? "Gate" : "Commit"}`;
	return [
		`const ${variable} = await runs.host(${JSON.stringify(key)}, { kind: "command", command: ${JSON.stringify(command)}, timeoutMs: 60000 });`,
		`if (!${variable} || ${variable}.ok === false) throw new Error(${JSON.stringify(`${stage} ${mode} kapısı çalışmadı`)});`,
	];
}

function gateLines(stage: string): string[] {
	return [
		`const ${stage}Action = JSON.parse(String(${stage}Gate.stdout || "{}"));`,
		`if (${stage}Action.action === "blocked") throw new Error(String(${stage}Action.reason || ${JSON.stringify(`${stage} engellendi`)}));`,
	];
}

function stageBlock(plan: ResearchWorkflowPlan, stage: string, agent: string, task: string, onceCommand: string, commitCommand: string): string[] {
	return [
		`// aşama: ${stage}`,
		...hostStep(stage, "once", onceCommand),
		...gateLines(stage),
		`if (${stage}Action.action === "run") {`,
		`  const ${stage}Run = await runs.run(${JSON.stringify(`${stage}-a${plan.candidateAttempt}`)}, { agent: ${JSON.stringify(agent)}, task: ${JSON.stringify(task)} });`,
		`  if (!${stage}Run || ${stage}Run.ok === false) throw new Error(${JSON.stringify(`${stage} alt-ajanı başarısız`)});`,
		...hostStep(stage, "kaydet", commitCommand).map((line) => `  ${line}`),
		"}",
	];
}

function evidenceBlock(plan: ResearchWorkflowPlan, onceCommand: string, commitCommand: string): string[] {
	const deep = plan.workflow === "derinarastir";
	const tasks = plan.evidenceTasks.map((task, index) => {
		const variable = `evidenceTask${index + 1}`;
		const discoveryHandoff = plan.workflow ? ` workflow=${plan.workflow} gorev=kesif envanter=outputs/.drafts/${plan.slug}-inventory.json. Envanterdeki queryLog ve görev özetindeki önceki sorguları oku. Geniş tarama ana ajana ait. Yalnız atanan alt soru için eksik sorguları ve çelişki kontrollerini yap. Başarılı kanal–sorgu–filtre–sayfa bileşimini tekrar çalıştırma. Kapsamı gerçek sorgular ve devir kayıtlarıyla belgele.` : "";
		const taskText = `run=${plan.slug} aşama=evidence attempt=${plan.candidateAttempt} brief=${task.briefPath} çıktı=${task.outputPath}.${discoveryHandoff} Brief dosyasını oku ve bulguları çıktı yoluna yaz; kaynak kimlikleri ve pasaj konumlarını uydurma.`;
		return {
			key: `evidence-${task.key}`,
			variable,
			line: `  const ${variable} = { key: ${JSON.stringify(`evidence-${task.key}`)}, agent: "researcher", task: ${JSON.stringify(taskText)}, output: ${JSON.stringify(task.outputPath)} };`,
		};
	});
	const lines = [
		"// aşama: evidence",
		...hostStep("evidence", "once", onceCommand),
		...gateLines("evidence"),
		'if (evidenceAction.action === "run") {',
		...tasks.map((task) => task.line),
		`  const evidenceChildren = await runs.all([${tasks.map((task) => task.variable).join(", ")}]);`,
		'  if (!evidenceChildren || evidenceChildren.some((child) => !child || child.ok === false)) throw new Error("evidence alt-ajanları başarısız");',
	];
	if (deep) lines.push(...reconcileLines(plan));
	lines.push(...hostStep("evidence", "kaydet", commitCommand).map((line) => `  ${line}`), "}");
	return lines;
}

/**
 * Derin koşuda keşif çocuklarından sonra, evidence commit'inden önce çalışan tek
 * kimlik/erişim uzlaştırıcısı. Çocuk referansları gerçek sonuçlardan veri olarak
 * taşınır; öneri dosyasının tek yazarı bu görevdir.
 */
function reconcileLines(plan: ResearchWorkflowPlan): string[] {
	const attempt = plan.candidateAttempt;
	const key = `evidence-reconcile-a${attempt}`;
	const manifestPath = `outputs/.drafts/${plan.slug}-reconcile-a${attempt}.manifest.json`;
	const proposalPath = `outputs/.drafts/${plan.slug}-evidence-a${attempt}.proposed.json`;
	const childKeys = plan.evidenceTasks.map((task) => `evidence-${task.key}`);
	const childSpec = plan.evidenceTasks.map((task) => ({ key: `evidence-${task.key}`, briefPath: task.briefPath, outputPath: task.outputPath }));
	const taskText =
		`run=${plan.slug} attempt=${attempt} workflow=derinarastir gorev=kimlik-erisim-uzlastir. ` +
		`Tek yazar olduğun evidence önerisi: ${proposalPath}. ` +
		`Keşif çocukları: ${JSON.stringify(childSpec)}. ` +
		"Alt-ajan sonuçlarındaki gerçek referanslar aşağıdaki JSON'dadır; eksik veya okunamayan çocuk çıktısını başarı varsayma. " +
		"Mümkünse tüm tekil DOI/arXiv/SciDB/Unpaywall/Integrity çözümünü tek çağrıda tamamlamak için `katip_kimlik_uzlastir` kullan, ardından envanter ve sorgu günlüğünü `identity.mjs` kurallarıyla öneriye yazıp geri okuyarak doğrula. " +
		"Yalnız doğrulama başarılıysa structuredOutput.status=\"ready\" döndür.";
	return [
		`  const evidenceReconcileKeys = ${JSON.stringify(childKeys)};`,
		"  const evidenceReconcileRefs = evidenceChildren.map((child, index) => ({",
		"    key: evidenceReconcileKeys[index] ?? null,",
		"    ok: child && child.ok !== false,",
		'    outputReference: child && typeof child.outputReference === "string" ? child.outputReference : null,',
		'    outputArtifactPath: child && typeof child.outputArtifactPath === "string" ? child.outputArtifactPath : null,',
		'    savedOutputPath: child && typeof child.savedOutputPath === "string" ? child.savedOutputPath : null,',
		"    outputPathMapping: child && child.outputPathMapping ? child.outputPathMapping : null,",
		"    artifactPaths: child && child.artifactPaths ? child.artifactPaths : null,",
		"  }));",
		`  const evidenceReconcile = await runs.run(${JSON.stringify(key)}, {`,
		'    agent: "researcher",',
		`    task: ${JSON.stringify(taskText)} + JSON.stringify(evidenceReconcileRefs, null, 2),`,
		`    output: ${JSON.stringify(manifestPath)},`,
		'    outputMode: "file-only",',
		`    outputSchema: ${JSON.stringify(RECONCILE_SCHEMA)},`,
		"  });",
		'  if (!evidenceReconcile || evidenceReconcile.ok === false) throw new Error("evidence kimlik/erişim uzlaştırması başarısız");',
		"  const evidenceReadiness = evidenceReconcile.structuredOutput;",
		'  if (!evidenceReadiness || evidenceReadiness.status !== "ready") throw new Error("evidence kimlik/erişim uzlaştırması başarısız");',
	];
}

/**
 * Sabit aşama zincirli workflow script'i. Anahtar ve komutlar motorun kalıcı
 * run alanlarından türetilir; serbest metin yalnız JSON.stringify ile gömülür.
 */
export function buildResearchWorkflowScript(plan: ResearchWorkflowPlan, input: { execPath: string; katipJs: string }): ResolvedResearchWorkflow {
	const stageCommand = (stage: string, mode: "once" | "kaydet") =>
		buildResearchHostCommand({ execPath: input.execPath, katipJs: input.katipJs, slug: plan.slug, stage, attempt: plan.candidateAttempt, mode });
	const deep = plan.workflow === "derinarastir";
	const evidenceHandoff = deep
		? ` Kanıt devri: outputs/.plans/${plan.slug}.state.json içindeki artifacts.evidence yolundaki commit edilmiş evidence dosyasını oku ve markdown alanını kaynak malzeme olarak kullan; değişebilir öneri dosyasına veya tahmini not yoluna dayanma.`
		: "";
	const verifyTask = `run=${plan.slug} aşama=verify attempt=${plan.candidateAttempt}.${deep ? " workflow=derinarastir. Kaynak çeşitliliğini ve kanal kapsamı tablosunu denetle; en az 5 farklı veri tabanı kanalı yoksa FATAL yaz." : ""} Kaynakları getirip kanıt paketini \`katip_arastirma\` (\`islem:\"kanit_paketi_kur\"\`) ile kur; varsa sentez JSON'unu \`rapor_uret\` ile atıflı belgede yeniden üret ve candidateDigest + markdown + claimsValidated alanlarını yaz.${evidenceHandoff}`;
	const reviewTask = `run=${plan.slug} aşama=review attempt=${plan.candidateAttempt}.${deep ? " workflow=derinarastir. Kanal çeşitliliği ve kapsam tablosu eksikse FATAL bulgu yaz." : ""} İncelemeyi \`katip_arastirma\` (\`islem:\"inceleme_kaydet\"\`) ile kaydet veya candidateDigest (draft commit'inin tam sha256 değeri) + findings alanlarını yaz.${evidenceHandoff}`;
	const phase: ResearchWorkflowPhase = plan.phase ?? "pre_draft";
	const lines: string[] = [
		`// KATIP araştırma motoru workflow'u (katip.research.v1 · phase=${phase}).`,
		"// Her model düğümünden önce canonical aşama kapısı çalışır; kapı skip derse model çağrılmaz.",
		"// Taslak sentezi (draft) ana ajana aittir ve hiçbir alt-ajana devredilmez.",
	];
	let stageList: string[];
	if (phase === "post_draft") {
		lines.push(
			...stageBlock(plan, "verify", "verifier", verifyTask, stageCommand("verify", "once"), stageCommand("verify", "kaydet")),
			...stageBlock(plan, "review", "reviewer", reviewTask, stageCommand("review", "once"), stageCommand("review", "kaydet")),
			`return { slug: ${JSON.stringify(plan.slug)}, planDigest: ${JSON.stringify(plan.planDigest)}, attempt: ${plan.candidateAttempt}, phase: "post_draft", nextStage: "publish" };`,
		);
		stageList = ["verify", "review"];
	} else {
		lines.push(
			...stageBlock(plan, "plan", "researcher", `run=${plan.slug} aşama=plan attempt=${plan.candidateAttempt}. Planı outputs/.plans/${plan.slug}.md yoluna yaz.`, stageCommand("plan", "once"), stageCommand("plan", "kaydet")),
			...evidenceBlock(plan, stageCommand("evidence", "once"), stageCommand("evidence", "kaydet")),
			`return { slug: ${JSON.stringify(plan.slug)}, planDigest: ${JSON.stringify(plan.planDigest)}, attempt: ${plan.candidateAttempt}, phase: "pre_draft", nextStage: "draft" };`,
		);
		stageList = ["plan", "evidence"];
	}
	const script = lines.join("\n");
	const hostCommands = RUN_STAGES.filter((stage) => stageList.includes(stage)).flatMap((stage) => [
		{ key: `gate-${stage}`, command: stageCommand(stage, "once") },
		{ key: `commit-${stage}`, command: stageCommand(stage, "kaydet") },
	]);
	return { script, hostCommands };
}

export function resolveResearchWorkflow(
	args: Readonly<Record<string, unknown>>,
	paths: { execPath: string; katipJs: string },
): ResolvedResearchWorkflow | { error: string } {
	const validated = validateResearchWorkflowArgs(args);
	if (!validated.ok) return fail(validated.error);
	try {
		return buildResearchWorkflowScript(validated.plan, paths);
	} catch (error) {
		return fail(error instanceof Error ? error.message : String(error));
	}
}

export function registerResearchWorkflow(pi: ExtensionAPI, paths: { appRoot: string }): void {
	let registration: { dispose(): void } | undefined;
	const execPath = process.execPath;
	const katipJs = resolve(paths.appRoot, "bin", "katip.js");

	let activeSessionGen = 0;
	let workflowResourcesModPromise: Promise<typeof import("pi-subagents/workflow-resources")> | undefined;

	pi.on("session_start", async (_event, ctx) => {
		const gen = ++activeSessionGen;
		registration?.dispose();
		registration = undefined;
		let sessionId: string;
		try {
			sessionId = ctx.sessionManager.getSessionId();
		} catch {
			return;
		}
		try {
			workflowResourcesModPromise ??= import("pi-subagents/workflow-resources").catch((err) => {
				workflowResourcesModPromise = undefined;
				throw err;
			});
			const { registerWorkflowResource } = await workflowResourcesModPromise;
			if (gen !== activeSessionGen) return;
			registration = registerWorkflowResource({
				sessionId,
				definition: {
					name: RESEARCH_RESOURCE_NAME,
					version: RESEARCH_RESOURCE_VERSION,
					resolve: (args) => resolveResearchWorkflow(args, { execPath, katipJs }),
				},
			});
		} catch {
			// Kayıt başarısızsa workflow başlatılamaz; mevcut kanıt motoru çalışmaya devam eder.
			registration = undefined;
		}
	});

	pi.on("session_shutdown", () => {
		activeSessionGen += 1;
		registration?.dispose();
		registration = undefined;
	});
}
