export const DOCX_PLUGIN_IDS = ["kaeu", "yok-tez", "dergipark"] as const;

export type DocxPluginId = (typeof DOCX_PLUGIN_IDS)[number];

export const DOCX_EXPORT_FORMATS = ["off", "kaeu", "yok-tez", "dergipark", "both", "all"] as const;

export type DocxExportFormat = (typeof DOCX_EXPORT_FORMATS)[number];

export interface DocxExportSettings {
	format: DocxExportFormat;
	autoOnDeliver: boolean;
	profile: string;
	citationStyle?: string;
	locale?: string;
	blindReview?: boolean;
	preflight?: boolean;
}

export type DocxBlock =
	| {
			type: "subheading";
			level: number;
			text: string;
	  }
	| {
			type: "table";
			headers: string[];
			rows: string[][];
			wide: boolean;
			number?: number;
			caption?: string;
			bookmarkId?: string;
	  }
	| {
			type: "figure";
			number: number;
			caption: string;
			imagePath: string;
			altText?: string;
			bookmarkId: string;
	  }
	| {
			type: "callout";
			kind: "note" | "info";
			text: string;
	  }
	| {
			type: "list";
			ordered: boolean;
			items: string[];
	  }
	| {
			type: "paragraph";
			text: string;
	  };

export interface DocxFigureEntry {
	number: number;
	caption: string;
	imagePath: string;
	sectionTitle: string;
	bookmarkId: string;
}

export interface DocxTableEntry {
	number: number;
	caption: string;
	sectionTitle: string;
	wide: boolean;
	bookmarkId: string;
}

export interface DocxSection {
	level: number;
	title: string;
	blocks: DocxBlock[];
}

export interface DocxSource {
	index: number;
	id: string;
	citekey: string;
	title: string;
	authors: string[];
	year: number | null;
	venue: string | null;
	doi: string | null;
	arxivId: string | null;
	pmid: string | null;
	url: string | null;
	integrity: string;
	channel: string | null;
	type?: string | null;
	genre?: string | null;
	publisher?: string | null;
	publisherPlace?: string | null;
	edition?: string | null;
	volume?: string | null;
	issue?: string | null;
	pages?: string | null;
}

export interface DocxPrismaCounts {
	identified?: number | string;
	duplicates?: number | string;
	screened?: number | string;
	excluded_title_abstract?: number | string;
	reports_sought?: number | string;
	not_retrieved?: number | string;
	assessed_fulltext?: number | string;
	excluded_fulltext?: number | string;
	included_reports?: number | string;
	included_studies?: number | string;
	awaiting?: number | string;
	pending_retrieval?: number | string;
	[key: string]: number | string | undefined;
}

export interface DocxMetadata {
	profil?: string;
	isAkisi?: string;
	konu?: string;
	etikBeyani?: string;
	cikarCatismasi?: string;
	yazarKatkisi?: string;
	kurum?: string;
	yazar?: string;
	danisman?: string;
	orcid?: string;
	telifFormu?: string;
	eposta?: string;
	[key: string]: string | undefined;
}

export interface DocxCslAuthor {
	family?: string;
	given?: string;
	literal?: string;
}

export interface DocxCslEntry {
	id: string;
	type: string;
	title: string;
	author?: DocxCslAuthor[];
	issued?: { "date-parts": [[number]] };
	"container-title"?: string;
	publisher?: string;
	"publisher-place"?: string;
	genre?: string;
	edition?: string;
	volume?: string;
	issue?: string;
	page?: string;
	DOI?: string;
	URL?: string;
}

export interface DocxWorkspacePaths {
	final: string;
	provenance: string;
	verification: string;
	inventory: string;
}

export interface DocxThesisMeta {
	university?: string;
	institute?: string;
	department?: string;
	degree?: string;
	author?: string;
	advisor?: string;
	date?: string;
}

export interface DocxIntegrityReportSummary {
	total?: number;
	verified?: number;
	retracted?: number;
	concern?: number;
	corrected?: number;
	notFound?: number;
	unverified?: number;
	metadataMismatch?: number;
	journalWarnings?: number;
}

export interface DocxIntegrityReportItem {
	citekey?: string;
	doi?: string;
	url?: string;
	title?: string;
	status?: string;
	integrity?: string;
	suspectedHallucination?: boolean;
}

export interface DocxIntegrityReport {
	summary?: DocxIntegrityReportSummary;
	results?: DocxIntegrityReportItem[];
	notes?: string[];
	retractionWatchLoaded?: boolean;
}

export interface DocxIr {
	slug: string;
	title: string;
	metadata: DocxMetadata;
	thesisMode?: boolean;
	thesisMeta?: DocxThesisMeta;
	integrityReport?: DocxIntegrityReport;
	abstractTr: string | null;
	keywordsTr: string[];
	abstractEn: string | null;
	keywordsEn: string[];
	sections: DocxSection[];
	figures: DocxFigureEntry[];
	tables: DocxTableEntry[];
	prisma: DocxPrismaCounts | null;
	sources: DocxSource[];
	cslJson: DocxCslEntry[];
	citationStyle?: string;
	locale?: string;
	formattedBibliography?: Array<{ index: number; citekey?: string; text: string }>;
	markdownRaw: string;
	provenanceRaw: string | null;
	verificationRaw: string | null;
	paths: DocxWorkspacePaths;
}

export interface DocxValidationResult {
	ok: boolean;
	sizeBytes: number;
	hasUpdateFields: boolean;
	turkishCharsPresent: boolean;
	tableCount: number;
	headingCount: number;
	imageCount: number;
	landscapeSections: number;
	pageNumberFormats: string[];
	seqFieldCount?: number;
	refFieldCount?: number;
	bookmarkCount?: number;
	errors: string[];
}

export interface DocxPostProcessResult {
	docxPath: string;
	sizeBytes: number;
	updateFields: boolean;
	lang: string;
}

export interface ExportLiteraturDocxOptions {
	workspace: string;
	slug?: string;
	reportPath?: string;
	/** Önceden ayrıştırılmış IR varsa `parseKatipWorkspace` yinelemesini atlar (not: `exportLiteraturDocx` `ir` alanlarını yerinde günceller). */
	ir?: DocxIr;
	formats: DocxPluginId[];
	outDir?: string;
	appRoot: string;
	profile?: string;
	explicitProfile?: boolean;
	thesisMode?: boolean;
	integrityReport?: DocxIntegrityReport;
	citationStyle?: string;
	locale?: string;
	blindReview?: boolean;
	preflight?: boolean;
	preflightStrict?: boolean;
}

export interface DocxPluginExportResult {
	pluginId: DocxPluginId;
	outputPath: string;
	engine: "docx-js" | "python-docx";
	validation: DocxValidationResult;
	warnings?: string[];
	profileId?: string;
	citationStyle?: string;
	blindReviewPath?: string;
	preflight?: import("./preflight.js").DocxPreflightReport;
	auxiliaryFiles?: string[];
}

export interface DocxEngineStatus {
	docxJsAvailable: boolean;
	activeEngine: "docx-js" | "python-docx";
}

export interface DocxExportRunResult {
	slug: string;
	format: DocxExportFormat;
	results: DocxPluginExportResult[];
	errors: Array<{ pluginId: DocxPluginId; error: string }>;
	ok: boolean;
}
