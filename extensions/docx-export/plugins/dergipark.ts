import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";

import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { resolveKatipAppRoot } from "../../research-tools/shared.js";

const APP_ROOT = resolveKatipAppRoot(import.meta.url);

const resolveFromCwd = (cwd: string, target: string): string => (isAbsolute(target) ? target : resolve(cwd, target));
const asJson = (value: unknown) => JSON.parse(JSON.stringify(value));

const DERGIPARK_PARAMS = Type.Object(
	{
		slug: Type.Optional(Type.String({ description: "Çalışma slug'ı (ör. 'ornek-arastirma')." })),
		reportPath: Type.Optional(Type.String({ description: "İsteğe bağlı Markdown rapor yolu." })),
		outputPath: Type.Optional(Type.String({ description: "İsteğe bağlı çıktı DOCX yolu." })),
		prismaImagePath: Type.Optional(Type.String({ description: "İsteğe bağlı PRISMA 2020 PNG yolu." })),
		profile: Type.Optional(Type.String({ description: "İsteğe bağlı DOCX profil kimliği veya YAML/JSON yolu." })),
		citationStyle: Type.Optional(
			Type.Union([
				Type.Literal("apa"), Type.Literal("isnad"), Type.Literal("ieee"),
				Type.Literal("numeric"), Type.Literal("vancouver"),
			], { description: "Atıf ve kaynakça stili (apa|isnad|ieee|numeric|vancouver)." }),
		),
		locale: Type.Optional(
			Type.Union([Type.Literal("tr-TR"), Type.Literal("en-US")], { description: "Belge ve kaynakça dili (tr-TR|en-US)." }),
		),
		blindReview: Type.Optional(Type.Boolean({ description: "Kör hakemlik kopyası (-kor-hakem.docx) üretir." })),
		preflight: Type.Optional(Type.Boolean({ description: "DergiPark gönderim öncesi ön kontrol raporu üretir." })),
		verify: Type.Optional(Type.Boolean({ description: "Kaynakça DOI/Retraction Watch bütünlük doğrulaması çalıştırır." })),
		offlineOnly: Type.Optional(Type.Boolean({ description: "Doğrulamayı yalnız çevrimdışı önbellekle yürütür." })),
		strict: Type.Optional(Type.Boolean({ description: "Doğrulamada geri çekilmiş/bulunamayan kaynak varsa üretimi durdurur." })),
	},
	{ additionalProperties: false },
);

function copyToTarget(src: string, dest: string): string {
	mkdirSync(dirname(dest), { recursive: true });
	copyFileSync(src, dest);
	return dest;
}

/**
 * `katip_docx_dergipark` Pi aracını kaydeder.
 * `exportLiteraturDocx` üzerinden CSL, ön kontrol, kör hakemlik ve PRISMA 2020 PNG destekli DergiPark DOCX üretir.
 */
export function registerDergiparkDocxTool(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "katip_docx_dergipark",
		label: "KATIP DergiPark DOCX Dışa Aktarımı",
		description:
			"KATIP araştırma raporunu (outputs/<slug>.md veya reportPath) DergiPark / TR Dizin biçiminde (.docx), isteğe bağlı kör hakemlik kopyası, ön kontrol ve 300 DPI PRISMA 2020 PNG ile dışa aktarır.",
		promptSnippet:
			"DergiPark / TR Dizin biçimli makale DOCX ve PRISMA 2020 PNG üretmek için `katip_docx_dergipark` aracını kullanın.",
		parameters: DERGIPARK_PARAMS,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const { checkDergiparkRuntime } = await import("../../../dist/docx/plugins/dergipark/runtime.js");
			const runtime = checkDergiparkRuntime(APP_ROOT);
			if (!runtime.ok) {
				const message = runtime.installHint ?? "DergiPark dışa aktarma için Python çalışma zamanı hazır değil.";
				return {
					isError: true,
					content: [{ type: "text", text: message }],
					details: runtime,
					structuredContent: asJson({ ok: false, error: message, runtime: { ...runtime } }),
				};
			}

			const [
				{ resolveActiveDocxExport },
				{ exportLiteraturDocx },
				{ formatPreflightReportTurkish },
			] = await Promise.all([
				import("../../../dist/docx/settings.js"),
				import("../../../dist/docx/registry.js"),
				import("../../../dist/docx/preflight.js"),
			]);
			const active = resolveActiveDocxExport(resolve(getAgentDir(), "settings.json"));
			let integrityReport: Awaited<ReturnType<typeof import("../../../scripts/lib/research/verify-gate.mjs")["verifySourcesGate"]>>["report"] | undefined;
			let formatIntegrityReportTurkish: ((report: NonNullable<typeof integrityReport>) => string) | undefined;
			let parsedIr: import("../../../dist/docx/types.js").DocxIr | undefined;
			if (params.verify) {
				const [{ parseKatipWorkspace }, { verifySourcesGate }, doiIntegrity] = await Promise.all([
					import("../../../dist/docx/parser.js"),
					import("../../../scripts/lib/research/verify-gate.mjs"),
					import("../../../scripts/lib/research/doi-integrity.mjs"),
				]);
				formatIntegrityReportTurkish = doiIntegrity.formatIntegrityReportTurkish;
				parsedIr = parseKatipWorkspace({ workspace: ctx.cwd, slug: params.slug, reportPath: params.reportPath });
				const gate = await verifySourcesGate(parsedIr.sources, {
					strict: Boolean(params.strict),
					offlineOnly: Boolean(params.offlineOnly),
					signal: _signal,
				});
				integrityReport = gate.report;
				if (gate.strictBlocked) {
					const msg = [gate.formattedReport, `Katı doğrulama engeli: ${gate.summaryLine}`].join("\n");
					const blocked = { ok: false, pluginId: "dergipark", blockedByIntegrity: true, integrity: asJson(integrityReport) };
					return { isError: true, content: [{ type: "text", text: msg }], details: blocked, structuredContent: asJson(blocked) };
				}
			}

			const customOut = params.outputPath?.trim();
			const customPrisma = params.prismaImagePath?.trim();
			const useTemp = Boolean(customOut || customPrisma);
			const tempDir = useTemp ? mkdtempSync(resolve(tmpdir(), "katip-tool-dergipark-")) : undefined;

			try {
				const runResult = await exportLiteraturDocx({
					workspace: ctx.cwd,
					slug: params.slug,
					reportPath: params.reportPath,
					...(parsedIr ? { ir: parsedIr } : {}),
					formats: ["dergipark"],
					...(tempDir ? { outDir: tempDir } : {}),
					appRoot: APP_ROOT,
					...(integrityReport ? { integrityReport } : {}),
					...(params.profile?.trim() ? { profile: params.profile.trim() } : {}),
					...(params.citationStyle ?? active.citationStyle ? { citationStyle: params.citationStyle ?? active.citationStyle } : {}),
					...(params.locale ?? active.locale ? { locale: params.locale ?? active.locale } : {}),
					...(params.blindReview ?? active.blindReview ? { blindReview: true } : {}),
					...(params.preflight ?? active.preflight ? { preflight: true } : {}),
				});

				const item = runResult.results[0];
				if (!item || runResult.errors.length > 0) {
					const errMsg = runResult.errors.map((e) => e.error).join("; ") || "DergiPark DOCX üretilemedi.";
					return {
						isError: true,
						content: [{ type: "text", text: errMsg }],
						details: { ok: false, error: errMsg },
						structuredContent: { ok: false, error: errMsg },
					};
				}

				const effectiveSlug = runResult.slug || params.slug || "rapor";
				let outputPath = item.outputPath;
				let blindReviewPath = item.blindReviewPath;
				let auxiliaryFiles = [...(item.auxiliaryFiles ?? [])];
				let prismaPath = auxiliaryFiles.find((f) => f.endsWith(".png"));

				if (useTemp) {
					const targetOut = resolveFromCwd(ctx.cwd, customOut || `outputs/${effectiveSlug}-dergipark.docx`);
					outputPath = copyToTarget(item.outputPath, targetOut);
					const nextAux: string[] = [];
					if (prismaPath && existsSync(prismaPath)) {
						const targetPrisma = resolveFromCwd(ctx.cwd, customPrisma || `outputs/${effectiveSlug}-prisma.png`);
						prismaPath = copyToTarget(prismaPath, targetPrisma);
						nextAux.push(prismaPath);
					}
					if (blindReviewPath && existsSync(blindReviewPath)) {
						const targetBlind = /\.docx$/iu.test(outputPath)
							? outputPath.replace(/\.docx$/iu, "-kor-hakem.docx")
							: `${outputPath}-kor-hakem.docx`;
						blindReviewPath = copyToTarget(blindReviewPath, targetBlind);
						nextAux.push(blindReviewPath);
					}
					auxiliaryFiles = nextAux;
				}

				const summaryLines = [
					`DergiPark DOCX üretildi: ${outputPath}`,
					...(prismaPath ? [`PRISMA 2020 PNG (300 DPI): ${prismaPath}`] : []),
					...(blindReviewPath ? [`Kör hakemlik kopyası: ${blindReviewPath}`] : []),
					...(item.citationStyle ? [`Atıf stili: ${item.citationStyle}`] : []),
					`Boyut: ${item.validation.sizeBytes} bayt · Başlık: ${item.validation.headingCount} · Tablo: ${item.validation.tableCount} · Görsel: ${item.validation.imageCount}`,
					`Doğrulama: ${item.validation.ok ? "Başarılı" : `Uyarılar var (${item.validation.errors.join("; ")})`} · updateFields=${item.validation.hasUpdateFields ? "evet" : "hayır"}`,
					...(item.preflight ? [formatPreflightReportTurkish(item.preflight)] : []),
					...(integrityReport && formatIntegrityReportTurkish ? [formatIntegrityReportTurkish(integrityReport)] : []),
				];

				const structured = {
					ok: item.validation.ok,
					pluginId: item.pluginId,
					slug: effectiveSlug,
					outputPath,
					...(prismaPath ? { prismaImagePath: prismaPath } : {}),
					...(blindReviewPath ? { blindReviewPath } : {}),
					...(item.profileId ? { profileId: item.profileId } : {}),
					...(item.citationStyle ? { citationStyle: item.citationStyle } : {}),
					...(item.preflight ? { preflight: item.preflight } : {}),
					...(integrityReport ? { integrity: integrityReport } : {}),
					auxiliaryFiles,
					validation: { ...item.validation },
					warnings: [...(item.warnings ?? [])],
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
