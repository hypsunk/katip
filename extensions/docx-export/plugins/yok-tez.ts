import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { parseKatipWorkspace } from "../../../dist/docx/parser.js";
import { formatPreflightReportTurkish } from "../../../dist/docx/preflight.js";
import { exportLiteraturDocx } from "../../../dist/docx/registry.js";
import { resolveActiveDocxExport } from "../../../dist/docx/settings.js";
import {
	formatIntegrityReportTurkish,
	verifyReferencesIntegrity,
} from "../../../scripts/lib/research/doi-integrity.mjs";
import { assembleThesis } from "../../../scripts/lib/research/thesis-assembler.mjs";

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const asJson = (value: unknown) => JSON.parse(JSON.stringify(value));

const YOK_TEZ_PARAMS = Type.Object(
	{
		slug: Type.Optional(Type.String({ description: "Çalışma slug'ı (ör. 'cloud-sandbox-pricing')." })),
		reportPath: Type.Optional(Type.String({ description: "Doğrudan Markdown rapor yolu." })),
		outputPath: Type.Optional(Type.String({ description: "Hedef DOCX dosya yolu." })),
		profile: Type.Optional(Type.String({ description: "YÖK / Enstitü tez profili kimliği veya YAML/JSON yolu." })),
		citationStyle: Type.Optional(
			Type.Union([
				Type.Literal("apa"), Type.Literal("isnad"), Type.Literal("ieee"),
				Type.Literal("numeric"), Type.Literal("vancouver"),
			], { description: "Atıf ve kaynakça biçimi (apa|isnad|ieee|numeric|vancouver)." }),
		),
		locale: Type.Optional(Type.String({ description: "Kaynakça ve belge dili (tr-TR veya en-US)." })),
		preflight: Type.Optional(Type.Boolean({ description: "YÖK Tez gönderim öncesi ön kontrol raporu üretir." })),
		verify: Type.Optional(Type.Boolean({ description: "Kaynakça DOI/Retraction Watch bütünlük doğrulaması çalıştırır." })),
		offlineOnly: Type.Optional(Type.Boolean({ description: "Doğrulamayı yalnız çevrimdışı önbellekle yürütür." })),
		strict: Type.Optional(Type.Boolean({ description: "Doğrulamada geri çekilmiş/bulunamayan kaynak varsa üretimi durdurur." })),
		thesisMode: Type.Optional(Type.Boolean({ description: "Çok bölümlü tez çalışma alanını birleştirip manifest ayarlarını miras alır." })),
	},
	{ additionalProperties: false },
);

export function registerYokTezDocxTool(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "katip_docx_yok_tez",
		label: "DOCX Dışa Aktarma (YÖK Tez)",
		description:
			"KATIP literatür/tez çıktısını YÖK ve Enstitü Tez Yazım Kılavuzu düzeninde (kapak, Romen ön kısım, Arapça ana metin, cilt payı, yatay geniş tablolar, CSL kaynakça, ön kontrol) DOCX olarak dışa aktarır.",
		promptSnippet:
			"KATIP raporunu veya birleştirilmiş tezi YÖK / Enstitü Tez Yazım Kılavuzu düzeninde DOCX dosyasına dönüştürür.",
		promptGuidelines: [
			"Kullanıcı YÖK tez düzeninde Word (.docx) çıktısı istediğinde `katip_docx_yok_tez` aracını çağırın; `slug` veya `reportPath` verin (`thesisMode: true` çok bölümlü tezi birleştirir).",
		],
		parameters: YOK_TEZ_PARAMS,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const active = resolveActiveDocxExport(resolve(getAgentDir(), "settings.json"));
			let reportPath = params.reportPath?.trim() || undefined;
			let profile = params.profile?.trim() || undefined;
			let citationStyle = params.citationStyle;
			let locale = params.locale?.trim() || undefined;
			let unresolvedCitekeys: string[] = [];

			if (params.thesisMode) {
				if (reportPath) {
					const err = "thesisMode ve reportPath birlikte kullanılamaz.";
					return { isError: true, content: [{ type: "text", text: err }], details: { ok: false, error: err }, structuredContent: { ok: false, error: err } };
				}
				if (!params.slug?.trim()) {
					const err = "thesisMode için slug parametresi zorunludur.";
					return { isError: true, content: [{ type: "text", text: err }], details: { ok: false, error: err }, structuredContent: { ok: false, error: err } };
				}
				const assembled = assembleThesis({
					workspace: ctx.cwd,
					slug: params.slug.trim(),
					...(citationStyle ? { citationStyle } : {}),
					...(locale ? { locale } : {}),
				});
				reportPath = assembled.outputPath;
				profile = profile ?? assembled.profile;
				citationStyle = citationStyle ?? assembled.citationStyle;
				locale = locale ?? assembled.locale;
				unresolvedCitekeys = assembled.unresolvedCitekeys;
			}

			const effectiveProfile = profile ?? active.profile;
			const effectiveStyle = citationStyle ?? active.citationStyle;
			const effectiveLocale = locale ?? active.locale;
			const effectivePreflight = params.preflight ?? active.preflight;

			let integrityReport;
			if (params.verify) {
				const ir = parseKatipWorkspace({ workspace: ctx.cwd, slug: params.slug, reportPath });
				const entries = ir.sources.map((s) => ({ citekey: s.citekey, title: s.title, doi: s.doi, url: s.url }));
				integrityReport = await verifyReferencesIntegrity(entries, { offlineOnly: Boolean(params.offlineOnly) });
				if (params.strict && (integrityReport.summary.retracted > 0 || integrityReport.summary.notFound > 0)) {
					const msg = [
						formatIntegrityReportTurkish(integrityReport),
						`Katı doğrulama engeli: ${integrityReport.summary.retracted} geri çekilmiş, ${integrityReport.summary.notFound} bulunamayan kaynak.`,
					].join("\n");
					const blocked = { ok: false, plugin: "yok-tez", blockedByIntegrity: true, integrity: asJson(integrityReport) };
					return { isError: true, content: [{ type: "text", text: msg }], details: blocked, structuredContent: asJson(blocked) };
				}
			}

			const customOut = params.outputPath?.trim();
			const tempDir = customOut ? mkdtempSync(resolve(tmpdir(), "katip-tool-yok-")) : undefined;

			try {
				const runResult = await exportLiteraturDocx({
					workspace: ctx.cwd,
					slug: params.slug,
					reportPath,
					formats: ["yok-tez"],
					...(tempDir ? { outDir: tempDir } : {}),
					appRoot: APP_ROOT,
					...(effectiveProfile ? { profile: effectiveProfile } : {}),
					...(effectiveStyle ? { citationStyle: effectiveStyle } : {}),
					...(effectiveLocale ? { locale: effectiveLocale } : {}),
					...(effectivePreflight ? { preflight: true } : {}),
				});

				const item = runResult.results[0];
				if (!item || runResult.errors.length > 0) {
					const errMsg = runResult.errors.map((e) => e.error).join("; ") || "YÖK Tez DOCX üretilemedi.";
					return { isError: true, content: [{ type: "text", text: errMsg }], details: { ok: false, error: errMsg }, structuredContent: { ok: false, error: errMsg } };
				}

				let outputPath = item.outputPath;
				if (customOut) {
					const targetOut = resolve(ctx.cwd, customOut);
					mkdirSync(dirname(targetOut), { recursive: true });
					copyFileSync(item.outputPath, targetOut);
					outputPath = targetOut;
				}

				const { validation } = item;
				const sizeKb = (validation.sizeBytes / 1024).toFixed(1);
				const statusLabel = validation.ok ? "DOĞRULANDI" : `UYARI (${validation.errors.length} hata)`;
				const profileId = item.profileId ?? effectiveProfile;
				const activeStyle = item.citationStyle ?? effectiveStyle ?? "apa";

				const summaryLines = [
					`YÖK Tez DOCX oluşturuldu: ${outputPath} (${sizeKb} KB)`,
					`Profil: ${profileId} · Atıf stili: ${activeStyle}`,
					`Doğrulama: ${statusLabel} · Başlık: ${validation.headingCount} · Tablo: ${validation.tableCount} (Yatay bölüm: ${validation.landscapeSections})`,
					...(unresolvedCitekeys.length > 0 ? [`Çözülemeyen atıflar: ${unresolvedCitekeys.map((k) => `@${k}`).join(", ")}`] : []),
					...(validation.errors.length > 0 ? [`Hatalar: ${validation.errors.join("; ")}`] : []),
					...(item.preflight ? [formatPreflightReportTurkish(item.preflight)] : []),
					...(integrityReport ? [formatIntegrityReportTurkish(integrityReport)] : []),
				];

				const structured = {
					ok: validation.ok,
					plugin: "yok-tez",
					outputPath,
					profileId,
					citationStyle: activeStyle,
					sizeBytes: validation.sizeBytes,
					...(params.thesisMode ? { thesisMode: true, unresolvedCitekeys } : {}),
					...(item.preflight ? { preflight: item.preflight } : {}),
					...(integrityReport ? { integrity: integrityReport } : {}),
					warnings: [...(item.warnings ?? [])],
					validation: {
						ok: validation.ok,
						sizeBytes: validation.sizeBytes,
						hasUpdateFields: validation.hasUpdateFields,
						turkishCharsPresent: validation.turkishCharsPresent,
						tableCount: validation.tableCount,
						headingCount: validation.headingCount,
						imageCount: validation.imageCount,
						landscapeSections: validation.landscapeSections,
						pageNumberFormats: [...validation.pageNumberFormats],
						errors: [...validation.errors],
					},
				};

				return {
					content: [{ type: "text", text: summaryLines.join("\n") }],
					details: structured,
					structuredContent: asJson(structured),
				};
			} finally {
				if (tempDir) rmSync(tempDir, { recursive: true, force: true });
			}
		},
	});
}
