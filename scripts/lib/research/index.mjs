// KATIP iç araştırma motorunun public yüzeyi.
//
// CLI (`katip arastirma ...`) ve Pi extension (`katip_arastirma`) aynı modülleri
// import eder; ikinci bir uygulama, ayrı executable veya servis yoktur.
export {
	EVIDENCE_ASSESSOR_SCHEMA,
	EVIDENCE_ASSESSMENT_SCHEMA,
	EVIDENCE_BUNDLE_FILE_SUFFIX,
	EVIDENCE_BUNDLE_SCHEMA,
	EVIDENCE_CLAIM_SCHEMA,
	EVIDENCE_PASSAGE_SCHEMA,
	EVIDENCE_REPORT_FILE_SUFFIX,
	EVIDENCE_SCHEMA_VERSION,
	EVIDENCE_SNAPSHOT_SCHEMA,
	EVIDENCE_SOURCES_DIR_SUFFIX,
	EVIDENCE_SOURCE_SCHEMA,
	EVIDENCE_VALIDATED_FILE_SUFFIX,
	PASSAGE_LOCATOR_SCHEMA,
	SNAPSHOT_ARTIFACT_SCHEMA,
	SOURCE_INTEGRITY_VALUES,
	VERDICT_VALUES,
} from "./schemas.mjs";
export {
	normalizeForComparison,
	pickArtifactPath,
	renderVerificationMarkdown,
	serializeEvidenceValidation,
	validateEvidenceBundleSync,
	writeEvidenceArtifacts,
} from "./evidence.mjs";
export {
	LITERATUR_MODES,
	LITERATUR_MODE_ALIASES,
	RUN_PROFILE_VERSION,
	RUN_SCHEMA_VERSION,
	RUN_STAGES,
	RUN_WORKFLOWS,
	allocateSlug,
	beforeStage,
	checkRun,
	computeInputDigest,
	createRun,
	foldSlugText,
	lastStepFor,
	normalizeLiteraturMode,
	normalizeResearchSlug,
	readRun,
	resumeRun,
	reviseCandidate,
	runPaths,
	runStatus,
	selectSlugWords,
	stateDigest,
	stepFor,
	stripSlugRunSuffix,
	submitStage,
	updateRunMetadata,
	withRunClaim,
} from "./store.mjs";
export { acquireClaim, claimDirectoryFor } from "./lock.mjs";
export {
	CHANNEL_STATUSES,
	EXTENDED_RESEARCH_CHANNELS,
	RESEARCH_CHANNELS,
	TOPIC_CHANNELS,
	YEAR_FLAG_CHANNELS,
	validateChannelCoverage,
} from "./coverage.mjs";
export {
	CHANNEL_LEDGER_RELATIVE,
	activeResearchRun,
	activeResearchSlug,
	readChannelReceipts,
	recordChannelReceipt,
	summarizeChannelReceipts,
	validateChannelReceipts,
} from "./channel-ledger.mjs";
export { buildPublicationFiles, publicationStatus, publishRun, verificationCoversDraft } from "./publication.mjs";
export {
	CERTAINTY_LEVELS,
	CHECKLIST_REGISTRY,
	GRADE_DOWNGRADE_DOMAINS,
	GRADE_UPGRADE_DOMAINS,
	LITERATUR_PROFILE_IDS,
	PROFILES,
	PROFILE_IDS,
	PROFILE_VERSION,
	QUALITY_TOOLS,
	REPORTING_ONLY_STANDARDS,
	SCREENING_REASONS,
	checkProfileCompleteness,
	checklistItemsFor,
	computePrisma,
	dedupeObservations,
	getProfile,
	secondAssessorSampleSize,
	standardsDigest,
	validateChecklist,
	validateGradeRow,
	validateProtocolChange,
	validateQualityAssessment,
} from "./profiles.mjs";
export {
	foldTurkish,
	normalizeArxivId,
	normalizeDoi,
	normalizePmid,
	normalizePmcid,
	normalizeTitle,
	publishedVersionKey,
	recordFingerprint,
	strongIdentityKey,
} from "./identity.mjs";
export {
	BLOCK_KINDS,
	SYNTHESIS_SCHEMA_VERSION,
	buildCitationMap,
	renderProvenance,
	renderResearchReport,
	validateSynthesis,
} from "./render.mjs";
export {
	formatRepairFeedback,
	normalizeEnumFields,
	parseTolerantJson,
} from "./normalize-json.mjs";
export {
	INVENTORY_SCHEMA_VERSION,
	dedupeCanonicalRecords,
	enrichSourcesFromInventory,
	extractCanonicalRow,
	mergePreprintIntoPublishedRecord,
	renderCoverageTableMarkdown,
	renderQueryLogMarkdown,
	verifyMetadataMatch,
} from "./inventory.mjs";
export {
	authorsMatch,
	canonicalizeCorpusAuthors,
	extractAuthorProfiles,
	normalizeOrcid,
	parseAuthorName,
	pickBestCanonicalName,
	unifyAuthors,
} from "./author-identity.mjs";
export {
	PREPRINT_DOI_PREFIXES,
	collapsePreprintPairs,
	detectPreprintServer,
	extractPreprintLinks,
	isPreprintDoi,
	isPreprintPublishedPair,
} from "./preprint-linker.mjs";
export {
	JOURNAL_CROSSREF_BASE,
	JOURNAL_DEFAULT_TIMEOUT_MS,
	JOURNAL_INACTIVE_YEAR_GAP,
	JOURNAL_OPENALEX_BASE,
	JOURNAL_USER_AGENT,
	compareJournalNames,
	lookupJournalMetadata,
	normalizeIssn,
	validateEntryJournal,
	validateIssnChecksum,
} from "./journal-validation.mjs";
export {
	DOI_METADATA_TITLE_THRESHOLD,
	FUZZY_CONFLICT_TITLE_THRESHOLD,
	FUZZY_VERIFIED_TITLE_THRESHOLD,
	HALLUCINATION_CROSSREF_BASE,
	HALLUCINATION_DEFAULT_TIMEOUT_MS,
	HALLUCINATION_OPENALEX_BASE,
	HALLUCINATION_USER_AGENT,
	authorsCompatible,
	compareAuthorLists,
	computeTitleSimilarity,
	evaluateYearCompatibility,
	extractAuthorSurnames,
	formatIntegrityReportMarkdown,
	verifyDoiLessReference,
	verifyDoiMetadataMatch,
} from "./reference-hallucination.mjs";
export { lintRenderedReport } from "./output-linter.mjs";
export { checkDocumentConsistency } from "./consistency-check.mjs";
export {
	CSL_STYLES,
	DEFAULT_CSL_LOCALE,
	SUPPORTED_CSL_LOCALES,
	formatBibliography,
	formatCitationCluster,
	formatSingleReference,
	normalizeCitationStyle,
	normalizeCslLocale,
	parseCslAuthorName,
	recordToCslItem,
} from "./csl-formatter.mjs";
export {
	formatIntegrityReportTurkish,
	loadRetractionWatch,
	retractionWatchIndexFromCsv,
	verifyReferencesIntegrity,
} from "./doi-integrity.mjs";
export {
	evaluateStrictGate,
	normalizeIntegrityInput,
	verifySourcesGate,
} from "./verify-gate.mjs";
export {
	QUICK_SCAN_JUDGMENT_SCHEMA,
	QUICK_SCAN_RELEVANCE_THRESHOLD,
	QUICK_SCAN_REQUIRED_HEADINGS,
	QUICK_SCAN_SUPPORTING_THRESHOLD,
	coerceJudgmentNumbers,
	renderQuickScanReport,
	validateQuickScanJudgment,
} from "./render-quick-scan.mjs";
export {
	EVIDENCE_JUDGMENT_SCHEMA,
	buildEvidenceBundleProposal,
	locateQuoteInArtifact,
} from "./bundle-builder.mjs";
export {
	RESEARCH_SYNTHESIS_SCHEMA,
	REVIEW_REPORT_SCHEMA,
	renderReviewMarkdown,
	validateResearchSynthesis,
	validateReviewReport,
} from "./synthesis-schema.mjs";
export {
	EN_ONLY_DISCOVERY_CHANNELS,
	MULTILINGUAL_DISCOVERY_CHANNELS,
	SCRAPE_DISCOVERY_CHANNELS,
	SCRAPE_DOI_MATRIX_CHANNELS,
	SCRAPE_EXTENDED_DISCOVERY_CHANNELS,
	allocateScrapePaths,
	formatApa7Citation,
	renderScrapeOutputs,
	writeScrapeBundle,
} from "./render-scrape.mjs";
export {
	SCRAPE_CSV_HEADERS,
	allocateCitationKey,
	serializeScrapeBibtex,
	serializeScrapeCslJson,
	serializeScrapeCsv,
} from "./export-scrape.mjs";
export {
	AUXILIARY_DOC_KINDS,
	AUXILIARY_DOC_SCHEMAS,
	renderAuxiliaryDoc,
	validateAuxiliaryDoc,
} from "./render-auxiliary.mjs";
export { ONERI_SCHEMA, renderOneri } from "./render-auxiliary-extra.mjs";
export {
	DEFAULT_REFERENCE_LIBRARY_RELATIVE,
	formatReferenceEntry,
	importReferencesToLibrary,
	parseBibtex,
	parseCslJson,
	readReferenceLibrary,
	resolveCitekeysInMarkdown,
	collectPublishedLibraryRecords,
	upsertRecordsToLibrary,
} from "./reference-library.mjs";
export {
	DEFAULT_THESIS_CHAPTERS,
	THESIS_SCHEMA_VERSION,
	assembleThesis,
	initThesisWorkspace,
	readThesisManifest,
	thesisStatus,
	thesisWorkspaceDir,
} from "./thesis-assembler.mjs";
export {
	assertSystematicPublicationReady,
	isSystematicLiteratur,
	resolveSystematicPrisma,
	validateSystematicEvidenceProposal,
} from "./systematic-gates.mjs";
export {
	ResearchError,
	ensureDir,
	isInside,
	readJsonFile,
	readTextFile,
	resolveWorkspacePath,
	resolveWorkspaceRoot,
	sha256,
	stripBom,
	toWorkspaceRelative,
	writeFileAtomicSync,
	writeTempFileSync,
} from "./workspace.mjs";

import { validateEvidenceBundleSync } from "./evidence.mjs";

/** Public giriş: kanıt paketini belgeye ve kaynak artefaktlarına karşı doğrular. */
export async function validateEvidenceBundle(input) {
	if (!input || typeof input !== "object") {
		throw new TypeError("validateEvidenceBundle: giriş nesnesi zorunlu.");
	}
	const { workspace, proposalPath, documentPath } = input;
	return validateEvidenceBundleSync({ workspace, proposalPath, documentPath });
}
