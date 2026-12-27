// `katip_arastirma` — model çağırmayan araştırma motoru aracı.
//
// Ajanların gerçek araç makbuzlarını (source_check, fetch_content, document_parse,
// bilimsel veri tabanı aramaları) kalıcı, içerik adresli snapshot artefaktlarına
// dönüştürür; alıntıların kaynak metindeki birebir konumunu hesaplar ve ajanın
// önerdiği kanıt paketini denetler. Semantik hüküm ajanındır.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import {
	EVIDENCE_BUNDLE_FILE_SUFFIX,
	ResearchError,
	readChannelReceipts,
	readRun,
	resolveWorkspacePath,
	resolveWorkspaceRoot,
	sha256,
	summarizeChannelReceipts,
	updateRunMetadata,
	type AuxiliaryDocKind,
	validateEvidenceBundleSync,
	writeEvidenceArtifacts,
} from "../../../scripts/lib/research/index.mjs";
import {
	captureReceipts,
	formatPreparedSourcesSummary,
	locateQuote,
	materializeSnapshots,
	type WebCoverageInput,
} from "./research-bundle-tool.js";
import {
	normalizeEvidenceJudgmentArg,
	normalizeQuickScanJudgmentArg,
	normalizeSynthesisArg,
	prepareResearchEngineArguments,
	resolveInlineOrPathPayload,
} from "./research-engine-helpers.js";
import {
	AUX_PAYLOAD_PARAM_SCHEMA,
	EVIDENCE_JUDGMENT_PARAM_SCHEMA,
	QUICK_SCAN_PARAM_SCHEMA,
	REVIEW_PARAM_SCHEMA,
	STAGE_PROPOSAL_PARAM_SCHEMA,
	SYNTHESIS_PARAM_SCHEMA,
} from "./research-engine-schemas.js";
import { WorkspaceReceiptStore, resolveReceiptFilter, resolveRecordingScope } from "./research-receipt-store.js";
import { getSessionResearchBinding } from "./research-session-state.js";
import { RESEARCH_RESOURCE_NAME, validateResearchWorkflowArgs } from "./research-workflow.js";
import { createToolProgressReporter } from "../ui/tool-progress.js";

export interface WorkflowSpawnRequest {
	version: 1;
	requestId: string;
	method: "spawn";
	params: { workflow: string; args: Record<string, unknown>; async: true; cwd: string };
}

/** Public RPC zarfı; requestId korelasyon anahtarıdır, run kimliği değildir. */
export function buildWorkflowSpawnRequest(input: {
	requestId: string;
	workflow: string;
	args: Record<string, unknown>;
	cwd: string;
}): WorkflowSpawnRequest {
	return {
		version: 1,
		requestId: input.requestId,
		method: "spawn",
		params: { workflow: input.workflow, args: input.args, async: true, cwd: input.cwd },
	};
}

interface EventBusLike {
	emit: (channel: string, data: unknown) => void;
	on: (channel: string, handler: (data: unknown) => void) => () => void;
}

export type WorkflowSpawnOutcome =
	| { status: "started"; runId: string | null }
	| { status: "unknown"; reason: string };

/**
 * Workflow'u public event-bus RPC'siyle başlatır. Yanıt gelmezse hiçbir zaman
 * "başlamadı" varsayılmaz ve kör yeniden dispatch yapılmaz.
 */
export function requestWorkflowSpawn(
	events: EventBusLike,
	request: WorkflowSpawnRequest,
	options: { timeoutMs?: number } = {},
): Promise<WorkflowSpawnOutcome> {
	const timeoutMs = options.timeoutMs ?? 30_000;
	return new Promise((resolve) => {
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const unsubscribe = events.on(`subagents:rpc:v1:reply:${request.requestId}`, (reply) => {
			if (settled) return;
			settled = true;
			if (timer !== undefined) clearTimeout(timer);
			unsubscribe();
			const record = typeof reply === "object" && reply !== null ? (reply as Record<string, unknown>) : {};
			if (record.success === true || record.ok === true) {
				const data = typeof record.data === "object" && record.data !== null ? (record.data as Record<string, unknown>) : {};
				const runId = typeof data.runId === "string" ? data.runId : typeof data.id === "string" ? data.id : null;
				resolve({ status: "started", runId });
				return;
			}
			const error = typeof record.error === "object" && record.error !== null ? (record.error as Record<string, unknown>) : {};
			const message = typeof error.message === "string" ? error.message : typeof record.error === "string" ? record.error : "Workflow başlatılamadı.";
			resolve({ status: "unknown", reason: message });
		});
		timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			unsubscribe();
			resolve({ status: "unknown", reason: `RPC yanıtı ${timeoutMs} ms içinde gelmedi; korelasyon gerekli.` });
		}, timeoutMs);
		timer.unref?.();
		events.emit("subagents:rpc:v1:request", request);
	});
}

/** Kayıp spawn yanıtı için tek korelasyon denemesi; sonuç yoksa null döner. */
export function correlateSpawn(
	events: EventBusLike,
	requestId: string,
	options: { timeoutMs?: number } = {},
): Promise<string | null> {
	return new Promise((resolve) => {
		const correlationId = `rpc-spawn-${requestId}`;
		const replyChannel = `subagents:rpc:v1:reply:${correlationId}`;
		let settled = false;
		let corrTimer: ReturnType<typeof setTimeout> | undefined;
		const unsubscribe = events.on(replyChannel, (reply) => {
			if (settled) return;
			settled = true;
			if (corrTimer !== undefined) clearTimeout(corrTimer);
			unsubscribe();
			const record = typeof reply === "object" && reply !== null ? (reply as Record<string, unknown>) : {};
			const data = typeof record.data === "object" && record.data !== null ? (record.data as Record<string, unknown>) : {};
			const details = typeof data.details === "object" && data.details !== null ? (data.details as Record<string, unknown>) : {};
			const runId = typeof details.runId === "string" ? details.runId : typeof data.runId === "string" ? data.runId : null;
			resolve(runId);
		});
		corrTimer = setTimeout(() => {
			if (settled) return;
			settled = true;
			unsubscribe();
			resolve(null);
		}, options.timeoutMs ?? 10_000);
		corrTimer.unref?.();
		events.emit("subagents:rpc:v1:request", {
			version: 1,
			requestId: correlationId,
			method: "status",
			params: { id: correlationId },
		});
	});
}

const CAPTURABLE_RECEIPT_TOOLS = new Set([
	"source_check",
	"fetch_content",
	"document_parse",
	"katip_science_database_search",
	"alpha_get_paper",
	"read",
]);

export function registerResearchEngine(pi: ExtensionAPI): void {
	const receiptStore = new WorkspaceReceiptStore();

	pi.on("tool_result", (event, ctx) => {
		if (event.isError || !CAPTURABLE_RECEIPT_TOOLS.has(event.toolName)) return undefined;
		try {
			const workspaceRoot = resolveWorkspaceRoot(ctx.cwd);
			const receipts = captureReceipts(event, { workspaceRoot });
			if (receipts.length === 0) return undefined;
			receiptStore.addReceipts(workspaceRoot, receipts, resolveRecordingScope(workspaceRoot, ctx));
		} catch {
			// Yakalama hatası aracı bozmaz; gate eksik makbuz nedeniyle başarısız olur.
		}
		return undefined;
	});

	pi.on("session_shutdown", () => {
		receiptStore.clear();
	});

	pi.registerTool({
		name: "katip_arastirma",
		label: "KATIP Araştırma Motoru",
		description:
			"Model çağırmayan araştırma motoru: gözlenen araç makbuzlarını kalıcı kaynak snapshot'larına dönüştürür, alıntının kaynak metindeki birebir konumunu hesaplar ve ajanın kanıt paketini denetler. Bilimsel hüküm vermez; yalnız kayıt, pasaj ve kapsam tutarlılığını denetler.",
		promptSnippet:
			"Kanıt doğrulaması için birincil yol olarak `kanit_paketi_kur` kullanın (veya düşük düzeyde `kaynak_hazirla`, `pasaj_bul`, `kanit_kontrol` ile öneri paketini denetleyin). Hızlı taramada (`/arastir`) sonuç puanlama/özet/çıkarım JSON'unu `hizli_yayinla` ile yayınlayın.",
		promptGuidelines: [
			"`kaynak_hazirla` yalnız bu oturumda gerçekten çalıştırdığınız source_check, fetch_content, document_parse ve katip_science_database_search çağrılarının gözlenen çıktılarını kalıcılaştırır. Snapshot üretmek için kaynağı yeniden uydurmayın; araçları gerçekten çağırın.",
			"`pasaj_bul` alıntıyı verilen snapshot'ın metninde birebir arar ve UTF-16 [start,end) konumunu döndürür. Alıntıyı çevirmeyin, kısaltmayın, özetlemeyin ve noktalama değiştirmeyin; bulunamazsa daha kısa bir birebir parça seç.",
			"`kanal_durum` bu koşuda gerçekten gözlenen veri tabanı ve web araması makbuzlarını özetler. Evidence commit'inden önce beyan edeceğiniz kanalları bu makbuzlarla karşılaştırın; eksik kanalı kendiniz arayın veya `n/a` yapın.",
			"`kanit_kontrol` yalnız kayıt/pasaj/kapsam bağlantısını denetler. Dönen hüküm bilimsel doğruluk sertifikası değildir; `supports`, `contradicts` ve `does_not_address` sizin değerlendirmenizdir.",
			"`does_not_address` yalnız kaynağın tam metni incelendiğinde verilebilir; erişilemeyen kaynak için `unassessable` ve `verdict: null` kullanın.",
			"`hizli_yayinla` için `slug` ve `judgment` JSON nesnesini verin; en iyi 3–6 erişilebilir makaleyi okuduktan sonra `directAnswer`, `themes`, `summaries[]` (`readingDepth`, `methodology`, `sampleOrSetting`, `keyFindings`, `caveat`), `takeaways[].evidenceLevel`, `practicalGuidance` ve `openQuestions` alanlarını akıcı Türkçeyle doldurun. Motor `outputs/<slug>-hizli.md` ve `.provenance.md` dosyalarını yazar.",
			"`kanit_paketi_kur` için `documentPath` ve kompakt `evidenceJudgment` (`{ claims, evidence }`, isteğe bağlı `origins`) verin; alıntılar snapshot'larda otomatik konumlandırılır, `.claims.proposed.json` + `.claims.validated.json` üretilir.",
			"`rapor_uret` için `slug` ve yapılandırılmış `synthesis` JSON nesnesi verin; motor atıflı/tablo-ekli Markdown taslağı veya atıflı raporu deterministik biçimde yazar.",
			"`asama_kaydet` satır içi `proposal` nesnesini kabul eder (`schemaVersion`, `stage`, `attempt` otomatik doldurulup `.proposed.json` yazılır); öneri JSON'u üretmek için bash kullanmayın.",
			"`inceleme_kaydet` için `slug` ve `review` JSON nesnesi verin (`candidateDigest` isteğe bağlıdır, commit edilmiş `draft` özetinden otomatik doldurulur); motor `-verification.md` ve `review-a<attempt>.proposed.json` dosyalarını yazar.",
			"`belge_uret` için `slug`, `docKind` (`ozet|karsilastir|denetle|incele|tarif|taslak|tekrarla|oneri`) ve `payload` JSON nesnesi verin; çıkarılmış büyük PDF metinlerini okumak için bash `grep` yerine `belge_parcala` kullanın.",
			"Doğrulama hatasında motor satır içi `judgment`/`synthesis`/`evidenceJudgment` yükünü `outputs/.drafts/<slug>-<islem>.pending.json` olarak kaydeder; tüm JSON'u baştan yazmak yerine yalnızca hatalı satırı `edit` ile düzeltip `judgmentPath`/`synthesisPath`/`evidenceJudgmentPath` ile yeniden çağırın.",
		],
		prepareArguments: (args) => prepareResearchEngineArguments(args) as never,
		parameters: Type.Object(
			{
				islem: Type.Union([
					Type.Literal("kaynak_hazirla"),
					Type.Literal("pasaj_bul"),
					Type.Literal("kanit_kontrol"),
					Type.Literal("kanal_durum"),
					Type.Literal("baslat"),
					Type.Literal("hizli_yayinla"),
					Type.Literal("kanit_paketi_kur"),
					Type.Literal("rapor_uret"),
					Type.Literal("inceleme_kaydet"),
					Type.Literal("belge_uret"),
					Type.Literal("asama_once"),
					Type.Literal("asama_kaydet"),
					Type.Literal("teslim"),
					Type.Literal("revize"),
					Type.Literal("belge_parcala"),
					Type.Literal("deney_kaydet"),
				]),
				documentPath: Type.Optional(Type.String({ description: "Doğrulanacak belgenin çalışma alanına göreli yolu (kaynak_hazirla, pasaj_bul ve kanit_kontrol için zorunlu)." })),
				proposalPath: Type.Optional(Type.String({ description: "kanit_kontrol veya asama_kaydet için öneri JSON yolu." })),
				proposal: Type.Optional(STAGE_PROPOSAL_PARAM_SCHEMA),
				snapshotId: Type.Optional(Type.String({ description: "pasaj_bul için kaynak_hazirla'nın döndürdüğü snapshot kimliği." })),
				quote: Type.Optional(Type.String({ description: "pasaj_bul için kaynak metinde birebir geçen alıntı." })),
				slug: Type.Optional(Type.String({ description: "Koşu veya belge slug'ı." })),
				stage: Type.Optional(Type.String({ description: "asama_once ve asama_kaydet için aşama adı (plan|evidence|draft|verify|review)." })),
				inputDigest: Type.Optional(Type.String({ description: "asama_kaydet için isteğe bağlı girdi özeti (boşsa motor hesaplar)." })),
				reviewDigest: Type.Optional(Type.String({ description: "revize için isteğe bağlı review commit özeti." })),
				reason: Type.Optional(Type.String({ description: "revize için düzeltme gerekçesi." })),
				planDigest: Type.Optional(Type.String({ description: "baslat için onaylanmış plan commit özeti." })),
				candidateAttempt: Type.Optional(Type.Number({ description: "baslat için aday attempt numarası." })),
				evidenceTasks: Type.Optional(
					Type.Unsafe<Array<{ key: string; briefPath: string; outputPath: string }>>({
						type: "array",
						maxItems: 6,
						items: Type.Object(
							{
								key: Type.String(),
								briefPath: Type.String(),
								outputPath: Type.String(),
							},
							{ additionalProperties: false },
						),
					}),
				),
				judgment: Type.Optional(QUICK_SCAN_PARAM_SCHEMA),
				judgmentPath: Type.Optional(Type.String({ description: "hizli_yayinla için çalışma alanı içi QuickScanJudgment JSON dosya yolu (satır içi judgment yerine)." })),
				webCoverage: Type.Optional(
					Type.Object(
						{
							status: Type.Union([Type.Literal("ok"), Type.Literal("empty"), Type.Literal("blocked"), Type.Literal("error"), Type.Literal("n/a")]),
							returned: Type.Optional(Type.Number()),
							detail: Type.Optional(Type.String()),
						},
						{ additionalProperties: false },
					),
				),
				evidenceJudgment: Type.Optional(EVIDENCE_JUDGMENT_PARAM_SCHEMA),
				evidenceJudgmentPath: Type.Optional(Type.String({ description: "kanit_paketi_kur için çalışma alanı içi EvidenceJudgment JSON dosya yolu (satır içi evidenceJudgment yerine)." })),
				synthesis: Type.Optional(SYNTHESIS_PARAM_SCHEMA),
				synthesisPath: Type.Optional(Type.String({ description: "rapor_uret için çalışma alanı içi ResearchSynthesis JSON dosya yolu (satır içi synthesis yerine)." })),
				review: Type.Optional(REVIEW_PARAM_SCHEMA),
				outputPath: Type.Optional(Type.String({ description: "rapor_uret veya belge_uret için isteğe bağlı çıktı dosyası yolu." })),
				validatedBundlePath: Type.Optional(Type.String({ description: "rapor_uret için isteğe bağlı .claims.validated.json yolu." })),
				autoRevalidate: Type.Optional(Type.Boolean({ description: "rapor_uret için true ise atıflı belge üzerinde kanıt paketini yeniden doğrular ve verify önerisi yazar." })),
				overwrite: Type.Optional(Type.Boolean({ description: "hizli_yayinla ve belge_uret için mevcut dosyanın üzerine yazmaya izin verir (varsayılan false: -2 soneki üretir)." })),
				saveToLibrary: Type.Optional(Type.Boolean({ description: "hizli_yayinla, teslim ve belge_uret kaynaklarını varsayılan olarak kütüphaneye ekler. Kapatmak için false verin." })),
				standalone: Type.Optional(Type.Boolean({ description: "kanit_paketi_kur için koşusuz (yardımcı belge) doğrulama kipini zorlar." })),
				phase: Type.Optional(Type.Union([Type.Literal("pre_draft"), Type.Literal("post_draft")], { description: "baslat için iş akışı fazı: pre_draft (plan→evidence) veya post_draft (verify→review)." })),
				docx: Type.Optional(Type.String({ description: "teslim için DOCX dışa aktarma biçimi (kaeu|yok-tez|dergipark|both|all|off)." })),
				profil: Type.Optional(Type.String({ description: "teslim DOCX üretimi için profil kimliği veya YAML yolu." })),
				stil: Type.Optional(Type.String({ description: "teslim DOCX üretimi için atıf stili (apa|isnad|ieee|vancouver|numeric)." })),
				dil: Type.Optional(Type.String({ description: "teslim DOCX üretimi için dil (tr-TR|en-US)." })),
				korHakem: Type.Optional(Type.Boolean({ description: "teslim DOCX üretiminde kör hakem anonimleştirmesi." })),
				onKontrol: Type.Optional(Type.Boolean({ description: "teslim DOCX üretiminde ön kontrol kapısı." })),
				dogrula: Type.Optional(Type.Boolean({ description: "teslim öncesinde DOI bütünlük doğrulaması çalıştırır." })),
				cevrimdisi: Type.Optional(Type.Boolean({ description: "dogrula için çevrimdışı Retraction Watch kipi." })),
				kati: Type.Optional(Type.Boolean({ description: "dogrula sonucunda kritik bütünlük hatası varsa teslimi durdurur." })),
				exportFormats: Type.Optional(Type.Array(Type.Union([Type.Literal("bib"), Type.Literal("json")]), { description: "hizli_yayinla için isteğe bağlı ek çıktı biçimleri: [\"bib\", \"json\"]." })),
				attempt: Type.Optional(Type.Number({ description: "inceleme_kaydet, asama_once veya asama_kaydet için isteğe bağlı attempt numarası." })),
				docKind: Type.Optional(
					Type.Union([
						Type.Literal("ozet"),
						Type.Literal("karsilastir"),
						Type.Literal("denetle"),
						Type.Literal("incele"),
						Type.Literal("tarif"),
						Type.Literal("taslak"),
						Type.Literal("tekrarla"),
						Type.Literal("oneri"),
					]),
				),
				payload: Type.Optional(AUX_PAYLOAD_PARAM_SCHEMA),
				sourcePath: Type.Optional(Type.String({ description: "belge_parcala için bölünecek .md/.txt veya document_parse .json yolu." })),
				maxChunkChars: Type.Optional(Type.Number({ description: "belge_parcala için parça başına azami karakter (varsayılan 16000)." })),
				overlapChars: Type.Optional(Type.Number({ description: "belge_parcala için parçalar arası örtüşme karakteri (varsayılan 400)." })),
				experiment: Type.Optional(Type.Unsafe<Record<string, unknown>>({ type: "object", description: "deney_kaydet için deney ölçüm nesnesi.", additionalProperties: true })),
				ledgerPath: Type.Optional(Type.String({ description: "deney_kaydet için isteğe bağlı JSONL yolu (varsayılan autoresearch.jsonl)." })),
			},
			{ additionalProperties: false },
		),
		async execute(_toolCallId, params, _signal, onUpdate, ctx) {
			const progress = createToolProgressReporter(onUpdate, {
				initialPhase: `${params.islem} hazırlanıyor`,
				detail: params.slug ?? params.documentPath,
			});
			try {
			const workspaceRoot = resolveWorkspaceRoot(ctx.cwd);
			// Dinamik araç etkinleştirmeli modellerde web/alt-ajan araçları ilk
			// istekte görünmez. Motor çağrısı bunları açsın; model bir sonraki
			// istekte web_search/fetch_content ve subagent araçlarını görür.
			if (ctx.executeTool) {
				const activeTools = typeof (pi as { getActiveTools?: unknown }).getActiveTools === "function"
					? (pi as { getActiveTools: () => string[] }).getActiveTools()
					: undefined;
				const allToolNames = typeof (pi as { getAllTools?: unknown }).getAllTools === "function"
					? (pi as { getAllTools: () => Array<string | { name?: string }> }).getAllTools().map((t) => (typeof t === "string" ? t : t?.name ?? ""))
					: undefined;
				const needWeb = !(Array.isArray(activeTools) && activeTools.includes("web_search")) && (!allToolNames || allToolNames.includes("web_enable"));
				const needSubagents = !(Array.isArray(activeTools) && activeTools.includes("subagent")) && (!allToolNames || allToolNames.includes("subagents_enable"));
				if (needWeb || needSubagents) {
					progress.update({ phase: "Araç erişimleri hazırlanıyor" }, { force: true });
					const jobs: Promise<unknown>[] = [];
					if (needWeb) jobs.push(ctx.executeTool("web_enable", {}).catch(() => undefined));
					if (needSubagents) jobs.push(ctx.executeTool("subagents_enable", {}).catch(() => undefined));
					await Promise.all(jobs);
				}
			}
			if (params.islem === "kanal_durum") {
				progress.update({ phase: "Kanal makbuzları özetleniyor", detail: params.slug }, { force: true });
				if (!params.slug) {
					return { isError: true, content: [{ type: "text", text: "kanal_durum için slug zorunlu." }], details: { error: "E_ARGUMENT_MISSING" } };
				}
				try {
					const state = readRun(ctx.cwd, params.slug);
					const receipts = readChannelReceipts({ workspace: ctx.cwd, slug: state.slug, runId: state.runId, since: state.createdAt });
					const summary = summarizeChannelReceipts(receipts);
					const text = JSON.stringify({ run: state.slug, summary }, null, 2);
					return { content: [{ type: "text", text }], details: { run: state.slug, summary } };
				} catch (error) {
					const message = error instanceof ResearchError ? `${error.code}: ${error.message}` : String(error);
					return { isError: true, content: [{ type: "text", text: message }], details: { error: message } };
				}
			}
			if (params.islem === "baslat") {
				progress.update(
					{
						phase: "Araştırma iş akışı başlatılıyor",
						detail: params.slug,
						stages: [
							{ id: "validate", label: "Koşu doğrulama", status: "running" },
							{ id: "lock", label: "Başlatma kaydı", status: "pending" },
							{ id: "spawn", label: "Alt-ajan iş akışı", status: "pending" },
						],
					},
					{ force: true },
				);
				const validated = validateResearchWorkflowArgs({
					slug: params.slug,
					planDigest: params.planDigest,
					candidateAttempt: params.candidateAttempt,
					evidenceTasks: params.evidenceTasks,
				});
				if (!validated.ok) {
					return { isError: true, content: [{ type: "text", text: validated.error }], details: { error: validated.error } };
				}
				const slug = validated.plan.slug;
				let state;
				try {
					state = readRun(ctx.cwd, slug);
				} catch (error) {
					const message = error instanceof ResearchError ? `${error.code}: ${error.message}` : String(error);
					return { isError: true, content: [{ type: "text", text: message }], details: { error: message } };
				}
				// İlk doğrulama workflow taşımaz; iş akışına özgü hedef kısıtları
				// yalnız canonical state okunduktan sonra uygulanabilir.
				const scoped = validateResearchWorkflowArgs({
					slug: params.slug,
					planDigest: params.planDigest,
					candidateAttempt: params.candidateAttempt,
					workflow: state.workflow,
					...(params.phase ? { phase: params.phase } : {}),
					evidenceTasks: params.evidenceTasks,
				});
				if (!scoped.ok) {
					return { isError: true, content: [{ type: "text", text: scoped.error }], details: { error: scoped.error } };
				}
				if (state.pendingLaunch) {
					return {
						isError: true,
						content: [
							{
								type: "text",
								text: `"${slug}" için çözülmemiş bir başlatma niyeti var (requestId ${state.pendingLaunch.requestId}). Kör yeniden dispatch yapılmaz.`,
							},
						],
						details: { pendingLaunch: state.pendingLaunch },
					};
				}
				const requestId = randomUUID();
				const workflowArgs = {
					slug,
					planDigest: scoped.plan.planDigest,
					candidateAttempt: scoped.plan.candidateAttempt,
					workflow: state.workflow,
					...(scoped.plan.phase ? { phase: scoped.plan.phase } : {}),
					evidenceTasks: scoped.plan.evidenceTasks,
				};
				const request = buildWorkflowSpawnRequest({ requestId, workflow: RESEARCH_RESOURCE_NAME, args: workflowArgs, cwd: ctx.cwd });
				progress.setStage("validate", { status: "done" });
				progress.setStage("lock", { status: "running" });
				progress.update({ phase: "Başlatma kaydı yazılıyor", detail: slug }, { force: true });
				await updateRunMetadata({ workspace: ctx.cwd, slug }, (fresh) => {
					fresh.pendingLaunch = {
						requestId,
						sourceRunId: fresh.nativeHeadRunId,
						argsDigest: sha256(JSON.stringify(workflowArgs)),
						scriptDigest: sha256(`${RESEARCH_RESOURCE_NAME}@1`),
						attempt: fresh.activeAttempt,
					};
				});
				progress.setStage("lock", { status: "done" });
				progress.setStage("spawn", { status: "running" });
				progress.update({ phase: "Alt-ajan iş akışı başlatılıyor", detail: "Alt-ajan RPC yanıtı bekleniyor" }, { force: true });
				const outcome = await requestWorkflowSpawn(pi.events, request, { timeoutMs: 30_000 });
				if (outcome.status === "started" && outcome.runId) {
					const updated = await updateRunMetadata({ workspace: ctx.cwd, slug }, (fresh) => {
						fresh.nativeRootRunId ??= outcome.runId;
						fresh.nativeHeadRunId = outcome.runId;
						fresh.pendingLaunch = null;
					});
					return {
						content: [{ type: "text", text: `Workflow başlatıldı: ${RESEARCH_RESOURCE_NAME} (run ${outcome.runId}).` }],
						details: { runId: outcome.runId, revision: updated.revision, workflow: RESEARCH_RESOURCE_NAME },
					};
				}
				progress.update({ phase: "RPC korelasyonu kontrol ediliyor", detail: "Başlatma yanıtı doğrulanıyor" }, { force: true });
				const correlated = await correlateSpawn(pi.events, requestId, { timeoutMs: 10_000 });
				if (correlated) {
					await updateRunMetadata({ workspace: ctx.cwd, slug }, (fresh) => {
						fresh.nativeRootRunId ??= correlated;
						fresh.nativeHeadRunId = correlated;
						fresh.pendingLaunch = null;
					});
					return {
						content: [{ type: "text", text: `Workflow yanıtı kayboldu ama korelasyonla bağlandı: run ${correlated}.` }],
						details: { runId: correlated, correlated: true },
					};
				}
				return {
					isError: true,
					content: [
						{
							type: "text",
							text: `Başlatma sonucu belirsiz: RPC yanıtı gelmedi ve "rpc-spawn-${requestId}" korelasyonu bulunamadı. Bekleyen niyet kayıtta kaldı; yeniden dispatch yapılmadı. Durumu gözleyip karar verin.`,
						},
					],
					details: { pendingLaunch: true, requestId },
				};
			}
			if (params.islem === "hizli_yayinla") {
				let resolvedSlug = params.slug?.trim();
				if (!resolvedSlug) {
					const binding = getSessionResearchBinding(workspaceRoot);
					if (
						binding &&
						binding.slug !== "__arastir__" &&
						existsSync(join(workspaceRoot, "outputs", ".drafts", `${binding.slug}-inventory.json`))
					) {
						resolvedSlug = binding.slug;
					}
				}
				if (!resolvedSlug) {
					return { isError: true, content: [{ type: "text", text: "hizli_yayinla için slug zorunlu." }], details: { error: "E_ARGUMENT_MISSING" } };
				}
				const resolvedJudgment = resolveInlineOrPathPayload({
					workspaceRoot,
					inlineValue: params.judgment,
					filePath: params.judgmentPath,
					label: "judgment dosyası",
					missingMessage: "hizli_yayinla için judgment JSON nesnesi veya judgmentPath zorunlu.",
					normalize: normalizeQuickScanJudgmentArg,
				});
				if (!resolvedJudgment.ok) {
					return { isError: true, content: [{ type: "text", text: resolvedJudgment.text }], details: { error: resolvedJudgment.error } };
				}
				progress.update({ phase: "Hızlı tarama raporu ve kaynak kökeni üretiliyor", detail: resolvedSlug }, { force: true });
				const { handleQuickScanPublish } = await import("./research-quickscan-publish.js");
				const outcome = handleQuickScanPublish({
					workspaceRoot,
					workspace: ctx.cwd,
					slug: resolvedSlug,
					judgment: resolvedJudgment.value,
					fromPath: resolvedJudgment.fromPath,
					webCoverage: params.webCoverage as WebCoverageInput | undefined,
					overwrite: params.overwrite,
					saveToLibrary: params.saveToLibrary,
					exportFormats: params.exportFormats,
					receipts: receiptStore.getReceipts(
						workspaceRoot,
						resolveReceiptFilter({ workspaceRoot, slug: resolvedSlug, ctx }),
					),
				});
				return {
					...(outcome.ok ? {} : { isError: true }),
					content: [{ type: "text", text: outcome.text }],
					details: outcome.details,
				};
			}
			if (params.islem === "kanit_paketi_kur") {
				if (!params.documentPath) {
					return { isError: true, content: [{ type: "text", text: "kanit_paketi_kur için documentPath zorunlu." }], details: { error: "E_ARGUMENT_MISSING" } };
				}
				const resolvedEvidence = resolveInlineOrPathPayload({
					workspaceRoot,
					inlineValue: params.evidenceJudgment,
					filePath: params.evidenceJudgmentPath,
					label: "evidenceJudgment dosyası",
					missingMessage: "kanit_paketi_kur için evidenceJudgment JSON nesnesi veya evidenceJudgmentPath zorunlu.",
					normalize: normalizeEvidenceJudgmentArg,
				});
				if (!resolvedEvidence.ok) {
					return { isError: true, content: [{ type: "text", text: resolvedEvidence.text }], details: { error: resolvedEvidence.error } };
				}
				progress.update({ phase: "Kanıt paketi kuruluyor ve alıntılar konumlandırılıyor", detail: params.documentPath }, { force: true });
				const receiptFilter = resolveReceiptFilter({ workspaceRoot, slug: params.slug, documentPath: params.documentPath, ctx });
				const { handleBuildEvidenceBundle } = await import("./research-report-tool.js");
				const outcome = handleBuildEvidenceBundle({
					workspaceRoot,
					workspace: ctx.cwd,
					documentPath: params.documentPath,
					slug: params.slug,
					standalone: params.standalone,
					evidenceJudgment: resolvedEvidence.value,
					fromPath: resolvedEvidence.fromPath,
					receipts: receiptStore.getReceipts(workspaceRoot, receiptFilter),
				});
				return {
					...(outcome.ok ? {} : { isError: true }),
					content: [{ type: "text", text: outcome.text }],
					details: outcome.details,
				};
			}
			if (params.islem === "rapor_uret") {
				if (!params.slug) {
					return { isError: true, content: [{ type: "text", text: "rapor_uret için slug zorunlu." }], details: { error: "E_ARGUMENT_MISSING" } };
				}
				const resolvedSynthesis = resolveInlineOrPathPayload({
					workspaceRoot,
					inlineValue: params.synthesis,
					filePath: params.synthesisPath,
					label: "synthesis dosyası",
					missingMessage: "rapor_uret için synthesis JSON nesnesi veya synthesisPath zorunlu.",
					normalize: normalizeSynthesisArg,
				});
				if (!resolvedSynthesis.ok) {
					return { isError: true, content: [{ type: "text", text: resolvedSynthesis.text }], details: { error: resolvedSynthesis.error } };
				}
				progress.update({ phase: "Atıflı araştırma raporu üretiliyor", detail: params.slug }, { force: true });
				const { handleRenderReport } = await import("./research-report-tool.js");
				const outcome = handleRenderReport({
					workspaceRoot,
					workspace: ctx.cwd,
					slug: params.slug,
					synthesis: resolvedSynthesis.value,
					fromPath: resolvedSynthesis.fromPath,
					outputPath: params.outputPath,
					validatedBundlePath: params.validatedBundlePath,
					autoRevalidate: params.autoRevalidate,
				});
				return {
					...(outcome.ok ? {} : { isError: true }),
					content: [{ type: "text", text: outcome.text }],
					details: outcome.details,
				};
			}
			if (params.islem === "inceleme_kaydet") {
				if (!params.slug) {
					return { isError: true, content: [{ type: "text", text: "inceleme_kaydet için slug zorunlu." }], details: { error: "E_ARGUMENT_MISSING" } };
				}
				if (params.review === undefined) {
					return { isError: true, content: [{ type: "text", text: "inceleme_kaydet için review JSON nesnesi zorunlu." }], details: { error: "E_ARGUMENT_MISSING" } };
				}
				progress.update({ phase: "Doğrulama incelemesi kaydediliyor", detail: params.slug }, { force: true });
				const { handleSaveReview } = await import("./research-report-tool.js");
				const outcome = handleSaveReview({
					workspaceRoot,
					slug: params.slug,
					review: params.review,
					attempt: params.attempt,
				});
				return {
					...(outcome.ok ? {} : { isError: true }),
					content: [{ type: "text", text: outcome.text }],
					details: outcome.details,
				};
			}
			if (params.islem === "asama_once") {
				const { handleStageBefore } = await import("./research-stage-tool.js");
				const outcome = handleStageBefore({ workspace: ctx.cwd, slug: params.slug, stage: params.stage, attempt: params.attempt });
				return { ...(outcome.ok ? {} : { isError: true }), content: [{ type: "text", text: outcome.text }], details: outcome.details };
			}
			if (params.islem === "asama_kaydet") {
				const { handleStageCommit } = await import("./research-stage-tool.js");
				const outcome = await handleStageCommit({
					workspace: ctx.cwd,
					slug: params.slug,
					stage: params.stage,
					attempt: params.attempt,
					proposalPath: params.proposalPath,
					proposal: params.proposal,
					inputDigest: params.inputDigest,
				});
				return { ...(outcome.ok ? {} : { isError: true }), content: [{ type: "text", text: outcome.text }], details: outcome.details };
			}
			if (params.islem === "teslim") {
				const { handlePublishRun } = await import("./research-stage-tool.js");
				const outcome = await handlePublishRun({
					workspace: ctx.cwd,
					slug: params.slug,
					saveToLibrary: params.saveToLibrary,
					docx: params.docx,
					profil: params.profil,
					stil: params.stil,
					dil: params.dil,
					korHakem: params.korHakem,
					onKontrol: params.onKontrol,
					dogrula: params.dogrula,
					cevrimdisi: params.cevrimdisi,
					kati: params.kati,
				});
				return { ...(outcome.ok ? {} : { isError: true }), content: [{ type: "text", text: outcome.text }], details: outcome.details };
			}
			if (params.islem === "revize") {
				const { handleReviseRun } = await import("./research-stage-tool.js");
				const outcome = await handleReviseRun({ workspace: ctx.cwd, slug: params.slug, reviewDigest: params.reviewDigest, reason: params.reason });
				return { ...(outcome.ok ? {} : { isError: true }), content: [{ type: "text", text: outcome.text }], details: outcome.details };
			}
			if (params.islem === "belge_parcala") {
				const { handleChunkDocument } = await import("./research-utility-tools.js");
				const outcome = handleChunkDocument({
					workspaceRoot,
					slug: params.slug,
					sourcePath: params.sourcePath,
					maxChunkChars: params.maxChunkChars,
					overlapChars: params.overlapChars,
				});
				return { ...(outcome.ok ? {} : { isError: true }), content: [{ type: "text", text: outcome.text }], details: outcome.details };
			}
			if (params.islem === "deney_kaydet") {
				const { handleRecordExperiment } = await import("./research-utility-tools.js");
				const outcome = handleRecordExperiment({
					workspaceRoot,
					experiment: params.experiment,
					ledgerPath: params.ledgerPath,
				});
				return { ...(outcome.ok ? {} : { isError: true }), content: [{ type: "text", text: outcome.text }], details: outcome.details };
			}
			if (params.islem === "belge_uret") {
				if (!params.slug || !params.docKind || params.payload === undefined) {
					return { isError: true, content: [{ type: "text", text: "belge_uret için slug, docKind ve payload zorunlu." }], details: { error: "E_ARGUMENT_MISSING" } };
				}
				progress.update({ phase: `Yardımcı belge (${params.docKind}) üretiliyor`, detail: params.slug }, { force: true });
				const { handleRenderAuxiliaryDoc } = await import("./research-auxiliary-tool.js");
				const outcome = handleRenderAuxiliaryDoc({
					workspaceRoot,
					slug: params.slug,
					docKind: params.docKind as AuxiliaryDocKind,
					payload: params.payload,
					outputPath: params.outputPath,
					overwrite: params.overwrite,
					saveToLibrary: params.saveToLibrary,
				});
				return {
					...(outcome.ok ? {} : { isError: true }),
					content: [{ type: "text", text: outcome.text }],
					details: outcome.details,
				};
			}
			if (params.islem === "kanit_kontrol") {
				if (!params.documentPath) {
					return {
						isError: true,
						content: [{ type: "text", text: "kanit_kontrol için documentPath zorunlu." }],
						details: { error: "E_ARGUMENT_MISSING" },
					};
				}
				if (!params.proposalPath) {
					return {
						isError: true,
						content: [{ type: "text", text: "kanit_kontrol için proposalPath zorunlu." }],
						details: { error: "E_ARGUMENT_MISSING" },
					};
				}
				progress.update({ phase: "Kanıt önerisi denetleniyor", detail: params.documentPath }, { force: true });
				const result = validateEvidenceBundleSync({
					workspace: ctx.cwd,
					documentPath: params.documentPath,
					proposalPath: params.proposalPath,
				});
				const lines = [
					`Motor hükmü: ${result.verdict}`,
					`Destekliyor ${result.summary.supports} · Çelişiyor ${result.summary.contradicts} · Ele almıyor ${result.summary.doesNotAddress} · Değerlendirilemedi ${result.summary.unassessable}`,
				];
				if (result.summary.criticalWithoutSupport.length > 0) {
					lines.push(`Kritik iddialar yalnız erişilemeyen kayıtlara dayanıyor: ${result.summary.criticalWithoutSupport.join(", ")}`);
				}
				for (const item of result.warnings) lines.push(`Not ${item.code} ${item.path}: ${item.message}`);
				for (const item of result.diagnostics) lines.push(`Tanı ${item.code} ${item.path}: ${item.message}`);
				let written: { validatedPath: string; reportPath: string } | undefined;
				if (result.diagnostics.length === 0) {
					const artifacts = writeEvidenceArtifacts({ workspace: ctx.cwd, documentPath: params.documentPath, result });
					written = { validatedPath: artifacts.validatedPath, reportPath: artifacts.reportPath };
					lines.push(`Yazıldı: ${artifacts.validatedPath}`, `Rapor: ${artifacts.reportPath}`);
				} else {
					lines.push("Yapısal hata nedeniyle validated kayıt yazılmadı.");
				}
				return {
					isError: result.diagnostics.length > 0,
					content: [{ type: "text", text: lines.join("\n") }],
					details: {
						verdict: result.verdict,
						documentDigest: result.documentDigest,
						summary: result.summary,
						diagnostics: result.diagnostics,
						warnings: result.warnings,
						written,
					},
				};
			}

			if (params.islem === "pasaj_bul") {
				if (!params.documentPath) {
					return {
						isError: true,
						content: [{ type: "text", text: "pasaj_bul için documentPath zorunlu." }],
						details: { error: "E_ARGUMENT_MISSING" },
					};
				}
				if (!params.snapshotId || !params.quote) {
					return {
						isError: true,
						content: [{ type: "text", text: "pasaj_bul için snapshotId ve quote zorunlu." }],
						details: { error: "E_ARGUMENT_MISSING" },
					};
				}
				progress.update({ phase: "Pasaj konumu aranıyor", detail: params.snapshotId }, { force: true });
				const located = locateQuote({ workspaceRoot, documentPath: params.documentPath, snapshotId: params.snapshotId, quote: params.quote });
				if (located.error) {
					return { isError: true, content: [{ type: "text", text: located.error }], details: { error: located.error } };
				}
				return {
					content: [{ type: "text", text: JSON.stringify(located.locator) }],
					details: located.locator,
				};
			}

			if (!params.documentPath) {
				return {
					isError: true,
					content: [{ type: "text", text: "kaynak_hazirla için documentPath zorunlu." }],
					details: { error: "E_ARGUMENT_MISSING" },
				};
			}
			progress.update({ phase: "Kaynak snapshot'ları hazırlanıyor", detail: params.documentPath }, { force: true });
			const receiptFilter = resolveReceiptFilter({ workspaceRoot, slug: params.slug, documentPath: params.documentPath, ctx });
			const materialized = materializeSnapshots({
				workspaceRoot,
				workspace: ctx.cwd,
				documentPath: params.documentPath,
				receipts: receiptStore.getReceipts(workspaceRoot, receiptFilter),
			});
			// Öneri iskeletini hazır yaz: zorunlu üstveri alanlarını ajanın elle
			// kopyalaması E_SCHEMA hatalarının ana kaynağıydı.
			const proposalTarget = `${params.documentPath}${EVIDENCE_BUNDLE_FILE_SUFFIX}`;
			const proposal = resolveWorkspacePath({ workspaceRoot, target: proposalTarget, label: "kanıt önerisi" });
			let existing: Record<string, unknown> = {};
			try {
				const parsed = JSON.parse(readFileSync(proposal.absolute, "utf8"));
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) existing = parsed as Record<string, unknown>;
			} catch {
				// Geçersiz/eski dosya iskeletle değiştirilir.
			}
			const skeleton = {
				schemaVersion: 1,
				documentDigest: materialized.documentDigest,
				sources: materialized.sources,
				snapshots: materialized.snapshots,
				passages: Array.isArray(existing.passages) ? existing.passages : [],
				claims: Array.isArray(existing.claims) ? existing.claims : [],
				assessments: Array.isArray(existing.assessments) ? existing.assessments : [],
			};
			mkdirSync(dirname(proposal.absolute), { recursive: true });
			writeFileSync(proposal.absolute, `${JSON.stringify(skeleton, null, 2)}\n`, "utf8");
			const text = formatPreparedSourcesSummary({
				documentPath: params.documentPath,
				proposalPath: proposal.relative,
				materialized,
			});
			return {
				content: [{ type: "text", text }],
				details: materialized,
			};
			} finally {
				progress.stop();
			}
		},
	});
}
