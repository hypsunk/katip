import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { registerAlphaTools } from "./research-tools/providers/alpha.js";
import { installKatipAssistantCard } from "./research-tools/ui/assistant-card.js";
import { registerBatchDiscoveryTool } from "./research-tools/engine/batch-discovery.js";
import { registerBatchReconcileTool } from "./research-tools/engine/batch-reconcile.js";
import { registerBatchScrapeTool } from "./research-tools/engine/batch-scrape.js";
import { registerChannelLedger } from "./research-tools/engine/channel-ledger.js";
import { registerCurrentDateResearchContext } from "./research-tools/ui/current-date.js";
import { registerDiscoveryCommands } from "./research-tools/providers/discovery.js";
import { registerDocxFallback } from "./research-tools/providers/docx-fallback.js";
import { registerPdfLayoutFallback } from "./research-tools/providers/pdf-layout-fallback.js";
import { installKatipEditor, installKatipWorkingIndicator } from "./research-tools/ui/editor.js";
import { registerPubMedFetchFallback } from "./research-tools/databases/fetch-content-pubmed.js";
import { registerWebFetchFallback } from "./research-tools/databases/fetch-content-fallback.js";
import { invalidateWorkspaceGuideLists } from "./research-tools/ui/command-guide-catalog.js";
import { hideCommandsFromAutocomplete, hiddenCommandNames } from "./research-tools/ui/command-filter.js";
import { createKatipCommandAutocomplete } from "./research-tools/ui/command-autocomplete.js";
import { registerKatipCommandWizard } from "./research-tools/ui/command-wizard.js";
import { installKatipHeader } from "./research-tools/ui/header.js";
import { registerHelpCommand } from "./research-tools/commands/help.js";
import { registerHuggingFaceTools } from "./research-tools/providers/huggingface.js";
import { registerLaunchNotice } from "./research-tools/ui/launch-notice.js";
import { registerLocalLinks } from "./research-tools/ui/local-links.js";
import { registerKatipMarkdownPolish } from "./research-tools/ui/markdown-polish.js";
import { registerKatipMessageRenderers } from "./research-tools/ui/message-renderers.js";
import { registerMagpieProvider } from "./research-tools/providers/magpie.js";
import { registerModelErrorHint } from "./research-tools/ui/model-error-hint.js";
import { registerNextStepsWidget } from "./research-tools/ui/next-steps-widget.js";
import { registerPipelineWidget } from "./research-tools/ui/pipeline-widget.js";
import { registerSessionSummaryCommand } from "./research-tools/ui/session-summary-overlay.js";
import { registerInitCommand, registerOutputsCommand } from "./research-tools/commands/project.js";
import { registerServiceTierControls } from "./research-tools/ui/service-tier.js";
import { registerSetupCommand } from "./research-tools/commands/setup-command.js";
import { installKatipStatusLine } from "./research-tools/ui/statusline.js";
import { registerScienceDatabaseTools } from "./research-tools/databases/science-databases.js";
import { closeScidbBrowserIfOpen } from "./research-tools/databases/scidb-browser-lifecycle.js";
import { registerSearchCommand } from "./research-tools/commands/search-command.js";
import { registerResearchCommand } from "./research-tools/commands/research-command.js";
import { registerReferenceCommand } from "./research-tools/commands/reference-command.js";
import { registerReferenceThesisTools } from "./research-tools/engine/reference-thesis-tools.js";
import { registerResearchEngine } from "./research-tools/engine/research-engine.js";
import { registerResearchRun } from "./research-tools/engine/research-run.js";
import { registerResearchWorkflow } from "./research-tools/engine/research-workflow.js";
import { installKatipTitle } from "./research-tools/ui/title.js";
import { registerKatipToolRenderers } from "./research-tools/ui/tool-renderers.js";
import { APP_ROOT } from "./research-tools/shared.js";

const FETCH_BROWSER_TRIGGER_TOOLS = new Set(["fetch_content"]);

export default function researchTools(pi: ExtensionAPI): void {
	const cache: { agentSummaryPromise?: Promise<{ agents: string[]; chains: string[] }> } = {};
	// Pi keeps every wrapper added here, so a resumed or switched session must not add a second one.
	let autocompleteFilterInstalled = false;
	let fetchBrowserMaybeUsed = false;
	const markFetchBrowserMaybeUsed = (event: { toolName: string }): void => {
		if (!fetchBrowserMaybeUsed && FETCH_BROWSER_TRIGGER_TOOLS.has(event.toolName)) {
			fetchBrowserMaybeUsed = true;
		}
	};

	registerKatipToolRenderers(pi);
	registerKatipMessageRenderers(pi);
	registerKatipMarkdownPolish(pi);
	registerKatipCommandWizard(pi);

	// Pi folds post-switch/resume lifecycle into session_start.
	pi.on("session_start", async (_event, ctx) => {
		installKatipTitle(ctx);
		installKatipAssistantCard(ctx);
		const editorInstalled = installKatipEditor(pi, ctx);
		installKatipStatusLine(pi, ctx, { embeddedInEditor: editorInstalled });
		installKatipWorkingIndicator(pi, ctx, { embeddedInEditor: editorInstalled });
		if (ctx.mode === "tui" && !autocompleteFilterInstalled) {
			const hidden = hiddenCommandNames();
			if (hidden.size > 0) {
				ctx.ui.addAutocompleteProvider(hideCommandsFromAutocomplete(hidden));
			}
			ctx.ui.addAutocompleteProvider(createKatipCommandAutocomplete(() => ctx.cwd));
			autocompleteFilterInstalled = true;
		}
		await installKatipHeader(pi, ctx, cache);
	});
	pi.on("tool_call", markFetchBrowserMaybeUsed);
	pi.on("tool_result", (event) => {
		markFetchBrowserMaybeUsed(event);
		invalidateWorkspaceGuideLists();
	});
	pi.on("agent_end", () => invalidateWorkspaceGuideLists());
	pi.on("session_shutdown", async () => {
		const tasks: Promise<unknown>[] = [Promise.resolve().then(() => closeScidbBrowserIfOpen())];
		if (fetchBrowserMaybeUsed) {
			tasks.push(import("./research-tools/databases/fetch-web-browser.js").then((m) => m.closeFetchBrowser()));
		}
		await Promise.allSettled(tasks);
	});

	registerAlphaTools(pi);
	registerBatchDiscoveryTool(pi);
	registerBatchReconcileTool(pi);
	registerBatchScrapeTool(pi);
	registerChannelLedger(pi);
	registerCurrentDateResearchContext(pi);
	registerHuggingFaceTools(pi);
	registerDiscoveryCommands(pi);
	registerDocxFallback(pi);
	registerHelpCommand(pi);
	registerInitCommand(pi);
	registerLaunchNotice(pi);
	registerLocalLinks(pi);
	registerMagpieProvider(pi);
	registerModelErrorHint(pi);
	registerNextStepsWidget(pi);
	registerPipelineWidget(pi);
	registerSessionSummaryCommand(pi);
	registerOutputsCommand(pi);
	registerServiceTierControls(pi);
	registerSetupCommand(pi);
	// PubMed, genel web ve PDF düzen yedekleri gözlemciden önce kurulur; motor onarılmış sonucu görür.
	registerPdfLayoutFallback(pi);
	registerPubMedFetchFallback(pi);
	registerWebFetchFallback(pi);
	registerReferenceThesisTools(pi);
	registerReferenceCommand(pi);
	registerResearchEngine(pi);
	registerResearchCommand(pi);
	registerResearchRun(pi);
	registerResearchWorkflow(pi, { appRoot: APP_ROOT });
	registerScienceDatabaseTools(pi);
	registerSearchCommand(pi);
}
