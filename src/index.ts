import { resolve } from "node:path";
import { getKatipAgentDir } from "./config/paths.js";

const NODE_VERIFIED_SYMBOL = Symbol.for("katip.nodeVersionVerified");

async function run(): Promise<void> {
	if (!(globalThis as Record<symbol, unknown>)[NODE_VERIFIED_SYMBOL]) {
		const { ensureSupportedNodeVersion } = await import("./system/node-version.js");
		ensureSupportedNodeVersion();
	}
	// Bundled alpha-hub login hints use the third-party `katip alpha login` command.
	process.env.ALPHA_HUB_CLI ??= "katip alpha";
	const { main } = await import("./cli.js");
	await main();
}

// Pi throws a bare JSON.parse error for a malformed auth.json, which names no file.
function describeFatalError(error: unknown): string {
	if (!(error instanceof Error)) return String(error);
	if (error instanceof SyntaxError && error.stack?.includes("auth-storage")) {
		const authPath = resolve(getKatipAgentDir(), "auth.json");
		return `${authPath} geçerli JSON değil (${error.message}).\nDosyayı düzeltin veya başka bir yere taşıyıp \`katip kurulum\` ile yeniden oturum açın.`;
	}
	return error.message;
}

run().catch((error) => {
	console.error(describeFatalError(error));
	process.exitCode = 1;
});
