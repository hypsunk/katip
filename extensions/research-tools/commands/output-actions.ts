import { existsSync } from "node:fs";
import { resolve } from "node:path";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { openLocalPath, revealInFolder } from "../../../dist/system/open-url.js";
import { isPreviewableFile, openFilePreviewOverlay } from "../ui/file-preview-overlay.js";
import type { OverlayPickerItem } from "../ui/overlay-picker.js";

export type OutputSuffixKind =
	| "tez-manifest"
	| "tez"
	| "oneri"
	| "hizli"
	| "scrape"
	| "review"
	| "audit"
	| "comparison"
	| "summary"
	| "reproduction"
	| "recipe"
	| "verification"
	| "guncel"
	| "provenance"
	| "paper"
	| "output-md"
	| "docx"
	| "pdf"
	| "bib"
	| "json"
	| "csv"
	| "other";

export interface ParsedOutputArtifact {
	kind: OutputSuffixKind;
	slug: string;
	normalizedPath: string;
}

const SUFFIX_KINDS: ReadonlyArray<{ suffix: string; kind: OutputSuffixKind }> = [
	{ suffix: ".provenance.md", kind: "provenance" },
	{ suffix: "-verification.md", kind: "verification" },
	{ suffix: "-reproduction.md", kind: "reproduction" },
	{ suffix: "-comparison.md", kind: "comparison" },
	{ suffix: "-summary.md", kind: "summary" },
	{ suffix: "-review.md", kind: "review" },
	{ suffix: "-scrape.md", kind: "scrape" },
	{ suffix: "-recipe.md", kind: "recipe" },
	{ suffix: "-guncel.md", kind: "guncel" },
	{ suffix: "-oneri.md", kind: "oneri" },
	{ suffix: "-hizli.md", kind: "hizli" },
	{ suffix: "-audit.md", kind: "audit" },
	{ suffix: "-tez.md", kind: "tez" },
];

export function parseOutputArtifactKind(filePath: string): ParsedOutputArtifact {
	const normalized = filePath.replaceAll("\\", "/");
	const tezMatch = /^outputs\/\.tez\/([^/]+)\/tez\.json$/u.exec(normalized);
	if (tezMatch) return { kind: "tez-manifest", slug: tezMatch[1]!, normalizedPath: normalized };

	const lower = normalized.toLowerCase();
	const outMd = /^outputs\/([^/]+)$/u.exec(normalized);
	if (outMd) {
		const name = outMd[1]!;
		for (const { suffix, kind } of SUFFIX_KINDS) {
			if (name.toLowerCase().endsWith(suffix)) {
				return { kind, slug: name.slice(0, -suffix.length), normalizedPath: normalized };
			}
		}
		if (lower.endsWith(".md")) return { kind: "output-md", slug: name.slice(0, -3), normalizedPath: normalized };
	}

	const paperMd = /^papers\/([^/]+)\.md$/u.exec(normalized);
	if (paperMd && !lower.endsWith(".provenance.md")) {
		return { kind: "paper", slug: paperMd[1]!, normalizedPath: normalized };
	}

	const base = normalized.split("/").pop() ?? normalized;
	const stem = base.replace(/\.[^.]+$/u, "");
	if (lower.endsWith(".docx")) return { kind: "docx", slug: stem.replace(/-(?:kaeu|yok-tez|dergipark|kor-hakem)$/iu, ""), normalizedPath: normalized };
	if (lower.endsWith(".pdf")) return { kind: "pdf", slug: stem, normalizedPath: normalized };
	if (lower.endsWith(".bib")) return { kind: "bib", slug: stem.replace(/-scrape$/iu, ""), normalizedPath: normalized };
	if (lower.endsWith(".json")) return { kind: "json", slug: stem.replace(/-scrape$/iu, ""), normalizedPath: normalized };
	if (lower.endsWith(".csv")) return { kind: "csv", slug: stem.replace(/-scrape$/iu, ""), normalizedPath: normalized };
	return { kind: "other", slug: stem, normalizedPath: normalized };
}

export function formatRelativeMtime(mtimeMs: number, now = Date.now()): string {
	if (!Number.isFinite(mtimeMs) || mtimeMs <= 0) return "";
	const diffSec = Math.max(0, Math.floor((now - mtimeMs) / 1000));
	if (diffSec < 60) return "az önce";
	const diffMin = Math.floor(diffSec / 60);
	if (diffMin < 60) return `${diffMin} dk önce`;
	const diffHr = Math.floor(diffMin / 60);
	if (diffHr < 24) return `${diffHr} sa önce`;
	const diffDay = Math.floor(diffHr / 24);
	if (diffDay < 30) return `${diffDay} gün önce`;
	return new Date(mtimeMs).toLocaleDateString("tr-TR");
}

export function hasMatchingDocx(cwd: string, slug: string): boolean {
	if (!slug) return false;
	for (const suffix of ["-kaeu.docx", "-yok-tez.docx", "-dergipark.docx", ".docx"]) {
		if (existsSync(resolve(cwd, "outputs", `${slug}${suffix}`))) return true;
	}
	return false;
}

export const PREVIEW_ACTION_PREFIX = "__katip_preview__:";
export const OPEN_SYSTEM_ACTION_PREFIX = "__katip_open__:";
export const REVEAL_FOLDER_ACTION_PREFIX = "__katip_reveal__:";

export function buildRichArtifactActions(filePath: string): OverlayPickerItem<string>[] {
	const parsed = parseOutputArtifactKind(filePath);
	const { kind, slug, normalizedPath: p } = parsed;
	const actions: OverlayPickerItem<string>[] = [];

	if (isPreviewableFile(p)) {
		actions.push({ value: `${PREVIEW_ACTION_PREFIX}${p}`, label: "Önizle (yerleşik görüntüleyici)", description: "Dosyayı TUI içinde kaydırarak ve arayarak oku", badge: "hızlı", category: "Görüntüle" });
	}
	actions.push(
		{ value: `${OPEN_SYSTEM_ACTION_PREFIX}${p}`, label: "Varsayılan uygulamada aç", description: "Dosyayı işletim sisteminin varsayılan programıyla açar", badge: "sistem", category: "Görüntüle" },
		{ value: `${REVEAL_FOLDER_ACTION_PREFIX}${p}`, label: "Klasörde göster", description: "Dosyanın bulunduğu dizini dosya yöneticisinde açar", category: "Görüntüle" },
	);

	switch (kind) {
		case "tez-manifest":
			actions.push(
				{ value: `/tez durum ${slug}`, label: "Tez durumu", description: `/tez durum ${slug}`, category: "Tez Yönetimi" },
				{ value: `/tez birlestir ${slug}`, label: "Tezi birleştir", description: `/tez birlestir ${slug}`, category: "Tez Yönetimi" },
				{ value: `/docx ${slug} --tez`, label: "Tez DOCX üret", description: `/docx ${slug} --tez`, category: "Tez Yönetimi" },
			);
			break;
		case "tez":
			actions.push(
				{ value: `/docx ${slug} --tez`, label: "Tez DOCX üret", description: `/docx ${slug} --tez`, category: "Sonraki Adım" },
				{ value: `/tez durum ${slug}`, label: "Tez durumu", description: `/tez durum ${slug}`, category: "Tez Yönetimi" },
				{ value: `/incele ${p}`, label: "Hakem incelemesi", description: `/incele ${p}`, category: "Sonraki Adım" },
			);
			break;
		case "oneri":
			actions.push(
				{ value: `/tez baslat ${slug} --oneri ${slug}`, label: "Tez çalışma alanı başlat", description: `/tez baslat ${slug} --oneri ${slug}`, category: "Sonraki Adım" },
				{ value: `/docx --rapor ${p}`, label: "DOCX üret", description: `/docx --rapor ${p}`, category: "Sonraki Adım" },
			);
			break;
		case "hizli":
			actions.push(
				{ value: `/docx --rapor ${p}`, label: "DOCX üret", description: `/docx --rapor ${p}`, category: "Sonraki Adım" },
				{ value: `/derinarastir ${slug}`, label: "Derin araştırmaya taşı", description: `/derinarastir ${slug}`, category: "Sonraki Adım" },
				{ value: `/literatur ${slug}`, label: "Sistematik literatüre taşı", description: `/literatur ${slug}`, category: "Sonraki Adım" },
			);
			break;
		case "scrape":
			actions.push(
				{ value: `/derinarastir ${slug} --tohum ${slug}`, label: "Derin araştırmaya aktar", description: `/derinarastir ${slug} --tohum ${slug}`, category: "Sonraki Adım" },
				{ value: `/literatur ${slug} --tohum ${slug}`, label: "Literatüre aktar", description: `/literatur ${slug} --tohum ${slug}`, category: "Sonraki Adım" },
				{ value: "/kaynak dogrula", label: "Kaynakları doğrula", description: "Kütüphanedeki DOI'leri doğrula", category: "Sonraki Adım" },
			);
			break;
		case "review":
			actions.push({
				value: `${p} inceleme bulgularına göre ilgili taslağı revize et`,
				label: "İnceleme bulgularıyla revize et",
				description: "Hakem bulgularını taslağa uygula",
				category: "Sonraki Adım",
			});
			break;
		case "audit":
			actions.push(
				{ value: `/tekrarla ${slug}`, label: "Tekrarlama planı", description: `/tekrarla ${slug}`, category: "Sonraki Adım" },
				{ value: `/incele ${p}`, label: "Hakem incelemesi", description: `/incele ${p}`, category: "Sonraki Adım" },
			);
			break;
		case "comparison":
		case "summary":
		case "guncel":
		case "output-md":
			actions.push(
				{ value: `/docx --rapor ${p}`, label: "DOCX üret", description: `/docx --rapor ${p}`, category: "Sonraki Adım" },
				{ value: `/incele ${p}`, label: "Hakem incelemesi", description: `/incele ${p}`, category: "Sonraki Adım" },
				{ value: `/taslak ${slug}`, label: "Makale taslağı", description: `/taslak ${slug}`, category: "Sonraki Adım" },
			);
			break;
		case "paper":
			actions.push(
				{ value: `/incele ${p}`, label: "Hakem incelemesi", description: `/incele ${p}`, category: "Sonraki Adım" },
				{ value: `/docx ${slug}`, label: "DOCX üret", description: `/docx ${slug}`, category: "Sonraki Adım" },
				{ value: `/kaynak coz ${p}`, label: "Atıfları çöz", description: `/kaynak coz ${p}`, category: "Sonraki Adım" },
			);
			break;
		case "reproduction":
			actions.push({ value: `/deney ${slug}`, label: "Deneyi çalıştır", description: `/deney ${slug}`, category: "Sonraki Adım" });
			break;
		case "recipe":
			actions.push({ value: `/tekrarla ${slug}`, label: "Tekrarlama planı", description: `/tekrarla ${slug}`, category: "Sonraki Adım" });
			break;
		case "bib":
		case "json":
			actions.push({ value: `/kaynak ice-aktar ${p}`, label: "Kütüphaneye içe aktar", description: `/kaynak ice-aktar ${p}`, category: "Kaynak Yönetimi" });
			break;
		case "pdf":
			actions.push({ value: `/ozetle ${p}`, label: "PDF özetle (/ozetle)", description: `/ozetle ${p}`, category: "Sonraki Adım" });
			break;
		default:
			break;
	}

	actions.push({ value: `${p} dosyasını oku`, label: "Ajana okut", description: `${p} dosyasını oku`, category: "Belge" });
	return actions;
}

export async function executeOutputAction(ctx: ExtensionContext, actionValue: string): Promise<void> {
	if (actionValue.startsWith(PREVIEW_ACTION_PREFIX)) {
		const rel = actionValue.slice(PREVIEW_ACTION_PREFIX.length);
		await openFilePreviewOverlay(ctx, resolve(ctx.cwd, rel), rel);
		return;
	}
	if (actionValue.startsWith(OPEN_SYSTEM_ACTION_PREFIX)) {
		const rel = actionValue.slice(OPEN_SYSTEM_ACTION_PREFIX.length);
		const opened = await openLocalPath(resolve(ctx.cwd, rel));
		ctx.ui.notify(opened ? `Açıldı: ${rel}` : `Açılamadı: ${rel}`, opened ? "info" : "warning");
		return;
	}
	if (actionValue.startsWith(REVEAL_FOLDER_ACTION_PREFIX)) {
		const rel = actionValue.slice(REVEAL_FOLDER_ACTION_PREFIX.length);
		const opened = await revealInFolder(resolve(ctx.cwd, rel));
		ctx.ui.notify(opened ? `Klasör açıldı: ${rel}` : `Klasör açılamadı: ${rel}`, opened ? "info" : "warning");
		return;
	}
	ctx.ui.setEditorText(actionValue);
}
