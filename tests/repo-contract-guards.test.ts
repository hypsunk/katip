import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { EXTENDED_SCIENCE_DATABASE_SOURCE_IDS } from "../extensions/research-tools/databases/science-database-dispatch.js";
import {
	cliCommandSections,
	extensionCommandSpecs,
	readPromptSpecs,
	topLevelCommandNames,
} from "../metadata/commands.mjs";
import { EXTENDED_RESEARCH_CHANNELS, RESEARCH_CHANNELS } from "../scripts/lib/research/coverage.mjs";
import { normalizeResearchSlug, runPaths } from "../scripts/lib/research/store.mjs";
import { resolveWorkspacePath } from "../scripts/lib/research/workspace.mjs";

const appRoot = resolve(import.meta.dirname, "..");

function walkFiles(dir: string): string[] {
	const results: string[] = [];
	if (!existsSync(dir)) return results;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) results.push(...walkFiles(full));
		else if (entry.isFile()) results.push(full);
	}
	return results;
}

test("extension pi.registerCommand() names stay in 1:1 parity with metadata/commands.mjs", () => {
	const extTsFiles = walkFiles(resolve(appRoot, "extensions")).filter((file) => file.endsWith(".ts"));
	const registered = new Set<string>();
	const duplicates: string[] = [];
	const registerPattern = /\bregisterCommand\s*\(\s*["']([^"']+)["']/g;

	for (const file of extTsFiles) {
		const content = readFileSync(file, "utf8");
		for (const match of content.matchAll(registerPattern)) {
			const name = match[1];
			if (registered.has(name)) duplicates.push(name);
			registered.add(name);
		}
	}

	assert.deepEqual(duplicates, [], `duplicate extension command registrations: ${duplicates.join(", ")}`);
	const catalogNames = new Set(extensionCommandSpecs.map((spec) => spec.name));
	assert.deepEqual(
		[...registered].sort(),
		[...catalogNames].sort(),
		"extensions registerCommand() set must match metadata/commands.mjs extensionCommandSpecs",
	);
});

test("prompts/*.md and topLevelCommandNames stay in parity with metadata/commands.mjs", () => {
	const diskPrompts = readdirSync(resolve(appRoot, "prompts"))
		.filter((name) => name.endsWith(".md"))
		.map((name) => name.slice(0, -".md".length))
		.sort();
	const promptSpecs = readPromptSpecs(appRoot);
	assert.deepEqual(
		promptSpecs.map((spec) => spec.name).sort(),
		diskPrompts,
		"readPromptSpecs() must return every prompts/*.md file",
	);
	for (const spec of promptSpecs) {
		assert.ok(spec.description.trim().length > 0, `prompt /${spec.name} must declare a non-empty description`);
	}

	const allUsages = cliCommandSections.flatMap((section) => section.commands.map((cmd) => cmd.usage));
	for (const topLevel of topLevelCommandNames) {
		const usagePattern = new RegExp(`^katip\\s+${topLevel}(?:\\s|$)`);
		assert.ok(
			allUsages.some((usage) => usagePattern.test(usage)),
			`topLevelCommandNames entry "${topLevel}" must have at least one usage in cliCommandSections`,
		);
	}
});

test("SCIENCE_DATABASE_SOURCE_IDS matches scripts/lib/research/coverage.mjs channels 1:1", () => {
	const scienceDbSource = readFileSync(
		resolve(appRoot, "extensions", "research-tools", "databases", "science-databases.ts"),
		"utf8",
	);
	const coreBlock = scienceDbSource.match(/const\s+CORE_SCIENCE_DATABASE_SOURCE_IDS\s*=\s*\[([\s\S]*?)\]\s*as\s+const/);
	assert.ok(coreBlock, "CORE_SCIENCE_DATABASE_SOURCE_IDS declaration should exist in science-databases.ts");
	const coreIds = [...coreBlock[1].matchAll(/["']([^"']+)["']/g)].map((m) => m[1]).sort();

	assert.deepEqual(coreIds, [...RESEARCH_CHANNELS].sort(), "core science DB sources must match RESEARCH_CHANNELS");
	assert.deepEqual(
		[...EXTENDED_SCIENCE_DATABASE_SOURCE_IDS].sort(),
		[...EXTENDED_RESEARCH_CHANNELS].sort(),
		"extended science DB sources must match EXTENDED_RESEARCH_CHANNELS",
	);
});

test("package.json pack rules cover render_dergipark.py and exclude dev-only extension READMEs", () => {
	const rendererPath = resolve(appRoot, "extensions", "docx-export", "plugins", "dergipark", "render_dergipark.py");
	assert.equal(existsSync(rendererPath), true, "render_dergipark.py must exist");

	const pkg = JSON.parse(readFileSync(resolve(appRoot, "package.json"), "utf8")) as { files?: string[] };
	const files = pkg.files ?? [];
	assert.ok(files.includes("extensions/"), "package.json files must include extensions/");
	assert.ok(files.includes("!extensions/**/AGENTS.md"), "package.json files must exclude !extensions/**/AGENTS.md");
	assert.ok(files.includes("!extensions/**/README.md"), "package.json files must exclude !extensions/**/README.md");
});

function stripDtsComments(text: string): string {
	return text
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/^[ \t]*\/\/.*$/gm, "")
		.replace(/([ \t])\/\/[^\n]*$/gm, "$1");
}

function resolveDtsTarget(fromDeclPath: string, specifier: string): string | null {
	if (!specifier.startsWith(".")) return null;
	const base = resolve(dirname(fromDeclPath), specifier);
	const candidates = [
		base.replace(/\.mjs$/i, ".d.mts"),
		base.replace(/\.js$/i, ".d.ts"),
		base.endsWith(".d.mts") ? base : `${base}.d.mts`,
		base.endsWith(".d.ts") ? base : `${base}.d.ts`,
		base,
	];
	for (const candidate of candidates) {
		if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
	}
	return null;
}

function parseDtsValueExports(declPath: string, visited = new Set<string>()): Set<string> {
	const abs = resolve(declPath);
	if (visited.has(abs) || !existsSync(abs)) return new Set();
	visited.add(abs);
	const text = stripDtsComments(readFileSync(abs, "utf8"));
	const names = new Set<string>();

	const declRe =
		/^[ \t]*export\s+(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function|const|let|var|class|enum|namespace)\s+([A-Za-z_$][\w$]*)/gm;
	for (const match of text.matchAll(declRe)) names.add(match[1]);

	if (/^[ \t]*export\s+(?:declare\s+)?default\b/m.test(text)) names.add("default");

	const braceRe = /^[ \t]*export\s+(?!type\s*\{)\{([^}]*)\}(?:\s*from\s*["']([^"']+)["'])?/gm;
	for (const match of text.matchAll(braceRe)) {
		for (const rawItem of match[1].split(",")) {
			const item = rawItem.trim();
			if (!item || /^type\s+/.test(item)) continue;
			const asMatch = item.match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/);
			const exported = asMatch ? asMatch[2] : item.match(/^([A-Za-z_$][\w$]*)/)?.[1];
			if (exported) names.add(exported);
		}
	}

	const starAsRe = /^[ \t]*export\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s*["']([^"']+)["']/gm;
	for (const match of text.matchAll(starAsRe)) names.add(match[1]);

	const starRe = /^[ \t]*export\s+\*\s+from\s*["']([^"']+)["']/gm;
	for (const match of text.matchAll(starRe)) {
		const target = resolveDtsTarget(abs, match[1]);
		if (!target) continue;
		for (const name of parseDtsValueExports(target, visited)) {
			if (name !== "default") names.add(name);
		}
	}

	return names;
}

test("every scripts/lib/**/*.mjs has a matching sibling .d.mts file declaring all runtime exports", async () => {
	const libMjs = walkFiles(resolve(appRoot, "scripts", "lib")).filter((file) => file.endsWith(".mjs")).sort();
	assert.ok(libMjs.length > 0, "expected scripts/lib/**/*.mjs modules");
	const missingFiles: string[] = [];
	const missingExports: string[] = [];

	for (const mjsPath of libMjs) {
		const dmtsPath = `${mjsPath.slice(0, -4)}.d.mts`;
		const relMjs = relative(appRoot, mjsPath).replaceAll("\\", "/");
		if (!existsSync(dmtsPath)) {
			missingFiles.push(relMjs);
			continue;
		}
		const mod = (await import(pathToFileURL(mjsPath).href)) as Record<string, unknown>;
		const runtimeNames = Object.keys(mod).sort();
		const declaredNames = parseDtsValueExports(dmtsPath);
		const undeclared = runtimeNames.filter((name) => !declaredNames.has(name));
		if (undeclared.length > 0) {
			missingExports.push(`${relMjs.slice(0, -4)}.d.mts: ${undeclared.join(", ")}`);
		}
	}

	assert.deepEqual(missingFiles, [], `missing sibling .d.mts declarations: ${missingFiles.join(", ")}`);
	assert.deepEqual(missingExports, [], `undeclared runtime exports in .d.mts:\n${missingExports.join("\n")}`);
});

test("research slug, provenance path, and workspace containment contracts hold", () => {
	const slug = normalizeResearchSlug("Türkiye için Büyük Dil Modelleri üzerine Kapsamlı Karşılaştırma Analizi");
	assert.match(slug, /^[a-z0-9]+(?:-[a-z0-9]+){0,4}$/, `expected lowercase ASCII <=5-word slug, got "${slug}"`);
	assert.ok(slug.length <= 80, `slug exceeded 80 chars: ${slug.length}`);

	const workspace = mkdtempSync(join(tmpdir(), "katip-contract-"));
	try {
		const paths = runPaths(workspace, slug);
		const genericNames = new Set(["research.md", "draft.md", "brief.md", "summary.md"]);
		assert.equal(genericNames.has(basename(paths.finalPath)), false, "final report must not use a generic filename");
		assert.equal(basename(paths.finalPath), `${slug}.md`);
		assert.equal(basename(paths.provenancePath), `${slug}.provenance.md`);
		assert.ok(paths.plansDirectory.replaceAll("\\", "/").endsWith("/outputs/.plans"));

		assert.throws(
			() => resolveWorkspacePath({ workspaceRoot: workspace, target: "../outside.md" }),
			(err: unknown) => err instanceof Error && (err as { code?: string }).code === "E_WORKSPACE_ESCAPE",
		);
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});

test("isolate-tmpdir defaults PI_OFFLINE=1 and PI_TELEMETRY=0 and architecture:check exits 0", () => {
	assert.equal(process.env.PI_OFFLINE, "1", "test preload should default PI_OFFLINE=1");
	assert.equal(process.env.PI_TELEMETRY, "0", "test preload should default PI_TELEMETRY=0");

	const result = spawnSync(process.execPath, [resolve(appRoot, "scripts", "check-architecture.mjs")], {
		cwd: appRoot,
		encoding: "utf8",
	});
	assert.equal(result.status, 0, `check-architecture.mjs failed:\n${result.stdout}\n${result.stderr}`);
});
