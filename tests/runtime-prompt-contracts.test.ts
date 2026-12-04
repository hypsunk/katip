import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { parseFrontmatter } from "@earendil-works/pi-coding-agent";

import { EXTENDED_SCIENCE_DATABASE_SOURCE_IDS } from "../extensions/research-tools/databases/science-database-dispatch.js";
import { livePackageToolGroups, readPromptSpecs } from "../metadata/commands.mjs";
import {
	CHANNEL_STATUSES,
	EXTENDED_RESEARCH_CHANNELS,
	RESEARCH_CHANNELS,
	TOPIC_CHANNELS,
} from "../scripts/lib/research/coverage.mjs";
import { SCRAPE_EXTENDED_DISCOVERY_CHANNELS } from "../scripts/lib/research/render-scrape.mjs";

const ROOT = resolve(import.meta.dirname, "..");

function walkTsFiles(dir: string): string[] {
	const out: string[] = [];
	if (!existsSync(dir)) return out;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...walkTsFiles(full));
		else if (entry.name.endsWith(".ts")) out.push(full);
	}
	return out;
}

function listRuntimeFiles(): {
	systemFile: string;
	agentFiles: string[];
	skillFiles: string[];
	promptFiles: string[];
	all: string[];
} {
	const systemFile = ".katip/SYSTEM.md";
	const agentFiles = readdirSync(join(ROOT, ".katip", "agents"))
		.filter((name) => name.endsWith(".md"))
		.sort()
		.map((name) => `.katip/agents/${name}`);
	const skillFiles = readdirSync(join(ROOT, "skills"), { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => `skills/${entry.name}/SKILL.md`)
		.sort();
	const promptFiles = readdirSync(join(ROOT, "prompts"))
		.filter((name) => name.endsWith(".md"))
		.sort()
		.map((name) => `prompts/${name}`);
	return {
		systemFile,
		agentFiles,
		skillFiles,
		promptFiles,
		all: [systemFile, ...agentFiles, ...skillFiles, ...promptFiles],
	};
}

function parseAgentTools(rawTools: unknown): string[] {
	if (Array.isArray(rawTools)) return rawTools.map((t) => String(t).trim()).filter(Boolean);
	if (typeof rawTools === "string") return rawTools.split(",").map((t) => t.trim()).filter(Boolean);
	return [];
}

function collectKnownRuntimeTools(): Set<string> {
	const known = new Set<string>();

	// 1. Built-in Pi coding-agent tools present in installed package
	const piToolsDir = join(ROOT, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "core", "tools");
	for (const builtin of ["read", "write", "edit", "bash", "grep", "find", "ls", "powershell"]) {
		if (existsSync(join(piToolsDir, `${builtin}.js`))) known.add(builtin);
	}

	// 2. Bundled Pi package tools (metadata catalog + verified package files)
	for (const group of livePackageToolGroups) {
		for (const tool of group.tools) known.add(tool.name);
	}
	if (existsSync(join(ROOT, "node_modules", "pi-web-access", "source-check.ts"))) {
		known.add("source_check");
	}
	const docparserDir = join(ROOT, "node_modules", "pi-docparser", "extensions", "docparser");
	for (const file of walkTsFiles(docparserDir)) {
		const text = readFileSync(file, "utf8");
		for (const m of text.matchAll(/registerTool\s*\(\s*\{[\s\S]{0,160}?name:\s*["']([a-z0-9_:-]+)["']/gu)) {
			if (m[1]) known.add(m[1]);
		}
	}

	// 3. KATIP extension tools registered under extensions/**/*.ts
	for (const file of walkTsFiles(join(ROOT, "extensions"))) {
		const text = readFileSync(file, "utf8");
		for (const m of text.matchAll(/(?:pi\.registerTool|registerAccountTool)\s*\(\s*\{[\s\S]{0,160}?name:\s*["']([a-z0-9_:-]+)["']/gu)) {
			if (m[1]) known.add(m[1]);
		}
	}

	return known;
}

test("all 34 shipped runtime markdown files use pure LF endings and valid YAML frontmatter", () => {
	const { systemFile, agentFiles, skillFiles, promptFiles, all } = listRuntimeFiles();
	assert.equal(agentFiles.length, 3);
	assert.equal(skillFiles.length, 15);
	assert.equal(promptFiles.length, 15);
	assert.equal(all.length, 34);

	for (const rel of all) {
		const raw = readFileSync(join(ROOT, rel), "utf8");
		assert.ok(raw.length > 0, `${rel} must not be empty`);
		assert.equal(raw.includes("\r"), false, `${rel} must use LF-only line endings (no CR)`);
		assert.ok(raw.includes("\n"), `${rel} must contain LF newlines`);
	}

	// SYSTEM.md is loaded via --system-prompt and has no YAML frontmatter
	assert.equal(readFileSync(join(ROOT, systemFile), "utf8").startsWith("---\n"), false);

	// Subagents: valid frontmatter, matching name, non-empty description, tools, and aligned async: true
	for (const rel of agentFiles) {
		const raw = readFileSync(join(ROOT, rel), "utf8");
		const stem = rel.split("/").at(-1)!.replace(/\.md$/, "");
		const { frontmatter } = parseFrontmatter(raw);
		const fm = frontmatter as Record<string, unknown>;
		assert.equal(fm.name, stem, `${rel}: frontmatter name mismatch`);
		assert.equal(typeof fm.description, "string", `${rel}: description must be string`);
		assert.ok((fm.description as string).trim().length > 10, `${rel}: description too short`);
		assert.ok(parseAgentTools(fm.tools).length > 0, `${rel}: tools must be non-empty`);
		assert.equal(fm.async, true, `${rel}: bundled subagents must align on async: true`);
	}

	// Skills: valid frontmatter with name matching directory and non-empty description
	for (const rel of skillFiles) {
		const raw = readFileSync(join(ROOT, rel), "utf8");
		const dirName = rel.split("/")[1]!;
		const { frontmatter } = parseFrontmatter(raw);
		const fm = frontmatter as Record<string, unknown>;
		assert.equal(fm.name, dirName, `${rel}: frontmatter name must match directory '${dirName}'`);
		assert.equal(typeof fm.description, "string", `${rel}: description must be string`);
		assert.ok((fm.description as string).trim().length > 10, `${rel}: description too short`);
	}

	// Prompts: valid Pi frontmatter and exact parity with metadata/commands.mjs readPromptSpecs
	const specs = new Map(readPromptSpecs(ROOT).map((spec) => [spec.name, spec]));
	assert.equal(specs.size, promptFiles.length);
	for (const rel of promptFiles) {
		const raw = readFileSync(join(ROOT, rel), "utf8");
		const name = rel.split("/").at(-1)!.replace(/\.md$/, "");
		const { frontmatter } = parseFrontmatter(raw);
		const fm = frontmatter as Record<string, unknown>;
		assert.equal(typeof fm.description, "string", `${rel}: description must be string`);
		assert.ok((fm.description as string).trim().length > 10, `${rel}: description too short`);
		const rawArgs = Array.isArray(fm.args) ? `[${fm.args.map(String).join(", ")}]` : fm.args;
		assert.equal(typeof rawArgs, "string", `${rel}: args must parse to string or bracketed YAML token`);
		assert.equal(typeof fm.section, "string", `${rel}: section must be string`);
		assert.equal(fm.topLevelCli, true, `${rel}: topLevelCli must be true`);

		const spec = specs.get(name);
		assert.ok(spec, `readPromptSpecs missing ${name}`);
		assert.equal(spec.description, String(fm.description).trim(), `${rel}: readPromptSpecs description drift`);
		assert.equal(spec.args, String(rawArgs).trim(), `${rel}: readPromptSpecs args drift`);
		assert.equal(spec.section, String(fm.section).trim(), `${rel}: readPromptSpecs section drift`);
		assert.equal(spec.topLevelCli, true, `${rel}: readPromptSpecs topLevelCli drift`);
	}
});

test("every tool listed in .katip/agents/*.md maps to a real Pi built-in, bundled package, or KATIP extension tool", () => {
	const knownTools = collectKnownRuntimeTools();
	assert.ok(knownTools.has("read") && knownTools.has("katip_arastirma"), "expected baseline Pi + KATIP tools");

	const { agentFiles } = listRuntimeFiles();
	for (const rel of agentFiles) {
		const raw = readFileSync(join(ROOT, rel), "utf8");
		const { frontmatter } = parseFrontmatter(raw);
		const tools = parseAgentTools((frontmatter as Record<string, unknown>).tools);
		assert.equal(new Set(tools).size, tools.length, `${rel}: duplicate entry in tools list`);
		const unknown = tools.filter((name) => !knownTools.has(name));
		assert.deepEqual(unknown, [], `${rel}: unknown tool(s) in frontmatter: ${unknown.join(", ")}`);
	}
});

test("runtime markdown files and REHBER-TR.md stay in sync with live source, channel, status, and tool constants", () => {
	assert.deepEqual(
		[...EXTENDED_SCIENCE_DATABASE_SOURCE_IDS].sort(),
		[...EXTENDED_RESEARCH_CHANNELS].sort(),
		"science-database-dispatch and coverage.mjs extended channels must stay aligned",
	);

	const totalSources = RESEARCH_CHANNELS.length + EXTENDED_RESEARCH_CHANNELS.length;
	const topicChannels = TOPIC_CHANNELS.length;
	const scrapeDefaultChannels = SCRAPE_EXTENDED_DISCOVERY_CHANNELS.length;

	const { all } = listRuntimeFiles();
	const checkedDocs = [...all, "REHBER-TR.md"];

	for (const rel of checkedDocs) {
		const text = readFileSync(join(ROOT, rel), "utf8");

		for (const m of text.matchAll(/(?<!genişletilmiş\s)\b(\d+)\s+(?:kayıtlı\s+)?akademik\s+kayna[kğ]/giu)) {
			const claimed = Number(m[1]);
			assert.equal(
				claimed,
				totalSources,
				`${rel}: claims '${m[0]}', expected ${totalSources} (RESEARCH_CHANNELS + EXTENDED_RESEARCH_CHANNELS)`,
			);
		}
		for (const m of text.matchAll(/\bgenişletilmiş\s+(\d+)\s+akademik\s+kayna[kğ]/giu)) {
			const claimed = Number(m[1]);
			assert.equal(
				claimed,
				EXTENDED_RESEARCH_CHANNELS.length,
				`${rel}: claims '${m[0]}', expected ${EXTENDED_RESEARCH_CHANNELS.length} (EXTENDED_RESEARCH_CHANNELS)`,
			);
		}
		for (const m of text.matchAll(/\b(\d+)\s+kaynaklı\s+bilim/giu)) {
			const claimed = Number(m[1]);
			assert.equal(claimed, totalSources, `${rel}: claims '${m[0]}', expected ${totalSources}`);
		}
		for (const m of text.matchAll(/\b(\d+)\s+varsayılan\s+konu\s+kanal/giu)) {
			const claimed = Number(m[1]);
			assert.equal(claimed, topicChannels, `${rel}: claims '${m[0]}', expected ${topicChannels}`);
		}
		for (const m of text.matchAll(/\bvarsayılan\s+(\d+)\s+keşif\s+kanal/giu)) {
			const claimed = Number(m[1]);
			assert.equal(claimed, scrapeDefaultChannels, `${rel}: claims '${m[0]}', expected ${scrapeDefaultChannels}`);
		}
	}

	// Check inline "genişletilmiş N kaynak/kaynağı (...)" counts in derinarastir.md match enumerated names
	const derinarastir = readFileSync(join(ROOT, "prompts", "derinarastir.md"), "utf8");
	for (const m of derinarastir.matchAll(/genişletilmiş\s+(\d+)\s+kayna(?:ğı|k)\s*[[(]([^)\]]+)[\])]/gu)) {
		const declared = Number(m[1]);
		const items = [...m[2]!.matchAll(/`([a-z0-9_]+)`/gu)].map((x) => x[1]);
		assert.equal(items.length, declared, `prompts/derinarastir.md: declared ${declared} extended sources, listed ${items.length}: ${items.join(", ")}`);
	}

	// researcher.md channelCoverage.status enum matches live CHANNEL_STATUSES
	const researcher = readFileSync(join(ROOT, ".katip", "agents", "researcher.md"), "utf8");
	const expectedEnum = CHANNEL_STATUSES.join("|");
	assert.ok(
		researcher.includes(`\`${expectedEnum}\``),
		`.katip/agents/researcher.md must match live CHANNEL_STATUSES enum: ${expectedEnum}`,
	);

	// prompts/arastir.md lists "engineering" domainHint matching batch-discovery.ts
	const arastir = readFileSync(join(ROOT, "prompts", "arastir.md"), "utf8");
	assert.match(arastir, /"engineering"/u, 'prompts/arastir.md must include "engineering" domainHint');

	// skills/docx-export/SKILL.md reflects yok-varsayilan fallback for yok-tez when profile omitted
	const docxSkill = readFileSync(join(ROOT, "skills", "docx-export", "SKILL.md"), "utf8");
	const yokLine = docxSkill.split("\n").find((line) => line.includes("`katip_docx_yok_tez`")) ?? "";
	assert.match(yokLine, /yok-varsayilan/u, "skills/docx-export/SKILL.md must state yok-varsayilan default template for yok-tez");
	assert.doesNotMatch(yokLine, /\(varsayılan `kaeu`\)/u, "skills/docx-export/SKILL.md must not claim unconditional kaeu default for yok-tez");

	// REHBER-TR.md lists all registered katip_kaynak operations (incl. ekle)
	const rehber = readFileSync(join(ROOT, "REHBER-TR.md"), "utf8");
	const kaynakRow = rehber.split("\n").find((line) => line.includes("Birinci sınıf oturum araçları")) ?? "";
	for (const op of ["ice_aktar", "ekle", "liste", "coz", "dogrula"]) {
		assert.ok(kaynakRow.includes(`\`${op}\``), `REHBER-TR.md katip_kaynak row missing operation '${op}'`);
	}
});

test("metadata/commands.mjs readPromptSpecs parses LF, CRLF, and EOF-terminated frontmatter without CR leakage", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "katip-fm-crlf-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	mkdirSync(join(dir, "prompts"), { recursive: true });

	writeFileSync(
		join(dir, "prompts", "lf-cmd.md"),
		"---\ndescription: Türkçe açıklama\nargs: <konu>\nsection: Test Bölümü\ntopLevelCli: true\n---\nGövde\n",
		"utf8",
	);
	writeFileSync(
		join(dir, "prompts", "crlf-cmd.md"),
		"---\r\ndescription: Türkçe açıklama\r\nargs: <konu>\r\nsection: Test Bölümü\r\ntopLevelCli: true\r\n---\r\nGövde\r\n",
		"utf8",
	);
	writeFileSync(
		join(dir, "prompts", "crlf-eof.md"),
		"---\r\ndescription: Sonda satır sonu yok\r\nargs: [not]\r\nsection: Test Bölümü\r\ntopLevelCli: false\r\n---",
		"utf8",
	);

	const byName = new Map(readPromptSpecs(dir).map((spec) => [spec.name, spec]));
	assert.deepEqual(byName.get("crlf-cmd"), {
		...byName.get("lf-cmd")!,
		name: "crlf-cmd",
	});
	assert.deepEqual(byName.get("crlf-eof"), {
		name: "crlf-eof",
		description: "Sonda satır sonu yok",
		args: "[not]",
		section: "Test Bölümü",
		topLevelCli: false,
	});
	for (const spec of byName.values()) {
		assert.equal(spec.description.includes("\r"), false);
		assert.equal(spec.args.includes("\r"), false);
		assert.equal(spec.section.includes("\r"), false);
	}
});

test("KATIP Turkish language rule has a single canonical copy in SYSTEM.md (not copy-pasted across prompts/*.md)", () => {
	const { systemFile, agentFiles, skillFiles, promptFiles } = listRuntimeFiles();
	const systemMd = readFileSync(join(ROOT, systemFile), "utf8");
	assert.match(systemMd, /Kullanıcı açıkça başka bir dil istemedikçe[\s\S]*Türkçe yaz/u);

	// Subagent child sessions do not inherit parent --system-prompt (pi-subagents child-launch), so each agent retains its rule.
	for (const rel of agentFiles) {
		const raw = readFileSync(join(ROOT, rel), "utf8");
		assert.match(raw, /Türkçe yaz/u, `${rel}: child subagent must retain a Turkish language rule`);
	}

	// Prompts always run inside KATIP with SYSTEM.md loaded; forbid copy-pasted language boilerplate.
	for (const rel of promptFiles) {
		const raw = readFileSync(join(ROOT, rel), "utf8");
		assert.doesNotMatch(raw, /^KATIP dil kuralı:/mu, `${rel}: do not duplicate KATIP dil kuralı (canonical home is .katip/SYSTEM.md)`);
		assert.doesNotMatch(
			raw,
			/Kullanıcı açıkça başka bir dil istemedikçe/u,
			`${rel}: do not copy-paste SYSTEM.md language boilerplate into prompts`,
		);
	}

	// Skills may be installed standalone (install-skills.{sh,ps1} omits SYSTEM.md), so each carries a terse note (not verbatim multi-sentence boilerplate).
	for (const rel of skillFiles) {
		const raw = readFileSync(join(ROOT, rel), "utf8");
		assert.doesNotMatch(raw, /^## Doğrulama devri$/mu, `${rel}: do not duplicate verbose '## Doğrulama devri' block (canonical home is verifier.md)`);
		assert.doesNotMatch(
			raw,
			/Kullanıcı açıkça başka bir dil istemedikçe/u,
			`${rel}: use terse 1-line 'Dil:' note instead of verbatim boilerplate`,
		);
	}
});
