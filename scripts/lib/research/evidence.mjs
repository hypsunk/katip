// Kanıt paketi doğrulaması: kayıt bütünlüğü, pasaj konumu, hüküm kapsamı.
//
// Bu modül bilimsel doğruluk üretmez. Yaptığı tek şey, ajanın önerdiği kayıtların
// şemaya uyduğunu, referansların tutarlı olduğunu ve her alıntının saklanan
// kaynak artefaktında belirtilen konumda birebir bulunduğunu denetlemektir.
import { existsSync, readFileSync } from "node:fs";

import { Compile } from "typebox/compile";
import { Value } from "typebox/value";

import {
	EVIDENCE_BUNDLE_SCHEMA,
	EVIDENCE_REPORT_FILE_SUFFIX,
	EVIDENCE_SCHEMA_VERSION,
	EVIDENCE_VALIDATED_FILE_SUFFIX,
	SNAPSHOT_ARTIFACT_SCHEMA,
} from "./schemas.mjs";
import {
	ResearchError,
	readJsonFile,
	readTextFile,
	resolveWorkspacePath,
	resolveWorkspaceRoot,
	sha256,
	toWorkspaceRelative,
	writeFileAtomicSync,
} from "./workspace.mjs";

const HÜKÜM_LABELS = {
	supports: "destekliyor",
	contradicts: "çelişiyor",
	does_not_address: "ele almıyor",
};
const KAPSAM_LABELS = {
	full_text: "tam metin",
	abstract: "özet",
	selected_passages: "seçili pasajlar",
	snippet: "arama parçası",
};

function diagnostic(code, path, message) {
	return { code, path, message };
}

/** TypeBox hatalarını alan yollu tanılara çevirir. */
function schemaDiagnostics(schema, value, prefix) {
	const errors = [...Value.Errors(schema, value)];
	return errors.slice(0, 200).map((error) => {
		const path = error.instancePath || error.path || "";
		return diagnostic("E_SCHEMA", `${prefix}${path}`, `${prefix}${path}: ${error.message}`);
	});
}

function contentKey(record) {
	return JSON.stringify(record);
}

const compiledSchemaCache = new WeakMap();
const WS_NORM_RE = /\s+/gu;

function checkSchemaCompiled(schema, value) {
	let validator = compiledSchemaCache.get(schema);
	if (!validator) {
		validator = Compile(schema);
		compiledSchemaCache.set(schema, validator);
	}
	return validator.Check(value);
}

/** Aynı ID iki farklı içerikle gelirse kayıt reddedilir; aynı içerik idempotenttir. */
function indexById(records, label, diagnostics) {
	const byId = new Map();
	for (let index = 0; index < records.length; index += 1) {
		const record = records[index];
		const id = record?.id;
		if (typeof id !== "string") continue;
		const existing = byId.get(id);
		if (!existing) {
			byId.set(id, { record, key: null, index });
			continue;
		}
		if (existing.key === null) existing.key = contentKey(existing.record);
		if (existing.key !== contentKey(record)) {
			diagnostics.push(
				diagnostic("E_ID_CONFLICT", `/${label}/${index}/id`, `${label}[${index}] "${id}" kimliği farklı içerikle tekrar ediyor; ilk kayıt ${existing.index}. dizinde.`),
			);
		}
	}
	return byId;
}

function isHighSurrogate(code) {
	return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code) {
	return code >= 0xdc00 && code <= 0xdfff;
}

/** NFC + yalnız whitespace sadeleştirmesi; kayıtlı offset/hash asla yeniden yazılmaz. */
export function normalizeForComparison(text) {
	return text.normalize("NFC").replace(WS_NORM_RE, " ").trim();
}

/** Köken kimliği karşılaştırma anahtarı: trim, NFC ve küçük harf. */
export function normalizeOriginKey(value) {
	return String(value ?? "").trim().normalize("NFC").toLowerCase();
}

function resolveLocatorText(artifactEntry, locator) {
	const artifact = artifactEntry?.artifact;
	if (!artifact || typeof artifact !== "object") return null;
	if (locator.kind === "text") {
		return artifact.kind === "text" ? artifact.text : null;
	}
	if (locator.kind === "page_text") {
		if (artifact.kind !== "pages") return null;
		let pageMap = artifactEntry.pageMap;
		if (!pageMap) {
			pageMap = new Map();
			for (let i = 0; i < artifact.pages.length; i += 1) {
				const item = artifact.pages[i];
				if (!pageMap.has(item.page)) pageMap.set(item.page, item.text);
			}
			artifactEntry.pageMap = pageMap;
		}
		return pageMap.get(locator.page) ?? null;
	}
	if (artifact.kind !== "sections") return null;
	let sectionMap = artifactEntry.sectionMap;
	if (!sectionMap) {
		sectionMap = new Map();
		for (let i = 0; i < artifact.sections.length; i += 1) {
			const item = artifact.sections[i];
			if (!sectionMap.has(item.section)) sectionMap.set(item.section, item.text);
		}
		artifactEntry.sectionMap = sectionMap;
	}
	return sectionMap.get(locator.section) ?? null;
}

function artifactKindForLocator(locator) {
	if (locator.kind === "text") return "text";
	if (locator.kind === "page_text") return "pages";
	return "sections";
}

function validateCapturedAt(value) {
	const parsed = Date.parse(value);
	return Number.isFinite(parsed);
}

/**
 * Pasajın kaynak metindeki konumunu denetler. Dönen `match`:
 * - `exact`: dilim birebir alıntıya eşit
 * - `normalized`: yalnız NFC/whitespace farkı var (uyarı)
 * - `mismatch`: hiç eşleşmiyor (hata)
 */
function checkPassageAgainstArtifact({ passage, artifactEntry, snapshot, diagnostics, warnings }) {
	const artifact = artifactEntry?.artifact;
	const text = resolveLocatorText(artifactEntry, passage.locator);
	const expectedKind = artifactKindForLocator(passage.locator);
	if (text === null) {
		diagnostics.push(
			diagnostic(
				"E_LOCATOR_KIND",
				`/passages/${passage.id}/locator`,
				`Pasaj "${passage.id}" için artefakt biçimi uyuşmuyor: beklenen "${expectedKind}", artefakt "${artifact?.kind ?? "bilinmiyor"}".`,
			),
		);
		return "mismatch";
	}
	const { start, end } = passage.locator;
	if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start || end > text.length) {
		diagnostics.push(
			diagnostic(
				"E_SPAN_INVALID",
				`/passages/${passage.id}/locator`,
				`Pasaj "${passage.id}" konumu metin sınırlarının dışında: [${start}, ${end}) / ${text.length}.`,
			),
		);
		return "mismatch";
	}
	if (start > 0 && isLowSurrogate(text.charCodeAt(start))) {
		diagnostics.push(
			diagnostic("E_SPAN_INVALID", `/passages/${passage.id}/locator/start`, `Pasaj "${passage.id}" başlangıcı bir vekil çifti (surrogate pair) ortasından bölüyor.`),
		);
		return "mismatch";
	}
	if (end < text.length && isLowSurrogate(text.charCodeAt(end)) && isHighSurrogate(text.charCodeAt(end - 1))) {
		diagnostics.push(
			diagnostic("E_SPAN_INVALID", `/passages/${passage.id}/locator/end`, `Pasaj "${passage.id}" bitişi bir vekil çifti (surrogate pair) ortasından bölüyor.`),
		);
		return "mismatch";
	}
	const slice = text.slice(start, end);
	if (slice === passage.quote) {
		return "exact";
	}
	if (normalizeForComparison(slice) === normalizeForComparison(passage.quote)) {
		warnings.push(
			diagnostic(
				"W_QUOTE_NORMALIZED",
				`/passages/${passage.id}/quote`,
				`Pasaj "${passage.id}" yalnız Unicode/whitespace normalizasyonu sonrası eşleşiyor; saklanan konum birebir alıntı değil.`,
			),
		);
		return "normalized";
	}
	diagnostics.push(
		diagnostic(
			"E_QUOTE_SPAN_MISMATCH",
			`/passages/${passage.id}/quote`,
			`Pasaj "${passage.id}" alıntısı ${snapshot.id} artefaktında belirtilen konumda bulunamadı; çeviri, özetleme veya yanlış offset birebir alıntı sayılmaz.`,
		),
	);
	return "mismatch";
}

/** Tam doğrulama (senkron). CLI ve extension aynı sonucu kullanır. */
export function validateEvidenceBundleSync({ workspace, proposalPath, documentPath, documentText: inlineDocumentText, proposal: inlineProposal, skipStaleCheck = false }) {
	const diagnostics = [];
	const warnings = [];
	const workspaceRoot = resolveWorkspaceRoot(workspace);

	const hasInlineDoc = typeof inlineDocumentText === "string";
	const hasInlineProposal = inlineProposal !== undefined;
	const document = resolveWorkspacePath({ workspaceRoot, target: documentPath, label: "belge", mustExist: !hasInlineDoc, rootAlreadyResolved: true });
	const proposal = resolveWorkspacePath({ workspaceRoot, target: proposalPath, label: "öneri", mustExist: !hasInlineProposal, rootAlreadyResolved: true });

	const documentText = hasInlineDoc ? inlineDocumentText : readTextFile(document.absolute);
	const documentDigest = sha256(documentText);
	const rawProposal = hasInlineProposal ? inlineProposal : readJsonFile(proposal.absolute, { label: "öneri", code: "E_PROPOSAL_INVALID" });

	const bundle = rawProposal;
	let schemaOk = true;
	if (!checkSchemaCompiled(EVIDENCE_BUNDLE_SCHEMA, bundle)) {
		schemaOk = false;
		diagnostics.push(...schemaDiagnostics(EVIDENCE_BUNDLE_SCHEMA, bundle, ""));
	}

	const result = {
		schemaVersion: EVIDENCE_SCHEMA_VERSION,
		ok: false,
		verdict: "BLOCKED",
		documentPath: document.relative,
		proposalPath: proposal.relative,
		documentDigest,
		proposalDigest: sha256(JSON.stringify(bundle)),
		bundle: null,
		validated: null,
		diagnostics,
		warnings,
		summary: {
			sources: 0,
			snapshots: 0,
			passages: 0,
			claims: 0,
			assessments: 0,
			supports: 0,
			contradicts: 0,
			doesNotAddress: 0,
			unassessable: 0,
			criticalWithoutSupport: [],
			staleValidatedPaths: [],
		},
	};

	if (!schemaOk) return result;
	if (bundle.claims.length === 0) {
		diagnostics.push(diagnostic("E_CLAIMS_EMPTY", "/claims", "Kanıt paketi en az bir doğrulanabilir iddia içermelidir."));
		return result;
	}

	if (bundle.documentDigest !== documentDigest) {
		diagnostics.push(
			diagnostic(
				"E_DOCUMENT_DIGEST_MISMATCH",
				"/documentDigest",
				`Öneri belgeye bağlı değil: öneri ${bundle.documentDigest}, belge ${documentDigest}. Belge değiştiyse doğrulama geçersizdir.`,
			),
		);
		return result;
	}

	const sources = indexById(bundle.sources, "sources", diagnostics);
	const snapshots = indexById(bundle.snapshots, "snapshots", diagnostics);
	const passages = indexById(bundle.passages, "passages", diagnostics);
	const claims = indexById(bundle.claims, "claims", diagnostics);
	indexById(bundle.assessments, "assessments", diagnostics);

	// Snapshot artefaktları: kalıcı dosya + içerik özeti + ayrıştırılabilir gövde.
	const artifacts = new Map();
	for (const snapshot of bundle.snapshots) {
		const label = `snapshots/${snapshot.id}`;
		const sourceRecord = sources.get(snapshot.sourceId);
		if (!sourceRecord) {
			diagnostics.push(diagnostic("E_REF_SOURCE_MISSING", `/${label}/sourceId`, `Snapshot "${snapshot.id}" bilinmeyen kaynağa bağlı: ${snapshot.sourceId}.`));
		}
		if (!validateCapturedAt(snapshot.capturedAt)) {
			diagnostics.push(diagnostic("E_TIMESTAMP_INVALID", `/${label}/capturedAt`, `Snapshot "${snapshot.id}" zaman damgası ISO değil.`));
		}
		if (snapshot.complete && snapshot.completenessEvidence.trim().length === 0) {
			diagnostics.push(
				diagnostic("E_COMPLETENESS_UNEVIDENCED", `/${label}/completenessEvidence`, `Snapshot "${snapshot.id}" tam sayılıyor ama kapsam kanıtı boş.`),
			);
		}
		let resolved;
		try {
			resolved = resolveWorkspacePath({ workspaceRoot, target: snapshot.artifactPath, label: `snapshot ${snapshot.id} artefaktı`, mustExist: true, rootAlreadyResolved: true });
		} catch (error) {
			if (error instanceof ResearchError) {
				diagnostics.push(diagnostic(error.code, `/${label}/artifactPath`, error.message));
				continue;
			}
			throw error;
		}
		let bytes;
		try {
			bytes = readFileSync(resolved.absolute);
		} catch (error) {
			diagnostics.push(diagnostic("E_PATH_MISSING", `/${label}/artifactPath`, `Snapshot "${snapshot.id}" artefaktı okunamadı: ${String(error)}`));
			continue;
		}
		const contentHash = sha256(bytes);
		if (contentHash !== snapshot.contentHash) {
			diagnostics.push(
				diagnostic(
					"E_SNAPSHOT_HASH_MISMATCH",
					`/${label}/contentHash`,
					`Snapshot "${snapshot.id}" artefakt özeti uyuşmuyor: kayıtlı ${snapshot.contentHash}, dosya ${contentHash}.`,
				),
			);
			continue;
		}
		let artifact;
		try {
			artifact = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/u, ""));
		} catch {
			diagnostics.push(diagnostic("E_SNAPSHOT_ARTIFACT_INVALID", `/${label}/artifactPath`, `Snapshot "${snapshot.id}" artefaktı geçerli JSON değil.`));
			continue;
		}
		if (!checkSchemaCompiled(SNAPSHOT_ARTIFACT_SCHEMA, artifact)) {
			diagnostics.push(...schemaDiagnostics(SNAPSHOT_ARTIFACT_SCHEMA, artifact, `/${label}/artifactPath`));
			continue;
		}
		artifacts.set(snapshot.id, { artifact, pageMap: null, sectionMap: null });
	}

	// Kaynak bütünlüğü: clean/corrected yalnız gözlenen bir araç makbuzuyla kabul edilir.
	for (const source of bundle.sources) {
		if (source.integrity === "clean" || source.integrity === "corrected") {
			const ref = source.integrityEvidenceRef;
			const receipt = typeof ref === "string" ? snapshots.get(ref) : undefined;
			if (!receipt || receipt.record.origin !== "tool_output") {
				diagnostics.push(
					diagnostic(
						"E_INTEGRITY_EVIDENCE_MISSING",
						`/sources/${source.id}/integrityEvidenceRef`,
						`Kaynak "${source.id}" için "${source.integrity}" bütünlük hükmü gözlenen bir araç makbuzuna dayanmıyor; ajan "unknown" önermelidir.`,
					),
				);
			}
		}
	}

	// Pasajlar.
	const passageMatches = new Map();
	for (const passage of bundle.passages) {
		const label = `passages/${passage.id}`;
		const snapshotRecord = snapshots.get(passage.snapshotId);
		if (!snapshotRecord) {
			diagnostics.push(diagnostic("E_REF_SNAPSHOT_MISSING", `/${label}/snapshotId`, `Pasaj "${passage.id}" bilinmeyen snapshot'a bağlı: ${passage.snapshotId}.`));
			continue;
		}
		if (passage.quoteHash !== sha256(passage.quote)) {
			diagnostics.push(diagnostic("E_QUOTE_HASH_MISMATCH", `/${label}/quoteHash`, `Pasaj "${passage.id}" alıntı özeti alıntı metniyle eşleşmiyor.`));
			continue;
		}
		const artifactEntry = artifacts.get(passage.snapshotId);
		if (!artifactEntry) continue;
		const match = checkPassageAgainstArtifact({ passage, artifactEntry, snapshot: snapshotRecord.record, diagnostics, warnings });
		passageMatches.set(passage.id, match);
	}

	// Hükümler.
	const assessmentChecks = [];
	const claimRollup = new Map();
	for (const claim of bundle.claims) claimRollup.set(claim.id, { supports: 0, contradicts: 0, does_not_address: 0, unassessable: 0 });
	const ensureRollup = (claimId) => {
		let entry = claimRollup.get(claimId);
		if (!entry) {
			entry = { supports: 0, contradicts: 0, does_not_address: 0, unassessable: 0 };
			claimRollup.set(claimId, entry);
		}
		return entry;
	};

	let supportsCount = 0;
	let contradictsCount = 0;
	let doesNotAddressCount = 0;
	let unassessableCount = 0;

	for (const assessment of bundle.assessments) {
		const label = `assessments/${assessment.id}`;
		const before = diagnostics.length;
		const claimRecord = claims.get(assessment.claimId);
		const sourceRecord = sources.get(assessment.sourceId);
		const snapshotRecord = snapshots.get(assessment.snapshotId);
		if (!claimRecord) {
			diagnostics.push(diagnostic("E_REF_CLAIM_MISSING", `/${label}/claimId`, `Hüküm "${assessment.id}" bilinmeyen iddiaya bağlı: ${assessment.claimId}.`));
		}
		if (!sourceRecord) {
			diagnostics.push(diagnostic("E_REF_SOURCE_MISSING", `/${label}/sourceId`, `Hüküm "${assessment.id}" bilinmeyen kaynağa bağlı: ${assessment.sourceId}.`));
		}
		if (!snapshotRecord) {
			diagnostics.push(diagnostic("E_REF_SNAPSHOT_MISSING", `/${label}/snapshotId`, `Hüküm "${assessment.id}" bilinmeyen snapshot'a bağlı: ${assessment.snapshotId}.`));
		}
		if (snapshotRecord && snapshotRecord.record.sourceId !== assessment.sourceId) {
			diagnostics.push(
				diagnostic(
					"E_SNAPSHOT_SOURCE_MISMATCH",
					`/${label}/snapshotId`,
					`Hüküm "${assessment.id}" kaynağı ile snapshot kaynağı uyuşmuyor: ${assessment.sourceId} / ${snapshotRecord.record.sourceId}.`,
				),
			);
		}

		if (assessment.assessment === "unassessable") {
			if (assessment.verdict !== null) {
				diagnostics.push(diagnostic("E_VERDICT_INVALID", `/${label}/verdict`, `Erişilemeyen kayıt için hüküm null olmalı: "${assessment.id}".`));
			}
			if (assessment.scope !== null) {
				diagnostics.push(diagnostic("E_VERDICT_INVALID", `/${label}/scope`, `Erişilemeyen kayıt için inceleme kapsamı null olmalı: "${assessment.id}".`));
			}
			if (assessment.passageRefs.length > 0) {
				diagnostics.push(diagnostic("E_VERDICT_INVALID", `/${label}/passageRefs`, `Erişilemeyen kayıt pasaj kanıtı taşıyamaz: "${assessment.id}".`));
			}
		} else {
			if (assessment.verdict === null) {
				diagnostics.push(diagnostic("E_VERDICT_INVALID", `/${label}/verdict`, `Değerlendirilmiş kayıt için hüküm zorunlu: "${assessment.id}".`));
			}
			if (assessment.scope === null) {
				diagnostics.push(diagnostic("E_VERDICT_INVALID", `/${label}/scope`, `Değerlendirilmiş kayıt için incelenen kapsam zorunlu: "${assessment.id}".`));
			}
			if (assessment.assessedCoverage === null) {
				diagnostics.push(diagnostic("E_COVERAGE_MISSING", `/${label}/assessedCoverage`, `Değerlendirilmiş kayıt için kapsam oranı zorunlu: "${assessment.id}".`));
			}
			if (assessment.verdict !== null && (assessment.verdict === "supports" || assessment.verdict === "contradicts" || assessment.verdict === "does_not_address")) {
				if (assessment.passageRefs.length === 0) {
					const emptyMessage = assessment.verdict === "does_not_address"
						? `"${assessment.id}" kaydı incelenen kaynağın temsili pasajını göstermek zorunda; erişilememe veya ilgisiz snippet "ele almıyor" değildir.`
						: `"${assessment.id}" hükmü birebir doğrulanmış pasaj olmadan verilemez.`;
					diagnostics.push(diagnostic("E_EVIDENCE_REQUIRED", `/${label}/passageRefs`, emptyMessage));
				}
				for (const ref of assessment.passageRefs) {
					const passageRecord = passages.get(ref);
					if (!passageRecord) {
						diagnostics.push(diagnostic("E_REF_PASSAGE_MISSING", `/${label}/passageRefs`, `Hüküm "${assessment.id}" bilinmeyen pasaja başvuruyor: ${ref}.`));
						continue;
					}
					if (passageRecord.record.snapshotId !== assessment.snapshotId) {
						diagnostics.push(
							diagnostic(
								"E_PASSAGE_REF_INVALID",
								`/${label}/passageRefs`,
								`Pasaj "${ref}" hükmün snapshot'ına (${assessment.snapshotId}) ait değil.`,
							),
						);
					}
					if (passageMatches.get(ref) !== "exact" && passageMatches.get(ref) !== "normalized") {
						diagnostics.push(
							diagnostic("E_PASSAGE_UNVERIFIED", `/${label}/passageRefs`, `Pasaj "${ref}" kaynak metinde birebir doğrulanamadı; hüküm dayanak olamaz.`),
						);
					}
				}
				if (sourceRecord && sourceRecord.record.integrity === "retracted" && assessment.verdict === "supports") {
					diagnostics.push(
						diagnostic("E_RETRACTED_SUPPORT", `/${label}/verdict`, `Geri çekilmiş kaynak "${assessment.sourceId}" destek dayanağı olamaz.`),
					);
				}
				if (assessment.verdict === "does_not_address") {
					const snapshotScope = snapshotRecord?.record.scope;
					const complete = snapshotRecord?.record.complete === true;
					if (snapshotScope !== "full_text" || !complete) {
						diagnostics.push(
							diagnostic(
								"E_INSUFFICIENT_SCOPE",
								`/${label}/verdict`,
								`"${assessment.id}" için kayıtlı tam metin (scope=full_text, complete=true) yok; "ele almıyor" hükmü verilemez. Ajan unassessable/null kaydı sunmalıdır.`,
							),
						);
					}
				}
			}
			if (assessment.verdict !== null && snapshotRecord?.record.scope === "snippet") {
				diagnostics.push(
					diagnostic("E_SNIPPET_NOT_EVIDENCE", `/${label}/verdict`, `Arama parçası (snippet) anlamsal hükme dayanak olamaz: "${assessment.id}".`),
				);
			}
			if (assessment.verdict !== null && assessment.verdict !== "does_not_address" && snapshotRecord?.record.scope === "abstract") {
				warnings.push(
					diagnostic("W_ABSTRACT_ONLY", `/${label}/scope`, `"${assessment.id}" yalnız özet kapsamına dayanıyor; tam metin sonucu gibi sunulmamalı.`),
				);
			}
			if (sourceRecord && (sourceRecord.record.integrity === "expression_of_concern" || sourceRecord.record.integrity === "unknown")) {
				warnings.push(
					diagnostic(
						"W_INTEGRITY_UNRESOLVED",
						`/${label}/sourceId`,
						`Kaynak "${assessment.sourceId}" bütünlüğü "${sourceRecord.record.integrity}"; hüküm not düşülmeden sunulmamalı.`,
					),
				);
			}
		}

		const rollup = ensureRollup(assessment.claimId);
		if (assessment.assessment === "unassessable") {
			rollup.unassessable += 1;
			unassessableCount += 1;
		} else if (assessment.verdict) {
			rollup[assessment.verdict] += 1;
			if (assessment.assessment === "assessed") {
				if (assessment.verdict === "supports") supportsCount += 1;
				else if (assessment.verdict === "contradicts") contradictsCount += 1;
				else if (assessment.verdict === "does_not_address") doesNotAddressCount += 1;
			}
		}

		assessmentChecks.push({
			assessmentId: assessment.id,
			claimId: assessment.claimId,
			ok: diagnostics.length === before,
			codes: diagnostics.slice(before).map((item) => item.code),
		});
	}

	// Kaynak bağımsızlığı: aynı kökene dayanan kaynaklar bağımsız destek sayılmaz.
	// Kökeni beyan edilmeyen kaynak kendi kökenidir ve beyan edilmiş bir adla çakışmaz.
	const supportingSourcesByClaim = new Map();
	for (const assessment of bundle.assessments) {
		if (assessment.assessment !== "assessed" || assessment.verdict !== "supports") continue;
		const set = supportingSourcesByClaim.get(assessment.claimId) ?? new Set();
		set.add(assessment.sourceId);
		supportingSourcesByClaim.set(assessment.claimId, set);
	}
	for (const claim of bundle.claims) {
		const supporting = supportingSourcesByClaim.get(claim.id);
		if (!supporting || supporting.size < 2) continue;
		const origins = new Map();
		for (const sourceId of supporting) {
			const declared = sources.get(sourceId)?.record?.originId;
			const originId = typeof declared === "string" ? declared.trim() : "";
			origins.set(originId.length > 0 ? `declared:${normalizeOriginKey(originId)}` : `undeclared:${sourceId}`, originId);
		}
		if (origins.size !== 1) continue;
		const [originId] = origins.values();
		warnings.push(
			diagnostic(
				"W_SINGLE_ORIGIN_SUPPORT",
				`/claims/${claim.id}`,
				`"${claim.id}" iddiası ${supporting.size} kaynakla destekleniyor ama bu kaynaklar tek kökene (${originId}) dayanıyor; bağımsız destek sayılmaz.`,
			),
		);
	}

	// Kritik iddia yalnız erişilemeyen kayıtlara dayanıyorsa bulgu sayılmaz.
	const criticalWithoutSupport = [];
	for (const claim of bundle.claims) {
		if (!claim.critical) continue;
		const rollup = claimRollup.get(claim.id) ?? { supports: 0, contradicts: 0, does_not_address: 0, unassessable: 0 };
		if (rollup.supports === 0 && rollup.contradicts === 0 && rollup.unassessable > 0) {
			criticalWithoutSupport.push(claim.id);
		}
	}

	result.summary = {
		sources: bundle.sources.length,
		snapshots: bundle.snapshots.length,
		passages: bundle.passages.length,
		claims: bundle.claims.length,
		assessments: bundle.assessments.length,
		supports: supportsCount,
		contradicts: contradictsCount,
		doesNotAddress: doesNotAddressCount,
		unassessable: unassessableCount,
		criticalWithoutSupport,
		staleValidatedPaths: skipStaleCheck ? [] : collectStaleValidatedPaths(document.absolute, documentDigest),
	};

	result.bundle = bundle;
	result.ok = diagnostics.length === 0;
	result.verdict = diagnostics.length > 0 ? "BLOCKED" : criticalWithoutSupport.length > 0 ? "BLOCKED" : warnings.length > 0 ? "PASS WITH NOTES" : "PASS";
	result.validated = {
		schemaVersion: EVIDENCE_SCHEMA_VERSION,
		documentDigest,
		proposalDigest: result.proposalDigest,
		verdict: result.verdict,
		summary: result.summary,
		diagnostics,
		warnings,
		bundle,
		assessmentChecks,
		passageChecks: [...passageMatches].map(([passageId, match]) => ({ passageId, match })),
	};
	return result;
}

/** Aynı belge için üretilmiş eski doğrulama dosyalarını (belge değiştiyse) bulur. */
function collectStaleValidatedPaths(documentAbsolute, documentDigest) {
	const stale = [];
	for (let attempt = 1; attempt <= 20; attempt += 1) {
		const path = attemptFilename(documentAbsolute + EVIDENCE_VALIDATED_FILE_SUFFIX, attempt);
		if (!existsSync(path)) continue;
		try {
			const parsed = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/u, ""));
			if (parsed?.documentDigest && parsed.documentDigest !== documentDigest) stale.push(path);
		} catch {
			stale.push(path);
		}
	}
	return stale;
}

function attemptFilename(basePath, attempt) {
	if (attempt <= 1) return basePath;
	const suffix = `.a${attempt}`;
	const dot = basePath.lastIndexOf(".");
	if (dot <= basePath.length - 6) return `${basePath}${suffix}`;
	return `${basePath.slice(0, dot)}${suffix}${basePath.slice(dot)}`;
}

/** Var olan farklı içeriği ezmez: ilk boş veya birebir aynı aday yolunu seçer. */
export function pickArtifactPath(basePath, content) {
	for (let attempt = 1; attempt <= 50; attempt += 1) {
		const candidate = attemptFilename(basePath, attempt);
		if (!existsSync(candidate)) return { path: candidate, reused: false };
		let existing;
		try {
			existing = readFileSync(candidate, "utf8");
		} catch {
			continue;
		}
		if (existing === content) return { path: candidate, reused: true };
	}
	throw new ResearchError("E_ARTIFACT_CONFLICT", `Artifact için boş aday yol bulunamadı: ${basePath}`);
}

export function serializeEvidenceValidation(result) {
	return `${JSON.stringify(result.validated ?? {
		schemaVersion: EVIDENCE_SCHEMA_VERSION,
		documentDigest: result.documentDigest,
		verdict: result.verdict,
		diagnostics: result.diagnostics,
	}, null, 2)}\n`;
}

function explicitAttemptFilename(basePath, attempt) {
	const suffix = `.a${attempt}`;
	const dot = basePath.lastIndexOf(".");
	if (dot <= basePath.length - 6) return `${basePath}${suffix}`;
	return `${basePath.slice(0, dot)}${suffix}${basePath.slice(dot)}`;
}

function writeVersionedAndCanonicalArtifact(canonicalPath, content) {
	if (!existsSync(canonicalPath)) {
		writeFileAtomicSync(canonicalPath, content);
		return { path: canonicalPath, reused: false };
	}
	let currentCanonical;
	try {
		currentCanonical = readFileSync(canonicalPath, "utf8");
	} catch {
		currentCanonical = undefined;
	}
	if (currentCanonical === content) {
		return { path: canonicalPath, reused: true };
	}
	const firstArchive = explicitAttemptFilename(canonicalPath, 1);
	if (currentCanonical !== undefined && !existsSync(firstArchive)) {
		writeFileAtomicSync(firstArchive, currentCanonical);
	}
	const picked = pickArtifactPath(canonicalPath, content);
	if (!picked.reused) {
		writeFileAtomicSync(picked.path, content);
	}
	// Kanonik soneksiz artefaktı atomik olarak son doğrulama çıktısıyla güncelle (.aN geçmişi korunur).
	writeFileAtomicSync(canonicalPath, content);
	return { path: picked.path, reused: picked.reused };
}

/** Validated JSON + Markdown raporunu yazar; `.aN` geçmişini korurken kanonik dosyayı son sürüme günceller. */
export function writeEvidenceArtifacts({ workspace, documentPath, result }) {
	const workspaceRoot = resolveWorkspaceRoot(workspace);
	const document = resolveWorkspacePath({ workspaceRoot, target: documentPath, label: "belge", mustExist: true });
	const validatedContent = serializeEvidenceValidation(result);
	const validated = writeVersionedAndCanonicalArtifact(document.absolute + EVIDENCE_VALIDATED_FILE_SUFFIX, validatedContent);

	const reportContent = renderVerificationMarkdown(result);
	const report = writeVersionedAndCanonicalArtifact(document.absolute + EVIDENCE_REPORT_FILE_SUFFIX, reportContent);

	return {
		validatedPath: toWorkspaceRelative(workspaceRoot, validated.path),
		reportPath: toWorkspaceRelative(workspaceRoot, report.path),
		reused: validated.reused && report.reused,
	};
}

function escapeCell(value) {
	return String(value ?? "")
		.replace(/\r?\n/gu, " ")
		.replace(/\s+/gu, " ")
		.replace(/\|/gu, "\\|")
		.trim();
}

function truncate(value, max = 240) {
	const text = String(value ?? "");
	return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function verdictLabel(assessment) {
	if (assessment.assessment === "unassessable") return "erişilemedi / değerlendirilemedi";
	return HÜKÜM_LABELS[assessment.verdict] ?? "—";
}

function locatorLabel(locator, scope) {
	const scopeLabel = KAPSAM_LABELS[scope] ?? "—";
	if (locator.kind === "text") return `${scopeLabel}, metin [${locator.start}, ${locator.end})`;
	if (locator.kind === "page_text") return `${scopeLabel}, s. ${locator.page} [${locator.start}, ${locator.end})`;
	return `${scopeLabel}, bölüm "${escapeCell(locator.section)}" [${locator.start}, ${locator.end})`;
}

/** Motor üretimli doğrulama raporu. Deterministik: zaman damgası içermez. */
export function renderVerificationMarkdown(result) {
	const lines = [];
	lines.push("# Kanıt doğrulama raporu", "");
	lines.push(`- Belge: \`${result.documentPath}\``);
	lines.push(`- Belge özeti: \`${result.documentDigest}\``);
	lines.push(`- Öneri: \`${result.proposalPath}\``);
	lines.push(`- Motor hükmü: **${result.verdict}**`);
	lines.push("");
	lines.push(
		"Bu rapor yalnız kayıt, pasaj ve kapsam bağlantılarını denetler. \"Ajan hükmü\" sütunu KATIP doğrulayıcı ajanının değerlendirmesidir; program bilimsel doğruluğu doğrulamaz.",
		"",
	);

	const bundle = result.bundle;
	if (!bundle) {
		lines.push("## Sonuç", "", "Öneri paketi okunamadı; hiçbir hüküm kaydı üretilmedi.", "");
		lines.push("## Tanılar", "");
		for (const item of result.diagnostics) lines.push(`- \`${item.code}\` ${item.path}: ${item.message}`);
		lines.push("");
		return `${lines.join("\n")}\n`;
	}

	const claimsById = new Map(bundle.claims.map((claim) => [claim.id, claim]));
	const sourcesById = new Map(bundle.sources.map((source) => [source.id, source]));
	const snapshotsById = new Map(bundle.snapshots.map((snapshot) => [snapshot.id, snapshot]));
	const passagesById = new Map(bundle.passages.map((passage) => [passage.id, passage]));
	const checkById = new Map(result.validated?.assessmentChecks?.map((item) => [item.assessmentId, item]) ?? []);

	lines.push("## Özet", "");
	lines.push(`- Kaynak: ${result.summary.sources} · Snapshot: ${result.summary.snapshots} · Pasaj: ${result.summary.passages} · İddia: ${result.summary.claims} · Hüküm kaydı: ${result.summary.assessments}`);
	lines.push(
		`- Destekliyor: ${result.summary.supports} · Çelişiyor: ${result.summary.contradicts} · Ele almıyor: ${result.summary.doesNotAddress} · Değerlendirilemedi: ${result.summary.unassessable}`,
	);
	lines.push("");

	const groupRows = (predicate) => bundle.assessments.filter(predicate);

	const tableFor = (assessments) => {
		lines.push("| İddia | Kaynak | Ajan hükmü | Pasaj | Konum/kapsam | Programın kayıt kontrolü |");
		lines.push("| --- | --- | --- | --- | --- | --- |");
		for (const assessment of assessments) {
			const claim = claimsById.get(assessment.claimId);
			const source = sourcesById.get(assessment.sourceId);
			const snapshot = snapshotsById.get(assessment.snapshotId);
			const passage = assessment.passageRefs.map((ref) => passagesById.get(ref)).find(Boolean);
			const check = checkById.get(assessment.id);
			lines.push(
				[
					`\`${escapeCell(assessment.claimId)}\` ${escapeCell(truncate(claim?.text ?? "—"))}`,
					escapeCell(source ? `${source.title}${source.url ? ` — ${source.url}` : " (yerel)"}` : "—"),
					escapeCell(verdictLabel(assessment)),
					passage ? `\`${escapeCell(passage.id)}\` "${escapeCell(truncate(passage.quote, 180))}"` : "—",
					escapeCell(passage ? locatorLabel(passage.locator, snapshot?.scope ?? assessment.scope) : (KAPSAM_LABELS[assessment.scope ?? ""] ?? "—")),
					check ? (check.ok ? "geçti" : `reddedildi: ${check.codes.join(", ")}`) : "—",
				].join(" | ").replace(/^/u, "| ").concat(" |"),
			);
		}
		lines.push("");
	};

	lines.push("## Destekli iddialar", "");
	const supported = groupRows((item) => item.assessment === "assessed" && item.verdict === "supports");
	if (supported.length === 0) lines.push("_Kayıtlı destek yok._", "");
	else tableFor(supported);

	lines.push("## Çelişkili kanıt", "");
	const contradicted = groupRows((item) => item.assessment === "assessed" && item.verdict === "contradicts");
	if (contradicted.length === 0) lines.push("_Kayıtlı çelişki yok._", "");
	else {
		lines.push("Aynı iddia için destek ve çelişki birlikte kayıtlıysa iddia doğrulanmış sonuç sayılmaz; iki taraf da aşağıda görünür.", "");
		tableFor(contradicted);
		const supportedClaimIds = new Set(supported.map((row) => row.claimId));
		const disputedClaimIds = new Set(contradicted.map((item) => item.claimId).filter((claimId) => supportedClaimIds.has(claimId)));
		if (disputedClaimIds.size > 0) {
			lines.push(`Tartışmalı iddialar: ${[...disputedClaimIds].map((id) => `\`${id}\``).join(", ")}.`, "");
		}
	}

	lines.push("## Ele alınmayan", "");
	const notAddressed = groupRows((item) => item.assessment === "assessed" && item.verdict === "does_not_address");
	if (notAddressed.length === 0) lines.push("_Kayıt yok._", "");
	else tableFor(notAddressed);

	lines.push("## Doğrulanamadı / erişilemedi", "");
	const unassessable = groupRows((item) => item.assessment === "unassessable");
	if (unassessable.length === 0) lines.push("_Kayıt yok._", "");
	else {
		lines.push("Bu kaynaklara erişilemedi veya incelenemedi. Erişilememe \"ele almıyor\" demek değildir.");
		lines.push("");
		lines.push("| İddia | Kaynak | Durum | Gerekçe |");
		lines.push("| --- | --- | --- | --- |");
		for (const assessment of unassessable) {
			const claim = claimsById.get(assessment.claimId);
			const source = sourcesById.get(assessment.sourceId);
			lines.push(
				[
					`\`${escapeCell(assessment.claimId)}\` ${escapeCell(truncate(claim?.text ?? "—", 160))}`,
					escapeCell(source?.title ?? "—"),
					"erişilemedi / değerlendirilemedi",
					escapeCell(truncate(assessment.rationale, 240)),
				].join(" | ").replace(/^/u, "| ").concat(" |"),
			);
		}
		lines.push("");
	}

	if (result.summary.criticalWithoutSupport.length > 0) {
		lines.push("## Kritik iddialar", "");
		lines.push(
			`Şu kritik iddiaların yalnız erişilemeyen kayıtları var; bulgu olarak sunulamaz: ${result.summary.criticalWithoutSupport.map((id) => `\`${id}\``).join(", ")}.`,
			"",
		);
	}

	const notes = [...result.warnings];
	if (notes.length > 0) {
		lines.push("## Notlar", "");
		for (const item of notes) lines.push(`- \`${item.code}\` ${item.path}: ${item.message}`);
		lines.push("");
	}
	if (result.diagnostics.length > 0) {
		lines.push("## Tanılar", "");
		for (const item of result.diagnostics) lines.push(`- \`${item.code}\` ${item.path}: ${item.message}`);
		lines.push("");
	}

	const originSources = bundle.sources.filter((source) => typeof source.originId === "string" && source.originId.trim().length > 0);
	if (originSources.length > 0) {
		lines.push("## Kaynak bağımsızlığı", "");
		lines.push("| Kaynak | Köken | Dayanak |");
		lines.push("| --- | --- | --- |");
		for (const source of originSources) {
			lines.push(
				[
					`\`${escapeCell(source.id)}\` ${escapeCell(truncate(source.title, 120))}`,
					escapeCell(source.originId),
					escapeCell(source.originBasis ?? "—"),
				].join(" | ").replace(/^/u, "| ").concat(" |"),
			);
		}
		lines.push("");
		lines.push("Kökeni beyan edilmeyen kaynaklar ayrı köken sayıldı; bu kaynakların bağımsızlığı doğrulanmadı.");
		lines.push("");
	}

	lines.push("## Kaynakça", "");
	bundle.sources.forEach((source, index) => {
		const parts = [`${index + 1}. ${escapeCell(source.title)}`];
		if (source.url) parts.push(source.url);
		if (source.doi) parts.push(`doi:${source.doi}`);
		if (source.arxivId) parts.push(`arXiv:${source.arxivId}`);
		if (source.pmid) parts.push(`PMID:${source.pmid}`);
		if (!source.url) parts.push(`(yerel kaynak: ${escapeCell(source.localLabel ?? "dış URL yok")})`);
		parts.push(`bütünlük: ${source.integrity}`);
		lines.push(parts.join(" — "));
	});
	lines.push("");
	return `${lines.join("\n")}\n`;
}
