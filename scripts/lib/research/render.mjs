// Standart araştırma raporu üretimi.
//
// Ajan sentezi yalnız metin ve iddia bağları sağlar; başlıklar, kanıt tablosu,
// çelişkiler, PRISMA akışı, kalite/GRADE kayıtları, kontrol listesi, kaynakça ve
// kaynak kökeni motor tarafından üretilir. Ajanın serbest Markdown'ı final
// dosyaya kopyalanmaz.
import { CHANNEL_LEDGER_RELATIVE } from "./channel-ledger.mjs";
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
	for (const key of ["includedRecordIds", "citedRecordIds"]) {
		if (synthesis[key] !== undefined) {
			if (!Array.isArray(synthesis[key]) || synthesis[key].some((item) => typeof item !== "string" || item.trim().length === 0)) {
				problems.push(`${key} boş olmayan metin dizisi olmalıdır.`);
			}
		}
	}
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
			const hasText = typeof block?.text === "string" && block.text.trim().length > 0;
			const hasTable = Boolean(block?.table && typeof block.table === "object");
			if (!hasText && !hasTable) problems.push(`${where}: metin boş (veya geçerli bir tablo sağlanmalı).`);
			if (block?.kind === "claim") {
				if (!Array.isArray(block.claimIds) || block.claimIds.length === 0) problems.push(`${where}: iddia bloğu en az bir claimId istiyor.`);
				for (const claimId of block.claimIds ?? []) {
					if (claimIds.size > 0 && !claimIds.has(claimId)) problems.push(`${where}: kayıtlı olmayan iddia ${claimId}`);
				}
			}
			if (block?.table) {
				if (!Array.isArray(block.table.headers) || block.table.headers.length === 0 || !Array.isArray(block.table.rows)) {
					problems.push(`${where}: tablo başlık/satır eksik.`);
				}
				if (!Array.isArray(block.table.artifactRefs) || block.table.artifactRefs.length === 0) {
					problems.push(`${where}: sayısal tablo artefakt bağlantısı istiyor.`);
				}
			}
		}
	}
	return { ok: problems.length === 0, problems };
}

const CITE_TOKEN_BRACKET_RE = /^\s*@([\p{L}\p{N}_](?:[\p{L}\p{N}_:./-]*[\p{L}\p{N}_])?)(?:\s*[;,]\s*@([\p{L}\p{N}_](?:[\p{L}\p{N}_:./-]*[\p{L}\p{N}_])?))*\s*$/u;
const QUICK_SCAN_UNUSED_RE = /h[ıi]zl[ıi]\s+taramada\s+kullan[ıi]lmaz/giu;

function isQuickWorkflow(workflow, mode, profileId) {
	return workflow === "hizli" || mode === "hizli" || profileId === "hizli";
}

function normalizeChannelStatsForWorkflow(channelStats, workflow, mode, profileId) {
	if (!Array.isArray(channelStats) || isQuickWorkflow(workflow, mode, profileId)) return channelStats;
	return channelStats.map((entry) => {
		if (!entry || typeof entry !== "object" || typeof entry.detail !== "string") return entry;
		QUICK_SCAN_UNUSED_RE.lastIndex = 0;
		if (!QUICK_SCAN_UNUSED_RE.test(entry.detail)) return entry;
		QUICK_SCAN_UNUSED_RE.lastIndex = 0;
		return { ...entry, detail: entry.detail.replace(QUICK_SCAN_UNUSED_RE, "bu koşuda çalıştırılmadı") };
	});
}

function transformBracketCiteTokens(text, onBracket) {
	if (typeof text !== "string" || !text.includes("[@")) return text;
	const lines = text.split(/\r?\n/u);
	let fence = null;
	const outLines = lines.map((line) => {
		const fenceMatch = line.match(/^ {0,3}(`{3,}|~{3,})/u);
		if (fenceMatch) {
			const mark = fenceMatch[1];
			if (!fence) {
				fence = { char: mark[0], len: mark.length };
				return line;
			}
			if (mark[0] === fence.char && mark.length >= fence.len && line.trim() === mark) {
				fence = null;
				return line;
			}
		}
		if (fence) return line;
		let out = "";
		for (let i = 0; i < line.length; ) {
			if (line[i] === "`") {
				let runEnd = i;
				while (runEnd < line.length && line[runEnd] === "`") runEnd += 1;
				const run = runEnd - i;
				let pos = runEnd;
				let foundEnd = -1;
				while (pos < line.length) {
					if (line[pos] !== "`") { pos += 1; continue; }
					let nextEnd = pos;
					while (nextEnd < line.length && line[nextEnd] === "`") nextEnd += 1;
					if (nextEnd - pos === run) { foundEnd = nextEnd; break; }
					pos = nextEnd;
				}
				const end = foundEnd !== -1 ? foundEnd : runEnd;
				out += line.slice(i, end);
				i = end;
				continue;
			}
			if (line[i] === "[") {
				const closeIdx = line.indexOf("]", i + 1);
				if (closeIdx !== -1) {
					const nextChar = line[closeIdx + 1] ?? "";
					const inner = line.slice(i + 1, closeIdx);
					if (nextChar !== "(" && nextChar !== ":" && !inner.includes("[") && CITE_TOKEN_BRACKET_RE.test(inner)) {
						const ids = inner.split(/[;,]/u).map((seg) => seg.trim().slice(1)).filter(Boolean);
						out += onBracket(ids, line.slice(i, closeIdx + 1));
						i = closeIdx + 1;
						continue;
					}
				}
			}
			out += line[i];
			i += 1;
		}
		return out;
	});
	return outLines.join("\n");
}

function collectSynthesisStrings(synthesis) {
	const texts = [];
	for (const p of synthesis.executiveSummary ?? []) if (typeof p === "string") texts.push(p);
	for (const section of synthesis.sections ?? []) {
		for (const block of section.blocks ?? []) {
			if (typeof block?.text === "string") texts.push(block.text);
			for (const row of block?.table?.rows ?? []) {
				for (const cell of row ?? []) if (typeof cell === "string") texts.push(cell);
			}
		}
	}
	for (const item of synthesis.consensusAndConflicts?.consensus ?? []) if (typeof item === "string") texts.push(item);
	for (const item of synthesis.consensusAndConflicts?.conflicts ?? []) if (typeof item === "string") texts.push(item);
	for (const item of synthesis.evidenceGaps ?? []) if (typeof item === "string") texts.push(item);
	for (const item of synthesis.whatWouldChangeAnswer ?? []) if (typeof item === "string") texts.push(item);
	for (const item of synthesis.openQuestions ?? []) if (typeof item === "string") texts.push(item);
	for (const row of synthesis.profileExtras?.shortcuts ?? []) {
		for (const v of [row?.step, row?.shortcut, row?.compensation, row?.notClaimed]) if (typeof v === "string") texts.push(v);
	}
	for (const row of synthesis.profileExtras?.delta ?? []) {
		for (const v of [row?.item, row?.status, row?.impact]) if (typeof v === "string") texts.push(v);
	}
	return texts;
}

function sourceLookupKeys(source) {
	if (!source || typeof source !== "object") return [];
	const keys = [source.id, source.recordId, ...(Array.isArray(source.aliases) ? source.aliases : [])];
	return keys.filter((key) => typeof key === "string" && key.trim().length > 0).map((key) => key.trim());
}

function resolveSourcesAndCitationTokens(synthesis, allSources, bundle) {
	const exactMap = new Map();
	const lowerMap = new Map();
	for (const source of allSources) {
		for (const trimmed of sourceLookupKeys(source)) {
			if (!exactMap.has(trimmed)) exactMap.set(trimmed, source);
			const lower = trimmed.toLowerCase();
			if (!lowerMap.has(lower)) lowerMap.set(lower, source);
		}
	}
	const lookupSource = (rawId) => {
		const trimmed = String(rawId ?? "").trim();
		if (!trimmed) return undefined;
		return exactMap.get(trimmed) ?? lowerMap.get(trimmed.toLowerCase());
	};

	const tokenOrderedSources = [];
	const tokenSeen = new Set();
	for (const text of collectSynthesisStrings(synthesis)) {
		transformBracketCiteTokens(text, (ids, raw) => {
			for (const id of ids) {
				const found = lookupSource(id);
				if (found && !tokenSeen.has(found)) {
					tokenSeen.add(found);
					tokenOrderedSources.push(found);
				}
			}
			return raw;
		});
	}

	const explicitCited = Array.isArray(synthesis.citedRecordIds)
		? synthesis.citedRecordIds.filter((id) => typeof id === "string" && id.trim().length > 0)
		: [];
	const explicitIncluded = Array.isArray(synthesis.includedRecordIds)
		? synthesis.includedRecordIds.filter((id) => typeof id === "string" && id.trim().length > 0)
		: [];
	const hasExplicitScope = tokenOrderedSources.length > 0 || explicitCited.length > 0 || explicitIncluded.length > 0;

	let scopedSources = allSources;
	if (hasExplicitScope && allSources.length > 0) {
		const selected = [];
		const seen = new Set();
		const pushSource = (src) => {
			if (src && !seen.has(src)) {
				seen.add(src);
				selected.push(src);
			}
		};
		for (const src of tokenOrderedSources) pushSource(src);
		for (const id of explicitCited) pushSource(lookupSource(id));
		for (const id of explicitIncluded) pushSource(lookupSource(id));

		const usedClaimIds = new Set();
		for (const section of synthesis.sections ?? []) {
			for (const block of section.blocks ?? []) {
				if (block?.kind === "claim") {
					for (const cid of block.claimIds ?? []) usedClaimIds.add(cid);
				}
			}
		}
		if (usedClaimIds.size > 0 && Array.isArray(bundle?.assessments)) {
			for (const assessment of bundle.assessments) {
				if (assessment?.assessment !== "assessed") continue;
				if (assessment.verdict !== "supports" && assessment.verdict !== "contradicts") continue;
				if (!usedClaimIds.has(assessment.claimId)) continue;
				pushSource(lookupSource(assessment.sourceId));
			}
		}
		if (selected.length > 0) scopedSources = selected;
	}

	const numByExact = new Map();
	const numByLower = new Map();
	scopedSources.forEach((source, index) => {
		const num = index + 1;
		for (const trimmed of sourceLookupKeys(source)) {
			if (!numByExact.has(trimmed)) numByExact.set(trimmed, num);
			const lower = trimmed.toLowerCase();
			if (!numByLower.has(lower)) numByLower.set(lower, num);
		}
	});
	const resolveText = (text) =>
		transformBracketCiteTokens(text, (ids, raw) => {
			const resolvedNums = [];
			const unresolved = [];
			for (const id of ids) {
				const n = numByExact.get(id) ?? numByLower.get(id.toLowerCase());
				if (n !== undefined) {
					if (!resolvedNums.includes(n)) resolvedNums.push(n);
				} else {
					unresolved.push(`@${id}`);
				}
			}
			if (resolvedNums.length === 0) return raw;
			resolvedNums.sort((a, b) => a - b);
			if (unresolved.length === 0) return `[${resolvedNums.join(", ")}]`;
			return `[${[...resolvedNums.map(String), ...unresolved].join("; ")}]`;
		});

	return { sources: scopedSources, resolveText };
}

/** İddia → kaynak numarası eşlemesi yalnız kayıtlı hükümlerden üretilir. */
export function buildCitationMap(bundle, sources) {
	const order = new Map();
	const orderLower = new Map();
	(sources ?? []).forEach((source, index) => {
		const num = index + 1;
		for (const key of sourceLookupKeys(source)) {
			if (!order.has(key)) order.set(key, num);
			const lower = key.toLowerCase();
			if (!orderLower.has(lower)) orderLower.set(lower, num);
		}
	});
	const byClaim = new Map();
	for (const assessment of bundle?.assessments ?? []) {
		if (assessment.assessment !== "assessed") continue;
		if (assessment.verdict !== "supports" && assessment.verdict !== "contradicts") continue;
		const rawId = typeof assessment.sourceId === "string" ? assessment.sourceId.trim() : "";
		const number = rawId ? (order.get(rawId) ?? orderLower.get(rawId.toLowerCase())) : undefined;
		if (!number) continue;
		const entry = byClaim.get(assessment.claimId) ?? { supports: new Set(), contradicts: new Set() };
		entry[assessment.verdict].add(number);
		byClaim.set(assessment.claimId, entry);
	}
	return byClaim;
}

function extractEmittedCitationNumbers(text) {
	const found = new Set();
	if (typeof text !== "string" || !text.includes("[")) return found;
	const stripped = text.replace(/```[\s\S]*?```/gu, " ").replace(/`[^`]*`/gu, " ");
	for (const match of stripped.matchAll(/\[(\d+(?:\s*[,;]\s*\d+)*)\](?![\(:])/gu)) {
		for (const numMatch of match[1].matchAll(/\d+/gu)) {
			const n = Number.parseInt(numMatch[0], 10);
			if (Number.isInteger(n) && n > 0) found.add(n);
		}
	}
	return found;
}

function citationMarker(entry, alreadyCited) {
	if (!entry) return "";
	const skip = alreadyCited ?? new Set();
	const numbers = [...entry.supports].filter((n) => !skip.has(n)).sort((left, right) => left - right);
	const contradicted = [...entry.contradicts].filter((n) => !skip.has(n)).sort((left, right) => left - right);
	const parts = [];
	if (numbers.length > 0) parts.push(numbers.join(", "));
	if (contradicted.length > 0) parts.push(`çelişki: ${contradicted.join(", ")}`);
	return parts.length > 0 ? ` [${parts.join("; ")}]` : "";
}

function claimBlockMarker(claimIds, citationMap, alreadyCited) {
	const combined = { supports: new Set(), contradicts: new Set() };
	for (const claimId of claimIds ?? []) {
		const entry = citationMap.get(claimId);
		if (!entry) continue;
		for (const n of entry.supports) combined.supports.add(n);
		for (const n of entry.contradicts) combined.contradicts.add(n);
	}
	return citationMarker(combined, alreadyCited);
}

export function normalizePrismaCounts(prisma) {
	if (!prisma || typeof prisma !== "object") return {};
	const src = prisma.counts && typeof prisma.counts === "object" && !Array.isArray(prisma.counts) ? prisma.counts : prisma;
	const pick = (canonical, ...aliases) => {
		if (src[canonical] !== undefined) return src[canonical];
		for (const alias of aliases) {
			if (src[alias] !== undefined) return src[alias];
		}
		return undefined;
	};
	return {
		...src,
		identified: pick("identified", "records_identified"),
		duplicates: pick("duplicates", "duplicates_removed", "records_removed_before_screening"),
		screened: pick("screened", "records_screened"),
		excluded_title_abstract: pick("excluded_title_abstract", "excluded", "records_excluded"),
		reports_sought: pick("reports_sought", "sought", "reports_sought_for_retrieval"),
		not_retrieved: pick("not_retrieved", "reports_not_retrieved"),
		assessed_fulltext: pick("assessed_fulltext", "assessed", "reports_assessed", "reports_assessed_for_eligibility"),
		excluded_fulltext: pick("excluded_fulltext", "excluded_with_reasons", "reports_excluded"),
		included_reports: pick("included_reports", "reports_included"),
		included_studies: pick("included_studies", "studies_included"),
		awaiting: pick("awaiting", "studies_awaiting_classification"),
		pending_retrieval: pick("pending_retrieval"),
	};
}

function prismaSection(prisma) {
	if (!prisma) return null;
	const counts = normalizePrismaCounts(prisma);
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
	const allSources = input.sources ?? [];
	const { sources, resolveText } = resolveSourcesAndCitationTokens(synthesis, allSources, input.bundle);
	const channelStats = normalizeChannelStatsForWorkflow(input.channelStats, input.workflow, input.mode, input.profile?.id);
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
			lines.push(resolveText(paragraph.trim()), "");
		}
	}

	for (const section of synthesis.sections) {
		lines.push(`## ${section.title}`, "");
		for (const block of section.blocks) {
			const rawText = typeof block.text === "string" ? block.text.trim() : "";
			const resolvedText = rawText.length > 0 ? resolveText(rawText) : "";
			const resolvedRows = block.table ? block.table.rows.map((row) => row.map((cell) => resolveText(cell))) : null;
			const alreadyCited = extractEmittedCitationNumbers(
				resolvedText.length > 0 ? resolvedText : (resolvedRows?.flat().join(" ") ?? ""),
			);
			const marker = block.kind === "claim" ? claimBlockMarker(block.claimIds, citationMap, alreadyCited) : "";
			if (resolvedText.length > 0 || marker.length > 0) {
				lines.push(`${resolvedText}${marker}`.trim(), "");
			}
			if (block.table) {
				lines.push(`| ${block.table.headers.map(escapeCell).join(" | ")} |`);
				lines.push(`| ${block.table.headers.map(() => "---").join(" | ")} |`);
				for (const row of resolvedRows) lines.push(`| ${row.map(escapeCell).join(" | ")} |`);
				lines.push("", `_Tablo artefaktları: ${block.table.artifactRefs.map((ref) => `\`${ref}\``).join(", ")}_`, "");
			}
		}
	}

	if (synthesis.consensusAndConflicts) {
		lines.push("## Görüş Birliği ve Çelişkiler", "");
		lines.push("### Görüş Birliği", "");
		bulletList(lines, (synthesis.consensusAndConflicts.consensus ?? []).map(resolveText), "_Kayıtlı görüş birliği maddesi yok._");
		lines.push("### Çelişkiler ve Ayrışmalar", "");
		bulletList(lines, (synthesis.consensusAndConflicts.conflicts ?? []).map(resolveText), "_Kayıtlı çelişki yok._");
	}

	if (Array.isArray(synthesis.evidenceGaps) && synthesis.evidenceGaps.length > 0) {
		lines.push("## Kanıt Boşlukları", "");
		bulletList(lines, synthesis.evidenceGaps.map(resolveText), "_Kanıt boşluğu belirtilmedi._");
	}

	if (Array.isArray(synthesis.whatWouldChangeAnswer) && synthesis.whatWouldChangeAnswer.length > 0) {
		lines.push("## Hangi Yeni Kanıt Yanıtı Değiştirir?", "");
		bulletList(lines, synthesis.whatWouldChangeAnswer.map(resolveText), "_Belirtilmedi._");
	}

	if (Array.isArray(synthesis.openQuestions) && synthesis.openQuestions.length > 0) {
		lines.push("## Açık Sorular", "");
		bulletList(lines, synthesis.openQuestions.map(resolveText), "_Açık soru belirtilmedi._");
	}

	if (synthesis.profileExtras?.shortcuts && synthesis.profileExtras.shortcuts.length > 0) {
		lines.push("## Kısayol ve Kapsam", "");
		lines.push("| Adım | Kısayol | Telafi | İddia Edilmeyen |");
		lines.push("| --- | --- | --- | --- |");
		for (const row of synthesis.profileExtras.shortcuts) {
			lines.push(
				`| ${escapeCell(resolveText(row.step))} | ${escapeCell(resolveText(row.shortcut))} | ${escapeCell(resolveText(row.compensation))} | ${escapeCell(resolveText(row.notClaimed))} |`,
			);
		}
		lines.push("");
	}

	if (synthesis.profileExtras?.delta && synthesis.profileExtras.delta.length > 0) {
		lines.push("## Delta", "");
		lines.push("| Öğe | Durum | Etki |");
		lines.push("| --- | --- | --- |");
		for (const row of synthesis.profileExtras.delta) {
			lines.push(`| ${escapeCell(resolveText(row.item))} | ${escapeCell(resolveText(row.status))} | ${escapeCell(resolveText(row.impact))} |`);
		}
		lines.push("");
	}

	lines.push("## Kanıt durumu", "");
	if (!input.bundle) {
		lines.push("_Kanıt paketi yok; bu rapor doğrulanmış kanıt iddiası taşımaz._", "");
	} else {
		const summary = input.summary ?? {};
		const assessments = Array.isArray(input.bundle.assessments) ? input.bundle.assessments : [];
		const derivedSupports = assessments.filter((item) => item?.assessment === "assessed" && item?.verdict === "supports").length;
		const derivedContradicts = assessments.filter((item) => item?.assessment === "assessed" && item?.verdict === "contradicts").length;
		const derivedDoesNotAddress = assessments.filter((item) => item?.assessment === "assessed" && item?.verdict === "does_not_address").length;
		const derivedUnassessable = assessments.filter((item) => item?.assessment === "unassessable").length;
		lines.push(
			`İddia ${summary.claims ?? input.bundle.claims.length} · Destekliyor ${summary.supports ?? derivedSupports} · Çelişiyor ${summary.contradicts ?? derivedContradicts} · Ele almıyor ${summary.doesNotAddress ?? derivedDoesNotAddress} · Değerlendirilemedi ${summary.unassessable ?? derivedUnassessable}`,
			"",
		);
		lines.push("| İddia | Ajan hükmü | Kaynak | Pasaj |");
		lines.push("| --- | --- | --- | --- |");
		const sourceById = new Map();
		for (const source of sources) {
			for (const key of sourceLookupKeys(source)) {
				if (!sourceById.has(key)) sourceById.set(key, source);
			}
		}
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

	if (Array.isArray(channelStats) && channelStats.length > 0) {
		lines.push("## Kapsam Tablosu", "", renderCoverageTableMarkdown(channelStats), "");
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

	const provenanceChannelStats = input.provenanceChannelStats !== undefined
		? normalizeChannelStatsForWorkflow(input.provenanceChannelStats, input.workflow, input.mode, input.profile?.id)
		: channelStats;
	const provenance = renderProvenance({
		slug: input.slug,
		workflow: input.workflow,
		mode: input.mode,
		topic: input.topic,
		createdAt: input.createdAt,
		planPath: input.planPath,
		steps: input.steps ?? [],
		artifacts: input.artifacts ?? {},
		sources,
		prisma: input.prisma ?? null,
		quality: input.quality,
		scopeNotes: input.scopeNotes,
		inventory: input.inventory,
		validatedEvidence: input.validatedEvidence,
		claimsValidatedPath: input.claimsValidatedPath,
		reviewCommit: input.reviewCommit,
		channelStats: provenanceChannelStats,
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

function summarizeSourceIntegrity(sources) {
	const counts = { verified: 0, retracted: 0, flagged: 0, unknown: 0 };
	for (const source of sources) {
		const status = String(source?.integrity ?? "unknown").toLowerCase();
		if (status === "verified" || status === "ok" || status === "valid" || status === "clean") counts.verified += 1;
		else if (status === "retracted") counts.retracted += 1;
		else if (status === "unknown" || status === "") counts.unknown += 1;
		else counts.flagged += 1;
	}
	const parts = [`toplam ${sources.length}`, `doğrulanan ${counts.verified}`, `geri çekilmiş ${counts.retracted}`];
	if (counts.flagged > 0) parts.push(`uyarılı ${counts.flagged}`);
	parts.push(`bilinmeyen ${counts.unknown}`);
	return parts.join(", ");
}

export function renderProvenance(input) {
	const sources = Array.isArray(input.sources) ? input.sources : [];
	const steps = Array.isArray(input.steps) ? input.steps : [];
	const normalizedChannelStats = normalizeChannelStatsForWorkflow(input.channelStats, input.workflow, input.mode);
	const normalizedPrisma = input.prisma ? normalizePrismaCounts(input.prisma) : null;
	const lines = [`# Kaynak kökeni — ${input.slug}`, ""];
	lines.push(`- İş akışı: ${input.workflow}${input.mode ? ` (${input.mode})` : ""}`);
	if (input.topic) lines.push(`- Konu: ${input.topic}`);
	const dateValue = input.createdAt ?? steps.at(-1)?.committedAt ?? steps[0]?.committedAt ?? null;
	if (dateValue) lines.push(`- Tarih: ${dateValue}`);
	lines.push(`- Komut: /${input.workflow}${input.mode ? ` kip:${input.mode}` : ""}`);
	if (input.topic) lines.push(`- Soru/kapsam: ${input.topic}`);
	const planPath = input.planPath ?? input.artifacts?.plan;
	if (planPath) lines.push(`- Protokol/plan: \`${planPath}\``);
	const queryLogCount = Array.isArray(input.queryLog) ? input.queryLog.length : 0;
	const activeChannelCount = Array.isArray(normalizedChannelStats)
		? normalizedChannelStats.filter((c) => c && c.status && c.status !== "n/a").length
		: 0;
	if (queryLogCount > 0 || activeChannelCount > 0) {
		const parts = [];
		if (queryLogCount > 0) parts.push(`${queryLogCount} sorgu`);
		if (activeChannelCount > 0) parts.push(`${activeChannelCount} etkin kanal`);
		parts.push(`\`${CHANNEL_LEDGER_RELATIVE}\``);
		lines.push(`- Arama günlüğü: ${parts.join(" · ")}`);
	}
	if (input.inventory && typeof input.inventory === "object") {
		const rawCount = typeof input.inventory.rawCount === "number" ? input.inventory.rawCount : null;
		const dupCount = typeof input.inventory.duplicates === "number" ? input.inventory.duplicates : null;
		const uniqueCount = Array.isArray(input.inventory.records) ? input.inventory.records.length : null;
		const parts = [];
		if (rawCount !== null) parts.push(`ham ${rawCount}`);
		if (dupCount !== null) parts.push(`tekrar ${dupCount}`);
		if (uniqueCount !== null) parts.push(`tekil ${uniqueCount}`);
		if (parts.length > 0) lines.push(`- Tekilleştirme: ${parts.join(", ")}`);
	} else if (normalizedPrisma && (normalizedPrisma.identified !== undefined || normalizedPrisma.duplicates !== undefined)) {
		lines.push(`- Tekilleştirme: tanımlanan ${normalizedPrisma.identified ?? "—"}, tekrar ${normalizedPrisma.duplicates ?? "—"}`);
	}
	if (normalizedPrisma) {
		lines.push(
			`- Tarama: taranan ${normalizedPrisma.screened ?? "—"}, başlık/özet dışlanan ${normalizedPrisma.excluded_title_abstract ?? "—"}, tam metin değerlendirilen ${normalizedPrisma.assessed_fulltext ?? "—"}, dahil rapor ${normalizedPrisma.included_reports ?? "—"}`,
		);
	}
	if (Array.isArray(input.quality) && input.quality.length > 0) {
		const tools = [...new Set(input.quality.map((q) => q?.tool).filter(Boolean))];
		lines.push(`- Kalite değerlendirmesi: ${input.quality.length} kayıt${tools.length > 0 ? ` (${tools.join(", ")})` : ""}`);
	}
	lines.push(`- Bütünlük: ${summarizeSourceIntegrity(sources)}`);
	if (Array.isArray(input.scopeNotes) && input.scopeNotes.length > 0) {
		lines.push(`- Doyma/durdurma: ${input.scopeNotes.join(" | ")}`);
	}
	const verdictParts = [];
	if (input.validatedEvidence?.verdict) verdictParts.push(`kanıt: ${input.validatedEvidence.verdict}`);
	if (input.reviewCommit?.review?.decision) verdictParts.push(`inceleme: ${input.reviewCommit.review.decision}`);
	const verifyRef = input.claimsValidatedPath ?? input.artifacts?.verification;
	if (verifyRef) verdictParts.push(`\`${verifyRef}\``);
	if (verdictParts.length > 0) lines.push(`- Verification: ${verdictParts.join(" · ")}`);
	lines.push(`- Rapor: \`${input.artifacts?.final ?? `outputs/${input.slug}.md`}\``);
	lines.push("");
	lines.push("## Commit zinciri", "");
	if (steps.length === 0) {
		lines.push("_Commit kaydı yok._", "");
	} else {
		for (const step of steps) lines.push(`- ${step.id}: \`${step.commitHash}\` (${step.commitPath})`);
		lines.push("");
	}
	lines.push("## Kaynaklar", "");
	if (sources.length === 0) {
		lines.push("_Kaynak yok._", "");
	} else {
		for (const source of sources) {
			lines.push(`- ${source.id}: ${source.title}${source.url ? ` — ${source.url}` : " (yerel)"} · bütünlük: ${source.integrity ?? "unknown"}`);
		}
		lines.push("");
	}
	if (Array.isArray(normalizedChannelStats) && normalizedChannelStats.length > 0) {
		lines.push("## Kapsam Özeti", "", renderCoverageTableMarkdown(normalizedChannelStats), "");
	}
	if (normalizedPrisma) {
		lines.push("## PRISMA sayıları", "", `\`${JSON.stringify(normalizedPrisma)}\``, "");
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
