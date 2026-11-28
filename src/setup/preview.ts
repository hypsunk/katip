import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { detectDocxEngines } from "../docx/registry.js";
import { BREW_FALLBACK_PATHS, PANDOC_FALLBACK_PATHS, resolveExecutable } from "../system/executables.js";

const DEFAULT_APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export type PreviewSetupResult =
	| { status: "ready"; message: string }
	| { status: "installed"; message: string }
	| { status: "manual"; message: string };

function formatDergiparkNote(appRoot: string): string {
	const engines = detectDocxEngines(appRoot);
	return engines.dergipark.ok
		? `DergiPark Python motoru hazır (Python ${engines.dergipark.pythonVersion ?? "?"}).`
		: `DergiPark DOCX + PRISMA PNG için Python paketleri eksik: ${engines.dergipark.installHint ?? "pip install python-docx lxml matplotlib"}.`;
}

export function setupPreviewDependencies(appRoot = DEFAULT_APP_ROOT): PreviewSetupResult {
	const dergiparkNote = formatDergiparkNote(appRoot);
	const pandocPath = resolveExecutable("pandoc", PANDOC_FALLBACK_PATHS);
	if (pandocPath) {
		return {
			status: "ready",
			message: `YÖK Tez DOCX yerleşik olarak hazır; isteğe bağlı pandoc kurulu (${pandocPath}). ${dergiparkNote}`,
		};
	}

	if (process.platform === "darwin") {
		const brewPath = resolveExecutable("brew", BREW_FALLBACK_PATHS);
		if (brewPath) {
			const result = spawnSync(brewPath, ["install", "pandoc"], { stdio: "inherit" });
			if (result.status !== 0) {
				throw new Error("pandoc, Homebrew ile kurulamadı.");
			}
			return { status: "installed", message: `İsteğe bağlı pandoc kuruldu (Homebrew). ${dergiparkNote}` };
		}
	}

	if (process.platform === "win32") {
		const wingetPath = resolveExecutable("winget");
		if (wingetPath) {
			const result = spawnSync(wingetPath, ["install", "--id", "JohnMacFarlane.Pandoc", "-e"], { stdio: "inherit" });
			if (result.status === 0) {
				return { status: "installed", message: `İsteğe bağlı pandoc kuruldu (winget). ${dergiparkNote}` };
			}
		}
	}

	if (process.platform === "linux") {
		const aptPath = resolveExecutable("apt-get");
		if (aptPath) {
			const result = spawnSync(aptPath, ["install", "-y", "pandoc"], { stdio: "inherit" });
			if (result.status === 0) {
				return { status: "installed", message: `İsteğe bağlı pandoc kuruldu (apt). ${dergiparkNote}` };
			}
		}
	}

	return {
		status: "manual",
		message: `YÖK Tez DOCX yerleşik motorla pandoc gerekmeden çalışır. ${dergiparkNote} İsteğe bağlı belge dönüşümleri için pandoc kurup \`katip tani\` çalıştırabilirsiniz.`,
	};
}
