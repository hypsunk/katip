// `/tekrarla` ve `/oneri` yardımcı belge şemaları/şablonları, tüm yardımcı komutlar
// için ortak `.provenance.md` üreticisi ve `[N]` atıf aralığı denetimi.
import { Type } from "typebox";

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

function formatAuxSourceLine(s, idx) {
	const parts = [s.title.trim()];
	if (Array.isArray(s.authors) && s.authors.length > 0) parts.push(s.authors.join(", "));
	if (typeof s.venue === "string" && s.venue.trim()) parts.push(s.venue.trim());
	if (typeof s.year === "number" && Number.isInteger(s.year)) parts.push(String(s.year));
	if (typeof s.doi === "string" && s.doi.trim()) parts.push(`doi:${s.doi.trim()}`);
	parts.push(s.url.trim());
	return `${idx + 1}. ${parts.join(" — ")}`;
}

export const TEKRARLA_SCHEMA = Type.Object(
	{
		schemaVersion: Type.Literal(1),
		title: Type.String({ minLength: 1, maxLength: 300 }),
		paperRef: Type.String({ minLength: 1, maxLength: 1000 }),
		repoRef: Type.String({ minLength: 1, maxLength: 1000 }),
		date: Type.Optional(Type.String({ minLength: 1, maxLength: 40 })),
		environment: Type.String({ minLength: 1, maxLength: 1500 }),
		claimsMatrix: Type.Array(
			Type.Object(
				{
					claim: Type.String({ minLength: 1 }),
					dataset: Type.String({ minLength: 1 }),
					metric: Type.String({ minLength: 1 }),
					codePath: Type.String({ minLength: 1 }),
					status: Type.String({ minLength: 1 }),
				},
				{ additionalProperties: false },
			),
			{ minItems: 1, maxItems: 80 },
		),
		checks: Type.Array(Type.String({ minLength: 1 }), { maxItems: 50 }),
		rawOutputPaths: Type.Array(Type.String({ minLength: 1 }), { maxItems: 50 }),
		gaps: Type.Array(Type.String({ minLength: 1 }), { maxItems: 50 }),
		sources: Type.Array(SOURCE_LINK_SCHEMA, { minItems: 1, maxItems: 100 }),
	},
	{ additionalProperties: false },
);

function escapeCell(value) {
	return String(value ?? "").replace(/\r?\n/gu, " ").replace(/\s+/gu, " ").replace(/\|/gu, "\\|").trim();
}

export function renderTekrarla(p, date) {
	const lines = [
		`# Tekrarlama Raporu: ${p.title.trim()}`,
		"",
		`- **Tarih:** ${p.date ?? date}`,
		`- **Makale:** ${p.paperRef.trim()}`,
		`- **Depo:** ${p.repoRef.trim()}`,
		`- **Ortam:** ${p.environment.trim()}`,
		"",
		"## İddia ve Kod Eşleme Matrisi",
		"",
		"| İddia / Sonuç | Veri Kümesi | Ölçüt | Kod Yolu | Durum |",
		"| --- | --- | --- | --- | --- |",
		...p.claimsMatrix.map(
			(row) => `| ${escapeCell(row.claim)} | ${escapeCell(row.dataset)} | ${escapeCell(row.metric)} | \`${escapeCell(row.codePath)}\` | ${escapeCell(row.status)} |`,
		),
		"",
		"## Doğrulama Kontrolleri",
		"",
		...(p.checks.length > 0 ? p.checks.map((c) => `- ${c.trim()}`) : ["- _Kontrol kaydedilmedi._"]),
		"",
		"## Ham Çıktı Yolları",
		"",
		...(p.rawOutputPaths.length > 0 ? p.rawOutputPaths.map((r) => `- \`${r.trim()}\``) : ["- _Ham çıktı yolu yok._"]),
		"",
		"## Eksikler ve Sınırlılıklar",
		"",
		...(p.gaps.length > 0 ? p.gaps.map((g) => `- ${g.trim()}`) : ["- _Eksik belirtilmedi._"]),
		"",
		"## Kaynaklar",
		"",
		...p.sources.map((s, idx) => `${idx + 1}. ${s.title.trim()} — ${s.url.trim()}`),
		"",
	];
	return {
		markdown: lines.join("\n"),
		requiredHeadings: ["İddia ve Kod Eşleme Matrisi", "Doğrulama Kontrolleri", "Ham Çıktı Yolları", "Eksikler ve Sınırlılıklar", "Kaynaklar"],
	};
}

export const ONERI_SCHEMA = Type.Object(
	{
		schemaVersion: Type.Literal(1),
		title: Type.String({ minLength: 1, maxLength: 300 }),
		degreeLevel: Type.Union([
			Type.Literal("yüksek lisans"),
			Type.Literal("doktora"),
			Type.Literal("makale"),
		]),
		date: Type.Optional(Type.String({ minLength: 1, maxLength: 40 })),
		problemStatement: Type.String({ minLength: 1, maxLength: 6000 }),
		purposeAndSignificance: Type.String({ minLength: 1, maxLength: 6000 }),
		researchQuestions: Type.Array(Type.String({ minLength: 1, maxLength: 1500 }), { minItems: 1, maxItems: 20 }),
		hypothesesOrAssumptions: Type.Array(Type.String({ minLength: 1, maxLength: 1500 }), { maxItems: 20 }),
		literatureGapSummary: Type.String({ minLength: 1, maxLength: 8000 }),
		methodologyPlan: Type.String({ minLength: 1, maxLength: 8000 }),
		ethicsAndKvkkChecklist: Type.Object(
			{
				ethicsApprovalRequired: Type.Boolean(),
				kvkkScope: Type.String({ minLength: 1, maxLength: 2000 }),
				informedConsentPlan: Type.String({ minLength: 1, maxLength: 2000 }),
				dataRetentionPlan: Type.String({ minLength: 1, maxLength: 2000 }),
				notes: Type.Optional(Type.String({ minLength: 1, maxLength: 2000 })),
			},
			{ additionalProperties: false },
		),
		timeline: Type.Array(
			Type.Object(
				{
					phase: Type.String({ minLength: 1, maxLength: 300 }),
					period: Type.String({ minLength: 1, maxLength: 120 }),
					deliverable: Type.String({ minLength: 1, maxLength: 1000 }),
				},
				{ additionalProperties: false },
			),
			{ minItems: 1, maxItems: 30 },
		),
		expectedContributions: Type.Array(Type.String({ minLength: 1, maxLength: 1500 }), { maxItems: 20 }),
		limitations: Type.Array(Type.String({ minLength: 1, maxLength: 1500 }), { maxItems: 20 }),
		sources: Type.Array(SOURCE_LINK_SCHEMA, { minItems: 1, maxItems: 150 }),
	},
	{ additionalProperties: false },
);

const DEGREE_LEVEL_LABELS = {
	"yüksek lisans": "Yüksek Lisans",
	doktora: "Doktora",
	makale: "Makale",
};

export function renderOneri(p, date) {
	const degreeLabel = DEGREE_LEVEL_LABELS[p.degreeLevel] ?? p.degreeLevel;
	const ethics = p.ethicsAndKvkkChecklist;
	const ethicsRows = [
		`| Etik Kurul Onayı | ${ethics.ethicsApprovalRequired ? "Gerekli (başvuru planlanmalı)" : "Gerekmiyor (muafiyet gerekçesi belgelenmelidir)"} |`,
		`| KVKK Kapsamı | ${escapeCell(ethics.kvkkScope)} |`,
		`| Aydınlatılmış Onam Planı | ${escapeCell(ethics.informedConsentPlan)} |`,
		`| Veri Saklama ve Anonimleştirme Planı | ${escapeCell(ethics.dataRetentionPlan)} |`,
	];
	if (ethics.notes) {
		ethicsRows.push(`| Ek Etik / KVKK Notları | ${escapeCell(ethics.notes)} |`);
	}

	const lines = [
		`# Tez ve Araştırma Önerisi: ${p.title.trim()}`,
		"",
		`- **Düzey:** ${degreeLabel}`,
		`- **Tarih:** ${p.date ?? date}`,
		"",
		"## Problem Durumu",
		"",
		p.problemStatement.trim(),
		"",
		"## Amaç ve Önem",
		"",
		p.purposeAndSignificance.trim(),
		"",
		"## Araştırma Soruları",
		"",
		...p.researchQuestions.map((q, idx) => `${idx + 1}. ${q.trim()}`),
		"",
		"## Hipotezler / Varsayımlar",
		"",
		...(p.hypothesesOrAssumptions.length > 0
			? p.hypothesesOrAssumptions.map((h) => `- ${h.trim()}`)
			: ["- _Özel hipotez veya varsayım belirtilmedi._"]),
		"",
		"## Literatür Boşluğu",
		"",
		p.literatureGapSummary.trim(),
		"",
		"## Yöntem Planı",
		"",
		p.methodologyPlan.trim(),
		"",
		"## Etik Kurul ve KVKK Kontrol Listesi",
		"",
		"| Kontrol Maddesi | Durum / Plan |",
		"| --- | --- |",
		...ethicsRows,
		"",
		"## Zaman Çizelgesi",
		"",
		"| Aşama | Dönem | Çıktı / Teslimat |",
		"| --- | --- | --- |",
		...p.timeline.map((row) => `| ${escapeCell(row.phase)} | ${escapeCell(row.period)} | ${escapeCell(row.deliverable)} |`),
		"",
		"## Beklenen Katkılar",
		"",
		...(p.expectedContributions.length > 0
			? p.expectedContributions.map((c) => `- ${c.trim()}`)
			: ["- _Beklenen katkı belirtilmedi._"]),
		"",
		"## Sınırlılıklar",
		"",
		...(p.limitations.length > 0
			? p.limitations.map((l) => `- ${l.trim()}`)
			: ["- _Sınırlılık belirtilmedi._"]),
		"",
		"## Kaynakça",
		"",
		...p.sources.map((s, idx) => formatAuxSourceLine(s, idx)),
		"",
	];
	return {
		markdown: lines.join("\n"),
		requiredHeadings: [
			"Problem Durumu",
			"Amaç ve Önem",
			"Araştırma Soruları",
			"Hipotezler / Varsayımlar",
			"Literatür Boşluğu",
			"Yöntem Planı",
			"Etik Kurul ve KVKK Kontrol Listesi",
			"Zaman Çizelgesi",
			"Beklenen Katkılar",
			"Sınırlılıklar",
			"Kaynakça",
		],
	};
}

export function renderAuxiliaryProvenance({ docKind, slug, payload, date }) {
	const sources = Array.isArray(payload?.sources) ? payload.sources : [];
	const lines = [
		`# Kaynak Kökeni (${docKind}) — ${slug}`,
		"",
		`- **Tarih:** ${payload?.date ?? date}`,
		`- **Belge Türü:** ${docKind}`,
		`- **Başlık:** ${String(payload?.title ?? slug).trim()}`,
		"",
		"## Kaynak Listesi",
		"",
		...(sources.length > 0
			? sources.map((s, idx) => `${idx + 1}. ${String(s.title ?? "").trim()} — ${String(s.url ?? "").trim()}`)
			: ["_Kaynak kaydedilmedi._"]),
		"",
		"## Sınır",
		"",
		"Bu dosya yapılandırılmış yardımcı komut çıktısının kaynak bağlantısı izidir; bilimsel doğruluk sertifikası değildir.",
		"",
	];
	return lines.join("\n");
}

/** Metin içi `[N]` atıflarının `sources` dizisi sınırları içinde kalmasını denetler. */
export function checkAuxiliaryCitationBounds(markdown, sourceCount) {
	const errors = [];
	if (!markdown || !Number.isInteger(sourceCount)) return errors;
	const withoutSources = markdown.split(/^##\s+(?:Kaynaklar|Kaynakça)\b/mu)[0] ?? markdown;
	const seen = new Set();
	for (const match of withoutSources.matchAll(/\[(\d+(?:\s*,\s*\d+)*)\]/gu)) {
		for (const numStr of match[1].split(",")) {
			const n = Number.parseInt(numStr.trim(), 10);
			if (!Number.isFinite(n) || n < 1 || n > sourceCount) {
				if (!seen.has(n)) {
					seen.add(n);
					errors.push({
						code: "E_AUX_CITATION_OUT_OF_RANGE",
						message: `Metin içi atıf [${n}] geçerli kaynak aralığı (1..${sourceCount}) dışında.`,
					});
				}
			}
		}
	}
	return errors;
}
