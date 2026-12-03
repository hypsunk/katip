// Kalıcı araştırma koşusu (run) durumu ve aşama checkpoint'leri.
//
// Durum dosyası küçük bir snapshot'tır; araştırma artefaktları immutable commit
// kopyaları olarak saklanır. State hash referansı proposal'a değil bu kopyaya
// gider. Tüm canonical mutasyonlar generation claim altında tek commit yapar.
import { existsSync, linkSync, readFileSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join } from "node:path";

import { acquireClaim, claimDirectoryFor } from "./lock.mjs";
import { EVIDENCE_SCHEMA_VERSION } from "./schemas.mjs";
import { EXTENDED_RESEARCH_CHANNELS, RESEARCH_CHANNELS, validateChannelCoverage } from "./coverage.mjs";
import { readChannelReceipts, summarizeChannelReceipts } from "./channel-ledger.mjs";
import { validateResearchSynthesis } from "./synthesis-schema.mjs";
import { validateSystematicEvidenceProposal } from "./systematic-gates.mjs";
import {
	ResearchError,
	ensureDir,
	readJsonFile,
	resolveWorkspacePath,
	resolveWorkspaceRoot,
	sha256,
	stripBom,
	toWorkspaceRelative,
	writeFileAtomicSync,
	writeTempFileSync,
} from "./workspace.mjs";

export const RUN_SCHEMA_VERSION = 1;
export const RUN_PROFILE_VERSION = 1;
export const RUN_STAGES = ["plan", "evidence", "draft", "verify", "review", "publish", "done"];
export const RUN_WORKFLOWS = ["derinarastir", "literatur"];
export const LITERATUR_MODES = ["konu", "hizli", "kapsam", "sistemli", "kulliyat", "guncelle"];
export const LITERATUR_MODE_ALIASES = Object.freeze({
	konu: "konu",
	tarama: "konu",
	harita: "konu",
	hizli: "hizli",
	rapid: "hizli",
	kapsam: "kapsam",
	scoping: "kapsam",
	sistemli: "sistemli",
	sistematik: "sistemli",
	systematic: "sistemli",
	kulliyat: "kulliyat",
	yazar: "kulliyat",
	lab: "kulliyat",
	corpus: "kulliyat",
	guncelle: "guncelle",
	update: "guncelle",
	tazele: "guncelle",
});

export function normalizeLiteraturMode(raw) {
	if (typeof raw !== "string") return null;
	const folded = foldSlugText(raw.normalize("NFC").trim());
	return LITERATUR_MODE_ALIASES[folded] ?? null;
}

/** Koşu çakışma (`-<8hex>`) veya güncelleme (`-guncel`, `-guncel-N`) soneklerini soyarak temel slug'ı döndürür. */
export function stripSlugRunSuffix(slug) {
	const clean = String(slug ?? "").trim();
	if (!clean) return "";
	return clean.replace(/(?:-[0-9a-f]{8}|-guncel(?:-\d+)?)$/iu, "") || clean;
}

// Her aşamanın doğrudan bağımlılıkları; inputDigest yalnız bunları hash'ler.
const STAGE_DEPENDENCIES = {
	plan: [],
	evidence: ["plan"],
	draft: ["plan", "evidence"],
	verify: ["draft"],
	review: ["draft", "verify"],
	publish: ["review"],
	done: ["publish"],
};

const TURKISH_FOLD = {
	ç: "c", Ç: "c", ğ: "g", Ğ: "g", ı: "i", İ: "i", ö: "o", Ö: "o", ş: "s", Ş: "s", ü: "u", Ü: "u",
	â: "a", Â: "a", î: "i", Î: "i", û: "u", Û: "u",
};

const SLUG_STOPWORDS = new Set([
	"a", "an", "and", "as", "at", "by", "for", "from", "in", "into", "is", "of", "on", "or", "the", "to", "with",
	"bir", "bu", "da", "de", "hakkinda", "icin", "ile", "mi", "mu", "uzerine", "uzerinde", "ve", "veya",
]);

export function foldSlugText(value) {
	return String(value ?? "")
		.replace(/[çÇğĞıİöÖşŞüÜâÂîÎûÛ]/gu, (character) => TURKISH_FOLD[character] ?? character)
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/gu, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/gu, "-")
		.replace(/^-+|-+$/gu, "");
}

/** Dolgu sözcüklerini ayıklayarak en fazla `maxWords` anlamlı slug sözcüğü seçer. */
export function selectSlugWords(value, maxWords = 5) {
	const rawWords = foldSlugText(value).split("-").filter(Boolean);
	const meaningful = rawWords.filter((word) => !SLUG_STOPWORDS.has(word));
	const chosen = meaningful.length > 0 ? meaningful : rawWords;
	const limit = Math.max(1, maxWords);
	if (chosen.length <= limit) return chosen;
	const kept = chosen.slice(0, limit);
	const next = chosen[limit];
	// Tireli teknik kısaltmaların sayısal ekini bölme (ör. glp-1, covid-19, sars-cov-2, gpt-4o).
	if (next && /^\d{1,3}[a-z]?$/iu.test(next) && /^[a-z]{2,8}$/iu.test(kept[limit - 1] ?? "")) {
		kept.push(next);
	}
	return kept;
}

function joinBoundedSlug(words, maxLength = 80) {
	const kept = [];
	let currentLen = 0;
	for (const word of words) {
		const nextLen = currentLen === 0 ? word.length : currentLen + 1 + word.length;
		if (nextLen > maxLength) break;
		kept.push(word);
		currentLen = nextLen;
	}
	return kept.length > 0 ? kept.join("-") : (words[0] ?? "").slice(0, maxLength);
}

/**
 * Kullanıcı veya araçtan gelen araştırma slug'ını doğrular/normalleştirir.
 * Zaten kısa (<=5 sözcük) tireli slug'ları korur; uzun veya ham konu ifadelerinde
 * dolgu sözcüklerini atıp en fazla 5 anlamlı sözcüğe indirger ve <=80 karakterde tutar.
 */
export function normalizeResearchSlug(raw, maxWords = 5) {
	const trimmed = String(raw ?? "").trim();
	const rawWords = foldSlugText(trimmed).split("-").filter(Boolean);
	if (rawWords.length === 0) return "";
	const lastWord = rawWords[rawWords.length - 1];
	const hasCollisionSuffix = rawWords.length >= 2 && /^[0-9a-f]{8}$/u.test(lastWord);
	if (hasCollisionSuffix) {
		const prefixWords = rawWords.slice(0, -1);
		const selectedPrefix = prefixWords.length > maxWords
			? selectSlugWords(prefixWords.join("-"), Math.max(1, maxWords - 1))
			: prefixWords;
		const maxPrefixLen = 80 - 1 - lastWord.length;
		const boundedPrefix = joinBoundedSlug(selectedPrefix, maxPrefixLen);
		return boundedPrefix ? `${boundedPrefix}-${lastWord}` : lastWord;
	}
	const selected = rawWords.length > maxWords
		? selectSlugWords(trimmed, maxWords)
		: rawWords;
	return joinBoundedSlug(selected, 80);
}

export function runPaths(workspaceRoot, slug) {
	const plansDirectory = join(workspaceRoot, "outputs", ".plans");
	const draftsDirectory = join(workspaceRoot, "outputs", ".drafts", `${slug}-engine`);
	return {
		plansDirectory,
		draftsDirectory,
		commitsDirectory: join(draftsDirectory, "commits"),
		briefsDirectory: join(draftsDirectory, "briefs"),
		sourcesDirectory: join(draftsDirectory, "sources"),
		statePath: join(plansDirectory, `${slug}.state.json`),
		claimDirectory: claimDirectoryFor(plansDirectory, slug),
		planPath: join(plansDirectory, `${slug}.md`),
		draftPath: join(workspaceRoot, "outputs", ".drafts", `${slug}-draft.md`),
		finalPath: join(workspaceRoot, "outputs", `${slug}.md`),
		provenancePath: join(workspaceRoot, "outputs", `${slug}.provenance.md`),
		verificationPath: join(workspaceRoot, "outputs", `${slug}-verification.md`),
	};
}

/** Slug hedefi zaten kullanılıyorsa yeni bir koşu için boş namespace seçer. */
export function allocateSlug(workspaceRoot, topic, options = {}) {
	const base = normalizeResearchSlug(topic, 5) || `arastirma-${randomUUID().slice(0, 8)}`;
	if (options.mode === "guncelle") {
		const rootBase = stripSlugRunSuffix(base) || base;
		const maxPrefix = 73; // 80 - "-guncel".length
		const boundedBase = rootBase.length > maxPrefix ? joinBoundedSlug(rootBase.split("-").filter(Boolean), maxPrefix) : rootBase;
		const primary = `${boundedBase}-guncel`;
		if (!namespaceTaken(workspaceRoot, primary)) return primary;
		for (let idx = 2; idx < 100; idx += 1) {
			const candidate = `${boundedBase}-guncel-${idx}`;
			if (candidate.length <= 80 && !namespaceTaken(workspaceRoot, candidate)) return candidate;
		}
	}
	if (!namespaceTaken(workspaceRoot, base)) return base;
	const short = joinBoundedSlug(base.split("-").filter(Boolean).slice(0, 4), 71) || "arastirma";
	for (let attempt = 0; attempt < 32; attempt += 1) {
		const candidate = `${short}-${randomUUID().slice(0, 8)}`;
		if (!namespaceTaken(workspaceRoot, candidate)) return candidate;
	}
	throw new ResearchError("E_SLUG_EXHAUSTED", "Boş bir çalışma adı (slug) bulunamadı.");
}

function namespaceTaken(workspaceRoot, slug) {
	const paths = runPaths(workspaceRoot, slug);
	return [
		paths.statePath,
		paths.planPath,
		paths.draftPath,
		paths.finalPath,
		paths.provenancePath,
		paths.verificationPath,
	].some((path) => existsSync(path));
}

function writeExclusive(path, content) {
	ensureDir(dirname(path));
	if (existsSync(path)) throw new ResearchError("E_RUN_EXISTS", `Bu adla bir koşu zaten var: ${path}`);
	const temp = writeTempFileSync(dirname(path), "state", content);
	try {
		// Aynı dizinde hardlink: atomik ve ezmeyen oluşturma.
		linkSync(temp, path);
	} catch (error) {
		const code = typeof error === "object" && error !== null ? error.code : undefined;
		if (code === "EEXIST") throw new ResearchError("E_RUN_EXISTS", `Bu adla bir koşu zaten var: ${path}`);
		if (["EPERM", "EXDEV", "ENOTSUP", "EOPNOTSUPP", "EMLINK", "ENOSYS"].includes(code)) {
			throw new ResearchError("E_RESEARCH_LOCK_FILESYSTEM", "Koşu kaydı oluşturulamadı: bu dosya sistemi atomik hardlink desteklemiyor.");
		}
		throw error;
	} finally {
		try {
			unlinkSync(temp);
		} catch {
			// geçici dosya taşınmış olabilir
		}
	}
}

export function stateDigest(state) {
	return sha256(JSON.stringify(state));
}

function validateStateShape(state, label) {
	if (typeof state !== "object" || state === null || Array.isArray(state)) {
		throw new ResearchError("E_STATE_INVALID", `${label}: durum bir nesne değil.`);
	}
	if (state.schemaVersion !== RUN_SCHEMA_VERSION) {
		throw new ResearchError("E_STATE_VERSION", `${label}: desteklenmeyen durum sürümü ${String(state.schemaVersion)}.`);
	}
	if (typeof state.slug !== "string" || state.slug.length === 0) {
		throw new ResearchError("E_STATE_INVALID", `${label}: slug eksik.`);
	}
	if (!Number.isInteger(state.revision) || state.revision < 1) {
		throw new ResearchError("E_STATE_INVALID", `${label}: revision geçersiz.`);
	}
	if (state.channelPolicy === 1 && (typeof state.runId !== "string" || state.runId.trim().length === 0)) {
		throw new ResearchError("E_STATE_INVALID", `${label}: kanal politikası etkin ama runId eksik.`);
	}
	if (!RUN_STAGES.includes(state.stage) || !RUN_STAGES.includes(state.next)) {
		throw new ResearchError("E_STATE_INVALID", `${label}: aşama geçersiz.`);
	}
	if (!Array.isArray(state.steps) || !Array.isArray(state.completed)) {
		throw new ResearchError("E_STATE_INVALID", `${label}: adım manifesti eksik.`);
	}
	return state;
}

export function readRun(workspace, slug) {
	const workspaceRoot = resolveWorkspaceRoot(workspace);
	if (typeof slug !== "string" || !/^[a-z0-9][a-z0-9-]{0,79}$/u.test(slug)) {
		throw new ResearchError("E_SLUG_INVALID", `Geçersiz çalışma adı: ${String(slug)}`);
	}
	const paths = runPaths(workspaceRoot, slug);
	if (!existsSync(paths.statePath)) {
		throw new ResearchError("E_RUN_MISSING", `Bu çalışma alanında "${slug}" koşusu yok: ${toWorkspaceRelative(workspaceRoot, paths.statePath)}`);
	}
	const state = readJsonFile(paths.statePath, { label: "koşu durumu", code: "E_STATE_INVALID" });
	validateStateShape(state, slug);
	if (state.workspace !== workspaceRoot) {
		throw new ResearchError("E_RUN_FOREIGN_WORKSPACE", `Koşu "${slug}" farklı bir çalışma alanına bağlı: ${state.workspace}`);
	}
	return state;
}

export function createRun(input) {
	const workspaceRoot = resolveWorkspaceRoot(input.workspace);
	if (!RUN_WORKFLOWS.includes(input.workflow)) {
		throw new ResearchError("E_WORKFLOW_INVALID", `Desteklenmeyen iş akışı: ${String(input.workflow)}. Geçerli: ${RUN_WORKFLOWS.join(", ")}.`);
	}
	const rawMode = input.mode ?? null;
	if (input.workflow === "derinarastir" && rawMode !== null) {
		throw new ResearchError("E_MODE_INVALID", "derinarastir için kip verilmez.");
	}
	let mode = rawMode;
	if (input.workflow === "literatur") {
		if (rawMode === null || rawMode === "") {
			mode = "konu";
		} else {
			const normalized = normalizeLiteraturMode(String(rawMode));
			if (!normalized) {
				throw new ResearchError("E_MODE_INVALID", `literatur kipi geçersiz: ${String(rawMode)}. Geçerli: ${LITERATUR_MODES.join(", ")}.`);
			}
			mode = normalized;
		}
	}
	const topic = typeof input.topic === "string" ? input.topic.trim() : "";
	if (topic.length === 0) {
		throw new ResearchError("E_TOPIC_EMPTY", "Araştırma konusu boş olamaz.");
	}
	const baseTopicSlug = normalizeResearchSlug(topic, 5);
	const slug = allocateSlug(workspaceRoot, topic, { mode });
	const parentSlug = mode === "guncelle" && baseTopicSlug && baseTopicSlug !== slug ? stripSlugRunSuffix(baseTopicSlug) : undefined;
	const paths = runPaths(workspaceRoot, slug);
	ensureDir(paths.plansDirectory);
	const now = new Date().toISOString();
	const state = {
		schemaVersion: RUN_SCHEMA_VERSION,
		runId: randomUUID(),
		slug,
		...(parentSlug ? { parentSlug } : {}),
		workspace: workspaceRoot,
		workflow: input.workflow,
		mode,
		topic,
		engineSchemaVersion: EVIDENCE_SCHEMA_VERSION,
		profileVersion: RUN_PROFILE_VERSION,
		channelPolicy: input.workflow === "derinarastir" || (input.workflow === "literatur" && mode === "sistemli") ? 1 : null,
		createdAt: now,
		updatedAt: now,
		revision: 1,
		status: "active",
		stage: "plan",
		next: "plan",
		activeAttempt: 1,
		completed: [],
		steps: [],
		artifacts: {},
		revisions: [],
		nativeRootRunId: null,
		nativeHeadRunId: null,
		pendingLaunch: null,
		pendingPublication: null,
		published: null,
	};
	writeExclusive(paths.statePath, `${JSON.stringify(state, null, 2)}\n`);
	return state;
}

export function lastStepFor(state, stage) {
	let found;
	for (const step of state.steps) {
		if (step.stage === stage) found = step;
	}
	return found;
}

export function stepFor(state, stage, attempt) {
	return state.steps.find((step) => step.stage === stage && step.attempt === attempt);
}

/** inputDigest yalnız doğrudan bağımlılıkların manifest hash'lerinden oluşur. */
export function computeInputDigest(state, stage, attempt) {
	if (!RUN_STAGES.includes(stage)) {
		throw new ResearchError("E_STAGE_INVALID", `Bilinmeyen aşama: ${String(stage)}`);
	}
	const manifest = {
		engine: state.engineSchemaVersion,
		profile: state.profileVersion,
		workflow: state.workflow,
		mode: state.mode,
		topic: state.topic,
		stage,
		attempt,
	};
	for (const dependency of STAGE_DEPENDENCIES[stage] ?? []) {
		const step = lastStepFor(state, dependency);
		manifest[dependency] = step ? step.commitHash : null;
	}
	return sha256(JSON.stringify(manifest));
}

export async function withRunClaim(workspaceRoot, slug, callback) {
	const state = readRun(workspaceRoot, slug);
	const paths = runPaths(workspaceRoot, slug);
	const claim = acquireClaim({
		claimDirectory: paths.claimDirectory,
		slug,
		state,
		stateDigest: stateDigest(state),
	});
	try {
		const fresh = readRun(workspaceRoot, slug);
		if (fresh.revision !== claim.token.baseRevision || stateDigest(fresh) !== claim.token.baseStateDigest) {
			claim.close("conflict", "base state değişti");
			throw new ResearchError("E_RESEARCH_CONFLICT", "Kilit alındıktan sonra koşu durumu değişti; hiçbir canonical mutasyon yapılmadı.");
		}
		const updated = await callback(fresh, paths);
		updated.revision = claim.generation;
		updated.updatedAt = new Date().toISOString();
		claim.commitState(updated, paths.statePath);
		return updated;
	} catch (error) {
		claim.close("error", error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500));
		throw error;
	}
}

export function beforeStage(input) {
	const workspaceRoot = resolveWorkspaceRoot(input.workspace);
	const state = readRun(workspaceRoot, input.slug);
	const stage = input.stage;
	if (!RUN_STAGES.includes(stage)) {
		throw new ResearchError("E_STAGE_INVALID", `Bilinmeyen aşama: ${String(stage)}`);
	}
	const attempt = input.attempt;
	if (!Number.isInteger(attempt) || attempt < 1) {
		throw new ResearchError("E_ATTEMPT_INVALID", `Geçersiz attempt: ${String(attempt)}`);
	}
	const inputDigest = computeInputDigest(state, stage, attempt);
	const committed = stepFor(state, stage, attempt);
	if (committed) {
		if (committed.inputDigest === inputDigest && artifactMatches(workspaceRoot, committed)) {
			return { action: "skip", inputDigest, stepId: committed.id };
		}
		return { action: "blocked", inputDigest, reason: `"${committed.id}" commit edilmiş ama girdi ya da artefakt değişmiş.` };
	}
	if (state.status === "completed") {
		return { action: "skip", inputDigest, stepId: null };
	}
	if (stage !== state.next) {
		return { action: "blocked", inputDigest, reason: `Sıradaki aşama "${state.next}"; "${stage}" çalıştırılamaz.` };
	}
	if (attempt !== state.activeAttempt) {
		return { action: "blocked", inputDigest, reason: `Etkin attempt ${state.activeAttempt}; ${attempt} kullanılamaz.` };
	}
	return { action: "run", inputDigest };
}

function artifactMatches(workspaceRoot, step) {
	try {
		const resolved = resolveWorkspacePath({ workspaceRoot, target: step.commitPath, label: "commit", mustExist: true });
		return sha256(readFileSync(resolved.absolute)) === step.commitHash;
	} catch {
		return false;
	}
}

/**
 * Doğrulama commit'inin `markdown` alanı gerçek atıflı belgeyi mi taşıyor,
 * yoksa yalnız kısa bir doğrulama notu mu? Eşik: draft uzunluğunun en az %60'ı.
 */
export function verificationCoversDraft(draftMarkdown, verificationMarkdown, minRatio = 0.6) {
	const draft = typeof draftMarkdown === "string" ? draftMarkdown.trim() : "";
	const verification = typeof verificationMarkdown === "string" ? verificationMarkdown.trim() : "";
	if (verification.length === 0) return false;
	if (draft.length === 0) return false;
	return verification.length >= Math.floor(draft.length * minRatio);
}

export async function submitStage(input) {
	const workspaceRoot = resolveWorkspaceRoot(input.workspace);
	const slug = input.slug;
	return withRunClaim(workspaceRoot, slug, (state, paths) => {
		const stage = input.stage;
		const attempt = input.attempt;
		if (!RUN_STAGES.includes(stage)) {
			throw new ResearchError("E_STAGE_INVALID", `Bilinmeyen aşama: ${String(stage)}`);
		}
		if (!Number.isInteger(attempt) || attempt < 1) {
			throw new ResearchError("E_ATTEMPT_INVALID", `Geçersiz attempt: ${String(attempt)}`);
		}
		const existing = stepFor(state, stage, attempt);
		if (!existing) {
			if (state.status === "completed") {
				throw new ResearchError(
					"E_STAGE_ORDER",
					`Koşu tamamlanmış (beklenen aşama: "${state.next}", etkin attempt: ${state.activeAttempt}); "${stage}" (attempt ${attempt}) commit edilemez.`,
				);
			}
			if (stage !== state.next) {
				throw new ResearchError(
					"E_STAGE_ORDER",
					`Sıradaki aşama "${state.next}" (etkin attempt: ${state.activeAttempt}); "${stage}" aşaması commit edilemez.`,
				);
			}
			if (attempt !== state.activeAttempt) {
				throw new ResearchError(
					"E_ATTEMPT_MISMATCH",
					`Etkin attempt ${state.activeAttempt} (beklenen aşama: "${state.next}"); attempt ${attempt} commit edilemez.`,
				);
			}
		}
		const expected = computeInputDigest(state, stage, attempt);
		if (expected !== input.inputDigest) {
			throw new ResearchError("E_INPUT_DIGEST_MISMATCH", `Aşama girdisi değişmiş: beklenen ${expected}, verilen ${String(input.inputDigest)}.`);
		}
		const proposal = resolveWorkspacePath({ workspaceRoot, target: input.proposalPath, label: "öneri", mustExist: true });
		let raw = stripBom(readFileSync(proposal.absolute, "utf8"));
		let parsed;
		try {
			parsed = JSON.parse(raw);
		} catch {
			throw new ResearchError("E_PROPOSAL_INVALID", `Aşama önerisi geçerli JSON değil: ${input.proposalPath}`);
		}
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			throw new ResearchError("E_PROPOSAL_INVALID", "Aşama önerisi bir nesne olmalı.");
		}
		if (parsed.schemaVersion !== RUN_SCHEMA_VERSION) {
			throw new ResearchError("E_PROPOSAL_INVALID", `Aşama önerisi sürümü desteklenmiyor: ${String(parsed.schemaVersion)}`);
		}
		if (parsed.stage !== stage || parsed.attempt !== attempt) {
			throw new ResearchError("E_PROPOSAL_INVALID", `Öneri stage/attempt uyuşmuyor: ${String(parsed.stage)}/${String(parsed.attempt)} ≠ ${stage}/${attempt}`);
		}
		// Verify `markdown` alanı bir yolsa içeriği commit anında dondur; yayın
		// sırasında dosyanın sonradan değişmesi doğrulanmış metni değiştirmesin.
		if (stage === "verify" && typeof parsed.markdown === "string") {
			const rawPath = parsed.markdown.trim();
			const normalizedPath = rawPath.replace(/\\/gu, "/");
			const isDocumentPath = /^(?:outputs|papers)\/[^\n]+\.md$/u.test(normalizedPath)
				|| (isAbsolute(rawPath) && rawPath.toLowerCase().endsWith(".md"));
			if (isDocumentPath) {
				const target = isAbsolute(rawPath) ? rawPath : normalizedPath;
				const document = resolveWorkspacePath({ workspaceRoot, target, label: "doğrulanmış belge", mustExist: true });
				parsed.markdown = stripBom(readFileSync(document.absolute, "utf8"));
				raw = JSON.stringify(parsed);
			}
		}
		if (stage === "evidence" && state.channelPolicy === 1) {
			const receipts = readChannelReceipts({ workspace: workspaceRoot, slug, runId: state.runId, since: state.createdAt });
			const summary = summarizeChannelReceipts(receipts);
			const successful = new Set(summary.channels);
			const errored = new Set(summary.erroredChannels);
			const blocked = new Set(summary.blockedChannels ?? []);
			const existing = Array.isArray(parsed.channelCoverage) ? parsed.channelCoverage : [];
			const byChannel = new Map(existing.filter((entry) => entry && typeof entry.channel === "string").map((entry) => [entry.channel, entry]));
			const buildCoverageEntry = (channel) => {
				const entry = byChannel.get(channel) ?? { channel };
				const isBlocked = blocked.has(channel) || entry.status === "blocked";
				const status = successful.has(channel)
					? "ok"
					: isBlocked
						? "blocked"
						: errored.has(channel)
							? "error"
							: "n/a";
				const needsReason = status === "n/a" || status === "blocked";
				const hasReason = typeof entry.reason === "string" && entry.reason.trim().length > 0;
				const fallbackReason = status === "blocked" ? "erişim engeli" : "makbuz yok";
				return {
					...entry,
					status,
					...(needsReason && !hasReason ? { reason: fallbackReason } : {}),
				};
			};
			const coverage = RESEARCH_CHANNELS.map(buildCoverageEntry);
			coverage.push(buildCoverageEntry("web_search"));
			for (const channel of EXTENDED_RESEARCH_CHANNELS) {
				if (successful.has(channel) || errored.has(channel) || blocked.has(channel) || byChannel.has(channel)) {
					coverage.push(buildCoverageEntry(channel));
				}
			}
			parsed.channelCoverage = coverage;
			raw = JSON.stringify(parsed);
			const checked = validateChannelCoverage(parsed.channelCoverage);
			if (!checked.ok) {
				throw new ResearchError("E_CHANNEL_COVERAGE", `Kanıt commit'i için kanal kapsamı yetersiz:\n- ${checked.problems.join("\n- ")}`);
			}
		}
		if (stage === "evidence") {
			const systematic = validateSystematicEvidenceProposal(parsed, state);
			let mutated = false;
			if (!parsed.prisma && systematic.prisma) {
				parsed.prisma = systematic.prisma;
				mutated = true;
			}
			if (systematic.profileWarnings.length > 0) {
				parsed.profileWarnings = systematic.profileWarnings;
				mutated = true;
			}
			if (mutated) raw = JSON.stringify(parsed);
		}
		if (stage === "verify" && state.channelPolicy === 1 && parsed.status !== "BLOCKED") {
			if (typeof parsed.claimsValidated !== "string" || parsed.claimsValidated.trim().length === 0) {
				throw new ResearchError("E_EVIDENCE_VALIDATION_MISSING", "Verify commit'i `claimsValidated` doğrulama artefaktına bağlanmalı; önce `kaynak_hazirla` → `kanit_paketi_kur` çalıştırın.");
			}
		}
		if (stage === "verify") {
			const draftStep = stepFor(state, "draft", attempt);
			if (draftStep?.commitHash) {
				const rawDigest = parsed.candidateDigest;
				const missingDigest = rawDigest === undefined || rawDigest === null || (typeof rawDigest === "string" && rawDigest.trim().length === 0);
				if (missingDigest) {
					parsed.candidateDigest = draftStep.commitHash;
					raw = JSON.stringify(parsed);
				} else {
					const provided = typeof rawDigest === "string" ? rawDigest.trim() : String(rawDigest);
					if (provided !== draftStep.commitHash) {
						throw new ResearchError("E_VERIFICATION_STALE", `Verify candidateDigest (${provided}) güncel draft-a${attempt} commit özetiyle (${draftStep.commitHash}) uyuşmuyor; beklenen değeri kullanın veya otomatik bağlanması için boş bırakın.`);
					}
					if (parsed.candidateDigest !== provided) { parsed.candidateDigest = provided; raw = JSON.stringify(parsed); }
				}
			}
			const draft = draftStep ?? lastStepFor(state, "draft");
			const draftDocument = draft ? readDraftDocument(workspaceRoot, draft.commitPath) : undefined;
			const verifyDocument = typeof parsed.markdown === "string" ? parsed.markdown.trim() : "";
			if (draftDocument && draftDocument.trim().length > 0 && !verificationCoversDraft(draftDocument, verifyDocument)) {
				throw new ResearchError("E_VERIFICATION_INCOMPLETE", `Doğrulama commit'i tam atıflı belgeyi taşımıyor: markdown ${verifyDocument.length}, draft ${draftDocument.trim().length} (eşik: %60). Tam belgeyi veya belge yolunu yazın.`);
			}
		}
		if (state.workflow === "literatur" && (stage === "draft" || stage === "verify" || stage === "review")) {
			const draftStep = stepFor(state, "draft", attempt) ?? lastStepFor(state, "draft");
			const draftPayload = stage === "verify" ? readCommitPayload(workspaceRoot, draftStep?.commitPath) : undefined;
			const synthesisToCheck = parsed.synthesis !== undefined ? parsed.synthesis : stage === "verify" ? draftPayload?.synthesis : undefined;
			if (stage === "verify" && (synthesisToCheck === undefined || synthesisToCheck === null)) {
				throw new ResearchError("E_SYNTHESIS_REQUIRED", "Literatür iş akışında doğrulama (verify) aşamasına kadar yapılandırılmış `synthesis` nesnesi zorunludur. `katip_arastirma(islem: \"rapor_uret\")` ile sentez üretin veya draft/verify önerisine geçerli `synthesis` ekleyin.");
			}
			if (synthesisToCheck !== undefined && synthesisToCheck !== null) {
				const evidencePayload = readCommitPayload(workspaceRoot, lastStepFor(state, "evidence")?.commitPath);
				const validatedPayload = stage === "verify" && typeof parsed.claimsValidated === "string" ? readCommitPayload(workspaceRoot, parsed.claimsValidated) : undefined;
				const bundleClaims = validatedPayload?.bundle?.claims ?? evidencePayload?.bundle?.claims;
				const claimIds = Array.isArray(bundleClaims) ? bundleClaims.map((claim) => claim?.id).filter((id) => typeof id === "string" && id.length > 0) : undefined;
				const checked = validateResearchSynthesis(synthesisToCheck, claimIds && claimIds.length > 0 ? { claimIds } : {});
				if (!checked.ok) throw new ResearchError("E_SYNTHESIS_INVALID", `Literatür sentezi (${stage}) şema denetiminden geçemedi:\n${checked.feedback}`);
			}
		}
		if (stage === "review" && parsed.review && typeof parsed.review === "object" && !Array.isArray(parsed.review) && typeof parsed.review.candidateDigest === "string" && parsed.review.candidateDigest.trim().length > 0) {
			const commitDigest = typeof parsed.candidateDigest === "string" ? parsed.candidateDigest.trim() : "";
			if (!commitDigest || parsed.review.candidateDigest.trim() !== commitDigest) {
				throw new ResearchError("E_REVIEW_STALE", `İnceleme nesnesindeki candidateDigest (${parsed.review.candidateDigest}) review commit'inin candidateDigest değeriyle (${commitDigest || "yok"}) uyuşmuyor; güncel taslak için inceleme_kaydet çalıştırın.`);
			}
		}
		const proposalHash = sha256(raw);
		if (existing && existing.commitHash !== proposalHash) {
			throw new ResearchError("E_STEP_CONFLICT", `"${existing.id}" farklı bir öneriyle commit edilmiş; committed veri düzenlenemez.`);
		}
		ensureDir(paths.commitsDirectory);
		const commitName = `${slug}-${stage}-a${attempt}-${proposalHash.slice(7, 19)}.json`;
		const commitPath = join(paths.commitsDirectory, commitName);
		if (!existsSync(commitPath)) writeFileAtomicSync(commitPath, raw);
		if (existing) return state;
		const step = {
			id: `${stage}-a${attempt}`,
			stage,
			attempt,
			proposalPath: proposal.relative,
			commitPath: toWorkspaceRelative(workspaceRoot, commitPath),
			commitHash: proposalHash,
			inputDigest: expected,
			committedAt: new Date().toISOString(),
		};
		state.steps = [...state.steps, step];
		state.completed = [...state.completed, step.id];
		state.artifacts = { ...state.artifacts, [stage]: step.commitPath };
		const index = RUN_STAGES.indexOf(stage);
		const next = RUN_STAGES[Math.min(index + 1, RUN_STAGES.length - 1)];
		state.stage = next;
		state.next = next;
		if (next === "done") state.status = "active";
		return state;
	});
}

export function resumeRun(input) {
	const workspaceRoot = resolveWorkspaceRoot(input.workspace);
	const state = readRun(workspaceRoot, input.slug);
	const problems = [];
	for (const step of state.steps) {
		if (!artifactMatches(workspaceRoot, step)) problems.push(`${step.id}: commit artefaktı eksik veya hash değişmiş (${step.commitPath})`);
	}
	for (const entry of Object.entries(state.artifacts)) {
		if (!existsSync(join(workspaceRoot, entry[1]))) problems.push(`artifacts.${entry[0]} kayıp: ${entry[1]}`);
	}
	if (problems.length > 0) {
		throw new ResearchError("E_RUN_ARTIFACT_MISMATCH", `Koşu "${state.slug}" devam ettirilemez:\n- ${problems.join("\n- ")}`);
	}
	if (state.status === "completed") {
		return { state, stage: "done", stageIndex: RUN_STAGES.indexOf("done"), attempt: state.activeAttempt, completed: state.completed, finished: true };
	}
	return {
		state,
		stage: state.next,
		stageIndex: RUN_STAGES.indexOf(state.next),
		attempt: state.activeAttempt,
		completed: state.completed,
		finished: false,
	};
}

export async function reviseCandidate(input) {
	const workspaceRoot = resolveWorkspaceRoot(input.workspace);
	return withRunClaim(workspaceRoot, input.slug, (state) => {
		const currentReview = stepFor(state, "review", state.activeAttempt);
		const currentVerify = stepFor(state, "verify", state.activeAttempt);
		const canReviseFromVerify = !currentReview && Boolean(currentVerify) && state.next === "review";
		let anchorStep = currentReview;
		let fromStage = "review";
		if (canReviseFromVerify) {
			const supplied =
				(typeof input.verifyDigest === "string" && input.verifyDigest.trim().length > 0 ? input.verifyDigest.trim() : "")
				|| (typeof input.reviewDigest === "string" && input.reviewDigest.trim().length > 0 ? input.reviewDigest.trim() : "");
			if (supplied.length > 0 && supplied !== currentVerify.commitHash) {
				throw new ResearchError("E_REVIEW_DIGEST_MISMATCH", "Verilen özet (verifyDigest/reviewDigest) commit edilmiş verify kaydıyla eşleşmiyor.");
			}
			anchorStep = currentVerify;
			fromStage = "verify";
		} else {
			anchorStep = currentReview ?? lastStepFor(state, "review");
			if (!anchorStep) {
				throw new ResearchError("E_REVIEW_MISSING", "Düzeltme için commit edilmiş bir review veya verify adımı yok.");
			}
			if (typeof input.reviewDigest !== "string" || input.reviewDigest !== anchorStep.commitHash) {
				throw new ResearchError("E_REVIEW_DIGEST_MISMATCH", "Verilen reviewDigest commit edilmiş review kaydıyla eşleşmiyor.");
			}
		}
		const reason = typeof input.reason === "string" ? input.reason.trim() : "";
		if (reason.length === 0) {
			throw new ResearchError("E_REASON_MISSING", "Düzeltme gerekçesi boş olamaz.");
		}
		const attempts = state.steps.filter((step) => step.stage === "draft").map((step) => step.attempt);
		const nextAttempt = Math.max(state.activeAttempt, ...attempts, 0) + 1;
		state.activeAttempt = nextAttempt;
		state.stage = "draft";
		state.next = "draft";
		state.status = "active";
		state.pendingPublication = null;
		state.revisions = [
			...state.revisions,
			{
				fromAttempt: anchorStep.attempt,
				toAttempt: nextAttempt,
				...(fromStage === "verify" ? { fromStage: "verify", verifyDigest: anchorStep.commitHash } : {}),
				reviewDigest: anchorStep.commitHash,
				reason,
				at: new Date().toISOString(),
			},
		];
		return state;
	});
}

function readCommitPayload(workspaceRoot, commitPath) {
	if (!commitPath) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(join(workspaceRoot, commitPath), "utf8"));
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

// Etkin attempt için hangi aşamanın sırada olduğunu commit manifestinden türetir.
function readDraftDocument(workspaceRoot, commitPath) {
	const payload = readCommitPayload(workspaceRoot, commitPath);
	if (!payload) return undefined;
	try {
		const direct = typeof payload?.markdown === "string" ? payload.markdown : undefined;
		const rawPath = typeof payload?.markdownPath === "string"
			? payload.markdownPath
			: typeof payload?.draftPath === "string" ? payload.draftPath : direct;
		if (typeof rawPath !== "string" || rawPath.trim().length === 0) return direct;
		const normalized = rawPath.trim().replace(/\\/gu, "/");
		const isPath = /^(?:outputs|papers)\/[^\n]+\.md$/u.test(normalized) || (isAbsolute(rawPath.trim()) && rawPath.trim().toLowerCase().endsWith(".md"));
		if (!isPath) return direct;
		const target = isAbsolute(rawPath.trim()) ? rawPath.trim() : join(workspaceRoot, normalized);
		return stripBom(readFileSync(target, "utf8"));
	} catch {
		return undefined;
	}
}

function deriveNextStage(state) {
	if (state.published && state.status === "completed") return "done";
	for (const stage of RUN_STAGES) {
		if (stage === "done") continue;
		const versionScoped = stage === "draft" || stage === "verify" || stage === "review" || stage === "publish";
		const committed = state.steps.some((step) => step.stage === stage && (!versionScoped || step.attempt === state.activeAttempt));
		if (!committed) return stage;
	}
	return "done";
}

export function checkRun(input) {
	const workspaceRoot = resolveWorkspaceRoot(input.workspace);
	const problems = [];
	let state;
	try {
		state = readRun(workspaceRoot, input.slug);
	} catch (error) {
		if (error instanceof ResearchError) {
			return { ok: false, slug: input.slug, problems: [`${error.code}: ${error.message}`], state: null };
		}
		throw error;
	}
	for (const step of state.steps) {
		if (!artifactMatches(workspaceRoot, step)) problems.push(`${step.id}: commit artefaktı eksik veya hash değişmiş`);
	}
	for (const [stage, path] of Object.entries(state.artifacts)) {
		if (!existsSync(join(workspaceRoot, path))) problems.push(`artifacts.${stage} kayıp: ${path}`);
	}
	const derivedNext = deriveNextStage(state);
	if (derivedNext !== state.next) {
		problems.push(`Sıradaki aşama "${state.next}" ama commit manifestine göre "${derivedNext}".`);
	}
	if (state.steps.some((step) => step.stage === "publish") && !state.published) {
		problems.push("publish adımı commit edilmiş ama yayın manifesti yok; yayın tamamlanmamış.");
	}
	return { ok: problems.length === 0, slug: state.slug, problems, state };
}

export function runStatus(input) {
	const workspaceRoot = resolveWorkspaceRoot(input.workspace);
	const state = readRun(workspaceRoot, input.slug);
	const paths = runPaths(workspaceRoot, state.slug);
	return {
		slug: state.slug,
		runId: state.runId,
		workflow: state.workflow,
		mode: state.mode,
		topic: state.topic,
		status: state.status,
		stage: state.stage,
		next: state.next,
		activeAttempt: state.activeAttempt,
		revision: state.revision,
		completed: state.completed,
		artifacts: state.artifacts,
		published: state.published,
		pendingPublication: state.pendingPublication,
		pendingLaunch: state.pendingLaunch,
		paths: {
			state: toWorkspaceRelative(workspaceRoot, paths.statePath),
			plan: toWorkspaceRelative(workspaceRoot, paths.planPath),
			final: toWorkspaceRelative(workspaceRoot, paths.finalPath),
			provenance: toWorkspaceRelative(workspaceRoot, paths.provenancePath),
			verification: toWorkspaceRelative(workspaceRoot, paths.verificationPath),
			commits: toWorkspaceRelative(workspaceRoot, paths.commitsDirectory),
		},
	};
}

export function updateRunMetadata(input, mutate) {
	const workspaceRoot = resolveWorkspaceRoot(input.workspace);
	return withRunClaim(workspaceRoot, input.slug, (state) => {
		mutate(state);
		return state;
	});
}

export { acquireClaim };
