// Birinci sınıf Pi araçları: `katip_kaynak` (referans kütüphanesi & DOI bütünlüğü)
// ve `katip_tez` (çok bölümlü tez başlatma, durum ve birleştirme).
import { existsSync } from "node:fs";
import { resolve } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";

import {
	formatIntegrityReportTurkish,
	verifyReferencesIntegrity,
	type ReferenceIntegrityInput,
	type ReferenceIntegrityReport,
	type VerifyReferencesIntegrityOptions,
} from "../../../scripts/lib/research/doi-integrity.mjs";
import {
	DEFAULT_REFERENCE_LIBRARY_RELATIVE,
	formatReferenceEntry,
	importReferencesToLibrary,
	parseBibtex,
	parseCslJson,
	readReferenceLibrary,
	resolveCitekeysInMarkdown,
	upsertRecordsToLibrary,
} from "../../../scripts/lib/research/reference-library.mjs";
import {
	assembleThesis,
	initThesisWorkspace,
	thesisStatus,
} from "../../../scripts/lib/research/thesis-assembler.mjs";
import {
	ResearchError,
	readJsonFile,
	readTextFile,
	resolveWorkspacePath,
	resolveWorkspaceRoot,
	writeFileAtomicSync,
} from "../../../scripts/lib/research/workspace.mjs";

const STYLE_SCHEMA = Type.Union(
	[Type.Literal("apa"), Type.Literal("isnad"), Type.Literal("ieee"), Type.Literal("vancouver"), Type.Literal("numeric")],
	{ description: "Atıf ve kaynakça stili (`apa`, `isnad`, `ieee`, `vancouver`, `numeric`)." },
);

const LOCALE_SCHEMA = Type.Union([Type.Literal("tr-TR"), Type.Literal("en-US")], {
	description: "Kaynakça dili (`tr-TR` veya `en-US`).",
});

export const KAYNAK_TOOL_PARAMS = Type.Object(
	{
		islem: Type.Union(
			[Type.Literal("ice_aktar"), Type.Literal("ekle"), Type.Literal("liste"), Type.Literal("coz"), Type.Literal("dogrula")],
			{ description: "Çalıştırılacak kütüphane işlemi: `ice_aktar`, `ekle`, `liste`, `coz` veya `dogrula`." },
		),
		dosya: Type.Optional(Type.String({ description: "`ice_aktar` (.bib/.json), `dogrula` (.json/.bib) veya `coz` (.md) için çalışma alanı içi dosya yolu." })),
		records: Type.Optional(
			Type.Array(Type.Record(Type.String(), Type.Unknown()), {
				description: "`ekle` işlemi için kütüphaneye doğrudan eklenecek kaynak kayıtları dizisi ({ title, authors, year, venue, doi, url, ... }).",
			}),
		),
		cikti: Type.Optional(Type.String({ description: "`coz` işlemi için çıktı Markdown yolu (verilmezse kaynak dosya güncellenir)." })),
		kutuphane: Type.Optional(Type.String({ description: `Özel kütüphane JSON yolu (varsayılan: ${DEFAULT_REFERENCE_LIBRARY_RELATIVE}).` })),
		stil: Type.Optional(STYLE_SCHEMA),
		dil: Type.Optional(LOCALE_SCHEMA),
		cevrimdisi: Type.Optional(Type.Boolean({ description: "`dogrula` işleminde ağ çağrısı yapmadan yalnız yerel Retraction Watch önbelleğini kullan." })),
		kati: Type.Optional(Type.Boolean({ description: "`dogrula` işleminde geri çekilmiş veya bulunamayan DOI varsa hata (`isError: true`) döndür." })),
	},
	{ additionalProperties: false },
);

export const TEZ_TOOL_PARAMS = Type.Object(
	{
		islem: Type.Union([Type.Literal("baslat"), Type.Literal("durum"), Type.Literal("birlestir")], {
			description: "Çalıştırılacak tez işlemi: `baslat`, `durum` veya `birlestir`.",
		}),
		slug: Type.String({ minLength: 1, description: "Tez çalışma alanı kısa adı (slug)." }),
		baslik: Type.Optional(Type.String({ description: "`baslat` için tez başlığı." })),
		yazar: Type.Optional(Type.String({ description: "`baslat` için yazar adı." })),
		danisman: Type.Optional(Type.String({ description: "`baslat` için danışman adı." })),
		kurum: Type.Optional(Type.String({ description: "`baslat` için üniversite/kurum adı." })),
		derece: Type.Optional(Type.String({ description: "`baslat` için tez derecesi (ör. Yüksek Lisans, Doktora)." })),
		profil: Type.Optional(Type.String({ description: "YÖK/üniversite DOCX profili kimliği (`kaeu`, `yok-varsayilan`, `itu`, `odtu`, `hacettepe`) veya yolu." })),
		stil: Type.Optional(STYLE_SCHEMA),
		dil: Type.Optional(LOCALE_SCHEMA),
		oneriSlug: Type.Optional(Type.String({ description: "`baslat` sırasında `outputs/<slug>-oneri.md` dosyasından tohum aktarılacak öneri slug'ı." })),
		literaturSlug: Type.Optional(Type.String({ description: "`baslat` sırasında `outputs/<slug>.md` ve envanterden tohum aktarılacak literatür slug'ı." })),
		kutuphane: Type.Optional(Type.String({ description: "Özel referans kütüphanesi yolu." })),
		cikti: Type.Optional(Type.String({ description: "`birlestir` için özel çıktı Markdown yolu." })),
		dogrula: Type.Optional(Type.Boolean({ description: "`birlestir` sonrasında birleşik kaynaklar üzerinde DOI bütünlük doğrulaması çalıştır." })),
		cevrimdisi: Type.Optional(Type.Boolean({ description: "`dogrula` sırasında ağ çağrısı yapmadan yalnız çevrimdışı Retraction Watch kontrolü uygula." })),
		kati: Type.Optional(Type.Boolean({ description: "`dogrula` sonucunda geri çekilmiş veya bulunamayan DOI varsa hata (`isError: true`) döndür." })),
	},
	{ additionalProperties: false },
);

export type KaynakToolParams = Static<typeof KAYNAK_TOOL_PARAMS>;
export type TezToolParams = Static<typeof TEZ_TOOL_PARAMS>;

export interface ReferenceThesisDeps {
	verifyReferencesIntegrity?: (
		entries: readonly ReferenceIntegrityInput[],
		options?: VerifyReferencesIntegrityOptions,
	) => Promise<ReferenceIntegrityReport>;
	integrityOptions?: VerifyReferencesIntegrityOptions;
}

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export interface PiToolOutcome {
	content: Array<{ type: "text"; text: string }>;
	details: Record<string, unknown>;
	structuredContent: JsonObject;
	isError?: boolean;
}

const isJsonOmitted = (v: unknown): boolean => v === undefined || typeof v === "function" || typeof v === "symbol";

function unwrapToJson(value: unknown, key: string): unknown {
	if (value !== null && typeof value === "object") {
		const toJSON = (value as { toJSON?: unknown }).toJSON;
		if (typeof toJSON === "function") return toJSON.call(value, key);
	}
	return value;
}

function toJsonValue(value: unknown, seen?: Set<object>, allowToJson = true): JsonValue {
	const resolved = allowToJson ? unwrapToJson(value, "") : value;
	if (resolved === null || typeof resolved === "boolean" || typeof resolved === "string") return resolved;
	if (typeof resolved === "number") return Number.isFinite(resolved) ? (resolved === 0 ? 0 : resolved) : null;
	if (typeof resolved === "bigint") throw new TypeError("Do not know how to serialize a BigInt");
	if (typeof resolved === "object") {
		if (resolved instanceof Number) {
			const n = resolved.valueOf();
			return Number.isFinite(n) ? (n === 0 ? 0 : n) : null;
		}
		if (resolved instanceof String) return resolved.valueOf();
		if (resolved instanceof Boolean) return resolved.valueOf();
		const active = seen ?? new Set<object>();
		if (active.has(resolved)) throw new TypeError("Converting circular structure to JSON");
		active.add(resolved);
		try {
			if (Array.isArray(resolved)) {
				const out = new Array<JsonValue>(resolved.length);
				for (let i = 0; i < resolved.length; i += 1) {
					const item = unwrapToJson(resolved[i], String(i));
					out[i] = isJsonOmitted(item) ? null : toJsonValue(item, active, false);
				}
				return out;
			}
			const out: JsonObject = {};
			const rec = resolved as Record<string, unknown>;
			for (const key in rec) {
				if (!Object.hasOwn(rec, key)) continue;
				const v = unwrapToJson(rec[key], key);
				if (isJsonOmitted(v)) continue;
				out[key] = toJsonValue(v, active, false);
			}
			return out;
		} finally {
			active.delete(resolved);
		}
	}
	return null;
}

function makeOutcome(text: string, data: Record<string, unknown>, isError = false): PiToolOutcome {
	const structured = toJsonValue(data) as JsonObject;
	return {
		...(isError ? { isError: true } : {}),
		content: [{ type: "text", text }],
		details: data,
		structuredContent: structured,
	};
}

function formatErrorOutcome(error: unknown, islem: string): PiToolOutcome {
	const code = error instanceof ResearchError ? error.code : "E_TOOL_ERROR";
	const message = error instanceof ResearchError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : String(error);
	return makeOutcome(message, { islem, error: message, code }, true);
}

function loadThesisIntegrityInputs(workspace: string, inventoryRelPath: string, libraryPath?: string): ReferenceIntegrityInput[] {
	const root = resolveWorkspaceRoot(workspace);
	const invAbs = resolve(root, inventoryRelPath);
	if (existsSync(invAbs)) {
		const inv = readJsonFile(invAbs) as { sources?: ReferenceIntegrityInput[]; records?: ReferenceIntegrityInput[] };
		const items = Array.isArray(inv.sources) && inv.sources.length > 0 ? inv.sources : Array.isArray(inv.records) ? inv.records : [];
		if (items.length > 0) return items;
	}
	return readReferenceLibrary(root, libraryPath).entries.map((entry) => {
		const extra = entry as unknown as { issn?: string | null };
		return {
			citekey: entry.citekey,
			title: entry.title,
			authors: entry.authors,
			year: entry.year,
			venue: entry.venue,
			...(extra.issn ? { issn: extra.issn } : {}),
			doi: entry.doi,
			url: entry.url,
			pmid: entry.pmid,
			pmcid: entry.pmcid,
		};
	});
}

export function createReferenceThesisHandlers(deps: ReferenceThesisDeps = {}) {
	const verifyFn = deps.verifyReferencesIntegrity ?? verifyReferencesIntegrity;

	async function executeKaynak(params: KaynakToolParams, cwd: string): Promise<PiToolOutcome> {
		const workspace = resolve(cwd);
		try {
			const explicitLibrary = params.kutuphane?.trim() || undefined;
			if (explicitLibrary && /^(?:true|false)$/iu.test(explicitLibrary)) {
				return makeOutcome(
					`Geçersiz \`kutuphane\` değeri: "${explicitLibrary}". \`kutuphane\` mantıksal bir bayrak değil, çalışma alanı içi dosya yoludur; varsayılan kütüphane (\`${DEFAULT_REFERENCE_LIBRARY_RELATIVE}\`) için parametreyi boş bırakın.`,
					{ islem: params.islem, error: "E_INVALID_ARGUMENT" },
					true,
				);
			}
			if (params.islem === "ice_aktar") {
				const inputPath = params.dosya?.trim();
				if (!inputPath) {
					return makeOutcome("ice_aktar işlemi için `dosya` parametresi zorunludur.", { islem: "ice_aktar", error: "E_ARGUMENT_MISSING" }, true);
				}
				const result = importReferencesToLibrary({ workspace, inputPath, libraryPath: params.kutuphane });
				const text = [
					`İçe aktarıldı (${result.format}): ${result.parsed} okundu, ${result.added} eklendi, ${result.updated} güncellendi, toplam ${result.total} kaynak.`,
					`Kütüphane: ${result.libraryPath}`,
				].join("\n");
				return makeOutcome(text, { islem: "ice_aktar", ...result });
			}

			if (params.islem === "ekle") {
				const records = Array.isArray(params.records) ? params.records : [];
				if (records.length === 0) {
					return makeOutcome("ekle işlemi için en az bir kayıt içeren `records` dizisi zorunludur.", { islem: "ekle", error: "E_ARGUMENT_MISSING" }, true);
				}
				const result = upsertRecordsToLibrary({ workspace, records, libraryPath: params.kutuphane });
				const text = [
					`Kütüphaneye kaydedildi: ${result.added} yeni, ${result.updated} güncel, toplam ${result.total} kaynak.`,
					`Kütüphane: ${result.libraryPath}`,
				].join("\n");
				return makeOutcome(text, { islem: "ekle", ...result });
			}

			if (params.islem === "liste") {
				const library = readReferenceLibrary(workspace, params.kutuphane);
				const target = params.kutuphane ?? DEFAULT_REFERENCE_LIBRARY_RELATIVE;
				if (library.entries.length === 0) {
					return makeOutcome(`Kaynak kütüphanesi boş (${target}).`, {
						islem: "liste",
						libraryPath: target,
						total: 0,
						entries: [],
					});
				}
				const fmtOpts = params.stil || params.dil ? { style: params.stil, locale: params.dil } : undefined;
				const formatted = library.entries.map((entry) => ({
					citekey: entry.citekey,
					title: entry.title,
					doi: entry.doi ?? null,
					integrity: entry.integrity ?? null,
					formatted: formatReferenceEntry(entry, fmtOpts),
				}));
				const lines = [
					`Toplam ${library.entries.length} kaynak (${target}):`,
					...formatted.map((item) => `- [@${item.citekey}] ${item.formatted}`),
				];
				return makeOutcome(lines.join("\n"), {
					islem: "liste",
					libraryPath: target,
					total: library.entries.length,
					style: params.stil ?? "numeric",
					locale: params.dil ?? "tr-TR",
					entries: formatted,
				});
			}

			if (params.islem === "coz") {
				const inputPath = params.dosya?.trim();
				if (!inputPath) {
					return makeOutcome("coz işlemi için `dosya` parametresi zorunludur.", { islem: "coz", error: "E_ARGUMENT_MISSING" }, true);
				}
				const workspaceRoot = resolveWorkspaceRoot(workspace);
				const resolvedIn = resolveWorkspacePath({ workspaceRoot, target: inputPath, label: "belge", mustExist: true });
				const resolvedOut = resolveWorkspacePath({ workspaceRoot, target: params.cikti?.trim() || inputPath, label: "çıktı belgesi", mustExist: false });
				const library = readReferenceLibrary(workspaceRoot, params.kutuphane);
				const markdown = readTextFile(resolvedIn.absolute);
				const resolved = resolveCitekeysInMarkdown(markdown, library.entries, {
					...(params.stil ? { style: params.stil } : {}),
					...(params.dil ? { locale: params.dil } : {}),
				});
				writeFileAtomicSync(resolvedOut.absolute, resolved.markdown);
				const lines = [
					`Çözülen kaynak: ${resolved.resolvedSources.length} · Stil: ${resolved.style} (${resolved.locale}) · Çıktı: ${resolvedOut.relative}`,
				];
				if (resolved.unresolvedCitekeys.length > 0) {
					lines.push(`Uyarı: Kütüphanede bulunamayan citekey'ler: ${resolved.unresolvedCitekeys.map((k) => `@${k}`).join(", ")}`);
				}
				return makeOutcome(lines.join("\n"), {
					islem: "coz",
					inputPath: resolvedIn.relative,
					outputPath: resolvedOut.relative,
					style: resolved.style,
					locale: resolved.locale,
					resolvedCount: resolved.resolvedSources.length,
					unresolvedCitekeys: resolved.unresolvedCitekeys,
					citekeyToIndex: resolved.citekeyToIndex,
				});
			}

			const dosyaPath = params.dosya?.trim();
			if (dosyaPath && params.kutuphane?.trim()) {
				return makeOutcome(
					"dogrula işleminde `dosya` ve `kutuphane` birlikte verilemez; yalnızca birini belirtin.",
					{ islem: "dogrula", error: "E_CONFLICTING_ARGUMENTS" },
					true,
				);
			}
			const mapToIntegrityInput = (raw: Record<string, unknown>, idx: number): ReferenceIntegrityInput => {
				const rawAuthors = Array.isArray(raw.authors)
					? raw.authors
							.map((a) => {
								if (typeof a === "string") return a.trim();
								if (a && typeof a === "object") {
									const rec = a as Record<string, unknown>;
									if (typeof rec.literal === "string" && rec.literal.trim()) return rec.literal.trim();
									const family = typeof rec.family === "string" ? rec.family.trim() : "";
									const given = typeof rec.given === "string" ? rec.given.trim() : "";
									if (family && given) return `${family}, ${given}`;
									if (family || given) return family || given;
									if (typeof rec.name === "string" && rec.name.trim()) return rec.name.trim();
								}
								return "";
							})
							.filter(Boolean)
					: [];
				const journalObj = raw.journal && typeof raw.journal === "object" && !Array.isArray(raw.journal)
					? (raw.journal as Record<string, unknown>)
					: undefined;
				const venue =
					(typeof raw.venue === "string" && raw.venue.trim() ? raw.venue.trim() : undefined)
					?? (typeof raw.journal === "string" && raw.journal.trim() ? raw.journal.trim() : undefined)
					?? (typeof journalObj?.name === "string" && journalObj.name.trim() ? journalObj.name.trim() : undefined)
					?? (typeof raw.container === "string" && raw.container.trim() ? raw.container.trim() : null);
				const issn =
					(typeof raw.issn === "string" && raw.issn.trim() ? raw.issn.trim() : undefined)
					?? (typeof raw.ISSN === "string" && raw.ISSN.trim() ? raw.ISSN.trim() : undefined)
					?? (typeof journalObj?.issn === "string" && journalObj.issn.trim() ? journalObj.issn.trim() : undefined)
					?? (typeof journalObj?.eissn === "string" && journalObj.eissn.trim() ? journalObj.eissn.trim() : undefined);
				const yearNum = typeof raw.year === "number" && Number.isFinite(raw.year)
					? raw.year
					: typeof raw.publicationYear === "number" && Number.isFinite(raw.publicationYear)
						? raw.publicationYear
						: null;
				const doi =
					(typeof raw.doi === "string" && raw.doi.trim() ? raw.doi.trim() : undefined)
					?? (typeof raw.DOI === "string" && raw.DOI.trim() ? raw.DOI.trim() : null);
				const url =
					(typeof raw.url === "string" && raw.url.trim() ? raw.url.trim() : undefined)
					?? (typeof raw.URL === "string" && raw.URL.trim() ? raw.URL.trim() : null);
				return {
					citekey:
						(typeof raw.citekey === "string" && raw.citekey.trim() ? raw.citekey.trim() : undefined)
						?? (typeof raw.recordId === "string" && raw.recordId.trim() ? raw.recordId.trim() : undefined)
						?? (typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : `ref-${idx + 1}`),
					title: typeof raw.title === "string" ? raw.title : "",
					authors: rawAuthors,
					year: yearNum,
					venue,
					...(issn ? { issn } : {}),
					doi,
					url,
					pmid: typeof raw.pmid === "string" && raw.pmid.trim() ? raw.pmid.trim() : null,
					pmcid: typeof raw.pmcid === "string" && raw.pmcid.trim() ? raw.pmcid.trim() : null,
				};
			};

			let target = params.kutuphane ?? DEFAULT_REFERENCE_LIBRARY_RELATIVE;
			let integrityEntries: ReferenceIntegrityInput[];
			if (dosyaPath) {
				const workspaceRoot = resolveWorkspaceRoot(workspace);
				const resolvedDoc = resolveWorkspacePath({ workspaceRoot, target: dosyaPath, label: "doğrulanacak kaynak dosyası", mustExist: true });
				const lowerRel = resolvedDoc.relative.toLowerCase();
				if (lowerRel.endsWith(".bib")) {
					const bibEntries = parseBibtex(readTextFile(resolvedDoc.absolute)) as unknown as Record<string, unknown>[];
					integrityEntries = bibEntries.map(mapToIntegrityInput);
				} else if (lowerRel.endsWith(".json")) {
					const rawJson = readJsonFile(resolvedDoc.absolute, { label: "kaynak dosyası" }) as unknown;
					if (Array.isArray(rawJson)) {
						const looksLikeCsl = rawJson.some(
							(item) => item && typeof item === "object" && ("author" in item || "issued" in item || "container-title" in item || "DOI" in item),
						);
						const normalized = looksLikeCsl
							? (parseCslJson(rawJson) as unknown as Record<string, unknown>[])
							: (rawJson.filter((item) => item && typeof item === "object" && !Array.isArray(item)) as Record<string, unknown>[]);
						integrityEntries = normalized.map(mapToIntegrityInput);
					} else if (rawJson && typeof rawJson === "object") {
						const obj = rawJson as Record<string, unknown>;
						const rows = Array.isArray(obj.entries)
							? obj.entries
							: Array.isArray(obj.records)
								? obj.records
								: Array.isArray(obj.sources)
									? obj.sources
									: null;
						if (!rows) {
							return makeOutcome(
								`Desteklenmeyen JSON yapısı (${resolvedDoc.relative}). Kütüphane (\`entries\`), envanter/scrape (\`records\`), kaynak listesi (\`sources\`) veya CSL-JSON dizisi beklenir; kayıtlı kütüphane için \`kutuphane\` parametresini kullanın.`,
								{ islem: "dogrula", error: "E_UNSUPPORTED_ARGUMENT", sourceFile: resolvedDoc.relative },
								true,
							);
						}
						integrityEntries = rows
							.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)))
							.map(mapToIntegrityInput);
					} else {
						return makeOutcome(
							`Desteklenmeyen JSON içeriği (${resolvedDoc.relative}); dizi veya kütüphane nesnesi beklenir.`,
							{ islem: "dogrula", error: "E_UNSUPPORTED_ARGUMENT", sourceFile: resolvedDoc.relative },
							true,
						);
					}
				} else {
					const dot = lowerRel.lastIndexOf(".");
					const ext = dot >= 0 ? lowerRel.slice(dot) : "(uzantısız)";
					return makeOutcome(
						`dogrula işlemi \`${ext}\` dosyasını doğrudan doğrulayamaz (${resolvedDoc.relative}). Desteklenen dosya türleri: \`.json\` (kütüphane, scrape/envanter veya CSL-JSON) ve \`.bib\`. Kayıtlı kütüphaneyi doğrulamak için \`dosya\` yerine \`kutuphane\` parametresini (varsayılan: \`${DEFAULT_REFERENCE_LIBRARY_RELATIVE}\`) kullanın.`,
						{ islem: "dogrula", error: "E_UNSUPPORTED_ARGUMENT", sourceFile: resolvedDoc.relative },
						true,
					);
				}
				target = resolvedDoc.relative;
			} else {
				if (explicitLibrary) {
					const workspaceRoot = resolveWorkspaceRoot(workspace);
					const resolvedLib = resolveWorkspacePath({ workspaceRoot, target: explicitLibrary, label: "kütüphane dosyası", mustExist: false });
					if (!existsSync(resolvedLib.absolute)) {
						return makeOutcome(
							`Belirtilen \`kutuphane\` dosyası bulunamadı: ${resolvedLib.relative}. Yolu kontrol edin veya varsayılan kütüphane (\`${DEFAULT_REFERENCE_LIBRARY_RELATIVE}\`) için \`kutuphane\` parametresini boş bırakın.`,
							{ islem: "dogrula", error: "E_PATH_MISSING", libraryPath: resolvedLib.relative },
							true,
						);
					}
					target = resolvedLib.relative;
				}
				const library = readReferenceLibrary(workspace, explicitLibrary);
				integrityEntries = library.entries.map((entry, idx) => mapToIntegrityInput(entry as unknown as Record<string, unknown>, idx));
			}
			const report = await verifyFn(integrityEntries, {
				...deps.integrityOptions,
				...(params.cevrimdisi ? { offlineOnly: true } : {}),
			});
			const metadataMismatch = report.summary.metadataMismatch ?? 0;
			const hasCritical = report.summary.retracted > 0 || report.summary.notFound > 0 || metadataMismatch > 0;
			const lines = [formatIntegrityReportTurkish(report)];
			if (hasCritical) {
				lines.push(`Uyarı: Kaynak bütünlük denetiminde ${report.summary.retracted} geri çekilmiş, ${report.summary.notFound} bulunamayan (olası uydurma) ve ${metadataMismatch} üstveri uyuşmazlıklı kaynak saptandı.`);
			}
			return makeOutcome(
				lines.join("\n"),
				{
					islem: "dogrula", libraryPath: target, ...(dosyaPath ? { sourceFile: target } : {}), offlineOnly: Boolean(params.cevrimdisi), strict: Boolean(params.kati),
					hasCritical, summary: report.summary, results: report.results, notes: report.notes,
				},
				Boolean(params.kati && hasCritical),
			);
		} catch (error) {
			return formatErrorOutcome(error, params.islem);
		}
	}

	async function executeTez(params: TezToolParams, cwd: string): Promise<PiToolOutcome> {
		const workspace = resolve(cwd);
		try {
			if (params.islem === "baslat") {
				const result = initThesisWorkspace({
					workspace, slug: params.slug, title: params.baslik, author: params.yazar, advisor: params.danisman,
					university: params.kurum, degree: params.derece, profile: params.profil, citationStyle: params.stil,
					locale: params.dil, fromProposalSlug: params.oneriSlug, fromLiteratureSlug: params.literaturSlug,
					libraryPath: params.kutuphane,
				});
				const text = [
					`Tez çalışma alanı oluşturuldu: ${result.dir}`,
					`Manifest: ${result.manifestPath}`,
					`Bölümler (${result.chapters.length}): ${result.chapters.map((c) => c.file).join(", ")}`,
					...(result.literatureImport ? [`Literatür kaynak aktarımı: ${result.literatureImport.recordCount || "aktarılabilir kayıt bulunamadı"}`] : []),
				].join("\n");
				return makeOutcome(text, {
					islem: "baslat", ...result,
					...(params.profil ? { profile: params.profil } : {}),
					...(params.stil ? { citationStyle: params.stil } : {}),
					...(params.dil ? { locale: params.dil } : {}),
				});
			}

			if (params.islem === "durum") {
				const status = thesisStatus({ workspace, slug: params.slug });
				const lines = [
					`Tez: ${status.title} (${status.slug})`,
					`Dizin: ${status.dir}`,
					`Birleşik çıktı: ${status.assembled ? `mevcut (${status.outputPath})` : `henüz üretilmedi (${status.outputPath})`}`,
					`Toplam sözcük: ${status.totalWords}`,
					...status.chapters.map((ch) => `  - ${ch.file} (${ch.title}): ${ch.status}, ${ch.wordCount} sözcük${ch.exists ? "" : " [dosya yok]"}`),
				];
				return makeOutcome(lines.join("\n"), { islem: "durum", ...status });
			}

			const result = assembleThesis({
				workspace, slug: params.slug, libraryPath: params.kutuphane, outPath: params.cikti,
				citationStyle: params.stil, locale: params.dil,
			});
			const lines = [
				`Birleştirilen tez yazıldı: ${result.outputPath}`,
				`Kaynak kökeni: ${result.provenancePath}`,
				`Kaynak envanteri: ${result.inventoryPath}`,
				`Bölüm: ${result.chapterCount} · Toplam kaynak: ${result.totalSources} · Tekil kaynak: ${result.dedupedSources} · Stil: ${result.citationStyle} (${result.locale})${result.profile ? ` · Profil: ${result.profile}` : ""}`,
			];
			if (result.unresolvedCitekeys.length > 0) {
				lines.push(`Uyarı — çözülemeyen atıf anahtarları: ${result.unresolvedCitekeys.map((k) => `@${k}`).join(", ")}`);
			}
			const consistencyIssues = [...result.consistency.errors, ...result.consistency.warnings];
			if (consistencyIssues.length > 0) {
				lines.push(`Tutarlılık denetimi (${consistencyIssues.length} bulgu):`, ...consistencyIssues.map((i) => `  - [${i.code}] ${i.message}`));
			}

			let integrityReport: ReferenceIntegrityReport | undefined;
			let hasCritical = false;
			if (params.dogrula) {
				const entries = loadThesisIntegrityInputs(workspace, result.inventoryPath, params.kutuphane);
				integrityReport = await verifyFn(entries, { ...deps.integrityOptions, ...(params.cevrimdisi ? { offlineOnly: true } : {}) });
				lines.push(formatIntegrityReportTurkish(integrityReport));
				const thesisMetadataMismatch = integrityReport.summary.metadataMismatch ?? 0;
				hasCritical = integrityReport.summary.retracted > 0 || integrityReport.summary.notFound > 0 || thesisMetadataMismatch > 0;
				if (hasCritical) {
					lines.push(`Uyarı (tez doğrulama): ${integrityReport.summary.retracted} geri çekilmiş, ${integrityReport.summary.notFound} bulunamayan (olası uydurma) ve ${thesisMetadataMismatch} üstveri uyuşmazlıklı kaynak saptandı.`);
				}
			}

			const structured: Record<string, unknown> = {
				islem: "birlestir", ...result, profile: result.profile ?? null,
				...(integrityReport ? { integrity: integrityReport, hasCritical } : {}),
			};
			return makeOutcome(lines.join("\n"), structured, Boolean(params.dogrula && params.kati && hasCritical));
		} catch (error) {
			return formatErrorOutcome(error, params.islem);
		}
	}

	return { executeKaynak, executeTez };
}

export function registerReferenceThesisTools(pi: ExtensionAPI, deps: ReferenceThesisDeps = {}): void {
	const { executeKaynak, executeTez } = createReferenceThesisHandlers(deps);

	pi.registerTool({
		name: "katip_kaynak",
		label: "Kaynak Kütüphanesi",
		description:
			"Yerel KATIP referans kütüphanesinde BibTeX/CSL-JSON içe aktarma, listeleme, Markdown [@citekey] çözümleme (APA 7, İSNAD, IEEE, Vancouver, sayısal) ve Crossref/Retraction Watch DOI bütünlük doğrulaması yapar (bash gerektirmez).",
		promptSnippet:
			"Yerel kaynak kütüphanesini yönetir: ice_aktar, liste, coz (APA/İSNAD/IEEE/Vancouver) ve dogrula (DOI/Retraction Watch).",
		promptGuidelines: [
			"BibTeX/CSL-JSON kaynaklarını içe aktarmak, [@citekey] atıflarını çözmek veya DOI bütünlüğünü doğrulamak için bash yerine doğrudan `katip_kaynak` aracını kullanın.",
		],
		parameters: KAYNAK_TOOL_PARAMS,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			return executeKaynak(params, ctx.cwd);
		},
	});

	pi.registerTool({
		name: "katip_tez",
		label: "Tez Çalışma Alanı",
		description:
			"Çok bölümlü tez çalışma alanı başlatır (isteğe bağlı öneri/literatür tohum aktarımıyla), bölüm durumlarını inceler ve bölümleri tekil kaynakça, tutarlılık denetimi ve isteğe bağlı DOI doğrulamasıyla birleştirir (bash gerektirmez).",
		promptSnippet:
			"Çok bölümlü tez çalışma alanını yönetir: baslat (oneriSlug/literaturSlug tohumu), durum ve birlestir (tutarlılık + DOI doğrulaması).",
		promptGuidelines: [
			"Çok bölümlü tez çalışma alanı kurmak, durumunu görmek veya bölümleri tekil kaynakçayla birleştirmek için bash yerine doğrudan `katip_tez` aracını kullanın.",
		],
		parameters: TEZ_TOOL_PARAMS,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			return executeTez(params, ctx.cwd);
		},
	});
}
