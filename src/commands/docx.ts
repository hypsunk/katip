import { existsSync } from "node:fs";
import { resolve } from "node:path";

import type {
	ReferenceIntegrityInput,
	VerifyReferencesIntegrityOptions,
} from "../../scripts/lib/research/doi-integrity.mjs";
import type { DocxExportFormat, ExportLiteraturDocxOptions } from "../docx/types.js";

const SUPPORTED_STYLES = new Set(["apa", "isnad", "ieee", "numeric", "vancouver"]);
const SUPPORTED_LOCALES: Record<string, "tr-TR" | "en-US"> = {
	tr: "tr-TR",
	"tr-tr": "tr-TR",
	en: "en-US",
	"en-us": "en-US",
};

export const DOCX_USAGE = [
	"Kullanım: katip docx <alt-komut>",
	"",
	"  durum                                      Etkin DOCX biçimini, profilini, stilini ve motor durumlarını gösterir.",
	"  profiller                                  Yerleşik YÖK ve üniversite DOCX YAML profillerini listeler.",
	"  ayarla <off|kaeu|yok-tez|dergipark|both|all> [--otomatik|--elle] [--profil <id|yol>] [--stil <apa|isnad|ieee|vancouver|numeric>] [--dil <tr-TR|en-US>]",
	"  ayarla profil <id|yol> | ayarla stil <stil> | ayarla dil <tr-TR|en-US>",
	"                                             Varsayılan DOCX biçimini, profilini, atıf stilini, dilini ve otomatik üretimi kaydeder.",
	"  uret <slug> [--bicim kaeu|yok-tez|dergipark|both|all] [--profil <id|yol>] [--stil <apa|isnad|ieee|vancouver|numeric>] [--dil <tr-TR|en-US>]",
	"              [--kor-hakem] [--on-kontrol] [--dogrula] [--cevrimdisi] [--kati] [--cikti <dizin>] [--rapor <yol> | --tez]",
	"                                             Yayınlanmış literatür veya tez çıktısını DOCX olarak dışa aktarır.",
	"  yardim                                     Bu yardımı gösterir.",
].join("\n");

export interface DocxCommandInput {
	subcommand: string | undefined;
	args: string[];
	cwd: string;
	settingsPath: string;
	appRoot: string;
	integrityOptions?: VerifyReferencesIntegrityOptions;
}

interface ParsedUretArgs {
	slug?: string;
	format?: DocxExportFormat;
	outDir?: string;
	reportPath?: string;
	thesisMode: boolean;
	profile?: string;
	citationStyle?: "apa" | "isnad" | "ieee" | "numeric" | "vancouver";
	locale?: "tr-TR" | "en-US";
	blindReview: boolean;
	preflight: boolean;
	verify: boolean;
	offlineOnly: boolean;
	strict: boolean;
}

function writeLine(text: string): void {
	process.stdout.write(`${text}\n`);
}

function writeError(text: string): void {
	process.stderr.write(`${text}\n`);
}

function readFlagValue(args: string[], index: number, flag: string): { value: string; nextIndex: number } {
	const token = args[index];
	const eqIdx = token.indexOf("=");
	if (eqIdx !== -1) {
		const val = token.slice(eqIdx + 1);
		if (!val) throw new Error(`${flag} için değer gerekli.`);
		return { value: val, nextIndex: index };
	}
	const val = args[index + 1];
	if (!val || val.startsWith("--")) throw new Error(`${flag} için değer gerekli.`);
	return { value: val, nextIndex: index + 1 };
}

function parseUretArgs(
	args: string[],
	normalizeFormat: (raw: string) => DocxExportFormat | undefined,
): ParsedUretArgs {
	const out: ParsedUretArgs = {
		thesisMode: false, blindReview: false, preflight: false, verify: false, offlineOnly: false, strict: false,
	};
	for (let i = 0; i < args.length; i += 1) {
		const token = args[i];
		const flag = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
		if (flag === "--bicim" || flag === "-b") {
			const res = readFlagValue(args, i, flag);
			const normalized = normalizeFormat(res.value);
			if (!normalized) throw new Error(`Geçersiz --bicim değeri: ${res.value}`);
			out.format = normalized;
			i = res.nextIndex;
		} else if (flag === "--cikti" || flag === "-o") {
			const res = readFlagValue(args, i, flag);
			out.outDir = res.value;
			i = res.nextIndex;
		} else if (flag === "--rapor" || flag === "-r") {
			const res = readFlagValue(args, i, flag);
			out.reportPath = res.value;
			i = res.nextIndex;
		} else if (flag === "--profil") {
			const res = readFlagValue(args, i, "--profil");
			out.profile = res.value;
			i = res.nextIndex;
		} else if (flag === "--stil") {
			const res = readFlagValue(args, i, "--stil");
			const key = res.value.trim().toLowerCase();
			if (!SUPPORTED_STYLES.has(key)) {
				throw new Error(`Geçersiz --stil değeri: ${res.value}. Desteklenenler: apa, isnad, ieee, numeric, vancouver.`);
			}
			out.citationStyle = key as "apa" | "isnad" | "ieee" | "numeric" | "vancouver";
			i = res.nextIndex;
		} else if (flag === "--dil") {
			const res = readFlagValue(args, i, "--dil");
			const mapped = SUPPORTED_LOCALES[res.value.trim().toLowerCase()];
			if (!mapped) throw new Error(`Geçersiz --dil değeri: ${res.value}. Desteklenenler: tr-TR, en-US.`);
			out.locale = mapped;
			i = res.nextIndex;
		} else if (token === "--tez") {
			out.thesisMode = true;
		} else if (token === "--kor-hakem") {
			out.blindReview = true;
		} else if (token === "--on-kontrol") {
			out.preflight = true;
		} else if (token === "--dogrula") {
			out.verify = true;
		} else if (token === "--cevrimdisi") {
			out.offlineOnly = true;
		} else if (token === "--kati" || token === "--strict") {
			out.strict = true;
		} else if (!out.slug && !token.startsWith("-")) {
			out.slug = token;
		} else {
			throw new Error(`Bilinmeyen argüman: ${token}`);
		}
	}
	return out;
}

async function collectSourcesForVerification(
	workspace: string,
	slug: string | undefined,
	reportPath: string | undefined,
	inventoryRelPath: string | undefined,
): Promise<ReferenceIntegrityInput[]> {
	const { readJsonFile, resolveWorkspaceRoot } = await import("../../scripts/lib/research/workspace.mjs");
	const root = resolveWorkspaceRoot(workspace);
	const readInventoryItems = (absPath: string): ReferenceIntegrityInput[] => {
		if (!existsSync(absPath)) return [];
		const inv = readJsonFile(absPath) as { sources?: ReferenceIntegrityInput[]; records?: ReferenceIntegrityInput[] };
		return Array.isArray(inv.sources) && inv.sources.length > 0 ? inv.sources : Array.isArray(inv.records) ? inv.records : [];
	};
	if (inventoryRelPath) {
		const items = readInventoryItems(resolve(root, inventoryRelPath));
		if (items.length > 0) return items;
	}
	if (slug) {
		try {
			const { resolveWorkspaceDocxArtifacts } = await import("../docx/report-paths.js");
			const artifacts = resolveWorkspaceDocxArtifacts(root, slug, { reportPath });
			if (artifacts.inventory.endsWith("-tez-inventory.json")) {
				const items = readInventoryItems(artifacts.inventory);
				if (items.length > 0) return items;
			}
		} catch {
			// Aşağıdaki parseKatipWorkspace / kütüphane yoluna düş.
		}
	}
	try {
		const { parseKatipWorkspace } = await import("../docx/parser.js");
		const ir = parseKatipWorkspace({ workspace: root, slug, reportPath });
		if (ir.sources.length > 0) {
			return ir.sources.map((src) => ({ citekey: src.citekey, title: src.title, doi: src.doi, url: src.url }));
		}
	} catch {
		// IR parse edilemezse yerel referans kütüphanesine düş.
	}
	const { readReferenceLibrary } = await import("../../scripts/lib/research/reference-library.mjs");
	return readReferenceLibrary(root).entries.map((entry) => ({
		citekey: entry.citekey,
		title: entry.title,
		doi: entry.doi,
		url: entry.url,
	}));
}

export async function handleDocxCommand(input: DocxCommandInput): Promise<number> {
	const workspace = resolve(input.cwd);
	const subcommand = input.subcommand;

	if (!subcommand || subcommand === "yardim" || subcommand === "--help" || subcommand === "-h") {
		if (subcommand) {
			writeLine(DOCX_USAGE);
			return 0;
		}
		writeError(DOCX_USAGE);
		return 1;
	}

	if (subcommand === "durum") {
		const [{ formatDocxExportLabel, resolveActiveDocxExport }, { detectDocxEngines }] = await Promise.all([
			import("../docx/settings.js"),
			import("../docx/registry.js"),
		]);
		const active = resolveActiveDocxExport(input.settingsPath);
		const engines = detectDocxEngines(input.appRoot);
		writeLine(`Biçim: ${formatDocxExportLabel(active.format)}`);
		writeLine(`Profil: ${active.profile}`);
		if (active.citationStyle) writeLine(`Atıf stili: ${active.citationStyle}`);
		if (active.locale) writeLine(`Dil: ${active.locale}`);
		writeLine(`Teslimde otomatik üretim: ${active.autoOnDeliver ? "açık" : "kapalı"}`);
		writeLine(`KAEÜ Tez (Node docx): ${engines.kaeu.docxJsAvailable ? "hazır (yerleşik)" : "eksik"}`);
		writeLine(`YÖK Tez (Node docx): ${engines.yokTez.docxJsAvailable ? "hazır (yerleşik)" : "eksik"}`);
		writeLine(
			`DergiPark (Python + matplotlib): ${
				engines.dergipark.ok
					? `hazır (Python ${engines.dergipark.pythonVersion ?? "?"})`
					: `eksik (${engines.dergipark.installHint ?? "pip install python-docx lxml matplotlib"})`
			}`,
		);
		return 0;
	}

	if (subcommand === "profiller") {
		try {
			const { listBuiltinDocxProfiles } = await import("../docx/profiles.js");
			const profiles = listBuiltinDocxProfiles(input.appRoot);
			writeLine(`Yerleşik DOCX profilleri (${profiles.length}):`);
			for (const p of profiles) {
				writeLine(`- ${p.id}: ${p.name} (${p.institution}) · varsayılan atıf stili: ${p.citationStyle}`);
			}
			return 0;
		} catch (error) {
			writeError(`DOCX profil listesi alınamadı: ${error instanceof Error ? error.message : String(error)}`);
			return 1;
		}
	}

	if (subcommand === "ayarla") {
		const usageMsg =
			"Kullanım: katip docx ayarla <off|kaeu|yok-tez|dergipark|both|all> [--otomatik|--elle] [--profil <id|yol>] [--stil <stil>] [--dil <dil>] veya katip docx ayarla <profil|stil|dil> <değer>";
		if (input.args.length === 0) {
			writeError(usageMsg);
			return 1;
		}
		const {
			formatDocxExportLabel,
			normalizeDocxCitationStyle,
			normalizeDocxExportFormat,
			normalizeDocxLocale,
			setConfiguredDocxExport,
		} = await import("../docx/settings.js");
		const validateProfile = async (profileVal: string): Promise<boolean> => {
			try {
				const { loadDocxProfile } = await import("../docx/profiles.js");
				loadDocxProfile({ profile: profileVal, appRoot: input.appRoot, workspace });
				return true;
			} catch (error) {
				writeError(`Geçersiz DOCX profili (${profileVal}): ${error instanceof Error ? error.message : String(error)}`);
				return false;
			}
		};
		const emitSaved = (saved: ReturnType<typeof setConfiguredDocxExport>): void => {
			const extras = [
				saved.citationStyle ? `Stil: ${saved.citationStyle}` : null,
				saved.locale ? `Dil: ${saved.locale}` : null,
			].filter(Boolean);
			writeLine(
				`DOCX ayarı kaydedildi: ${formatDocxExportLabel(saved.format)} · Profil: ${saved.profile}${extras.length ? ` · ${extras.join(" · ")}` : ""} (teslimde otomatik: ${saved.autoOnDeliver ? "açık" : "kapalı"})`,
			);
		};
		const firstKey = input.args[0]?.toLowerCase();
		if (firstKey === "profil" || firstKey === "stil" || firstKey === "dil") {
			const val = input.args[1]?.trim();
			if (!val || input.args.length > 2 || val.startsWith("--")) {
				writeError(`Kullanım: katip docx ayarla ${firstKey} <değer>`);
				return 1;
			}
			if (firstKey === "profil") {
				if (!(await validateProfile(val))) return 1;
				emitSaved(setConfiguredDocxExport(input.settingsPath, { profile: val }));
				return 0;
			}
			if (firstKey === "stil") {
				const style = normalizeDocxCitationStyle(val);
				if (!style) {
					writeError(`Geçersiz --stil değeri: ${val}. Desteklenenler: apa, isnad, ieee, vancouver, numeric.`);
					return 1;
				}
				emitSaved(setConfiguredDocxExport(input.settingsPath, { citationStyle: style }));
				return 0;
			}
			const loc = normalizeDocxLocale(val);
			if (!loc) {
				writeError(`Geçersiz --dil değeri: ${val}. Desteklenenler: tr-TR, en-US.`);
				return 1;
			}
			emitSaved(setConfiguredDocxExport(input.settingsPath, { locale: loc }));
			return 0;
		}

		let format: DocxExportFormat | undefined;
		let autoOnDeliver: boolean | undefined;
		let profile: string | undefined;
		let citationStyle: string | undefined;
		let locale: string | undefined;
		try {
			for (let i = 0; i < input.args.length; i += 1) {
				const token = input.args[i];
				const flag = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
				if (token === "--otomatik") {
					autoOnDeliver = true;
				} else if (token === "--elle") {
					autoOnDeliver = false;
				} else if (flag === "--profil") {
					const res = readFlagValue(input.args, i, "--profil");
					profile = res.value.trim();
					i = res.nextIndex;
				} else if (flag === "--stil") {
					const res = readFlagValue(input.args, i, "--stil");
					const style = normalizeDocxCitationStyle(res.value);
					if (!style) throw new Error(`Geçersiz --stil değeri: ${res.value}. Desteklenenler: apa, isnad, ieee, vancouver, numeric.`);
					citationStyle = style;
					i = res.nextIndex;
				} else if (flag === "--dil") {
					const res = readFlagValue(input.args, i, "--dil");
					const loc = normalizeDocxLocale(res.value);
					if (!loc) throw new Error(`Geçersiz --dil değeri: ${res.value}. Desteklenenler: tr-TR, en-US.`);
					locale = loc;
					i = res.nextIndex;
				} else if (!token.startsWith("-") && format === undefined) {
					const normalized = normalizeDocxExportFormat(token);
					if (!normalized) {
						writeError(usageMsg);
						return 1;
					}
					format = normalized;
				} else {
					writeError(`Bilinmeyen seçenek: ${token}`);
					return 1;
				}
			}
		} catch (error) {
			writeError(error instanceof Error ? error.message : String(error));
			return 1;
		}

		if (format === undefined && autoOnDeliver === undefined && !profile && !citationStyle && !locale) {
			writeError(usageMsg);
			return 1;
		}
		if (profile && !(await validateProfile(profile))) return 1;
		const effectiveSavedProfile = profile ?? (format === "kaeu" ? "kaeu" : undefined);

		emitSaved(
			setConfiguredDocxExport(input.settingsPath, {
				...(format !== undefined ? { format } : {}),
				...(autoOnDeliver !== undefined ? { autoOnDeliver } : {}),
				...(effectiveSavedProfile ? { profile: effectiveSavedProfile } : {}),
				...(citationStyle ? { citationStyle } : {}),
				...(locale ? { locale } : {}),
			}),
		);
		return 0;
	}

	if (subcommand === "uret") {
		try {
			const { expandFormatToPlugins, normalizeDocxExportFormat, resolveActiveDocxExport } = await import("../docx/settings.js");
			const parsed = parseUretArgs(input.args, normalizeDocxExportFormat);
			if (parsed.thesisMode && parsed.reportPath) {
				writeError("DOCX üretim hatası: --tez ve --rapor birlikte kullanılamaz.");
				return 1;
			}
			if (parsed.thesisMode && !parsed.slug) {
				writeError("Kullanım: katip docx uret <slug> --tez [--bicim kaeu|yok-tez|dergipark|both|all] [--profil <id|yol>] [--stil <stil>] [--cikti <dizin>]");
				return 1;
			}
			if (!parsed.slug && !parsed.reportPath) {
				writeError("Kullanım: katip docx uret <slug> [--bicim kaeu|yok-tez|dergipark|both|all] [--profil <id|yol>] [--stil <stil>] [--cikti <dizin>] [--rapor <yol> | --tez]");
				return 1;
			}

			const active = resolveActiveDocxExport(input.settingsPath);
			const targetFormat = parsed.format ?? active.format;
			const plugins = expandFormatToPlugins(targetFormat);
			if (plugins.length === 0) {
				writeError(
					"DOCX dışa aktarma kapalı (off). `--bicim kaeu|yok-tez|dergipark|both|all` verin veya `katip docx ayarla` ile biçim seçin.",
				);
				return 1;
			}

			let reportPath = parsed.reportPath;
			let assembledInventoryPath: string | undefined;
			let manifestProfile: string | undefined;
			let manifestStyle: string | undefined;
			let manifestLocale: string | undefined;
			if (parsed.thesisMode && parsed.slug) {
				const { assembleThesis, readThesisManifest } = await import("../../scripts/lib/research/thesis-assembler.mjs");
				const manifest = readThesisManifest(workspace, parsed.slug);
				const assembled = assembleThesis({
					workspace,
					slug: parsed.slug,
					citationStyle: parsed.citationStyle,
					locale: parsed.locale,
				});
				reportPath = assembled.outputPath;
				assembledInventoryPath = assembled.inventoryPath;
				manifestProfile = assembled.profile ?? manifest.profile;
				if (manifest.citationStyle) manifestStyle = assembled.citationStyle;
				if (manifest.locale) manifestLocale = assembled.locale;
				if (assembled.unresolvedCitekeys.length > 0) {
					writeError(
						`Uyarı (tez): çözülemeyen atıf anahtarları: ${assembled.unresolvedCitekeys.map((k) => `@${k}`).join(", ")}`,
					);
				}
			}

			if (parsed.verify) {
				const [entries, { verifySourcesGate }, { withCliSpinner }] = await Promise.all([
					collectSourcesForVerification(workspace, parsed.slug, reportPath, assembledInventoryPath),
					import("../../scripts/lib/research/verify-gate.mjs"),
					import("../ui/cli-spinner.js"),
				]);
				const gate = await withCliSpinner("Kaynakça DOI doğrulaması", ({ update }) =>
					verifySourcesGate(entries, {
						...input.integrityOptions,
						strict: parsed.strict,
						offlineOnly: parsed.offlineOnly,
						onProgress: (p) => update({ completed: p.completed, total: p.total, detail: p.current }),
					}),
				);
				writeLine(gate.formattedReport);
				if (!gate.passed) {
					writeError(`Uyarı (DOCX doğrulama): ${gate.summaryLine}`);
					if (gate.strictBlocked) return 1;
				}
			}

			const effectiveProfile = parsed.profile ?? manifestProfile ?? active.profile;
			const effectiveStyle = parsed.citationStyle ?? manifestStyle ?? active.citationStyle;
			const effectiveLocale = parsed.locale ?? manifestLocale ?? active.locale;
			const exportOptions: ExportLiteraturDocxOptions = {
				workspace,
				slug: parsed.slug,
				reportPath,
				formats: plugins,
				outDir: parsed.outDir,
				appRoot: input.appRoot,
				...(effectiveProfile ? { profile: effectiveProfile } : {}),
				...(effectiveStyle ? { citationStyle: effectiveStyle } : {}),
				...(effectiveLocale ? { locale: effectiveLocale } : {}),
				...(parsed.blindReview ? { blindReview: true } : {}),
				...(parsed.preflight ? { preflight: true } : {}),
				...(parsed.preflight && parsed.strict ? { preflightStrict: true } : {}),
			};
			const { exportLiteraturDocx } = await import("../docx/registry.js");
			const runResult = await exportLiteraturDocx(exportOptions);
			const formatPreflight = runResult.results.some((item) => item.preflight)
				? (await import("../docx/preflight.js")).formatPreflightReportTurkish
				: undefined;

			let preflightStrictFailed = false;
			for (const item of runResult.results) {
				const blockedByStrictPreflight = Boolean(parsed.preflight && parsed.strict && item.preflight && !item.preflight.ok);
				if (blockedByStrictPreflight) {
					preflightStrictFailed = true;
					writeError(`DOCX üretilmedi (${item.pluginId}): katı ön kontrol başarısız (${item.outputPath}).`);
				} else {
					const sizeKb = (item.validation.sizeBytes / 1024).toFixed(1);
					writeLine(
						`${item.pluginId}: ${item.outputPath} (${sizeKb} KB, doğrulama: ${item.validation.ok ? "tamam" : "uyarı"})`,
					);
				}
				if (item.profileId || item.citationStyle) {
					writeLine(
						`  Profil: ${item.profileId ?? "varsayılan"}${item.citationStyle ? ` · Atıf stili: ${item.citationStyle}` : ""}`,
					);
				}
				if (item.blindReviewPath) {
					writeLine(`  Kör hakemlik kopyası: ${item.blindReviewPath}`);
				}
				const preflightErrorSet = new Set(item.preflight?.errors ?? []);
				if (item.preflight) {
					writeLine(formatPreflight!(item.preflight));
					for (const pfErr of item.preflight.errors) {
						writeError(`Ön kontrol hatası (${item.pluginId}): ${pfErr}`);
					}
				}
				for (const warning of item.warnings ?? []) {
					if (preflightErrorSet.has(warning)) continue;
					writeError(`Uyarı (${item.pluginId}): ${warning}`);
				}
			}
			for (const err of runResult.errors) {
				writeError(`${err.pluginId} hatası: ${err.error}`);
			}

			return runResult.errors.length > 0 || preflightStrictFailed ? 1 : 0;
		} catch (error) {
			writeError(`DOCX üretim hatası: ${error instanceof Error ? error.message : String(error)}`);
			return 1;
		}
	}

	writeError(`Bilinmeyen docx alt komutu: ${subcommand}\n${DOCX_USAGE}`);
	return 1;
}
