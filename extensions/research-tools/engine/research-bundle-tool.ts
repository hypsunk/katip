// Kanıt paketi snapshot yakalama/konumlandırma yardımcıları. `hizli_yayinla`
// yayın akışı `research-quickscan-publish.ts` üzerinden yeniden dışa aktarılır.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { locateQuoteInArtifact } from "../../../scripts/lib/research/bundle-builder.mjs";
import { EVIDENCE_SOURCES_DIR_SUFFIX, resolveWorkspacePath, sha256 } from "../../../scripts/lib/research/index.mjs";

export {
	detectFullTextRecordIds,
	handleQuickScanPublish,
	type QuickScanExportFormat,
	type QuickScanPublishOutcome,
	type WebCoverageInput,
} from "./research-quickscan-publish.js";

export type SnapshotScope = "full_text" | "abstract" | "selected_passages" | "snippet";
export type Artifact =
	| { kind: "text"; text: string }
	| { kind: "pages"; pages: { page: number; text: string }[] }
	| { kind: "sections"; sections: { section: string; text: string }[] };

export interface CapturedReceipt {
	toolCallId: string;
	toolName: string;
	capturedAt: string;
	url: string | null;
	title: string;
	localLabel: string | null;
	scope: SnapshotScope;
	complete: boolean;
	completenessEvidence: string;
	artifact: Artifact;
	raw: unknown;
}

export interface MaterializedSource {
	id: string;
	url: string | null;
	title: string;
	integrity: "unknown";
	integrityEvidenceRef: null;
	localLabel: string | null;
}

export interface MaterializedSnapshot {
	id: string;
	sourceId: string;
	origin: "tool_output";
	scope: SnapshotScope;
	capturedAt: string;
	artifactPath: string;
	contentHash: string;
	complete: boolean;
	completenessEvidence: string;
	toolCallId: string;
}

export interface SnapshotInspection {
	snapshotId: string;
	sections: { section: string; length: number }[];
	pages: number[];
}

const MAX_ARTIFACT_CHARS = 4_000_000;
const PDF_STUB_RE = /^\s*PDF extracted and saved to:/iu;
const PAYWALL_CUE_RE =
	/\b(?:paywall|subscribe|subscription required|sign in|log in|login required|institutional access|purchase access|rent this article|access denied|403 forbidden|401 unauthorized|forbidden|cloudflare|just a moment|enable javascript|captcha|ddos-guard|verify you are human|cookie consent)\b|(?:abonelik|üye girişi|oturum aç|erişim engellendi|ödeme duvarı)/iu;

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
	typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const stringField = (rec: Record<string, unknown> | undefined, key: string): string | undefined =>
	typeof rec?.[key] === "string" && (rec[key] as string).length > 0 ? (rec[key] as string) : undefined;
const numberField = (rec: Record<string, unknown> | undefined, key: string): number | undefined =>
	typeof rec?.[key] === "number" && Number.isFinite(rec[key]) ? (rec[key] as number) : undefined;
const truncateArtifact = (text: string): { text: string; truncated: boolean } =>
	text.length <= MAX_ARTIFACT_CHARS ? { text, truncated: false } : { text: text.slice(0, MAX_ARTIFACT_CHARS), truncated: true };
const shortHash = (value: string): string => sha256(value).slice("sha256:".length, "sha256:".length + 12);
const sectionList = (artifact: Artifact): { section: string; length: number }[] =>
	artifact.kind === "sections" ? artifact.sections.map((item) => ({ section: item.section, length: item.text.length })) : [];
const pageList = (artifact: Artifact): number[] => (artifact.kind === "pages" ? artifact.pages.map((item) => item.page) : []);

function makeReceipt(
	toolCallId: string,
	toolName: string,
	capturedAt: string,
	fields: Omit<CapturedReceipt, "toolCallId" | "toolName" | "capturedAt">,
): CapturedReceipt {
	return { toolCallId, toolName, capturedAt, ...fields };
}

/** `source_check` artefaktı: her kaynak için ayrı seçili-pasaj snapshot'ı. */
function captureSourceCheck(event: { toolCallId: string; details: unknown }, capturedAt: string): CapturedReceipt[] {
	const artifact = asRecord(asRecord(event.details)?.artifact);
	if (!artifact) return [];
	const byUrl = new Map<string, { title: string; texts: string[] }>();
	for (const raw of Array.isArray(artifact.passages) ? artifact.passages : []) {
		const p = asRecord(raw);
		const url = stringField(p, "source_url");
		const text = stringField(p, "text");
		if (!url || !text) continue;
		const entry = byUrl.get(url) ?? { title: "", texts: [] };
		if (entry.texts.length < 40) entry.texts.push(text);
		byUrl.set(url, entry);
	}
	for (const raw of Array.isArray(artifact.sources) ? artifact.sources : []) {
		const s = asRecord(raw);
		const url = stringField(s, "url");
		if (!url) continue;
		const entry = byUrl.get(url) ?? { title: "", texts: [] };
		entry.title = stringField(s, "title") ?? entry.title;
		byUrl.set(url, entry);
	}
	const receipts: CapturedReceipt[] = [];
	for (const [url, entry] of byUrl) {
		if (entry.texts.length === 0) continue;
		const sections = entry.texts.map((text, index) => ({ section: `secili-pasaj-${index + 1}`, text }));
		receipts.push(makeReceipt(event.toolCallId, "source_check", capturedAt, {
			url, title: entry.title || url, localLabel: null, scope: "selected_passages", complete: false,
			completenessEvidence: `${entry.texts.length} seçili pasaj; tam metin değil`,
			artifact: { kind: "sections", sections }, raw: artifact,
		}));
	}
	return receipts;
}

/** `fetch_content`: her URL için tam metin snapshot'ı; PubMed özeti, PDF yol özeti ve kısa ödeme duvarı tam metin sayılmaz. */
function captureFetchContent(event: { toolCallId: string; structuredContent?: unknown }, capturedAt: string): CapturedReceipt[] {
	const urls = Array.isArray(asRecord(event.structuredContent)?.urls) ? (asRecord(event.structuredContent)!.urls as unknown[]) : [];
	const receipts: CapturedReceipt[] = [];
	for (const raw of urls) {
		const entry = asRecord(raw);
		const url = stringField(entry, "url");
		const content = stringField(entry, "content");
		if (!url || !content || stringField(entry, "error")) continue;
		const bounded = truncateArtifact(content);
		const status = numberField(entry, "status") ?? null;
		const rawTitle = stringField(entry, "title") ?? null;
		const title = rawTitle ?? url;
		if (stringField(entry, "contentScope") === "abstract") {
			receipts.push(makeReceipt(event.toolCallId, "fetch_content", capturedAt, {
				url, title, localLabel: null, scope: "abstract", complete: false,
				completenessEvidence: bounded.truncated ? `PubMed kaydı (özet ve üstveri) ${MAX_ARTIFACT_CHARS} karakterde kesildi; tam metin değil` : "PubMed kaydı (özet ve üstveri); tam metin değil",
				artifact: { kind: "text", text: bounded.text }, raw: { url, title: rawTitle, status, contentScope: "abstract", provenance: asRecord(entry?.provenance) ?? null },
			}));
			continue;
		}
		const isPdfStub = PDF_STUB_RE.test(content);
		const isShortPaywalled = !isPdfStub && content.length < 1200 && (status === 401 || status === 403 || PAYWALL_CUE_RE.test(content));
		if (isPdfStub || isShortPaywalled) {
			receipts.push(makeReceipt(event.toolCallId, "fetch_content", capturedAt, {
				url, title, localLabel: null, scope: "snippet", complete: false,
				completenessEvidence: isPdfStub ? "PDF geçici dosyaya kaydedildi (yalnızca yol özeti); tam metin henüz okunmadı" : `kısa erişim/ödeme duvarı yanıtı (${bounded.text.length} karakter); tam metin değil`,
				artifact: { kind: "text", text: bounded.text }, raw: { url, title: rawTitle, status, ...(isPdfStub ? { pdfStub: true } : { paywalled: true }) },
			}));
			continue;
		}
		receipts.push(makeReceipt(event.toolCallId, "fetch_content", capturedAt, {
			url, title, localLabel: null, scope: "full_text", complete: !bounded.truncated,
			completenessEvidence: bounded.truncated ? `getirilen metin ${MAX_ARTIFACT_CHARS} karakterde kesildi` : `getirilen tam sayfa metni (${bounded.text.length} karakter)`,
			artifact: { kind: "text", text: bounded.text }, raw: { url, title: rawTitle, status },
		}));
	}
	return receipts;
}

/** `document_parse`: JSON sayfa çıktısı veya `.txt`/`.md` metin çıktısından snapshot yakalar. */
function captureDocumentParse(event: { toolCallId: string; details: unknown }): CapturedReceipt[] {
	const details = asRecord(event.details);
	const outputPath = stringField(details, "outputPath");
	if (!outputPath) return [];
	let rawContent: string;
	try { rawContent = readFileSync(outputPath, "utf8"); } catch { return []; }
	const sourcePath = stringField(details, "sourcePath") ?? "yerel belge";
	const pageCount = numberField(details, "pageCount");
	const warnings = Array.isArray(details?.warnings) ? details.warnings.length : 0;
	const outputFormat = stringField(details, "outputFormat")?.toLowerCase();
	const lowerPath = outputPath.toLowerCase();
	const isExplicitText = outputFormat === "text" || lowerPath.endsWith(".txt") || lowerPath.endsWith(".md");
	const tryJson = outputFormat === "json" || lowerPath.endsWith(".json") || (!isExplicitText && /^\s*[[{]/u.test(rawContent));
	const now = new Date().toISOString();

	if (tryJson) {
		let parsed: unknown;
		try { parsed = JSON.parse(rawContent); } catch { if (outputFormat === "json" || lowerPath.endsWith(".json")) return []; }
		if (parsed !== undefined) {
			const root = asRecord(parsed);
			const pagesRaw = Array.isArray(root?.pages) ? root.pages : Array.isArray(parsed) ? parsed : [];
			const pages: { page: number; text: string }[] = [];
			for (const raw of pagesRaw) {
				const p = asRecord(raw);
				const pageNum = numberField(p, "pageNum") ?? numberField(p, "page");
				const text = stringField(p, "text");
				if (typeof pageNum === "number" && Number.isInteger(pageNum) && pageNum >= 1 && text) pages.push({ page: pageNum, text: truncateArtifact(text).text });
			}
			if (pages.length === 0) return [];
			const totalPages = pageCount ?? numberField(root, "pageCount");
			return [makeReceipt(event.toolCallId, "document_parse", now, {
				url: null, title: sourcePath, localLabel: sourcePath, scope: "full_text",
				complete: typeof totalPages === "number" ? totalPages === pages.length && warnings === 0 : false,
				completenessEvidence: typeof totalPages === "number"
					? `${pages.length}/${totalPages} sayfa metni${warnings > 0 ? `, ${warnings} uyarı` : ""}`
					: `${pages.length} sayfa metni; toplam sayfa sayısı gözlenmedi`,
				artifact: { kind: "pages", pages }, raw: { sourcePath: stringField(details, "sourcePath") ?? null, outputFormat: outputFormat ?? "json", pageCount: totalPages ?? null },
			})];
		}
	}

	if (!rawContent.trim()) return [];
	const bounded = truncateArtifact(rawContent);
	return [makeReceipt(event.toolCallId, "document_parse", now, {
		url: null, title: sourcePath, localLabel: sourcePath, scope: "full_text",
		complete: !bounded.truncated && warnings === 0,
		completenessEvidence: typeof pageCount === "number"
			? `${pageCount} sayfalık metin çıktısı (${bounded.text.length} karakter)${warnings > 0 ? `, ${warnings} uyarı` : ""}`
			: `ayrıştırılmış metin çıktısı (${bounded.text.length} karakter)${warnings > 0 ? `, ${warnings} uyarı` : ""}`,
		artifact: { kind: "text", text: bounded.text }, raw: { sourcePath: stringField(details, "sourcePath") ?? null, outputFormat: outputFormat ?? "text", pageCount: pageCount ?? null },
	})];
}

function mapDatabaseSections(raw: unknown): { section: string; text: string }[] {
	if (!Array.isArray(raw)) return [];
	const mapped: { section: string; text: string }[] = [];
	raw.forEach((item, index) => {
		const sec = asRecord(item);
		const text = stringField(sec, "textSnippet") ?? stringField(sec, "text");
		if (text) mapped.push({ section: stringField(sec, "title") ?? stringField(sec, "sectionType") ?? `bolum-${index + 1}`, text });
	});
	return mapped;
}

/** Bilimsel veri tabanı aramaları: `details.results[]` veya üst-düzey bölüm snippet'leri ve bütünlük makbuzu. */
function captureScienceDatabase(event: { toolCallId: string; details: unknown }, capturedAt: string): CapturedReceipt[] {
	const details = asRecord(event.details);
	if (!details) return [];
	const source = stringField(details, "source") ?? null;
	const isBioc = source === "bioc";
	const topUrl = stringField(details, "url") ?? stringField(details, "sourceUrl") ?? null;
	const topTitle = stringField(details, "title") ?? stringField(details, "query") ?? "bilimsel veri tabanı makbuzu";
	const results = Array.isArray(details.results) ? details.results.map(asRecord).filter((r): r is Record<string, unknown> => Boolean(r)) : [];
	const receipts: CapturedReceipt[] = [];

	for (const row of results) {
		if (row.fullTextAvailable === false) continue;
		const mapped = mapDatabaseSections(row.sections);
		if (row.fullTextAvailable !== true && mapped.length === 0) continue;
		const pmcid = stringField(row, "pmcid");
		const pmid = stringField(row, "pmid");
		const doi = stringField(row, "doi");
		const rowRaw = { source, fullTextAvailable: row.fullTextAvailable === true, pmcid: pmcid ?? null, pmid: pmid ?? null, doi: doi ?? null };
		const common = {
			url: stringField(row, "url") ?? stringField(row, "sourceUrl") ?? topUrl,
			title: stringField(row, "title") ?? topTitle,
			localLabel: pmcid ?? (pmid ? `PMID:${pmid}` : doi ?? null),
			scope: "selected_passages" as const,
			complete: false,
		};
		if (mapped.length > 0) {
			receipts.push(makeReceipt(event.toolCallId, "katip_science_database_search", capturedAt, {
				...common, completenessEvidence: `${mapped.length} bölüm metin parçası (textSnippet); tam metin değil`,
				artifact: { kind: "sections", sections: mapped }, raw: { ...rowRaw, sections: mapped.length },
			}));
		} else if (isBioc && row.fullTextAvailable === true) {
			receipts.push(makeReceipt(event.toolCallId, "katip_science_database_search", capturedAt, {
				...common, completenessEvidence: "bioc tam metin erişimi (sonuç kaydı)",
				artifact: { kind: "text", text: JSON.stringify(row, null, 2).slice(0, 200_000) }, raw: rowRaw,
			}));
		}
	}

	const topSections = mapDatabaseSections(details.sections);
	if (topSections.length > 0 && receipts.length === 0) {
		receipts.push(makeReceipt(event.toolCallId, "katip_science_database_search", capturedAt, {
			url: topUrl, title: topTitle, localLabel: null, scope: "selected_passages", complete: false,
			completenessEvidence: `${topSections.length} bölüm metin parçası (textSnippet); tam metin değil`,
			artifact: { kind: "sections", sections: topSections }, raw: { source, sections: topSections.length },
		}));
	}

	const biocHasFullText = isBioc && (receipts.length > 0 || (results.length > 0 && results.some((r) => r.fullTextAvailable === true)));
	if (isBioc && !biocHasFullText) return [];
	if (!isBioc || (receipts.length === 0 && biocHasFullText)) {
		receipts.push(makeReceipt(event.toolCallId, "katip_science_database_search", capturedAt, {
			url: topUrl, title: topTitle, localLabel: null, scope: "selected_passages", complete: false,
			completenessEvidence: "gözlenen veri tabanı yanıtı (bütünlük/kimlik makbuzu)",
			artifact: { kind: "text", text: JSON.stringify(details, null, 2).slice(0, 200_000) }, raw: { source },
		}));
	}
	return receipts;
}

function extractAlphaIdFromInput(paper: string | undefined): string | undefined {
	const trimmed = paper?.trim();
	if (!trimmed) return undefined;
	const match = /^(?:https?:\/\/)?(?:www\.)?(?:arxiv\.org\/(?:abs|pdf|html)|alphaxiv\.org\/(?:abs|overview))\/([^/?#]+)/iu.exec(trimmed);
	return (match ? match[1]! : trimmed).replace(/\.pdf$/iu, "").trim() || undefined;
}

/** `alpha_get_paper`: yalnızca `fullText === true && !isFallback` olduğunda tam metin olarak işaretlenir. */
function captureAlphaGetPaper(
	event: { toolCallId: string; input?: unknown; details: unknown; structuredContent?: unknown; content?: unknown },
	capturedAt: string,
): CapturedReceipt[] {
	const details = asRecord(event.details) ?? asRecord(event.structuredContent);
	const input = asRecord(event.input);
	const firstResult = Array.isArray(details?.results) && details.results.length > 0 ? asRecord(details.results[0]) : undefined;
	const textParts = Array.isArray(event.content)
		? event.content.map((item) => (item && typeof item === "object" && "text" in item && typeof item.text === "string" ? item.text : "")).filter(Boolean).join("\n")
		: "";
	const objectContent = details?.content && typeof details.content === "object" ? JSON.stringify(details.content, null, 2) : undefined;
	const rawText = stringField(details, "content") ?? stringField(details, "text") ?? objectContent ??
		(textParts.trim().length > 0 ? textParts : undefined) ?? (details ? JSON.stringify(details, null, 2) : undefined);
	if (!rawText) return [];
	const bounded = truncateArtifact(rawText);
	const paperId = stringField(details, "arxivId") ?? stringField(details, "paperId") ?? stringField(details, "id") ??
		stringField(firstResult, "arxiv_id") ?? extractAlphaIdFromInput(stringField(input, "paper"));
	const isFallback = details?.isFallback === true || stringField(details, "fallbackNote") !== undefined;
	const fullTextFlag = details?.fullText === true ? true : details?.fullText === false ? false : input?.fullText === true;
	const isVerifiedFullText = fullTextFlag === true && !isFallback;
	const url = stringField(details, "url") ?? stringField(firstResult, "url") ?? (paperId ? `https://arxiv.org/abs/${paperId}` : null);
	return [makeReceipt(event.toolCallId, "alpha_get_paper", capturedAt, {
		url,
		title: stringField(details, "title") ?? stringField(firstResult, "title") ?? (paperId ? `alphaXiv:${paperId}` : "alphaXiv makale çıktısı"),
		localLabel: paperId ? `alphaXiv:${paperId}` : null,
		scope: isFallback ? "abstract" : isVerifiedFullText ? "full_text" : "selected_passages",
		complete: isVerifiedFullText && !bounded.truncated,
		completenessEvidence: isFallback
			? `alpha_get_paper yedek arXiv özeti (${bounded.text.length} karakter); tam metin değil`
			: isVerifiedFullText
				? `alpha_get_paper tam metin (${bounded.text.length} karakter)`
				: `alpha_get_paper yapay zekâ/bölüm çıktısı (${bounded.text.length} karakter); ham tam metin değil`,
		artifact: { kind: "text", text: bounded.text },
		raw: { url, paperId: paperId ?? null, arxivId: paperId ?? null, fullText: fullTextFlag, isFallback },
	})];
}

export function captureReceipts(event: {
	toolCallId: string; toolName: string; input?: unknown; details: unknown; structuredContent?: unknown; content?: unknown; isError: boolean;
}): CapturedReceipt[] {
	if (event.isError) return [];
	const capturedAt = new Date().toISOString();
	if (event.toolName === "source_check") return captureSourceCheck(event, capturedAt);
	if (event.toolName === "fetch_content") return captureFetchContent(event, capturedAt);
	if (event.toolName === "document_parse") return captureDocumentParse(event);
	if (event.toolName === "katip_science_database_search") return captureScienceDatabase(event, capturedAt);
	if (event.toolName === "alpha_get_paper") return captureAlphaGetPaper(event, capturedAt);
	return [];
}

export function materializeSnapshots(input: {
	workspaceRoot: string; workspace: string; documentPath: string; receipts: CapturedReceipt[];
}): { documentDigest: string; sources: MaterializedSource[]; snapshots: MaterializedSnapshot[]; inspection: SnapshotInspection[]; note: string } {
	const document = resolveWorkspacePath({ workspaceRoot: input.workspaceRoot, target: input.documentPath, label: "belge", mustExist: true });
	const documentText = readFileSync(document.absolute, "utf8").replace(/^\uFEFF/u, "");
	const sourcesDir = `${document.absolute}${EVIDENCE_SOURCES_DIR_SUFFIX}`;
	mkdirSync(sourcesDir, { recursive: true });
	const sources = new Map<string, MaterializedSource>();
	const snapshots: MaterializedSnapshot[] = [];
	const inspection: SnapshotInspection[] = [];
	for (const receipt of input.receipts) {
		const artifactText = `${JSON.stringify(receipt.artifact)}\n`;
		const contentHash = sha256(artifactText);
		const id = `n-${shortHash(artifactText)}`;
		const sourceKey = receipt.url ? `url:${receipt.url}` : `local:${receipt.localLabel ?? receipt.title}`;
		const sourceId = `s-${shortHash(sourceKey)}`;
		if (!sources.has(sourceId)) {
			sources.set(sourceId, { id: sourceId, url: receipt.url, title: receipt.title, integrity: "unknown", integrityEvidenceRef: null, localLabel: receipt.localLabel });
		}
		const target = join(sourcesDir, `${id}.json`);
		if (!existsSync(target)) writeFileSync(target, artifactText, "utf8");
		if (snapshots.some((item) => item.id === id)) continue;
		snapshots.push({
			id, sourceId, origin: "tool_output", scope: receipt.scope, capturedAt: receipt.capturedAt,
			artifactPath: `${document.relative}${EVIDENCE_SOURCES_DIR_SUFFIX}/${id}.json`,
			contentHash, complete: receipt.complete, completenessEvidence: receipt.completenessEvidence, toolCallId: receipt.toolCallId,
		});
		inspection.push({ snapshotId: id, sections: sectionList(receipt.artifact), pages: pageList(receipt.artifact) });
	}
	return {
		documentDigest: sha256(documentText), sources: [...sources.values()], snapshots, inspection,
		note: "sources kayıtlarına integrity ve integrityEvidenceRef alanlarını kendiniz eklemelisiniz; inspection yalnız pasaj seçimi içindir, pakete kopyalanmaz.",
	};
}

export function locateQuote(input: {
	workspaceRoot: string; documentPath: string; snapshotId: string; quote: string;
}): { locator?: Record<string, unknown>; error?: string } {
	const document = resolveWorkspacePath({ workspaceRoot: input.workspaceRoot, target: input.documentPath, label: "belge", mustExist: true });
	if (!/^n-[0-9a-f]{12}$/u.test(input.snapshotId)) return { error: `Geçersiz snapshot kimliği: ${input.snapshotId}` };
	const artifactPath = join(`${document.absolute}${EVIDENCE_SOURCES_DIR_SUFFIX}`, `${input.snapshotId}.json`);
	if (!existsSync(artifactPath)) return { error: `Snapshot artefaktı bulunamadı: ${input.snapshotId}. Önce kaynak_hazirla çalıştırın.` };
	let artifact: Artifact;
	try { artifact = JSON.parse(readFileSync(artifactPath, "utf8")) as Artifact; } catch (error) { return { error: `Snapshot artefaktı okunamadı: ${String(error)}` }; }
	const located = locateQuoteInArtifact(artifact, input.quote);
	if (!located.ok) return { error: located.reason };
	return { locator: { snapshotId: input.snapshotId, quoteHash: located.quoteHash, locator: located.locator } };
}
