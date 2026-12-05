// `katip tez` — çok bölümlü tez çalışma alanı kurulum, durum ve birleştirme CLI işleyicisi.
import { existsSync } from "node:fs";
import { resolve } from "node:path";

import type { ConsistencyResult } from "../../scripts/lib/research/consistency-check.mjs";
import type {
	ReferenceIntegrityInput,
	VerifyReferencesIntegrityOptions,
} from "../../scripts/lib/research/doi-integrity.mjs";

type CitationStyle = "apa" | "isnad" | "ieee" | "vancouver" | "numeric";

const SUPPORTED_STYLES = new Set<string>(["apa", "isnad", "ieee", "vancouver", "numeric"]);
const SUPPORTED_LOCALES: Record<string, "tr-TR" | "en-US"> = {
	tr: "tr-TR",
	"tr-tr": "tr-TR",
	en: "en-US",
	"en-us": "en-US",
};

export const THESIS_USAGE = [
	"Kullanım: katip tez <alt-komut>",
	"",
	'  baslat <slug> [--baslik "..."] [--yazar "..."] [--danisman "..."] [--kurum "..."] [--stil <apa|isnad|ieee|vancouver|numeric>] [--dil <tr-TR|en-US>] [--profil <id|yol>] [--oneri <slug>] [--literatur <slug>]',
	"                                             outputs/.tez/<slug>/ altında tez manifesti ve bölüm taslaklarını kurar.",
	"  birlestir <slug> [--kutuphane <yol>] [--cikti <yol>] [--stil <apa|isnad|ieee|vancouver|numeric>] [--dil <tr-TR|en-US>] [--dogrula] [--cevrimdisi] [--kati]",
	"                                             Bölümleri tekil kaynakça, tutarlılık denetimi ve isteğe bağlı DOI doğrulamasıyla birleştirir.",
	"  durum <slug>                               Tez bölümlerinin sözcük sayısı ve birleştirme durumunu gösterir.",
	"  yardim                                     Bu yardımı gösterir.",
].join("\n");

export interface ThesisCommandInput {
	subcommand?: string;
	args: string[];
	cwd: string;
	integrityOptions?: VerifyReferencesIntegrityOptions;
}

function writeLine(text: string): void {
	process.stdout.write(`${text}\n`);
}

function writeError(text: string): void {
	process.stderr.write(`${text}\n`);
}

function parseStyleValue(raw: string): CitationStyle {
	const key = raw.trim().toLowerCase();
	if (!SUPPORTED_STYLES.has(key)) {
		throw new Error(`Geçersiz --stil değeri: ${raw}. Desteklenenler: apa, isnad, ieee, vancouver, numeric.`);
	}
	return key as CitationStyle;
}

function parseLocaleValue(raw: string): "tr-TR" | "en-US" {
	const mapped = SUPPORTED_LOCALES[raw.trim().toLowerCase()];
	if (!mapped) throw new Error(`Geçersiz --dil değeri: ${raw}. Desteklenenler: tr-TR, en-US.`);
	return mapped;
}

function readOptionValue(args: string[], index: number, flag: string): { value: string; nextIndex: number } {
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

function parseBaslatArgs(args: string[]): {
	slug?: string;
	title?: string;
	author?: string;
	advisor?: string;
	university?: string;
	degree?: string;
	citationStyle?: CitationStyle;
	locale?: "tr-TR" | "en-US";
	profile?: string;
	fromProposalSlug?: string;
	fromLiteratureSlug?: string;
} {
	const out: ReturnType<typeof parseBaslatArgs> = {};
	for (let i = 0; i < args.length; i += 1) {
		const token = args[i];
		const flag = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
		if (flag === "--baslik") {
			const res = readOptionValue(args, i, "--baslik");
			out.title = res.value;
			i = res.nextIndex;
		} else if (flag === "--yazar") {
			const res = readOptionValue(args, i, "--yazar");
			out.author = res.value;
			i = res.nextIndex;
		} else if (flag === "--danisman") {
			const res = readOptionValue(args, i, "--danisman");
			out.advisor = res.value;
			i = res.nextIndex;
		} else if (flag === "--kurum") {
			const res = readOptionValue(args, i, "--kurum");
			out.university = res.value;
			i = res.nextIndex;
		} else if (flag === "--derece") {
			const res = readOptionValue(args, i, "--derece");
			out.degree = res.value;
			i = res.nextIndex;
		} else if (flag === "--stil") {
			const res = readOptionValue(args, i, "--stil");
			out.citationStyle = parseStyleValue(res.value);
			i = res.nextIndex;
		} else if (flag === "--dil") {
			const res = readOptionValue(args, i, "--dil");
			out.locale = parseLocaleValue(res.value);
			i = res.nextIndex;
		} else if (flag === "--profil") {
			const res = readOptionValue(args, i, "--profil");
			out.profile = res.value;
			i = res.nextIndex;
		} else if (flag === "--oneri") {
			const res = readOptionValue(args, i, "--oneri");
			out.fromProposalSlug = res.value;
			i = res.nextIndex;
		} else if (flag === "--literatur") {
			const res = readOptionValue(args, i, "--literatur");
			out.fromLiteratureSlug = res.value;
			i = res.nextIndex;
		} else if (!out.slug && !token.startsWith("-")) {
			out.slug = token;
		} else {
			throw new Error(`Bilinmeyen argüman: ${token}`);
		}
	}
	return out;
}

function parseBirlestirArgs(args: string[]): {
	slug?: string;
	libraryPath?: string;
	outPath?: string;
	citationStyle?: CitationStyle;
	locale?: "tr-TR" | "en-US";
	verify: boolean;
	offlineOnly: boolean;
	strict: boolean;
} {
	const out: ReturnType<typeof parseBirlestirArgs> = { verify: false, offlineOnly: false, strict: false };
	for (let i = 0; i < args.length; i += 1) {
		const token = args[i];
		const flag = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
		if (flag === "--kutuphane") {
			const res = readOptionValue(args, i, "--kutuphane");
			out.libraryPath = res.value;
			i = res.nextIndex;
		} else if (flag === "--cikti" || flag === "-o") {
			const res = readOptionValue(args, i, flag);
			out.outPath = res.value;
			i = res.nextIndex;
		} else if (flag === "--stil") {
			const res = readOptionValue(args, i, "--stil");
			out.citationStyle = parseStyleValue(res.value);
			i = res.nextIndex;
		} else if (flag === "--dil") {
			const res = readOptionValue(args, i, "--dil");
			out.locale = parseLocaleValue(res.value);
			i = res.nextIndex;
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

function emitConsistencySummary(consistency: ConsistencyResult | undefined): void {
	if (!consistency) return;
	const issues = [...consistency.errors, ...consistency.warnings];
	if (issues.length === 0) return;
	const stats = consistency.stats;
	const parts: string[] = [];
	if (stats.brokenFigureRefs.length > 0) parts.push(`kırık şekil atfı: ${stats.brokenFigureRefs.join(", ")}`);
	if (stats.brokenTableRefs.length > 0) parts.push(`kırık tablo atfı: ${stats.brokenTableRefs.join(", ")}`);
	if (stats.orphanReferences.length > 0) parts.push(`yetim kaynak: ${stats.orphanReferences.length}`);
	if (stats.numberingIssues.length > 0) parts.push(`numaralandırma sorunu: ${stats.numberingIssues.length}`);
	writeError(`Tutarlılık denetimi (${issues.length} bulgu${parts.length ? ` — ${parts.join("; ")}` : ""}):`);
	for (const issue of issues) {
		writeError(`  - [${issue.code}] ${issue.message}`);
	}
}

async function loadThesisSourcesForVerification(
	workspace: string,
	inventoryRelPath: string,
	libraryPath?: string,
): Promise<ReferenceIntegrityInput[]> {
	const { readJsonFile, resolveWorkspaceRoot } = await import("../../scripts/lib/research/workspace.mjs");
	const root = resolveWorkspaceRoot(workspace);
	const invAbs = resolve(root, inventoryRelPath);
	if (existsSync(invAbs)) {
		const inv = readJsonFile(invAbs) as { sources?: ReferenceIntegrityInput[]; records?: ReferenceIntegrityInput[] };
		const items = Array.isArray(inv.sources) && inv.sources.length > 0 ? inv.sources : Array.isArray(inv.records) ? inv.records : [];
		if (items.length > 0) return items;
	}
	const { readReferenceLibrary } = await import("../../scripts/lib/research/reference-library.mjs");
	return readReferenceLibrary(root, libraryPath).entries.map((entry) => ({
		citekey: entry.citekey,
		title: entry.title,
		doi: entry.doi,
		url: entry.url,
	}));
}

export async function handleThesisCommand(input: ThesisCommandInput): Promise<number> {
	const workspace = resolve(input.cwd);
	const subcommand = input.subcommand;

	if (!subcommand || subcommand === "yardim" || subcommand === "--help" || subcommand === "-h") {
		writeLine(THESIS_USAGE);
		return 0;
	}

	try {
		if (subcommand === "baslat") {
			const parsed = parseBaslatArgs(input.args);
			if (!parsed.slug) {
				writeError('Kullanım: katip tez baslat <slug> [--baslik "..."] [--yazar "..."] [--danisman "..."] [--kurum "..."] [--stil <stil>] [--dil <dil>] [--profil <id|yol>] [--oneri <slug>] [--literatur <slug>]');
				return 1;
			}
			const { initThesisWorkspace } = await import("../../scripts/lib/research/thesis-assembler.mjs");
			const result = initThesisWorkspace({ workspace, ...parsed, slug: parsed.slug });
			writeLine(`Tez çalışma alanı oluşturuldu: ${result.dir}`);
			writeLine(`Manifest: ${result.manifestPath}`);
			writeLine(`Bölümler (${result.chapters.length}): ${result.chapters.map((c) => c.file).join(", ")}`);
			if (result.literatureImport) writeLine(`Literatür kaynak aktarımı: ${result.literatureImport.recordCount || "aktarılabilir kayıt bulunamadı"}`);
			return 0;
		}

		if (subcommand === "durum") {
			const [slug, ...extra] = input.args;
			if (!slug || extra.length > 0) {
				writeError("Kullanım: katip tez durum <slug>");
				return 1;
			}
			const { thesisStatus } = await import("../../scripts/lib/research/thesis-assembler.mjs");
			const status = thesisStatus({ workspace, slug });
			writeLine(`Tez: ${status.title} (${status.slug})`);
			writeLine(`Dizin: ${status.dir}`);
			writeLine(`Birleşik çıktı: ${status.assembled ? `mevcut (${status.outputPath})` : `henüz üretilmedi (${status.outputPath})`}`);
			writeLine(`Toplam sözcük: ${status.totalWords}`);
			for (const ch of status.chapters) {
				writeLine(`  - ${ch.file} (${ch.title}): ${ch.status}, ${ch.wordCount} sözcük${ch.exists ? "" : " [dosya yok]"}`);
			}
			return 0;
		}

		if (subcommand === "birlestir") {
			const parsed = parseBirlestirArgs(input.args);
			if (!parsed.slug) {
				writeError("Kullanım: katip tez birlestir <slug> [--kutuphane <yol>] [--cikti <yol>] [--stil <stil>] [--dil <dil>] [--dogrula] [--cevrimdisi] [--kati]");
				return 1;
			}
			const { assembleThesis } = await import("../../scripts/lib/research/thesis-assembler.mjs");
			const result = assembleThesis({
				workspace,
				slug: parsed.slug,
				libraryPath: parsed.libraryPath,
				outPath: parsed.outPath,
				citationStyle: parsed.citationStyle,
				locale: parsed.locale,
			});
			writeLine(`Birleştirilen tez yazıldı: ${result.outputPath}`);
			writeLine(`Kaynak kökeni: ${result.provenancePath}`);
			writeLine(`Kaynak envanteri: ${result.inventoryPath}`);
			writeLine(`Bölüm: ${result.chapterCount} · Toplam kaynak: ${result.totalSources} · Tekil kaynak: ${result.dedupedSources} · Stil: ${result.citationStyle}`);
			if (result.unresolvedCitekeys.length > 0) {
				writeError(`Uyarı — çözülemeyen atıf anahtarları: ${result.unresolvedCitekeys.map((k) => `@${k}`).join(", ")}`);
			}
			emitConsistencySummary(result.consistency);

			if (parsed.verify) {
				const [entries, { verifySourcesGate }, { withCliSpinner }] = await Promise.all([
					loadThesisSourcesForVerification(workspace, result.inventoryPath, parsed.libraryPath),
					import("../../scripts/lib/research/verify-gate.mjs"),
					import("../ui/cli-spinner.js"),
				]);
				const gate = await withCliSpinner("Tez kaynakçası doğrulanıyor", ({ update }) =>
					verifySourcesGate(entries, {
						...input.integrityOptions,
						strict: parsed.strict,
						offlineOnly: parsed.offlineOnly,
						onProgress: (p) => update({ completed: p.completed, total: p.total, detail: p.current }),
					}),
				);
				writeLine(gate.formattedReport);
				if (!gate.passed) {
					writeError(`Uyarı (tez doğrulama): ${gate.summaryLine}`);
					if (gate.strictBlocked) return 1;
				}
			}
			return 0;
		}

		writeError(`Bilinmeyen tez alt komutu: ${subcommand}\n${THESIS_USAGE}`);
		return 1;
	} catch (error) {
		if (error instanceof Error && error.name === "ResearchError" && "code" in error && typeof (error as { code?: unknown }).code === "string") {
			writeError(`${(error as { code: string }).code}: ${error.message}`);
			return 1;
		}
		writeError(`Tez komutu hatası: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
}
