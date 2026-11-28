// `katip_arastirma` için yapısal TypeBox şemaları ve doğrulama hata yanıtlarına
// eklenecek minimal JSON iskelet ipuçları.
import { Type } from "typebox";

const NUM_OR_STR = Type.Union([Type.Number(), Type.String()]);
const STR_ARRAY = Type.Array(Type.String());
const OPT_STR_ARRAY = Type.Union([STR_ARRAY, Type.String(), Type.Null()]);

export const QUICK_SCAN_PARAM_SCHEMA = Type.Object(
	{
		schemaVersion: Type.Optional(NUM_OR_STR),
		title: Type.String({ description: "Rapor başlığı (Türkçe)." }),
		question: Type.String({ description: "Araştırma sorusu." }),
		directAnswer: Type.Optional(Type.String({ description: "Araştırma sorusuna 2-4 paragraflık doğrudan, akıcı Türkçe yanıt ve kanıt sentezi." })),
		themes: Type.Optional(
			Type.Array(
				Type.Object(
					{
						heading: Type.String({ description: "Tema başlığı (Türkçe)." }),
						explanation: Type.String({ description: "Tema altında çalışmaların ortak ve ayrışan bulgularının sentezi." }),
						recordIds: STR_ARRAY,
						evidenceStrength: Type.Optional(Type.String({ description: "güçlü | orta | sınırlı | çelişkili" })),
					},
					{ additionalProperties: true },
				),
				{ description: "Kanıtları ortak temalar altında birleştiren sentez blokları." },
			),
		),
		scores: Type.Array(
			Type.Object(
				{
					recordId: Type.String({ description: "R1..Rn kayıt kimliği." }),
					relevance: NUM_OR_STR,
					reason: Type.String({ description: "Kısa alaka gerekçesi." }),
				},
				{ additionalProperties: true },
			),
		),
		summaries: Type.Array(
			Type.Object(
				{
					recordId: Type.String({ description: "Puanı >=85 ve retracted olmayan Rk." }),
					summary: Type.String({ description: "4-6 cümlelik açıklayıcı Türkçe özet (claims alanı yoktur)." }),
					readingDepth: Type.Optional(Type.String({ description: "full_text | abstract_only" })),
					studyDesign: Type.Optional(Type.String({ description: "Çalışma tasarımı (ör. RCT, meta-analiz, gözlemsel, ön baskı)." })),
					effectDirection: Type.Optional(Type.String({ description: "Etki yönü (ör. olumlu, nötr, olumsuz, karma)." })),
					methodology: Type.Optional(Type.String({ description: "Çalışma tasarımı veya yöntem." })),
					sampleOrSetting: Type.Optional(Type.String({ description: "Örneklem, veri kümesi veya bağlam." })),
					keyFindings: Type.Optional(Type.Array(Type.String(), { description: "Temel nicel/nitel bulgular ve etki yönü maddeleri." })),
					caveat: Type.Optional(Type.String({ description: "Çalışmaya özgü başlıca sınırlılık veya koşul." })),
				},
				{ additionalProperties: true },
			),
		),
		takeaways: Type.Array(
			Type.Object(
				{
					text: Type.String(),
					recordIds: STR_ARRAY,
					singleSource: Type.Optional(Type.Boolean()),
					weakEvidence: Type.Optional(Type.Boolean()),
					evidenceLevel: Type.Optional(Type.String({ description: "güçlü | orta | sınırlı | çelişkili" })),
				},
				{ additionalProperties: true },
			),
		),
		practicalGuidance: Type.Optional(Type.Array(Type.String(), { description: "Okuyucu için somut, uygulanabilir çıkarımlar ve karar rehberi." })),
		openQuestions: Type.Optional(Type.Array(Type.String(), { description: "Literatürde hâlâ yanıtsız veya çelişkili kalan açık sorular." })),
		limitations: STR_ARRAY,
		webNotes: Type.Optional(
			Type.Union([
				Type.Array(
					Type.Object(
						{
							url: Type.String(),
							title: Type.String(),
							keyFinding: Type.String(),
						},
						{ additionalProperties: true },
					),
				),
				Type.String(),
			]),
		),
		readFullTextIds: Type.Optional(STR_ARRAY),
		unscoredPolicy: Type.Optional(Type.String({ description: "strict | exclude_below_threshold" })),
	},
	{
		additionalProperties: true,
		description: "hizli_yayinla için QuickScanJudgment JSON nesnesi.",
	},
);

export const EVIDENCE_JUDGMENT_PARAM_SCHEMA = Type.Object(
	{
		schemaVersion: Type.Optional(NUM_OR_STR),
		assessorId: Type.Optional(Type.String()),
		claims: Type.Array(
			Type.Object(
				{
					id: Type.String(),
					text: Type.String(),
					critical: Type.Optional(Type.Boolean()),
				},
				{ additionalProperties: true },
			),
		),
		evidence: Type.Array(
			Type.Object(
				{
					claimId: Type.String(),
					snapshotId: Type.String({ description: "n-... snapshot kimliği." }),
					quotes: Type.Optional(STR_ARRAY),
					assessment: Type.String({ description: "assessed | unassessable" }),
					verdict: Type.Optional(Type.Union([Type.String(), Type.Null()])),
					rationale: Type.String(),
					integrity: Type.Optional(Type.String()),
					integrityEvidenceRef: Type.Optional(Type.Union([Type.String(), Type.Null()])),
				},
				{ additionalProperties: true },
			),
		),
	},
	{
		additionalProperties: true,
		description: "kanit_paketi_kur için kompakt EvidenceJudgment JSON nesnesi.",
	},
);

export const SYNTHESIS_PARAM_SCHEMA = Type.Object(
	{
		schemaVersion: Type.Optional(NUM_OR_STR),
		title: Type.String(),
		profile: Type.Optional(Type.String()),
		executiveSummary: Type.Optional(OPT_STR_ARRAY),
		sections: Type.Array(
			Type.Object(
				{
					title: Type.String(),
					blocks: Type.Array(
						Type.Object(
							{
								kind: Type.String({ description: "claim | context | limitation" }),
								text: Type.String(),
								claimIds: Type.Optional(OPT_STR_ARRAY),
								table: Type.Optional(
									Type.Object(
										{
											headers: STR_ARRAY,
											rows: Type.Array(STR_ARRAY),
											artifactRefs: STR_ARRAY,
										},
										{ additionalProperties: true },
									),
								),
							},
							{ additionalProperties: true },
						),
					),
				},
				{ additionalProperties: true },
			),
		),
		consensusAndConflicts: Type.Optional(
			Type.Object(
				{
					consensus: Type.Optional(OPT_STR_ARRAY),
					conflicts: Type.Optional(OPT_STR_ARRAY),
				},
				{ additionalProperties: true },
			),
		),
		evidenceGaps: Type.Optional(OPT_STR_ARRAY),
		whatWouldChangeAnswer: Type.Optional(OPT_STR_ARRAY),
		openQuestions: Type.Optional(OPT_STR_ARRAY),
	},
	{
		additionalProperties: true,
		description: "rapor_uret için ResearchSynthesis JSON nesnesi.",
	},
);

export const REVIEW_PARAM_SCHEMA = Type.Object(
	{
		schemaVersion: Type.Optional(NUM_OR_STR),
		candidateDigest: Type.Optional(Type.String()),
		summary: Type.String(),
		strengths: Type.Optional(Type.Array(Type.Object({ id: Type.String(), text: Type.String() }, { additionalProperties: true }))),
		findings: Type.Array(
			Type.Object(
				{
					id: Type.String(),
					severity: Type.String({ description: "FATAL | MAJOR | MINOR" }),
					section: Type.Optional(Type.String()),
					quote: Type.Optional(Type.String()),
					reason: Type.String(),
					fix: Type.Optional(Type.String()),
				},
				{ additionalProperties: true },
			),
		),
		questions: Type.Optional(Type.Array(Type.Object({ id: Type.String(), text: Type.String() }, { additionalProperties: true }))),
		decision: Type.String(),
		revisionPlan: Type.Optional(OPT_STR_ARRAY),
	},
	{
		additionalProperties: true,
		description: "inceleme_kaydet için ReviewReport JSON nesnesi.",
	},
);

export const AUX_PAYLOAD_PARAM_SCHEMA = Type.Object(
	{
		schemaVersion: Type.Optional(NUM_OR_STR),
		title: Type.String(),
		date: Type.Optional(Type.String()),
		sources: Type.Optional(
			Type.Array(
				Type.Object(
					{
						title: Type.String(),
						url: Type.String(),
					},
					{ additionalProperties: true },
				),
			),
		),
	},
	{
		additionalProperties: true,
		description: "belge_uret için yardımcı komut JSON nesnesi (docKind'a göre ek alanlar içerir).",
	},
);

export const SKELETON_HINTS: Record<string, string> = {
	hizli_yayinla:
		'{"schemaVersion":1,"title":"...","question":"...","directAnswer":"...","themes":[{"heading":"...","explanation":"...","recordIds":["R1"],"evidenceStrength":"güçlü"}],"scores":[{"recordId":"R1","relevance":90,"reason":"..."}],"summaries":[{"recordId":"R1","summary":"...","readingDepth":"full_text","methodology":"...","sampleOrSetting":"...","keyFindings":["..."],"caveat":"..."}],"takeaways":[{"text":"...","recordIds":["R1"],"singleSource":true,"evidenceLevel":"güçlü"}],"practicalGuidance":["..."],"openQuestions":["..."],"limitations":["..."],"webNotes":[{"url":"...","title":"...","keyFinding":"..."}],"readFullTextIds":["R1"],"unscoredPolicy":"exclude_below_threshold"}',
	kanit_paketi_kur:
		'{"schemaVersion":1,"claims":[{"id":"c1","text":"...","critical":true}],"evidence":[{"claimId":"c1","snapshotId":"n-...","quotes":["birebir alıntı"],"assessment":"assessed","verdict":"supports","rationale":"..."}]}',
	rapor_uret:
		'{"schemaVersion":1,"title":"...","executiveSummary":["..."],"sections":[{"title":"...","blocks":[{"kind":"claim","text":"...","claimIds":["c1"]}]}],"evidenceGaps":["..."]}',
	inceleme_kaydet:
		'{"schemaVersion":1,"summary":"...","strengths":[{"id":"S1","text":"..."}],"findings":[{"id":"F1","severity":"MAJOR","reason":"...","fix":"..."}],"questions":[],"decision":"...","revisionPlan":[]}',
	ozet:
		'{"schemaVersion":1,"title":"...","source":"...","tierLabel":"tam metin","claims":["..."],"context":"...","keyPoints":["..."],"limitations":["..."],"nextQuestions":["..."],"assessment":"...","sources":[{"title":"...","url":"..."}]}',
	karsilastir:
		'{"schemaVersion":1,"title":"...","topic":"...","matrix":[{"source":"...","claim":"...","evidenceType":"...","caveats":"...","confidence":"..."}],"consensus":[],"disagreements":[],"uncertainties":[],"sources":[{"title":"...","url":"..."}]}',
	denetle:
		'{"schemaVersion":1,"title":"...","paperRef":"...","repoRef":"...","summary":"...","checks":[{"claim":"...","reported":"...","actualCode":"...","status":"uyumlu","risk":"..."}],"missingCode":[],"unclearDefaults":[],"reproductionRisks":[],"sources":[{"title":"...","url":"..."}]}',
	incele:
		'{"schemaVersion":1,"title":"...","documentRef":"...","overallAssessment":"...","strengths":["..."],"criticalIssues":[],"majorIssues":[{"id":"M1","text":"..."}],"minorIssues":[],"reproducibility":"...","recommendation":"...","sources":[{"title":"...","url":"..."}]}',
	tarif:
		'{"schemaVersion":1,"title":"...","targetTask":"...","recommendation":"...","recipes":[{"name":"...","source":"...","result":"...","dataset":"...","method":"...","hyperparameters":"...","compute":"...","codeOrDocs":"...","status":"verified"}],"datasetNotes":["..."],"implementationPlan":["..."],"knownGaps":["..."],"sources":[{"title":"...","url":"..."}]}',
	taslak:
		'{"schemaVersion":1,"title":"...","abstract":"...","problemStatement":"...","relatedWork":"...","methodOrSynthesis":"...","evidenceOrExperiments":"...","limitations":"...","conclusion":"...","sources":[{"title":"...","url":"..."}]}',
	tekrarla:
		'{"schemaVersion":1,"title":"...","paperRef":"...","repoRef":"...","environment":"...","claimsMatrix":[{"claim":"...","dataset":"...","metric":"...","codePath":"...","status":"tekrarlandı"}],"checks":[],"rawOutputPaths":[],"gaps":[],"sources":[{"title":"...","url":"..."}]}',
	oneri:
		'{"schemaVersion":1,"title":"...","degreeLevel":"yüksek lisans","problemStatement":"...","purposeAndSignificance":"...","researchQuestions":["..."],"hypothesesOrAssumptions":["..."],"literatureGapSummary":"...","methodologyPlan":"...","ethicsAndKvkkChecklist":{"ethicsApprovalRequired":true,"kvkkScope":"...","informedConsentPlan":"...","dataRetentionPlan":"..."},"timeline":[{"phase":"...","period":"...","deliverable":"..."}],"expectedContributions":["..."],"limitations":["..."],"sources":[{"title":"...","url":"..."}]}',
};

export function appendSchemaHint(feedback: string, key: string): string {
	const hint = SKELETON_HINTS[key];
	if (!hint) return feedback;
	return `${feedback}\n\nBeklenen minimal JSON iskeleti (${key}):\n${hint}`;
}
