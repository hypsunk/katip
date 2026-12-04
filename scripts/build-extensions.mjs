// Pi uzantılarını (extensions/research-tools.ts, extensions/docx-export.ts)
// esbuild ile ESM + code-splitting olarak dist/extensions/ altına derler.
// Böylece Pi'nin jiti/static yükleyicisi çalışma zamanında 136 ham .ts dosyasını
// tek tek çözümlemek ve dönüştürmek zorunda kalmaz.
import { rmSync } from "node:fs";
import { posix, relative, resolve, sep } from "node:path";

import { build } from "esbuild";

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

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
	const summary = await buildExtensions();
	console.log(`[katip] extensions derlendi: ${summary.fileCount} dosya (${(summary.totalBytes / 1024).toFixed(1)} KB) -> dist/extensions/`);
}
