import type { ExtensionAPI, ToolInfo } from "@earendil-works/pi-coding-agent";

import { isPublicLivePackageToolName } from "../../../metadata/commands.mjs";
import { sendKatipReport } from "../ui/message-renderers.js";
import { openSearchableOverlay } from "../ui/overlay-picker.js";

const PACKAGE_TOOL_DESCRIPTIONS: Record<string, string> = {
	web_search: "Kaynak veya yanıt bulmak için web üzerinde arama yapar.",
	fetch_content: "Desteklenen kiplerde web sayfası, PDF, GitHub deposu, görsel veya video içeriğini getirir.",
	get_search_content: "Kaydedilmiş arama sonuçlarını veya içerikleri kimliğine göre okur ya da içlerinde arama yapar.",
	code_search: "Kod kaynaklarında arama yapar.",
	document_parse: "Yerel belgeleri metne veya JSON'a dönüştürür; üstveri ve isteğe bağlı sayfa görüntüleri döndürür.",
	document_search: "Yerel belgelerde ifade arar; sayfa numarası ve sınırlayıcı kutuyla eşleşmeleri döndürür.",
	document_screenshot: "Yerel belge sayfalarını PNG görüntüleri olarak işler ve kaydedilen dosya yollarını döndürür.",
	subagent: "Alt ajanlara görev devreder; ajanları ve yürütmeleri yönetir.",
};

function isKatipExtensionPath(normalizedPath: string): boolean {
	return (
		normalizedPath.endsWith("/extensions/research-tools.ts") ||
		normalizedPath.includes("/extensions/research-tools/") ||
		normalizedPath.endsWith("/extensions/docx-export.ts") ||
		normalizedPath.includes("/extensions/docx-export/")
	);
}

function formatSourceLabel(sourceInfo: { source: string; path: string }): string {
	const normalizedPath = sourceInfo.path.replaceAll("\\", "/");
	if (
		(sourceInfo.source === "local" || sourceInfo.source === "cli") &&
		isKatipExtensionPath(normalizedPath)
	) {
		return "eklenti";
	}
	if (sourceInfo.source === "local") {
		if (normalizedPath.includes("/prompts/")) return "iş akışı";
		if (normalizedPath.includes("/extensions/")) return "eklenti";
		return "yerel";
	}
	return sourceInfo.source.replace(/^npm:/, "").replace(/^git:/, "");
}

function isKatipLocalTool(tool: ToolInfo): boolean {
	if (tool.sourceInfo.source !== "local" && tool.sourceInfo.source !== "cli") return false;
	const normalizedPath = tool.sourceInfo.path.replaceAll("\\", "/");
	return isKatipExtensionPath(normalizedPath);
}

function isPublicTool(tool: ToolInfo): boolean {
	return isKatipLocalTool(tool) || isPublicLivePackageToolName(tool.name);
}

function summarizeToolParameters(tool: ToolInfo): string {
	const properties =
		tool.parameters &&
		typeof tool.parameters === "object" &&
		"properties" in tool.parameters &&
		tool.parameters.properties &&
		typeof tool.parameters.properties === "object"
			? Object.keys(tool.parameters.properties as Record<string, unknown>)
			: [];
	return properties.length > 0 ? properties.join(", ") : "parametre yok";
}

function formatToolLine(tool: ToolInfo): string {
	const source = formatSourceLabel(tool.sourceInfo);
	return `${tool.name} — ${PACKAGE_TOOL_DESCRIPTIONS[tool.name] ?? tool.description ?? ""} [${source}]`;
}

function toolCategory(tool: ToolInfo): string {
	if (tool.name.startsWith("katip_docx")) return "DOCX Dışa Aktarım";
	if (tool.name.startsWith("katip_science") || tool.name.includes("kesif") || tool.name.includes("kaynak_tara")) return "Akademik Arama ve Keşif";
	if (tool.name.startsWith("katip_")) return "Araştırma Motoru ve Tez";
	return "Web, Belge ve Alt Ajanlar";
}

export function registerDiscoveryCommands(pi: ExtensionAPI): void {
	pi.registerCommand("araclar", {
		description: "Araştırma araçlarını kaynakları ve parametre özetleriyle gösterir.",
		handler: async (_args, ctx) => {
			const tools = pi
				.getAllTools()
				.filter(isPublicTool)
				.slice()
				.sort((left, right) => left.name.localeCompare(right.name));
			if (ctx.hasUI === false || !ctx.ui) {
				sendKatipReport(pi, ctx, {
					title: "KATIP Araştırma Araçları",
					count: tools.length,
					lines: tools.map((tool) => `- ${formatToolLine(tool)}`),
				});
				return;
			}
			let tool: ToolInfo | undefined;
			if (typeof ctx.ui?.custom === "function") {
				tool = await openSearchableOverlay<ToolInfo>(ctx, {
					title: `Araştırma Araçları (${tools.length})`,
					placeholder: "Araç adı veya açıklama filtrele...",
					items: tools.map((entry) => ({
						value: entry,
						label: entry.name,
						description: PACKAGE_TOOL_DESCRIPTIONS[entry.name] ?? entry.description ?? "",
						badge: formatSourceLabel(entry.sourceInfo),
						category: toolCategory(entry),
					})),
				});
			} else {
				const selected = await ctx.ui.select("Araştırma Araçları", tools.map((t) => formatToolLine(t)));
				if (!selected) return;
				const toolName = selected.split(" — ")[0] ?? selected;
				tool = tools.find((entry) => entry.name === toolName);
			}
			if (!tool) return;
			sendKatipReport(pi, ctx, {
				title: `Araç Ayrıntısı: ${tool.name}`,
				badge: formatSourceLabel(tool.sourceInfo),
				lines: [
					PACKAGE_TOOL_DESCRIPTIONS[tool.name] ?? tool.description ?? "",
					`Parametreler: ${summarizeToolParameters(tool)}`,
				],
				forceCard: true,
			});
		},
	});
}
