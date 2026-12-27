// `/derinarastir` ve `/literatur` için deterministik motor işlemleri:
// `kanit_paketi_kur`, `rapor_uret` ve `inceleme_kaydet`.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
	EVIDENCE_BUNDLE_FILE_SUFFIX,
	ResearchError,
	buildEvidenceBundleProposal,
	enrichSourcesFromInventory,
	foldSlugText,
	getProfile,
	lastStepFor,
	normalizeDoi,
	readChannelReceipts,
	readJsonFile,
	readRun,
	renderProvenance,
	renderResearchReport,
	renderReviewMarkdown,
	resolveWorkspacePath,
	sha256,
	stepFor,
	validateEvidenceBundleSync,
	validateResearchSynthesis,
	validateReviewReport,
	writeEvidenceArtifacts,
	writeFileAtomicSync,
	type ChannelStat,
	type EvidenceBundle,
	type EvidenceSnapshot,
	type EvidenceSource,
	type EvidenceSummary,
	type ReportSource,
	type ResearchInventory,
	type RunState,
} from "../../../scripts/lib/research/index.mjs";
import * as publicationLib from "../../../scripts/lib/research/publication.mjs";

const { resolveScopedPublicationSources } = publicationLib;
const publicationRuntime = publicationLib as typeof publicationLib & {
	mergeLiveChannelStats?: (baseStats: ChannelStat[] | undefined, receipts: unknown[], mode: string | null) => ChannelStat[] | undefined;
	applyOfflineRetractionWatchSync?: (sources: ReportSource[]) => ReportSource[];
};

function normalizeSynthesisTableRefs(synthesis: unknown, fallbackRef: string): unknown {
	if (!synthesis || typeof synthesis !== "object" || Array.isArray(synthesis)) return synthesis;
	const raw = synthesis as Record<string, unknown>;
	if (!Array.isArray(raw.sections)) return synthesis;
	let changed = false;
	const sections = raw.sections.map((section) => {
		if (!section || typeof section !== "object" || Array.isArray(section)) return section;
		const sec = section as Record<string, unknown>;
		if (!Array.isArray(sec.blocks)) return section;
		let secChanged = false;
		const blocks = sec.blocks.map((block) => {
			if (!block || typeof block !== "object" || Array.isArray(block)) return block;
			const blk = block as Record<string, unknown>;
			if (!blk.table || typeof blk.table !== "object" || Array.isArray(blk.table)) return block;
			const tbl = blk.table as Record<string, unknown>;
			const refs = Array.isArray(tbl.artifactRefs)
				? tbl.artifactRefs.filter((r): r is string => typeof r === "string" && r.trim().length > 0)
				: [];
			if (refs.length > 0 && Array.isArray(tbl.artifactRefs) && refs.length === tbl.artifactRefs.length) return block;
			secChanged = true;
			changed = true;
			return { ...blk, table: { ...tbl, artifactRefs: refs.length > 0 ? refs : [fallbackRef] } };
		});
		return secChanged ? { ...sec, blocks } : section;
	});
	return changed ? { ...raw, sections } : synthesis;
}
import {
	extractObservedIntegrityByDoi,
	materializeInventoryIntegritySnapshot,
	materializeSnapshots,
	normalizeSourceIntegrityValue,
	pickStrongerIntegrity,
	resolveEvidenceSourcesDir,
	type CapturedReceipt,
} from "./research-bundle-tool.js";
import { clearPendingPayload, sanitizeEvidenceJudgment, savePendingPayload } from "./research-engine-helpers.js";
import { appendSchemaHint } from "./research-engine-schemas.js";
import { isBlockedCanonicalWrite } from "./research-run.js";

export { sanitizeEvidenceJudgment };

export interface ReportToolOutcome {
	ok: boolean;
	text: string;
	details: Record<string, unknown>;
}

function mergeById<T extends { id: string }>(existing: T[], incoming: T[]): T[] {
	const map = new Map<string, T>();
	for (const item of existing) {
		if (item && typeof item.id === "string") map.set(item.id, item);
	}
	for (const item of incoming) {
		if (item && typeof item.id === "string") map.set(item.id, item);
	}
	return [...map.values()];
}

export function inferSlugFromDocumentPath(documentPath: string, explicitSlug?: string): string | null {
	if (explicitSlug) return foldSlugText(explicitSlug) || null;
	const base = (documentPath.replace(/\\/gu, "/").split("/").pop() ?? "").replace(/\.md$/iu, "");
	if (!base) return null;
	const stripped = base.replace(/(?:-draft|-cited|-hizli|-evidence|-verification|-review|-summary|-comparison|-audit|-recipe|-reproduction|-oneri)(?:-\d+)?$/iu, "");
	return foldSlugText(stripped || base) || null;
}

function sourceDoiKey(source: Record<string, unknown>): string | null {
	const doi = normalizeDoi(source.doi) ?? normalizeDoi(source.url) ?? normalizeDoi(source.localLabel);
	return doi ? doi.toLowerCase() : null;
}

function projectEvidenceSource(source: EvidenceSource & Record<string, unknown>, snapshotIds: Set<string>): EvidenceSource {
	const hasValidRef = typeof source.integrityEvidenceRef === "string" && snapshotIds.has(source.integrityEvidenceRef);
	const raw = typeof source.integrity === "string" ? source.integrity : "unknown";
	const integrity: EvidenceSource["integrity"] =
		raw === "retracted" || raw === "expression_of_concern"
			? raw
			: (raw === "clean" || raw === "corrected") && hasValidRef ? raw : "unknown";
	const opt = (val: unknown, min: number) => (val === null ? null : typeof val === "string" && val.trim().length >= min ? val.trim() : undefined);
	const doi = opt(source.doi, 3), arxivId = opt(source.arxivId, 3), pmid = opt(source.pmid, 1), localLabel = opt(source.localLabel, 1);
	// Köken beyanı yargıdan gelir; projeksiyon onu düşürmez.
	const originId = opt(source.originId, 1), originBasis = opt(source.originBasis, 1);
	return {
		id: source.id, url: source.url ?? null, title: source.title, integrity,
		integrityEvidenceRef: hasValidRef ? source.integrityEvidenceRef : null,
		...(doi !== undefined ? { doi } : {}), ...(arxivId !== undefined ? { arxivId } : {}),
		...(pmid !== undefined ? { pmid } : {}), ...(localLabel !== undefined ? { localLabel } : {}),
		...(originId !== undefined ? { originId } : {}), ...(originBasis !== undefined ? { originBasis } : {}),
	};
}

/**
 * Kompakt ajan kanıt yargısını (`evidenceJudgment`) alır, oturum makbuzlarından
 * eksik snapshot'ları materyalize eder, alıntıları birebir konumlandırır ve
 * `validateEvidenceBundleSync` + `writeEvidenceArtifacts` çalıştırır.
 */
export function handleBuildEvidenceBundle(input: {
	workspaceRoot: string; workspace: string; documentPath: string; slug?: string; standalone?: boolean; evidenceJudgment: unknown; fromPath?: boolean; receipts: CapturedReceipt[];
}): ReportToolOutcome {
	try {
		const proposalResolved = resolveWorkspacePath({ workspaceRoot: input.workspaceRoot, target: `${input.documentPath}${EVIDENCE_BUNDLE_FILE_SUFFIX}`, label: "kanıt önerisi" });
		let existingSources: EvidenceSource[] = [];
		let existingSnapshots: EvidenceSnapshot[] = [];
		if (existsSync(proposalResolved.absolute)) {
			try {
				const parsed = readJsonFile(proposalResolved.absolute, { label: "kanıt önerisi iskeleti" }) as { sources?: EvidenceSource[]; snapshots?: EvidenceSnapshot[] };
				if (Array.isArray(parsed?.sources)) existingSources = parsed.sources;
				if (Array.isArray(parsed?.snapshots)) existingSnapshots = parsed.snapshots;
			} catch {
				// Bozuk önceki iskelet oturum makbuzlarıyla yeniden oluşturulur.
			}
		}

		const mat = materializeSnapshots({ workspaceRoot: input.workspaceRoot, workspace: input.workspace, documentPath: input.documentPath, receipts: input.receipts });
		const mergedSources = mergeById(existingSources, mat.sources as unknown as EvidenceSource[]);
		const snapshots = mergeById(existingSnapshots, mat.snapshots as unknown as EvidenceSnapshot[]);
		const inferredSlug = inferSlugFromDocumentPath(input.documentPath, input.slug);
		const hasActiveRunState = Boolean(
			inferredSlug && existsSync(join(input.workspaceRoot, "outputs", ".plans", `${inferredSlug}.state.json`)),
		);
		const inventory = (inferredSlug
			? readOptionalJson(input.workspaceRoot, join("outputs", ".drafts", `${inferredSlug}-inventory.json`))
			: null) as unknown as ResearchInventory | null;
		const isStandalone = input.standalone === true || (!hasActiveRunState && !inventory);
		const enrichedSources = inventory ? enrichSourcesFromInventory(mergedSources, inventory) : mergedSources;
		const snapshotIdSet = new Set(snapshots.map((item) => item.id));
		const observedIntegrity = extractObservedIntegrityByDoi({
			workspaceRoot: input.workspaceRoot,
			snapshots,
			receipts: input.receipts,
		});
		const inventoryByDoi = new Map<string, ResearchInventory["records"][number]>();
		for (const rec of inventory?.records ?? []) {
			const norm = normalizeDoi(rec.doi);
			if (norm) inventoryByDoi.set(norm.toLowerCase(), rec);
		}

		let cachedSourcesLocation: { absolute: string; relative: string } | undefined;
		const sources = enrichedSources.map((rawSrc) => {
			const src = rawSrc as EvidenceSource & Record<string, unknown>;
			const doi = sourceDoiKey(src);
			const observed = doi ? observedIntegrity.get(doi) : undefined;
			const currentStatus = normalizeSourceIntegrityValue(src.integrity);
			const existingRef =
				typeof src.integrityEvidenceRef === "string" && snapshotIdSet.has(src.integrityEvidenceRef)
					? src.integrityEvidenceRef
					: null;
			let resolvedStatus = pickStrongerIntegrity(currentStatus, observed?.status ?? null);
			let resolvedRef: string | null = existingRef;

			if (observed && resolvedStatus === observed.status) {
				resolvedRef = observed.snapshotId;
			} else if (resolvedStatus && !resolvedRef && inventory) {
				const invRec = doi ? inventoryByDoi.get(doi) : undefined;
				if (!cachedSourcesLocation) {
					const doc = resolveWorkspacePath({ workspaceRoot: input.workspaceRoot, target: input.documentPath, label: "belge", mustExist: true });
					cachedSourcesLocation = resolveEvidenceSourcesDir(input.workspaceRoot, doc);
					mkdirSync(cachedSourcesLocation.absolute, { recursive: true });
				}
				const invSnap = materializeInventoryIntegritySnapshot({
					workspaceRoot: input.workspaceRoot,
					documentPath: input.documentPath,
					sourceId: src.id,
					doi,
					recordId: invRec?.recordId ?? null,
					status: resolvedStatus,
					notices: invRec?.integrityNotices ?? [],
					capturedAt: inventory.updatedAt ?? inventory.createdAt,
					resolvedSourcesLocation: cachedSourcesLocation,
				});
				if (!snapshotIdSet.has(invSnap.id)) {
					snapshots.push(invSnap as unknown as EvidenceSnapshot);
					snapshotIdSet.add(invSnap.id);
				}
				resolvedRef = invSnap.id;
			} else if (observed && !resolvedRef) {
				resolvedRef = observed.snapshotId;
			}

			return projectEvidenceSource(
				{
					...src,
					...(doi && !src.doi ? { doi } : {}),
					integrity: resolvedStatus ?? "unknown",
					integrityEvidenceRef: resolvedRef,
				},
				snapshotIdSet,
			);
		});

		const built = buildEvidenceBundleProposal({
			workspace: input.workspace,
			documentPath: input.documentPath,
			judgment: sanitizeEvidenceJudgment(input.evidenceJudgment),
			materialized: { sources, snapshots },
		});
		const pendingSlug = inferredSlug ?? "belge";
		if (!built.ok) {
			const saved = input.fromPath
				? null
				: savePendingPayload({
						workspaceRoot: input.workspaceRoot,
						slug: pendingSlug,
						islem: "kanit_paketi_kur",
						payload: input.evidenceJudgment,
						paramName: "evidenceJudgmentPath",
					});
			const baseText = appendSchemaHint(built.feedback, "kanit_paketi_kur");
			return {
				ok: false,
				text: saved ? `${baseText}\n\n${saved.hint}` : baseText,
				details: {
					error: "E_EVIDENCE_JUDGMENT_INVALID",
					errors: built.errors,
					...(saved ? { pendingPayloadPath: saved.path } : {}),
				},
			};
		}

		const result = validateEvidenceBundleSync({ workspace: input.workspace, documentPath: input.documentPath, proposalPath: built.proposalPath });
		const lines = [
			`Motor hükmü: ${result.verdict}`,
			`Kaynak ${result.summary.sources} · Snapshot ${result.summary.snapshots} · Pasaj ${result.summary.passages} · İddia ${result.summary.claims} · Hüküm ${result.summary.assessments}`,
			`Destekliyor ${result.summary.supports} · Çelişiyor ${result.summary.contradicts} · Ele almıyor ${result.summary.doesNotAddress} · Değerlendirilemedi ${result.summary.unassessable}`,
		];
		for (const item of result.warnings) lines.push(`Not ${item.code} ${item.path}: ${item.message}`);
		if (result.diagnostics.length > 0) {
			for (const item of result.diagnostics) lines.push(`Tanı ${item.code} ${item.path}: ${item.message}`);
			lines.push("Yapısal hata nedeniyle validated kayıt yazılmadı.");
			const saved = input.fromPath
				? null
				: savePendingPayload({
						workspaceRoot: input.workspaceRoot,
						slug: pendingSlug,
						islem: "kanit_paketi_kur",
						payload: input.evidenceJudgment,
						paramName: "evidenceJudgmentPath",
					});
			if (saved) lines.push("", saved.hint);
			return {
				ok: false, text: lines.join("\n"),
				details: {
					verdict: result.verdict, documentDigest: result.documentDigest, summary: result.summary,
					diagnostics: result.diagnostics, warnings: result.warnings, proposalPath: built.proposalPath,
					...(saved ? { pendingPayloadPath: saved.path } : {}),
					...(inventory ? { enrichedSources } : {}),
				},
			};
		}

		const written = writeEvidenceArtifacts({ workspace: input.workspace, documentPath: input.documentPath, result });
		clearPendingPayload({ workspaceRoot: input.workspaceRoot, slug: pendingSlug, islem: "kanit_paketi_kur" });
		lines.push(`Öneri: ${built.proposalPath}`, `Doğrulanan kayıt: ${written.validatedPath}`, `Rapor: ${written.reportPath}`);
		return {
			ok: true, text: lines.join("\n"),
			details: { verdict: result.verdict, documentDigest: result.documentDigest, summary: result.summary, warnings: result.warnings, proposalPath: built.proposalPath, written, ...(inventory ? { enrichedSources } : {}) },
		};
	} catch (error) {
		const message = error instanceof ResearchError ? `${error.code}: ${error.message}` : String(error);
		return { ok: false, text: message, details: { error: message } };
	}
}

function readOptionalJson(workspaceRoot: string, relativePath: string): Record<string, unknown> | null {
	try {
		const resolved = resolveWorkspacePath({ workspaceRoot, target: relativePath, label: "JSON artefaktı", mustExist: true });
		const parsed = JSON.parse(readFileSync(resolved.absolute, "utf8")) as unknown;
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

/**
 * Yapılandırılmış `ResearchSynthesis` JSON'unu doğrular ve motor şablonuyla
 * deterministik taslak veya atıflı rapor olarak diske yazar.
 */
export function handleRenderReport(input: {
	workspaceRoot: string;
	workspace: string;
	slug: string;
	synthesis: unknown;
	fromPath?: boolean;
	outputPath?: string;
	validatedBundlePath?: string;
	autoRevalidate?: boolean;
}): ReportToolOutcome {
	try {
		const slug = foldSlugText(input.slug);
		if (!slug) {
			return { ok: false, text: "Geçerli bir slug zorunlu.", details: { error: "E_SLUG_INVALID" } };
		}

		let state: RunState | null = null;
		try {
			state = readRun(input.workspaceRoot, slug);
		} catch {
			state = null;
		}

		const inventoryRaw = readOptionalJson(input.workspaceRoot, join("outputs", ".drafts", `${slug}-inventory.json`));
		const inventory = inventoryRaw as unknown as ResearchInventory | null;

		const verifyStep = state ? lastStepFor(state, "verify") : undefined;
		const verifyCommit = verifyStep ? readOptionalJson(input.workspaceRoot, verifyStep.commitPath) : null;
		const evidenceStep = state ? lastStepFor(state, "evidence") : undefined;
		const evidenceCommit = evidenceStep ? readOptionalJson(input.workspaceRoot, evidenceStep.commitPath) : null;

		const validatedPath =
			input.validatedBundlePath ??
			(typeof verifyCommit?.claimsValidated === "string" ? verifyCommit.claimsValidated : undefined);
		const validatedJson = validatedPath ? readOptionalJson(input.workspaceRoot, validatedPath) : null;

		const bundle = (validatedJson?.bundle as EvidenceBundle | undefined) ?? (evidenceCommit?.bundle as EvidenceBundle | undefined) ?? null;
		const summary =
			(validatedJson?.summary as EvidenceSummary | Record<string, number> | undefined) ??
			(evidenceCommit?.summary as Record<string, number> | undefined);

		const claimIds = bundle?.claims?.map((c) => c.id);
		const evidenceArtifact = state ? lastStepFor(state, "evidence")?.commitPath : undefined;
		const defaultTableRef =
			(typeof evidenceArtifact === "string" && evidenceArtifact.trim())
			|| (typeof state?.artifacts?.evidence === "string" && state.artifacts.evidence.trim())
			|| (inventory ? `outputs/.drafts/${slug}-inventory.json` : `outputs/.drafts/${slug}-draft.md`);
		const normalizedSynthesisInput = normalizeSynthesisTableRefs(input.synthesis, defaultTableRef);
		const validatedSynthesis = validateResearchSynthesis(normalizedSynthesisInput, { claimIds });
		if (!validatedSynthesis.ok) {
			const saved = input.fromPath
				? null
				: savePendingPayload({
						workspaceRoot: input.workspaceRoot,
						slug,
						islem: "rapor_uret",
						payload: input.synthesis,
						paramName: "synthesisPath",
					});
			const baseText = appendSchemaHint(validatedSynthesis.feedback, "rapor_uret");
			return {
				ok: false,
				text: saved ? `${baseText}\n\n${saved.hint}` : baseText,
				details: {
					error: "E_SYNTHESIS_INVALID",
					errors: validatedSynthesis.errors,
					...(saved ? { pendingPayloadPath: saved.path } : {}),
				},
			};
		}

		const rawSources = resolveScopedPublicationSources({
			synthesis: validatedSynthesis.value,
			evidence: evidenceCommit,
			resolvedBundle: bundle,
			inventory,
		}) as ReportSource[];
		const baseEnrichedSources = enrichSourcesFromInventory(rawSources, inventory);
		const sources = typeof publicationRuntime.applyOfflineRetractionWatchSync === "function"
			? publicationRuntime.applyOfflineRetractionWatchSync(baseEnrichedSources)
			: baseEnrichedSources;

		const workflow = state?.workflow ?? "derinarastir";
		const mode = state?.mode ?? null;
		const profileId = validatedSynthesis.value.profile ?? (workflow === "derinarastir" ? "derinarastir" : (mode ?? "konu"));
		let profile: { id: string; label: string } | undefined;
		try {
			profile = getProfile(profileId);
		} catch {
			profile = undefined;
		}

		const liveReceipts = Array.isArray(inventory?.channelStats) && inventory.channelStats.length > 0
			? readChannelReceipts({
					workspace: input.workspace,
					slug,
					...(state?.runId ? { runId: state.runId } : {}),
					...(state?.createdAt ? { since: state.createdAt } : {}),
				})
			: [];
		const mergedChannelStats =
			typeof publicationRuntime.mergeLiveChannelStats === "function"
				? publicationRuntime.mergeLiveChannelStats(inventory?.channelStats, liveReceipts, mode)
				: inventory?.channelStats;

		const rendered = renderResearchReport({
			slug,
			workflow,
			mode,
			topic: state?.topic ?? inventory?.topic,
			createdAt: state?.createdAt,
			planPath: state?.artifacts?.plan,
			profile,
			synthesis: validatedSynthesis.value,
			bundle,
			summary: summary as Record<string, number> | undefined,
			sources,
			prisma: (evidenceCommit?.prisma as { counts: never; problems: string[] } | undefined) ?? null,
			quality: evidenceCommit?.quality as Record<string, unknown>[] | undefined,
			grade: evidenceCommit?.grade as Record<string, unknown>[] | undefined,
			checklists: evidenceCommit?.checklists as Record<string, unknown>[] | undefined,
			scopeNotes: evidenceCommit?.scopeNotes as string[] | undefined,
			channelStats: mergedChannelStats,
			queryLog: inventory?.queryLog,
			inventory,
			validatedEvidence: validatedJson,
			steps: state?.steps ?? [],
			artifacts: state?.artifacts ?? {},
		} as Parameters<typeof renderResearchReport>[0]);

		const defaultTarget = bundle
			? join("outputs", ".drafts", `${slug}-cited.md`)
			: join("outputs", ".drafts", `${slug}-draft.md`);
		const target = resolveWorkspacePath({
			workspaceRoot: input.workspaceRoot,
			target: input.outputPath ?? defaultTarget,
			label: "rapor çıktısı",
		});
		const targetBlock = isBlockedCanonicalWrite(input.workspaceRoot, target.absolute);
		if (targetBlock.blocked) {
			throw new ResearchError("E_CANONICAL_WRITE_BLOCKED", targetBlock.reason);
		}
		const provenanceTarget = resolveWorkspacePath({
			workspaceRoot: input.workspaceRoot,
			target: join("outputs", ".drafts", `${slug}-provenance.md`),
			label: "kaynak kökeni taslağı",
		});
		const provBlock = isBlockedCanonicalWrite(input.workspaceRoot, provenanceTarget.absolute);
		if (provBlock.blocked) {
			throw new ResearchError("E_CANONICAL_WRITE_BLOCKED", provBlock.reason);
		}
		writeFileAtomicSync(target.absolute, rendered.final);
		writeFileAtomicSync(provenanceTarget.absolute, rendered.provenance);

		let proposalPath: string | null = null;
		let verifyProposalPath: string | null = null;
		let revalidatedPath: string | null = null;
		if (state && !bundle && target.relative.endsWith(`${slug}-draft.md`)) {
			const draftProposalTarget = resolveWorkspacePath({
				workspaceRoot: input.workspaceRoot,
				target: join("outputs", ".drafts", `${slug}-draft-a${state.activeAttempt}.proposed.json`),
				label: "taslak commit önerisi",
			});
			writeFileAtomicSync(
				draftProposalTarget.absolute,
				`${JSON.stringify(
					{
						schemaVersion: 1,
						stage: "draft",
						attempt: state.activeAttempt,
						markdownPath: target.relative,
						synthesis: validatedSynthesis.value,
					},
					null,
					2,
				)}\n`,
			);
			proposalPath = draftProposalTarget.relative;
		} else if (bundle && input.autoRevalidate === true) {
			const recheckProposalPath = `${target.relative}${EVIDENCE_BUNDLE_FILE_SUFFIX}`;
			const recheckResolved = resolveWorkspacePath({
				workspaceRoot: input.workspaceRoot,
				target: recheckProposalPath,
				label: "yeniden doğrulama önerisi",
			});
			writeFileAtomicSync(
				recheckResolved.absolute,
				`${JSON.stringify(
					{
						schemaVersion: 1,
						documentDigest: rendered.digest,
						sources: bundle.sources,
						snapshots: bundle.snapshots,
						passages: bundle.passages,
						claims: bundle.claims,
						assessments: bundle.assessments,
					},
					null,
					2,
				)}\n`,
			);
			const revalidated = validateEvidenceBundleSync({
				workspace: input.workspace,
				documentPath: target.relative,
				proposalPath: recheckResolved.relative,
			});
			if (revalidated.diagnostics.length === 0) {
				const written = writeEvidenceArtifacts({
					workspace: input.workspace,
					documentPath: target.relative,
					result: revalidated,
				});
				revalidatedPath = written.validatedPath;
			}
			if (state) {
				const attempt = state.activeAttempt;
				const currentDraftStep = stepFor(state, "draft", attempt);
				if (!currentDraftStep) {
					const draftProposalTarget = resolveWorkspacePath({
						workspaceRoot: input.workspaceRoot,
						target: join("outputs", ".drafts", `${slug}-draft-a${attempt}.proposed.json`),
						label: "taslak commit önerisi",
					});
					writeFileAtomicSync(
						draftProposalTarget.absolute,
						`${JSON.stringify(
							{
								schemaVersion: 1,
								stage: "draft",
								attempt,
								synthesis: validatedSynthesis.value,
								markdownPath: target.relative,
							},
							null,
							2,
						)}\n`,
					);
					proposalPath = draftProposalTarget.relative;
				}
				const verifyProposalTarget = resolveWorkspacePath({
					workspaceRoot: input.workspaceRoot,
					target: join("outputs", ".drafts", `${slug}-verify-a${attempt}.proposed.json`),
					label: "doğrulama commit önerisi",
				});
				writeFileAtomicSync(
					verifyProposalTarget.absolute,
					`${JSON.stringify(
						{
							schemaVersion: 1,
							stage: "verify",
							attempt,
							...(currentDraftStep?.commitHash ? { candidateDigest: currentDraftStep.commitHash } : {}),
							...(revalidatedPath ? { claimsValidated: revalidatedPath } : {}),
							...(Array.isArray(mergedChannelStats) ? { channelStatsSnapshot: mergedChannelStats } : {}),
							markdown: target.relative,
							synthesis: validatedSynthesis.value,
						},
						null,
						2,
					)}\n`,
				);
				verifyProposalPath = verifyProposalTarget.relative;
			}
		}

		const outputUri = pathToFileURL(target.absolute).href;
		const lines = [
			`Rapor motor tarafından üretildi (${rendered.digest.slice(0, 19)}…):`,
			`- Belge: ${target.relative} (${outputUri})`,
			`- Kaynak kökeni taslağı: ${provenanceTarget.relative}`,
			...(proposalPath ? [`- Taslak önerisi: ${proposalPath}`] : []),
			...(revalidatedPath ? [`- Yeniden doğrulanan kanıt: ${revalidatedPath}`] : []),
			...(verifyProposalPath ? [`- Doğrulama önerisi: ${verifyProposalPath}`] : []),
			...(bundle && input.autoRevalidate === true && proposalPath
				? [`- Hatırlatma: Bu deneme (attempt ${state?.activeAttempt ?? 1}) için henüz commit edilmiş \`draft\` aşaması yok; \`verify\` aşamasından önce \`asama_kaydet(slug: "${slug}", stage: "draft", proposalPath: "${proposalPath}")\` ile taslağı commit edin.`]
				: []),
		];
		if (rendered.lint.warnings.length > 0) {
			lines.push(`- Linter notları (${rendered.lint.warnings.length}): ${rendered.lint.warnings.map((w) => w.message).join("; ")}`);
		}
		clearPendingPayload({ workspaceRoot: input.workspaceRoot, slug, islem: "rapor_uret" });
		return {
			ok: true,
			text: lines.join("\n"),
			details: {
				slug,
				outputPath: target.relative,
				outputUri,
				provenancePath: provenanceTarget.relative,
				proposalPath,
				revalidatedPath,
				verifyProposalPath,
				digest: rendered.digest,
				lint: rendered.lint,
				hasBundle: Boolean(bundle),
			},
		};
	} catch (error) {
		const message = error instanceof ResearchError ? `${error.code}: ${error.message}` : String(error);
		return { ok: false, text: message, details: { error: message } };
	}
}

/**
 * İnceleme JSON'unu doğrular, `outputs/.drafts/<slug>-verification.md` ile
 * `outputs/.drafts/<slug>-review-a<attempt>.proposed.json` dosyalarını atomik yazar.
 */
export function handleSaveReview(input: {
	workspaceRoot: string;
	slug: string;
	review: unknown;
	attempt?: number;
}): ReportToolOutcome {
	try {
		const slug = foldSlugText(input.slug);
		if (!slug) {
			return { ok: false, text: "Geçerli bir slug zorunlu.", details: { error: "E_SLUG_INVALID" } };
		}
		const state = readRun(input.workspaceRoot, slug);
		const attempt = typeof input.attempt === "number" && Number.isInteger(input.attempt) && input.attempt >= 1
			? input.attempt
			: state.activeAttempt;
		const draftStep = stepFor(state, "draft", attempt) ?? lastStepFor(state, "draft");

		const validated = validateReviewReport(input.review, {
			expectedCandidateDigest: draftStep?.commitHash,
		});
		if (!validated.ok) {
			return {
				ok: false,
				text: appendSchemaHint(validated.feedback, "inceleme_kaydet"),
				details: { error: "E_REVIEW_INVALID", errors: validated.errors },
			};
		}

		const markdown = renderReviewMarkdown(validated.value);
		const verificationTarget = resolveWorkspacePath({
			workspaceRoot: input.workspaceRoot,
			target: join("outputs", ".drafts", `${slug}-verification.md`),
			label: "inceleme raporu",
		});
		writeFileAtomicSync(verificationTarget.absolute, markdown);

		const proposalTarget = resolveWorkspacePath({
			workspaceRoot: input.workspaceRoot,
			target: join("outputs", ".drafts", `${slug}-review-a${attempt}.proposed.json`),
			label: "inceleme commit önerisi",
		});
		const candidateDigest = validated.value.candidateDigest ?? draftStep?.commitHash ?? null;
		writeFileAtomicSync(
			proposalTarget.absolute,
			`${JSON.stringify(
				{
					schemaVersion: 1,
					stage: "review",
					attempt,
					...(candidateDigest ? { candidateDigest } : {}),
					findings: validated.value.findings,
					review: validated.value,
				},
				null,
				2,
			)}\n`,
		);

		const fatalCount = validated.value.findings.filter((f) => f.severity === "FATAL").length;
		const majorCount = validated.value.findings.filter((f) => f.severity === "MAJOR").length;
		const minorCount = validated.value.findings.filter((f) => f.severity === "MINOR").length;
		return {
			ok: true,
			text: [
				`İnceleme kaydedildi (attempt ${attempt}): FATAL ${fatalCount} · MAJOR ${majorCount} · MINOR ${minorCount}`,
				`- Rapor: ${verificationTarget.relative}`,
				`- Commit önerisi: ${proposalTarget.relative}`,
			].join("\n"),
			details: {
				slug,
				attempt,
				candidateDigest,
				verificationPath: verificationTarget.relative,
				proposalPath: proposalTarget.relative,
				fatalCount,
				majorCount,
				minorCount,
			},
		};
	} catch (error) {
		const message = error instanceof ResearchError ? `${error.code}: ${error.message}` : String(error);
		return { ok: false, text: message, details: { error: message } };
	}
}
