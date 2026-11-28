// Sistemli literatür incelemesi (`/literatur kip:sistemli`) yapısal kapıları.
//
// Motor yalnız kayıt tamlığı, PRISMA aritmetiği ve alan bağlantılarını denetler;
// bilimsel yargı ve kesinlik hükümleri ajan değerlendirmesidir.
import {
	checkProfileCompleteness,
	computePrisma,
	getProfile,
	validateChecklist,
	validateGradeRow,
	validateProtocolChange,
	validateQualityAssessment,
} from "./profiles.mjs";
import { ResearchError } from "./workspace.mjs";

/** Koşu `/literatur kip:sistemli` mi? */
export function isSystematicLiteratur(state) {
	return state?.workflow === "literatur" && state?.mode === "sistemli";
}

/** Koşunun etkin profil kimliğini döndürür. */
export function profileIdForState(state) {
	if (!state) return null;
	if (state.workflow === "derinarastir") return "derinarastir";
	if (state.workflow === "literatur") return state.mode ?? "konu";
	return null;
}

function isPlainObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasValidPrismaCounts(counts) {
	if (!isPlainObject(counts)) return false;
	const { identified, included_studies: includedStudies } = counts;
	return (
		typeof identified === "number"
		&& Number.isFinite(identified)
		&& identified >= 1
		&& typeof includedStudies === "number"
		&& Number.isFinite(includedStudies)
		&& includedStudies >= 0
		&& includedStudies <= identified
	);
}

/**
 * Kanıt nesnesinden geçerli PRISMA verisini çözer.
 * `prisma` (counts veya `{ counts, problems }`) ya da `screeningRecords` (`computePrisma`) kabul edilir.
 */
export function resolveSystematicPrisma(evidence) {
	if (!isPlainObject(evidence)) return { ok: false, prisma: null, problems: ["Kanıt nesnesi eksik."] };
	if (evidence.prisma !== undefined && evidence.prisma !== null) {
		if (!isPlainObject(evidence.prisma)) return { ok: false, prisma: null, problems: ["prisma bir nesne olmalıdır."] };
		const problems = Array.isArray(evidence.prisma.problems) ? evidence.prisma.problems.filter(Boolean) : [];
		const counts = isPlainObject(evidence.prisma.counts) ? evidence.prisma.counts : evidence.prisma;
		if (problems.length > 0) return { ok: false, prisma: null, problems: problems.map(String) };
		if (!hasValidPrismaCounts(counts)) {
			return { ok: false, prisma: null, problems: ["prisma geçerli sayısal identified (>= 1) ve included_studies (>= 0) alanları içermelidir."] };
		}
		return { ok: true, prisma: evidence.prisma, problems: [] };
	}
	if (isPlainObject(evidence.screeningRecords)) {
		const computed = computePrisma(evidence.screeningRecords);
		if (computed.problems.length > 0) return { ok: false, prisma: null, problems: computed.problems };
		if (!hasValidPrismaCounts(computed.counts)) {
			return { ok: false, prisma: null, problems: ["screeningRecords geçerli PRISMA sayıları (identified >= 1, included_studies >= 0) üretmedi."] };
		}
		return { ok: true, prisma: computed, problems: [] };
	}
	return { ok: false, prisma: null, problems: ["PRISMA verisi eksik: geçerli `prisma` veya `screeningRecords` alanı zorunludur."] };
}

function validateEntries(list, { field, code, required, emptyMessage, invalidHeader, validator }) {
	if (!Array.isArray(list) || list.length === 0) {
		if (!required) return;
		throw new ResearchError(code, emptyMessage);
	}
	const problems = [];
	for (const [index, entry] of list.entries()) {
		if (!isPlainObject(entry)) {
			problems.push(`${field}[${index}]: nesne olmalıdır.`);
			continue;
		}
		const checked = validator(entry);
		if (!checked.ok) {
			for (const problem of checked.problems) problems.push(`${field}[${index}]: ${problem}`);
		}
	}
	if (problems.length > 0) throw new ResearchError(code, `${invalidHeader}:\n- ${problems.join("\n- ")}`);
}

function validateChecklistList(checklists, { required, requiredStandards = [], artifactPaths }) {
	const warnings = [];
	if (!Array.isArray(checklists) || checklists.length === 0) {
		if (!required) return warnings;
		throw new ResearchError(
			"E_SYSTEMATIC_CHECKLIST_INVALID",
			"Sistemli inceleme kanıt önerisi en az bir PRISMA2020 maddesi içeren `checklists` dizisi taşımalıdır.",
		);
	}
	const problems = [];
	const seenStandards = new Set();
	const validateInput = Array.isArray(artifactPaths) ? { artifactPaths } : {};
	for (const [index, record] of checklists.entries()) {
		if (!isPlainObject(record)) {
			problems.push(`checklists[${index}]: nesne olmalıdır.`);
			continue;
		}
		if (typeof record.standard === "string") seenStandards.add(record.standard);
		const checked = validateChecklist(record, validateInput);
		if (!checked.ok) {
			for (const problem of checked.problems) problems.push(`checklists[${index}]: ${problem}`);
		}
	}
	if (required && !seenStandards.has("PRISMA2020")) {
		problems.push("Sistemli inceleme en az bir PRISMA2020 kontrol listesi kaydı içermelidir.");
	}
	for (const std of requiredStandards) {
		if (std === "PRISMA2020" || seenStandards.has(std)) continue;
		warnings.push(`Profil ek kontrol listesi kaydı öneriyor/bekliyor: ${std} eksik.`);
	}
	if (problems.length > 0) {
		throw new ResearchError("E_SYSTEMATIC_CHECKLIST_INVALID", `Kontrol listesi kaydı geçersiz:\n- ${problems.join("\n- ")}`);
	}
	return warnings;
}

function validateProtocolChangesList(protocolChanges, systematic) {
	const warnings = [];
	if (!Array.isArray(protocolChanges) || protocolChanges.length === 0) return warnings;
	const problems = [];
	for (const [index, change] of protocolChanges.entries()) {
		if (!isPlainObject(change)) {
			problems.push(`protocolChanges[${index}]: nesne olmalıdır.`);
			continue;
		}
		const checked = validateProtocolChange(change);
		if (!checked.ok) {
			for (const problem of checked.problems) problems.push(`protocolChanges[${index}]: ${problem}`);
		}
	}
	if (problems.length > 0) {
		if (systematic) {
			throw new ResearchError("E_PROTOCOL_CHANGE_INVALID", `Protokol değişikliği kaydı geçersiz:\n- ${problems.join("\n- ")}`);
		}
		warnings.push(...problems);
	}
	return warnings;
}

function evaluateProfileCompleteness(parsed, state, { enforceProfileCompleteness = false } = {}) {
	const profileId = profileIdForState(state);
	if (!profileId) return [];
	const explicit = isPlainObject(parsed.profileCheck) ? parsed.profileCheck : null;
	const derivedFamilies = Array.isArray(parsed.channelCoverage)
		? parsed.channelCoverage.filter((entry) => entry && entry.status === "ok" && typeof entry.channel === "string").map((entry) => entry.channel)
		: [];
	const input = {
		profile: profileId,
		indexFamilies: explicit?.indexFamilies ?? parsed.indexFamilies ?? derivedFamilies,
		requestedSource: explicit?.requestedSource ?? parsed.requestedSource,
		actualSource: explicit?.actualSource ?? parsed.actualSource,
		decisionPopulation: explicit?.decisionPopulation ?? parsed.decisionPopulation,
		secondPassAssessorIds: explicit?.secondPassAssessorIds ?? parsed.secondPassAssessorIds,
		secondPassSawPrimaryDecisions: explicit?.secondPassSawPrimaryDecisions ?? parsed.secondPassSawPrimaryDecisions,
		protocolArtifactRef: explicit?.protocolArtifactRef ?? parsed.protocolArtifactRef,
		previousOutputDigest: explicit?.previousOutputDigest ?? parsed.previousOutputDigest,
		traces: explicit?.traces ?? parsed.traces,
	};
	const checked = checkProfileCompleteness(input);
	const systematic = isSystematicLiteratur(state);
	if (!checked.ok && systematic && (Boolean(explicit) || enforceProfileCompleteness)) {
		throw new ResearchError("E_PROFILE_COMPLETENESS", `Profil tamlığı sağlanmadı (${profileId}):\n- ${checked.problems.join("\n- ")}`);
	}
	return [...checked.problems, ...checked.notes];
}

/**
 * Kanıt (evidence) aşaması önerisini denetler.
 * - `/literatur kip:sistemli`: PRISMA, kalite, GRADE ve PRISMA2020 zorunlu;
 *   ek profil gereksinimleri (`PRISMA-S`, protokol tamlığı) uyarı veya kapı üretir.
 * - Diğer kipler/iş akışları: kalite, GRADE ve kontrol listeleri yalnız açıkça verildiyse denetlenir;
 *   profil tamlığı ve protokol değişiklikleri bloklamayan `profileWarnings` üretir.
 */
export function validateSystematicEvidenceProposal(parsed, state, options = {}) {
	const systematic = isSystematicLiteratur(state);
	if (!isPlainObject(parsed)) {
		if (systematic) throw new ResearchError("E_SYSTEMATIC_PRISMA_MISSING", "Sistemli inceleme kanıt önerisi bir nesne olmalıdır.");
		return { ok: true, prisma: null, profileWarnings: [] };
	}
	let resolvedPrisma = null;
	if (systematic) {
		const prismaCheck = resolveSystematicPrisma(parsed);
		if (!prismaCheck.ok) {
			throw new ResearchError("E_SYSTEMATIC_PRISMA_MISSING", `Sistemli inceleme için geçerli PRISMA verisi zorunludur:\n- ${prismaCheck.problems.join("\n- ")}`);
		}
		resolvedPrisma = prismaCheck.prisma;
	}
	validateEntries(parsed.quality, {
		field: "quality",
		code: "E_SYSTEMATIC_QUALITY_INVALID",
		required: systematic,
		emptyMessage: "Sistemli inceleme kanıt önerisi en az bir geçerli kalite değerlendirmesi (`quality`, ör. RoB2/ROBINS-I/AMSTAR2/JBI/PROBAST) içermelidir.",
		invalidHeader: "Kalite değerlendirmesi geçersiz",
		validator: validateQualityAssessment,
	});
	validateEntries(parsed.grade, {
		field: "grade",
		code: "E_SYSTEMATIC_GRADE_INVALID",
		required: systematic,
		emptyMessage: "Sistemli inceleme kanıt önerisi en az bir geçerli GRADE satırı (`grade`) içermelidir.",
		invalidHeader: "GRADE değerlendirmesi geçersiz",
		validator: validateGradeRow,
	});
	const profileId = profileIdForState(state);
	const requiredStandards = profileId ? (getProfile(profileId).requiresChecklists ?? []) : [];
	const artifactPaths = options.artifactPaths ?? (Array.isArray(parsed.artifactPaths) ? parsed.artifactPaths : undefined);
	const checklistWarnings = validateChecklistList(parsed.checklists, {
		required: systematic,
		requiredStandards,
		artifactPaths,
	});
	const protocolWarnings = validateProtocolChangesList(parsed.protocolChanges, systematic);
	const completenessWarnings = evaluateProfileCompleteness(parsed, state, options);
	const profileWarnings = [...checklistWarnings, ...protocolWarnings, ...completenessWarnings];
	return { ok: true, prisma: resolvedPrisma, profileWarnings };
}

/** Yayın öncesi sistemli inceleme kapısını denetler. */
export function assertSystematicPublicationReady({ state, evidence, sources, artifactPaths, enforceProfileCompleteness }) {
	if (!isSystematicLiteratur(state)) {
		const checked = isPlainObject(evidence)
			? validateSystematicEvidenceProposal(evidence, state, { artifactPaths })
			: { profileWarnings: [] };
		return { ok: true, prisma: evidence?.prisma ?? null, profileWarnings: checked.profileWarnings };
	}
	if (!isPlainObject(evidence)) {
		throw new ResearchError("E_SYSTEMATIC_GATE_FAILED", "Sistemli inceleme yayını için commit edilmiş kanıt kaydı zorunludur.");
	}
	const checked = validateSystematicEvidenceProposal(evidence, state, { artifactPaths, enforceProfileCompleteness });
	if (!Array.isArray(sources) || sources.length === 0) {
		throw new ResearchError("E_SYSTEMATIC_GATE_FAILED", "Sistemli inceleme yayını için en az bir kaynak (`sources`) zorunludur.");
	}
	return { ok: true, prisma: checked.prisma, profileWarnings: checked.profileWarnings };
}
