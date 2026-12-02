import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, relative, resolve as resolvePath } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { getExtensionCommandSpec } from "../../../metadata/commands.mjs";
import { openSearchableOverlay, type OverlayPickerItem } from "../ui/overlay-picker.js";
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

async function extractArtifactTitle(full: string, ext: string, normalizedRel: string): Promise<string> {
	if (normalizedRel.startsWith("outputs/.tez/") && normalizedRel.endsWith("/tez.json")) {
		try {
			const parsed = JSON.parse(await readFile(full, "utf8")) as { title?: unknown };
			if (typeof parsed.title === "string" && parsed.title.trim()) return parsed.title.trim();
		} catch {}
		return "";
	}
	if (!HEADING_TITLE_EXTS.has(ext)) return "";
	try {
		const head = await readFile(full, "utf8").then((c) => c.slice(0, 200));
		const match = head.match(/^#\s+(.+)/m);
		if (match) return match[1]!.trim();
	} catch {}
	return "";
}

export async function collectArtifacts(cwd: string): Promise<CollectedArtifact[]> {
	const items: CollectedArtifact[] = [];

	for (const dir of ARTIFACT_DIRS) {
		const dirPath = resolvePath(cwd, dir);
		if (!(await pathExists(dirPath))) continue;

		const walk = async (current: string): Promise<void> => {
			let entries;
			try {
				entries = await readdir(current, { withFileTypes: true });
			} catch {
				return;
			}
			for (const entry of entries) {
				const full = join(current, entry.name);
				if (entry.isDirectory()) {
					await walk(full);
				} else {
					const ext = fileExtension(entry.name);
					if (!ARTIFACT_EXTS.has(ext)) continue;
					const rel = relative(cwd, full);
					const normalizedRel = rel.replaceAll("\\", "/");
					const title = await extractArtifactTitle(full, ext, normalizedRel);
					const info = await stat(full).catch(() => null);
					const mtime = info?.mtimeMs ?? 0;
					const size = info ? formatSize(info.size) : "";
					const titlePart = title ? ` — ${title}` : "";
					const category = classifyArtifactCategory(dir, normalizedRel);
					items.push({ label: `${rel}${titlePart}  (${size})`, path: rel, category, title, size, mtime });
				}
			}
		};

		await walk(dirPath);
	}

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

			const createdSummary = created.length > 0 ? `Oluşturuldu: ${created.join(", ")}` : "Yeni dosya oluşturulmadı.";
			const skippedSummary = skipped.length > 0 ? `; mevcut dosyalar korundu: ${skipped.join(", ")}` : "";
			ctx.ui.notify(`${createdSummary}${skippedSummary}`, "info");
		},
	});
}

export function buildArtifactActions(filePath: string): OverlayPickerItem<string>[] | null {
	const normalized = filePath.replaceAll("\\", "/");

	const thesisMatch = /^outputs\/\.tez\/([^/]+)\/tez\.json$/u.exec(normalized);
	if (thesisMatch) {
		const slug = thesisMatch[1]!;
		return [
			{ value: `/tez durum ${slug}`, label: "Tez durumu", description: `/tez durum ${slug}`, category: "Tez Yönetimi" },
			{ value: `/tez birlestir ${slug}`, label: "Tezi birleştir", description: `/tez birlestir ${slug}`, category: "Tez Yönetimi" },
			{ value: `/docx ${slug} --tez`, label: "Tez DOCX üret", description: `/docx ${slug} --tez`, category: "Tez Yönetimi" },
			{ value: `${normalized} dosyasını oku`, label: "Oku", description: `${normalized} dosyasını oku`, category: "Belge" },
		];
	}

	const reviewMatch = /^outputs\/([^/]+)-review\.md$/u.exec(normalized);
	if (reviewMatch) {
		return [
			{ value: `${normalized} dosyasını oku`, label: "Oku", description: `${normalized} dosyasını oku`, category: "Belge" },
			{
				value: `${normalized} inceleme bulgularına göre ilgili taslağı revize et`,
				label: "İnceleme bulgularıyla revize et",
				description: "Hakem bulgularını taslağa uygula",
				category: "Sonraki Adım",
			},
		];
	}

	const oneriMatch = /^outputs\/([^/]+)-oneri\.md$/u.exec(normalized);
	if (oneriMatch) {
		const slug = oneriMatch[1]!;
		return [
			{ value: `${normalized} dosyasını oku`, label: "Oku", description: `${normalized} dosyasını oku`, category: "Belge" },
			{
				value: `/tez baslat ${slug} --oneri ${slug}`,
				label: "Tez çalışma alanı başlat",
				description: `/tez baslat ${slug} --oneri ${slug}`,
				category: "Sonraki Adım",
			},
		];
	}

	const outputMdMatch = /^outputs\/([^/]+)\.md$/u.exec(normalized);
	if (outputMdMatch && !normalized.endsWith(".provenance.md")) {
		const slug = outputMdMatch[1]!;
		return [
			{ value: `${normalized} dosyasını oku`, label: "Oku", description: `${normalized} dosyasını oku`, category: "Belge" },
			{ value: `/docx ${slug}`, label: "DOCX üret", description: `/docx ${slug}`, category: "Sonraki Adım" },
			{ value: `/incele ${normalized}`, label: "Hakem incelemesi", description: `/incele ${normalized}`, category: "Sonraki Adım" },
			{ value: `/tez ${slug}`, label: "Teze aktar", description: `/tez ${slug}`, category: "Sonraki Adım" },
		];
	}

	const paperMdMatch = /^papers\/([^/]+)\.md$/u.exec(normalized);
	if (paperMdMatch && !normalized.endsWith(".provenance.md")) {
		const slug = paperMdMatch[1]!;
		return [
			{ value: `${normalized} dosyasını oku`, label: "Oku", description: `${normalized} dosyasını oku`, category: "Belge" },
			{ value: `/incele ${normalized}`, label: "Hakem incelemesi", description: `/incele ${normalized}`, category: "Sonraki Adım" },
			{ value: `/docx ${slug}`, label: "DOCX üret", description: `/docx ${slug}`, category: "Sonraki Adım" },
		];
	}

	return null;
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
				const selectedPath = await openSearchableOverlay(ctx, {
					title: `Araştırma Çıktıları (${items.length})`,
					items: items.map((item) => ({
						value: item.path,
						label: item.path,
						description: item.title || undefined,
						category: item.category,
						badge: item.size || undefined,
					})),
					placeholder: "Dosya adı veya başlık ara...",
				});
				if (!selectedPath) return;

				const actions = buildArtifactActions(selectedPath);
				if (!actions) {
					ctx.ui.setEditorText(`${selectedPath} dosyasını oku`);
					return;
				}

				const normalized = selectedPath.replaceAll("\\", "/");
				const chosen = await openSearchableOverlay<string>(ctx, {
					title: `Eylem Seç — ${normalized}`,
					items: actions,
					placeholder: "Eylem filtreleyin...",
				});
				if (chosen) {
					ctx.ui.setEditorText(chosen);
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
