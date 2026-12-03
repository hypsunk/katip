// Yardımcı araştırma komutları (`/ozetle`, `/karsilastir`, `/denetle`, `/incele`,
// `/tarif`, `/taslak`, `/tekrarla`, `/oneri`) için birleşik TypeBox şemaları,
// onarım doğrulaması ve deterministik Markdown + köken üreticisi.
import { Type } from "typebox";

import { formatRepairFeedback, normalizeEnumFields, parseTolerantJson } from "./normalize-json.mjs";
import { lintRenderedReport } from "./output-linter.mjs";
import {
	ONERI_SCHEMA,
	TEKRARLA_SCHEMA,
	checkAuxiliaryCitationBounds,
	formatAuxSourceLine,
	renderAuxiliaryProvenance,
	renderOneri,
	renderTekrarla,
	sanitizeSectionBody,
} from "./render-auxiliary-extra.mjs";
import { ResearchError, sha256 } from "./workspace.mjs";

export const AUXILIARY_DOC_KINDS = ["ozet", "karsilastir", "denetle", "incele", "tarif", "taslak", "tekrarla", "oneri"];

const SOURCE_LINK_SCHEMA = Type.Object(
	{
		title: Type.String({ minLength: 1, maxLength: 500 }),
		url: Type.String({ minLength: 1, maxLength: 2048 }),
		authors: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 200 }), { maxItems: 30 })),
		year: Type.Optional(Type.Integer({ minimum: 1400, maximum: 2100 })),
		doi: Type.Optional(Type.String({ minLength: 1, maxLength: 300 })),
		venue: Type.Optional(Type.String({ minLength: 1, maxLength: 400 })),
	},
	{ additionalProperties: false },
);

export const AUXILIARY_DOC_SCHEMAS = {
	ozet: Type.Object(
		{
			schemaVersion: Type.Literal(1),
			title: Type.String({ minLength: 1, maxLength: 300 }),
			source: Type.String({ minLength: 1, maxLength: 1000 }),
			date: Type.Optional(Type.String({ minLength: 1, maxLength: 40 })),
			tierLabel: Type.String({ minLength: 1, maxLength: 120 }),
			claims: Type.Array(Type.String({ minLength: 1, maxLength: 2000 }), { minItems: 1, maxItems: 20 }),
			context: Type.String({ minLength: 1, maxLength: 4000 }),
			keyPoints: Type.Array(Type.String({ minLength: 1, maxLength: 2000 }), { minItems: 1, maxItems: 20 }),
			method: Type.Optional(Type.String({ minLength: 1, maxLength: 6000 })),
			limitations: Type.Array(Type.String({ minLength: 1, maxLength: 2000 }), { maxItems: 30 }),
			nextQuestions: Type.Array(Type.String({ minLength: 1, maxLength: 1500 }), { minItems: 1, maxItems: 10 }),
			assessment: Type.String({ minLength: 1, maxLength: 3000 }),
			sources: Type.Array(SOURCE_LINK_SCHEMA, { minItems: 1, maxItems: 50 }),
			coverageGaps: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 1000 }), { maxItems: 100 })),
		},
		{ additionalProperties: false },
	),
	karsilastir: Type.Object(
		{
			schemaVersion: Type.Literal(1),
			title: Type.String({ minLength: 1, maxLength: 300 }),
			topic: Type.String({ minLength: 1, maxLength: 500 }),
			date: Type.Optional(Type.String({ minLength: 1, maxLength: 40 })),
			matrix: Type.Array(
				Type.Object(
					{
						source: Type.String({ minLength: 1 }),
						claim: Type.String({ minLength: 1 }),
						evidenceType: Type.String({ minLength: 1 }),
						caveats: Type.String({ minLength: 1 }),
						confidence: Type.String({ minLength: 1 }),
					},
					{ additionalProperties: false },
				),
				{ minItems: 1, maxItems: 100 },
			),
			consensus: Type.Array(Type.String({ minLength: 1 }), { maxItems: 40 }),
			disagreements: Type.Array(Type.String({ minLength: 1 }), { maxItems: 40 }),
			uncertainties: Type.Array(Type.String({ minLength: 1 }), { maxItems: 40 }),
			diagramMermaid: Type.Optional(Type.String({ minLength: 1, maxLength: 8000 })),
			sources: Type.Array(SOURCE_LINK_SCHEMA, { minItems: 1, maxItems: 100 }),
		},
		{ additionalProperties: false },
	),
	denetle: Type.Object(
		{
			schemaVersion: Type.Literal(1),
			title: Type.String({ minLength: 1, maxLength: 300 }),
			paperRef: Type.String({ minLength: 1, maxLength: 1000 }),
			repoRef: Type.String({ minLength: 1, maxLength: 1000 }),
			date: Type.Optional(Type.String({ minLength: 1, maxLength: 40 })),
			summary: Type.String({ minLength: 1, maxLength: 4000 }),
			checks: Type.Array(
				Type.Object(
					{
						claim: Type.String({ minLength: 1 }),
						reported: Type.String({ minLength: 1 }),
						actualCode: Type.String({ minLength: 1 }),
						status: Type.Union([
							Type.Literal("uyumlu"),
							Type.Literal("uyumsuz"),
							Type.Literal("eksik"),
							Type.Literal("belirsiz"),
						]),
						risk: Type.String({ minLength: 1 }),
					},
					{ additionalProperties: false },
				),
				{ minItems: 1, maxItems: 100 },
			),
			missingCode: Type.Array(Type.String({ minLength: 1 }), { maxItems: 50 }),
			unclearDefaults: Type.Array(Type.String({ minLength: 1 }), { maxItems: 50 }),
			reproductionRisks: Type.Array(Type.String({ minLength: 1 }), { maxItems: 50 }),
			sources: Type.Array(SOURCE_LINK_SCHEMA, { minItems: 1, maxItems: 100 }),
		},
		{ additionalProperties: false },
	),
	incele: Type.Object(
		{
			schemaVersion: Type.Literal(1),
			title: Type.String({ minLength: 1, maxLength: 300 }),
			documentRef: Type.String({ minLength: 1, maxLength: 1000 }),
			date: Type.Optional(Type.String({ minLength: 1, maxLength: 40 })),
			verificationStatus: Type.Optional(
				Type.Union([Type.Literal("PASS"), Type.Literal("PASS WITH NOTES"), Type.Literal("BLOCKED")]),
			),
			blockedReason: Type.Optional(Type.String({ minLength: 1, maxLength: 2000 })),
			overallAssessment: Type.String({ minLength: 1, maxLength: 4000 }),
			strengths: Type.Array(Type.String({ minLength: 1 }), { maxItems: 40 }),
			criticalIssues: Type.Array(
				Type.Object(
					{
						id: Type.String({ minLength: 1 }),
						text: Type.String({ minLength: 1 }),
						section: Type.Optional(Type.String()),
						quote: Type.Optional(Type.String()),
					},
					{ additionalProperties: false },
				),
				{ maxItems: 50 },
			),
			majorIssues: Type.Array(
				Type.Object(
					{
						id: Type.String({ minLength: 1 }),
						text: Type.String({ minLength: 1 }),
						section: Type.Optional(Type.String()),
						quote: Type.Optional(Type.String()),
					},
					{ additionalProperties: false },
				),
				{ maxItems: 50 },
			),
			minorIssues: Type.Array(
				Type.Object(
					{
						id: Type.String({ minLength: 1 }),
						text: Type.String({ minLength: 1 }),
						section: Type.Optional(Type.String()),
						quote: Type.Optional(Type.String()),
					},
					{ additionalProperties: false },
				),
				{ maxItems: 50 },
			),
			reproducibility: Type.String({ minLength: 1, maxLength: 4000 }),
			recommendation: Type.String({ minLength: 1, maxLength: 3000 }),
			sources: Type.Array(SOURCE_LINK_SCHEMA, { minItems: 1, maxItems: 100 }),
		},
		{ additionalProperties: false },
	),
	tarif: Type.Object(
		{
			schemaVersion: Type.Literal(1),
			title: Type.String({ minLength: 1, maxLength: 300 }),
			targetTask: Type.String({ minLength: 1, maxLength: 1000 }),
			date: Type.Optional(Type.String({ minLength: 1, maxLength: 40 })),
			recommendation: Type.String({ minLength: 1, maxLength: 3000 }),
			recipes: Type.Array(
				Type.Object(
					{
						name: Type.String({ minLength: 1 }),
						source: Type.String({ minLength: 1 }),
						result: Type.String({ minLength: 1 }),
						dataset: Type.String({ minLength: 1 }),
						method: Type.String({ minLength: 1 }),
						hyperparameters: Type.String({ minLength: 1 }),
						compute: Type.String({ minLength: 1 }),
						codeOrDocs: Type.String({ minLength: 1 }),
						status: Type.Union([
							Type.Literal("verified"),
							Type.Literal("unverified"),
							Type.Literal("blocked"),
							Type.Literal("inferred"),
						]),
					},
					{ additionalProperties: false },
				),
				{ minItems: 1, maxItems: 30 },
			),
			datasetNotes: Type.Array(Type.String({ minLength: 1 }), { maxItems: 40 }),
			implementationPlan: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 30 }),
			knownGaps: Type.Array(Type.String({ minLength: 1 }), { maxItems: 40 }),
			sources: Type.Array(SOURCE_LINK_SCHEMA, { minItems: 1, maxItems: 100 }),
			rejectedSources: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: 50 })),
		},
		{ additionalProperties: false },
	),
	taslak: Type.Object(
		{
			schemaVersion: Type.Literal(1),
			title: Type.String({ minLength: 1, maxLength: 300 }),
			date: Type.Optional(Type.String({ minLength: 1, maxLength: 40 })),
			abstract: Type.String({ minLength: 1, maxLength: 4000 }),
			problemStatement: Type.String({ minLength: 1, maxLength: 6000 }),
			relatedWork: Type.String({ minLength: 1, maxLength: 10000 }),
			methodOrSynthesis: Type.String({ minLength: 1, maxLength: 12000 }),
			evidenceOrExperiments: Type.String({ minLength: 1, maxLength: 12000 }),
			limitations: Type.String({ minLength: 1, maxLength: 6000 }),
			conclusion: Type.String({ minLength: 1, maxLength: 4000 }),
			tables: Type.Optional(
				Type.Array(
					Type.Object(
						{
							title: Type.String({ minLength: 1 }),
							headers: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
							rows: Type.Array(Type.Array(Type.String())),
							provenanceRef: Type.String({ minLength: 1 }),
						},
						{ additionalProperties: false },
					),
					{ maxItems: 20 },
				),
			),
			sources: Type.Array(SOURCE_LINK_SCHEMA, { minItems: 1, maxItems: 150 }),
		},
		{ additionalProperties: false },
	),
	tekrarla: TEKRARLA_SCHEMA,
	oneri: ONERI_SCHEMA,
};

const AUX_ENUM_RULES = {
	status: {
		uyumlu: "uyumlu",
		uyumsuz: "uyumsuz",
		eksik: "eksik",
		belirsiz: "belirsiz",
		verified: "verified",
		doğrulandı: "verified",
		dogrulandi: "verified",
		unverified: "unverified",
		doğrulanmadı: "unverified",
		dogrulanmadi: "unverified",
		blocked: "blocked",
		engellendi: "blocked",
		inferred: "inferred",
		çıkarım: "inferred",
		cikarim: "inferred",
	},
	verificationStatus: {
		pass: "PASS",
		"pass with notes": "PASS WITH NOTES",
		blocked: "BLOCKED",
	},
	degreeLevel: {
		"yüksek lisans": "yüksek lisans",
		"yuksek lisans": "yüksek lisans",
		"yüksek-lisans": "yüksek lisans",
		"yuksek-lisans": "yüksek lisans",
		yl: "yüksek lisans",
		doktora: "doktora",
		phd: "doktora",
		makale: "makale",
	},
};

function escapeCell(value) {
	return String(value ?? "")
		.replace(/\r?\n/gu, " ")
		.replace(/\s+/gu, " ")
		.replace(/\|/gu, "\\|")
		.trim();
}

function pushBullets(lines, items, emptyText) {
	if (!Array.isArray(items) || items.length === 0) {
		lines.push(emptyText, "");
		return;
	}
	for (const item of items) lines.push(`- ${item.trim()}`);
	lines.push("");
}

function pushSources(lines, sources) {
	lines.push("## Kaynaklar", "");
	sources.forEach((src, idx) => {
		lines.push(formatAuxSourceLine(src, idx));
	});
	lines.push("");
}

export function validateAuxiliaryDoc(docKind, raw) {
	if (!AUXILIARY_DOC_KINDS.includes(docKind)) {
		const msg = `Geçersiz docKind "${String(docKind)}". Geçerli değerler: ${AUXILIARY_DOC_KINDS.join(", ")}.`;
		return { ok: false, value: null, errors: [{ path: "/docKind", message: msg }], feedback: msg };
	}
	const parsed = parseTolerantJson(raw);
	if (!parsed.ok) {
		return { ok: false, value: null, errors: [{ path: "/", message: parsed.error }], feedback: parsed.error };
	}
	if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
		const msg = "Belge yükü (payload) JSON nesnesi olmalıdır.";
		return { ok: false, value: null, errors: [{ path: "/", message: msg }], feedback: msg };
	}
	const normalized = normalizeEnumFields(
		{ ...parsed.value },
		AUX_ENUM_RULES,
		{ stripNullStrings: true, stripEmptyStrings: true },
	);
	if (normalized.schemaVersion === undefined || normalized.schemaVersion === "1") {
		normalized.schemaVersion = 1;
	}
	const check = formatRepairFeedback(AUXILIARY_DOC_SCHEMAS[docKind], normalized);
	if (!check.ok) {
		return { ok: false, value: null, errors: check.errors, feedback: check.feedback };
	}
	return { ok: true, value: normalized, errors: [], feedback: "" };
}

function renderOzet(p, date) {
	const lines = [
		`# Özet: ${p.title.trim()}`,
		"",
		`**Kaynak:** ${p.source.trim()}`,
		`**Tarih:** ${p.date ?? date}`,
		`**Kademe:** ${p.tierLabel.trim()}`,
		"",
		"## Temel İddialar",
		"",
	];
	pushBullets(lines, p.claims, "_İddia yok._");
	lines.push("## Alan Bağlamı", "", sanitizeSectionBody(p.context, "Alan Bağlamı"), "", "## Teknik Kilit Noktalar", "");
	pushBullets(lines, p.keyPoints, "_Belirtilmedi._");
	if (p.method) lines.push("## İlk İlkelerden Yöntem", "", sanitizeSectionBody(p.method, "İlk İlkelerden Yöntem"), "");
	lines.push("## Sınırlılıklar", "");
	pushBullets(lines, p.limitations, "_Belirtilmedi._");
	lines.push("## Sonraki Araştırma Soruları", "");
	p.nextQuestions.forEach((q, idx) => lines.push(`${idx + 1}. ${q.trim()}`));
	lines.push("", "## Değerlendirme", "", sanitizeSectionBody(p.assessment, "Değerlendirme"), "");
	pushSources(lines, p.sources);
	if (Array.isArray(p.coverageGaps) && p.coverageGaps.length > 0) {
		lines.push("## Kapsama Boşlukları", "");
		pushBullets(lines, p.coverageGaps, "");
	}
	return {
		markdown: lines.join("\n"),
		requiredHeadings: ["Temel İddialar", "Alan Bağlamı", "Teknik Kilit Noktalar", "Sınırlılıklar", "Sonraki Araştırma Soruları", "Değerlendirme", "Kaynaklar"],
	};
}

function renderKarsilastir(p, date) {
	const lines = [
		`# Karşılaştırma: ${p.title.trim()}`,
		"",
		`- **Konu:** ${p.topic.trim()}`,
		`- **Tarih:** ${p.date ?? date}`,
		"",
		"## Karşılaştırma Matrisi",
		"",
		"| Kaynak | Temel İddia | Kanıt Türü | Çekinceler | Güven |",
		"| --- | --- | --- | --- | --- |",
	];
	for (const row of p.matrix) {
		lines.push(`| ${escapeCell(row.source)} | ${escapeCell(row.claim)} | ${escapeCell(row.evidenceType)} | ${escapeCell(row.caveats)} | ${escapeCell(row.confidence)} |`);
	}
	lines.push("", "## Uzlaşı", "");
	pushBullets(lines, p.consensus, "_Kayıtlı uzlaşı yok._");
	lines.push("## Görüş Ayrılığı", "");
	pushBullets(lines, p.disagreements, "_Kayıtlı görüş ayrılığı yok._");
	lines.push("## Belirsizlikler", "");
	pushBullets(lines, p.uncertainties, "_Kayıtlı belirsizlik yok._");
	if (p.diagramMermaid) {
		lines.push("## Yöntem / Mimari Karşılaştırması", "", "```mermaid", p.diagramMermaid.trim(), "```", "");
	}
	pushSources(lines, p.sources);
	return {
		markdown: lines.join("\n"),
		requiredHeadings: ["Karşılaştırma Matrisi", "Uzlaşı", "Görüş Ayrılığı", "Belirsizlikler", "Kaynaklar"],
	};
}

function renderDenetle(p, date) {
	const lines = [
		`# Kod ve Makale Denetimi: ${p.title.trim()}`,
		"",
		`- **Makale:** ${p.paperRef.trim()}`,
		`- **Depo:** ${p.repoRef.trim()}`,
		`- **Tarih:** ${p.date ?? date}`,
		"",
		"## Özet",
		"",
		sanitizeSectionBody(p.summary, "Özet"),
		"",
		"## İddia ve Kod Karşılaştırması",
		"",
		"| İddia / Yöntem | Bildirilen | Gerçek Kod | Durum | Risk |",
		"| --- | --- | --- | --- | --- |",
	];
	for (const row of p.checks) {
		lines.push(`| ${escapeCell(row.claim)} | ${escapeCell(row.reported)} | ${escapeCell(row.actualCode)} | ${escapeCell(row.status)} | ${escapeCell(row.risk)} |`);
	}
	lines.push("", "## Eksik Kod ve Yapılandırma", "");
	pushBullets(lines, p.missingCode, "_Eksik kod bildirilmedi._");
	lines.push("## Belirsiz Varsayılan Değerler", "");
	pushBullets(lines, p.unclearDefaults, "_Belirsiz varsayılan değer bildirilmedi._");
	lines.push("## Tekrarlanabilirlik Riskleri", "");
	pushBullets(lines, p.reproductionRisks, "_Ek tekrarlanabilirlik riski yok._");
	pushSources(lines, p.sources);
	return {
		markdown: lines.join("\n"),
		requiredHeadings: ["Özet", "İddia ve Kod Karşılaştırması", "Eksik Kod ve Yapılandırma", "Belirsiz Varsayılan Değerler", "Tekrarlanabilirlik Riskleri", "Kaynaklar"],
	};
}

function renderIncele(p, date) {
	const lines = [
		`# İnceleme: ${p.title.trim()}`,
		"",
		`- **Belge:** ${p.documentRef.trim()}`,
		`- **Tarih:** ${p.date ?? date}`,
	];
	if (p.verificationStatus) {
		lines.push(`- **Verification:** ${p.verificationStatus}${p.blockedReason ? ` — ${p.blockedReason.trim()}` : ""}`);
	}
	lines.push("", "## Genel Değerlendirme", "", sanitizeSectionBody(p.overallAssessment, "Genel Değerlendirme"), "", "## Güçlü Yönler", "");
	pushBullets(lines, p.strengths, "_Belirtilmedi._");

	const pushIssues = (heading, items) => {
		lines.push(`## ${heading}`, "");
		if (!items || items.length === 0) {
			lines.push("_Bulgu yok._", "");
			return;
		}
		for (const item of items) {
			const loc = item.section ? ` (${item.section.trim()})` : "";
			lines.push(`- [${item.id}]${loc} ${item.text.trim()}`);
			if (item.quote) lines.push(`  > "${item.quote.trim()}"`);
		}
		lines.push("");
	};
	pushIssues("Kritik Sorunlar", p.criticalIssues);
	pushIssues("Önemli Sorunlar", p.majorIssues);
	pushIssues("Küçük Sorunlar", p.minorIssues);
	lines.push("## Tekrarlanabilirlik ve Doğrulama", "", sanitizeSectionBody(p.reproducibility, "Tekrarlanabilirlik ve Doğrulama"), "", "## Öneri", "", sanitizeSectionBody(p.recommendation, "Öneri"), "");
	pushSources(lines, p.sources);
	return {
		markdown: lines.join("\n"),
		requiredHeadings: ["Genel Değerlendirme", "Güçlü Yönler", "Kritik Sorunlar", "Önemli Sorunlar", "Küçük Sorunlar", "Tekrarlanabilirlik ve Doğrulama", "Öneri", "Kaynaklar"],
	};
}

function renderTarif(p, slug, date) {
	const reportDate = p.date ?? date;
	const lines = [
		`# Eğitim Tarifleri: ${p.title.trim()}`,
		"",
		`- **Hedef Görev:** ${p.targetTask.trim()}`,
		`- **Tarih:** ${reportDate}`,
		"",
		"## Öneri",
		"",
		sanitizeSectionBody(p.recommendation, "Öneri"),
		"",
		"## Sıralı Tarif Tablosu",
		"",
		"| Tarif | Kaynak | Sonuç | Veri Kümesi | Yöntem | Hiperparametreler | Hesaplama | Kod / Belge | Durum |",
		"| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
	];
	for (const r of p.recipes) {
		lines.push(`| ${escapeCell(r.name)} | ${escapeCell(r.source)} | ${escapeCell(r.result)} | ${escapeCell(r.dataset)} | ${escapeCell(r.method)} | ${escapeCell(r.hyperparameters)} | ${escapeCell(r.compute)} | ${escapeCell(r.codeOrDocs)} | ${escapeCell(r.status)} |`);
	}
	lines.push("", "## Veri Kümesi Notları", "");
	pushBullets(lines, p.datasetNotes, "_Ek veri kümesi notu yok._");
	lines.push("## Uygulama Planı", "");
	p.implementationPlan.forEach((step, idx) => lines.push(`${idx + 1}. ${step.trim()}`));
	lines.push("", "## Bilinen Boşluklar", "");
	pushBullets(lines, p.knownGaps, "_Bilinen boşluk yok._");
	pushSources(lines, p.sources);

	const provLines = [
		`# Kaynak Kökeni: ${p.title.trim()}`,
		"",
		`- **Tarih:** ${reportDate}`,
		`- **Komut:** /tarif`,
		`- **Hedef:** ${p.targetTask.trim()}`,
		`- **Tarif sayısı:** ${p.recipes.length}`,
		`- **Doğrulanan (` + "`verified`" + `):** ${p.recipes.filter((r) => r.status === "verified").length}`,
		`- **Rapor:** outputs/${withDocSuffix(slug, "-recipe")}.md`,
		"",
		"## İncelenen Kaynaklar",
		"",
		...p.sources.map((s, idx) => `${idx + 1}. ${s.title.trim()} — ${s.url.trim()}`),
		"",
	];
	if (Array.isArray(p.rejectedSources) && p.rejectedSources.length > 0) {
		provLines.push("## Reddedilen / Kapsam Dışı Kaynaklar", "");
		pushBullets(provLines, p.rejectedSources, "");
	}

	return {
		markdown: lines.join("\n"),
		provenance: provLines.join("\n"),
		requiredHeadings: ["Öneri", "Sıralı Tarif Tablosu", "Veri Kümesi Notları", "Uygulama Planı", "Bilinen Boşluklar", "Kaynaklar"],
	};
}

function renderTaslak(p, date) {
	const lines = [
		`# ${p.title.trim()}`,
		"",
		`- **Tarih:** ${p.date ?? date}`,
		"",
		"## Özet",
		"",
		sanitizeSectionBody(p.abstract, "Özet"),
		"",
		"## Problem Tanımı",
		"",
		sanitizeSectionBody(p.problemStatement, "Problem Tanımı"),
		"",
		"## İlgili Çalışmalar",
		"",
		sanitizeSectionBody(p.relatedWork, "İlgili Çalışmalar"),
		"",
		"## Yöntem / Sentez",
		"",
		sanitizeSectionBody(p.methodOrSynthesis, "Yöntem / Sentez"),
		"",
		"## Kanıt ve Deneyler",
		"",
		sanitizeSectionBody(p.evidenceOrExperiments, "Kanıt ve Deneyler"),
		"",
	];
	if (Array.isArray(p.tables) && p.tables.length > 0) {
		for (const tbl of p.tables) {
			lines.push(`### ${tbl.title.trim()}`, "");
			lines.push(`| ${tbl.headers.map(escapeCell).join(" | ")} |`);
			lines.push(`| ${tbl.headers.map(() => "---").join(" | ")} |`);
			for (const row of tbl.rows) lines.push(`| ${row.map(escapeCell).join(" | ")} |`);
			lines.push("", `_Kaynak kökeni: \`${tbl.provenanceRef.trim()}\`_`, "");
		}
	}
	lines.push("## Sınırlılıklar", "", sanitizeSectionBody(p.limitations, "Sınırlılıklar"), "", "## Sonuç", "", sanitizeSectionBody(p.conclusion, "Sonuç"), "");
	pushSources(lines, p.sources);
	return {
		markdown: lines.join("\n"),
		requiredHeadings: ["Özet", "Problem Tanımı", "İlgili Çalışmalar", "Yöntem / Sentez", "Kanıt ve Deneyler", "Sınırlılıklar", "Sonuç", "Kaynaklar"],
	};
}

function withDocSuffix(slug, suffix) {
	return slug.toLowerCase().endsWith(suffix) ? slug : `${slug}${suffix}`;
}

export function renderAuxiliaryDoc({ docKind, slug, payload, date }) {
	const checked = validateAuxiliaryDoc(docKind, payload);
	if (!checked.ok) {
		throw new ResearchError("E_AUX_INVALID", checked.feedback, { errors: checked.errors });
	}
	const reportDate = date ?? new Date().toISOString().slice(0, 10);
	const p = checked.value;

	const pathByKind = {
		ozet: `outputs/${withDocSuffix(slug, "-summary")}.md`,
		karsilastir: `outputs/${withDocSuffix(slug, "-comparison")}.md`,
		denetle: `outputs/${withDocSuffix(slug, "-audit")}.md`,
		incele: `outputs/${withDocSuffix(slug, "-review")}.md`,
		tarif: `outputs/${withDocSuffix(slug, "-recipe")}.md`,
		taslak: `papers/${slug}.md`,
		tekrarla: `outputs/${withDocSuffix(slug, "-reproduction")}.md`,
		oneri: `outputs/${withDocSuffix(slug, "-oneri")}.md`,
	};

	let rendered;
	if (docKind === "ozet") rendered = renderOzet(p, reportDate);
	else if (docKind === "karsilastir") rendered = renderKarsilastir(p, reportDate);
	else if (docKind === "denetle") rendered = renderDenetle(p, reportDate);
	else if (docKind === "incele") rendered = renderIncele(p, reportDate);
	else if (docKind === "tarif") rendered = renderTarif(p, slug, reportDate);
	else if (docKind === "tekrarla") rendered = renderTekrarla(p, reportDate);
	else if (docKind === "oneri") rendered = renderOneri(p, reportDate);
	else rendered = renderTaslak(p, reportDate);

	const sourceCount = Array.isArray(p.sources) ? p.sources.length : 0;
	const lint = lintRenderedReport(rendered.markdown, {
		requiredHeadings: rendered.requiredHeadings,
		requireCitations: false,
		language: "tr",
		...(docKind === "ozet" && sourceCount === 1 ? { mode: "ozet" } : {}),
	});
	const citationErrors = checkAuxiliaryCitationBounds(rendered.markdown, sourceCount, { docKind });
	if (!lint.ok || citationErrors.length > 0) {
		const allErrors = [...lint.errors, ...citationErrors];
		throw new ResearchError(
			"E_AUX_LINT",
			`Üretilen ${docKind} belgesi yapısal denetimden geçemedi:\n- ${allErrors.map((e) => e.message).join("\n- ")}`,
			{ lint: { ...lint, ok: false, errors: allErrors } },
		);
	}

	const provenance = rendered.provenance ?? renderAuxiliaryProvenance({ docKind, slug, payload: p, date: reportDate });
	const defaultProvenancePath = `${pathByKind[docKind].replace(/\.md$/u, "")}.provenance.md`;

	return {
		markdown: rendered.markdown,
		provenance,
		defaultOutputPath: pathByKind[docKind],
		defaultProvenancePath,
		digest: sha256(rendered.markdown),
		lint,
	};
}
