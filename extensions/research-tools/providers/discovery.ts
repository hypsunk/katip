import type { ExtensionAPI, ToolInfo } from "@earendil-works/pi-coding-agent";

import { APP_ROOT } from "../shared.js";

const APP_ROOT_NORMALIZED = APP_ROOT
	.replaceAll("\\", "/")
	.replace(/\/+$/u, "");

import { isPublicLivePackageToolName } from "../../../metadata/commands.mjs";
import { sendKatipReport } from "../ui/message-renderers.js";
import { openSearchableOverlay } from "../ui/overlay-picker.js";
import { canUseTuiOverlay } from "../ui/tui-guard.js";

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
		normalizedPath.endsWith("/dist/extensions/research-tools.js") ||
		normalizedPath.includes("/extensions/research-tools/") ||
		normalizedPath.includes("/dist/extensions/research-tools/") ||
		normalizedPath.endsWith("/extensions/docx-export.ts") ||
		normalizedPath.endsWith("/dist/extensions/docx-export.js") ||
		normalizedPath.includes("/extensions/docx-export/") ||
		normalizedPath.includes("/dist/extensions/docx-export/")
	);
}

function isKatipPackageSource(source: string, normalizedPath: string): boolean {
	if (source === "local" || source === "cli") return true;
	const lowerSource = source.trim().toLowerCase();
	if (lowerSource === "npm:@hypsunk/katip" || lowerSource.startsWith("npm:@hypsunk/katip@")) return true;
	if (/^(?:npm|git):/iu.test(source.trim())) return false;
	const normSource = source.trim().replaceAll("\\", "/").replace(/\/+$/u, "");
	if (process.platform === "win32") {
		if (normSource.toLowerCase() === APP_ROOT_NORMALIZED.toLowerCase()) return true;
		if (normSource && normalizedPath.toLowerCase().startsWith(`${normSource.toLowerCase()}/`)) return true;
	} else {
		if (normSource === APP_ROOT_NORMALIZED) return true;
		if (normSource && normalizedPath.startsWith(`${normSource}/`)) return true;
	}
	return false;
}

function formatSourceLabel(sourceInfo: { source: string; path: string }): string {
	const normalizedPath = sourceInfo.path.replaceAll("\\", "/");
	if (isKatipExtensionPath(normalizedPath) && isKatipPackageSource(sourceInfo.source, normalizedPath)) {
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
	const normalizedPath = tool.sourceInfo.path.replaceAll("\\", "/");
	if (!isKatipExtensionPath(normalizedPath)) return false;
	return isKatipPackageSource(tool.sourceInfo.source, normalizedPath);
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
		handler: async (args, ctx) => {
			const rawFilter = typeof args === "string" ? args.trim() : "";
			const filter = rawFilter.toLocaleLowerCase("tr-TR");
			const asciiFilter = rawFilter.toLowerCase();
			const allTools = pi
				.getAllTools()
				.filter(isPublicTool)
				.slice()
				.sort((left, right) => left.name.localeCompare(right.name));
			const tools = filter
				? allTools.filter((entry) => {
					const desc = (PACKAGE_TOOL_DESCRIPTIONS[entry.name] ?? entry.description ?? "").toLocaleLowerCase("tr-TR");
					return (
						entry.name.toLowerCase().includes(asciiFilter) ||
						entry.name.toLocaleLowerCase("tr-TR").includes(filter) ||
						desc.includes(filter)
					);
				})
				: allTools;
			if (tools.length === 0) {
				ctx.ui?.notify?.(`"${filter}" ile eşleşen araştırma aracı bulunamadı.`, "info");
				return;
			}
			if (ctx.hasUI === false || !ctx.ui) {
				sendKatipReport(pi, ctx, {
					title: filter ? `KATIP Araştırma Araçları · "${filter}"` : "KATIP Araştırma Araçları",
					count: tools.length,
					lines: tools.map((tool) => `- ${formatToolLine(tool)}`),
				});
				return;
			}
			let tool: ToolInfo | undefined;
			if (canUseTuiOverlay(ctx)) {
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
			} else if (typeof ctx.ui.select === "function") {
				const selected = await ctx.ui.select(
					filter ? `Araştırma Araçları (${tools.length} · ${filter})` : `Araştırma Araçları (${tools.length})`,
					tools.map((t) => formatToolLine(t)),
				);
				if (!selected) return;
				const toolName = selected.split(" — ")[0] ?? selected;
				tool = tools.find((entry) => entry.name === toolName);
			} else {
				sendKatipReport(pi, ctx, {
					title: filter ? `KATIP Araştırma Araçları · "${filter}"` : "KATIP Araştırma Araçları",
					count: tools.length,
					lines: tools.map((entry) => `- ${formatToolLine(entry)}`),
				});
				return;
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
