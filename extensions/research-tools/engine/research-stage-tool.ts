// `katip_arastirma` içinden kabuk (bash) gerektirmeden aşama kapısı (`asama_once`),
// aşama commit (`asama_kaydet`), yayın (`teslim`) ve revizyon (`revize`) işlemleri.
import { join, resolve } from "node:path";

import { getAgentDir } from "@earendil-works/pi-coding-agent";

import {
	ResearchError,
	beforeStage,
	buildPublicationFiles,
	computeInputDigest,
	collectPublishedLibraryRecords,
	foldSlugText,
	lastStepFor,
	publishRun,
	readRun,
	resolveWorkspacePath,
	reviseCandidate,
	stepFor,
	submitStage,
	verifySourcesGate,
	writeFileAtomicSync,
	type RunStage,
	type RunState,
} from "../../../scripts/lib/research/index.mjs";
import * as publicationLib from "../../../scripts/lib/research/publication.mjs";
import { upsertRecordsToLibrary } from "../../../scripts/lib/research/reference-library.mjs";
import { exportDocxOnPublish, resolveActiveDocxExport } from "../../../dist/docx/settings.js";
import { APP_ROOT } from "../shared.js";
import type { ReportToolOutcome } from "./research-report-tool.js";
import { isBlockedCanonicalWrite } from "./research-run.js";
import { clearSessionResearchBinding } from "./research-session-state.js";

const publicationRuntime = publicationLib as typeof publicationLib & {
	resolvePublicationLibraryInput?: (workspace: string, state: RunState) => Record<string, unknown>;
};

export function normalizeSlug(raw: string | undefined): string {
	if (typeof raw !== "string") return "";
	const tokens = foldSlugText(raw).split("-").filter(Boolean);
	if (tokens.length <= 8) return tokens.join("-");
	const kept = tokens.slice(0, 8);
	const next = tokens[8];
	// Tireli teknik kısaltmaların sayısal ekini bölme (ör. glp-1, covid-19, sars-cov-2, gpt-4o).
	if (next && /^\d{1,3}[a-z]?$/iu.test(next) && /^[a-z]{2,8}$/iu.test(kept[7] ?? "")) {
		kept.push(next);
	}
	return kept.join("-");
}

function errorOutcome(error: unknown): ReportToolOutcome {
	const message = error instanceof ResearchError ? `${error.code}: ${error.message}` : String(error);
	return { ok: false, text: message, details: { error: message } };
}

export function handleStageBefore(input: {
	workspace: string;
	slug?: string;
	stage?: string;
	attempt?: number;
}): ReportToolOutcome {
	const slug = normalizeSlug(input.slug);
	if (!slug || !input.stage) {
		return { ok: false, text: "asama_once için slug ve stage zorunlu.", details: { error: "E_ARGUMENT_MISSING" } };
	}
	try {
		const state = readRun(input.workspace, slug);
		const attempt = typeof input.attempt === "number" && Number.isInteger(input.attempt) && input.attempt >= 1
			? input.attempt
			: state.activeAttempt;
		const gate = beforeStage({ workspace: input.workspace, slug, stage: input.stage as RunStage, attempt });
		return { ok: true, text: JSON.stringify(gate, null, 2), details: { slug, stage: input.stage, attempt, ...gate } };
	} catch (error) {
		return errorOutcome(error);
	}
}

export async function handleStageCommit(input: {
	workspace: string;
	slug?: string;
	stage?: string;
	attempt?: number;
	proposalPath?: string;
	proposal?: Record<string, unknown>;
	inputDigest?: string;
}): Promise<ReportToolOutcome> {
	const slug = normalizeSlug(input.slug);
	if (!slug || !input.stage) {
		return { ok: false, text: "asama_kaydet için slug ve stage zorunlu.", details: { error: "E_ARGUMENT_MISSING" } };
	}
	try {
		const state = readRun(input.workspace, slug);
		const attempt = typeof input.attempt === "number" && Number.isInteger(input.attempt) && input.attempt >= 1
			? input.attempt
			: state.activeAttempt;
		const stage = input.stage as RunStage;
		let proposalPath = input.proposalPath?.trim() || `outputs/.drafts/${slug}-${stage}-a${attempt}.proposed.json`;
		if (input.proposal !== undefined) {
			if (!input.proposal || typeof input.proposal !== "object" || Array.isArray(input.proposal)) {
				return { ok: false, text: "asama_kaydet için proposal bir JSON nesnesi olmalıdır.", details: { error: "E_PROPOSAL_INVALID" } };
			}
			const cleaned: Record<string, unknown> = { ...input.proposal };
			if (cleaned.schemaVersion === undefined || cleaned.schemaVersion === null || cleaned.schemaVersion === "1") delete cleaned.schemaVersion;
			if (cleaned.stage === undefined || cleaned.stage === null || cleaned.stage === "") delete cleaned.stage;
			if (cleaned.attempt === undefined || cleaned.attempt === null) delete cleaned.attempt;
			const payload = {
				schemaVersion: 1,
				stage,
				attempt,
				...cleaned,
			};
			const resolvedProposal = resolveWorkspacePath({
				workspaceRoot: input.workspace,
				target: proposalPath,
				label: "aşama önerisi",
			});
			const canonicalCheck = isBlockedCanonicalWrite(input.workspace, resolvedProposal.absolute);
			if (canonicalCheck.blocked) {
				throw new ResearchError("E_CANONICAL_WRITE_BLOCKED", canonicalCheck.reason);
			}
			writeFileAtomicSync(resolvedProposal.absolute, `${JSON.stringify(payload, null, 2)}\n`);
			proposalPath = resolvedProposal.relative;
		}
		const inputDigest = input.inputDigest?.trim() || computeInputDigest(state, stage, attempt);
		const updated = await submitStage({
			workspace: input.workspace,
			slug,
			stage,
			attempt,
			proposalPath,
			inputDigest,
		});
		const step = stepFor(updated, stage, attempt) ?? updated.steps.at(-1);
		return {
			ok: true,
			text: JSON.stringify({ ok: true, slug, stage, attempt, next: updated.next, step }, null, 2),
			details: { slug, stage, attempt, next: updated.next, step, proposalPath },
		};
	} catch (error) {
		return errorOutcome(error);
	}
}

export async function handlePublishRun(input: {
	workspace: string;
	slug?: string;
	settingsPath?: string;
	appRoot?: string;
	saveToLibrary?: boolean;
	docx?: string;
	profil?: string;
	stil?: string;
	dil?: string;
	korHakem?: boolean;
	onKontrol?: boolean;
	dogrula?: boolean;
	cevrimdisi?: boolean;
	kati?: boolean;
}): Promise<ReportToolOutcome> {
	const slug = normalizeSlug(input.slug);
	if (!slug) {
		return { ok: false, text: "teslim için slug zorunlu.", details: { error: "E_ARGUMENT_MISSING" } };
	}
	try {
		const state = readRun(input.workspace, slug);
		const warnings: string[] = [];

		const libraryInput = typeof publicationRuntime.resolvePublicationLibraryInput === "function"
			? publicationRuntime.resolvePublicationLibraryInput(input.workspace, state)
			: undefined;

		let cachedLibraryRecords: ReturnType<typeof collectPublishedLibraryRecords> | undefined;
		if (input.dogrula) {
			const records = collectPublishedLibraryRecords(input.workspace, state, libraryInput as never);
			cachedLibraryRecords = records;
			if (records.length > 0) {
				const gate = await verifySourcesGate(records, {
					strict: Boolean(input.kati),
					offlineOnly: Boolean(input.cevrimdisi),
				});
				warnings.push(...gate.warnings);
				if (gate.strictBlocked) {
					return {
						ok: false,
						text: `Katı DOI bütünlük doğrulaması teslimi durdurdu: ${gate.failureReasons.join(", ")}\n${gate.formattedReport}`,
						details: { slug, error: "E_INTEGRITY_STRICT_FAILED", failureReasons: gate.failureReasons, summary: gate.report.summary },
					};
				}
			}
		}

		const files = buildPublicationFiles(input.workspace, slug);
		const result = await publishRun({ workspace: input.workspace, slug, files });
		clearSessionResearchBinding(input.workspace);

		let librarySavedCount: number | undefined;
		let libraryAdded: number | undefined;
		let libraryUpdated: number | undefined;
		let libraryTotal: number | undefined;
		let libraryPath: string | undefined;
		if (input.saveToLibrary !== false) {
			try {
				const records = cachedLibraryRecords ?? collectPublishedLibraryRecords(input.workspace, state, libraryInput as never);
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
				warnings.push(`Kaynak kütüphanesine kayıt başarısız oldu: ${error instanceof Error ? error.message : String(error)}`);
			}
		}

		let docxWritten: string[] = [];
		let docxWarnings: string[] = [];
		const explicitDocx = input.docx?.trim();
		if (explicitDocx !== "off" && (explicitDocx || state.workflow === "literatur" || state.workflow === "derinarastir")) {
			const settingsPath = input.settingsPath ?? resolve(getAgentDir(), "settings.json");
			const activeDocx = resolveActiveDocxExport(settingsPath);
			const effectiveFormat = explicitDocx || (activeDocx.autoOnDeliver ? activeDocx.format : "off");
			if (effectiveFormat && effectiveFormat !== "off") {
				const docxOutcome = await exportDocxOnPublish({
					workspace: input.workspace,
					slug,
					format: effectiveFormat as never,
					appRoot: input.appRoot ?? APP_ROOT,
					profile: input.profil ?? activeDocx.profile,
					citationStyle: (input.stil as never) ?? activeDocx.citationStyle,
					locale: (input.dil as never) ?? activeDocx.locale,
					blindReview: input.korHakem ?? activeDocx.blindReview,
					preflight: input.onKontrol ?? activeDocx.preflight,
				});
				docxWritten = docxOutcome.docxWritten;
				docxWarnings = docxOutcome.docxWarnings;
			}
		}

		const libraryMeta = librarySavedCount !== undefined
			? {
					librarySavedCount,
					...(libraryAdded !== undefined ? { libraryAdded } : {}),
					...(libraryUpdated !== undefined ? { libraryUpdated } : {}),
					...(libraryTotal !== undefined ? { libraryTotal } : {}),
					...(libraryPath ? { libraryPath } : {}),
				}
			: {};
		const payload = {
			ok: true,
			digest: result.digest,
			written: result.written,
			reused: result.reused,
			alreadyPublished: result.alreadyPublished,
			...libraryMeta,
			...(warnings.length > 0 ? { warnings } : {}),
			...(docxWritten.length > 0 ? { docxWritten } : {}),
			...(docxWarnings.length > 0 ? { docxWarnings } : {}),
		};

		return {
			ok: true,
			text: JSON.stringify(payload, null, 2),
			details: {
				slug,
				...result,
				...libraryMeta,
				...(warnings.length > 0 ? { warnings } : {}),
				...(docxWritten.length > 0 ? { docxWritten } : {}),
				...(docxWarnings.length > 0 ? { docxWarnings } : {}),
			},
		};
	} catch (error) {
		return errorOutcome(error);
	}
}

export async function handleReviseRun(input: {
	workspace: string;
	slug?: string;
	reviewDigest?: string;
	reason?: string;
}): Promise<ReportToolOutcome> {
	const slug = normalizeSlug(input.slug);
	if (!slug) {
		return { ok: false, text: "revize için slug zorunlu.", details: { error: "E_ARGUMENT_MISSING" } };
	}
	try {
		const state = readRun(input.workspace, slug);
		const currentReview = stepFor(state, "review", state.activeAttempt);
		const currentVerify = stepFor(state, "verify", state.activeAttempt);
		const anchor =
			currentReview
			?? (state.next === "review" && currentVerify ? currentVerify : lastStepFor(state, "review"));
		const reviewDigest = input.reviewDigest?.trim() || anchor?.commitHash || "";
		const reason = input.reason?.trim() || "Review bulgularını düzeltmek için yeni deneme";
		const updated = await reviseCandidate({ workspace: input.workspace, slug, reviewDigest, reason });
		return {
			ok: true,
			text: JSON.stringify({ ok: true, slug, attempt: updated.activeAttempt, next: updated.next }, null, 2),
			details: { slug, attempt: updated.activeAttempt, next: updated.next },
		};
	} catch (error) {
		return errorOutcome(error);
	}
}
