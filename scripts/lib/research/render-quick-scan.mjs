// `/arastir` (hızlı kaynak taraması) için okur-öncelikli Türkçe Markdown + kaynak kökeni üreticisi.
import { EXTENDED_RESEARCH_CHANNELS, RESEARCH_CHANNELS, TOPIC_CHANNELS } from "./coverage.mjs";
import { formatBibliography, normalizeCitationStyle, normalizeCslLocale } from "./csl-formatter.mjs";
import { formatIntegrityLabelTr, isRetractedIntegrity, normalizeIntegrityStatus } from "./inventory-biblio.mjs";
import { renderCoverageTableMarkdown, renderQueryLogMarkdown } from "./inventory.mjs";
import { lintRenderedReport } from "./output-linter.mjs";
import {
	QUICK_SCAN_JUDGMENT_SCHEMA,
	QUICK_SCAN_RELEVANCE_THRESHOLD,
	QUICK_SCAN_REQUIRED_HEADINGS,
	QUICK_SCAN_SUPPORTING_THRESHOLD,
	coerceJudgmentNumbers,
	validateQuickScanJudgment,
} from "./quick-scan-schema.mjs";
import { ResearchError, sha256 } from "./workspace.mjs";

export {
	QUICK_SCAN_JUDGMENT_SCHEMA,
	QUICK_SCAN_RELEVANCE_THRESHOLD,
	QUICK_SCAN_REQUIRED_HEADINGS,
	QUICK_SCAN_SUPPORTING_THRESHOLD,
	coerceJudgmentNumbers,
	validateQuickScanJudgment,
};

const MAX_RESULT_ROWS = 40;
const FALLBACK_BELOW_THRESHOLD_ROWS = 20;
const MAX_PROVENANCE_REJECTED = 25;
const ACCESS_LIMIT_LABELS = {
	unpaywall: "Unpaywall",
	scidb: "SciDB",
	arxiv: "arXiv",
};

const STUDY_DESIGN_LABELS = {
	rct: "RCT",
	meta_analysis: "Meta-Analiz",
	systematic_review: "Sistematik Derleme",
	clinical_trial: "Klinik Çalışma",
	observational: "Gözlemsel",
	review: "Derleme",
	preprint: "Ön Baskı",
	thesis: "Tez",
	article: "Makale",
};

const DESIGN_ALIAS_MAP = new Map([
	["rct", "RCT"],
	["meta_analysis", "Meta-Analiz"],
	["meta-analiz", "Meta-Analiz"],
	["meta-analysis", "Meta-Analiz"],
	["systematic_review", "Sistematik Derleme"],
	["sistematik derleme", "Sistematik Derleme"],
	["systematic review", "Sistematik Derleme"],
	["clinical_trial", "Klinik Çalışma"],
	["klinik çalışma", "Klinik Çalışma"],
	["clinical trial", "Klinik Çalışma"],
	["observational", "Gözlemsel"],
	["gözlemsel", "Gözlemsel"],
	["review", "Derleme"],
	["derleme", "Derleme"],
	["preprint", "Ön Baskı"],
	["ön baskı", "Ön Baskı"],
	["thesis", "Tez"],
	["tez", "Tez"],
	["article", "Makale"],
	["makale", "Makale"],
]);

function resolveStudyDesignLabel(record, summary) {
	const raw = summary?.studyDesign?.trim();
	if (raw) {
		return DESIGN_ALIAS_MAP.get(raw.toLowerCase()) ?? raw;
	}
	if (record?.studyDesign && STUDY_DESIGN_LABELS[record.studyDesign]) {
		return STUDY_DESIGN_LABELS[record.studyDesign];
	}
	return null;
}

function formatStudyBadges(record, summary) {
	const badges = [];
	const label = resolveStudyDesignLabel(record, summary);
	if (label && label !== "Makale") {
		badges.push(`[${label}]`);
	}
	if (record?.isPreprint === true && !badges.includes("[Ön Baskı]")) {
		badges.push("[Ön Baskı]");
	}
	return badges;
}

function stripInlineHtmlTags(value) {
	return value.replace(/<\/?[a-z][a-z0-9]*(?:\s[^<>]*)?\/?>/giu, "");
}

function escapeCell(value) {
	return stripInlineHtmlTags(String(value ?? ""))
		.replace(/\r?\n/gu, " ")
		.replace(/\s+/gu, " ")
		.replace(/\|/gu, "\\|")
		.trim();
}

function cleanKeyFinding(value) {
	const trimmed = String(value ?? "").replace(/[;\s]+$/u, "").trim();
	if (!trimmed) return "";
	if (trimmed.endsWith("...")) return trimmed;
	return trimmed.replace(/[.;\s]+$/u, "").trim();
}

function formatKeyFindings(items, maxItems) {
	if (!Array.isArray(items)) return "";
	const cleaned = items.map(cleanKeyFinding).filter(Boolean);
	return (typeof maxItems === "number" ? cleaned.slice(0, maxItems) : cleaned).join("; ");
}

function recordNumericId(recordId) {
	const match = /^R(\d+)$/u.exec(recordId);
	return match ? Number.parseInt(match[1], 10) : Number.MAX_SAFE_INTEGER;
}

function formatIdentityCell(record) {
	const parts = [];
	if (record.doi) {
		parts.push(`[doi:${record.doi}](https://doi.org/${record.doi})`);
	}
	if (record.arxivId) {
		parts.push(`[arXiv:${record.arxivId}](https://arxiv.org/abs/${record.arxivId})`);
	}
	if (record.pmid) {
		parts.push(`[PMID:${record.pmid}](https://pubmed.ncbi.nlm.nih.gov/${record.pmid}/)`);
	}
	if (parts.length === 0 && record.url) {
		parts.push(`[bağlantı](${record.url})`);
	}
	return parts.length > 0 ? parts.join(" · ") : "kimlik yok";
}

function formatAuthorsShort(authors) {
	if (!Array.isArray(authors) || authors.length === 0) return "Yazar bilinmiyor";
	if (authors.length === 1) return authors[0];
	return `${authors[0]} ve ark.`;
}

function formatIntegrityBadge(record) {
	return formatIntegrityLabelTr(record?.integrity);
}

function collectFullTextIds(valid, byId) {
	const explicitAbstractOnly = new Set();
	if (Array.isArray(valid?.summaries)) {
		for (const summary of valid.summaries) {
			const id = typeof summary?.recordId === "string" ? summary.recordId.trim() : "";
			if (summary?.readingDepth === "abstract_only" && id) explicitAbstractOnly.add(id);
		}
	}
	const ids = new Set();
	if (Array.isArray(valid?.readFullTextIds)) {
		for (const rawId of valid.readFullTextIds) {
			const id = typeof rawId === "string" ? rawId.trim() : "";
			if (id && byId.has(id) && !explicitAbstractOnly.has(id)) ids.add(id);
		}
	}
	if (Array.isArray(valid?.summaries)) {
		for (const summary of valid.summaries) {
			const id = typeof summary?.recordId === "string" ? summary.recordId.trim() : "";
			if (summary?.readingDepth === "full_text" && id && byId.has(id)) {
				ids.add(id);
			}
		}
	}
	return [...ids];
}

function computeVerificationStatus(inventory, fullTextCount) {
	const stats = inventory?.channelStats ?? [];
	const topicAttemptedOk = stats.some(
		(entry) => TOPIC_CHANNELS.includes(entry.channel) && (entry.status === "ok" || entry.status === "empty"),
	);
	const webOk = stats.some(
		(entry) => entry.channel === "web_search" && (entry.status === "ok" || entry.status === "empty"),
	);
	if (!topicAttemptedOk && !webOk) {
		return {
			status: "BLOCKED",
			notes: ["Hiçbir konu veya web kanalı yanıt vermedi."],
		};
	}
	const notes = [
		fullTextCount > 0
			? `Hızlı tarama: ${fullTextCount} kayıt tam metinden, kalanlar özet ve üstveriden incelendi.`
			: "Tam metin okunmadı; yalnızca özet ve üstveri incelendi.",
	];
	const blockedOrFailed = stats.filter((entry) => entry.status === "blocked" || entry.status === "error");
	for (const entry of blockedOrFailed) {
		notes.push(`${entry.channel}: ${entry.status}${entry.detail ? ` (${entry.detail})` : ""}`);
	}
	return {
		status: "PASS WITH NOTES",
		notes,
	};
}

function formatRecordRefs(recordIds, rowByRecordId) {
	const seen = new Set();
	const out = [];
	for (const id of recordIds) {
		const num = rowByRecordId.get(id);
		if (typeof num !== "number" || seen.has(num)) continue;
		seen.add(num);
		out.push(`#${num}`);
	}
	return out;
}

function buildDirectAnswerSection(valid, passingAll, rowByRecordId) {
	if (valid.directAnswerBlocks?.length) {
		return valid.directAnswerBlocks.map(({ text, recordIds }) =>
			`${text.trim()} (${formatRecordRefs(recordIds, rowByRecordId).join(", ")})`,
		).join("\n\n");
	}
	if (valid.directAnswer && valid.directAnswer.trim()) {
		return valid.directAnswer.trim();
	}
	if (valid.takeaways.length > 0) {
		return valid.takeaways.map((item) => item.text.trim()).filter(Boolean).join(" ");
	}
	if (passingAll.length === 0) {
		return `Bu taramada alaka eşiği (≥${QUICK_SCAN_RELEVANCE_THRESHOLD}) üzerinde geçerli çalışma bulunamadığından soruya doğrudan yanıt oluşturulamamıştır.`;
	}
	return `Alaka eşiği üzerindeki ${passingAll.length} çalışma incelenmiş olup ayrıntılı bulgular aşağıdaki özetlerde sunulmuştur.`;
}

/**
 * `/arastir` için deterministik final rapor (`outputs/<slug>-hizli.md`) ve
 * kaynak kökeni (`outputs/<slug>-hizli.provenance.md`) metinlerini üretir.
 */
export function renderQuickScanReport({ inventory, judgment, date, citationStyle, locale }) {
	const validated = validateQuickScanJudgment(judgment, inventory);
	if (!validated.ok) {
		throw new ResearchError("E_QUICK_SCAN_INVALID", validated.feedback, { errors: validated.errors });
	}
	const valid = validated.value;
	const reportDate = date ?? new Date().toISOString().slice(0, 10);
	const records = Array.isArray(inventory?.records) ? inventory.records : [];
	const byId = new Map(records.map((record) => [record.recordId, record]));
	const scoreById = new Map(valid.scores.map((item) => [item.recordId, item]));
	const summaryById = new Map(valid.summaries.map((item) => [item.recordId, item]));
	const fullTextIds = collectFullTextIds(valid, byId);
	const fullTextSet = new Set(fullTextIds);

	const ordered = [...records].sort((left, right) => {
		const leftScore = scoreById.get(left.recordId)?.relevance ?? 0;
		const rightScore = scoreById.get(right.recordId)?.relevance ?? 0;
		if (rightScore !== leftScore) return rightScore - leftScore;
		return recordNumericId(left.recordId) - recordNumericId(right.recordId);
	});

	const passingAll = ordered.filter(
		(record) => (scoreById.get(record.recordId)?.relevance ?? 0) >= QUICK_SCAN_RELEVANCE_THRESHOLD && !isRetractedIntegrity(record.integrity),
	);
	let displayed = ordered;
	let omittedCount = 0;
	let displayedAboveCount = passingAll.length;
	let displayedBelowCount = ordered.length - passingAll.length;
	if (ordered.length > MAX_RESULT_ROWS) {
		const citedInAnswer = new Set((valid.directAnswerBlocks ?? []).flatMap((block) => block.recordIds));
		const belowThreshold = ordered.filter((record) => (scoreById.get(record.recordId)?.relevance ?? 0) < QUICK_SCAN_RELEVANCE_THRESHOLD);
		const belowTop = belowThreshold.filter((record, index) => index < FALLBACK_BELOW_THRESHOLD_ROWS || citedInAnswer.has(record.recordId));
		displayed = [...passingAll, ...belowTop];
		displayedBelowCount = belowTop.length;
		omittedCount = Math.max(0, ordered.length - displayed.length);
	}

	const supportingRecords =
		passingAll.length < 3
			? ordered.filter((record) => {
					const rel = scoreById.get(record.recordId)?.relevance ?? 0;
					return rel >= QUICK_SCAN_SUPPORTING_THRESHOLD && rel < QUICK_SCAN_RELEVANCE_THRESHOLD && !isRetractedIntegrity(record.integrity);
				})
			: [];

	const rowByRecordId = new Map();
	displayed.forEach((record, index) => {
		rowByRecordId.set(record.recordId, index + 1);
	});
	const sanitizeInlineRecordIds = (text) =>
		String(text ?? "")
			.replace(/\(((?:19|20)\d{2})\/(R\d+)\)/gu, (_m, year, id) => (byId.has(id) ? `(${year})` : _m))
			.replace(/\((R\d+)\)/gu, (_m, id) => {
				const rowNum = rowByRecordId.get(id);
				return rowNum ? `(#${rowNum})` : _m;
			})
			.replace(/\b(R\d+)(['’][a-zçğıöşü]+)?\b/gu, (_m, id, suffix = "") => {
				const rowNum = rowByRecordId.get(id);
				return rowNum ? `#${rowNum}${suffix}` : _m;
			});

	const supportingNote =
		supportingRecords.length > 0
			? ` · ${supportingRecords.length} destekleyici (${QUICK_SCAN_SUPPORTING_THRESHOLD}–${QUICK_SCAN_RELEVANCE_THRESHOLD - 1})`
			: "";
	const cleanReportTitle = valid.title.trim().replace(/^Hızlı Kaynak Taraması:\s*/iu, "");
	const lines = [
		`# Hızlı Kaynak Taraması: ${cleanReportTitle}`,
		"",
		`- **Tarih:** ${reportDate}`,
		`- **Araştırma Sorusu:** ${valid.question.trim()}`,
		`- **Tarama Özeti:** ${inventory.rawCount ?? records.length} ham kayıt · ${records.length} tekil çalışma · ${passingAll.length} yüksek alakalı çalışma (≥${QUICK_SCAN_RELEVANCE_THRESHOLD})${supportingNote} · ${fullTextIds.length} tam metin incelemesi`,
		"",
		"## Soruya Doğrudan Yanıt ve Sentez",
		"",
		buildDirectAnswerSection(valid, passingAll, rowByRecordId),
		"",
	];

	if (Array.isArray(valid.themes) && valid.themes.length > 0) {
		lines.push("## Tematik Analiz ve Bulgular", "");
		for (const theme of valid.themes) {
			lines.push(`### ${theme.heading.trim()}`, "");
			if (theme.evidenceStrength) {
				lines.push(`_Kanıt düzeyi: ${theme.evidenceStrength}_`, "");
			}
			const refs = formatRecordRefs(theme.recordIds, rowByRecordId);
			const refSuffix = refs.length > 0 ? ` (${refs.join(", ")})` : "";
			lines.push(`${sanitizeInlineRecordIds(theme.explanation.trim())}${refSuffix}`, "");
		}
	}

	lines.push("## Çıkarımlar", "");
	if (valid.takeaways.length === 0) {
		lines.push("Bu soru için eşiği geçen kanıt bulunamadı.", "");
	} else {
		valid.takeaways.forEach((takeaway, index) => {
			const refs = formatRecordRefs(takeaway.recordIds, rowByRecordId);
			const flags = [];
			if (takeaway.evidenceLevel) flags.push(`kanıt: ${takeaway.evidenceLevel}`);
			if (takeaway.singleSource) flags.push("tek kaynak");
			if (takeaway.weakEvidence) flags.push("kanıt zayıf");
			const refSuffix = refs.length > 0 ? ` (${refs.join(", ")})` : "";
			const flagSuffix = flags.length > 0 ? ` — _${flags.join(", ")}_` : "";
			lines.push(`${index + 1}. ${sanitizeInlineRecordIds(takeaway.text.trim())}${refSuffix}${flagSuffix}`, "");
		});
	}

	const hasGuidance = Array.isArray(valid.practicalGuidance) && valid.practicalGuidance.length > 0;
	const hasQuestions = Array.isArray(valid.openQuestions) && valid.openQuestions.length > 0;
	if (hasGuidance || hasQuestions) {
		lines.push("## Pratik Değerlendirme ve Açık Sorular", "");
		if (hasGuidance) {
			lines.push("### Uygulamaya Yönelik Notlar", "");
			for (const item of valid.practicalGuidance) {
				lines.push(`- ${item.trim()}`);
			}
			lines.push("");
		}
		if (hasQuestions) {
			lines.push("### Açık Kalan Sorular", "");
			for (const item of valid.openQuestions) {
				lines.push(`- ${item.trim()}`);
			}
			lines.push("");
		}
	}

	const hasStructuredSummary = valid.summaries.some(
		(s) =>
			Boolean(s.studyDesign) ||
			Boolean(s.effectDirection) ||
			Boolean(s.methodology) ||
			Boolean(s.sampleOrSetting) ||
			(Array.isArray(s.keyFindings) && s.keyFindings.length > 0),
	);
	if (valid.summaries.length >= 2 || (valid.summaries.length >= 1 && hasStructuredSummary)) {
		const orderedSummaries = [...valid.summaries].sort((left, right) => {
			const leftRow = rowByRecordId.get(left.recordId) ?? Number.MAX_SAFE_INTEGER;
			const rightRow = rowByRecordId.get(right.recordId) ?? Number.MAX_SAFE_INTEGER;
			return leftRow - rightRow || recordNumericId(left.recordId) - recordNumericId(right.recordId);
		});
		lines.push("## Kanıt Karşılaştırma Matrisi", "");
		lines.push("| Çalışma | Tasarım | Örneklem/Bağlam | Yön/Bulgu | İnceleme Düzeyi |");
		lines.push("| --- | --- | --- | --- | --- |");
		for (const summary of orderedSummaries) {
			const rec = byId.get(summary.recordId);
			const rowNum = rowByRecordId.get(summary.recordId);
			const studyCol = [
				rowNum ? `#${rowNum} (${summary.recordId})` : summary.recordId,
				rec ? `${formatAuthorsShort(rec.authors)}${rec.year ? ` (${rec.year})` : ""}` : null,
			]
				.filter(Boolean)
				.join(" · ");
			const baseDesign = resolveStudyDesignLabel(rec, summary) ?? (summary.methodology?.trim() || "—");
			const designCol = rec?.isPreprint && baseDesign !== "Ön Baskı" && baseDesign !== "—"
				? `${baseDesign} (Ön Baskı)`
				: rec?.isPreprint && baseDesign === "—"
					? "Ön Baskı"
					: baseDesign;
			const sampleCol = summary.sampleOrSetting?.trim() || "—";
			const dir = summary.effectDirection?.trim();
			const findings = formatKeyFindings(summary.keyFindings, 2);
			const findingCol = dir && findings ? `${dir}: ${findings}` : (dir || findings || "—");
			const isFullText = summary.readingDepth !== "abstract_only" && (fullTextSet.has(summary.recordId) || summary.readingDepth === "full_text");
			const depthCol = isFullText ? "Tam metin" : "Özet ve üstveri";
			lines.push(
				`| ${escapeCell(studyCol)} | ${escapeCell(designCol)} | ${escapeCell(sampleCol)} | ${escapeCell(findingCol)} | ${escapeCell(depthCol)} |`,
			);
		}
		lines.push("");
	}

	lines.push(`## Eşik Üstü Özetler (≥${QUICK_SCAN_RELEVANCE_THRESHOLD})`, "");
	if (passingAll.length === 0) {
		lines.push(`_Bu taramada alaka puanı ${QUICK_SCAN_RELEVANCE_THRESHOLD} ve üzeri olan geçerli çalışma bulunamadı._`, "");
	} else {
		for (const record of passingAll) {
			const rowNum = rowByRecordId.get(record.recordId);
			const summary = summaryById.get(record.recordId);
			const isFullText = summary?.readingDepth !== "abstract_only" && (fullTextSet.has(record.recordId) || summary?.readingDepth === "full_text");
			const badges = formatStudyBadges(record, summary);
			const badgeSuffix = badges.length > 0 ? ` ${badges.join(" ")}` : "";
			lines.push(`### #${rowNum} — ${escapeCell(record.title)}${badgeSuffix}`, "");
			const metaParts = [
				formatAuthorsShort(record.authors),
				record.year ? String(record.year) : null,
				record.venue ? escapeCell(record.venue) : null,
				formatIdentityCell(record),
				`İnceleme düzeyi: ${isFullText ? "Tam metin incelendi" : "Özet ve üstveri"}`,
			].filter(Boolean);
			lines.push(metaParts.join(" · "), "");
			const integrityStatus = normalizeIntegrityStatus(record.integrity);
			if (integrityStatus === "corrected") {
				lines.push("_Bütünlük notu: Bu çalışma için yayıncı düzeltmesi yayımlanmıştır._", "");
			} else if (integrityStatus === "expression_of_concern" || integrityStatus === "concern") {
				lines.push("_Bütünlük uyarısı: Bu çalışma için yayın içi uyarı mevcuttur._", "");
			} else if (integrityStatus === "metadata_mismatch") {
				lines.push("_Bütünlük uyarısı: Bu çalışmanın DOI/üstveri bilgileri çelişmektedir._", "");
			} else if (integrityStatus === "not_found") {
				lines.push("_Bütünlük uyarısı: Bu çalışmanın kimliği dizinlerde doğrulanamadı (bulunamadı)._", "");
			} else if (integrityStatus === "error") {
				lines.push("_Bütünlük notu: Bu çalışmanın bütünlük denetimi hata nedeniyle tamamlanamadı._", "");
			}
			lines.push(summary?.summary.trim() ?? "", "");
			const structuredBullets = [];
			if (summary?.methodology) structuredBullets.push(`- **Yöntem:** ${summary.methodology.trim()}`);
			if (summary?.sampleOrSetting) structuredBullets.push(`- **Örneklem ve Bağlam:** ${summary.sampleOrSetting.trim()}`);
			const formattedFindings = formatKeyFindings(summary?.keyFindings);
			if (formattedFindings) {
				structuredBullets.push(`- **Öne Çıkan Bulgular:** ${formattedFindings}`);
			}
			if (summary?.caveat) structuredBullets.push(`- **Sınırlılık:** ${summary.caveat.trim()}`);
			if (structuredBullets.length > 0) {
				lines.push(...structuredBullets, "");
			}
		}
	}

	if (supportingRecords.length > 0) {
		lines.push(`## Destekleyici Bağlam (${QUICK_SCAN_SUPPORTING_THRESHOLD}–${QUICK_SCAN_RELEVANCE_THRESHOLD - 1})`, "");
		lines.push(
			`_Alaka eşiği (≥${QUICK_SCAN_RELEVANCE_THRESHOLD}) üzerinde üçten az birincil çalışma bulunduğundan, ikincil bağlam amacıyla ${QUICK_SCAN_SUPPORTING_THRESHOLD}–${QUICK_SCAN_RELEVANCE_THRESHOLD - 1} puan bandındaki geçerli çalışmalar aşağıda özetlenmiştir._`,
			"",
		);
		for (const record of supportingRecords) {
			const rowNum = rowByRecordId.get(record.recordId);
			const score = scoreById.get(record.recordId);
			const summary = summaryById.get(record.recordId);
			const badges = formatStudyBadges(record, summary);
			const badgeSuffix = badges.length > 0 ? ` ${badges.join(" ")}` : "";
			lines.push(`### #${rowNum ?? record.recordId} — ${escapeCell(record.title)}${badgeSuffix}`, "");
			const metaParts = [
				formatAuthorsShort(record.authors),
				record.year ? String(record.year) : null,
				record.venue ? escapeCell(record.venue) : null,
				formatIdentityCell(record),
				`Alaka: ${score?.relevance ?? "—"}/100`,
			].filter(Boolean);
			lines.push(metaParts.join(" · "), "");
			if (summary?.summary?.trim()) {
				lines.push(summary.summary.trim(), "");
			} else if (record.abstract) {
				const snippet = record.abstract.length > 420 ? `${record.abstract.slice(0, 420).trimEnd()}…` : record.abstract;
				lines.push(`${snippet} _(${score?.reason ?? "Özet ve üstveri üzerinden değerlendirildi"})_`, "");
			} else if (score?.reason) {
				lines.push(`_${score.reason}_`, "");
			}
		}
	}

	const userLimits = valid.limitations.map((item) => sanitizeInlineRecordIds(item.trim())).filter(Boolean);
	const userMentionsFullText = userLimits.some((l) => /tam metin|full[- ]?text|lite tarama/iu.test(l));
	const userMentionsChannel = (channel) => {
		const escaped = String(channel).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
		return userLimits.some((l) => new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu").test(l));
	};
	const autoLimits = [];
	if (fullTextIds.length > 0) {
		if (!userMentionsFullText) {
			const labels = fullTextIds
				.filter((id) => (scoreById.size > 0 ? scoreById.has(id) : rowByRecordId.has(id)))
				.sort((left, right) => {
					const leftRow = rowByRecordId.get(left) ?? Number.MAX_SAFE_INTEGER;
					const rightRow = rowByRecordId.get(right) ?? Number.MAX_SAFE_INTEGER;
					return leftRow - rightRow || recordNumericId(left) - recordNumericId(right);
				})
				.map((id) => {
					const rowNum = rowByRecordId.get(id);
					if (rowNum) return `#${rowNum}`;
					const rec = byId.get(id);
					if (!rec) return null;
					const author = formatAuthorsShort(rec.authors);
					return rec.year ? `${author} (${rec.year})` : author;
				})
				.filter(Boolean);
			if (labels.length > 0) {
				autoLimits.push(`Hızlı tarama: ${labels.join(", ")} tam metinden, kalan kayıtlar özet ve üstveriden değerlendirildi.`);
			}
		}
	} else if (!userMentionsFullText) {
		autoLimits.push("Bu taramada tam metin incelenmedi; değerlendirmeler kaynak özetleri ve üstveriye dayanmaktadır.");
	}
	autoLimits.push("Alaka yüzdeleri model değerlendirmesidir, kesin ölçüm değildir.");
	const channelStats = inventory.channelStats ?? [];
	const seenFailedChannels = new Set();
	for (const channel of ["unpaywall", "scidb", "arxiv"]) {
		const entry = channelStats.find((item) => item.channel === channel);
		if (!entry || (entry.status !== "blocked" && entry.status !== "error")) continue;
		seenFailedChannels.add(channel);
		if (userMentionsChannel(channel)) continue;
		const detail = String(entry.detail || entry.status).replace(/\.+$/u, "");
		autoLimits.push(`${ACCESS_LIMIT_LABELS[channel]} erişim denemesi tamamlanamadı: ${detail}.`);
	}
	for (const entry of channelStats) {
		if (!entry?.channel || seenFailedChannels.has(entry.channel)) continue;
		if (entry.status !== "blocked" && entry.status !== "error") continue;
		seenFailedChannels.add(entry.channel);
		if (userMentionsChannel(entry.channel)) continue;
		const detail = String(entry.detail || entry.status).replace(/\.+$/u, "");
		autoLimits.push(`${entry.channel} kanalı tamamlanamadı: ${detail}.`);
	}
	const retractedCount = records.filter((record) => isRetractedIntegrity(record.integrity)).length;
	if (retractedCount > 0) {
		autoLimits.push(`${retractedCount} geri çekilmiş kayıt özetten ve çıkarımlardan dışlandı.`);
	}
	const allLimits = [...new Set([...userLimits, ...autoLimits])];
	lines.push("## Sınırlamalar", "");
	for (const limit of allLimits) {
		lines.push(`- ${limit}`);
	}
	lines.push("");

	lines.push("## Sonuç Listesi (azalan alaka)", "");
	if (displayed.length === 0) {
		lines.push("_Bu taramada hiçbir kayıt bulunamadı._", "");
	} else {
		lines.push("| # | Başlık | Yıl | Yayın yeri | Kaynak(lar) | Kimlik | Alaka | Neden |");
		lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
		for (const record of displayed) {
			const rowNum = rowByRecordId.get(record.recordId);
			const score = scoreById.get(record.recordId);
			const summary = summaryById.get(record.recordId);
			const rowLabel = `${rowNum} (${record.recordId})`;
			const badge = isRetractedIntegrity(record.integrity)
				? `${rowLabel} ⚠ geri çekilmiş`
				: (score?.relevance ?? 0) >= QUICK_SCAN_RELEVANCE_THRESHOLD
					? `${rowLabel} ✅`
					: rowLabel;
			const designBadges = formatStudyBadges(record, summary);
			const rawReason = score?.reason ?? "Puanlanmadı (eleme dışı)";
			const reasonCell = designBadges.length > 0 ? `${designBadges.join(" ")} ${rawReason}` : rawReason;
			lines.push(
				`| ${badge} | ${escapeCell(record.title)} | ${record.year ?? "—"} | ${escapeCell(record.venue ?? "—")} | ${escapeCell(record.sources.join(", "))} | ${formatIdentityCell(record)} | ${score ? score.relevance : "—"} | ${escapeCell(reasonCell)} |`,
			);
		}
		lines.push("");
		if (omittedCount > 0) {
			lines.push(
				`_Eşik üstü ${displayedAboveCount} ve eşik altı en yüksek ${displayedBelowCount} kayıt listelendi (toplam ${displayed.length}/${ordered.length}); kalan ${omittedCount} düşük alakalı kayıt gösterilmedi._`,
				"",
			);
		}
	}

	if (Array.isArray(valid.webNotes) && valid.webNotes.length > 0) {
		lines.push("### Web ve Gri Literatür Notları", "");
		for (const note of valid.webNotes) {
			lines.push(`- **${escapeCell(note.title)}** (${note.url}): ${escapeCell(note.keyFinding)}`);
		}
		lines.push("");
	}

	lines.push(
		"## Kapsam Tablosu",
		"",
		renderCoverageTableMarkdown(inventory.channelStats ?? []),
		"",
		`Toplam ham kayıt: **${inventory.rawCount ?? records.length}** · Tekilleştirilmiş tekil çalışma: **${records.length}** · Eşiği geçen (≥${QUICK_SCAN_RELEVANCE_THRESHOLD}): **${passingAll.length}**`,
		"",
		"## Kimlik ve Erişim Günlüğü",
		"",
		renderQueryLogMarkdown(inventory.queryLog ?? []),
		"",
		"## Kaynakça",
		"",
	);

	const activeStyle = citationStyle ? normalizeCitationStyle(citationStyle, "numeric") : "numeric";
	const activeLocale = normalizeCslLocale(locale);

	const scoredDisplayed = displayed.filter((record) => scoreById.has(record.recordId));
	const bibRecords = scoredDisplayed.length > 0 ? scoredDisplayed : displayed;

	if (bibRecords.length === 0) {
		lines.push("_Kayıtlı kaynak yok._", "");
	} else if (activeStyle === "numeric") {
		for (const record of bibRecords) {
			const rowNum = rowByRecordId.get(record.recordId);
			const link = record.doiUrl ?? record.url ?? (record.pmid ? `https://pubmed.ncbi.nlm.nih.gov/${record.pmid}/` : "URL yok");
			const authorText = formatAuthorsShort(record.authors);
			const authorPart = authorText.endsWith(".") ? authorText : `${authorText}.`;
			const cleanBibTitle = escapeCell(record.title).replace(/\.+$/u, "");
			const meta = [
				`${rowNum}. ${authorPart}`,
				`${cleanBibTitle}.`,
				record.venue ? `${escapeCell(record.venue)},` : null,
				record.year ? `${record.year}.` : null,
				link,
				`(bütünlük: ${formatIntegrityBadge(record)})`,
			].filter(Boolean);
			lines.push(meta.join(" "));
		}
		lines.push("");
	} else {
		const formatted = formatBibliography(
			bibRecords.map((record, idx) => ({
				...record,
				title: stripInlineHtmlTags(String(record.title ?? "")),
				id: `__bib_${idx + 1}`,
				citekey: undefined,
				"citation-key": undefined,
			})),
			{ style: activeStyle, locale: activeLocale, nosort: true },
		);
		bibRecords.forEach((record, idx) => {
			const rowNum = rowByRecordId.get(record.recordId) ?? idx + 1;
			const refText = formatted.entries[idx]?.text || escapeCell(record.title);
			const prefix = activeStyle === "ieee" || activeStyle === "vancouver" ? "" : `${rowNum}. `;
			lines.push(`${prefix}${refText} (bütünlük: ${formatIntegrityBadge(record)})`);
		});
		lines.push("");
	}

	const final = lines.join("\n");
	const verification = computeVerificationStatus(inventory, fullTextIds.length);
	const lint = lintRenderedReport(final, {
		requiredHeadings: QUICK_SCAN_REQUIRED_HEADINGS,
		requireCitations: false,
		language: "tr",
	});
	if (!lint.ok) {
		throw new ResearchError(
			"E_QUICK_SCAN_LINT",
			`Üretilen hızlı tarama raporu yapısal denetimden geçemedi:\n- ${lint.errors.map((err) => err.message).join("\n- ")}`,
			{ lint },
		);
	}

	const provenance = buildQuickScanProvenance({
		inventory,
		valid,
		records,
		passingAll,
		scoreById,
		rowByRecordId,
		fullTextIds,
		reportDate,
		verification,
		lint,
	});

	return {
		final,
		provenance,
		digest: sha256(final),
		verificationStatus: verification.status,
		verificationNotes: verification.notes,
		lint,
		stats: {
			rawCount: inventory.rawCount ?? records.length,
			uniqueCount: records.length,
			passingCount: passingAll.length,
			displayedCount: displayed.length,
			fullTextCount: fullTextIds.length,
		},
	};
}

function buildQuickScanProvenance({
	inventory,
	valid,
	records,
	passingAll,
	scoreById,
	rowByRecordId,
	fullTextIds,
	reportDate,
	verification,
	lint,
}) {
	const statsByChannel = new Map((inventory.channelStats ?? []).map((entry) => [entry.channel, entry]));
	const orderedSummaryChannels = [
		...RESEARCH_CHANNELS,
		...EXTENDED_RESEARCH_CHANNELS.filter((channel) => statsByChannel.has(channel)),
		...[...statsByChannel.keys()].filter(
			(channel) =>
				!RESEARCH_CHANNELS.includes(channel) &&
				!EXTENDED_RESEARCH_CHANNELS.includes(channel) &&
				channel !== "web_search" &&
				channel !== "alpha_search",
		),
		"web_search",
		"alpha_search",
	];
	const channelSummaryList = orderedSummaryChannels.map((channel) => {
		const stat = statsByChannel.get(channel);
		return stat ? `${channel}: ${stat.status}${stat.detail ? ` (${stat.detail})` : ""}` : `${channel}: n/a`;
	});
	const doiResolved = {
		existing: records.filter((record) => record.doiResolution === "existing").length,
		arxiv: records.filter((record) => record.doiResolution === "arxiv").length,
		crossref: records.filter((record) => record.doiResolution === "crossref").length,
		openalex: records.filter((record) => record.doiResolution === "openalex").length,
		unresolved: records.filter((record) => record.doiResolution === "unresolved").length,
	};
	const acceptedTitles = passingAll.map((record) => `#${rowByRecordId.get(record.recordId)} ${record.title}`);
	const rejectedRecords = records.filter(
		(record) =>
			isRetractedIntegrity(record.integrity) ||
			(!record.doi && !record.url && !record.pmid && !record.arxivId) ||
			(scoreById.get(record.recordId)?.relevance ?? -1) < QUICK_SCAN_RELEVANCE_THRESHOLD,
	);
	const rejectedOverflow = Math.max(0, rejectedRecords.length - MAX_PROVENANCE_REJECTED);
	const rejectedTitles = rejectedRecords.slice(0, MAX_PROVENANCE_REJECTED).map((record) => {
		const relevance = scoreById.get(record.recordId)?.relevance;
		const reason = isRetractedIntegrity(record.integrity)
			? "geri çekilmiş"
			: relevance == null
				? "puanlanmadı"
				: `alaka ${relevance}`;
		return `${record.recordId} (${reason})`;
	});
	const rejectedSummary = rejectedTitles.length === 0
		? "yok"
		: rejectedOverflow > 0
			? `${rejectedTitles.join("; ")} (+${rejectedOverflow} daha)`
			: rejectedTitles.join("; ");

	const scidbStat = statsByChannel.get("scidb");
	const unpaywallLine = statsByChannel.get("unpaywall");
	const arxivStat = statsByChannel.get("arxiv");

	const provenanceLines = [
		`# Kaynak Kökeni: ${valid.title.trim()}`,
		"",
		`- **Tarih:** ${reportDate}`,
		"- **Komut:** /arastir (hızlı tarama)",
		`- **Taranan kaynaklar:** ${channelSummaryList.join("; ")}`,
		`- **Kimlik tamamlama:** mevcut ${doiResolved.existing}, arXiv ile çözülen ${doiResolved.arxiv}, Crossref ile çözülen ${doiResolved.crossref}, OpenAlex ile çözülen ${doiResolved.openalex}, çözülemeyen ${doiResolved.unresolved}`,
		`- **Erişim denemeleri:** arXiv → ${arxivStat ? `${arxivStat.status} (${arxivStat.detail})` : "n/a"}; SciDB → ${scidbStat ? `${scidbStat.status} (${scidbStat.detail})` : "n/a"}; Unpaywall → ${unpaywallLine ? `${unpaywallLine.status} (${unpaywallLine.detail})` : "n/a"}`,
		`- **Tam metin okunan kayıtlar:** ${fullTextIds.length > 0 ? fullTextIds.join(", ") : "yok"}`,
		`- **Sorgu günlüğü:** outputs/${inventory.slug}-hizli.md içindeki Kimlik ve Erişim Günlüğü tablosu (${(inventory.queryLog ?? []).length} satır)`,
		`- **Bulunan / eşiği geçen:** ${records.length} / ${passingAll.length}`,
		`- **Eşik:** ${QUICK_SCAN_RELEVANCE_THRESHOLD} (model değerlendirmesi)`,
		`- **Kabul edilen kaynaklar:** ${acceptedTitles.length > 0 ? acceptedTitles.join("; ") : "yok"}`,
		`- **Reddedilen/dışlanan kaynaklar:** ${rejectedSummary}`,
		`- **Verification:** ${verification.status}`,
		`- **Doğrulama notları:** ${[...verification.notes, ...lint.warnings.map((w) => w.message)].join(" | ")}`,
		`- **Rapor:** outputs/${inventory.slug}-hizli.md`,
		"",
	];
	return provenanceLines.join("\n");
}
