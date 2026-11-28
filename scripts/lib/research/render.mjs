// Standart araştırma raporu üretimi.
//
// Ajan sentezi yalnız metin ve iddia bağları sağlar; başlıklar, kanıt tablosu,
// çelişkiler, PRISMA akışı, kalite/GRADE kayıtları, kontrol listesi, kaynakça ve
// kaynak kökeni motor tarafından üretilir. Ajanın serbest Markdown'ı final
// dosyaya kopyalanmaz.
import { formatBibliography, normalizeCitationStyle, normalizeCslLocale } from "./csl-formatter.mjs";
import { renderCoverageTableMarkdown, renderQueryLogMarkdown } from "./inventory.mjs";
import { lintRenderedReport } from "./output-linter.mjs";
import { ResearchError, sha256 } from "./workspace.mjs";

export const SYNTHESIS_SCHEMA_VERSION = 1;
export const BLOCK_KINDS = ["claim", "context", "limitation"];

const KAPSAM_LABEL = {
	full_text: "tam metin",
	abstract: "özet",
	selected_passages: "seçili pasajlar",
	snippet: "arama parçası",
};

function escapeCell(value) {
	return String(value ?? "")
		.replace(/\r?\n/gu, " ")
		.replace(/\s+/gu, " ")
		.replace(/\|/gu, "\\|")
		.trim();
}

function bulletList(lines, items, emptyText) {
	if (items.length === 0) {
		lines.push(emptyText, "");
		return;
	}
	for (const item of items) lines.push(`- ${item}`);
	lines.push("");
}

/** Ajan sentezini yapısal olarak doğrular: iddia bağları kayıtlı olmalı. */
export function validateSynthesis(synthesis, options = {}) {
	const problems = [];
	if (typeof synthesis !== "object" || synthesis === null) return { ok: false, problems: ["Sentez bir nesne olmalı."] };
	if (synthesis.schemaVersion !== SYNTHESIS_SCHEMA_VERSION) problems.push(`Desteklenmeyen sentez sürümü: ${String(synthesis.schemaVersion)}`);
	if (typeof synthesis.title !== "string" || synthesis.title.trim().length === 0) problems.push("Başlık boş.");
	if (!Array.isArray(synthesis.sections) || synthesis.sections.length === 0) {
		problems.push("Sentez bölümleri boş.");
		return { ok: problems.length === 0, problems };
	}
	const claimIds = new Set(options.claimIds ?? []);
	for (const [sectionIndex, section] of synthesis.sections.entries()) {
		if (typeof section?.title !== "string" || section.title.trim().length === 0) problems.push(`Bölüm ${sectionIndex + 1}: başlık boş.`);
		if (!Array.isArray(section?.blocks) || section.blocks.length === 0) {
			problems.push(`Bölüm ${sectionIndex + 1}: blok yok.`);
			continue;
		}
		for (const [blockIndex, block] of section.blocks.entries()) {
			const where = `Bölüm ${sectionIndex + 1} blok ${blockIndex + 1}`;
			if (!BLOCK_KINDS.includes(block?.kind)) problems.push(`${where}: blockKind geçersiz.`);
			if (typeof block?.text !== "string" || block.text.trim().length === 0) problems.push(`${where}: metin boş.`);
			if (block?.kind === "claim") {
				if (!Array.isArray(block.claimIds) || block.claimIds.length === 0) problems.push(`${where}: iddia bloğu en az bir claimId istiyor.`);
				for (const claimId of block.claimIds ?? []) {
					if (claimIds.size > 0 && !claimIds.has(claimId)) problems.push(`${where}: kayıtlı olmayan iddia ${claimId}`);
				}
			}
			if (block?.table) {
				if (!Array.isArray(block.table.headers) || !Array.isArray(block.table.rows)) problems.push(`${where}: tablo başlık/satır eksik.`);
				if (!Array.isArray(block.table.artifactRefs) || block.table.artifactRefs.length === 0) {
					problems.push(`${where}: sayısal tablo artefakt bağlantısı istiyor.`);
				}
			}
		}
	}
	return { ok: problems.length === 0, problems };
}

/** İddia → kaynak numarası eşlemesi yalnız kayıtlı hükümlerden üretilir. */
export function buildCitationMap(bundle, sources) {
	const order = new Map(sources.map((source, index) => [source.id, index + 1]));
	const byClaim = new Map();
	for (const assessment of bundle?.assessments ?? []) {
		if (assessment.assessment !== "assessed") continue;
		if (assessment.verdict !== "supports" && assessment.verdict !== "contradicts") continue;
		const number = order.get(assessment.sourceId);
		if (!number) continue;
		const entry = byClaim.get(assessment.claimId) ?? { supports: new Set(), contradicts: new Set() };
		entry[assessment.verdict].add(number);
		byClaim.set(assessment.claimId, entry);
	}
	return byClaim;
}

function citationMarker(entry) {
	if (!entry) return "";
	const numbers = [...entry.supports].sort((left, right) => left - right);
	const contradicted = [...entry.contradicts].sort((left, right) => left - right);
	const parts = [];
	if (numbers.length > 0) parts.push(numbers.join(", "));
	if (contradicted.length > 0) parts.push(`çelişki: ${contradicted.join(", ")}`);
	return parts.length > 0 ? ` [${parts.join("; ")}]` : "";
}

function prismaSection(prisma) {
	if (!prisma) return null;
	const counts = prisma.counts ?? prisma;
	return [
		["Tanımlanan kayıt", counts.identified],
		["Tekrar (duplicate)", counts.duplicates],
		["Tarama (screened)", counts.screened],
		["Başlık/özet dışlanan", counts.excluded_title_abstract],
		["Tam metni aranan rapor", counts.reports_sought],
		["Elde edilemeyen (E9)", counts.not_retrieved],
		["Tam metin değerlendirilen", counts.assessed_fulltext],
		["Tam metin dışlanan", counts.excluded_fulltext],
		["Dahil edilen rapor", counts.included_reports],
		["Dahil edilen çalışma", counts.included_studies === null ? "bilinmiyor (studyId bağı eksik)" : counts.included_studies],
		["Bekleyen / çözülmemiş", counts.awaiting],
		["Bekleyen erişim", counts.pending_retrieval],
	];
}

function qualitySection(quality) {
	if (!Array.isArray(quality) || quality.length === 0) return null;
	return quality.map((item) => ({
		tool: item.tool,
		version: item.version ?? "—",
		reportId: item.reportId,
		domains: (item.domains ?? []).map((domain) => `${domain.id}: ${domain.judgment}`),
		assessor: item.assessor?.id ?? "—",
	}));
}

function gradeSection(grade) {
	if (!Array.isArray(grade) || grade.length === 0) return null;
	return grade.map((row) => ({
		comparison: row.comparisonId,
		outcome: row.outcomeId,
		timepoint: row.timepoint,
		certainty: row.applicability === "not_applicable" ? "uygulanamaz" : row.certainty,
		reason: row.reason ?? "",
		contributing: (row.contributingReportIds ?? []).join(", "),
	}));
}

function checklistSection(checklists) {
	if (!Array.isArray(checklists) || checklists.length === 0) return null;
	const grouped = new Map();
	for (const record of checklists) {
		const key = record.standard;
		const list = grouped.get(key) ?? [];
		list.push(record);
		grouped.set(key, list);
	}
	return [...grouped].map(([standard, records]) => ({
		standard,
		met: records.filter((record) => record.status === "met").length,
		partial: records.filter((record) => record.status === "partial").length,
		notApplicable: records.filter((record) => record.status === "not_applicable").length,
		items: records.map((record) => ({ itemId: record.itemId, status: record.status })),
	}));
}

/**
 * Motor üretimli rapor. Deterministik: zaman damgası ve rastgelelik yoktur.
 */
export function renderResearchReport(input) {
	const synthesis = input.synthesis;
	const problems = validateSynthesis(synthesis, { claimIds: input.bundle?.claims?.map((claim) => claim.id) });
	if (!problems.ok) {
		throw new ResearchError("E_SYNTHESIS_INVALID", `Sentez yapısal olarak geçersiz:\n- ${problems.problems.join("\n- ")}`);
	}
	const sources = input.sources ?? [];
	const citationMap = buildCitationMap(input.bundle, sources);
	const lines = [];
	lines.push(`# ${synthesis.title}`, "");
	const profile = input.profile ? `${input.profile.label} (${input.profile.id})` : "—";
	lines.push(`- Profil: ${profile}`);
	lines.push(`- İş akışı: ${input.workflow}${input.mode ? ` (${input.mode})` : ""}`);
	if (input.topic) lines.push(`- Konu: ${input.topic}`);
	lines.push("");

	if (Array.isArray(synthesis.executiveSummary) && synthesis.executiveSummary.length > 0) {
		lines.push("## Yönetici Özeti", "");
		for (const paragraph of synthesis.executiveSummary) {
			lines.push(paragraph.trim(), "");
		}
	}

	for (const section of synthesis.sections) {
		lines.push(`## ${section.title}`, "");
		for (const block of section.blocks) {
			const marker =
				block.kind === "claim"
					? block.claimIds.map((claimId) => citationMarker(citationMap.get(claimId))).filter(Boolean).join("")
					: "";
			lines.push(`${block.text.trim()}${marker}`, "");
			if (block.table) {
				lines.push(`| ${block.table.headers.map(escapeCell).join(" | ")} |`);
				lines.push(`| ${block.table.headers.map(() => "---").join(" | ")} |`);
				for (const row of block.table.rows) lines.push(`| ${row.map(escapeCell).join(" | ")} |`);
				lines.push("", `_Tablo artefaktları: ${block.table.artifactRefs.map((ref) => `\`${ref}\``).join(", ")}_`, "");
			}
		}
	}

	if (synthesis.consensusAndConflicts) {
		lines.push("## Görüş Birliği ve Çelişkiler", "");
		lines.push("### Görüş Birliği", "");
		bulletList(lines, synthesis.consensusAndConflicts.consensus ?? [], "_Kayıtlı görüş birliği maddesi yok._");
		lines.push("### Çelişkiler ve Ayrışmalar", "");
		bulletList(lines, synthesis.consensusAndConflicts.conflicts ?? [], "_Kayıtlı çelişki yok._");
	}

	if (Array.isArray(synthesis.evidenceGaps) && synthesis.evidenceGaps.length > 0) {
		lines.push("## Kanıt Boşlukları", "");
		bulletList(lines, synthesis.evidenceGaps, "_Kanıt boşluğu belirtilmedi._");
	}

	if (Array.isArray(synthesis.whatWouldChangeAnswer) && synthesis.whatWouldChangeAnswer.length > 0) {
		lines.push("## Hangi Yeni Kanıt Yanıtı Değiştirir?", "");
		bulletList(lines, synthesis.whatWouldChangeAnswer, "_Belirtilmedi._");
	}

	if (Array.isArray(synthesis.openQuestions) && synthesis.openQuestions.length > 0) {
		lines.push("## Açık Sorular", "");
		bulletList(lines, synthesis.openQuestions, "_Açık soru belirtilmedi._");
	}

	if (synthesis.profileExtras?.shortcuts && synthesis.profileExtras.shortcuts.length > 0) {
		lines.push("## Kısayol ve Kapsam", "");
		lines.push("| Adım | Kısayol | Telafi | İddia Edilmeyen |");
		lines.push("| --- | --- | --- | --- |");
		for (const row of synthesis.profileExtras.shortcuts) {
			lines.push(`| ${escapeCell(row.step)} | ${escapeCell(row.shortcut)} | ${escapeCell(row.compensation)} | ${escapeCell(row.notClaimed)} |`);
		}
		lines.push("");
	}

	if (synthesis.profileExtras?.delta && synthesis.profileExtras.delta.length > 0) {
		lines.push("## Delta", "");
		lines.push("| Öğe | Durum | Etki |");
		lines.push("| --- | --- | --- |");
		for (const row of synthesis.profileExtras.delta) {
			lines.push(`| ${escapeCell(row.item)} | ${escapeCell(row.status)} | ${escapeCell(row.impact)} |`);
		}
		lines.push("");
	}

	lines.push("## Kanıt durumu", "");
	if (!input.bundle) {
		lines.push("_Kanıt paketi yok; bu rapor doğrulanmış kanıt iddiası taşımaz._", "");
	} else {
		const summary = input.summary ?? {};
		lines.push(
			`İddia ${summary.claims ?? input.bundle.claims.length} · Destekliyor ${summary.supports ?? 0} · Çelişiyor ${summary.contradicts ?? 0} · Ele almıyor ${summary.doesNotAddress ?? 0} · Değerlendirilemedi ${summary.unassessable ?? 0}`,
			"",
		);
		lines.push("| İddia | Ajan hükmü | Kaynak | Pasaj |");
		lines.push("| --- | --- | --- | --- |");
		const sourceById = new Map(sources.map((source) => [source.id, source]));
		for (const assessment of input.bundle.assessments) {
			const source = sourceById.get(assessment.sourceId);
			lines.push(
				`| \`${escapeCell(assessment.claimId)}\` | ${escapeCell(assessment.assessment === "unassessable" ? "erişilemedi / değerlendirilemedi" : assessment.verdict)} | ${escapeCell(source?.title ?? assessment.sourceId)} | ${escapeCell((assessment.passageRefs ?? []).join(", ") || "—")} |`,
			);
		}
		lines.push("");
	}

	lines.push("## Çelişkili kanıt", "");
	const contradictions = (input.bundle?.assessments ?? []).filter((assessment) => assessment.verdict === "contradicts");
	bulletList(
		lines,
		contradictions.map((assessment) => `\`${assessment.claimId}\` ↔ ${assessment.sourceId}: ${escapeCell(assessment.rationale)}`),
		"_Kayıtlı çelişki yok._",
	);

	lines.push("## Kapsam ve erişim sınırlamaları", "");
	const limitations = [];
	for (const assessment of input.bundle?.assessments ?? []) {
		if (assessment.assessment === "unassessable") limitations.push(`\`${assessment.claimId}\` / ${assessment.sourceId}: ${escapeCell(assessment.rationale)} (erişilemedi)`);
		if (assessment.scope === "abstract") limitations.push(`\`${assessment.claimId}\`: yalnız özet kapsamı`);
		if (assessment.scope === "selected_passages") limitations.push(`\`${assessment.claimId}\`: yalnız seçili pasajlar, tam metin değil`);
	}
	for (const item of input.scopeNotes ?? []) limitations.push(item);
	bulletList(lines, [...new Set(limitations)], "_Ek kapsam sınırlaması kaydedilmedi._");

	const prismaRows = prismaSection(input.prisma);
	if (prismaRows) {
		lines.push("## PRISMA akışı", "");
		lines.push("| Ölçüt | Sayı |");
		lines.push("| --- | --- |");
		for (const [label, value] of prismaRows) lines.push(`| ${label} | ${escapeCell(value)} |`);
		lines.push("");
		if (input.prisma?.problems?.length > 0) {
			lines.push("**Aritmetik uyarıları:**");
			for (const problem of input.prisma.problems) lines.push(`- ${problem}`);
			lines.push("");
		}
	}

	const quality = qualitySection(input.quality);
	if (quality) {
		lines.push("## Kalite değerlendirmesi", "");
		lines.push("| Araç | Sürüm | Rapor | Alan yargıları | Değerlendirici |");
		lines.push("| --- | --- | --- | --- | --- |");
		for (const item of quality) {
			lines.push(`| ${escapeCell(item.tool)} | ${escapeCell(item.version)} | ${escapeCell(item.reportId)} | ${escapeCell(item.domains.join("; "))} | ${escapeCell(item.assessor)} |`);
		}
		lines.push("", "_Bu yargılar ajan değerlendirmesidir; motor yalnız kayıt ve kanıt bağlantısını denetler._", "");
	}

	const grade = gradeSection(input.grade);
	if (grade) {
		lines.push("## GRADE / kanıt özeti", "");
		lines.push("| Karşılaştırma | Sonuç | Zaman | Kesinlik | Katkıda bulunan raporlar |");
		lines.push("| --- | --- | --- | --- | --- |");
		for (const row of grade) {
			lines.push(`| ${escapeCell(row.comparison)} | ${escapeCell(row.outcome)} | ${escapeCell(row.timepoint)} | ${escapeCell(row.certainty)} | ${escapeCell(row.contributing)} |`);
		}
		lines.push("");
	}

	const checklists = checklistSection(input.checklists);
	if (checklists) {
		lines.push("## Kontrol listesi kayıtları", "");
		for (const group of checklists) {
			lines.push(`- ${group.standard}: met ${group.met}, kısmi ${group.partial}, uygulanamaz ${group.notApplicable} (${group.items.length} madde kayıtlı)`);
		}
		lines.push("", "_Kontrol listesi kayıtları resmi uygunluk onayı değildir; yalnız kayıt tamlığı denetlenir._", "");
	}

	if (Array.isArray(input.channelStats) && input.channelStats.length > 0) {
		lines.push("## Kapsam Tablosu", "", renderCoverageTableMarkdown(input.channelStats), "");
	}

	if (Array.isArray(input.queryLog) && input.queryLog.length > 0) {
		lines.push("## Kimlik ve Erişim Günlüğü", "", renderQueryLogMarkdown(input.queryLog), "");
	}

	const citationStyle = input.citationStyle ? normalizeCitationStyle(input.citationStyle, "numeric") : "numeric";
	const locale = normalizeCslLocale(input.locale);

	lines.push("## Kaynakça", "");
	if (sources.length === 0) {
		lines.push("_Kayıtlı kaynak yok._", "");
	} else if (citationStyle === "numeric") {
		sources.forEach((source, index) => {
			const parts = [`${index + 1}. ${escapeCell(source.title)}`];
			if (Array.isArray(source.authors) && source.authors.length > 0) {
				const authorStr = source.authors.length === 1 ? source.authors[0] : `${source.authors[0]} ve ark.`;
				parts.push(escapeCell(authorStr));
			}
			if (source.venue) parts.push(escapeCell(source.venue));
			if (source.year) parts.push(String(source.year));
			if (source.url) parts.push(source.url);
			if (source.doi) parts.push(`doi:${source.doi}`);
			if (source.arxivId) parts.push(`arXiv:${source.arxivId}`);
			if (source.pmid) parts.push(`PMID:${source.pmid}`);
			if (!source.url) parts.push(`(yerel kaynak: ${escapeCell(source.localLabel ?? "dış URL yok")})`);
			const integrityBadge = source.integrity === "retracted" ? "⚠ geri çekilmiş (retracted)" : (source.integrity ?? "unknown");
			parts.push(`bütünlük: ${integrityBadge}`);
			lines.push(parts.join(" — "));
		});
		lines.push("");
	} else {
		const formatted = formatBibliography(
			sources.map((source, idx) => ({
				...source,
				id: `__bib_${idx + 1}`,
				citekey: undefined,
				"citation-key": undefined,
			})),
			{ style: citationStyle, locale, nosort: true },
		);
		sources.forEach((source, index) => {
			const refText = formatted.entries[index]?.text || escapeCell(source.title);
			const prefix = citationStyle === "ieee" || citationStyle === "vancouver" ? "" : `${index + 1}. `;
			const localNote = !source.url ? ` — (yerel kaynak: ${escapeCell(source.localLabel ?? "dış URL yok")})` : "";
			const integrityBadge = source.integrity === "retracted" ? "⚠ geri çekilmiş (retracted)" : (source.integrity ?? "unknown");
			lines.push(`${prefix}${refText}${localNote} — bütünlük: ${integrityBadge}`);
		});
		lines.push("");
	}

	lines.push("## Program kontrolü", "");
	lines.push(
		"Bu rapor motor tarafından üretildi. Motor kayıt, pasaj, kapsam ve sayı tutarlılığını denetler; bilimsel doğruluğu doğrulamaz. Ajan hükmü sütunları KATIP ajanlarının değerlendirmesidir.",
		"",
	);

	const final = `${lines.join("\n")}`;
	const requireCitations = input.workflow === "literatur" && (input.mode === "sistemli" || input.profile?.id === "sistemli");
	const lint = lintRenderedReport(final, {
		requiredHeadings: [],
		requireCitations,
		language: "tr",
	});
	if (requireCitations && sources.length === 0) {
		lint.errors.push({
			code: "E_LINT_MISSING_CITATIONS",
			message: "Sistemli inceleme raporu en az bir kaynak ve metin içi sayısal atıf ([1]) içermelidir.",
		});
		lint.ok = false;
	}
	if (!lint.ok) {
		throw new ResearchError(
			"E_REPORT_LINT",
			`Üretilen rapor yapısal denetimden geçemedi:\n- ${lint.errors.map((err) => err.message).join("\n- ")}`,
			{ lint },
		);
	}

	const provenance = renderProvenance({
		slug: input.slug,
		workflow: input.workflow,
		mode: input.mode,
		topic: input.topic,
		steps: input.steps ?? [],
		artifacts: input.artifacts ?? {},
		sources,
		prisma: input.prisma ?? null,
		channelStats: input.channelStats,
		queryLog: input.queryLog,
		lintWarnings: lint.warnings,
	});
	let verification = input.verification ?? "_Kanıt doğrulama raporu bulunamadı._\n";
	if (lint.warnings.length > 0) {
		const warnLines = [
			"",
			"## Kalite ve Üslup Notları",
			"",
			...lint.warnings.map((w) => `- [${w.code}] ${w.message}`),
			"",
		].join("\n");
		verification = `${verification.trimEnd()}\n${warnLines}`;
	}
	return {
		final,
		provenance,
		verification,
		digest: sha256(final),
		lint,
	};
}

export function renderProvenance(input) {
	const lines = [`# Kaynak kökeni — ${input.slug}`, ""];
	lines.push(`- İş akışı: ${input.workflow}${input.mode ? ` (${input.mode})` : ""}`);
	if (input.topic) lines.push(`- Konu: ${input.topic}`);
	lines.push("");
	lines.push("## Commit zinciri", "");
	if ((input.steps ?? []).length === 0) {
		lines.push("_Commit kaydı yok._", "");
	} else {
		for (const step of input.steps) lines.push(`- ${step.id}: \`${step.commitHash}\` (${step.commitPath})`);
		lines.push("");
	}
	lines.push("## Kaynaklar", "");
	if ((input.sources ?? []).length === 0) {
		lines.push("_Kaynak yok._", "");
	} else {
		for (const source of input.sources) {
			lines.push(`- ${source.id}: ${source.title}${source.url ? ` — ${source.url}` : " (yerel)"} · bütünlük: ${source.integrity ?? "unknown"}`);
		}
		lines.push("");
	}
	if (Array.isArray(input.channelStats) && input.channelStats.length > 0) {
		lines.push("## Kapsam Özeti", "", renderCoverageTableMarkdown(input.channelStats), "");
	}
	if (input.prisma) {
		lines.push("## PRISMA sayıları", "", `\`${JSON.stringify(input.prisma.counts ?? input.prisma)}\``, "");
	}
	if (Array.isArray(input.lintWarnings) && input.lintWarnings.length > 0) {
		lines.push("## Kalite ve Üslup Notları", "");
		for (const warning of input.lintWarnings) {
			lines.push(`- [${warning.code}] ${warning.message}`);
		}
		lines.push("");
	}
	lines.push("## Sınır", "", "Bu dosya bilimsel doğruluk onayı değildir; kayıt ve bağlantı denetiminin izidir.", "");
	return lines.join("\n");
}

export { KAPSAM_LABEL as SNAPSHOT_SCOPE_LABELS };
