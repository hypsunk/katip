// Yayın protokolü: render snapshot → pending intent → dosyalar → manifest.
//
// Dosyalar atomik bir küme değildir; başarı otoritesi son `published`
// manifestidir. Kesinti hâlinde yeniden çalıştırma yalnız eksik dosyaları
// tamamlar ve kullanıcı düzenlemelerini ezmez.
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import { RUN_SCHEMA_VERSION, lastStepFor, readRun, stepFor, runPaths, verificationCoversDraft, withRunClaim } from "./store.mjs";
import { validateChannelCoverage } from "./coverage.mjs";
import {
	buildDoiIntegrityResult,
	defaultRetractionWatchCachePath,
	normalizeIntegrityDoi,
	readCachedRetractionWatchIndex,
	verifyReferencesIntegrity,
} from "./doi-integrity.mjs";
import { validateEvidenceBundleSync } from "./evidence.mjs";
import { enrichSourcesFromInventory, mergeScopedPublicationSources } from "./inventory.mjs";
import { lintRenderedReport } from "./output-linter.mjs";
import { getProfile } from "./profiles.mjs";
import { renderResearchReport } from "./render.mjs";
import { renderReviewMarkdown, validateReviewReport } from "./synthesis-schema.mjs";
import { readChannelReceipts, validateChannelReceipts } from "./channel-ledger.mjs";
import {
	assertSystematicPublicationReady,
	isSystematicLiteratur,
	validateSystematicEvidenceProposal,
} from "./systematic-gates.mjs";
import {
	ResearchError,
	ensureDir,
	resolveWorkspacePath,
	resolveWorkspaceRoot,
	sha256,
	toWorkspaceRelative,
	writeFileAtomicSync,
} from "./workspace.mjs";

const SNAPSHOT_DIRECTORY = "publish";

function publicationTargets(workspaceRoot, slug) {
	const paths = runPaths(workspaceRoot, slug);
	return [
		{ key: "final", path: paths.finalPath },
		{ key: "provenance", path: paths.provenancePath },
		{ key: "verification", path: paths.verificationPath },
	];
}

const PUBLICATION_FILE_KEYS = new Set(["final", "provenance", "verification"]);

function buildSnapshot(state, files) {
	const entries = Object.entries(files)
		.filter(([key, content]) => PUBLICATION_FILE_KEYS.has(key) && typeof content === "string")
		.sort((left, right) => left[0].localeCompare(right[0]));
	const payload = entries.map(([key, content]) => ({ key, hash: sha256(content), content }));
	return {
		schemaVersion: RUN_SCHEMA_VERSION,
		slug: state.slug,
		attempt: state.activeAttempt,
		digest: sha256(JSON.stringify(payload.map(({ key, hash }) => [key, hash]))),
		files: payload,
	};
}

function requireCommittedStage(state, stage) {
	const step = lastStepFor(state, stage);
	if (!step) {
		throw new ResearchError("E_PUBLISH_INCOMPLETE", `Yayın için "${stage}" aşaması commit edilmemiş.`);
	}
	return step;
}

function readCommit(workspaceRoot, step) {
	const resolved = resolveWorkspacePath({ workspaceRoot, target: step.commitPath, label: `${step.stage} commit'i`, mustExist: true });
	const raw = readFileSync(resolved.absolute, "utf8");
	return { raw, json: JSON.parse(raw) };
}

function assertPublishable(workspaceRoot, state) {
	// Yeni derin koşularda ve sistemli incelemede kanal kapsamı kaydı zorunludur.
	// Eski koşular (channelPolicy yok) yeniden yorumlanmaz.
	if ((state.workflow === "derinarastir" || isSystematicLiteratur(state)) && state.channelPolicy === 1) {
		const evidence = requireCommittedStage(state, "evidence");
		const evidenceJson = readCommit(workspaceRoot, evidence).json;
		const coverage = validateChannelCoverage(evidenceJson.channelCoverage);
		if (!coverage.ok) {
			throw new ResearchError("E_CHANNEL_COVERAGE", `Kanal kapsamı yetersiz:\n- ${coverage.problems.join("\n- ")}`);
		}
		const receipts = readChannelReceipts({ workspace: workspaceRoot, slug: state.slug, runId: state.runId, since: state.createdAt });
		const receiptCheck = validateChannelReceipts({ receipts, coverage: evidenceJson.channelCoverage });
		if (!receiptCheck.ok) {
			throw new ResearchError("E_CHANNEL_RECEIPTS", `Kanal makbuzları beyanla eşleşmiyor:\n- ${receiptCheck.problems.join("\n- ")}`);
		}
		if (isSystematicLiteratur(state)) {
			validateSystematicEvidenceProposal(evidenceJson, state);
		}
	}
	const draft = requireCommittedStage(state, "draft");
	const verify = requireCommittedStage(state, "verify");
	const review = requireCommittedStage(state, "review");
	const verifyJson = readCommit(workspaceRoot, verify).json;
	if (verifyJson.candidateDigest !== draft.commitHash) {
		throw new ResearchError("E_VERIFICATION_STALE", `Doğrulama "${verify.id}" farklı bir adaya bağlı; güncel draft ${draft.commitHash}.`);
	}
	const reviewJson = readCommit(workspaceRoot, review).json;
	if (typeof reviewJson.candidateDigest !== "string" || reviewJson.candidateDigest !== verifyJson.candidateDigest) {
		throw new ResearchError("E_REVIEW_STALE", `Review "${review.id}" farklı bir adaya bağlı; tam draft commit hash'i gerekli.`);
	}
	const fatal = Array.isArray(reviewJson.findings) ? reviewJson.findings.filter((item) => item && item.severity === "FATAL") : [];
	if (fatal.length > 0) {
		const ids = fatal.map((item) => String(item.id ?? "?")).join(", ");
		throw new ResearchError("E_PUBLICATION_BLOCKED_FATAL", `Review FATAL bulgu içeriyor (${ids}); yayın yapılmaz.`);
	}
	return { draft, verify, review, verifyJson, reviewJson };
}

function snapshotArtifactInfo(workspaceRoot, artifactPath) {
	try {
		const resolved = resolveWorkspacePath({ workspaceRoot, target: artifactPath, label: "snapshot artefaktı", mustExist: true });
		const raw = readFileSync(resolved.absolute, "utf8");
		const artifact = JSON.parse(raw);
		let length = 0;
		if (artifact?.kind === "text") {
			length = typeof artifact.text === "string" ? artifact.text.length : 0;
		} else if (artifact?.kind === "pages" && Array.isArray(artifact.pages)) {
			length = artifact.pages.reduce((total, page) => total + (typeof page?.text === "string" ? page.text.length : 0), 0);
		} else if (artifact?.kind === "sections" && Array.isArray(artifact.sections)) {
			length = artifact.sections.reduce((total, section) => total + (typeof section?.text === "string" ? section.text.length : 0), 0);
		}
		return { length, hash: sha256(raw) };
	} catch {
		return null;
	}
}

/**
 * Derin koşuda yayın, final belgeye bağlı motor doğrulaması ister. Kanal
 * makbuzları tek başına bilimsel doğrulama yerine geçmez.
 */
function assertValidatedEvidence({ workspaceRoot, state, verifyJson, final }) {
	const isDeep = state.workflow === "derinarastir";
	const isSystematic = isSystematicLiteratur(state);
	if ((!isDeep && !isSystematic) || state.channelPolicy !== 1) return;
	const path = verifyJson.claimsValidated;
	if (typeof path !== "string" || path.trim().length === 0) {
		throw new ResearchError("E_EVIDENCE_VALIDATION_MISSING", "Verify commit'i `claimsValidated` doğrulama artefaktına bağlanmıyor.");
	}
	const resolved = resolveWorkspacePath({ workspaceRoot, target: path, label: "kanıt doğrulama", mustExist: true });
	let validated;
	try {
		validated = JSON.parse(readFileSync(resolved.absolute, "utf8"));
	} catch {
		throw new ResearchError("E_EVIDENCE_VALIDATION_INVALID", `Kanıt doğrulama dosyası okunamadı: ${path}`);
	}
	if (!validated || typeof validated !== "object" || Array.isArray(validated)) {
		throw new ResearchError("E_EVIDENCE_VALIDATION_INVALID", `Kanıt doğrulama dosyası nesne değil: ${path}`);
	}
	const finalDigest = sha256(final);
	if (validated.documentDigest !== finalDigest) {
		throw new ResearchError("E_EVIDENCE_DIGEST_MISMATCH", "Kanıt doğrulaması yayınlanacak final belgeye bağlı değil; yeniden doğrulayın.");
	}
	if (validated.verdict !== "PASS" && validated.verdict !== "PASS WITH NOTES") {
		throw new ResearchError("E_EVIDENCE_BLOCKED", `Kanıt doğrulama hükmü yayına uygun değil: ${String(validated.verdict)}`);
	}
	const bundle = validated.bundle;
	if (!bundle || typeof bundle !== "object" || Array.isArray(bundle)) {
		throw new ResearchError("E_EVIDENCE_VALIDATION_INVALID", "Kanıt doğrulama dosyası `bundle` taşımıyor.");
	}
	// Beyan edilen verdict/summary'ye güvenme: bundle'ı motorun kendi kanıt
	// doğrulayıcısıyla, yayınlanacak final metne karşı bellek içinde yeniden doğrula.
	const checkDocument = `outputs/.drafts/${state.slug}-publish-check.md`;
	const checkProposal = `outputs/.drafts/${state.slug}-publish-check.claims.proposed.json`;
	const finalText = final.charCodeAt(0) === 0xfeff ? final.slice(1) : final;
	const proposal = {
		schemaVersion: 1,
		documentDigest: finalText === final ? finalDigest : sha256(finalText),
		sources: bundle.sources,
		snapshots: bundle.snapshots,
		passages: bundle.passages,
		claims: bundle.claims,
		assessments: bundle.assessments,
	};
	let checked;
	try {
		checked = validateEvidenceBundleSync({
			workspace: workspaceRoot,
			documentPath: checkDocument,
			proposalPath: checkProposal,
			documentText: finalText,
			proposal,
			skipStaleCheck: true,
		});
	} catch (error) {
		throw new ResearchError("E_EVIDENCE_VALIDATION_INVALID", `Kanıt paketi yeniden doğrulanamadı: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (checked.diagnostics.length > 0 || checked.verdict === "BLOCKED") {
		throw new ResearchError("E_EVIDENCE_VALIDATION_INVALID", `Kanıt paketi geçersiz: ${checked.diagnostics.map((item) => item.code).join(", ") || checked.verdict}`);
	}
	const seenSources = new Set();
	const seenArtifacts = new Set();
	let fullText = 0;
	for (const snapshot of checked.bundle?.snapshots ?? []) {
		if (!snapshot || snapshot.scope !== "full_text" || snapshot.complete !== true) continue;
		if (typeof snapshot.completenessEvidence !== "string" || snapshot.completenessEvidence.trim().length === 0) continue;
		if (typeof snapshot.contentHash !== "string" || snapshot.contentHash.length === 0) continue;
		if (typeof snapshot.artifactPath !== "string" || snapshot.artifactPath.length === 0) continue;
		if (seenSources.has(snapshot.sourceId) || seenArtifacts.has(snapshot.artifactPath)) continue;
		const artifact = snapshotArtifactInfo(workspaceRoot, snapshot.artifactPath);
		if (!artifact || artifact.length < 1000 || artifact.hash !== snapshot.contentHash) continue;
		seenSources.add(snapshot.sourceId);
		seenArtifacts.add(snapshot.artifactPath);
		fullText += 1;
	}
	const minFullText = isDeep ? 5 : 1;
	if (fullText < minFullText) {
		const scopeLabel = isDeep ? "derin yayın" : "sistemli inceleme yayını";
		throw new ResearchError("E_EVIDENCE_DEPTH", `Kanıt paketinde ${fullText} benzersiz tam metin kaynağı var; ${scopeLabel} için en az ${minFullText} gerekli.`);
	}
	if (!Number.isInteger(checked.summary?.claims) || checked.summary.claims < 1) {
		throw new ResearchError("E_EVIDENCE_CLAIMS", "Kanıt paketi en az bir doğrulanabilir iddia içermelidir.");
	}
}

export { verificationCoversDraft };

function collectRunSources(workspaceRoot, state, verifyJson) {
	const evidenceJson = readCommitJson(workspaceRoot, lastStepFor(state, "evidence")?.commitPath);
	const validated = typeof verifyJson?.claimsValidated === "string" ? readCommitJson(workspaceRoot, verifyJson.claimsValidated) : undefined;
	const inventory = readCommitJson(workspaceRoot, join("outputs", ".drafts", `${state.slug}-inventory.json`));
	return [evidenceJson?.sources, evidenceJson?.bundle?.sources, validated?.bundle?.sources, inventory?.records]
		.flatMap((list) => (Array.isArray(list) ? list : []))
		.filter((item) => item && typeof item === "object" && !Array.isArray(item));
}

/** Kaynak listesindeki geri çekilmiş kayıtları çevrimdışı (metadata + yerel Retraction Watch CSV) tarar. */
export async function checkRetractedSourcesOffline(sources, options = {}) {
	const list = Array.isArray(sources) ? sources : [];
	const retracted = [];
	const seen = new Set();
	const addHit = (key, hit) => { if (!seen.has(key)) { seen.add(key); retracted.push(hit); } };
	for (const src of list) {
		if (!src || typeof src !== "object" || String(src.integrity ?? "").toLowerCase() !== "retracted") continue;
		const doi = normalizeIntegrityDoi(src.doi ?? src.doiUrl ?? src.url);
		addHit(doi ?? String(src.id ?? src.recordId ?? src.title ?? retracted.length), {
			...(src.id ? { id: String(src.id) } : {}), ...(src.title ? { title: String(src.title) } : {}), ...(doi ? { doi } : {}),
			source: "metadata", reason: "Kaynak metadata'sı `integrity: \"retracted\"` olarak işaretli.",
		});
	}
	if (list.length > 0) {
		const report = await verifyReferencesIntegrity(list, { offlineOnly: true, cachePath: options.cachePath });
		for (const row of report.results) {
			if (row.status !== "retracted" && !row.isRetracted) continue;
			addHit(row.doi ?? row.title ?? String(retracted.length), {
				...(row.title ? { title: row.title } : {}), ...(row.doi ? { doi: row.doi } : {}),
				source: "retraction-watch", reason: row.retractionWatch?.reason ?? "Yerel Retraction Watch önbelleğinde geri çekilmiş DOI eşleşmesi.",
			});
		}
	}
	const warnings = retracted.map((hit) => `Geri çekilmiş kaynak (retracted): ${hit.doi ?? hit.title ?? hit.id ?? "bilinmeyen"} (${hit.source}${hit.reason ? ` — ${hit.reason}` : ""})`);
	return { ok: retracted.length === 0, retracted, warnings };
}

export function applyOfflineRetractionWatchSync(sources, cachePath = defaultRetractionWatchCachePath()) {
	if (!Array.isArray(sources) || sources.length === 0 || !existsSync(cachePath)) return sources;
	let index;
	try { index = readCachedRetractionWatchIndex(cachePath); } catch { return sources; }
	if (index.size === 0) return sources;
	return sources.map((src) => {
		if (!src || typeof src !== "object" || src.integrity === "retracted") return src;
		const doi = normalizeIntegrityDoi(src.doi ?? src.doiUrl ?? src.url);
		return doi && buildDoiIntegrityResult(doi, undefined, undefined, index).result.isRetracted ? { ...src, integrity: "retracted" } : src;
	});
}

function collectKnownPublishedHashes(state, key) {
	const hashes = new Set();
	const addFiles = (entries) => {
		if (!Array.isArray(entries)) return;
		for (const entry of entries) {
			if (entry && entry.key === key && typeof entry.hash === "string") hashes.add(entry.hash);
		}
	};
	addFiles(state.published?.files);
	if (Array.isArray(state.publishHistory)) {
		for (const record of state.publishHistory) addFiles(record?.files);
	}
	return hashes;
}

export async function publishRun(input) {
	const workspaceRoot = resolveWorkspaceRoot(input.workspace);
	const files = input.files;
	if (typeof files !== "object" || files === null) {
		throw new ResearchError("E_PUBLISH_INPUT", "Yayın için final, provenance ve verification içerikleri gerekli.");
	}
	for (const key of ["final", "provenance", "verification"]) {
		if (typeof files[key] !== "string" || files[key].trim().length === 0) {
			throw new ResearchError("E_PUBLISH_INPUT", `Yayın içeriği eksik: ${key}`);
		}
	}
	const state = readRun(workspaceRoot, input.slug);
	const steps = assertPublishable(workspaceRoot, state);
	assertValidatedEvidence({ workspaceRoot, state, verifyJson: steps.verifyJson, final: files.final });
	const retractionCheck = await checkRetractedSourcesOffline(collectRunSources(workspaceRoot, state, steps.verifyJson), {
		cachePath: input.retractionWatchCachePath,
	});
	if (!retractionCheck.ok && !input.allowRetractedSources) {
		throw new ResearchError(
			"E_RETRACTED_SOURCE",
			`Geri çekilmiş kaynak(lar) tespit edildi; sessizce yayınlanamaz:\n- ${retractionCheck.warnings.join("\n- ")}`,
		);
	}
	const snapshot = buildSnapshot(state, files);

	// 1) Render snapshot'ı immutable olarak sakla; aynı içerik aynı dosyadır.
	const snapshotPath = join(runPaths(workspaceRoot, state.slug).draftsDirectory, SNAPSHOT_DIRECTORY, `${snapshot.digest.slice(7, 19)}.json`);
	ensureDir(join(snapshotPath, ".."));
	if (!existsSync(snapshotPath)) writeFileAtomicSync(snapshotPath, `${JSON.stringify(snapshot, null, 2)}\n`);
	const snapshotRef = toWorkspaceRelative(workspaceRoot, snapshotPath);

	if (state.published && state.published.digest === snapshot.digest) {
		return { ok: true, digest: snapshot.digest, written: [], reused: state.published.files.map((item) => item.path), published: state.published, alreadyPublished: true };
	}

	// 2) Pending intent'i commit et: bu commit sonrası aynı owner başka canonical mutasyon yapmaz.
	const pendingState = await withRunClaim(workspaceRoot, state.slug, (fresh) => {
		assertPublishable(workspaceRoot, fresh);
		if (fresh.published && fresh.published.digest === snapshot.digest) return fresh;
		if (
			fresh.pendingPublication
			&& fresh.pendingPublication.digest !== snapshot.digest
			&& (fresh.pendingPublication.attempt ?? fresh.activeAttempt) >= fresh.activeAttempt
		) {
			throw new ResearchError("E_PUBLICATION_CONFLICT", "Tamamlanmamış bir yayın niyeti farklı içerikle duruyor; önce onu inceleyin.");
		}
		const snapshotHashByKey = new Map(snapshot.files.map((item) => [item.key, item.hash]));
		fresh.pendingPublication = {
			digest: snapshot.digest,
			snapshotRef,
			baseRevision: fresh.revision,
			attempt: fresh.activeAttempt,
			reviewDigest: steps.review.commitHash,
			targets: publicationTargets(workspaceRoot, fresh.slug).map((target) => {
				const content = files[target.key];
				return { key: target.key, path: toWorkspaceRelative(workspaceRoot, target.path), hash: snapshotHashByKey.get(target.key) ?? sha256(content) };
			}),
		};
		return fresh;
	});

	if (pendingState.published && pendingState.published.digest === snapshot.digest) {
		return { ok: true, digest: snapshot.digest, written: [], reused: pendingState.published.files.map((item) => item.path), published: pendingState.published, alreadyPublished: true };
	}

	// 3) Tüm hedefleri önce denetle; yalnızca eksik veya önceki motor çıktısı (revize sonrası)
	// olan dosyaları atomik yaz. Kullanıcı düzenlemeleri asla ezilmez.
	const isPostReviseRepublish = Boolean(state.published && state.activeAttempt > state.published.attempt);
	const expectedHashByKey = new Map(snapshot.files.map((item) => [item.key, item.hash]));
	const writePlan = [];
	for (const target of publicationTargets(workspaceRoot, state.slug)) {
		const resolved = resolveWorkspacePath({ workspaceRoot, target: target.path, label: `yayın hedefi ${target.key}`, rootAlreadyResolved: true });
		const content = files[target.key];
		const expected = expectedHashByKey.get(target.key) ?? sha256(content);
		if (existsSync(resolved.absolute)) {
			const existingHash = sha256(readFileSync(resolved.absolute, "utf8"));
			if (existingHash === expected) {
				writePlan.push({ target, resolved, content, action: "reuse" });
				continue;
			}
			if (isPostReviseRepublish && collectKnownPublishedHashes(state, target.key).has(existingHash)) {
				writePlan.push({ target, resolved, content, action: "write" });
				continue;
			}
			throw new ResearchError(
				"E_PUBLICATION_CONFLICT",
				`${toWorkspaceRelative(workspaceRoot, target.path)} beklenen içerikle aynı değil (kullanıcı değişikliği olabilir); üzerine yazılmadı.`,
			);
		}
		writePlan.push({ target, resolved, content, action: "write" });
	}
	const written = [];
	const reused = [];
	for (const item of writePlan) {
		const rel = toWorkspaceRelative(workspaceRoot, item.target.path);
		if (item.action === "reuse") {
			reused.push(rel);
		} else {
			writeFileAtomicSync(item.resolved.absolute, item.content);
			written.push(rel);
		}
	}

	// 4) Son manifest başarı otoritesidir.
	const published = await withRunClaim(workspaceRoot, state.slug, (fresh) => {
		if (!fresh.pendingPublication || fresh.pendingPublication.digest !== snapshot.digest) {
			throw new ResearchError("E_PUBLICATION_CONFLICT", "Yayın niyeti beklenirken değişti; manifest yazılmadı.");
		}
		if (fresh.published && fresh.published.digest !== snapshot.digest) {
			const history = Array.isArray(fresh.publishHistory) ? fresh.publishHistory : [];
			fresh.publishHistory = [...history, fresh.published];
		}
		fresh.published = {
			digest: snapshot.digest,
			snapshotRef,
			attempt: fresh.activeAttempt,
			reviewDigest: steps.review.commitHash,
			verifyDigest: steps.verify.commitHash,
			publishedAt: new Date().toISOString(),
			files: fresh.pendingPublication.targets,
		};
		fresh.pendingPublication = null;
		fresh.status = "completed";
		fresh.stage = "done";
		fresh.next = "done";
		return fresh;
	});
	return {
		ok: true,
		digest: snapshot.digest,
		written,
		reused,
		published: published.published,
		alreadyPublished: false,
		...(retractionCheck.warnings.length > 0 ? { publicationWarnings: retractionCheck.warnings } : {}),
	};
}

export async function publicationStatus(input) {
	const workspaceRoot = resolveWorkspaceRoot(input.workspace);
	const state = readRun(workspaceRoot, input.slug);
	const targets = publicationTargets(workspaceRoot, state.slug);
	return {
		slug: state.slug,
		status: state.status,
		published: state.published,
		pendingPublication: state.pendingPublication,
		targets: targets.map((target) => ({
			key: target.key,
			path: toWorkspaceRelative(workspaceRoot, target.path),
			exists: existsSync(target.path),
		})),
		stageAttempts: state.steps.filter((step) => step.stage === "review").map((step) => step.id),
		hasFreshVerification: (() => {
			const draft = stepFor(state, "draft", state.activeAttempt) ?? lastStepFor(state, "draft");
			const verify = lastStepFor(state, "verify");
			if (!draft || !verify) return false;
			try {
				const parsed = JSON.parse(readFileSync(join(workspaceRoot, verify.commitPath), "utf8"));
				return parsed.candidateDigest === draft.commitHash;
			} catch {
				return false;
			}
		})(),
	};
}

function profileFor(state) {
	if (state.workflow === "derinarastir") return getProfile("derinarastir");
	return getProfile(state.mode ?? "konu");
}

function readCommitJson(workspace, commitPath) {
	if (!commitPath) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(join(workspace, commitPath), "utf8"));
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function readSynthesis(commit) {
	if (!commit) return undefined;
	const synthesis = commit.synthesis;
	return typeof synthesis === "object" && synthesis !== null ? synthesis : undefined;
}

function isMarkdownPath(value) {
	const trimmed = value.trim();
	const normalized = trimmed.replace(/\\/gu, "/");
	return /^(?:outputs|papers)\/[^\n]+\.md$/u.test(normalized) || (isAbsolute(trimmed) && trimmed.toLowerCase().endsWith(".md"));
}

function readMarkdownTarget(workspace, rawPath) {
	const trimmed = rawPath.trim();
	const target = isAbsolute(trimmed) ? trimmed : join(workspace, trimmed.replace(/\\/gu, "/"));
	try {
		const content = readFileSync(target, "utf8").replace(/^\uFEFF/u, "");
		return content.trim().length > 0 ? content : undefined;
	} catch {
		return undefined;
	}
}

function readCommitMarkdown(workspace, commitPath) {
	const parsed = readCommitJson(workspace, commitPath);
	const markdown = typeof parsed?.markdown === "string" ? parsed.markdown : undefined;
	if (!markdown || markdown.trim().length === 0) return undefined;
	return isMarkdownPath(markdown) ? readMarkdownTarget(workspace, markdown) : markdown.replace(/^\uFEFF/u, "");
}

function verifiedDraftStep(workspace, state, verifyCommitPath, fallback) {
	const candidateDigest = readCommitJson(workspace, verifyCommitPath)?.candidateDigest;
	if (typeof candidateDigest !== "string") return fallback;
	return state.steps.filter((step) => step.stage === "draft" && step.commitHash === candidateDigest).at(-1) ?? fallback;
}

function readDraftMarkdown(workspace, step) {
	const commit = step ? readCommitJson(workspace, step.commitPath) : undefined;
	if (!commit) return undefined;
	const rawMarkdown = typeof commit.markdown === "string" ? commit.markdown : undefined;
	if (rawMarkdown && rawMarkdown.trim().length > 0 && !isMarkdownPath(rawMarkdown)) return rawMarkdown;
	const markdownPath = typeof commit.markdownPath === "string"
		? commit.markdownPath
		: typeof commit.draftPath === "string"
			? commit.draftPath
			: rawMarkdown && isMarkdownPath(rawMarkdown) ? rawMarkdown.trim() : undefined;
	return markdownPath && markdownPath.trim().length > 0 ? readMarkdownTarget(workspace, markdownPath) : undefined;
}

function inventoryRecordToSource(rec) {
	return {
		id: rec.recordId,
		recordId: rec.recordId,
		title: rec.title,
		url: rec.doiUrl ?? rec.url,
		authors: rec.authors,
		year: rec.year,
		venue: rec.venue,
		doi: rec.doi,
		arxivId: rec.arxivId,
		pmid: rec.pmid,
		...(rec.pmcid != null ? { pmcid: rec.pmcid } : {}),
		integrity: rec.integrity,
	};
}

function extractCitationTokensFromText(text, into) {
	if (typeof text !== "string" || !text.includes("@")) return;
	const stripped = text.replace(/```[\s\S]*?```/gu, " ").replace(/`[^`]*`/gu, " ");
	for (const bracket of stripped.matchAll(/\[([^\]]*@[^\]]*)\](?!\()/gu)) {
		for (const token of bracket[1].matchAll(/@([A-Za-z0-9_.:-]+)/gu)) {
			const id = token[1];
			if (id && !into.includes(id)) into.push(id);
		}
	}
}

function extractSynthesisRecordIds(synthesis) {
	const ordered = [];
	const pushId = (id) => {
		if (typeof id === "string" && id.trim().length > 0 && !ordered.includes(id.trim())) ordered.push(id.trim());
	};
	for (const line of synthesis.executiveSummary ?? []) extractCitationTokensFromText(line, ordered);
	for (const section of synthesis.sections ?? []) {
		for (const block of section?.blocks ?? []) {
			extractCitationTokensFromText(block?.text, ordered);
			for (const row of block?.table?.rows ?? []) {
				for (const cell of row ?? []) extractCitationTokensFromText(cell, ordered);
			}
		}
	}
	for (const line of synthesis.consensusAndConflicts?.consensus ?? []) extractCitationTokensFromText(line, ordered);
	for (const line of synthesis.consensusAndConflicts?.conflicts ?? []) extractCitationTokensFromText(line, ordered);
	for (const line of synthesis.evidenceGaps ?? []) extractCitationTokensFromText(line, ordered);
	for (const line of synthesis.whatWouldChangeAnswer ?? []) extractCitationTokensFromText(line, ordered);
	for (const line of synthesis.openQuestions ?? []) extractCitationTokensFromText(line, ordered);
	for (const id of synthesis.citedRecordIds ?? []) pushId(id);
	for (const id of synthesis.includedRecordIds ?? []) pushId(id);
	return ordered;
}

export function resolveScopedPublicationSources({ synthesis, evidence, resolvedBundle, inventory }) {
	const records = Array.isArray(inventory?.records) ? inventory.records : [];
	const byRecordId = new Map(records.filter((r) => typeof r?.recordId === "string").map((r) => [r.recordId, r]));
	const orderedIds = synthesis && typeof synthesis === "object" ? extractSynthesisRecordIds(synthesis) : [];
	const selectedFromInventory = orderedIds
		.map((id) => byRecordId.get(id))
		.filter(Boolean)
		.map(inventoryRecordToSource);
	const baseSources = Array.isArray(evidence?.sources) && evidence.sources.length > 0
		? evidence.sources
		: Array.isArray(resolvedBundle?.sources) && resolvedBundle.sources.length > 0
			? resolvedBundle.sources
			: null;
	if (selectedFromInventory.length > 0 && baseSources) {
		return mergeScopedPublicationSources(selectedFromInventory, baseSources, inventory);
	}
	if (selectedFromInventory.length > 0) return selectedFromInventory;
	if (baseSources) return mergeScopedPublicationSources([], baseSources, inventory);
	return records.map(inventoryRecordToSource);
}

const ENRICHMENT_CHANNELS = new Set(["integrity", "unpaywall", "scidb"]);
const RECONCILE_DEDUPED_CHANNELS = new Set(["integrity", "arxiv", "scidb", "unpaywall"]);
const BLOCKED_ERROR_RE = /anubis|http\s*202|anti-?bot|bot\s+korumas|cloudflare|captcha|challenge/iu;
const BATCH_ENRICHMENT_QUERY_RE = /^\d+\s+(?:DOI|PMID|PMCID)\b|toplu\s+üstveri\/özet/iu;

function isInternalHelperChannel(channel) {
	const norm = channel.trim().toLowerCase();
	return norm === "semanticscholar-batch" || /-batch$/iu.test(norm);
}

export function mergeLiveChannelStats(baseStats, receipts, mode) {
	if (!Array.isArray(baseStats) || baseStats.length === 0) return baseStats;
	const merged = baseStats.map((entry) => {
		if (!entry || typeof entry !== "object") return entry;
		if (mode !== "hizli" && entry.detail === "hızlı taramada kullanılmaz") {
			return { ...entry, detail: "bu koşuda çalıştırılmadı" };
		}
		return { ...entry };
	});
	if (!Array.isArray(receipts) || receipts.length === 0) return merged;
	const byChannel = new Map();
	let syntheticIndex = 0;
	for (const entry of receipts) {
		if (!entry || typeof entry !== "object") continue;
		const rawChannels = Array.isArray(entry.channels) && entry.channels.length > 0
			? entry.channels.filter((ch) => typeof ch === "string" && ch.trim().length > 0)
			: typeof entry.source === "string" && entry.source.trim().length > 0 ? [entry.source] : [];
		const channels = [...new Set(rawChannels.map((ch) => ch.trim()))];
		if (entry.tool === "web_search" && !channels.includes("web_search")) channels.push("web_search");
		const rawQuery = typeof entry.query === "string" ? entry.query.trim() : "";
		const normQuery = rawQuery.toLowerCase().replace(/\s+/gu, " ");
		const isBatchEnrichment = rawQuery.length > 0 && BATCH_ENRICHMENT_QUERY_RE.test(rawQuery);
		const entrySource = typeof entry.source === "string" ? entry.source.trim().toLowerCase() : "";
		const normalizedStatus =
			entry.status === "error" && typeof entry.error === "string" && BLOCKED_ERROR_RE.test(entry.error)
				? "blocked"
				: entry.status;
		for (const channel of channels) {
			if (isInternalHelperChannel(channel)) continue;
			const chLower = channel.toLowerCase();
			if (isBatchEnrichment && !ENRICHMENT_CHANNELS.has(chLower)) continue;
			const isCrossSourceFallback = Boolean(
				entrySource
				&& entrySource !== "all"
				&& entrySource !== chLower
				&& entry.tool !== "web_search"
				&& chLower !== "citations"
				&& !ENRICHMENT_CHANNELS.has(chLower),
			);
			const existingStat = merged.find((item) => item && item.channel === channel);
			if (isCrossSourceFallback && existingStat && existingStat.status === "ok") continue;
			if (isCrossSourceFallback && !existingStat) continue;

			const agg = byChannel.get(channel) ?? {
				calls: 0,
				ok: 0,
				empty: 0,
				blocked: 0,
				error: 0,
				queryMax: new Map(),
				hasNum: false,
			};
			const queryKey = normQuery || `#${syntheticIndex++}`;
			const seenQuery = agg.queryMax.has(queryKey);
			if (!seenQuery) agg.calls += 1;
			if (normalizedStatus === "ok") agg.ok += 1;
			else if (normalizedStatus === "empty") agg.empty += 1;
			else if (normalizedStatus === "blocked") agg.blocked += 1;
			else agg.error += 1;
			if (typeof entry.results === "number" && Number.isFinite(entry.results)) {
				const prev = agg.queryMax.get(queryKey);
				agg.queryMax.set(queryKey, prev === undefined ? entry.results : Math.max(prev, entry.results));
				agg.hasNum = true;
			} else if (!seenQuery) {
				agg.queryMax.set(queryKey, null);
			}
			byChannel.set(channel, agg);
		}
	}
	for (const [channel, agg] of byChannel.entries()) {
		const liveStatus = agg.ok > 0 ? "ok" : agg.empty > 0 ? "empty" : agg.blocked > 0 ? "blocked" : "error";
		let totalResults = 0;
		for (const value of agg.queryMax.values()) {
			if (typeof value === "number" && Number.isFinite(value)) totalResults += value;
		}
		const liveReturned = agg.hasNum ? totalResults : null;
		const liveDetail = channel === "web_search"
			? `${agg.calls} web araması`
			: channel === "alpha_search"
				? `${agg.calls} alphaXiv araması`
				: `${agg.calls} sorgu`;
		const idx = merged.findIndex((item) => item && item.channel === channel);
		if (idx < 0) {
			merged.push({ channel, status: liveStatus, returned: liveReturned, detail: liveDetail });
			continue;
		}
		const cur = merged[idx];
		if (cur.status === "n/a" || (liveStatus === "ok" && cur.status !== "ok")) {
			merged[idx] = { ...cur, status: liveStatus, returned: liveReturned, detail: liveDetail };
		} else if (cur.status === "error" && liveStatus === "blocked") {
			merged[idx] = { ...cur, status: "blocked" };
		} else if (
			cur.status === "ok"
			&& liveStatus === "ok"
			&& liveReturned !== null
			&& !(RECONCILE_DEDUPED_CHANNELS.has(channel.toLowerCase()) && cur.returned != null)
			&& (cur.returned == null || liveReturned > cur.returned)
		) {
			merged[idx] = { ...cur, returned: liveReturned };
		}
	}
	return merged;
}

export function resolvePublicationLibraryInput(workspace, state) {
	const stepOf = (stage) => state.steps.filter((step) => step.stage === stage).at(-1);
	const reviewCommit = readCommitJson(workspace, stepOf("review")?.commitPath);
	const verifyJson = readCommitJson(workspace, stepOf("verify")?.commitPath);
	const draftCommit = readCommitJson(workspace, stepOf("draft")?.commitPath);
	const evidence = readCommitJson(workspace, stepOf("evidence")?.commitPath);
	const validatedEvidence = typeof verifyJson?.claimsValidated === "string"
		? readCommitJson(workspace, verifyJson.claimsValidated)
		: undefined;
	const inventory = readCommitJson(workspace, join("outputs", ".drafts", `${state.slug}-inventory.json`));
	const synthesis = readSynthesis(reviewCommit) ?? readSynthesis(verifyJson) ?? readSynthesis(draftCommit);
	const resolvedBundle = validatedEvidence?.bundle ?? evidence?.bundle;
	const scopedSources = synthesis
		? resolveScopedPublicationSources({ synthesis, evidence, resolvedBundle, inventory })
		: undefined;
	return {
		...(scopedSources ? { scopedSources } : {}),
		...(synthesis ? { synthesis } : {}),
		...(inventory ? { inventory } : {}),
		...(resolvedBundle ? { resolvedBundle } : {}),
	};
}

/**
 * Yayın içeriği: sentez varsa motor render'ı (envanterle zenginleştirilmiş),
 * yoksa verifier'ın ürettiği atıflı Markdown + kaynak kökeni + doğrulama raporu.
 */
export function buildPublicationFiles(workspace, slug) {
	const state = readRun(workspace, slug);
	const stepOf = (stage) => state.steps.filter((step) => step.stage === stage).at(-1);
	const review = stepOf("review");
	const verify = stepOf("verify");
	if (!review || !verify) {
		throw new ResearchError("E_PUBLISH_INCOMPLETE", "Yayın için verify ve review aşamaları commit edilmiş olmalı.");
	}
	const reviewCommit = readCommitJson(workspace, review.commitPath);
	let verification;
	if (
		reviewCommit?.review
		&& typeof reviewCommit.review === "object"
		&& !Array.isArray(reviewCommit.review)
		&& typeof reviewCommit.review.summary === "string"
		&& typeof reviewCommit.review.decision === "string"
	) {
		const validatedReview = validateReviewReport(reviewCommit.review);
		if (validatedReview.ok) verification = renderReviewMarkdown(validatedReview.value);
	}
	if (!verification) {
		const verificationCandidates = [
			join(workspace, "outputs", ".drafts", `${slug}-verification.md`),
			join(workspace, "outputs", ".drafts", `${slug}-evidence-verification.md`),
			join(workspace, "outputs", `${slug}-verification.md`),
		];
		const verificationPath = verificationCandidates.find((candidate) => existsSync(candidate));
		verification = verificationPath ? readFileSync(verificationPath, "utf8") : undefined;
	}

	const evidence = readCommitJson(workspace, stepOf("evidence")?.commitPath);
	const verifyJson = readCommitJson(workspace, verify.commitPath);
	const validatedEvidence = typeof verifyJson?.claimsValidated === "string"
		? readCommitJson(workspace, verifyJson.claimsValidated)
		: undefined;
	const inventory = readCommitJson(workspace, join("outputs", ".drafts", `${slug}-inventory.json`));
	const synthesis =
		readSynthesis(reviewCommit)
		?? readSynthesis(verifyJson)
		?? readSynthesis(readCommitJson(workspace, stepOf("draft")?.commitPath));
	if (synthesis) {
		const resolvedBundle = validatedEvidence?.bundle ?? evidence?.bundle;
		const rawSources = resolveScopedPublicationSources({ synthesis, evidence, resolvedBundle, inventory });
		const enrichedSources = applyOfflineRetractionWatchSync(enrichSourcesFromInventory(rawSources, inventory));
		const systematicGate = assertSystematicPublicationReady({
			state,
			evidence,
			sources: enrichedSources,
		});
		const liveReceipts = Array.isArray(inventory?.channelStats) && inventory.channelStats.length > 0
			? readChannelReceipts({ workspace, slug, runId: state.runId, since: state.createdAt })
			: [];
		const mergedChannelStats = mergeLiveChannelStats(inventory?.channelStats, liveReceipts, state.mode);
		const pinnedChannelStats = Array.isArray(verifyJson?.channelStatsSnapshot) ? verifyJson.channelStatsSnapshot : null;
		const renderBase = {
			slug,
			workflow: state.workflow,
			mode: state.mode,
			topic: state.topic,
			createdAt: state.createdAt,
			planPath: state.artifacts?.plan,
			profile: profileFor(state),
			synthesis,
			bundle: resolvedBundle,
			summary: validatedEvidence?.summary ?? evidence?.summary,
			sources: enrichedSources,
			prisma: systematicGate.prisma ?? evidence?.prisma ?? null,
			quality: evidence?.quality,
			grade: evidence?.grade,
			checklists: evidence?.checklists,
			scopeNotes: evidence?.scopeNotes,
			queryLog: inventory?.queryLog,
			inventory,
			validatedEvidence,
			claimsValidatedPath: typeof verifyJson?.claimsValidated === "string" ? verifyJson.claimsValidated : undefined,
			reviewCommit,
			verification,
			steps: state.steps,
			artifacts: state.artifacts,
		};
		const rendered = renderResearchReport({
			...renderBase,
			channelStats: pinnedChannelStats ?? mergedChannelStats,
			...(pinnedChannelStats ? { provenanceChannelStats: mergedChannelStats } : {}),
		});
		let finalMarkdown = rendered.final;
		const provenanceMarkdown = rendered.provenance;
		if (
			!pinnedChannelStats
			&& typeof validatedEvidence?.documentDigest === "string"
			&& rendered.digest !== validatedEvidence.documentDigest
			&& Array.isArray(inventory?.channelStats)
		) {
			// Eski (channelStatsSnapshot içermeyen) koşularda yalnız channelStats farkından kaynaklanan digest sapmasını çöz.
			const legacyCandidate = renderResearchReport({
				...renderBase,
				channelStats: inventory.channelStats,
			});
			if (legacyCandidate.digest === validatedEvidence.documentDigest) {
				finalMarkdown = legacyCandidate.final;
			}
		}
		return { final: finalMarkdown, provenance: provenanceMarkdown, verification: rendered.verification };
	}

	if (state.workflow === "literatur") {
		throw new ResearchError(
			"E_PUBLISH_INPUT",
			"Literatür yayını için sentez kaydı zorunlu: review veya verify commit'ine { synthesis } ekleyin. Serbest Markdown yayınlanmaz.",
		);
	}
	const markdown = readCommitMarkdown(workspace, verify.commitPath);
	if (!markdown) {
		throw new ResearchError("E_PUBLISH_INPUT", `Doğrulama commit'i (${verify.id}) "markdown" alanı taşımıyor.`);
	}
	const draftMarkdown = readDraftMarkdown(workspace, verifiedDraftStep(workspace, state, verify.commitPath, stepOf("draft")));
	if (!verificationCoversDraft(draftMarkdown, markdown)) {
		const draftLength = (draftMarkdown ?? "").trim().length;
		const verificationLength = markdown.trim().length;
		throw new ResearchError(
			"E_PUBLISH_INPUT",
			`Doğrulama commit'i (${verify.id}) tam atıflı belgeyi taşımıyor: "markdown" ${verificationLength} karakter, draft ${draftLength} karakter (eşik: draft'ın en az %60'ı). Verify commit'inin "markdown" alanına belgenin tamamını yazın; doğrulama notu outputs/.drafts/${slug}-evidence-verification.md dosyasına ayrı gider.`,
		);
	}
	if (!verification) {
		throw new ResearchError("E_PUBLISH_INPUT", `Doğrulama raporu bulunamadı: outputs/.drafts/${slug}-verification.md veya outputs/.drafts/${slug}-evidence-verification.md`);
	}
	const lint = lintRenderedReport(markdown, { language: "tr" });
	if (!lint.ok) {
		const detail = lint.errors.map((err) => `${err.code}: ${err.message}`).join("; ");
		throw new ResearchError("E_REPORT_LINT", `Serbest Markdown yayın öncesi kalite/tutarlılık denetiminden geçemedi: ${detail}`);
	}
	const finalVerification = lint.warnings.length > 0
		? `${verification.trimEnd()}\n\n## Yayın Öncesi Kalite ve Tutarlılık Notları (PASS WITH NOTES)\n\n${lint.warnings.map((w) => `- [${w.code}] ${w.message}`).join("\n")}\n`
		: verification;
	const provenanceDraftPath = join(workspace, "outputs", ".drafts", `${slug}-provenance.md`);
	const provenanceDraft = existsSync(provenanceDraftPath) ? readFileSync(provenanceDraftPath, "utf8").trim() : "";
	const engineRecord = [
		"## Motor kaydı",
		"",
		`- Çalışma kimliği: ${state.runId}`,
		`- İş akışı: ${state.workflow}${state.mode ? ` (${state.mode})` : ""}`,
		`- Konu: ${state.topic}`,
		`- Deneme: ${state.activeAttempt}`,
		"",
		"### Commit zinciri",
		"",
		...state.steps.map((step) => `- ${step.id}: \`${step.commitHash}\` (${step.commitPath})`),
		"",
		"### Sınır",
		"",
		"Bu dosya sonuçların bilimsel doğruluğunu onaylamaz; yalnız kayıt, pasaj ve kapsam bağlantılarının denetlendiğini kaydeder.",
		"",
	].join("\n");
	const provenance = provenanceDraft
		? `${provenanceDraft}\n\n${engineRecord}`
		: [
				`# Kaynak kökeni — ${slug}`,
				"",
				`- Çalışma kimliği: ${state.runId}`,
				`- İş akışı: ${state.workflow}${state.mode ? ` (${state.mode})` : ""}`,
				`- Konu: ${state.topic}`,
				`- Deneme: ${state.activeAttempt}`,
				"",
				engineRecord,
			].join("\n");
	return { final: markdown, provenance, verification: finalVerification };
}
