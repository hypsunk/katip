import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { registerDocxCommands } from "./docx-export/commands/docx-commands.js";
import { registerDergiparkDocxTool } from "./docx-export/plugins/dergipark.js";
import { registerYokTezDocxTool } from "./docx-export/plugins/yok-tez.js";

export default function registerDocxExportExtension(pi: ExtensionAPI): void {
	registerYokTezDocxTool(pi);
	registerDergiparkDocxTool(pi);
	registerDocxCommands(pi);
}
