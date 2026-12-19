// `/ozetle` için deterministik belge parçalayıcı (`belge_parcala`) ve `/deney`
// için doğrulanmış deney defteri kaydedici (`deney_kaydet`).
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import {
	ResearchError,
	foldSlugText,
	isInside,
	parseTolerantJson,
	resolveWorkspacePath,
	sha256,
	writeFileAtomicSync,
	type ResolvedWorkspacePath,
} from "../../../scripts/lib/research/index.mjs";
import type { ReportToolOutcome } from "./research-report-tool.js";
import { isBlockedCanonicalWrite } from "./research-run.js";

const DEFAULT_MAX_CHUNK_CHARS = 16_000;
const DEFAULT_OVERLAP_CHARS = 400;
const ALLOWED_TEMP_PDF_DIR = "pi-web-pdf";
const ALLOWED_TEMP_DOCPARSER_PREFIX = "pi-document-parse-";

function isAllowedTempToolDirName(name: string): boolean {
	return name === ALLOWED_TEMP_PDF_DIR || name.startsWith(ALLOWED_TEMP_DOCPARSER_PREFIX);
}

function realpathExistingAncestor(target: string, label: string): { existing: string; real: string } {
	let current = target;
	while (!existsSync(current)) {
		const parent = dirname(current);
		if (parent === current) {
			throw new ResearchError("E_WORKSPACE_ESCAPE", `${label} için var olan bir üst dizin bulunamadı: ${target}`);
		}
		current = parent;
	}
	return { existing: current, real: realpathSync.native(current) };
}

function extractAllowedTempRoot(tmpRootReal: string, canonicalPath: string): string | null {
	if (!isInside(tmpRootReal, canonicalPath) || canonicalPath === tmpRootReal) {
		return null;
	}
	const rel = relative(tmpRootReal, canonicalPath);
	const segments = rel.split(sep).filter(Boolean);
	if (segments.length < 2 || !isAllowedTempToolDirName(segments[0]!)) {
		return null;
	}
	return join(tmpRootReal, segments[0]!);
}

/**
 * Geçici araç çıktılarının (`pi-web-pdf` veya `pi-document-parse-*`) kanonik
 * `realpathSync(tmpdir())` altında kaldığını doğrular; kaçışları `E_WORKSPACE_ESCAPE` ile reddeder.
 */
function resolveAllowedTempToolSource(target: string, label: string): ResolvedWorkspacePath {
	// Göreli yollar ve `..` segmentleri çalışma alanı dışına geçici dizin üzerinden kaçışı engellemek için reddedilir.
	if (!isAbsolute(target) || target.split(/[\\/]/u).includes("..")) {
		throw new ResearchError("E_WORKSPACE_ESCAPE", `${label} çalışma alanının dışına çıkıyor: ${target}`);
	}
	const rawTmpRoot = tmpdir();
	if (!existsSync(rawTmpRoot)) {
		throw new ResearchError("E_WORKSPACE_ESCAPE", `${label} çalışma alanının dışına çıkıyor: ${target}`);
	}
	const tmpRootReal = realpathSync.native(rawTmpRoot);
	const candidate = resolve(target);

	let candidateLstat: ReturnType<typeof lstatSync> | null = null;
	try {
		candidateLstat = lstatSync(candidate);
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
			throw error;
		}
	}

	if (!existsSync(candidate)) {
		if (candidateLstat?.isSymbolicLink()) {
			throw new ResearchError("E_WORKSPACE_ESCAPE", `${label} sembolik bağlantıyla geçici araç dizininin dışına çıkıyor: ${target}`);
		}
		const ancestor = realpathExistingAncestor(dirname(candidate), label);
		const canonicalMissing = resolve(ancestor.real, relative(ancestor.existing, candidate));
		if (!extractAllowedTempRoot(tmpRootReal, canonicalMissing)) {
			throw new ResearchError("E_WORKSPACE_ESCAPE", `${label} çalışma alanının dışına çıkıyor: ${target}`);
		}
		throw new ResearchError("E_PATH_MISSING", `${label} bulunamadı: ${target}`);
	}

	const real = realpathSync.native(candidate);
	const allowedRoot = extractAllowedTempRoot(tmpRootReal, real);
	if (!allowedRoot) {
		throw new ResearchError("E_WORKSPACE_ESCAPE", `${label} çalışma alanının dışına çıkıyor: ${target}`);
	}
	const rootStat = lstatSync(allowedRoot);
	if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
		throw new ResearchError("E_WORKSPACE_ESCAPE", `${label} geçici araç dizini geçersiz: ${target}`);
	}
	const allowedRootReal = realpathSync.native(allowedRoot);
	if (!isInside(allowedRootReal, real) || real === allowedRootReal) {
		throw new ResearchError("E_WORKSPACE_ESCAPE", `${label} sembolik bağlantıyla geçici araç dizininin dışına çıkıyor: ${target}`);
	}
	if (candidateLstat?.isSymbolicLink()) {
		throw new ResearchError("E_PATH_NOT_REGULAR", `${label} sembolik bağlantı olamaz: ${target}`);
	}
	if (!candidateLstat?.isFile()) {
		throw new ResearchError("E_PATH_NOT_REGULAR", `${label} düzenli bir dosya değil: ${target}`);
	}
	return { absolute: real, relative: real };
}

function resolveChunkSourcePath(workspaceRoot: string, target: string): ResolvedWorkspacePath {
	try {
		return resolveWorkspacePath({ workspaceRoot, target, label: "kaynak belge", mustExist: true });
	} catch (error) {
		if (!(error instanceof ResearchError) || error.code !== "E_WORKSPACE_ESCAPE") {
			throw error;
		}
		return resolveAllowedTempToolSource(target, "kaynak belge");
	}
}

function readDocumentUnits(absolutePath: string): Array<{ label: string; text: string }> {
	const raw = readFileSync(absolutePath, "utf8").replace(/^\uFEFF/u, "");
	if (absolutePath.toLowerCase().endsWith(".json")) {
		try {
			const parsed = JSON.parse(raw) as { pages?: Array<{ pageNum?: number; page?: number; text?: string }> };
			if (Array.isArray(parsed?.pages)) {
				return parsed.pages
					.filter((p) => typeof p?.text === "string" && p.text.trim().length > 0)
					.map((p, idx) => ({ label: `Sayfa ${p.pageNum ?? p.page ?? idx + 1}`, text: p.text!.trim() }));
			}
		} catch {
			// Düz metin olarak devam et.
		}
	}
	const sections: Array<{ label: string; text: string }> = [];
	let currentLabel = "Giriş";
	let buf: string[] = [];
	for (const line of raw.split(/\r?\n/u)) {
		const heading = /^#{1,3}\s+(.+)$/u.exec(line);
		if (heading && buf.length > 0) {
			sections.push({ label: currentLabel, text: buf.join("\n").trim() });
			currentLabel = heading[1]!.trim();
			buf = [line];
		} else {
			if (heading && buf.length === 0) currentLabel = heading[1]!.trim();
			buf.push(line);
		}
	}
	if (buf.length > 0) sections.push({ label: currentLabel, text: buf.join("\n").trim() });
	return sections.filter((s) => s.text.length > 0);
}

export function handleChunkDocument(input: {
	workspaceRoot: string;
	slug?: string;
	sourcePath?: string;
	maxChunkChars?: number;
	overlapChars?: number;
}): ReportToolOutcome {
	const slug = input.slug ? foldSlugText(input.slug).split("-").filter(Boolean).slice(0, 8).join("-") : "";
	if (!slug || !input.sourcePath) {
		return { ok: false, text: "belge_parcala için slug ve sourcePath zorunlu.", details: { error: "E_ARGUMENT_MISSING" } };
	}
	try {
		const source = resolveChunkSourcePath(input.workspaceRoot, input.sourcePath);
		const maxChars = typeof input.maxChunkChars === "number" && input.maxChunkChars >= 1000 ? Math.floor(input.maxChunkChars) : DEFAULT_MAX_CHUNK_CHARS;
		const overlap = typeof input.overlapChars === "number" && input.overlapChars >= 0 ? Math.min(Math.floor(input.overlapChars), Math.floor(maxChars / 4)) : DEFAULT_OVERLAP_CHARS;
		const units = readDocumentUnits(source.absolute);

		const chunks: Array<{ index: number; path: string; labels: string[]; chars: number; sha256: string }> = [];
		const chunksDirRel = `outputs/.drafts/${slug}-chunks`;
		const chunksDir = resolveWorkspacePath({ workspaceRoot: input.workspaceRoot, target: chunksDirRel, label: "parça dizini" });
		let currentText = "";
		let currentLabels: string[] = [];
		let lastTail = "";

		const emitChunk = (raw: string, labels: string[]): string => {
			const cleaned = raw.trim();
			if (!cleaned) return "";
			const bounded = cleaned.length > maxChars ? cleaned.slice(0, maxChars).trimEnd() : cleaned;
			if (!bounded) return "";
			const idx = chunks.length + 1;
			const fileName = `chunk-${String(idx).padStart(3, "0")}.txt`;
			const absTarget = join(chunksDir.absolute, fileName);
			const relTarget = `${chunksDir.relative}/${fileName}`;
			if (existsSync(absTarget)) {
				resolveWorkspacePath({ workspaceRoot: input.workspaceRoot, target: relTarget, label: "parça dosyası" });
			}
			writeFileAtomicSync(absTarget, `${bounded}\n`);
			chunks.push({
				index: idx,
				path: relTarget,
				labels: [...new Set(labels)],
				chars: bounded.length,
				sha256: sha256(bounded),
			});
			if (overlap <= 0) return "";
			return bounded.length > overlap ? bounded.slice(-overlap).trimStart() : bounded;
		};

		const flushChunk = () => {
			if (!currentText.trim()) {
				currentText = "";
				currentLabels = [];
				return;
			}
			lastTail = emitChunk(currentText, currentLabels);
			currentText = "";
			currentLabels = [];
		};

		for (const unit of units) {
			const block = `[${unit.label}]\n${unit.text}`.trim();
			if (!block) continue;
			if (block.length > maxChars) {
				flushChunk();
				let offset = 0;
				if (lastTail) {
					const prefix = `${lastTail}\n\n`;
					const firstBudget = maxChars - prefix.length;
					if (firstBudget > 0) {
						const firstPart = block.slice(0, firstBudget);
						lastTail = emitChunk(`${prefix}${firstPart}`, [unit.label]);
						offset = firstBudget > overlap ? firstBudget - overlap : firstBudget;
					} else {
						lastTail = "";
					}
				}
				while (offset < block.length) {
					const end = Math.min(block.length, offset + maxChars);
					const slice = block.slice(offset, end);
					lastTail = emitChunk(slice, [unit.label]);
					if (end >= block.length) break;
					offset += Math.max(1, maxChars - overlap);
				}
				continue;
			}
			if (currentText.length > 0 && currentText.length + block.length + 2 > maxChars) {
				flushChunk();
			}
			if (!currentText && lastTail) {
				const availForTail = maxChars - block.length - 2;
				if (availForTail > 0) {
					const fitTail = lastTail.length <= availForTail ? lastTail : lastTail.slice(-availForTail).trimStart();
					currentText = fitTail ? `${fitTail}\n\n${block}` : block;
				} else {
					currentText = block;
				}
				lastTail = "";
			} else {
				currentText = currentText ? `${currentText}\n\n${block}` : block;
			}
			currentLabels.push(unit.label);
		}
		flushChunk();

		const manifestRel = join("outputs", ".drafts", `${slug}-chunks`, "manifest.json").replace(/\\/gu, "/");
		const manifestTarget = resolveWorkspacePath({ workspaceRoot: input.workspaceRoot, target: manifestRel, label: "parça manifesti" });
		const manifest = { schemaVersion: 1, slug, sourcePath: source.relative, totalChunks: chunks.length, maxChars, chunks };
		writeFileAtomicSync(manifestTarget.absolute, `${JSON.stringify(manifest, null, 2)}\n`);

		return {
			ok: true,
			text: `Belge ${chunks.length} parçaya bölündü: ${manifestTarget.relative}`,
			details: manifest,
		};
	} catch (error) {
		const message = error instanceof ResearchError ? `${error.code}: ${error.message}` : String(error);
		return { ok: false, text: message, details: { error: message } };
	}
}

export function handleRecordExperiment(input: {
	workspaceRoot: string;
	experiment: unknown;
	ledgerPath?: string;
}): ReportToolOutcome {
	const parsed = parseTolerantJson(input.experiment);
	if (!parsed.ok || !parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
		return { ok: false, text: "deney_kaydet için geçerli bir experiment JSON nesnesi zorunlu.", details: { error: "E_EXPERIMENT_INVALID" } };
	}
	const exp = parsed.value as Record<string, unknown>;
	const iteration = Number(exp.iteration);
	const metricValue = Number(exp.metricValue);
	const hypothesis = typeof exp.hypothesis === "string" ? exp.hypothesis.trim() : "";
	const metricName = typeof exp.metricName === "string" ? exp.metricName.trim() : "";
	const direction = exp.direction === "lower" ? "lower" : exp.direction === "higher" ? "higher" : null;
	const decision = exp.decision === "baseline" || exp.decision === "keep" || exp.decision === "discard" || exp.decision === "crash"
		? exp.decision
		: null;
	const command = typeof exp.command === "string" ? exp.command.trim() : "";
	if (!Number.isInteger(iteration) || iteration < 0 || !Number.isFinite(metricValue) || !hypothesis || !metricName || !direction || !decision || !command) {
		return {
			ok: false,
			text: "experiment nesnesi şu zorunlu alanları taşımalı: iteration (int>=0), hypothesis, metricName, metricValue (sayı), direction (higher|lower), decision (baseline|keep|discard|crash), command.",
			details: { error: "E_EXPERIMENT_INVALID" },
		};
	}

	try {
		const target = resolveWorkspacePath({
			workspaceRoot: input.workspaceRoot,
			target: input.ledgerPath?.trim() || "autoresearch.jsonl",
			label: "deney defteri",
		});
		const ledgerBlock = isBlockedCanonicalWrite(input.workspaceRoot, target.absolute);
		if (ledgerBlock.blocked) {
			throw new ResearchError("E_CANONICAL_WRITE_BLOCKED", ledgerBlock.reason);
		}
		const existingEntries: Array<Record<string, unknown>> = [];
		if (existsSync(target.absolute)) {
			for (const line of readFileSync(target.absolute, "utf8").split("\n")) {
				if (!line.trim()) continue;
				try {
					existingEntries.push(JSON.parse(line) as Record<string, unknown>);
				} catch {
					// Bozuk satırı yoksay.
				}
			}
		}

		const sameMetricEntries = existingEntries.filter((e) => e.metricName === metricName);
		const baselinePool = sameMetricEntries.length > 0 ? sameMetricEntries : existingEntries;
		const establishedBaselineEntry =
			baselinePool.find((e) => e.iteration === 0 && typeof e.metricValue === "number" && Number.isFinite(e.metricValue))
			?? baselinePool.find((e) => e.decision === "baseline" && typeof e.metricValue === "number" && Number.isFinite(e.metricValue))
			?? baselinePool.find((e) => typeof e.baselineValue === "number" && Number.isFinite(e.baselineValue))
			?? baselinePool.find((e) => typeof e.metricValue === "number" && Number.isFinite(e.metricValue));
		const establishedBaseline = establishedBaselineEntry
			? (typeof establishedBaselineEntry.metricValue === "number" && (establishedBaselineEntry.iteration === 0 || establishedBaselineEntry.decision === "baseline")
				? establishedBaselineEntry.metricValue
				: typeof establishedBaselineEntry.baselineValue === "number"
					? establishedBaselineEntry.baselineValue
					: (establishedBaselineEntry.metricValue as number))
			: undefined;
		const callerBaseline = typeof exp.baselineValue === "number" && Number.isFinite(exp.baselineValue) ? exp.baselineValue : undefined;
		const allowReset = exp.resetBaseline === true || (establishedBaseline === undefined && (iteration === 0 || decision === "baseline"));
		const baselineVal = establishedBaseline !== undefined && !allowReset
			? establishedBaseline
			: (callerBaseline ?? metricValue);
		const warnings: string[] = [];
		if (establishedBaseline !== undefined && !allowReset && callerBaseline !== undefined && Math.abs(callerBaseline - establishedBaseline) > 1e-9) {
			warnings.push(`Baz değer yerleşik 0. yineleme bazına (${establishedBaseline}) kilitlendi; gelen ${callerBaseline} yok sayıldı (sıfırlamak için resetBaseline: true kullanın).`);
		}
		if (existingEntries.some((e) => e.iteration === iteration)) {
			warnings.push(`Yineleme #${iteration} defterde daha önce kaydedilmiş.`);
		}
		const deltaFromBaseline = Number((metricValue - baselineVal).toFixed(6));

		const entry = {
			schemaVersion: 1,
			ts: new Date().toISOString(),
			iteration,
			hypothesis,
			metricName,
			metricValue,
			...(baselineVal !== undefined ? { baselineValue: baselineVal } : {}),
			deltaFromBaseline,
			direction,
			decision,
			command,
			...(typeof exp.rawLogPath === "string" && exp.rawLogPath.trim() ? { rawLogPath: exp.rawLogPath.trim() } : {}),
			...(Array.isArray(exp.changedFiles) ? { changedFiles: exp.changedFiles.map(String) } : {}),
			...(typeof exp.notes === "string" && exp.notes.trim() ? { notes: exp.notes.trim() } : {}),
		};

		mkdirSync(dirname(target.absolute), { recursive: true });
		appendFileSync(target.absolute, `${JSON.stringify(entry)}\n`, "utf8");

		const allEntries = [...existingEntries, entry];
		const tableLines = [
			"| Yineleme | Hipotez | Ölçüt | Değer | Baz Delta | Karar |",
			"| --- | --- | --- | --- | --- | --- |",
			...allEntries.map((e) => {
				const d = typeof e.deltaFromBaseline === "number" ? (e.deltaFromBaseline >= 0 ? `+${e.deltaFromBaseline}` : String(e.deltaFromBaseline)) : "—";
				return `| ${String(e.iteration)} | ${String(e.hypothesis).replace(/\|/gu, "\\|")} | ${String(e.metricName)} | ${String(e.metricValue)} | ${d} | ${String(e.decision)} |`;
			}),
		];
		const warningBlock = warnings.length > 0 ? `\n\nUyarı: ${warnings.join(" ")}` : "";
		return {
			ok: true,
			text: `Deney #${iteration} kaydedildi (${target.relative}).${warningBlock}\n\n${tableLines.join("\n")}`,
			details: { ledgerPath: target.relative, entry, totalExperiments: allEntries.length },
		};
	} catch (error) {
		const message = error instanceof ResearchError ? `${error.code}: ${error.message}` : String(error);
		return { ok: false, text: message, details: { error: message } };
	}
}
