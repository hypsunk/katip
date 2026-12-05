// Literatür profilleri, PRISMA aritmetiği ve raporlama standartlarının yapısal
// denetimi. Motor yalnız kayıt/bağlantı/tamlık kontrolü yapar; kalite ve
// kesinlik hükümleri ajan değerlendirmesidir.
import { strongIdentityKey } from "./identity.mjs";
import { ResearchError, sha256 } from "./workspace.mjs";

export const PROFILE_VERSION = 1;

const BASE = {
	version: PROFILE_VERSION,
	requiresGrade: false,
	requiresQuality: false,
	requiresChecklists: [],
	requiresProtocol: false,
	requiresSearchLog: true,
	statement: "",
};

export const PROFILES = {
	derinarastir: {
		...BASE,
		id: "derinarastir",
		kind: "deep",
		label: "Derin araştırma",
		minIndexFamilies: 2,
		pilotSamples: null,
		doubleScreening: "optional",
		secondAssessorFraction: 0,
		statement: "Derin araştırma tek bir sistematik inceleme protokolü değildir; PRISMA akışı zorunlu değildir.",
	},
	konu: {
		...BASE,
		id: "konu",
		kind: "literatur",
		label: "Konu taraması (kar topu)",
		minIndexFamilies: 2,
		pilotSamples: null,
		doubleScreening: "optional",
		secondAssessorFraction: 0,
		requiresTrace: ["snowball", "saturation"],
		statement: "Kar topu ilerlemesi ve doyma izleri kaydedilmelidir; tam PRISMA akışı zorunlu değildir.",
	},
	hizli: {
		...BASE,
		id: "hizli",
		kind: "literatur",
		label: "Hızlı tarama",
		minIndexFamilies: 2,
		pilotSamples: [2, 3],
		doubleScreening: "sample",
		secondAssessorFraction: 0.2,
		statement: "Hızlı tarama 2-3 dizin ailesi ve örnek ikinci değerlendirme ile sınırlıdır; insan plan dosyası istemez.",
	},
	kapsam: {
		...BASE,
		id: "kapsam",
		kind: "literatur",
		label: "Kapsam incelemesi",
		minIndexFamilies: 3,
		pilotSamples: [6, 8],
		doubleScreening: "sample",
		secondAssessorFraction: 0.2,
		requiresPcc: true,
		requiresCharting: true,
		statement: "Kapsam incelemesi PCC çerçevesi ve çizelge ister; etkililik veya kalite sıralaması üretmez.",
	},
	sistemli: {
		...BASE,
		id: "sistemli",
		kind: "literatur",
		label: "Sistemli inceleme",
		minIndexFamilies: 4,
		pilotSamples: [6, 8],
		doubleScreening: "full-text-sample",
		secondAssessorFraction: 0.2,
		requiresProtocol: true,
		requiresGrade: true,
		requiresQuality: true,
		requiresChecklists: ["PRISMA2020", "PRISMA-S"],
		statement: "Sistemli inceleme en az 4 gözlenen dizin ailesi, iki tarama geçişi ve tam metin kararlarında ikinci değerlendirme ister.",
	},
	kulliyat: {
		...BASE,
		id: "kulliyat",
		kind: "literatur",
		label: "Külliyat haritalama",
		minIndexFamilies: 3,
		pilotSamples: [6, 8],
		doubleScreening: "sample",
		secondAssessorFraction: 0.2,
		requiresIdentityEvidence: true,
		requiresPublicationLog: true,
		statement: "Külliyat haritalaması kimlik kanıtı ve yayın günlüğü bağlantısı ister.",
	},
	guncelle: {
		...BASE,
		id: "guncelle",
		kind: "literatur",
		label: "Güncelleme taraması",
		minIndexFamilies: 2,
		pilotSamples: [2, 3],
		doubleScreening: "sample",
		secondAssessorFraction: 0.2,
		requiresPreviousOutput: true,
		statement: "Güncelleme önceki çıktı/kaynak kökeni hash'ini, kesim tarihini ve deltayı kaydeder.",
	},
};

export const PROFILE_IDS = Object.keys(PROFILES);
export const LITERATUR_PROFILE_IDS = PROFILE_IDS.filter((id) => id !== "derinarastir");

export function getProfile(id) {
	const profile = PROFILES[id];
	if (!profile) throw new ResearchError("E_PROFILE_UNKNOWN", `Bilinmeyen literatür profili: ${String(id)}`);
	return profile;
}

/** İkinci değerlendirme örneklem sayısı: ceil(fraction * N). */
export function secondAssessorSampleSize(profileId, population) {
	const profile = getProfile(profileId);
	if (!Number.isFinite(population) || population <= 0) return 0;
	return Math.ceil(profile.secondAssessorFraction * population);
}

export const SCREENING_REASONS = ["E1", "E2", "E3", "E4", "E5", "E6", "E7", "E8", "E9", "E10", "E11", "E12", "E13", "E14"];

function numeric(value) {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function uniqueKeys(acquisitions) {
	const keys = new Set();
	const unkeyed = [];
	for (const record of acquisitions) {
		const key = strongIdentityKey(record) ?? (typeof record.id === "string" ? `record:${record.id}` : undefined);
		if (!key) {
			unkeyed.push(record);
			continue;
		}
		keys.add(key);
	}
	return { identified: keys.size + unkeyed.length, keys, unkeyed };
}

/**
 * PRISMA akışı: ham gözlemler + çözülmüş kararlar. Birleştirme (merge) çıktısı
 * girdi sayılmaz; identified/duplicate bağımsız dizin kapsamından gelir.
 */
export function computePrisma(input) {
	const acquisitions = Array.isArray(input.acquisitions) ? input.acquisitions : [];
	const decisions = Array.isArray(input.decisions) ? input.decisions : [];
	const reports = Array.isArray(input.reports) ? input.reports : [];
	const problems = [];

	const { identified } = uniqueKeys(acquisitions);
	const duplicates = acquisitions.length - identified;
	const screened = identified;

	const titleDecisions = decisions.filter((decision) => decision.stage === "title_abstract" && decision.resolution === "resolved");
	const excludedTitleAbstract = titleDecisions.filter((decision) => decision.decision === "exclude").length;
	const reportsSought = screened - excludedTitleAbstract;

	const fullTextDecisions = decisions.filter((decision) => decision.stage === "full_text" && decision.resolution === "resolved");
	const notRetrieved = fullTextDecisions.filter((decision) => decision.primaryReason === "E9").length;
	const assessedFulltext = fullTextDecisions.filter((decision) => decision.primaryReason !== "E9").length;
	const excludedByReason = {};
	let includedReports = 0;
	const notRetrievedReports = new Set();
	const excludedFullTextReports = new Set();
	for (const decision of fullTextDecisions) {
		if (decision.primaryReason === "E9") {
			if (notRetrievedReports.has(decision.reportId)) {
				problems.push(`E9 aynı rapor için iki kez sayıldı: ${decision.reportId}`);
			}
			notRetrievedReports.add(decision.reportId);
			continue;
		}
		if (decision.decision === "exclude") {
			if (!decision.primaryReason) {
				problems.push(`Tam metin dışlaması gerekçesiz: ${decision.reportId}`);
				continue;
			}
			if (excludedFullTextReports.has(decision.reportId)) {
				problems.push(`Tam metin dışlaması aynı rapor için iki kez sayıldı: ${decision.reportId}`);
			}
			excludedFullTextReports.add(decision.reportId);
			excludedByReason[decision.primaryReason] = (excludedByReason[decision.primaryReason] ?? 0) + 1;
			continue;
		}
		includedReports += 1;
	}

	// Aynı karar hem "awaiting" hem "çözülmemiş" sayılmaz: rapor+aşama başına tek kez.
	const residualKeys = new Set();
	for (const decision of decisions) {
		if (decision.decision === "awaiting_classification" || decision.resolution !== "resolved") {
			residualKeys.add(`${decision.stage}:${decision.reportId}`);
		}
	}
	const residual = residualKeys.size;
	const pendingRetrieval = Math.max(0, reportsSought - notRetrieved - assessedFulltext - residual);

	const includedReportIds = new Set(
		fullTextDecisions
			.filter((decision) => decision.decision === "include" && decision.primaryReason !== "E9")
			.map((decision) => decision.reportId),
	);
	const reportById = new Map();
	for (let i = 0; i < reports.length; i += 1) {
		const item = reports[i];
		if (!reportById.has(item.id)) reportById.set(item.id, item);
	}
	const studies = new Set();
	let missingStudy = false;
	for (const reportId of includedReportIds) {
		const report = reportById.get(reportId);
		if (!report || typeof report.studyId !== "string" || report.studyId.length === 0) {
			missingStudy = true;
			continue;
		}
		studies.add(report.studyId);
	}

	const counts = {
		identified,
		duplicates,
		screened,
		excluded_title_abstract: excludedTitleAbstract,
		reports_sought: reportsSought,
		not_retrieved: notRetrieved,
		assessed_fulltext: assessedFulltext,
		excluded_fulltext_by_reason: excludedByReason,
		excluded_fulltext: Object.values(excludedByReason).reduce((total, value) => total + value, 0),
		included_reports: includedReports,
		included_studies: missingStudy ? null : studies.size,
		awaiting: residual,
		pending_retrieval: pendingRetrieval,
	};

	if (identified !== screened) problems.push("identified ≠ screened");
	if (screened !== excludedTitleAbstract + reportsSought) {
		problems.push(`screened ≠ excluded_title_abstract + reports_sought (${screened} ≠ ${excludedTitleAbstract + reportsSought})`);
	}
	if (reportsSought !== notRetrieved + assessedFulltext + pendingRetrieval + residual) {
		problems.push(`reports_sought ≠ not_retrieved + assessed_fulltext + pending_retrieval + residual (${reportsSought} ≠ ${notRetrieved + assessedFulltext + pendingRetrieval + residual})`);
	}
	if (assessedFulltext !== counts.excluded_fulltext + includedReports) {
		problems.push(`assessed_fulltext ≠ excluded_fulltext + included_reports (${assessedFulltext} ≠ ${counts.excluded_fulltext + includedReports})`);
	}
	if (duplicates < 0) problems.push("duplicates negatif; birleştirme çıktısı identified sayısına karışmış olabilir");
	if (missingStudy) problems.push("included_studies bilinmiyor: bazı dahil raporların studyId bağı yok");

	return { counts, problems };
}

/** Gözlemleri güçlü kimlikle tekilleştirir; bağımsız dizin kapsamını kaydeder. */
export function dedupeObservations(observations) {
	const byKey = new Map();
	const unkeyed = [];
	for (const observation of observations) {
		const key = strongIdentityKey(observation);
		if (!key) {
			unkeyed.push(observation);
			continue;
		}
		const existing = byKey.get(key);
		if (!existing) {
			byKey.set(key, { key, records: [observation], platforms: new Set([observation.platform].filter(Boolean)) });
			continue;
		}
		existing.records.push(observation);
		if (observation.platform) existing.platforms.add(observation.platform);
	}
	return {
		unique: [...byKey.values()].map((entry) => ({ key: entry.key, record: entry.records[0], platforms: [...entry.platforms] })),
		unkeyed,
		duplicates: observations.length - byKey.size - unkeyed.length,
	};
}

/** Profil tamlık koşullarını denetler; karşılanmayan şart PASS olamaz. */
export function checkProfileCompleteness(input) {
	const profile = getProfile(input.profile);
	const problems = [];
	const notes = [];
	const families = Array.isArray(input.indexFamilies) ? input.indexFamilies : [];
	if (families.length < profile.minIndexFamilies) {
		problems.push(`Gözlenen bağımsız dizin ailesi ${families.length}; profil en az ${profile.minIndexFamilies} istiyor.`);
	}
	if (input.requestedSource && input.actualSource && input.requestedSource !== input.actualSource) {
		notes.push(`İstenen dizin ${input.requestedSource}, gerçekleşen ${input.actualSource} (fallback kökeni kaydedildi).`);
	}
	if (profile.doubleScreening !== "optional") {
		const required = secondAssessorSampleSize(profile.id, numeric(input.decisionPopulation) ?? 0);
		const secondPass = Array.isArray(input.secondPassAssessorIds) ? input.secondPassAssessorIds.length : 0;
		if (secondPass < required) problems.push(`İkinci değerlendirme ${secondPass}; profil ${required} örnek istiyor.`);
		if (input.secondPassSawPrimaryDecisions) problems.push("İkinci değerlendirme kör değil: birincil kararlar gösterilmiş.");
	}
	if (profile.requiresProtocol && !input.protocolArtifactRef) problems.push("Sistemli profil için protokol artefaktı yok.");
	if (profile.requiresPreviousOutput && !input.previousOutputDigest) problems.push("Güncelleme için önceki çıktı özeti yok.");
	if (profile.requiresTrace) {
		for (const trace of profile.requiresTrace) {
			if (!Array.isArray(input.traces?.[trace]) || input.traces[trace].length === 0) problems.push(`Profil "${trace}" izlerini istiyor.`);
		}
	}
	return { profileId: profile.id, problems, notes, ok: problems.length === 0 };
}

/**
 * Kalite değerlendirmesi: araç (RoB2, ROBINS-I, AMSTAR2, JBI, PROBAST) ajanındır;
 * motor alan/gerekçe/kanıt bağlantısını denetler. TRIPOD-AI bir risk aracı değildir.
 */
export const QUALITY_TOOLS = ["RoB2", "ROBINS-I", "AMSTAR2", "JBI", "PROBAST"];
export const REPORTING_ONLY_STANDARDS = ["TRIPOD-AI"];

export function validateQualityAssessment(assessment, input = {}) {
	if (!assessment || typeof assessment !== "object" || Array.isArray(assessment)) {
		return {
			ok: false,
			problems: ['Kalite değerlendirmesi bir nesne olmalıdır (beklenen: { tool, reportId, domains: [{ id, judgment, rationale, evidenceRefs }], assessor: { id } }).'],
		};
	}
	const problems = [];
	if (!QUALITY_TOOLS.includes(assessment.tool)) {
		problems.push(
			REPORTING_ONLY_STANDARDS.includes(assessment.tool)
				? `${assessment.tool} bir raporlama kontrol listesidir; risk aracı olarak kullanılamaz.`
				: `Bilinmeyen kalite aracı: ${assessment.tool === undefined ? "(tool eksik)" : String(assessment.tool)} (izin verilen: ${QUALITY_TOOLS.join(", ")}).`,
		);
	}
	if (!assessment.reportId) problems.push("reportId zorunlu.");
	if (!Array.isArray(assessment.domains)) {
		problems.push(
			assessment.domains && typeof assessment.domains === "object"
				? 'Değerlendirme alanları (domains) nesne değil dizi (array) olmalıdır; beklenen öğe: { id, judgment, rationale, evidenceRefs: ["..."] }.'
				: 'Değerlendirme alanları (domains) boş veya eksik; en az bir { id, judgment, rationale, evidenceRefs: ["..."] } öğesi zorunludur.',
		);
	} else if (assessment.domains.length === 0) {
		problems.push('Değerlendirme alanları (domains) boş; en az bir { id, judgment, rationale, evidenceRefs: ["..."] } öğesi zorunludur.');
	} else {
		for (let i = 0; i < assessment.domains.length; i += 1) {
			const domain = assessment.domains[i];
			if (!domain || typeof domain !== "object" || Array.isArray(domain)) {
				problems.push(`domains[${i}]: nesne olmalıdır ({ id, judgment, rationale, evidenceRefs: ["..."] }).`);
				continue;
			}
			const label = typeof domain.id === "string" && domain.id.trim().length > 0 ? domain.id.trim() : `domains[${i}]`;
			if (typeof domain.id !== "string" || domain.id.trim().length === 0) problems.push(`domains[${i}]: id (alan kimliği) boş.`);
			if (typeof domain.judgment !== "string" || domain.judgment.trim().length === 0) problems.push(`Alan ${label}: judgment (yargı) boş.`);
			if (typeof domain.rationale !== "string" || domain.rationale.trim().length === 0) problems.push(`Alan ${label}: rationale (gerekçe) boş.`);
			if (!Array.isArray(domain.evidenceRefs) || domain.evidenceRefs.length === 0) problems.push(`Alan ${label}: evidenceRefs (kanıt bağlantısı dizisi) yok.`);
		}
	}
	if (!assessment.assessor?.id) problems.push('Değerlendirici kimliği eksik (beklenen: assessor: { id: "..." }).');
	const reportIds = Array.isArray(input.reportIds) ? input.reportIds : undefined;
	if (reportIds && assessment.reportId && !reportIds.includes(assessment.reportId)) problems.push(`Bilinmeyen rapor: ${assessment.reportId}`);
	return { ok: problems.length === 0, problems };
}

export const CERTAINTY_LEVELS = ["high", "moderate", "low", "very_low"];
export const GRADE_DOWNGRADE_DOMAINS = ["risk_of_bias", "inconsistency", "indirectness", "imprecision", "publication_bias"];
export const GRADE_UPGRADE_DOMAINS = ["large_effect", "dose_response", "residual_confounding"];

export function validateGradeRow(row, input = {}) {
	if (!row || typeof row !== "object" || Array.isArray(row)) {
		return { ok: false, problems: ["GRADE satırı bir nesne olmalıdır."] };
	}
	const problems = [];
	if (!row.comparisonId) problems.push("comparisonId zorunlu.");
	if (!row.outcomeId) problems.push("outcomeId zorunlu.");
	if (!row.timepoint) problems.push("timepoint zorunlu.");
	if (row.applicability === "not_applicable") {
		if (typeof row.reason !== "string" || row.reason.trim().length === 0) problems.push("not_applicable için reason (gerekçe) zorunlu.");
	} else if (!CERTAINTY_LEVELS.includes(row.certainty)) {
		problems.push(`Geçersiz kesinlik (certainty): ${row.certainty === undefined ? "(eksik)" : String(row.certainty)} (izin verilen: ${CERTAINTY_LEVELS.join(", ")}).`);
	}
	for (const domain of [...GRADE_DOWNGRADE_DOMAINS, ...GRADE_UPGRADE_DOMAINS]) {
		const entry = row.domains?.[domain];
		if (!entry || typeof entry !== "object") {
			problems.push(`GRADE alanı eksik: domains.${domain}`);
			continue;
		}
		if (entry.status !== "assessed" && entry.status !== "not_applicable") {
			problems.push(`${domain}: status "assessed" veya "not_applicable" olmalı.`);
			continue;
		}
		if (entry.status === "assessed" && (typeof entry.reason !== "string" || entry.reason.trim().length === 0)) problems.push(`${domain}: reason (gerekçe) boş.`);
		if (entry.status === "assessed" && (!Array.isArray(entry.evidenceRefs) || entry.evidenceRefs.length === 0)) problems.push(`${domain}: evidenceRefs (kanıt bağlantısı) yok.`);
		if (entry.status === "not_applicable" && (typeof entry.reason !== "string" || entry.reason.trim().length === 0)) problems.push(`${domain}: not_applicable reason (gerekçe) boş.`);
	}
	if (!Array.isArray(row.contributingReportIds) || row.contributingReportIds.length === 0) problems.push("contributingReportIds (katkıda bulunan rapor kimlikleri dizisi) yok.");
	if (!row.evidenceDigest) problems.push("evidenceDigest zorunlu.");
	if (!row.assessor?.id) problems.push('Değerlendirici kimliği eksik (beklenen: assessor: { id: "..." }).');
	const outcomes = Array.isArray(input.outcomeIds) ? input.outcomeIds : undefined;
	if (outcomes && !outcomes.includes(row.outcomeId)) problems.push(`Bilinmeyen sonuç: ${row.outcomeId}`);
	return { ok: problems.length === 0, problems };
}

/**
 * Kontrol listesi kayıtları. Öğe numaraları yayımlanmış kontrol listelerinin
 * numaralandırmasını izler; resmi alt öğe metinleri bu kayıtta çoğaltılmaz.
 */
export const CHECKLIST_REGISTRY = {
	"PRISMA2020": { standard: "PRISMA2020", itemCount: 27, allowsSubItems: true, note: "27 ana madde; resmi alt maddeler yayımdaki numaralandırmayla aynı olmalıdır." },
	"PRISMA-S": { standard: "PRISMA-S", itemCount: 16, allowsSubItems: false, note: "16 madde." },
	"PRISMA-ScR": { standard: "PRISMA-ScR", itemCount: 22, allowsSubItems: true, note: "22 madde." },
	"PRISMA-P": { standard: "PRISMA-P", itemCount: 17, allowsSubItems: true, note: "Protokol maddeleri." },
	"SANRA": { standard: "SANRA", itemCount: 6, allowsSubItems: false, note: "6 madde." },
	"TRIPOD-AI": { standard: "TRIPOD-AI", itemCount: 27, allowsSubItems: true, note: "Raporlama kontrol listesi; risk aracı değildir." },
};

export function checklistItemsFor(standard) {
	const entry = CHECKLIST_REGISTRY[standard];
	if (!entry) throw new ResearchError("E_CHECKLIST_UNKNOWN", `Bilinmeyen kontrol listesi: ${String(standard)}`);
	return Array.from({ length: entry.itemCount }, (_, index) => String(index + 1));
}

export function validateChecklist(record, input = {}) {
	if (!record || typeof record !== "object" || Array.isArray(record)) {
		return {
			ok: false,
			problems: ['Kontrol listesi kaydı bir nesne olmalıdır (beklenen: { standard, itemId, status, artifactRefs, assessor: { id } }).'],
		};
	}
	const problems = [];
	const entry = CHECKLIST_REGISTRY[record.standard];
	if (!entry) {
		return {
			ok: false,
			problems: [
				`Bilinmeyen kontrol listesi (standard): ${record.standard === undefined ? "(eksik)" : String(record.standard)} (izin verilen: ${Object.keys(CHECKLIST_REGISTRY).join(", ")}).`,
			],
		};
	}
	const hasItemId = record.itemId !== undefined && record.itemId !== null && String(record.itemId).trim().length > 0;
	const itemLabel = hasItemId ? String(record.itemId).trim() : "(itemId eksik)";
	const match = hasItemId ? /^(\d+)([a-z])?$/u.exec(itemLabel) : null;
	if (!match) {
		problems.push(`itemId biçimi geçersiz: ${itemLabel} (ör. "1" veya "16a").`);
	} else {
		const index = Number.parseInt(match[1], 10);
		if (index < 1 || index > entry.itemCount) problems.push(`${record.standard} için madde numarası (itemId) aralık dışı: ${index} (1–${entry.itemCount}).`);
		if (match[2] && !entry.allowsSubItems) problems.push(`${record.standard} alt madde kullanmaz: ${itemLabel}`);
	}
	if (!["met", "partial", "not_applicable"].includes(record.status)) {
		problems.push(`Madde ${itemLabel}: geçersiz status: ${record.status === undefined ? "(eksik)" : String(record.status)} (beklenen: "met" | "partial" | "not_applicable").`);
	}
	if ((record.status === "partial" || record.status === "not_applicable") && (typeof record.reason !== "string" || record.reason.trim().length === 0)) {
		problems.push(`Madde ${itemLabel}: "${record.status}" için reason (gerekçe) zorunlu.`);
	}
	const artifactRefs = Array.isArray(record.artifactRefs) ? record.artifactRefs : undefined;
	if (!artifactRefs) {
		problems.push(`Madde ${itemLabel}: artifactRefs (dizi) zorunlu.`);
	} else if (record.status === "met" && artifactRefs.length === 0) {
		problems.push(`Madde ${itemLabel}: "met" için artifactRefs (artefakt bağlantısı) boş olamaz.`);
	}
	const available = Array.isArray(input.artifactPaths) ? input.artifactPaths : undefined;
	if (available && artifactRefs) {
		for (const ref of artifactRefs) {
			if (!available.includes(ref)) problems.push(`Madde ${itemLabel}: kırık artefakt bağlantısı ${ref}`);
		}
	}
	if (!record.assessor?.id) problems.push('Değerlendirici kimliği eksik (beklenen: assessor: { id: "..." }).');
	return { ok: problems.length === 0, problems };
}

/** Radar/protokol değişikliği gibi post-hoc kararlar gerekçesiz kalamaz. */
export function validateProtocolChange(change) {
	const problems = [];
	if (change.kind === "post_hoc" && (!change.reason || change.reason.trim().length === 0)) problems.push("post-hoc protokol değişikliği gerekçesiz.");
	if (!change.at) problems.push("Protokol değişikliği zamanı yok.");
	if (!change.artifactRef) problems.push("Protokol değişikliği artefakt bağlantısı yok.");
	return { ok: problems.length === 0, problems };
}

export function standardsDigest(value) {
	return sha256(JSON.stringify(value));
}
