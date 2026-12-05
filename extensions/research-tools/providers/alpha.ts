import { isLoggedIn } from "@companion-ai/alpha-hub/lib/auth";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { extractPaperSections } from "./alpha-sections.js";

type AlphaHubLib = typeof import("@companion-ai/alpha-hub/lib");
let alphaLibPromise: Promise<AlphaHubLib> | undefined;
function loadAlphaLib(): Promise<AlphaHubLib> {
	alphaLibPromise ??= import("@companion-ai/alpha-hub/lib").catch((err) => {
		alphaLibPromise = undefined;
		throw err;
	});
	return alphaLibPromise;
}

function formatText(value: unknown): string {
	if (typeof value === "string") return value;
	return JSON.stringify(value, null, 2);
}

// alphaXiv's API has changed without notice before; when a call fails, point
// the model at the other paper sources instead of leaving it on a broken tool.
const ARXIV_ID = /(?:^|(?:^|\b)arxiv:\s*|arxiv\.org\/(?:abs|pdf|html)\/|alphaxiv\.org\/(?:abs|overview)\/)(\d{4}\.\d{4,5}(?:v\d+)?|[a-z-]+(?:\.[A-Z]{2})?\/\d{7}(?:v\d+)?)/i;

// When alphaXiv does not answer (expired login, outage), answer from another
// paper source and say so first, instead of failing the research step.
async function withPaperFallback<T>(
	run: () => Promise<T>,
	fallback?: { source: string; run: () => Promise<Record<string, unknown>> },
	signal?: AbortSignal,
): Promise<T | Record<string, unknown>> {
	if (signal?.aborted) {
		throw signal.reason instanceof Error
			? signal.reason
			: Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
	}
	try {
		return await run();
	} catch (error) {
		if (signal?.aborted) throw error;
		const message = error instanceof Error ? error.message : String(error);
		if (fallback) {
			try {
				return { fallbackNote: `alphaXiv yanıt vermedi (${message}); bu sonuçlar ${fallback.source} kaynağından alındı.`, ...(await fallback.run()) };
			} catch (fallbackError) {
				if (signal?.aborted) throw fallbackError;
			}
		}
		throw new Error(
			`${message}\nalphaXiv bu çağrıya yanıt vermedi. Bunun yerine katip_science_database_search (source "arxiv" veya "semanticscholar") ya da https://arxiv.org/abs/<id> üzerinde fetch_content kullanın.`,
		);
	}
}

// Pi converts Type.Array inputs before validating them, which would turn null into ["null"].
// Preserve the JSON Schema array contract without the Type.Array conversion marker.
const paperSectionsSchema = Type.Unsafe<string[]>({
	type: "array",
	items: Type.String({
		description:
			"İçerikten çıkarılacak bölümler. Desteklenen değerler: abstract, introduction, methodology, experiments, results, discussion, limitations, conclusion.",
	}),
});

export function registerAlphaTools(pi: ExtensionAPI, signedIn = isLoggedIn()): void {
	// The alphaXiv MCP client keeps a connection open; close it so print and
	// JSON runs can exit once the session ends.
	pi.on("session_shutdown", async () => {
		const pending = alphaLibPromise;
		if (!pending) return;
		try {
			const { disconnect } = await pending;
			await disconnect();
		} catch {
			// Modül yüklenememiş veya bağlantı zaten kapanmış olabilir.
		}
	});
	// Search, paper, Q&A, and code tools need an alphaXiv account. Without one,
	// every call failed, so leave them out and let the model use the other
	// paper sources. Annotations are local and stay available.
	const registerAccountTool: ExtensionAPI["registerTool"] = signedIn ? (tool) => pi.registerTool(tool) : () => {};

	registerAccountTool({
		name: "alpha_search",
		label: "Alpha Makale Araması",
		description:
			"alphaXiv üzerinden araştırma makaleleri arar. Kipler: semantic (varsayılan; 2-3 cümlelik sorgular kullanın), keyword (tam terimler), agentic (geniş, çok turlu tarama), both veya all.",
		parameters: Type.Object({
			query: Type.String({ description: "Arama sorgusu." }),
			mode: Type.Optional(
				Type.String({ description: "Arama kipi: semantic, keyword, both, agentic veya all." }),
			),
		}),
		async execute(_toolCallId, params, signal) {
			const result = await withPaperFallback(
				async () => (await loadAlphaLib()).searchPapers(params.query, params.mode?.trim() || "semantic"),
				{
					source: "OpenAlex anlamsal araması",
					run: async () => (await import("../databases/science-database-openalex.js")).searchOpenAlex({ source: "openalex", query: `semantic: ${params.query}`, limit: 10, signal }),
				},
				signal,
			);
			return { content: [{ type: "text", text: formatText(result) }], details: result };
		},
	});

	registerAccountTool({
		name: "alpha_get_paper",
		label: "Alpha Makale Getirme",
		description:
			"Bir makalenin yapay zekâ raporunu (veya ham tam metnini) ve varsa yerel notunu getirir. İsteğe bağlı bölüm süzgeçleri, saptanabildiğinde yalnızca istenen bölümleri döndürür.",
		parameters: Type.Object({
			paper: Type.String({ description: "arXiv kimliği, arXiv URL'si veya alphaXiv URL'si." }),
			fullText: Type.Optional(Type.Boolean({ description: "Yapay zekâ raporu yerine ham tam metni döndürür." })),
			section: Type.Optional(
				Type.String({
					description:
						"İçerikten çıkarılacak tek bölüm: abstract, introduction, methodology, experiments, results, discussion, limitations veya conclusion.",
				}),
			),
			sections: Type.Optional(paperSectionsSchema),
		}),
		async execute(_toolCallId, params, signal) {
			const paperInput = params.paper.trim();
			const arxivId = ARXIV_ID.exec(paperInput)?.[1];
			const result = await withPaperFallback(
				async () => (await loadAlphaLib()).getPaper(params.paper, { fullText: params.fullText }),
				arxivId ? {
					source: "arXiv üstverisi ve özeti (tam metin veya bölümler yok)",
					run: async () => (await import("../databases/science-database-arxiv.js")).searchArxiv({ query: arxivId, signal }),
				} : undefined,
				signal,
			);
			if ("fallbackNote" in result) {
				const fallbackDetails = {
					...result,
					...(arxivId ? { arxivId } : {}),
					fullText: false,
					isFallback: true,
				};
				return { content: [{ type: "text", text: formatText(fallbackDetails) }], details: fallbackDetails };
			}
			const extracted = extractPaperSections(result.content, params.section, params.sections);
			const resultArxivId = arxivId ?? (typeof result.paperId === "string" && result.paperId.trim() ? result.paperId.trim() : undefined);
			const filteredResult = extracted.requested.length
				? {
						...result,
						content: Object.keys(extracted.selected).length > 0 ? extracted.selected : result.content,
						requestedSections: extracted.requested,
						missingSections: extracted.missing,
					}
				: result;
			const enrichedDetails = {
				...filteredResult,
				...(resultArxivId ? { arxivId: resultArxivId } : {}),
				fullText: Boolean(params.fullText),
				isFallback: false,
			};
			return { content: [{ type: "text", text: formatText(filteredResult) }], details: enrichedDetails };
		},
	});

	registerAccountTool({
		name: "alpha_ask_paper",
		label: "Alpha Makaleye Soru",
		description: "Bir arXiv veya alphaXiv makalesi hakkında odaklı bir soru sorar. PDF'yi yapay zekâ ile inceleyerek yanıtlar. Yalnızca DOI'si olan makaleler desteklenmez; bunları açık erişimli PDF veya Europe PMC tam metni üzerinde fetch_content ile okuyun.",
		parameters: Type.Object({
			paper: Type.String({ description: "arXiv kimliği, arXiv URL'si veya alphaXiv URL'si." }),
			question: Type.String({ description: "Makale hakkındaki soru." }),
		}),
		async execute(_toolCallId, params, signal) {
			const arxivId = ARXIV_ID.exec(params.paper.trim())?.[1];
			const result = await withPaperFallback(
				async () => (await loadAlphaLib()).askPaper(params.paper, params.question),
				arxivId ? {
					source: "arXiv üstverisi ve özeti; soru yanıtlanmadı, bu yüzden özetten yanıtlayın veya arXiv PDF'sini fetch_content ile okuyun",
					run: async () => (await import("../databases/science-database-arxiv.js")).searchArxiv({ query: arxivId, signal }),
				} : undefined,
				signal,
			);
			return { content: [{ type: "text", text: formatText(result) }], details: result };
		},
	});

	pi.registerTool({
		name: "alpha_annotate_paper",
		label: "Alpha Makale Notu",
		description: "Bir makale için kalıcı yerel not yazar veya mevcut notu temizler.",
		parameters: Type.Object({
			paper: Type.String({ description: "Makale kimliği (arXiv kimliği veya URL)." }),
			note: Type.Optional(Type.String({ description: "Not metni. clear=true olduğunda belirtmeyin." })),
			clear: Type.Optional(Type.Boolean({ description: "Mevcut notu temizler." })),
		}),
		async execute(_toolCallId, params) {
			const lib = await loadAlphaLib();
			const result = params.clear
				? await lib.clearPaperAnnotation(params.paper)
				: params.note
					? await lib.annotatePaper(params.paper, params.note)
					: (() => { throw new Error("note veya clear=true belirtin."); })();
			return { content: [{ type: "text", text: formatText(result) }], details: result };
		},
	});

	pi.registerTool({
		name: "alpha_list_annotations",
		label: "Alpha Not Listesi",
		description: "Tüm kalıcı yerel makale notlarını listeler.",
		parameters: Type.Object({}),
		async execute() {
			const result = await (await loadAlphaLib()).listPaperAnnotations();
			return { content: [{ type: "text", text: formatText(result) }], details: result };
		},
	});

	registerAccountTool({
		name: "alpha_read_code",
		label: "Alpha Kod Okuma",
		description: "Bir makalenin GitHub deposundaki dosyaları okur. Depo özeti için '/' kullanın.",
		parameters: Type.Object({
			githubUrl: Type.String({ description: "GitHub deposunun URL'si." }),
			path: Type.Optional(Type.String({ description: "Dosya veya dizin yolu. Varsayılan: '/'" })),
		}),
		async execute(_toolCallId, params) {
			const result = await (await loadAlphaLib()).readPaperCode(params.githubUrl, params.path?.trim() || "/");
			return { content: [{ type: "text", text: formatText(result) }], details: result };
		},
	});
}
