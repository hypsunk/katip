import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import test from "node:test";

import { cliCommandSections, legacyFlags } from "../metadata/commands.mjs";
import { buildPiEnv } from "../src/pi/runtime.js";

const appRoot = process.cwd();

function walkFiles(dir: string): string[] {
	const results: string[] = [];
	if (!existsSync(dir)) return results;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			results.push(...walkFiles(full));
		} else {
			results.push(full);
		}
	}
	return results;
}

function runNpmPackDryRun(): {
	filename?: string;
	files: Array<{ path: string; size: number }>;
	entryCount?: number;
	totalFiles?: number;
} {
	const result = process.platform === "win32"
		? spawnSync("cmd.exe", ["/d", "/s", "/c", "npm pack --dry-run --ignore-scripts --json"], {
			cwd: appRoot,
			encoding: "utf8",
		})
		: spawnSync("npm", ["pack", "--dry-run", "--ignore-scripts", "--json"], {
			cwd: appRoot,
			encoding: "utf8",
		});
	assert.equal(result.status, 0, `npm pack --dry-run failed:\n${result.stdout}\n${result.stderr}`);
	const stdout = result.stdout.trim();
	let parsed: unknown;
	for (let index = stdout.length - 1; index >= 0; index -= 1) {
		if (stdout[index] !== "[" && stdout[index] !== "{") continue;
		try {
			parsed = JSON.parse(stdout.slice(index).trim());
			break;
		} catch {
			continue;
		}
	}
	type PackEntry = {
		name?: string;
		filename?: string;
		files: Array<{ path: string; size: number }>;
		entryCount?: number;
		totalFiles?: number;
	};
	const entries: PackEntry[] = Array.isArray(parsed)
		? (parsed as PackEntry[])
		: parsed && typeof parsed === "object" && Object.hasOwn(parsed, "files")
			? [parsed as PackEntry]
			: parsed && typeof parsed === "object"
				? (Object.values(parsed as Record<string, PackEntry>))
				: [];
	assert.equal(entries.length, 1, `expected single npm pack metadata entry, got ${entries.length}`);
	assert.ok(Array.isArray(entries[0].files), "expected npm pack metadata to include files array");
	return entries[0];
}

test("2.1 extensions/** contains zero ../../../src/ runtime imports", () => {
	const extFiles = walkFiles(resolve(appRoot, "extensions")).filter((file) => /\.(ts|mts|js|mjs)$/.test(file));
	assert.ok(extFiles.length > 0, "expected extension source files");
	const offenders: string[] = [];
	const srcImportPattern = /(?:from|import)\s*(?:\(\s*)?["'](?:\.\.\/)+src\//;
	for (const file of extFiles) {
		const text = readFileSync(file, "utf8");
		if (srcImportPattern.test(text)) {
			offenders.push(relative(appRoot, file).replaceAll("\\", "/"));
		}
	}
	assert.deepEqual(offenders, [], `extensions must import compiled dist/ instead of src/: ${offenders.join(", ")}`);
});

test("2.2 .gitignore and npm pack tarball exclude docxdeneme, pycache, .pyc, .omc/.omo/.senpi, src/, and nested AGENTS.md", () => {
	const pkg = JSON.parse(readFileSync(resolve(appRoot, "package.json"), "utf8")) as { version: string };
	const gitignoreLines = readFileSync(resolve(appRoot, ".gitignore"), "utf8")
		.split(/\r?\n/)
		.map((line) => line.trim());
	for (const required of ["docxdeneme/", "__pycache__/", "*.pyc", ".omc/", ".omo/", ".senpi/"]) {
		assert.ok(gitignoreLines.includes(required), `.gitignore must include ${required}`);
	}

	const packed = runNpmPackDryRun();
	assert.equal(packed.filename, `hypsunk-katip-${pkg.version}.tgz`);
	const paths = packed.files.map((file) => file.path.replaceAll("\\", "/"));

	assert.ok(paths.includes("README.md"), "tarball must ship README.md");
	assert.ok(paths.includes("REHBER-TR.md"), "tarball must ship REHBER-TR.md");
	assert.ok(paths.includes("LICENSE"), "tarball must ship LICENSE");
	assert.ok(paths.some((p) => p.startsWith("dist/")), "tarball must ship dist/");
	assert.ok(paths.some((p) => p.startsWith("extensions/")), "tarball must ship extensions/");
	assert.ok(paths.includes("AGENTS.md"), "tarball must keep root AGENTS.md");
	assert.ok(
		paths.includes("extensions/docx-export/plugins/dergipark/render_dergipark.py"),
		"tarball must ship DergiPark Python renderer script",
	);
	assert.deepEqual(
		paths.filter((p) => /^extensions\/.*\/README\.md$/i.test(p)),
		[],
		"tarball must not ship dev-only extensions/**/README.md files",
	);

	assert.deepEqual(paths.filter((p) => p.startsWith("src/")), [], "tarball must not include src/");
	assert.deepEqual(paths.filter((p) => p.startsWith("docxdeneme/")), [], "tarball must not include docxdeneme/");
	assert.deepEqual(paths.filter((p) => p.includes("__pycache__")), [], "tarball must not include __pycache__");
	assert.deepEqual(paths.filter((p) => p.toLowerCase().endsWith(".pyc")), [], "tarball must not include .pyc files");
	assert.deepEqual(
		paths.filter((p) => /(^|\/)\.(omc|omo|senpi)(\/|$)/.test(p)),
		[],
		"tarball must not include .omc/, .omo/, or .senpi/",
	);
	assert.deepEqual(
		paths.filter((p) => p !== "AGENTS.md" && /(^|\/)AGENTS\.md$/.test(p)),
		[],
		"tarball must not include nested **/AGENTS.md files",
	);
	assert.equal(paths.includes("assets/banner.jpg"), false, "tarball must exclude GitHub-only assets/banner.jpg");
	assert.deepEqual(
		paths.filter((p) => p.startsWith("assets/screenshots/")),
		[],
		"tarball must not include assets/screenshots/**",
	);
});

test("2.3 install-skills scripts and tests do not require deleted CONTRIBUTING.md", () => {
	const sh = readFileSync(resolve(appRoot, "scripts", "install", "install-skills.sh"), "utf8");
	const ps1 = readFileSync(resolve(appRoot, "scripts", "install", "install-skills.ps1"), "utf8");
	const testSource = readFileSync(resolve(appRoot, "tests", "install-skills.test.ts"), "utf8");

	assert.doesNotMatch(sh, /CONTRIBUTING\.md/);
	assert.doesNotMatch(ps1, /CONTRIBUTING\.md/);
	assert.match(testSource, /without CONTRIBUTING\.md/i);
	assert.match(testSource, /install-skills\.sh/);
	assert.match(testSource, /install-skills\.ps1/);
});

test("3 & 4 docs, metadata/commands.mjs, AGENTS.md, and commands.json are consistent", () => {
	const continueFlag = legacyFlags.find((flag) => flag.usage.includes("--continue"));
	assert.ok(continueFlag, "--continue flag should exist in metadata/commands.mjs");
	assert.doesNotMatch(continueFlag.description, /etkileşimli açılışta varsayılan/i);

	const temel = cliCommandSections.find((section) => section.title === "Temel Komutlar");
	const kurulum = temel?.commands.find((cmd) => cmd.usage === "katip kurulum");
	assert.ok(kurulum, "katip kurulum entry should exist in metadata/commands.mjs");
	assert.match(kurulum.description, /altı bölümlü|yedi bölümlü/i);
	assert.match(kurulum.description, /DOCX dışa aktarma/i);

	const commandsMjsRaw = readFileSync(resolve(appRoot, "metadata", "commands.mjs"), "utf8");
	assert.doesNotMatch(commandsMjsRaw, /pi-btw/i);

	const rehber = readFileSync(resolve(appRoot, "REHBER-TR.md"), "utf8");
	assert.match(rehber, /altı bölümlü|yedi bölümlü/i);
	assert.doesNotMatch(rehber, /beş bölümlü/i);

	for (const readmeFile of ["README.md", "README.tr.md"]) {
		const readme = readFileSync(resolve(appRoot, readmeFile), "utf8");
		const kurulumRows = readme
			.split(/\r?\n/)
			.filter((line) => /^\|\s*`katip kurulum\b/.test(line.trim()));
		assert.equal(
			kurulumRows.length,
			1,
			`expected exactly 1 katip kurulum row in ${readmeFile}, found ${kurulumRows.length}`,
		);
		assert.match(readme, /docx-export/, `${readmeFile} must reference docx-export`);
	}

	const docxGuidePath = resolve(appRoot, "docs", "docx-disa-aktarma.md");
	if (existsSync(docxGuidePath)) {
		const docxGuide = readFileSync(docxGuidePath, "utf8");
		if (docxGuide.includes("## ")) {
			assert.match(docxGuide, /--rapor\b/);
			assert.match(docxGuide, /Yalnızca `dergipark` Eklentisi/i);
			assert.match(docxGuide, /`yok-tez` eklent(?:isi|ileri)[\s\S]*Python[^\n]*gerektirmez/i);
		}
	}

	const rootAgents = readFileSync(resolve(appRoot, "AGENTS.md"), "utf8");
	assert.doesNotMatch(rootAgents, /13 istem iş akışı/);

	const researchToolsAgentsPath = resolve(appRoot, "extensions", "research-tools", "AGENTS.md");
	if (existsSync(researchToolsAgentsPath)) {
		const researchToolsAgents = readFileSync(researchToolsAgentsPath, "utf8");
		assert.doesNotMatch(researchToolsAgents, /channel-panel\.test\.ts/);
	}

	const commandsJson = readFileSync(resolve(appRoot, ".katip", "config", "commands.json"), "utf8");
	assert.doesNotMatch(commandsJson, /skill:ponytail/i);
	assert.doesNotMatch(commandsJson, /skill:reverse-engineer-anything/i);
	assert.doesNotMatch(commandsJson, /pi-btw/i);
});

test("5 cleanups removed approved dead artifacts/exports and preserved protected workspace directories", async () => {
	for (const removedPath of [
		"CLAUDE.md",
		"tests/e2e",
		"tests/release-notes.test.ts",
		"scripts/extract-release-notes.mjs",
		"scripts/lib/release-notes.mjs",
		"scripts/lib/release-notes.d.mts",
		"extensions/docx-export/plugins/dergipark/__pycache__",
		"extensions/research-tools/.omc",
	]) {
		assert.equal(existsSync(resolve(appRoot, removedPath)), false, `${removedPath} should be deleted`);
	}
	const gitattributes = readFileSync(resolve(appRoot, ".gitattributes"), "utf8");
	assert.doesNotMatch(gitattributes, /pi-web-access-0\.28\.0/i);
	assert.match(gitattributes, /eol=lf/);
	assert.equal(existsSync(resolve(appRoot, ".npmignore")), true, ".npmignore must exist to exclude nested AGENTS.md across all npm versions");

	const notesEntries = readdirSync(resolve(appRoot, "notes"));
	assert.deepEqual(
		notesEntries.filter((name) => /^arama-.*\.md$/i.test(name)),
		[],
		"notes/arama-*.md stale notes should be removed",
	);
	assert.equal(existsSync(resolve(appRoot, "scripts", "lib", "research", "render-auxiliary-extra.d.mts")), true);

	// Verify all 10 dead exports are gone (both runtime exports & source/declaration files)
	const logoMod = await import("../logo.mjs");
	assert.equal("KATIP_ASCII_LOGO_TEXT" in logoMod, false);
	assert.equal("KATIP_LOGO_HTML" in logoMod, false);
	const logoDts = readFileSync(resolve(appRoot, "logo.d.mts"), "utf8");
	assert.doesNotMatch(logoDts, /\bKATIP_ASCII_LOGO_TEXT\b|\bKATIP_LOGO_HTML\b/);

	assert.doesNotMatch(readFileSync(resolve(appRoot, "src", "system", "executables.ts"), "utf8"), /\bexport\b[^\n]*\bgetPathWithCurrentNode\b/);
	assert.doesNotMatch(
		readFileSync(resolve(appRoot, "extensions", "research-tools", "databases", "science-database-openalex.ts"), "utf8"),
		/\bexport\b[^\n]*\bisOpenAlexScienceDatabaseSource\b/,
	);
	assert.doesNotMatch(
		readFileSync(resolve(appRoot, "extensions", "research-tools", "engine", "research-run.ts"), "utf8"),
		/\bexport\b[^\n]*\brefreshBinding\b/,
	);
	assert.doesNotMatch(
		readFileSync(resolve(appRoot, "extensions", "research-tools", "ui", "statusline.ts"), "utf8"),
		/\bexport\b[^\n]*\bsetStatusLineEmbedded\b/,
	);

	const evidenceMod = await import("../scripts/lib/research/evidence.mjs");
	for (const symbol of [
		"EVIDENCE_PROPOSAL_SUFFIX",
		"EVIDENCE_VALIDATED_SUFFIX",
		"EVIDENCE_REPORT_SUFFIX",
		"EVIDENCE_ASSESSMENT_RECORD_SCHEMA",
	]) {
		assert.equal(symbol in evidenceMod, false, `dead export ${symbol} must be removed from evidence.mjs`);
	}

	// Safety guards: local workspace directories explicitly marked DO-NOT-DELETE
	assert.equal(existsSync(resolve(appRoot, "LICENSE")), true);
	assert.equal(existsSync(resolve(appRoot, "notes", ".gitkeep")), true);
	assert.equal(existsSync(resolve(appRoot, "outputs", ".gitkeep")), true);
	if (!process.env.CI) {
		for (const protectedDir of [".omc", ".omo", ".senpi", "docxdeneme", "outputs/.research"]) {
			const full = resolve(appRoot, protectedDir);
			assert.equal(existsSync(full) && statSync(full).isDirectory(), true, `${protectedDir}/ must NOT be deleted`);
		}
	}
});

test("6.1, 6.2, 6.3 package.json dependencies, telemetry removal, PI_TELEMETRY=0, and dev/start scripts", () => {
	const pkg = JSON.parse(readFileSync(resolve(appRoot, "package.json"), "utf8")) as {
		scripts: Record<string, string>;
		dependencies?: Record<string, string>;
		peerDependencies?: Record<string, string>;
		devDependencies?: Record<string, string>;
		optionalDependencies?: Record<string, string>;
	};

	const forbiddenDeps = [
		"@earendil-works/pi-codemode",
		"@earendil-works/pi-mcp",
		"@earendil-works/pi-telemetry",
		"posthog-node",
		"pi-btw",
	];
	for (const section of [pkg.dependencies, pkg.peerDependencies, pkg.devDependencies, pkg.optionalDependencies]) {
		for (const dep of forbiddenDeps) {
			assert.equal(section?.[dep], undefined, `removed dependency ${dep} must not appear in package.json`);
		}
	}

	assert.ok(pkg.dependencies?.undici, "undici must remain in dependencies");
	assert.ok(pkg.dependencies?.["@companion-ai/alpha-hub"], "@companion-ai/alpha-hub must remain in dependencies");

	assert.equal(existsSync(resolve(appRoot, "src", "telemetry", "posthog.ts")), false);
	assert.equal(existsSync(resolve(appRoot, "extensions", "research-tools", "ui", "telemetry.ts")), false);

	const piEnv = buildPiEnv({
		appRoot,
		workingDir: appRoot,
		sessionDir: resolve(appRoot, ".katip", "sessions"),
		katipAgentDir: resolve(appRoot, ".katip"),
		katipVersion: "0.6.4",
	});
	assert.equal(piEnv.PI_TELEMETRY, "0", "PI_TELEMETRY=0 must remain enforced");

	assert.ok(pkg.scripts.dev && pkg.scripts.start, "both dev and start scripts must exist");
	assert.notEqual(pkg.scripts.dev, pkg.scripts.start, "dev and start scripts must be distinct");
});

test("7 GitHub & public npm publish readiness (identity, handle migration, privacy, CI, README links)", () => {
	const pkg = JSON.parse(readFileSync(resolve(appRoot, "package.json"), "utf8")) as {
		name?: string;
		private?: boolean;
		publishConfig?: { access?: string };
		repository?: { url?: string };
		author?: string;
	};
	assert.equal(pkg.name, "@hypsunk/katip");
	assert.notEqual(pkg.private, true);
	assert.equal(pkg.publishConfig?.access, "public");
	assert.equal(pkg.repository?.url, "git+https://github.com/hypsunk/katip.git");
	assert.equal(pkg.author, "hypsunk");

	// Build patterns dynamically so this test file itself never contains legacy/personal literals.
	const legacyHandlePattern = new RegExp(["xnn", "nc"].join(""), "i");
	const personalUser = ["ozi", "_t"].join("");
	const personalPathPattern = new RegExp(`C:\\\\Users\\\\${personalUser}|\\b${personalUser}\\b`, "i");

	const skippedDirs = new Set([
		"node_modules",
		"dist",
		".git",
		".tools",
		".agents",
		"graphify-out",
		"docxdeneme",
		".omc",
		".omo",
		".omx",
		".senpi",
		".tmp",
		"outputs",
		"papers",
		"notes",
		"experiments",
		"coverage",
	]);
	const skippedRelDirs = new Set([".katip/sessions", ".katip/cache", ".katip/git"]);
	const skippedFiles = new Set(["package-lock.json", "CHANGELOG.md", ".env"]);
	const binaryExtPattern = /\.(png|jpe?g|gif|ico|pdf|docx|zip|tgz|woff2?|ttf|eot|exe|dll|pyd|pyc|sqlite|db)$/i;

	const legacyHandleOffenders: string[] = [];
	function scanForLegacyHandle(dir: string): void {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			const rel = relative(appRoot, full).replaceAll("\\", "/");
			if (skippedDirs.has(entry.name) || skippedRelDirs.has(rel)) continue;
			if (entry.isDirectory()) {
				scanForLegacyHandle(full);
				continue;
			}
			if (!entry.isFile()) continue;
			if (skippedFiles.has(entry.name) || binaryExtPattern.test(entry.name)) continue;
			if (statSync(full).size > 2_000_000) continue;
			const content = readFileSync(full, "utf8");
			if (legacyHandlePattern.test(content)) {
				legacyHandleOffenders.push(rel);
			}
		}
	}
	scanForLegacyHandle(appRoot);
	assert.deepEqual(
		legacyHandleOffenders,
		[],
		`legacy handle occurrences found in repo files: ${legacyHandleOffenders.join(", ")}`,
	);

	// Verify zero personal local path leaks across required docs and all present AGENTS.md files.
	const existingNestedAgents: string[] = [];
	function findAgentsFiles(dir: string): void {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			const rel = relative(appRoot, full).replaceAll("\\", "/");
			if (skippedDirs.has(entry.name) || skippedRelDirs.has(rel)) continue;
			if (entry.isDirectory()) {
				findAgentsFiles(full);
				continue;
			}
			if (!entry.isFile()) continue;
			if (entry.name === "AGENTS.md" && rel !== "AGENTS.md") {
				existingNestedAgents.push(rel);
			}
		}
	}
	findAgentsFiles(appRoot);
	const docFilesToCheck = [
		"README.md",
		"README.tr.md",
		"REHBER-TR.md",
		"RELEASES.md",
		"AGENTS.md",
		...existingNestedAgents.sort(),
		...walkFiles(resolve(appRoot, "docs")).map((file) => relative(appRoot, file).replaceAll("\\", "/")),
	];
	const personalPathOffenders: string[] = [];
	for (const relPath of docFilesToCheck) {
		const fullPath = resolve(appRoot, relPath);
		assert.equal(existsSync(fullPath), true, `expected doc/AGENTS file to exist: ${relPath}`);
		const text = readFileSync(fullPath, "utf8");
		if (personalPathPattern.test(text)) {
			personalPathOffenders.push(relPath);
		}
	}
	assert.deepEqual(
		personalPathOffenders,
		[],
		`personal local path leak found in docs/AGENTS.md: ${personalPathOffenders.join(", ")}`,
	);

	// Verify CI workflow builds dist/ before typecheck and references @hypsunk/katip + hypsunk/katip.
	const e2eYml = readFileSync(resolve(appRoot, ".github", "workflows", "e2e.yml"), "utf8");
	const buildIdx = e2eYml.indexOf("npm run build");
	const typecheckIdx = e2eYml.indexOf("npm run typecheck");
	assert.ok(buildIdx >= 0, ".github/workflows/e2e.yml must run npm run build");
	assert.ok(typecheckIdx >= 0, ".github/workflows/e2e.yml must run npm run typecheck");
	assert.ok(buildIdx < typecheckIdx, ".github/workflows/e2e.yml must run npm run build BEFORE npm run typecheck");
	assert.match(e2eYml, /@hypsunk\/katip/);
	assert.match(e2eYml, /hypsunk\/katip/);

	// Verify README.md (English default) and README.tr.md (Turkish) metadata, disk-matched skill count (15), and 0 broken relative Markdown links.
	const diskSkillCount = readdirSync(resolve(appRoot, "skills"), { withFileTypes: true }).filter((e) =>
		e.isDirectory(),
	).length;
	assert.equal(diskSkillCount, 15, `expected 15 skills on disk under skills/, found ${diskSkillCount}`);

	const readmeSpecs: Array<{ file: string; skillPattern: RegExp }> = [
		{ file: "README.md", skillPattern: new RegExp(`\\b${diskSkillCount}\\s+skills?\\b`, "i") },
		{ file: "README.tr.md", skillPattern: new RegExp(`\\b${diskSkillCount}\\s+beceri\\b`, "i") },
	];
	const mdLinkPattern = /\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g;
	for (const { file, skillPattern } of readmeSpecs) {
		const content = readFileSync(resolve(appRoot, file), "utf8");
		assert.match(content, /@hypsunk\/katip/, `${file} must mention @hypsunk/katip`);
		assert.match(content, /https:\/\/github\.com\/hypsunk\/katip/, `${file} must mention repo URL`);
		assert.match(content, skillPattern, `${file} must mention ${diskSkillCount} skills matching ${skillPattern}`);

		const brokenLinks: string[] = [];
		for (const match of content.matchAll(mdLinkPattern)) {
			const rawTarget = match[1];
			if (/^(https?:|mailto:|#)/i.test(rawTarget)) continue;
			const cleanTarget = rawTarget.split(/[?#]/)[0];
			if (!cleanTarget) continue;
			if (!existsSync(resolve(appRoot, cleanTarget))) {
				brokenLinks.push(rawTarget);
			}
		}
		assert.deepEqual(brokenLinks, [], `${file} has broken relative Markdown links: ${brokenLinks.join(", ")}`);
	}
});
