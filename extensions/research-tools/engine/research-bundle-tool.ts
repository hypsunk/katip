// Kanıt paketi snapshot yakalama/konumlandırma yardımcıları. `hizli_yayinla`
// yayın akışı `research-quickscan-publish.ts` üzerinden yeniden dışa aktarılır.
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

import { locateQuoteInArtifact } from "../../../scripts/lib/research/bundle-builder.mjs";
import { EVIDENCE_SOURCES_DIR_SUFFIX, normalizeDoi, resolveWorkspacePath, resolveWorkspaceRoot, sha256 } from "../../../scripts/lib/research/index.mjs";
import { isPaywalledAbstractLandingPage } from "../databases/fetch-content-helpers.js";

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
	recordedAt?: string;
	slug?: string | null;
	runId?: string | null;
	sessionId?: string | null;
	url: string | null;
	title: string;
	localLabel: string | null;
	origin?: "tool_output" | "local_file";
	fileSha256?: string;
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
const MAX_LOCAL_FILE_BYTES = 4_000_000;
const MIN_FULLTEXT_CHARS = 50;
const SHORT_PAYWALL_THRESHOLD = 1_200;
const STRONG_PAYWALL_THRESHOLD = 8_000;
const PDF_STUB_RE = /^\s*(?:PDF extracted (?:and saved )?to:|PDF saved to:|PDF indirildi\s*\([^)]*\):)[ \t]*([^\r\n]+)/iu;
const BOT_CHALLENGE_RE =
	/\b(?:making sure you(?:'|&#39;|’)?re not a bot|making sure you are not a bot|verify you are human|just a moment\.{0,3}|checking your browser|browser verification|anubis_challenge|proof of work|bot protection|ddos-guard|attention required!\s*\|\s*cloudflare|client challenge)\b/iu;
const HTTP_ERROR_STUB_RE =
	/^(?:(?:http\s*)?(?:400|401|403|404|406|410|429|500|502|503|504)\s*[:\-–]?\s*)?(?:not found|page not found|file not found|404|forbidden|unauthorized|access denied|gone|bad request|service unavailable|too many requests|internal server error|error\s*404|sayfa bulunamadı)\b[.!?\s]*$/iu;
const STRONG_PAYWALL_CUE_RE =
	/\b(?:subscription required|login required|institutional access|access through your institution|log in via an institution|buy article(?:\s+pdf)?|rent or buy|purchase access|purchase pdf|purchase instant access|rent this article|preview of subscription content|check if you have access|get access to full text|you do not have access|403 forbidden|401 unauthorized|access denied)\b|(?:ödeme duvarı|erişim engellendi|abonelik gereklidir)/iu;
const PAYWALL_CUE_RE =
	/\b(?:paywall|subscribe|subscription required|sign in|log in|login required|institutional access|access through your institution|log in via an institution|buy article(?:\s+pdf)?|rent or buy|purchase access|purchase pdf|purchase instant access|rent this article|preview of subscription content|check if you have access|get access to full text|you do not have access|access options|access denied|403 forbidden|401 unauthorized|forbidden|cloudflare|just a moment|enable javascript|captcha|ddos-guard|verify you are human|making sure you(?:'|&#39;|’)?re not a bot|not a bot|cookie consent)\b|(?:abonelik|üye girişi|oturum aç|erişim engellendi|ödeme duvarı)/iu;
const BINARY_LOCAL_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|ico|pdf|zip|gz|tar|tgz|7z|rar|bin|exe|dll|so|dylib|wasm|pt|pth|ckpt|safetensors|onnx|gguf|parquet|h5|docx|xlsx|pptx|mp3|mp4|wav|avi|mov|sqlite|db)$/iu;
const SKIP_LOCAL_RECEIPT_PATH_RE =
	/(?:^|\/)(?:\.katip-receipts\.jsonl|[^/]+\.sources\/[^/]+\.json|\.git(?:\/|$)|\.env(?:\.[^/]+)?$|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$|[^/]+\.(?:pem|key|p12|pfx)$)/iu;
const URI_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
	typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const stringField = (rec: Record<string, unknown> | undefined, key: string): string | undefined =>
	typeof rec?.[key] === "string" && (rec[key] as string).length > 0 ? (rec[key] as string) : undefined;
const numberField = (rec: Record<string, unknown> | undefined, key: string): number | undefined =>
	typeof rec?.[key] === "number" && Number.isFinite(rec[key]) ? (rec[key] as number) : undefined;
const truncateArtifact = (text: string): { text: string; truncated: boolean } =>
	text.length <= MAX_ARTIFACT_CHARS ? { text, truncated: false } : { text: text.slice(0, MAX_ARTIFACT_CHARS), truncated: true };
const shortHashFromDigest = (digest: string): string => digest.slice("sha256:".length, "sha256:".length + 12);
const shortHash = (value: string): string => shortHashFromDigest(sha256(value));
type CachedArtifactDigest =
	| { kind: "text"; textRef: string; contentHash: string; id: string }
	| { kind: "pages"; keys: readonly number[]; textRefs: readonly string[]; contentHash: string; id: string }
	| { kind: "sections"; keys: readonly string[]; textRefs: readonly string[]; contentHash: string; id: string };

const ARTIFACT_DIGEST_CACHE = new WeakMap<Artifact, CachedArtifactDigest>();

function hasExactOrderedKeys(obj: object, k0: string, k1: string): boolean {
	if (typeof (obj as { toJSON?: unknown }).toJSON === "function") return false;
	let i = 0;
	for (const key in obj) {
		if (!Object.hasOwn(obj, key)) continue;
		if (i === 0 ? key !== k0 : i === 1 ? key !== k1 : true) return false;
		i += 1;
	}
	return i === 2;
}

function isCacheableArtifact(artifact: Artifact): boolean {
	if (artifact.kind === "text") return hasExactOrderedKeys(artifact, "kind", "text");
	if (artifact.kind === "pages") {
		if (!hasExactOrderedKeys(artifact, "kind", "pages")) return false;
		for (let i = 0; i < artifact.pages.length; i += 1) {
			if (!hasExactOrderedKeys(artifact.pages[i]!, "page", "text")) return false;
		}
		return true;
	}
	if (artifact.kind === "sections") {
		if (!hasExactOrderedKeys(artifact, "kind", "sections")) return false;
		for (let i = 0; i < artifact.sections.length; i += 1) {
			if (!hasExactOrderedKeys(artifact.sections[i]!, "section", "text")) return false;
		}
		return true;
	}
	return false;
}

function matchesArtifactCache(cached: CachedArtifactDigest, artifact: Artifact): boolean {
	if (cached.kind !== artifact.kind) return false;
	if (cached.kind === "text" && artifact.kind === "text") {
		return hasExactOrderedKeys(artifact, "kind", "text") && cached.textRef === artifact.text;
	}
	if (cached.kind === "pages" && artifact.kind === "pages") {
		if (!hasExactOrderedKeys(artifact, "kind", "pages") || cached.keys.length !== artifact.pages.length) return false;
		for (let i = 0; i < artifact.pages.length; i += 1) {
			const p = artifact.pages[i]!;
			if (!hasExactOrderedKeys(p, "page", "text") || p.page !== cached.keys[i] || p.text !== cached.textRefs[i]) return false;
		}
		return true;
	}
	if (cached.kind === "sections" && artifact.kind === "sections") {
		if (!hasExactOrderedKeys(artifact, "kind", "sections") || cached.keys.length !== artifact.sections.length) return false;
		for (let i = 0; i < artifact.sections.length; i += 1) {
			const s = artifact.sections[i]!;
			if (!hasExactOrderedKeys(s, "section", "text") || s.section !== cached.keys[i] || s.text !== cached.textRefs[i]) return false;
		}
		return true;
	}
	return false;
}

function buildArtifactCacheEntry(artifact: Artifact, contentHash: string, id: string): CachedArtifactDigest {
	if (artifact.kind === "text") return { kind: "text", textRef: artifact.text, contentHash, id };
	if (artifact.kind === "pages") {
		return {
			kind: "pages",
			keys: artifact.pages.map((p) => p.page),
			textRefs: artifact.pages.map((p) => p.text),
			contentHash,
			id,
		};
	}
	return {
		kind: "sections",
		keys: artifact.sections.map((s) => s.section),
		textRefs: artifact.sections.map((s) => s.text),
		contentHash,
		id,
	};
}

function getArtifactDigest(artifact: Artifact, needText: boolean): { contentHash: string; id: string; text?: string } {
	const cached = ARTIFACT_DIGEST_CACHE.get(artifact);
	const hit = cached !== undefined && matchesArtifactCache(cached, artifact);
	if (hit && !needText) return cached;
	const text = `${JSON.stringify(artifact)}\n`;
	if (hit) return { contentHash: cached.contentHash, id: cached.id, text };
	const contentHash = sha256(text);
	const id = `n-${shortHashFromDigest(contentHash)}`;
	if (isCacheableArtifact(artifact)) {
		ARTIFACT_DIGEST_CACHE.set(artifact, buildArtifactCacheEntry(artifact, contentHash, id));
	} else if (cached !== undefined) {
		ARTIFACT_DIGEST_CACHE.delete(artifact);
	}
	return { contentHash, id, text };
}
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

function readConfinedPdfExtract(rawPath: string): { text: string; truncated: boolean; resolvedPath: string } | null {
	const trimmed = rawPath.trim().replace(/^["']|["']$/gu, "");
	if (!trimmed) return null;
	const allowedRoot = resolve(tmpdir(), "pi-web-pdf");
	const resolved = resolve(trimmed);
	const rel = relative(allowedRoot, resolved);
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
	try {
		if (!existsSync(allowedRoot)) return null;
		const realRoot = realpathSync(allowedRoot);
		const realFile = realpathSync(resolved);
		const realRel = relative(realRoot, realFile);
		if (!realRel || realRel.startsWith("..") || isAbsolute(realRel)) return null;
		if (!statSync(realFile).isFile()) return null;
		const content = readFileSync(realFile, "utf8");
		if (!content.trim()) return null;
		const bounded = truncateArtifact(content);
		return { text: bounded.text, truncated: bounded.truncated, resolvedPath: realFile };
	} catch {
		return null;
	}
}

/** `fetch_content`: her URL için tam metin snapshot'ı; PubMed özeti, okunamayan PDF yol özeti ve kısa ödeme duvarı tam metin sayılmaz. */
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
		const pdfStubMatch = PDF_STUB_RE.exec(content);
		const isPdfStub = Boolean(pdfStubMatch);
		if (pdfStubMatch?.[1]) {
			const extracted = readConfinedPdfExtract(pdfStubMatch[1]);
			if (extracted) {
				receipts.push(makeReceipt(event.toolCallId, "fetch_content", capturedAt, {
					url, title, localLabel: null, scope: "full_text", complete: !extracted.truncated,
					completenessEvidence: extracted.truncated
						? `PDF çıkarılmış metni ${MAX_ARTIFACT_CHARS} karakterde kesildi (${extracted.resolvedPath})`
						: `PDF çıkarılmış tam metni (${extracted.text.length} karakter)`,
					artifact: { kind: "text", text: extracted.text },
					raw: { url, title: rawTitle, status, pdfExtractedPath: extracted.resolvedPath },
				}));
				continue;
			}
		}
		const trimmedContent = content.trim();
		const isHttpErrorStatus = status !== null && (status === 401 || status === 403 || status === 404 || status === 410 || status === 429 || status >= 500);
		const isBotChallenge = !isPdfStub && content.length < 25_000 && (BOT_CHALLENGE_RE.test(title) || BOT_CHALLENGE_RE.test(content));
		const isTinyOrErrorStub = !isPdfStub && (
			isHttpErrorStatus
			|| trimmedContent.length < MIN_FULLTEXT_CHARS
			|| (trimmedContent.length <= 500 && HTTP_ERROR_STUB_RE.test(trimmedContent))
		);
		const isShortPaywalled = !isPdfStub && (
			(content.length < SHORT_PAYWALL_THRESHOLD && PAYWALL_CUE_RE.test(content))
			|| (content.length < STRONG_PAYWALL_THRESHOLD && STRONG_PAYWALL_CUE_RE.test(content))
		);
		const isPaywalledLanding = !isPdfStub && !isHttpErrorStatus && !isBotChallenge && !isTinyOrErrorStub && content.length >= 600 && isPaywalledAbstractLandingPage(content);
		if (isPaywalledLanding) {
			receipts.push(makeReceipt(event.toolCallId, "fetch_content", capturedAt, {
				url, title, localLabel: null, scope: "abstract", complete: false,
				completenessEvidence: `ödeme duvarlı özet/giriş sayfası (${bounded.text.length} karakter); tam metin değil`,
				artifact: { kind: "text", text: bounded.text },
				raw: { url, title: rawTitle, status, paywalled: true, contentScope: "abstract" },
			}));
			continue;
		}
		if (isPdfStub || isBotChallenge || isTinyOrErrorStub || isShortPaywalled) {
			const reason = isPdfStub
				? "PDF geçici dosyaya kaydedildi (yalnızca yol özeti); tam metin henüz okunmadı"
				: isBotChallenge
					? `bot/doğrulama engel sayfası (${bounded.text.length} karakter); tam metin değil`
					: isTinyOrErrorStub
						? `kısa/hata gövdesi yanıtı (${status ? `HTTP ${status}, ` : ""}${bounded.text.length} karakter); tam metin değil`
						: `kısa erişim/ödeme duvarı yanıtı (${bounded.text.length} karakter); tam metin değil`;
			receipts.push(makeReceipt(event.toolCallId, "fetch_content", capturedAt, {
				url, title, localLabel: null, scope: "snippet", complete: false,
				completenessEvidence: reason,
				artifact: { kind: "text", text: bounded.text },
				raw: {
					url, title: rawTitle, status,
					...(isPdfStub ? { pdfStub: true } : {}),
					...(isBotChallenge ? { botChallenge: true } : {}),
					...(isTinyOrErrorStub ? { errorStub: true } : {}),
					...(isShortPaywalled ? { paywalled: true } : {}),
				},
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

function isWithinRealRoot(realRoot: string, realTarget: string): boolean {
	const left = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
	const right = process.platform === "win32" ? realTarget.toLowerCase() : realTarget;
	const rel = relative(left, right);
	return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
}

function hasBinaryNulByte(bytes: Uint8Array): boolean {
	const probeLen = Math.min(bytes.byteLength, 8_192);
	for (let i = 0; i < probeLen; i += 1) {
		if (bytes[i] === 0) return true;
	}
	return false;
}

/** `read`: yalnızca çalışma alanı kökü içine hapsedilmiş (realpath doğrulamalı) yerel metin dosyalarını makbuzlar. */
function captureLocalRead(
	event: { toolCallId: string; input?: unknown; details?: unknown },
	capturedAt: string,
	workspaceRootInput?: string,
): CapturedReceipt[] {
	const input = asRecord(event.input);
	const rawPath = stringField(input, "path")?.trim();
	if (!rawPath || rawPath.includes("\0") || URI_SCHEME_RE.test(rawPath)) return [];
	if (BINARY_LOCAL_EXT_RE.test(rawPath)) return [];
	let workspaceRoot: string;
	try {
		workspaceRoot = resolveWorkspaceRoot(workspaceRootInput ?? process.cwd());
	} catch {
		return [];
	}
	let resolved: { absolute: string; relative: string };
	try {
		resolved = resolveWorkspacePath({ workspaceRoot, target: rawPath, label: "yerel kaynak dosyası", mustExist: true });
	} catch {
		return [];
	}
	const relPosix = resolved.relative.replace(/\\/gu, "/");
	if (SKIP_LOCAL_RECEIPT_PATH_RE.test(relPosix)) return [];
	let realRoot: string;
	let realFile: string;
	try {
		realRoot = realpathSync.native(workspaceRoot);
		realFile = realpathSync.native(resolved.absolute);
		if (!isWithinRealRoot(realRoot, realFile)) return [];
		const stat = statSync(realFile);
		if (!stat.isFile() || stat.size === 0 || stat.size > MAX_LOCAL_FILE_BYTES) return [];
	} catch {
		return [];
	}
	let bytes: Buffer;
	try {
		bytes = readFileSync(realFile);
	} catch {
		return [];
	}
	if (bytes.byteLength === 0 || bytes.byteLength > MAX_LOCAL_FILE_BYTES || hasBinaryNulByte(bytes)) return [];
	const fileSha256 = sha256(bytes);
	const fullText = bytes.toString("utf8").replace(/^\uFEFF/u, "");
	if (!fullText.trim()) return [];
	const offset = numberField(input, "offset");
	const limit = numberField(input, "limit");
	const details = asRecord(event.details);
	const detailsTruncated = Boolean(details?.truncation && asRecord(details.truncation)?.truncated === true);

	let capturedText = fullText;
	let coveredWholeFile = !detailsTruncated;
	let rangeNote = "";
	if (offset !== undefined || limit !== undefined) {
		const lines = fullText.split(/\r?\n/u);
		const startIdx = Math.max(0, Math.floor(offset ?? 1) - 1);
		if (startIdx >= lines.length) return [];
		const endIdx = limit !== undefined ? Math.min(lines.length, startIdx + Math.max(1, Math.floor(limit))) : lines.length;
		capturedText = lines.slice(startIdx, endIdx).join("\n");
		if (!capturedText.trim()) return [];
		coveredWholeFile = startIdx === 0 && endIdx >= lines.length && !detailsTruncated;
		if (!coveredWholeFile) rangeNote = `, satır ${startIdx + 1}-${endIdx}/${lines.length}`;
	}
	const bounded = truncateArtifact(capturedText);
	const complete = coveredWholeFile && !bounded.truncated;
	return [makeReceipt(event.toolCallId, "read", capturedAt, {
		url: null,
		title: relPosix,
		localLabel: relPosix,
		origin: "local_file",
		fileSha256,
		scope: complete ? "full_text" : "selected_passages",
		complete,
		completenessEvidence: complete
			? `yerel çalışma alanı dosyası (${relPosix}, ${fileSha256}, ${bounded.text.length} karakter)`
			: `yerel çalışma alanı dosyası kesiti (${relPosix}${rangeNote}, ${fileSha256}, ${bounded.text.length} karakter${bounded.truncated ? ", kesildi" : ""})`,
		artifact: { kind: "text", text: bounded.text },
		raw: {
			origin: "local_file",
			path: relPosix,
			fileSha256,
			bytes: bytes.byteLength,
			offset: offset ?? null,
			limit: limit ?? null,
		},
	})];
}

function isStandardEvidenceDocPath(relativePath: string): boolean {
	const rel = relativePath.replace(/\\/gu, "/");
	if (/^(?:outputs|papers|notes)\//iu.test(rel)) return true;
	return !rel.includes("/") && /\.md$/iu.test(rel);
}

/**
 * Standart belge yollarında (`outputs/`, `papers/`, `notes/` veya kök `*.md`)
 * `<belge>.sources/` korunur; `src/`, `experiments/` gibi çıktı dışı yollar
 * kirletilmeden `outputs/.evidence/` altında saklanır.
 */
export function resolveEvidenceSourcesDir(
	workspaceRoot: string,
	document: { absolute: string; relative: string },
): { absolute: string; relative: string; redirected: boolean } {
	const relPosix = document.relative.replace(/\\/gu, "/");
	if (isStandardEvidenceDocPath(relPosix)) {
		return {
			absolute: `${document.absolute}${EVIDENCE_SOURCES_DIR_SUFFIX}`,
			relative: `${relPosix}${EVIDENCE_SOURCES_DIR_SUFFIX}`,
			redirected: false,
		};
	}
	const slugPart = relPosix.replace(/[^a-zA-Z0-9._-]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 64) || "doc";
	const relDir = `outputs/.evidence/${slugPart}-${shortHash(relPosix)}${EVIDENCE_SOURCES_DIR_SUFFIX}`;
	const resolved = resolveWorkspacePath({ workspaceRoot, target: relDir, label: "kanıt kaynak dizini" });
	return { absolute: resolved.absolute, relative: resolved.relative.replace(/\\/gu, "/"), redirected: true };
}

export function captureReceipts(
	event: {
		toolCallId: string; toolName: string; input?: unknown; details: unknown; structuredContent?: unknown; content?: unknown; isError: boolean;
	},
	options?: { workspaceRoot?: string },
): CapturedReceipt[] {
	if (event.isError) return [];
	const capturedAt = new Date().toISOString();
	if (event.toolName === "source_check") return captureSourceCheck(event, capturedAt);
	if (event.toolName === "fetch_content") return captureFetchContent(event, capturedAt);
	if (event.toolName === "document_parse") return captureDocumentParse(event);
	if (event.toolName === "katip_science_database_search") return captureScienceDatabase(event, capturedAt);
	if (event.toolName === "alpha_get_paper") return captureAlphaGetPaper(event, capturedAt);
	if (event.toolName === "read") return captureLocalRead(event, capturedAt, options?.workspaceRoot);
	return [];
}

export function materializeSnapshots(input: {
	workspaceRoot: string; workspace: string; documentPath: string; receipts: CapturedReceipt[];
}): { documentDigest: string; sources: MaterializedSource[]; snapshots: MaterializedSnapshot[]; inspection: SnapshotInspection[]; note: string } {
	const document = resolveWorkspacePath({ workspaceRoot: input.workspaceRoot, target: input.documentPath, label: "belge", mustExist: true });
	const documentText = readFileSync(document.absolute, "utf8").replace(/^\uFEFF/u, "");
	const sourcesLocation = resolveEvidenceSourcesDir(input.workspaceRoot, document);
	const sourcesDir = sourcesLocation.absolute;
	mkdirSync(sourcesDir, { recursive: true });
	const sources = new Map<string, MaterializedSource>();
	const seenSnapshotIds = new Set<string>();
	const snapshots: MaterializedSnapshot[] = [];
	const inspection: SnapshotInspection[] = [];
	for (const receipt of input.receipts) {
		const digest = getArtifactDigest(receipt.artifact, false);
		const contentHash = digest.contentHash;
		const id = digest.id;
		const sourceKey = receipt.url ? `url:${receipt.url}` : `local:${receipt.localLabel ?? receipt.title}`;
		const sourceId = `s-${shortHash(sourceKey)}`;
		if (!sources.has(sourceId)) {
			sources.set(sourceId, { id: sourceId, url: receipt.url, title: receipt.title, integrity: "unknown", integrityEvidenceRef: null, localLabel: receipt.localLabel });
		}
		const target = join(sourcesDir, `${id}.json`);
		if (!existsSync(target)) {
			const artifactText = digest.text ?? `${JSON.stringify(receipt.artifact)}\n`;
			writeFileSync(target, artifactText, "utf8");
		}
		if (seenSnapshotIds.has(id)) continue;
		seenSnapshotIds.add(id);
		snapshots.push({
			id, sourceId, origin: "tool_output", scope: receipt.scope, capturedAt: receipt.capturedAt,
			artifactPath: `${sourcesLocation.relative}/${id}.json`,
			contentHash, complete: receipt.complete, completenessEvidence: receipt.completenessEvidence, toolCallId: receipt.toolCallId,
		});
		inspection.push({ snapshotId: id, sections: sectionList(receipt.artifact), pages: pageList(receipt.artifact) });
	}
	const redirectNote = sourcesLocation.redirected
		? ` Çıktı dışı yol olduğu için snapshot artefaktları \`${sourcesLocation.relative}\` dizininde saklandı.`
		: "";
	return {
		documentDigest: sha256(documentText), sources: [...sources.values()], snapshots, inspection,
		note: `Birincil yol: kanit_paketi_kur aracına yalnız { claims, evidence } verin; kaynak bütünlüğü (integrity/integrityEvidenceRef) gözlenen bütünlük makbuzları ve envanterden otomatik bağlanır, alıntılar snapshot artefaktlarında konumlandırılır.${redirectNote}`,
	};
}

export type ResolvedIntegrityStatus = "clean" | "corrected" | "retracted" | "expression_of_concern";

const INTEGRITY_RANK: Record<ResolvedIntegrityStatus, number> = {
	clean: 1,
	corrected: 2,
	expression_of_concern: 3,
	retracted: 4,
};

const ISO_Z_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u;

export function normalizeSourceIntegrityValue(raw: unknown): ResolvedIntegrityStatus | null {
	if (typeof raw !== "string") return null;
	const lower = raw.trim().toLowerCase();
	if (lower === "clean" || lower === "corrected" || lower === "retracted" || lower === "expression_of_concern") {
		return lower;
	}
	if (lower === "reinstated") return "corrected";
	return null;
}

export function pickStrongerIntegrity(
	left: ResolvedIntegrityStatus | null,
	right: ResolvedIntegrityStatus | null,
): ResolvedIntegrityStatus | null {
	if (!left) return right;
	if (!right) return left;
	return INTEGRITY_RANK[right] > INTEGRITY_RANK[left] ? right : left;
}

function parseIntegrityResultsFromText(text: string): Array<{ doi: string; status: ResolvedIntegrityStatus }> {
	if (!text.includes('"integrity"')) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return [];
	}
	const obj = asRecord(parsed);
	if (!obj || obj.source !== "integrity" || !Array.isArray(obj.results)) return [];
	const rows: Array<{ doi: string; status: ResolvedIntegrityStatus }> = [];
	for (const rawRow of obj.results) {
		const row = asRecord(rawRow);
		if (!row) continue;
		const doi = normalizeDoi(row.doi) ?? normalizeDoi(row.url);
		const status = normalizeSourceIntegrityValue(row.status);
		if (doi && status) rows.push({ doi: doi.toLowerCase(), status });
	}
	return rows;
}

const DB_INTEGRITY_COMPLETENESS = "gözlenen veri tabanı yanıtı (bütünlük/kimlik makbuzu)";
const INV_INTEGRITY_COMPLETENESS_PREFIX = "katip_kimlik_uzlastir envanter bütünlük makbuzu (";

function isOfficialIntegritySnapshot(snap: { completenessEvidence?: string; toolCallId?: string | null }): boolean {
	if (snap.toolCallId === "inventory-integrity") return true;
	const ev = snap.completenessEvidence;
	return typeof ev === "string" && (ev === DB_INTEGRITY_COMPLETENESS || ev.startsWith(INV_INTEGRITY_COMPLETENESS_PREFIX));
}

/**
 * Gözlenen `source: "integrity"` snapshot'larından (bellekteki makbuzlar ve diskteki
 * resmî bütünlük snapshot artefaktları) normalize edilmiş DOI -> `{ status, snapshotId }` haritası çıkarır.
 */
export function extractObservedIntegrityByDoi(input: {
	workspaceRoot: string;
	snapshots: Array<{ id: string; artifactPath: string; origin?: string; completenessEvidence?: string; toolCallId?: string | null }>;
	receipts?: CapturedReceipt[];
}): Map<string, { status: ResolvedIntegrityStatus; snapshotId: string }> {
	const map = new Map<string, { status: ResolvedIntegrityStatus; snapshotId: string }>();
	const recordRow = (doi: string, status: ResolvedIntegrityStatus, snapshotId: string) => {
		const existing = map.get(doi);
		if (!existing || INTEGRITY_RANK[status] > INTEGRITY_RANK[existing.status]) {
			map.set(doi, { status, snapshotId });
		}
	};
	const toolSnapshotIds = new Set(
		input.snapshots.filter((s) => s.origin === undefined || s.origin === "tool_output").map((s) => s.id),
	);
	const scannedSnapshots = new Set<string>();

	for (const receipt of input.receipts ?? []) {
		const cached = ARTIFACT_DIGEST_CACHE.get(receipt.artifact);
		const cacheHit = cached !== undefined && matchesArtifactCache(cached, receipt.artifact);
		const isIntegrityRaw = asRecord(receipt.raw)?.source === "integrity";
		if (!isIntegrityRaw && !cacheHit) continue;
		const snapshotId = cacheHit ? cached.id : getArtifactDigest(receipt.artifact, false).id;
		if (!toolSnapshotIds.has(snapshotId)) continue;
		scannedSnapshots.add(snapshotId);
		if (!isIntegrityRaw || receipt.artifact.kind !== "text") continue;
		for (const row of parseIntegrityResultsFromText(receipt.artifact.text)) {
			recordRow(row.doi, row.status, snapshotId);
		}
	}

	for (const snap of input.snapshots) {
		if (scannedSnapshots.has(snap.id)) continue;
		if (snap.origin !== undefined && snap.origin !== "tool_output") continue;
		if (!isOfficialIntegritySnapshot(snap)) continue;
		try {
			const resolved = resolveWorkspacePath({
				workspaceRoot: input.workspaceRoot,
				target: snap.artifactPath,
				label: "bütünlük snapshot artefaktı",
				mustExist: true,
			});
			const raw = readFileSync(resolved.absolute, "utf8");
			if (!raw.includes('\\"integrity\\"') && !raw.includes('"integrity"')) continue;
			const artifact = asRecord(JSON.parse(raw));
			if (artifact?.kind !== "text" || typeof artifact.text !== "string") continue;
			for (const row of parseIntegrityResultsFromText(artifact.text)) {
				recordRow(row.doi, row.status, snap.id);
			}
		} catch {
			// Okunamayan snapshot artefaktı atlanır.
		}
	}
	return map;
}

/**
 * Uzlaştırılmış envanterdeki (`katip_kimlik_uzlastir`) DOI bütünlük kaydını
 * ilgili kaynağa bağlı deterministik bir `tool_output` snapshot'ına dönüştürür.
 */
export function materializeInventoryIntegritySnapshot(input: {
	workspaceRoot: string;
	documentPath: string;
	sourceId: string;
	doi: string | null;
	recordId?: string | null;
	status: ResolvedIntegrityStatus;
	notices?: unknown[];
	capturedAt?: string | null;
	resolvedSourcesLocation?: { absolute: string; relative: string };
}): MaterializedSnapshot {
	const sourcesLocation = input.resolvedSourcesLocation ?? (() => {
		const document = resolveWorkspacePath({ workspaceRoot: input.workspaceRoot, target: input.documentPath, label: "belge", mustExist: true });
		const loc = resolveEvidenceSourcesDir(input.workspaceRoot, document);
		mkdirSync(loc.absolute, { recursive: true });
		return loc;
	})();
	const sourcesDir = sourcesLocation.absolute;
	const payload = {
		source: "integrity",
		origin: "katip_kimlik_uzlastir",
		...(input.recordId ? { recordId: input.recordId } : {}),
		results: [
			{
				...(input.doi ? { doi: input.doi } : {}),
				status: input.status,
				notices: Array.isArray(input.notices) ? input.notices : [],
			},
		],
	};
	const artifact: Artifact = { kind: "text", text: JSON.stringify(payload, null, 2) };
	const artifactText = `${JSON.stringify(artifact)}\n`;
	const contentHash = sha256(artifactText);
	const id = `n-${shortHash(`${input.sourceId}:${artifactText}`)}`;
	const target = join(sourcesDir, `${id}.json`);
	if (!existsSync(target)) writeFileSync(target, artifactText, "utf8");
	const capturedAt =
		typeof input.capturedAt === "string" && ISO_Z_RE.test(input.capturedAt)
			? input.capturedAt
			: new Date().toISOString();
	return {
		id,
		sourceId: input.sourceId,
		origin: "tool_output",
		scope: "selected_passages",
		capturedAt,
		artifactPath: `${sourcesLocation.relative}/${id}.json`,
		contentHash,
		complete: false,
		completenessEvidence: `katip_kimlik_uzlastir envanter bütünlük makbuzu (${input.doi ? `DOI: ${input.doi}, ` : ""}durum: ${input.status})`,
		toolCallId: "inventory-integrity",
	};
}

function compactLabel(value: string, maxLen = 72): string {
	const normalized = value.replace(/\s+/gu, " ").trim();
	return normalized.length <= maxLen ? normalized : `${normalized.slice(0, maxLen - 1)}…`;
}

/** `kaynak_hazirla` için bağlamı şişirmeyen kompakt özet metni üretir. */
export function formatPreparedSourcesSummary(input: {
	documentPath: string;
	proposalPath: string;
	materialized: ReturnType<typeof materializeSnapshots>;
}): string {
	const { materialized, proposalPath, documentPath } = input;
	const sourceById = new Map(materialized.sources.map((src) => [src.id, src]));
	const lines = [
		`Belge özeti: ${materialized.documentDigest}`,
		`Kaynak: ${materialized.sources.length} · Snapshot: ${materialized.snapshots.length}`,
		`Öneri iskeleti diske yazıldı: ${proposalPath}`,
	];
	if (materialized.snapshots.length > 0) {
		lines.push("", "| snapshotId | sourceId | kapsam | tam | kaynak |", "| --- | --- | --- | --- | --- |");
		const maxRows = 40;
		for (const snap of materialized.snapshots.slice(0, maxRows)) {
			const src = sourceById.get(snap.sourceId);
			const label = compactLabel(src?.localLabel ?? src?.title ?? src?.url ?? snap.sourceId).replace(/\|/gu, "\\|");
			lines.push(`| \`${snap.id}\` | \`${snap.sourceId}\` | ${snap.scope} | ${snap.complete ? "evet" : "hayır"} | ${label} |`);
		}
		if (materialized.snapshots.length > maxRows) {
			lines.push(`_... ve ${materialized.snapshots.length - maxRows} snapshot daha; tam liste \`${proposalPath}\` dosyasında._`);
		}
		lines.push(
			"",
			'kanit_paketi_kur evidence öğelerinde snapshotId ("n-...") alanını kullanın.',
			`Sonraki adım: \`katip_arastirma(islem: "kanit_paketi_kur", documentPath: "${documentPath}", evidenceJudgment: { schemaVersion: 1, claims: [...], evidence: [...] })\` çağırın. Kaynak bütünlüğü (integrity/integrityEvidenceRef) gözlenen makbuzlardan ve envanterden otomatik bağlanır; tam snapshot ayrıntıları \`${proposalPath}\` dosyasındadır.`,
		);
	} else {
		lines.push(
			"UYARI: Bu koşu için hiç kaynak makbuzu yok. Önce `read` (yerel çalışma alanı dosyaları), `source_check`, `fetch_content`, `document_parse` veya `katip_science_database_search` çağırın; web araçları görünmüyorsa `web_enable({})` çağırıp yeniden deneyin.",
		);
	}
	return lines.join("\n");
}

export function locateQuote(input: {
	workspaceRoot: string; documentPath: string; snapshotId: string; quote: string;
}): { locator?: Record<string, unknown>; error?: string } {
	const document = resolveWorkspacePath({ workspaceRoot: input.workspaceRoot, target: input.documentPath, label: "belge", mustExist: true });
	if (!/^n-[0-9a-f]{12}$/u.test(input.snapshotId)) return { error: `Geçersiz snapshot kimliği: ${input.snapshotId}` };
	const sourcesLocation = resolveEvidenceSourcesDir(input.workspaceRoot, document);
	const artifactPath = join(sourcesLocation.absolute, `${input.snapshotId}.json`);
	if (!existsSync(artifactPath)) return { error: `Snapshot artefaktı bulunamadı: ${input.snapshotId}. Önce kaynak_hazirla çalıştırın.` };
	let artifact: Artifact;
	try { artifact = JSON.parse(readFileSync(artifactPath, "utf8")) as Artifact; } catch (error) { return { error: `Snapshot artefaktı okunamadı: ${String(error)}` }; }
	const located = locateQuoteInArtifact(artifact, input.quote);
	if (!located.ok) return { error: located.reason };
	return { locator: { snapshotId: input.snapshotId, quoteHash: located.quoteHash, locator: located.locator } };
}
