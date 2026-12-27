// `katip_arastirma` için yapısal TypeBox şemaları ve doğrulama hata yanıtlarına
// eklenecek minimal JSON iskelet ipuçları.
import { Type } from "typebox";

const NUM_OR_STR = Type.Union([Type.Number(), Type.String()]);
const STR_ARRAY = Type.Array(Type.String());
const OPT_STR_ARRAY = Type.Union([STR_ARRAY, Type.String(), Type.Null()]);
const CLAIM_IDS_SCHEMA = Type.Union([STR_ARRAY, Type.String()]);

export const STAGE_PROPOSAL_PARAM_SCHEMA = Type.Unsafe<Record<string, unknown>>({
	type: "object",
	description: "asama_kaydet için satır içi aşama önerisi JSON nesnesi (schemaVersion, stage ve attempt otomatik doldurulup .proposed.json olarak diske yazılır).",
	additionalProperties: true,
});

export const QUICK_SCAN_PARAM_SCHEMA = Type.Object(
	{
		schemaVersion: Type.Optional(NUM_OR_STR),
		title: Type.String({ description: "Rapor başlığı (Türkçe)." }),
		question: Type.String({ description: "Araştırma sorusu." }),
		directAnswer: Type.Optional(Type.String({ description: "Eski hızlı tarama girdileri için düz yanıt." })),
		directAnswerBlocks: Type.Optional(Type.Array(Type.Object({
			text: Type.String({ description: "Bir Türkçe yanıt paragrafı." }),
			recordIds: CLAIM_IDS_SCHEMA,
		}, { additionalProperties: false }), { description: "Her yanıt paragrafını dayandığı R1..Rn kayıtlarıyla ilişkilendirir." })),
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

const EVIDENCE_QUOTE_PARAM_SCHEMA = Type.Union([
	Type.String({ description: "Kaynak metinde birebir geçen alıntı." }),
	Type.Object(
		{
			quote: Type.String({ description: "Kaynak metinde birebir geçen alıntı." }),
			occurrence: Type.Optional(
				Type.Integer({ minimum: 0, maximum: 1000, description: "Birden fazla eşleşme varsa 0-tabanlı eşleşme dizini." }),
			),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			text: Type.String({ description: "Kaynak metinde birebir geçen alıntı (quote eşanlamlısı)." }),
			occurrence: Type.Optional(
				Type.Integer({ minimum: 0, maximum: 1000, description: "Birden fazla eşleşme varsa 0-tabanlı eşleşme dizini." }),
			),
		},
		{ additionalProperties: false },
	),
]);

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
				{ additionalProperties: false },
			),
		),
		evidence: Type.Array(
			Type.Object(
				{
					claimId: Type.String(),
					snapshotId: Type.Optional(Type.String({ description: "n-... snapshot kimliği." })),
					sourceId: Type.Optional(Type.String({ description: "s-... kaynak kimliği (snapshotId yoksa)." })),
					quotes: Type.Optional(Type.Array(EVIDENCE_QUOTE_PARAM_SCHEMA)),
					assessment: Type.String({ description: "assessed | unassessable" }),
					verdict: Type.Union([
						Type.String({ description: "supports | contradicts | does_not_address (unassessable için null)." }),
						Type.Null(),
					]),
					rationale: Type.String(),
					assessedCoverage: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
				},
				{ additionalProperties: false },
			),
		),
		origins: Type.Optional(
			Type.Array(
				Type.Object(
					{
						sourceId: Type.String({ description: "Kökeni beyan edilecek kaynağın kimliği (s-...)." }),
						originId: Type.String({ description: "Kaynağın dayandığı veri kümesi, kohort veya çalışmanın DOI'si ya da adı." }),
						basis: Type.String({ description: "Kaynağın bu kökeni kendi metninde nerede söylediği." }),
					},
					{ additionalProperties: false },
				),
				{
					maxItems: 1000,
					description:
						"Kaynakların ortak kökeni (isteğe bağlı). Bir iddiayı destekleyen kaynakların tamamı (en az iki) aynı beyan edilmiş kökene dayanıyorsa motor W_SINGLE_ORIGIN_SUPPORT notunu yazar; destek kaydı sayısı değişmez; kökeni beyan edilmeyen kaynak ayrı bir köken sayılır.",
				},
			),
		),
	},
	{
		additionalProperties: false,
		description: "kanit_paketi_kur için kompakt EvidenceJudgment JSON nesnesi (integrity alanları motorca otomatik bağlanır).",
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
								text: Type.Optional(Type.String()),
								claimIds: Type.Optional(CLAIM_IDS_SCHEMA),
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
		includedRecordIds: Type.Optional(STR_ARRAY),
		citedRecordIds: Type.Optional(STR_ARRAY),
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
		strengths: Type.Optional(
			Type.Union([
				Type.Array(Type.Object({ id: Type.String(), text: Type.String() }, { additionalProperties: true })),
				Type.Null(),
			], { description: "Güçlü yönler (isteğe bağlı, varsayılan [])." }),
		),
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
		questions: Type.Optional(
			Type.Union([
				Type.Array(Type.Object({ id: Type.String(), text: Type.String() }, { additionalProperties: true })),
				Type.Null(),
			], { description: "Yazarlara sorular (isteğe bağlı, varsayılan [])." }),
		),
		decision: Type.String(),
		revisionPlan: Type.Optional(
			Type.Union([STR_ARRAY, Type.String(), Type.Null()], {
				description: "Düzeltme planı maddeleri (isteğe bağlı, varsayılan []).",
			}),
		),
		sourcesChecked: Type.Optional(
			Type.Array(Type.Object({ title: Type.String(), url: Type.String() }, { additionalProperties: true })),
		),
	},
	{
		additionalProperties: true,
		description: "inceleme_kaydet için ReviewReport JSON nesnesi (strengths, questions ve revisionPlan isteğe bağlıdır, varsayılan []).",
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
		description:
			"belge_uret için yardımcı komut JSON nesnesi (her docKind içindeki alt öğelerde additionalProperties: false uygulanır). Önemli enum/alanlar: " +
			"denetle → checks[{claim,reported,actualCode,status:\"uyumlu\"|\"uyumsuz\"|\"eksik\"|\"belirsiz\",risk}]; " +
			"incele → verificationStatus?:\"PASS\"|\"PASS WITH NOTES\"|\"BLOCKED\", blockedReason?, strengths:string[], criticalIssues/majorIssues/minorIssues[{id,text,section?,quote?}]; " +
			"tarif → recipes[{name,source,result,dataset,method,hyperparameters,compute,codeOrDocs,status:\"verified\"|\"unverified\"|\"blocked\"|\"inferred\"}]; " +
			"tekrarla → claimsMatrix[{claim,dataset,metric,codePath,status:\"tekrarlandı\"|\"kısmen\"|\"başarısız\"|\"engellendi\"}].",
	},
);

export const SKELETON_HINTS: Record<string, string> = {
	hizli_yayinla:
		'{"schemaVersion":1,"title":"...","question":"...","directAnswerBlocks":[{"text":"...","recordIds":["R1"]}],"themes":[{"heading":"...","explanation":"...","recordIds":["R1"],"evidenceStrength":"güçlü"}],"scores":[{"recordId":"R1","relevance":90,"reason":"..."}],"summaries":[{"recordId":"R1","summary":"...","readingDepth":"full_text","methodology":"...","sampleOrSetting":"...","keyFindings":["..."],"caveat":"..."}],"takeaways":[{"text":"...","recordIds":["R1"],"singleSource":true,"evidenceLevel":"güçlü"}],"practicalGuidance":["..."],"openQuestions":["..."],"limitations":["..."],"webNotes":[{"url":"...","title":"...","keyFinding":"..."}],"readFullTextIds":["R1"],"unscoredPolicy":"exclude_below_threshold"}',
	kanit_paketi_kur:
		'{"schemaVersion":1,"claims":[{"id":"c1","text":"...","critical":true}],"evidence":[{"claimId":"c1","snapshotId":"n-...","quotes":["birebir alıntı",{"quote":"tekrar eden alıntı","occurrence":0}],"assessment":"assessed","verdict":"supports","rationale":"..."}],"origins":[{"sourceId":"s-...","originId":"veri kümesi/kohort/çalışma adı ya da DOI","basis":"kaynağın bunu söylediği yer"}]}',
	rapor_uret:
		'{"schemaVersion":1,"title":"...","executiveSummary":["..."],"includedRecordIds":["R1"],"sections":[{"title":"...","blocks":[{"kind":"claim","text":"... [@R1]","claimIds":["c1"]},{"kind":"context","text":"Bağlam özeti [@R1].","table":{"headers":["Çalışma","Bulgu"],"rows":[["[@R1]","..."]],"artifactRefs":["outputs/.drafts/<slug>-inventory.json"]}}]}],"evidenceGaps":["..."]}',
	evidence_sistemli:
		'{"prisma":{"identified":120,"duplicates":20,"screened":100,"excluded_title_abstract":70,"reports_sought":30,"not_retrieved":5,"assessed_fulltext":25,"excluded_fulltext":15,"included_reports":10,"included_studies":10},"quality":[{"tool":"RoB2","reportId":"R1","domains":[{"id":"D1","judgment":"low","rationale":"...","evidenceRefs":["R1"]}],"assessor":{"id":"researcher"}}],"grade":[{"comparisonId":"C1","outcomeId":"O1","timepoint":"12w","certainty":"moderate","domains":{"risk_of_bias":{"status":"assessed","reason":"...","evidenceRefs":["R1"]},"inconsistency":{"status":"not_applicable","reason":"..."},"indirectness":{"status":"not_applicable","reason":"..."},"imprecision":{"status":"not_applicable","reason":"..."},"publication_bias":{"status":"not_applicable","reason":"..."},"large_effect":{"status":"not_applicable","reason":"..."},"dose_response":{"status":"not_applicable","reason":"..."},"residual_confounding":{"status":"not_applicable","reason":"..."}},"contributingReportIds":["R1"],"evidenceDigest":"sha256:...","assessor":{"id":"researcher"}}],"checklists":[{"standard":"PRISMA2020","itemId":"1","status":"met","artifactRefs":["outputs/.plans/<slug>.md"],"assessor":{"id":"researcher"}}]}',
	inceleme_kaydet:
		'{"schemaVersion":1,"summary":"...","findings":[{"id":"F1","severity":"MAJOR","reason":"...","fix":"..."}],"decision":"...","strengths":[],"questions":[],"revisionPlan":[]}',
	ozet:
		'{"schemaVersion":1,"title":"...","source":"...","tierLabel":"tam metin","claims":["..."],"context":"...","keyPoints":["..."],"limitations":["..."],"nextQuestions":["..."],"assessment":"...","sources":[{"title":"...","url":"..."}]}',
	karsilastir:
		'{"schemaVersion":1,"title":"...","topic":"...","matrix":[{"source":"...","claim":"...","evidenceType":"...","caveats":"...","confidence":"..."}],"consensus":[],"disagreements":[],"uncertainties":[],"sources":[{"title":"...","url":"..."}]}',
	denetle:
		'{"schemaVersion":1,"title":"...","paperRef":"...","repoRef":"...","summary":"...","checks":[{"claim":"...","reported":"...","actualCode":"...","status":"uyumlu","risk":"..."}],"missingCode":[],"unclearDefaults":[],"reproductionRisks":[],"sources":[{"title":"...","url":"..."}]}',
	incele:
		'{"schemaVersion":1,"title":"...","documentRef":"...","verificationStatus":"PASS","overallAssessment":"...","strengths":["..."],"criticalIssues":[],"majorIssues":[{"id":"M1","text":"...","section":"...","quote":"..."}],"minorIssues":[],"reproducibility":"...","recommendation":"...","sources":[{"title":"...","url":"..."}]}',
	tarif:
		'{"schemaVersion":1,"title":"...","targetTask":"...","recommendation":"...","recipes":[{"name":"...","source":"...","result":"...","dataset":"...","method":"...","hyperparameters":"...","compute":"...","codeOrDocs":"...","status":"verified"}],"datasetNotes":["..."],"implementationPlan":["..."],"knownGaps":["..."],"sources":[{"title":"...","url":"..."}]}',
	taslak:
		'{"schemaVersion":1,"title":"...","abstract":"...","problemStatement":"...","relatedWork":"...","methodOrSynthesis":"...","evidenceOrExperiments":"...","limitations":"...","conclusion":"...","sources":[{"title":"...","url":"..."}]}',
	tekrarla:
		'{"schemaVersion":1,"title":"...","paperRef":"...","repoRef":"...","environment":"...","claimsMatrix":[{"claim":"...","dataset":"...","metric":"...","codePath":"...","status":"tekrarlandı"}],"checks":[],"rawOutputPaths":[],"gaps":[],"sources":[{"title":"...","url":"..."}]}',
	oneri:
		'{"schemaVersion":1,"title":"...","degreeLevel":"yüksek lisans","problemStatement":"...","purposeAndSignificance":"...","researchQuestions":["..."],"hypothesesOrAssumptions":["..."],"literatureGapSummary":"...","methodologyPlan":"...","ethicsAndKvkkChecklist":{"ethicsApprovalRequired":true,"kvkkScope":"...","informedConsentPlan":"...","dataRetentionPlan":"..."},"timeline":[{"phase":"...","period":"...","deliverable":"..."}],"expectedContributions":["..."],"limitations":["..."],"sources":[{"title":"...","url":"..."}]}',
};

const SKELETON_ENUM_NOTES: Record<string, string> = {
	denetle: 'checks[].status değerleri: "uyumlu" | "uyumsuz" | "eksik" | "belirsiz"',
	incele: 'verificationStatus değerleri: "PASS" | "PASS WITH NOTES" | "BLOCKED" (blockedReason isteğe bağlı); strengths: string[]',
	tarif: 'recipes[].status değerleri: "verified" | "unverified" | "blocked" | "inferred"',
	rapor_uret: 'table.artifactRefs en az 1 geçerli artefakt yolu dizisi olmalıdır (boş verilirse motor varsayılan envanter/kanıt yolunu ekler).',
};

export function appendSchemaHint(feedback: string, key: string): string {
	const hint = SKELETON_HINTS[key];
	if (!hint) return feedback;
	const note = SKELETON_ENUM_NOTES[key];
	return `${feedback}\n\nBeklenen minimal JSON iskeleti (${key}):\n${hint}${note ? `\nNot: ${note}` : ""}`;
}
