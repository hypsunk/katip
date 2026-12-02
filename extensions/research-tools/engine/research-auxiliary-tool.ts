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

export interface AuxiliaryRenderOutcome {
	ok: boolean;
	text: string;
	details: Record<string, unknown>;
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
		const candOut = baseRel.replace(/\.md$/u, `-${suffix}.md`);
		const candProv = baseProvRel ? baseProvRel.replace(/\.provenance\.md$/u, `-${suffix}.provenance.md`) : null;
		const absOut = resolveWorkspacePath({ workspaceRoot, target: candOut, label: "yardımcı çıktı" }).absolute;
		const absProv = candProv ? resolveWorkspacePath({ workspaceRoot, target: candProv, label: "yardımcı kaynak kökeni" }).absolute : null;
		if (!existsSync(absOut) && (!absProv || !existsSync(absProv))) {
			return { outRel: candOut, provRel: candProv };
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

		const collisionFree = !input.outputPath && input.overwrite !== true
			? allocateAuxiliaryPaths(input.workspaceRoot, rendered.defaultOutputPath, rendered.defaultProvenancePath)
			: { outRel: input.outputPath ?? rendered.defaultOutputPath, provRel: rendered.defaultProvenancePath };

		const target = resolveWorkspacePath({
			workspaceRoot: input.workspaceRoot,
			target: collisionFree.outRel,
			label: "yardımcı araştırma çıktısı",
		});
		writeFileAtomicSync(target.absolute, rendered.markdown);
		const outputUri = pathToFileURL(target.absolute).href;

		let provenancePath: string | null = null;
		let provenanceUri: string | null = null;
		if (rendered.provenance && collisionFree.provRel) {
			const provTarget = resolveWorkspacePath({
				workspaceRoot: input.workspaceRoot,
				target: collisionFree.provRel,
				label: "kaynak kökeni",
			});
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
		if (input.saveToLibrary !== false && payloadSources.length > 0) {
			try {
				const saved = upsertRecordsToLibrary({ workspace: input.workspaceRoot, records: payloadSources });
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
