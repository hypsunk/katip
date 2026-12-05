// `katip kaynak` — model çağırmayan yerel referans kütüphanesi komutları.
import { resolve } from "node:path";

import type {
	ReferenceIntegrityInput,
	ReferenceIntegrityReport,
	VerifyReferencesIntegrityOptions,
} from "../../scripts/lib/research/doi-integrity.mjs";

const DEFAULT_REFERENCE_LIBRARY_RELATIVE = "outputs/.library/references.json";

type CitationStyle = "apa" | "isnad" | "ieee" | "vancouver" | "numeric";

const SUPPORTED_STYLES = new Set<string>(["apa", "isnad", "ieee", "vancouver", "numeric"]);
const SUPPORTED_LOCALES: Record<string, "tr-TR" | "en-US"> = {
	tr: "tr-TR",
	"tr-tr": "tr-TR",
	en: "en-US",
	"en-us": "en-US",
};

export const REFERENCES_USAGE = [
	"Kullanım: katip kaynak <alt-komut>",
	"",
	"  ice-aktar <dosya.bib|.json> [--kutuphane <yol>]",
	"                                    BibTeX veya CSL-JSON kaynaklarını yerel kütüphaneye aktarır.",
	"  liste [--kutuphane <yol>] [--stil <apa|isnad|ieee|vancouver|numeric>] [--dil <tr-TR|en-US>]",
	"                                    Kütüphanedeki kayıtlı kaynakları listeler.",
	"  coz <belge.md> [--cikti <yol>] [--kutuphane <yol>] [--stil <apa|isnad|ieee|vancouver|numeric>] [--dil <tr-TR|en-US>]",
	"                                    Markdown içindeki [@citekey] atıflarını seçilen stilde çözer.",
	"  dogrula [--kutuphane <yol>] [--cevrimdisi] [--kati]",
	"                                    Kütüphane DOI kayıtlarını Crossref ve Retraction Watch ile doğrular.",
	"  yardim                            Bu yardımı gösterir.",
	"",
	`Varsayılan kütüphane: ${DEFAULT_REFERENCE_LIBRARY_RELATIVE}`,
].join("\n");

export interface ReferencesCommandInput {
	subcommand?: string;
	args: string[];
	cwd: string;
	integrityOptions?: VerifyReferencesIntegrityOptions;
	verifyIntegrityFn?: (
		entries: readonly ReferenceIntegrityInput[],
		options?: VerifyReferencesIntegrityOptions,
	) => Promise<ReferenceIntegrityReport>;
}

interface ParsedRefArgs {
	positional?: string;
	libraryPath?: string;
	outputPath?: string;
	style?: CitationStyle;
	locale?: "tr-TR" | "en-US";
	offlineOnly: boolean;
	strict: boolean;
}

function writeLine(text: string): void {
	process.stdout.write(`${text}\n`);
}

function writeError(text: string): void {
	process.stderr.write(`${text}\n`);
}

function parseStyleValue(raw: string | undefined): CitationStyle {
	const key = raw?.trim().toLowerCase();
	if (!key || !SUPPORTED_STYLES.has(key)) {
		throw new Error(`Geçersiz --stil değeri: ${raw ?? "(boş)"}. Desteklenenler: apa, isnad, ieee, vancouver, numeric.`);
	}
	return key as CitationStyle;
}

function parseLocaleValue(raw: string | undefined): "tr-TR" | "en-US" {
	const mapped = raw ? SUPPORTED_LOCALES[raw.trim().toLowerCase()] : undefined;
	if (!mapped) {
		throw new Error(`Geçersiz --dil değeri: ${raw ?? "(boş)"}. Desteklenenler: tr-TR, en-US.`);
	}
	return mapped;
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

function parseOptionArgs(
	args: string[],
	options: { allowPositional: boolean; allowOutput: boolean; allowStyle: boolean; allowVerifyFlags: boolean },
): ParsedRefArgs {
	const out: ParsedRefArgs = { offlineOnly: false, strict: false };
	for (let i = 0; i < args.length; i += 1) {
		const token = args[i];
		const flag = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
		if (flag === "--kutuphane") {
			const res = readFlagValue(args, i, "--kutuphane");
			out.libraryPath = res.value;
			i = res.nextIndex;
		} else if (options.allowOutput && (flag === "--cikti" || flag === "-o")) {
			const res = readFlagValue(args, i, flag);
			out.outputPath = res.value;
			i = res.nextIndex;
		} else if (options.allowStyle && flag === "--stil") {
			const res = readFlagValue(args, i, "--stil");
			out.style = parseStyleValue(res.value);
			i = res.nextIndex;
		} else if (options.allowStyle && flag === "--dil") {
			const res = readFlagValue(args, i, "--dil");
			out.locale = parseLocaleValue(res.value);
			i = res.nextIndex;
		} else if (options.allowVerifyFlags && token === "--cevrimdisi") {
			out.offlineOnly = true;
		} else if (options.allowVerifyFlags && (token === "--kati" || token === "--strict")) {
			out.strict = true;
		} else if (options.allowPositional && !out.positional && !token.startsWith("-")) {
			out.positional = token;
		} else {
			throw new Error(`Bilinmeyen argüman: ${token}`);
		}
	}
	return out;
}

function formatError(error: unknown): string {
	if (error instanceof Error && error.name === "ResearchError" && "code" in error && typeof (error as { code?: unknown }).code === "string") {
		return `${(error as { code: string }).code}: ${error.message}`;
	}
	return error instanceof Error ? error.message : String(error);
}

export async function handleReferencesCommand(input: ReferencesCommandInput): Promise<number> {
	const workspace = resolve(input.cwd);
	const subcommand = input.subcommand;

	if (!subcommand || subcommand === "yardim" || subcommand === "--help" || subcommand === "-h") {
		writeLine(REFERENCES_USAGE);
		return 0;
	}

	try {
		if (subcommand === "ice-aktar") {
			const parsed = parseOptionArgs(input.args, {
				allowPositional: true, allowOutput: false, allowStyle: false, allowVerifyFlags: false,
			});
			if (!parsed.positional) {
				writeError("Kullanım: katip kaynak ice-aktar <dosya.bib|.json> [--kutuphane <yol>]");
				return 1;
			}
			const { importReferencesToLibrary } = await import("../../scripts/lib/research/reference-library.mjs");
			const result = importReferencesToLibrary({
				workspace,
				inputPath: parsed.positional,
				libraryPath: parsed.libraryPath,
			});
			writeLine(
				`İçe aktarıldı (${result.format}): ${result.parsed} okundu, ${result.added} eklendi, ${result.updated} güncellendi, toplam ${result.total} kaynak.`,
			);
			writeLine(`Kütüphane: ${result.libraryPath}`);
			return 0;
		}

		if (subcommand === "liste") {
			const parsed = parseOptionArgs(input.args, {
				allowPositional: false, allowOutput: false, allowStyle: true, allowVerifyFlags: false,
			});
			const { formatReferenceEntry, readReferenceLibrary } = await import("../../scripts/lib/research/reference-library.mjs");
			const library = readReferenceLibrary(workspace, parsed.libraryPath);
			const target = parsed.libraryPath ?? DEFAULT_REFERENCE_LIBRARY_RELATIVE;
			if (library.entries.length === 0) {
				writeLine(`Kaynak kütüphanesi boş (${target}).`);
				return 0;
			}
			writeLine(`Toplam ${library.entries.length} kaynak (${target}):`);
			const fmtOptions = parsed.style || parsed.locale ? { style: parsed.style, locale: parsed.locale } : undefined;
			if (parsed.style && parsed.style !== "numeric") {
				const { formatBibliography } = await import("../../scripts/lib/research/csl-formatter.mjs");
				const bib = formatBibliography(library.entries, { style: parsed.style, locale: parsed.locale, nosort: true });
				const textById = new Map(bib.entries.map((item) => [item.id.toLowerCase(), item.text]));
				library.entries.forEach((entry, idx) => {
					const rendered =
						textById.get(String(entry.citekey ?? "").toLowerCase())
						?? bib.entries[idx]?.text
						?? formatReferenceEntry(entry, fmtOptions);
					writeLine(`- [@${entry.citekey}] ${rendered}`);
				});
			} else {
				for (const entry of library.entries) {
					writeLine(`- [@${entry.citekey}] ${formatReferenceEntry(entry, fmtOptions)}`);
				}
			}
			return 0;
		}

		if (subcommand === "coz") {
			const parsed = parseOptionArgs(input.args, {
				allowPositional: true, allowOutput: true, allowStyle: true, allowVerifyFlags: false,
			});
			if (!parsed.positional) {
				writeError("Kullanım: katip kaynak coz <belge.md> [--cikti <yol>] [--kutuphane <yol>] [--stil <apa|isnad|ieee|vancouver|numeric>] [--dil <tr-TR|en-US>]");
				return 1;
			}
			const [
				{ readReferenceLibrary, resolveCitekeysInMarkdown },
				{ readTextFile, resolveWorkspacePath, resolveWorkspaceRoot, writeFileAtomicSync },
			] = await Promise.all([
				import("../../scripts/lib/research/reference-library.mjs"),
				import("../../scripts/lib/research/workspace.mjs"),
			]);
			const workspaceRoot = resolveWorkspaceRoot(workspace);
			const resolvedIn = resolveWorkspacePath({ workspaceRoot, target: parsed.positional, label: "belge", mustExist: true });
			const resolvedOut = resolveWorkspacePath({ workspaceRoot, target: parsed.outputPath ?? parsed.positional, label: "çıktı belgesi", mustExist: false });
			const library = readReferenceLibrary(workspaceRoot, parsed.libraryPath);
			const markdown = readTextFile(resolvedIn.absolute);
			const resolved = resolveCitekeysInMarkdown(markdown, library.entries, {
				...(parsed.style ? { style: parsed.style } : {}),
				...(parsed.locale ? { locale: parsed.locale } : {}),
			});
			writeFileAtomicSync(resolvedOut.absolute, resolved.markdown);
			writeLine(`Çözülen kaynak: ${resolved.resolvedSources.length} · Stil: ${resolved.style} · Çıktı: ${resolvedOut.relative}`);
			if (resolved.unresolvedCitekeys.length > 0) {
				writeError(
					`Uyarı: Kütüphanede bulunamayan citekey'ler: ${resolved.unresolvedCitekeys.map((k) => `@${k}`).join(", ")}`,
				);
			}
			return 0;
		}

		if (subcommand === "dogrula") {
			const parsed = parseOptionArgs(input.args, {
				allowPositional: false, allowOutput: false, allowStyle: false, allowVerifyFlags: true,
			});
			const [{ readReferenceLibrary }, { verifySourcesGate }, { withCliSpinner }] = await Promise.all([
				import("../../scripts/lib/research/reference-library.mjs"),
				import("../../scripts/lib/research/verify-gate.mjs"),
				import("../ui/cli-spinner.js"),
			]);
			const library = readReferenceLibrary(workspace, parsed.libraryPath);
			const gate = await withCliSpinner("Kaynak bütünlüğü doğrulanıyor", ({ update }) =>
				verifySourcesGate(library.entries, {
					...input.integrityOptions,
					strict: parsed.strict,
					offlineOnly: parsed.offlineOnly,
					...(input.verifyIntegrityFn ? { verifyFn: input.verifyIntegrityFn } : {}),
					onProgress: (p) => update({ completed: p.completed, total: p.total, detail: p.current }),
				}),
			);
			writeLine(gate.formattedReport);
			if (!gate.passed) {
				writeError(`Uyarı: ${gate.summaryLine}`);
				return gate.strictBlocked ? 1 : 0;
			}
			return 0;
		}
	} catch (error) {
		writeError(formatError(error));
		return 1;
	}

	writeError(`Bilinmeyen kaynak alt komutu: ${subcommand}\n${REFERENCES_USAGE}`);
	return 1;
}
