// Pi uzantılarını (extensions/research-tools.ts, extensions/docx-export.ts)
// esbuild ile ESM + code-splitting olarak dist/extensions/ altına derler.
// Böylece Pi'nin jiti/static yükleyicisi çalışma zamanında 136 ham .ts dosyasını
// tek tek çözümlemek ve dönüştürmek zorunda kalmaz.
import { spawn } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { posix, relative, resolve, sep } from "node:path";

import { build } from "esbuild";

import { resolveChildProcessCommand } from "./lib/child-process-command.mjs";

const appRoot = resolve(import.meta.dirname, "..");
const extensionsDir = resolve(appRoot, "extensions");
const distDir = resolve(appRoot, "dist");
const cslFormatterPath = resolve(appRoot, "scripts", "lib", "research", "csl-formatter.mjs");
const outDir = resolve(appRoot, "dist", "extensions");

// dist/ (tsc çıktısı) ve csl/ varlıklarını import.meta.dirname ile okuyan csl-formatter.mjs
// dışsal bırakılır; extensions/, scripts/lib/research/*, metadata/ ve logo.mjs esbuild ile
// tek geçişte paketlenip code-splitting'e ayrılır.
const externalOutsideExtensionsPlugin = {
	name: "katip-external-runtime-boundaries",
	setup(pluginBuild) {
		pluginBuild.onResolve({ filter: /^\./ }, (args) => {
			if (args.kind === "entry-point") return undefined;
			const abs = resolve(args.resolveDir, args.path);
			const keepExternal =
				abs === cslFormatterPath ||
				abs === distDir ||
				abs.startsWith(`${distDir}${sep}`);
			if (!keepExternal) {
				return undefined;
			}
			const relFromOut = relative(outDir, abs).split(sep).join(posix.sep);
			const normalized = relFromOut.startsWith(".") ? relFromOut : `./${relFromOut}`;
			return { path: normalized, external: true };
		});
	},
};

export async function buildExtensions() {
	rmSync(outDir, { recursive: true, force: true });
	const result = await build({
		entryPoints: {
			"research-tools": resolve(extensionsDir, "research-tools.ts"),
			"docx-export": resolve(extensionsDir, "docx-export.ts"),
		},
		outdir: outDir,
		bundle: true,
		splitting: true,
		format: "esm",
		platform: "node",
		target: "node22",
		packages: "external",
		chunkNames: "chunk-[hash]",
		minifyIdentifiers: true,
		minifySyntax: true,
		minifyWhitespace: true,
		keepNames: true,
		metafile: true,
		plugins: [externalOutsideExtensionsPlugin],
		logLevel: "warning",
	});
	const outputs = Object.entries(result.metafile?.outputs ?? {});
	const totalBytes = outputs.reduce((sum, [, info]) => sum + info.bytes, 0);
	return { fileCount: outputs.length, totalBytes };
}

function runTscBuild() {
	const binName = process.platform === "win32" ? "tsc.cmd" : "tsc";
	const localTscBin = resolve(appRoot, "node_modules", ".bin", binName);
	const tscBin = existsSync(localTscBin) ? localTscBin : binName;
	const invocation = resolveChildProcessCommand(tscBin, ["-p", "tsconfig.build.json"]);
	return new Promise((resolvePromise, rejectPromise) => {
		const child = spawn(invocation.command, invocation.args, {
			cwd: appRoot,
			stdio: "inherit",
			shell: invocation.shell,
			windowsVerbatimArguments: invocation.windowsVerbatimArguments,
		});
		child.on("error", rejectPromise);
		child.on("close", (code) => {
			if (code !== 0) {
				const err = new Error(`tsc -p tsconfig.build.json başarısız (çıkış kodu ${code ?? 1})`);
				err.exitCode = code ?? 1;
				rejectPromise(err);
				return;
			}
			resolvePromise();
		});
	});
}

/**
 * Runs `tsc` and extension bundling concurrently and always waits for both
 * promises to settle before propagating a failure, so a fast failure never
 * prints an error while the sibling process is still writing to `dist/`.
 */
export async function runParallelBuild(
	tscTask = runTscBuild,
	extensionsTask = buildExtensions,
) {
	const [tscResult, extResult] = await Promise.allSettled([tscTask(), extensionsTask()]);
	if (tscResult.status === "rejected") {
		throw tscResult.reason;
	}
	if (extResult.status === "rejected") {
		throw extResult.reason;
	}
	return extResult.value;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
	const withTsc = process.argv.includes("--with-tsc");
	try {
		const summary = withTsc ? await runParallelBuild() : await buildExtensions();
		console.log(`[katip] extensions derlendi: ${summary.fileCount} dosya (${(summary.totalBytes / 1024).toFixed(1)} KB) -> dist/extensions/`);
	} catch (error) {
		console.error(`[katip] derleme başarısız: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = typeof error?.exitCode === "number" ? error.exitCode : 1;
	}
}
