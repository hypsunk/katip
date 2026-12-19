// `katip_arastirma(islem: "belge_uret")` için yardımcı komut şablon motoru sarmalayıcısı.
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";

import {
	ResearchError,
	foldSlugText,
	renderAuxiliaryDoc,
	resolveWorkspacePath,
	upsertRecordsToLibrary,
	writeFileAtomicSync,
	type AuxiliaryDocKind,
} from "../../../scripts/lib/research/index.mjs";
import { appendSchemaHint } from "./research-engine-schemas.js";
import { isBlockedCanonicalWrite } from "./research-run.js";

export interface AuxiliaryRenderOutcome {
	ok: boolean;
	text: string;
	details: Record<string, unknown>;
}

const LOCAL_ARTIFACT_EXT_RE = /\.(?:py|mjs|cjs|js|ts|tsx|jsx|json|jsonl|log|txt|csv|tsv|sh|bash|ps1|bat|cmd|ya?ml|toml|ini|cfg|md|sql|r|ipynb|c|cpp|h|rs|go|java)$/iu;
const FLAGGED_BAD_STATUS_VALUES = new Set([
	"not_found",
	"not-found",
	"404",
	"410",
	"fabricated",
	"hallucinated",
	"fake",
	"invalid",
	"broken",
	"dead",
	"unverified_404",
	"mismatch_404",
]);
const FLAGGED_BAD_TEXT_RE = /\b(?:HTTP\s*(?:404|410)|404\s+Not\s+Found|uydurma\s+DOI|sahte\s+DOI|fabricated\s+DOI|fake\s+DOI|bulunamayan\s+DOI|ge[çc]ersiz\s+DOI|halüsinasyon(?:\s+kaynak|\s+DOI)?)\b|\((?:404|HTTP\s*404|not\s+found|uydurma|sahte|fabricated)\)/iu;
const PLACEHOLDER_FAKE_DOI_RE = /^10\.(?:(?:1000|9999)\/(?:fake|dummy|placeholder|fabricated|nonexistent|example\.fake)[.\-_/]?|0{4}\/|x{4}\/)/iu;

function deriveProvenancePath(outputPath: string): string {
	const trimmed = outputPath.trim();
	if (/\.provenance\.md$/iu.test(trimmed)) return trimmed;
	if (/\.md$/iu.test(trimmed)) return trimmed.replace(/\.md$/iu, ".provenance.md");
	return `${trimmed}.provenance.md`;
}

function readOptionalString(record: Record<string, unknown>, key: string): string {
	const v = record[key];
	return typeof v === "string" ? v.trim() : "";
}

function extractDoiCandidate(record: Record<string, unknown>): string {
	const direct = readOptionalString(record, "doi") || readOptionalString(record, "DOI");
	if (direct) return direct.replace(/^doi:\s*/iu, "").replace(/^https?:\/\/(?:dx\.)?doi\.org\//iu, "").trim();
	for (const key of ["doiUrl", "url", "URL"]) {
		const raw = readOptionalString(record, key);
		const m = /^https?:\/\/(?:dx\.)?doi\.org\/(10\.\d{4,9}\/[^\s?#]+)/iu.exec(raw);
		if (m?.[1]) return m[1];
	}
	return "";
}

/**
 * Yerel `file:///` betik/günlük/kod artefaktlarını ve açıkça 404/uydurma olarak
 * işaretlenmiş DOI kayıtlarını kalıcı referans kütüphanesine aktarım dışında bırakır.
 */
export function isPersistableBibliographicSource(record: Record<string, unknown>): boolean {
	const url = readOptionalString(record, "url") || readOptionalString(record, "URL");
	const doiUrl = readOptionalString(record, "doiUrl");
	for (const candidate of [url, doiUrl]) {
		if (!candidate) continue;
		if (/^file:\/\//iu.test(candidate)) return false;
		if (/^[a-zA-Z]:[\\/]/u.test(candidate) || candidate.startsWith("\\\\")) return false;
		if (!/^[a-z][a-z0-9+.-]*:\/\//iu.test(candidate) && LOCAL_ARTIFACT_EXT_RE.test(candidate.split(/[?#]/u)[0] ?? "")) {
			return false;
		}
	}
	if (record.exists === false || record.isFabricated === true || record.fabricated === true) return false;
	const httpStatus = typeof record.httpStatus === "number" ? record.httpStatus : typeof record.statusCode === "number" ? record.statusCode : undefined;
	if (httpStatus === 404 || httpStatus === 410) return false;
	for (const key of ["status", "integrity", "verificationStatus", "doiStatus"]) {
		const val = readOptionalString(record, key).toLowerCase();
		if (val && FLAGGED_BAD_STATUS_VALUES.has(val)) return false;
	}
	const doi = extractDoiCandidate(record);
	if (doi && PLACEHOLDER_FAKE_DOI_RE.test(doi)) return false;
	const textCheck = [
		readOptionalString(record, "title"),
		readOptionalString(record, "note"),
		readOptionalString(record, "notes"),
		readOptionalString(record, "statusNote"),
		readOptionalString(record, "reason"),
	]
		.filter(Boolean)
		.join(" ");
	if (textCheck && FLAGGED_BAD_TEXT_RE.test(textCheck)) return false;
	if (!url && !doiUrl && !doi) {
		const title = readOptionalString(record, "title");
		if (title && !/\s/u.test(title) && LOCAL_ARTIFACT_EXT_RE.test(title)) return false;
	}
	return true;
}

function allocateAuxiliaryPaths(workspaceRoot: string, baseRel: string, baseProvRel: string | null): { outRel: string; provRel: string | null } {
	const resolvedBase = resolveWorkspacePath({ workspaceRoot, target: baseRel, label: "yardımcı çıktı" });
	const resolvedProv = baseProvRel
		? resolveWorkspacePath({ workspaceRoot, target: baseProvRel, label: "yardımcı kaynak kökeni" })
		: null;
	if (!existsSync(resolvedBase.absolute) && (!resolvedProv || !existsSync(resolvedProv.absolute))) {
		return { outRel: baseRel, provRel: baseProvRel };
	}
	for (let suffix = 2; suffix < 1000; suffix += 1) {
		const absOut = resolvedBase.absolute.replace(/\.md$/u, `-${suffix}.md`);
		const absProv = resolvedProv ? resolvedProv.absolute.replace(/\.provenance\.md$/u, `-${suffix}.provenance.md`) : null;
		if (!existsSync(absOut) && (!absProv || !existsSync(absProv))) {
			return {
				outRel: baseRel.replace(/\.md$/u, `-${suffix}.md`),
				provRel: baseProvRel ? baseProvRel.replace(/\.provenance\.md$/u, `-${suffix}.provenance.md`) : null,
			};
		}
	}
	return { outRel: baseRel, provRel: baseProvRel };
}

export function handleRenderAuxiliaryDoc(input: {
	workspaceRoot: string;
	slug: string;
	docKind: AuxiliaryDocKind;
	payload: unknown;
	outputPath?: string;
	overwrite?: boolean;
	saveToLibrary?: boolean;
	date?: string;
}): AuxiliaryRenderOutcome {
	try {
		const slug = foldSlugText(input.slug).split("-").filter(Boolean).slice(0, 8).join("-");
		if (!slug) {
			return { ok: false, text: "Geçerli bir slug zorunlu.", details: { error: "E_SLUG_INVALID" } };
		}

		const rendered = renderAuxiliaryDoc({
			docKind: input.docKind,
			slug,
			payload: input.payload,
			date: input.date,
		});

		const customOutRel = input.outputPath?.trim() || undefined;
		const collisionFree = !customOutRel && input.overwrite !== true
			? allocateAuxiliaryPaths(input.workspaceRoot, rendered.defaultOutputPath, rendered.defaultProvenancePath)
			: {
					outRel: customOutRel ?? rendered.defaultOutputPath,
					provRel: rendered.defaultProvenancePath
						? (customOutRel ? deriveProvenancePath(customOutRel) : rendered.defaultProvenancePath)
						: null,
				};

		const target = resolveWorkspacePath({
			workspaceRoot: input.workspaceRoot,
			target: collisionFree.outRel,
			label: "yardımcı araştırma çıktısı",
		});
		const targetBlock = isBlockedCanonicalWrite(input.workspaceRoot, target.absolute);
		if (targetBlock.blocked) {
			throw new ResearchError("E_CANONICAL_WRITE_BLOCKED", targetBlock.reason);
		}
		const provTarget = rendered.provenance && collisionFree.provRel
			? resolveWorkspacePath({
					workspaceRoot: input.workspaceRoot,
					target: collisionFree.provRel,
					label: "kaynak kökeni",
				})
			: null;
		if (provTarget) {
			const provBlock = isBlockedCanonicalWrite(input.workspaceRoot, provTarget.absolute);
			if (provBlock.blocked) {
				throw new ResearchError("E_CANONICAL_WRITE_BLOCKED", provBlock.reason);
			}
		}
		writeFileAtomicSync(target.absolute, rendered.markdown);
		const outputUri = pathToFileURL(target.absolute).href;

		let provenancePath: string | null = null;
		let provenanceUri: string | null = null;
		if (rendered.provenance && provTarget) {
			writeFileAtomicSync(provTarget.absolute, rendered.provenance);
			provenancePath = provTarget.relative;
			provenanceUri = pathToFileURL(provTarget.absolute).href;
		}

		let librarySaved: { libraryPath: string; added: number; updated: number; total: number } | undefined;
		let libraryWarning: string | undefined;
		const payloadSources =
			input.payload && typeof input.payload === "object" && !Array.isArray(input.payload) && Array.isArray((input.payload as { sources?: unknown[] }).sources)
				? ((input.payload as { sources: unknown[] }).sources.filter((s) => s && typeof s === "object") as Record<string, unknown>[])
				: [];
		const persistableSources = payloadSources.filter(isPersistableBibliographicSource);
		const librarySkippedCount = payloadSources.length - persistableSources.length;
		if (input.saveToLibrary !== false && persistableSources.length > 0) {
			try {
				const saved = upsertRecordsToLibrary({ workspace: input.workspaceRoot, records: persistableSources });
				librarySaved = { libraryPath: saved.libraryPath, added: saved.added, updated: saved.updated, total: saved.total };
			} catch (err) {
				libraryWarning = `Kaynak kütüphanesine aktarım başarısız: ${err instanceof Error ? err.message : String(err)}`;
			}
		}

		const lines = [
			`Belge motor tarafından üretildi (${input.docKind}):`,
			`- Belge: ${target.relative} (${outputUri})`,
			...(provenancePath ? [`- Kaynak kökeni: ${provenancePath} (${provenanceUri})`] : []),
			...(librarySaved ? [`- Kütüphane: ${librarySaved.libraryPath} (+${librarySaved.added} yeni, ${librarySaved.updated} güncel, toplam ${librarySaved.total})`] : []),
			...(input.saveToLibrary !== false && librarySkippedCount > 0 ? [`- Kütüphaneye aktarılmayan (yerel dosya / 404 / uydurma DOI): ${librarySkippedCount} kayıt`] : []),
			...(libraryWarning ? [`- Uyarı: ${libraryWarning}`] : []),
		];
		if (rendered.lint.warnings.length > 0) {
			lines.push(`- Linter notları (${rendered.lint.warnings.length}): ${rendered.lint.warnings.map((w) => w.message).join("; ")}`);
		}
		return {
			ok: true,
			text: lines.join("\n"),
			details: {
				slug,
				docKind: input.docKind,
				outputPath: target.relative,
				outputUri,
				provenancePath,
				provenanceUri,
				...(librarySaved ? { librarySaved } : {}),
				...(input.saveToLibrary !== false && librarySkippedCount > 0 ? { librarySkippedCount } : {}),
				...(libraryWarning ? { libraryWarning } : {}),
				digest: rendered.digest,
				lint: rendered.lint,
			},
		};
	} catch (error) {
		const message = error instanceof ResearchError ? `${error.code}: ${error.message}` : String(error);
		return {
			ok: false,
			text: error instanceof ResearchError && error.code === "E_AUX_INVALID" ? appendSchemaHint(message, input.docKind) : message,
			details: { error: message },
		};
	}
}
