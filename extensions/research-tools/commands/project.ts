import { mkdir, open, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, relative, resolve as resolvePath } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { getExtensionCommandSpec } from "../../../metadata/commands.mjs";
import { runWithBoundedConcurrency } from "../shared.js";
import { openSearchableOverlay, type OverlayPickerItem } from "../ui/overlay-picker.js";
import {
	buildRichArtifactActions,
	executeOutputAction,
	formatRelativeMtime,
	parseOutputArtifactKind,
} from "./output-actions.js";
import { buildProjectAgentsTemplate, buildSessionLogsReadme } from "./project-scaffold.js";

async function pathExists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

const ARTIFACT_DIRS = ["papers", "outputs", "experiments", "notes"];
export const ARTIFACT_EXTS = new Set([
	".md",
	".tex",
	".pdf",
	".docx",
	".png",
	".bib",
	".jsonl",
	".py",
	".csv",
	".json",
	".html",
	".txt",
	".log",
]);
const HEADING_TITLE_EXTS = new Set([".md", ".txt", ".tex"]);

export type CollectedArtifact = {
	label: string;
	path: string;
	category: string;
	title: string;
	size: string;
	mtime: number;
};

function fileExtension(name: string): string {
	const dot = name.lastIndexOf(".");
	return dot >= 0 ? name.slice(dot).toLowerCase() : "";
}

function classifyArtifactCategory(dir: string, normalizedRel: string): string {
	if (normalizedRel.startsWith("outputs/.plans/")) return "outputs/.plans/";
	if (normalizedRel.startsWith("outputs/.tez/")) return "Tez Çalışma Alanları";
	return `${dir}/`;
}

const HEADING_READ_BYTES = 1024;
const COLLECT_CONCURRENCY = 16;

async function extractArtifactTitle(full: string, ext: string, normalizedRel: string): Promise<string> {
	if (normalizedRel.startsWith("outputs/.tez/") && normalizedRel.endsWith("/tez.json")) {
		try {
			const parsed = JSON.parse(await readFile(full, "utf8")) as { title?: unknown };
			if (typeof parsed.title === "string" && parsed.title.trim()) return parsed.title.trim();
		} catch {}
		return "";
	}
	if (!HEADING_TITLE_EXTS.has(ext)) return "";
	let fh: Awaited<ReturnType<typeof open>> | undefined;
	try {
		fh = await open(full, "r");
		const buf = Buffer.allocUnsafe(HEADING_READ_BYTES);
		let totalRead = 0;
		while (totalRead < HEADING_READ_BYTES) {
			const { bytesRead } = await fh.read(buf, totalRead, HEADING_READ_BYTES - totalRead, totalRead);
			if (bytesRead <= 0) break;
			totalRead += bytesRead;
		}
		const head = buf.toString("utf8", 0, totalRead).slice(0, 200);
		const match = head.match(/^#\s+(.+)/m);
		if (match) return match[1]!.trim();
	} catch {} finally {
		await fh?.close().catch(() => undefined);
	}
	return "";
}

export async function collectArtifacts(cwd: string): Promise<CollectedArtifact[]> {
	const discovered: Array<{ dir: string; full: string; ext: string; normalizedRel: string }> = [];

	const dirQueue: Array<{ dir: string; current: string }> = ARTIFACT_DIRS.map((dir) => ({
		dir,
		current: resolvePath(cwd, dir),
	}));
	let activeWalkers = 0;
	let walkCursor = 0;
	await new Promise<void>((resolveWalk) => {
		const pump = () => {
			while (activeWalkers < COLLECT_CONCURRENCY && walkCursor < dirQueue.length) {
				const next = dirQueue[walkCursor++]!;
				activeWalkers += 1;
				void readdir(next.current, { withFileTypes: true }).then(
					(entries) => {
						for (const entry of entries) {
							const full = join(next.current, entry.name);
							if (entry.isDirectory()) {
								dirQueue.push({ dir: next.dir, current: full });
							} else {
								const ext = fileExtension(entry.name);
								if (!ARTIFACT_EXTS.has(ext)) continue;
								discovered.push({ dir: next.dir, full, ext, normalizedRel: relative(cwd, full).replaceAll("\\", "/") });
							}
						}
					},
					() => undefined,
				).finally(() => {
					activeWalkers -= 1;
					if (walkCursor < dirQueue.length) pump();
					else if (activeWalkers === 0) resolveWalk();
				});
			}
			if (activeWalkers === 0 && walkCursor >= dirQueue.length) resolveWalk();
		};
		pump();
	});

	const items = await runWithBoundedConcurrency(discovered, COLLECT_CONCURRENCY, async ({ dir, full, ext, normalizedRel }) => {
		const [title, info] = await Promise.all([
			extractArtifactTitle(full, ext, normalizedRel),
			stat(full).catch(() => null),
		]);
		const mtime = info?.mtimeMs ?? 0;
		const size = info ? formatSize(info.size) : "";
		const titlePart = title ? ` — ${title}` : "";
		const category = classifyArtifactCategory(dir, normalizedRel);
		return { label: `${normalizedRel}${titlePart}  (${size})`, path: normalizedRel, category, title, size, mtime };
	});

	items.sort((a, b) => b.mtime - a.mtime);
	return items;
}

function formatSize(bytes: number): string {
	if (bytes < 1024) return `${bytes}B`;
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

export function registerInitCommand(pi: ExtensionAPI): void {
	pi.registerCommand("baslat", {
		description: getExtensionCommandSpec("baslat")?.description ?? "Araştırma projesi için AGENTS.md ve oturum günlüğü klasörlerini oluşturur.",
		handler: async (_args, ctx) => {
			const agentsPath = resolvePath(ctx.cwd, "AGENTS.md");
			const notesDir = resolvePath(ctx.cwd, "notes");
			const sessionLogsDir = resolvePath(notesDir, "session-logs");
			const sessionLogsReadmePath = resolvePath(sessionLogsDir, "README.md");
			const created: string[] = [];
			const skipped: string[] = [];

			await mkdir(notesDir, { recursive: true });
			await mkdir(sessionLogsDir, { recursive: true });

			if (!(await pathExists(agentsPath))) {
				await writeFile(agentsPath, buildProjectAgentsTemplate(), "utf8");
				created.push("AGENTS.md");
			} else {
				skipped.push("AGENTS.md");
			}

			if (!(await pathExists(sessionLogsReadmePath))) {
				await writeFile(sessionLogsReadmePath, buildSessionLogsReadme(), "utf8");
				created.push("notes/session-logs/README.md");
			} else {
				skipped.push("notes/session-logs/README.md");
			}

			const createdSummary = created.length > 0 ? `Oluşturuldu: ${created.join(", ")}` : "Yeni dosya oluşturulmadı";
			const skippedSummary = skipped.length > 0 ? `; mevcut dosyalar korundu: ${skipped.join(", ")}` : "";
			const trailingPeriod = created.length === 0 && skipped.length === 0 ? "." : "";
			ctx.ui.notify(`${createdSummary}${skippedSummary}${trailingPeriod}`, "info");
		},
	});
}

export function buildArtifactActions(filePath: string): OverlayPickerItem<string>[] | null {
	return buildRichArtifactActions(filePath);
}

export function registerOutputsCommand(pi: ExtensionAPI): void {
	pi.registerCommand("ciktilar", {
		description: "Tüm araştırma çıktılarına göz atar (papers, outputs, experiments, notes).",
		handler: async (_args, ctx) => {
			const items = await collectArtifacts(ctx.cwd);
			if (items.length === 0) {
				ctx.ui.notify("Araştırma çıktısı bulunamadı. Oluşturmak için /literatur, /taslak, /incele, /arastir veya /derinarastir kullanın.", "info");
				return;
			}

			if (ctx.mode === "tui" && typeof ctx.ui.custom === "function") {
				const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
				const docxNames = new Set<string>();
				for (const it of items) {
					if (it.path.startsWith("outputs/") && it.path.indexOf("/", 8) === -1 && it.path.toLowerCase().endsWith(".docx")) {
						const base = it.path.slice(8);
						docxNames.add(caseInsensitive ? base.toLowerCase() : base);
					}
				}
				const hasDocxInOutputs = (slug: string): boolean => {
					if (!slug) return false;
					const s = caseInsensitive ? slug.toLowerCase() : slug;
					return docxNames.has(`${s}-kaeu.docx`) || docxNames.has(`${s}-yok-tez.docx`) || docxNames.has(`${s}-dergipark.docx`) || docxNames.has(`${s}.docx`);
				};
				const selectedPath = await openSearchableOverlay(ctx, {
					title: `Araştırma Çıktıları (${items.length})`,
					items: items.map((item) => {
						const parsed = parseOutputArtifactKind(item.path);
						const relTime = formatRelativeMtime(item.mtime);
						const docxTag = parsed.kind !== "docx" && hasDocxInOutputs(parsed.slug) ? " [DOCX]" : "";
						const descParts = [item.title, relTime].filter(Boolean);
						return {
							value: item.path,
							label: item.path,
							description: descParts.length > 0 ? descParts.join(" · ") : undefined,
							category: item.category,
							badge: `${item.size}${docxTag}`.trim() || undefined,
						};
					}),
					placeholder: "Dosya adı, tür veya başlık ara...",
				});
				if (!selectedPath) return;

				const actions = buildRichArtifactActions(selectedPath);
				const normalized = selectedPath.replaceAll("\\", "/");
				const chosen = await openSearchableOverlay<string>(ctx, {
					title: `Eylem Seç — ${normalized}`,
					items: actions,
					placeholder: "Eylem filtreleyin...",
				});
				if (chosen) {
					await executeOutputAction(ctx, chosen);
				}
				return;
			}

			const selected = await ctx.ui.select(`Araştırma Çıktıları (${items.length})`, items.map((i) => i.label));
			if (!selected) return;

			const match = items.find((i) => i.label === selected);
			if (match) {
				ctx.ui.setEditorText(`${match.path} dosyasını oku`);
			}
		},
	});
}
