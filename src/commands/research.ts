// `katip arastirma` — model çağırmayan, sonlu (finite) araştırma motoru komutları.
//
// Bu dosya Pi başlatmaz, telemetri başlatmaz ve ayar yazmaz. Yalnız yerel dosya
// doğrulaması yapar; bu yüzden `src/cli.ts` içinde SettingsManager/Pi spawn
// hazırlığından önce dispatch edilir.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import {
	ResearchError,
	RUN_STAGES,
	beforeStage,
	buildPublicationFiles,
	checkRun,
	collectPublishedLibraryRecords,
	formatIntegrityReportTurkish,
	publishRun,
	readChannelReceipts,
	readJsonFile,
	readReferenceLibrary,
	readRun,
	resolveWorkspaceRoot,
	resumeRun,
	reviseCandidate,
	runStatus,
	submitStage,
	summarizeChannelReceipts,
	upsertRecordsToLibrary,
	validateEvidenceBundle,
	verifySourcesGate,
	writeEvidenceArtifacts,
} from "../../scripts/lib/research/index.mjs";
import * as publicationLib from "../../scripts/lib/research/publication.mjs";
import { withCliSpinner } from "../ui/cli-spinner.js";
import {
	exportDocxOnPublish,
	normalizeDocxCitationStyle,
	normalizeDocxExportFormat,
	normalizeDocxLocale,
	resolveActiveDocxExport,
} from "../docx/settings.js";
import type { DocxExportFormat } from "../docx/types.js";
import type {
	EvidenceValidationResult,
	ReferenceIntegrityInput,
	RunStage,
	RunState,
	VerifyReferencesIntegrityOptions,
} from "../../scripts/lib/research/index.mjs";

export const RESEARCH_USAGE = [
	"Kullanım: katip arastirma <alt-komut>",
	"",
	"  kanit <belge-yolu> <oneri-yolu>   Ajanın kanıt paketini belgeye ve kaynak artefaktlarına karşı doğrular.",
	"  liste                             Kayıtlı araştırma koşularının slug, iş akışı, aşama ve durum özetini listeler.",
	"  durum <slug> [--json]             Kalıcı araştırma koşusunun durumunu gösterir.",
	"  kanal_durum <slug> [--json]       Koşunun gerçek kanal makbuzlarını özetler.",
	"  kontrol <slug> [--json]           Koşunun commit/aşama tutarlılığını denetler.",
	"  asama <slug> <asama> <attempt> <once|kaydet> [oneri-yolu | --proposal <yol>]",
	"                                    Workflow host kapısı; once JSON action döndürür, kaydet aşamayı commit eder.",
	"  teslim <slug> [--docx <off|kaeu|yok-tez|dergipark|both|all>] [--profil <id|yol>] [--stil <stil>] [--dil <dil>] [--kor-hakem] [--on-kontrol] [--dogrula] [--cevrimdisi] [--kati] [--no-library]",
	"                                    Doğrulanmış belgeyi yayınlar (render snapshot + manifest) ve isteğe bağlı DOCX üretir.",
	"  revize <slug> <review-digest> <gerekçe>",
	"                                    İnceleme sonrası yeni bir draft/verify/review attempt'i açar.",
	"  yardim                            Bu yardımı gösterir.",
	"",
	"Yollar --cwd ile verilen çalışma alanına görelidir. Motor bilimsel doğruluk üretmez;",
	"yalnız kayıt, pasaj ve kapsam bağlantılarını denetler.",
].join("\n");

export interface ResearchCommandInput {
	subcommand: string | undefined;
	args: string[];
	cwd: string | undefined;
	settingsPath?: string;
	appRoot?: string;
	integrityOptions?: VerifyReferencesIntegrityOptions;
}

export interface EvidenceCheckOutcome {
	result: EvidenceValidationResult;
	written: { validatedPath: string; reportPath: string; reused: boolean } | null;
}

function formatSummary(result: EvidenceValidationResult): string[] {
	const lines: string[] = [];
	lines.push(`Motor hükmü: ${result.verdict}`);
	lines.push(
		`Kaynak ${result.summary.sources} · Snapshot ${result.summary.snapshots} · Pasaj ${result.summary.passages} · İddia ${result.summary.claims} · Hüküm kaydı ${result.summary.assessments}`,
	);
	lines.push(
		`Destekliyor ${result.summary.supports} · Çelişiyor ${result.summary.contradicts} · Ele almıyor ${result.summary.doesNotAddress} · Değerlendirilemedi ${result.summary.unassessable}`,
	);
	if (result.summary.criticalWithoutSupport.length > 0) {
		lines.push(`Kritik iddialar yalnız erişilemeyen kayıtlara dayanıyor: ${result.summary.criticalWithoutSupport.join(", ")}`);
	}
	if (result.warnings.length > 0) {
		lines.push("Notlar:");
		for (const item of result.warnings) lines.push(`  ${item.code} ${item.path}: ${item.message}`);
	}
	if (result.diagnostics.length > 0) {
		lines.push("Tanılar:");
		for (const item of result.diagnostics) lines.push(`  ${item.code} ${item.path}: ${item.message}`);
	}
	return lines;
}

function isRunStage(value: string): value is RunStage {
	return (RUN_STAGES as readonly string[]).includes(value);
}

function writeLine(text: string): void {
	process.stdout.write(`${text}\n`);
}

/** `kanit` alt komutu: doğrular, hüküm raporunu ve validated kaydını üretir. */
export async function runEvidenceCheck(input: {
	workspace: string;
	documentPath: string;
	proposalPath: string;
}): Promise<EvidenceCheckOutcome> {
	const result = await validateEvidenceBundle({
		workspace: input.workspace,
		documentPath: input.documentPath,
		proposalPath: input.proposalPath,
	});
	// Yapısal hata varsa kayıt "validated" sayılmaz: hiçbir doğrulama artefaktı yazılmaz.
	if (result.diagnostics.length > 0) {
		return { result, written: null };
	}
	const written = writeEvidenceArtifacts({
		workspace: input.workspace,
		documentPath: input.documentPath,
		result,
	});
	return { result, written };
}

export interface ResumeRequest {
	workflow: "derinarastir" | "literatur";
	slug: string;
}

/**
 * `--devam` isteğini Pi başlatılmadan önce doğrular. Bozuk/eksik/yabancı
 * workspace state'i ya da hash değişimi burada hata verir; --devam Pi argv'sine
 * hiçbir zaman geçmez.
 */
export function validateResumeRequest(input: {
	workspace: string;
	workflow: string | undefined;
	slug: string | undefined;
	rest: string[];
	prompt?: string;
	mode?: string;
	sessionFlags: boolean;
}): ResumeRequest {
	if (input.workflow !== undefined && input.workflow !== "derinarastir" && input.workflow !== "literatur") {
		throw new Error("--devam yalnız /derinarastir ve /literatur için kullanılabilir.");
	}
	const slug = input.slug ?? "";
	if (!/^[a-z0-9][a-z0-9-]{0,79}$/u.test(slug)) {
		throw new Error(`--devam için geçerli bir çalışma adı (slug) gerekli: ${slug || "(boş)"}`);
	}
	if (input.rest.length > 0) {
		throw new Error("--devam ile yeni konu verilemez; konu kayıtlı koşudan gelir.");
	}
	if (input.prompt !== undefined) {
		throw new Error("--devam ile --prompt birlikte kullanılamaz.");
	}
	if (input.mode !== undefined) {
		throw new Error("--devam ile --mode birlikte kullanılamaz.");
	}
	if (input.sessionFlags) {
		throw new Error("--devam ile --continue/--resume/--session/--fork/--new-session birlikte kullanılamaz.");
	}
	try {
		const context = resumeRun({ workspace: input.workspace, slug });
		const stateWorkflow = context.state.workflow;
		if (stateWorkflow !== "derinarastir" && stateWorkflow !== "literatur") {
			throw new Error(`"${slug}" koşusunun iş akışı (${String(stateWorkflow)}) --devam ile sürdürülemez.`);
		}
		if (input.workflow !== undefined && stateWorkflow !== input.workflow) {
			throw new Error(
				`"${slug}" koşusu "${stateWorkflow}" iş akışına ait; devam etmek için \`katip ${stateWorkflow} --devam ${slug}\` kullanın.`,
			);
		}
		return { workflow: stateWorkflow, slug: context.state.slug };
	} catch (error) {
		if (error instanceof ResearchError) {
			throw new Error(`${error.code}: ${error.message}`);
		}
		throw error;
	}
}

export async function runResearchCommand(input: ResearchCommandInput): Promise<number> {
	const workspace = resolve(input.cwd ?? process.cwd());
	const subcommand = input.subcommand;

	if (!subcommand || subcommand === "yardim") {
		if (subcommand === "yardim") {
			writeLine(RESEARCH_USAGE);
			return 0;
		}
		process.stderr.write(`${RESEARCH_USAGE}\n`);
		return 1;
	}

	if (subcommand === "liste") {
		return runListRunsCommand(workspace, input.args);
	}

	if (subcommand === "durum" || subcommand === "kanal_durum" || subcommand === "kontrol" || subcommand === "asama" || subcommand === "teslim" || subcommand === "revize") {
		return runRunCommand({
			subcommand,
			args: input.args,
			workspace,
			settingsPath: input.settingsPath,
			appRoot: input.appRoot,
			integrityOptions: input.integrityOptions,
		});
	}

	if (subcommand !== "kanit") {
		process.stderr.write(`Bilinmeyen arastirma alt komutu: ${subcommand}\n${RESEARCH_USAGE}\n`);
		return 1;
	}

	const [documentPath, proposalPath] = input.args;
	if (!documentPath || !proposalPath || input.args.length > 2) {
		process.stderr.write(`Eksik ya da fazla argüman.\n${RESEARCH_USAGE}\n`);
		return 1;
	}

	try {
		const { result, written } = await runEvidenceCheck({ workspace, documentPath, proposalPath });
		writeLine(`Belge: ${result.documentPath} (${result.documentDigest})`);
		writeLine(`Öneri: ${result.proposalPath}`);
		for (const line of formatSummary(result)) writeLine(line);
		if (written) {
			writeLine(`Yazıldı: ${written.validatedPath}${written.reused ? " (yeniden kullanıldı)" : ""}`);
			writeLine(`Rapor: ${written.reportPath}${written.reused ? " (yeniden kullanıldı)" : ""}`);
		} else {
			process.stderr.write("Yapısal hata nedeniyle validated kayıt ve rapor yazılmadı.\n");
			return 1;
		}
		return result.verdict === "BLOCKED" ? 2 : 0;
	} catch (error) {
		if (error instanceof ResearchError) {
			process.stderr.write(`${error.code}: ${error.message}\n`);
			return 1;
		}
		throw error;
	}
}

function runListRunsCommand(workspace: string, args: string[]): number {
	if (args.length > 0) {
		process.stderr.write("Kullanım: katip arastirma liste\n");
		return 1;
	}
	const dirs = [join(workspace, "outputs", ".plans"), join(workspace, "outputs", ".drafts")];
	const seen = new Set<string>();
	const entries: Array<{ file: string; fullPath: string }> = [];
	for (const dir of dirs) {
		if (!existsSync(dir)) continue;
		for (const file of readdirSync(dir).filter((name) => name.endsWith(".state.json")).sort()) {
			if (seen.has(file)) continue;
			seen.add(file);
			entries.push({ file, fullPath: join(dir, file) });
		}
	}
	if (entries.length === 0) {
		writeLine("Kayıtlı araştırma koşusu bulunamadı.");
		return 0;
	}
	const rows = entries.map(({ file, fullPath }) => {
		try {
			const state = JSON.parse(readFileSync(fullPath, "utf8")) as Partial<RunState>;
			const slug = typeof state.slug === "string" && state.slug ? state.slug : file.replace(/\.state\.json$/u, "");
			const workflow = typeof state.workflow === "string" ? state.workflow : "?";
			const mode = typeof state.mode === "string" && state.mode ? ` (${state.mode})` : "";
			const stage = typeof state.stage === "string" ? state.stage : "?";
			const next = typeof state.next === "string" && state.next !== stage ? ` -> ${state.next}` : "";
			const status = typeof state.status === "string" ? state.status : "?";
			return `- ${slug}: ${workflow}${mode} · aşama: ${stage}${next} · durum: ${status}`;
		} catch {
			return `- ${file}: okunamadı`;
		}
	});
	writeLine(`Kayıtlı araştırma koşuları (${rows.length}):`);
	for (const row of rows) writeLine(row);
	return 0;
}

interface ParsedTeslimArgs {
	slug?: string;
	docxFormat?: DocxExportFormat;
	profile?: string;
	citationStyle?: string;
	locale?: string;
	blindReview: boolean;
	preflight: boolean;
	verify: boolean;
	offlineOnly: boolean;
	strict: boolean;
	noLibrary: boolean;
}

interface ParsedAsamaArgs {
	slug: string;
	stage: RunStage;
	attempt: number;
	mode: "once" | "kaydet";
	proposalPath?: string;
}

function parseAsamaArgs(args: string[]): ParsedAsamaArgs | null {
	const positionals: string[] = [];
	let flagProposal: string | undefined;
	for (let i = 0; i < args.length; i += 1) {
		const token = args[i];
		if (token === "--proposal") {
			const val = args[i + 1];
			if (!val || val.startsWith("-") || flagProposal !== undefined) return null;
			flagProposal = val.trim();
			i += 1;
		} else if (token.startsWith("--proposal=")) {
			const val = token.slice("--proposal=".length).trim();
			if (!val || flagProposal !== undefined) return null;
			flagProposal = val;
		} else if (token.startsWith("-")) {
			return null;
		} else {
			positionals.push(token);
		}
	}
	const [slug, stage, attemptRaw, mode, positionalProposal] = positionals;
	const attempt = Number.parseInt(attemptRaw ?? "", 10);
	if (!slug || !stage || !isRunStage(stage) || !Number.isInteger(attempt) || (mode !== "once" && mode !== "kaydet")) {
		return null;
	}
	if (positionals.length > 5) return null;
	if (mode === "once" && (positionals.length > 4 || flagProposal !== undefined)) return null;
	if (positionalProposal !== undefined && flagProposal !== undefined) return null;
	const proposalPath = flagProposal ?? positionalProposal?.trim();
	if (proposalPath !== undefined && proposalPath.length === 0) return null;
	return { slug, stage, attempt, mode, ...(proposalPath ? { proposalPath } : {}) };
}

function readTeslimFlagValue(args: string[], index: number, flag: string): { value: string; nextIndex: number } {
	const token = args[index];
	const eq = token.indexOf("=");
	if (eq !== -1) {
		const val = token.slice(eq + 1);
		if (!val) throw new Error(`${flag} için değer gerekli.`);
		return { value: val, nextIndex: index };
	}
	const val = args[index + 1];
	if (!val || val.startsWith("--")) throw new Error(`${flag} için değer gerekli.`);
	return { value: val, nextIndex: index + 1 };
}

function parseTeslimArgs(args: string[]): ParsedTeslimArgs {
	const out: ParsedTeslimArgs = {
		blindReview: false,
		preflight: false,
		verify: false,
		offlineOnly: false,
		strict: false,
		noLibrary: false,
	};
	for (let i = 0; i < args.length; i += 1) {
		const token = args[i];
		const flag = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
		if (flag === "--docx") {
			const res = readTeslimFlagValue(args, i, "--docx");
			const normalized = normalizeDocxExportFormat(res.value);
			if (!normalized) throw new Error(`Geçersiz --docx biçimi: ${res.value}`);
			out.docxFormat = normalized;
			i = res.nextIndex;
		} else if (flag === "--profil") {
			const res = readTeslimFlagValue(args, i, "--profil");
			out.profile = res.value.trim();
			i = res.nextIndex;
		} else if (flag === "--stil") {
			const res = readTeslimFlagValue(args, i, "--stil");
			const style = normalizeDocxCitationStyle(res.value);
			if (!style) throw new Error(`Geçersiz --stil değeri: ${res.value}. Desteklenenler: apa, isnad, ieee, vancouver, numeric.`);
			out.citationStyle = style;
			i = res.nextIndex;
		} else if (flag === "--dil") {
			const res = readTeslimFlagValue(args, i, "--dil");
			const locale = normalizeDocxLocale(res.value);
			if (!locale) throw new Error(`Geçersiz --dil değeri: ${res.value}. Desteklenenler: tr-TR, en-US.`);
			out.locale = locale;
			i = res.nextIndex;
		} else if (token === "--kor-hakem") {
			out.blindReview = true;
		} else if (token === "--on-kontrol") {
			out.preflight = true;
		} else if (token === "--dogrula") {
			out.verify = true;
		} else if (token === "--cevrimdisi") {
			out.offlineOnly = true;
		} else if (token === "--kati" || token === "--strict") {
			out.strict = true;
		} else if (token === "--no-library") {
			out.noLibrary = true;
		} else if (!out.slug && !token.startsWith("-")) {
			out.slug = token;
		} else {
			throw new Error(`Bilinmeyen teslim argümanı: ${token}`);
		}
	}
	return out;
}

function parseSlugFormatArgs(args: string[]): { slug?: string; wantJson: boolean; invalid?: string } {
	let slug: string | undefined;
	let forceJson = false;
	let forceHuman = false;
	for (const token of args) {
		if (token === "--json") forceJson = true;
		else if (token === "--insan" || token === "--okunabilir") forceHuman = true;
		else if (token.startsWith("-")) return { wantJson: false, invalid: token };
		else if (!slug) slug = token;
		else return { wantJson: false, invalid: token };
	}
	const wantJson = forceJson ? true : forceHuman ? false : !Boolean(process.stdout.isTTY);
	return { slug, wantJson };
}

function formatRunStatusHuman(status: Record<string, unknown>): string {
	const lines = [
		`Koşu: ${String(status.slug ?? "?")} (${String(status.workflow ?? "?")}${status.mode ? ` · kip:${String(status.mode)}` : ""})`,
		`Durum: ${String(status.status ?? "?")} · Aşama: ${String(status.stage ?? "?")}${status.next ? ` → Sonraki: ${String(status.next)}` : ""}`,
		`Deneme (attempt): ${String(status.activeAttempt ?? 1)} · Revizyon: ${String(status.revision ?? 0)}`,
	];
	if (status.topic) lines.push(`Konu: ${String(status.topic)}`);
	if (status.outputPath) lines.push(`Çıktı: ${String(status.outputPath)}`);
	const commits = Array.isArray(status.commits) ? status.commits : [];
	if (commits.length > 0) lines.push(`Commit sayısı: ${commits.length}`);
	return lines.join("\n");
}

function formatChannelSummaryHuman(slug: string, summary: Record<string, unknown>): string {
	const receipts = typeof summary.receipts === "number" ? summary.receipts : typeof summary.totalReceipts === "number" ? summary.totalReceipts : 0;
	const web = summary.web === true;
	const lines = [
		`Kanal Özeti (${slug}):`,
		`  Toplam makbuz: ${receipts} · Web araması: ${web ? "var" : "yok"}`,
	];
	const channels = Array.isArray(summary.channels) ? summary.channels : [];
	if (channels.length > 0) {
		if (channels.every((item) => typeof item === "string")) {
			lines.push(`  Başarılı/boş kanallar (${channels.length}): ${(channels as string[]).join(", ")}`);
		} else {
			for (const item of channels as Array<Record<string, unknown>>) {
				lines.push(`  - ${String(item.channel ?? "?")}: ${String(item.status ?? "?")} (${String(item.results ?? 0)} kayıt)`);
			}
		}
	}
	const topicChannels = Array.isArray(summary.topicChannels) ? (summary.topicChannels as string[]) : [];
	if (topicChannels.length > 0) {
		lines.push(`  Konu kanalları (${topicChannels.length}): ${topicChannels.join(", ")}`);
	}
	const errored = Array.isArray(summary.erroredChannels) ? summary.erroredChannels : [];
	const blocked = Array.isArray(summary.blockedChannels) ? summary.blockedChannels : [];
	if (errored.length > 0) lines.push(`Hatalı kanallar: ${errored.join(", ")}`);
	if (blocked.length > 0) lines.push(`Engelli kanallar: ${blocked.join(", ")}`);
	return lines.join("\n");
}

function formatCheckReportHuman(report: { ok: boolean; slug: string; problems: Array<{ code?: string; message?: string }> }): string {
	const lines = [`Koşu Kontrolü (${report.slug}): ${report.ok ? "TEMİZ" : `SORUNLU (${report.problems.length} bulgu)`}`];
	for (const p of report.problems) {
		lines.push(`  - ${p.code ? `[${p.code}] ` : ""}${p.message ?? String(p)}`);
	}
	return lines.join("\n");
}

/** Model çağırmayan kalıcı koşu komutları. */
async function runRunCommand(input: {
	subcommand: string;
	args: string[];
	workspace: string;
	settingsPath?: string;
	appRoot?: string;
	integrityOptions?: VerifyReferencesIntegrityOptions;
}): Promise<number> {
	try {
		if (input.subcommand === "durum") {
			const parsed = parseSlugFormatArgs(input.args);
			if (!parsed.slug || parsed.invalid) {
				process.stderr.write(`Kullanım: katip arastirma durum <slug> [--json]\n`);
				return 1;
			}
			const status = runStatus({ workspace: input.workspace, slug: parsed.slug });
			writeLine(parsed.wantJson ? JSON.stringify(status, null, 2) : formatRunStatusHuman(status as unknown as Record<string, unknown>));
			return 0;
		}

		if (input.subcommand === "kanal_durum") {
			const parsed = parseSlugFormatArgs(input.args);
			if (!parsed.slug || parsed.invalid) {
				process.stderr.write("Kullanım: katip arastirma kanal_durum <slug> [--json]\n");
				return 1;
			}
			const state = readRun(input.workspace, parsed.slug);
			const receipts = readChannelReceipts({ workspace: input.workspace, slug: state.slug, runId: state.runId, since: state.createdAt });
			const summary = summarizeChannelReceipts(receipts);
			writeLine(
				parsed.wantJson
					? JSON.stringify({ run: state.slug, summary }, null, 2)
					: formatChannelSummaryHuman(state.slug, summary as unknown as Record<string, unknown>),
			);
			return 0;
		}

		if (input.subcommand === "kontrol") {
			const parsed = parseSlugFormatArgs(input.args);
			if (!parsed.slug || parsed.invalid) {
				process.stderr.write(`Kullanım: katip arastirma kontrol <slug> [--json]\n`);
				return 1;
			}
			const report = checkRun({ workspace: input.workspace, slug: parsed.slug });
			writeLine(
				parsed.wantJson
					? JSON.stringify({ ok: report.ok, slug: report.slug, problems: report.problems }, null, 2)
					: formatCheckReportHuman(report as unknown as { ok: boolean; slug: string; problems: Array<{ code?: string; message?: string }> }),
			);
			return report.ok ? 0 : 2;
		}

		if (input.subcommand === "revize") {
			const [slug, reviewDigest, ...reasonParts] = input.args;
			const reason = reasonParts.join(" ").trim();
			if (!slug || !reviewDigest || reason.length === 0) {
				process.stderr.write("Kullanım: katip arastirma revize <slug> <review-digest> <gerekçe>\n");
				return 1;
			}
			const state = await reviseCandidate({ workspace: input.workspace, slug, reviewDigest, reason });
			writeLine(JSON.stringify({ ok: true, attempt: state.activeAttempt, next: state.next }, null, 2));
			return 0;
		}

		if (input.subcommand === "asama") {
			const parsedAsama = parseAsamaArgs(input.args);
			if (!parsedAsama) {
				process.stderr.write(`Kullanım: katip arastirma asama <slug> <asama> <attempt> <once|kaydet> [oneri-yolu | --proposal <yol>]\n`);
				return 1;
			}
			const { slug, stage, attempt, mode, proposalPath: customProposalPath } = parsedAsama;
			if (mode === "once") {
				const gate = beforeStage({ workspace: input.workspace, slug, stage, attempt });
				writeLine(JSON.stringify(gate));
				return 0;
			}
			const state = readRun(input.workspace, slug);
			const inputDigest = beforeStage({ workspace: input.workspace, slug, stage, attempt }).inputDigest;
			const proposalPath = customProposalPath ?? `outputs/.drafts/${slug}-${stage}-a${attempt}.proposed.json`;
			const committed = await submitStage({ workspace: input.workspace, slug, stage, attempt, proposalPath, inputDigest });
			writeLine(JSON.stringify({ ok: true, revision: state.revision + 1, next: committed.next, step: `${stage}-a${attempt}` }));
			return 0;
		}

		let parsedTeslim: ParsedTeslimArgs;
		try {
			parsedTeslim = parseTeslimArgs(input.args);
		} catch (error) {
			process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
			return 1;
		}
		const slug = parsedTeslim.slug;
		if (!slug) {
			process.stderr.write(`Kullanım: katip arastirma teslim <slug> [--docx <off|kaeu|yok-tez|dergipark|both|all>] [--profil <id|yol>] [--stil <stil>] [--dil <dil>] [--kor-hakem] [--on-kontrol] [--dogrula] [--cevrimdisi] [--kati] [--no-library]\n`);
			return 1;
		}
		const context = resumeRun({ workspace: input.workspace, slug });
		const libraryInput = publicationLib.resolvePublicationLibraryInput(input.workspace, context.state);
		if (parsedTeslim.verify) {
			const entries = collectPublishedLibraryRecords(input.workspace, context.state, libraryInput as never);
			if (entries.length > 0) {
				const gate = await withCliSpinner("Teslim kaynakçası doğrulanıyor", ({ update }) =>
					verifySourcesGate(entries, {
						...input.integrityOptions,
						strict: parsedTeslim.strict,
						offlineOnly: parsedTeslim.offlineOnly,
						onProgress: (p) => update({ completed: p.completed, total: p.total, detail: p.current }),
					}),
				);
				writeLine(gate.formattedReport);
				if (!gate.passed) {
					process.stderr.write(`Uyarı (teslim doğrulama): ${gate.summaryLine}\n`);
					if (gate.strictBlocked) return 1;
				}
			}
		}
		const files = buildPublicationFiles(input.workspace, context.state.slug);
		const result = await publishRun({ workspace: input.workspace, slug: context.state.slug, files });

		let librarySavedCount: number | undefined;
		let libraryAdded: number | undefined;
		let libraryUpdated: number | undefined;
		let libraryTotal: number | undefined;
		let libraryPath: string | undefined;
		const libraryWarnings: string[] = [];
		if (!parsedTeslim.noLibrary) {
			try {
				const records = collectPublishedLibraryRecords(input.workspace, context.state, libraryInput as never);
				if (records.length > 0) {
					const libResult = upsertRecordsToLibrary({ workspace: input.workspace, records });
					libraryAdded = libResult.added;
					libraryUpdated = libResult.updated;
					libraryTotal = libResult.total;
					librarySavedCount = Math.min(records.length, libResult.added + libResult.updated, libResult.total);
					libraryPath = libResult.libraryPath;
				} else {
					libraryAdded = 0;
					libraryUpdated = 0;
					librarySavedCount = 0;
				}
			} catch (error) {
				libraryWarnings.push(
					`Kaynak kütüphanesine kayıt başarısız oldu: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}

		const activeDocx = input.settingsPath ? resolveActiveDocxExport(input.settingsPath) : undefined;
		let effectiveDocxFormat: DocxExportFormat = "off";
		if (parsedTeslim.docxFormat !== undefined) {
			effectiveDocxFormat = parsedTeslim.docxFormat;
		} else if (activeDocx && (context.state.workflow === "literatur" || context.state.workflow === "derinarastir")) {
			if (activeDocx.autoOnDeliver && activeDocx.format !== "off") {
				effectiveDocxFormat = activeDocx.format;
			}
		}

		const { docxWritten, docxWarnings, lines } = await exportDocxOnPublish({
			workspace: input.workspace,
			slug: context.state.slug,
			format: effectiveDocxFormat,
			appRoot: input.appRoot ?? process.cwd(),
			profile: parsedTeslim.profile ?? activeDocx?.profile,
			citationStyle: parsedTeslim.citationStyle ?? activeDocx?.citationStyle,
			locale: parsedTeslim.locale ?? activeDocx?.locale,
			blindReview: parsedTeslim.blindReview ? true : activeDocx?.blindReview,
			preflight: parsedTeslim.preflight ? true : activeDocx?.preflight,
		});

		writeLine(
			JSON.stringify(
				{
					ok: true,
					digest: result.digest,
					written: result.written,
					reused: result.reused,
					alreadyPublished: result.alreadyPublished,
					...(librarySavedCount !== undefined
						? {
								librarySavedCount,
								...(libraryAdded !== undefined ? { libraryAdded } : {}),
								...(libraryUpdated !== undefined ? { libraryUpdated } : {}),
								...(libraryTotal !== undefined ? { libraryTotal } : {}),
								...(libraryPath ? { libraryPath } : {}),
							}
						: {}),
					...(libraryWarnings.length > 0 ? { warnings: libraryWarnings } : {}),
					...(docxWritten.length > 0 ? { docxWritten } : {}),
					...(docxWarnings.length > 0 ? { docxWarnings } : {}),
				},
				null,
				2,
			),
		);
		for (const line of lines) {
			process.stderr.write(`${line}\n`);
		}
		for (const warning of [...libraryWarnings, ...docxWarnings]) {
			process.stderr.write(`${warning}\n`);
		}
		return 0;
	} catch (error) {
		if (error instanceof ResearchError) {
			process.stderr.write(`${error.code}: ${error.message}\n`);
			return 1;
		}
		throw error;
	}
}
