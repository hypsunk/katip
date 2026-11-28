// `katip_arastirma` içinden kabuk (bash) gerektirmeden aşama kapısı (`asama_once`),
// aşama commit (`asama_kaydet`), yayın (`teslim`) ve revizyon (`revize`) işlemleri.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { getAgentDir } from "@earendil-works/pi-coding-agent";

import {
	ResearchError,
	beforeStage,
	buildPublicationFiles,
	computeInputDigest,
	enrichSourcesFromInventory,
	foldSlugText,
	lastStepFor,
	publishRun,
	readRun,
	resolveWorkspacePath,
	reviseCandidate,
	stepFor,
	submitStage,
	writeFileAtomicSync,
	type ResearchInventory,
	type RunStage,
	type RunState,
} from "../../../scripts/lib/research/index.mjs";
import { upsertRecordsToLibrary, type LibraryRecordInput } from "../../../scripts/lib/research/reference-library.mjs";
import { exportDocxOnPublish, resolveActiveDocxExport } from "../../../dist/docx/settings.js";
import { APP_ROOT } from "../shared.js";
import type { ReportToolOutcome } from "./research-report-tool.js";

function normalizeSlug(raw: string | undefined): string {
	return typeof raw === "string" ? foldSlugText(raw).split("-").filter(Boolean).slice(0, 8).join("-") : "";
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

function collectPublishedLibraryRecords(workspace: string, slug: string, state: RunState): LibraryRecordInput[] {
	const readOpt = (rel: string): Record<string, unknown> | null => {
		const abs = resolve(workspace, rel);
		if (!existsSync(abs)) return null;
		try {
			const parsed = JSON.parse(readFileSync(abs, "utf8")) as unknown;
			return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
		} catch { return null; }
	};
	const inventory = readOpt(join("outputs", ".drafts", `${slug}-inventory.json`)) as ResearchInventory | null;
	const verifyCommit = lastStepFor(state, "verify") ? readOpt(lastStepFor(state, "verify")!.commitPath) : null;
	const validatedJson = typeof verifyCommit?.claimsValidated === "string" ? readOpt(verifyCommit.claimsValidated) : null;
	const bundleSources = Array.isArray((validatedJson?.bundle as { sources?: unknown[] } | undefined)?.sources)
		? ((validatedJson!.bundle as { sources: LibraryRecordInput[] }).sources) : [];
	const evidenceCommit = lastStepFor(state, "evidence") ? readOpt(lastStepFor(state, "evidence")!.commitPath) : null;
	const evidenceSources = Array.isArray(evidenceCommit?.sources) ? (evidenceCommit!.sources as LibraryRecordInput[]) : [];
	const base = evidenceSources.length > 0 ? evidenceSources : bundleSources;
	if (base.length > 0) {
		const enriched = enrichSourcesFromInventory(base as Array<Record<string, unknown>>, inventory) as LibraryRecordInput[];
		return enriched.filter((rec) => typeof rec?.title === "string" && rec.title.trim().length > 0 && rec.integrity !== "retracted");
	}
	return (Array.isArray(inventory?.records) ? inventory!.records : [])
		.filter((rec) => typeof rec?.title === "string" && rec.title.trim().length > 0 && rec.integrity !== "retracted")
		.map((rec) => ({
			title: rec.title, authors: rec.authors, year: rec.year, venue: rec.venue,
			volume: rec.volume ?? null, issue: rec.issue ?? null, pages: rec.pages ?? null,
			doi: rec.doi, doiUrl: rec.doiUrl, url: rec.url, pmid: rec.pmid, pmcid: rec.pmcid,
			type: rec.type ?? rec.publicationTypes?.[0] ?? rec.studyDesign ?? null, abstract: rec.abstract, integrity: rec.integrity,
		}));
}

export async function handlePublishRun(input: {
	workspace: string;
	slug?: string;
	settingsPath?: string;
	appRoot?: string;
	saveToLibrary?: boolean;
}): Promise<ReportToolOutcome> {
	const slug = normalizeSlug(input.slug);
	if (!slug) {
		return { ok: false, text: "teslim için slug zorunlu.", details: { error: "E_ARGUMENT_MISSING" } };
	}
	try {
		const state = readRun(input.workspace, slug);
		const files = buildPublicationFiles(input.workspace, slug);
		const result = await publishRun({ workspace: input.workspace, slug, files });

		let librarySavedCount: number | undefined;
		let libraryPath: string | undefined;
		const warnings: string[] = [];
		if (input.saveToLibrary !== false) {
			try {
				const records = collectPublishedLibraryRecords(input.workspace, slug, state);
				if (records.length > 0) {
					const libResult = upsertRecordsToLibrary({ workspace: input.workspace, records });
					librarySavedCount = libResult.added + libResult.updated;
					libraryPath = libResult.libraryPath;
				} else {
					librarySavedCount = 0;
				}
			} catch (error) {
				warnings.push(`Kaynak kütüphanesine kayıt başarısız oldu: ${error instanceof Error ? error.message : String(error)}`);
			}
		}

		let docxWritten: string[] = [];
		let docxWarnings: string[] = [];
		if (state.workflow === "literatur" || state.workflow === "derinarastir") {
			const settingsPath = input.settingsPath ?? resolve(getAgentDir(), "settings.json");
			const activeDocx = resolveActiveDocxExport(settingsPath);
			if (activeDocx.autoOnDeliver && activeDocx.format !== "off") {
				const docxOutcome = await exportDocxOnPublish({
					workspace: input.workspace,
					slug,
					format: activeDocx.format,
					appRoot: input.appRoot ?? APP_ROOT,
					profile: activeDocx.profile,
					citationStyle: activeDocx.citationStyle,
					locale: activeDocx.locale,
					blindReview: activeDocx.blindReview,
					preflight: activeDocx.preflight,
				});
				docxWritten = docxOutcome.docxWritten;
				docxWarnings = docxOutcome.docxWarnings;
			}
		}

		const payload = {
			ok: true,
			digest: result.digest,
			written: result.written,
			reused: result.reused,
			alreadyPublished: result.alreadyPublished,
			...(librarySavedCount !== undefined ? { librarySavedCount, ...(libraryPath ? { libraryPath } : {}) } : {}),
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
				...(librarySavedCount !== undefined ? { librarySavedCount, ...(libraryPath ? { libraryPath } : {}) } : {}),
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
