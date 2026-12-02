import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { extensionCommandSpecs, readPromptSpecs } from "../metadata/commands.mjs";
import { parseKatipArgs } from "../src/cli-args.js";
import { main } from "../src/cli.js";
import { isFullHelpRequested, printHelp } from "../src/commands/help.js";

const APP_ROOT = resolve(import.meta.dirname, "..");

async function captureConsole<T>(run: () => Promise<T> | T): Promise<{ result: T; stdout: string; stderr: string }> {
	let stdout = "";
	let stderr = "";
	const origOut = process.stdout.write.bind(process.stdout);
	const origErr = process.stderr.write.bind(process.stderr);
	process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
		if (typeof chunk !== "string") return (origOut as (...a: unknown[]) => boolean)(chunk, ...rest);
		stdout += chunk;
		return true;
	}) as typeof process.stdout.write;
	process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
		if (typeof chunk !== "string") return (origErr as (...a: unknown[]) => boolean)(chunk, ...rest);
		stderr += chunk;
		return true;
	}) as typeof process.stderr.write;
	try {
		const result = await run();
		return { result, stdout, stderr };
	} finally {
		process.stdout.write = origOut;
		process.stderr.write = origErr;
	}
}

async function runCliMain(args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
	const homeDir = mkdtempSync(join(tmpdir(), "katip-help-tiered-"));
	const origArgv = process.argv;
	const origExitCode = process.exitCode;
	const origKatipHome = process.env.KATIP_HOME;
	process.argv = [origArgv[0] ?? "node", origArgv[1] ?? "katip", ...args];
	process.exitCode = 0;
	process.env.KATIP_HOME = homeDir;
	try {
		const { stdout, stderr } = await captureConsole(() => main());
		return { exitCode: Number(process.exitCode ?? 0), stdout, stderr };
	} finally {
		process.argv = origArgv;
		process.exitCode = origExitCode;
		if (origKatipHome === undefined) delete process.env.KATIP_HOME;
		else process.env.KATIP_HOME = origKatipHome;
		rmSync(homeDir, { recursive: true, force: true });
	}
}

test("parseKatipArgs accepts --tumu and --gelismis with yardim and --help", () => {
	const yardimTumu = parseKatipArgs(["yardim", "--tumu"]);
	assert.equal(yardimTumu.values.tumu, true);
	assert.deepEqual(yardimTumu.positionals, ["yardim"]);

	const yardimGelismis = parseKatipArgs(["yardim", "--gelismis"]);
	assert.equal(yardimGelismis.values.gelismis, true);
	assert.deepEqual(yardimGelismis.positionals, ["yardim"]);

	const helpTumu = parseKatipArgs(["--help", "--tumu"]);
	assert.equal(helpTumu.values.help, true);
	assert.equal(helpTumu.values.tumu, true);

	assert.equal(isFullHelpRequested({}, []), false);
	assert.equal(isFullHelpRequested({ tumu: true }, []), true);
	assert.equal(isFullHelpRequested({ gelismis: true }, []), true);
	assert.equal(isFullHelpRequested({}, ["tumu"]), true);
	assert.equal(isFullHelpRequested({}, ["gelismis"]), true);
});

test("default printHelp prints concise academic help with pointer to katip yardim --tumu", async () => {
	const { stdout } = await captureConsole(() => printHelp(APP_ROOT, { showAll: false }));

	const expectedEntries = [
		"katip",
		"katip kurulum",
		"katip durum",
		"katip tani",
		"katip model sec",
		"katip arastir",
		"katip literatur",
		"katip derinarastir",
		"katip ozetle",
		"katip karsilastir",
		"katip oneri",
		"katip tez",
		"katip taslak",
		"katip incele",
		"katip docx uret",
		"katip kaynak",
		"katip --devam <slug>",
		"Tüm komutlar, uzman akışları, alphaXiv ve dahili motor seçenekleri için: katip yardim --tumu",
	];
	for (const entry of expectedEntries) {
		assert.ok(stdout.includes(entry), `varsayılan yardımda eksik: ${entry}`);
	}

	assert.equal(stdout.includes("katip alpha login"), false, "varsayılan yardım alphaXiv ayrıntılarını göstermemeli");
	assert.equal(stdout.includes("katip arastirma asama"), false, "varsayılan yardım dahili motor kapılarını göstermemeli");
	assert.equal(stdout.includes("--no-themes"), false, "varsayılan yardım tüm bayrakları dökmemeli");

	const commandLines = stdout.split(/\r?\n/).filter((line) => /^\s{2}katip\b/.test(line));
	assert.ok(commandLines.length >= 14 && commandLines.length <= 18, `beklenen 14-18 komut satırı, gelen: ${commandLines.length}`);
});

test("full printHelp and CLI triggers include categorized sections, katip gunluk, arastirma, and legacyFlags", async () => {
	const topLevelPrompts = readPromptSpecs(APP_ROOT).filter((spec) => spec.topLevelCli);
	assert.ok(topLevelPrompts.some((spec) => spec.name === "gunluk"), "gunluk topLevelCli prompt olarak bulunmalı");

	for (const args of [
		["yardim", "--tumu"],
		["yardim", "--gelismis"],
		["yardim", "tumu"],
		["yardim", "gelismis"],
		["--help", "--tumu"],
	]) {
		const res = await runCliMain(args);
		assert.equal(res.exitCode, 0, `${args.join(" ")} stderr: ${res.stderr}`);
		assert.ok(res.stdout.includes("katip gunluk"), `${args.join(" ")} içinde katip gunluk eksik`);
		assert.ok(res.stdout.includes("katip arastirma liste"), `${args.join(" ")} içinde katip arastirma liste eksik`);
		assert.ok(res.stdout.includes("katip arastirma teslim"), `${args.join(" ")} içinde katip arastirma teslim eksik`);
		assert.ok(res.stdout.includes("katip alpha login"), `${args.join(" ")} içinde katip alpha login eksik`);
		assert.ok(res.stdout.includes("--no-themes"), `${args.join(" ")} içinde legacyFlags eksik`);
		for (const prompt of topLevelPrompts) {
			assert.ok(res.stdout.includes(`katip ${prompt.name}`), `${args.join(" ")} içinde katip ${prompt.name} eksik`);
		}
	}

	const compactRes = await runCliMain(["yardim"]);
	assert.equal(compactRes.exitCode, 0, compactRes.stderr);
	assert.ok(compactRes.stdout.includes("katip yardim --tumu"));
	assert.equal(compactRes.stdout.includes("katip arastirma asama"), false);
});

test("metadata/commands.mjs keeps kaynak, docx, docx-ayar, and arastirma extension specs synchronized", () => {
	const kaynak = extensionCommandSpecs.find((spec) => spec.name === "kaynak");
	assert.ok(kaynak, "kaynak extensionCommandSpecs içinde olmalı");
	assert.equal(kaynak.section, "Kaynak ve Tez Yönetimi");
	assert.equal(kaynak.args, "<liste|ice-aktar|coz|dogrula> ...");
	assert.equal(kaynak.publicDocs, true);

	const docx = extensionCommandSpecs.find((spec) => spec.name === "docx");
	assert.ok(docx?.args.startsWith("<slug|ayar>"), "docx args <slug|ayar> ile başlamalı");
	assert.match(docx?.description ?? "", /\bayar\b/u);

	const docxAyar = extensionCommandSpecs.find((spec) => spec.name === "docx-ayar");
	assert.equal(docxAyar?.publicDocs, true);
	assert.match(docxAyar?.description ?? "", /\/docx ayar/u);

	const arastirma = extensionCommandSpecs.find((spec) => spec.name === "arastirma");
	assert.equal(arastirma?.args, "[panel] | <liste|durum|kontrol|kanal_durum> [slug]");
	assert.doesNotMatch(arastirma?.args ?? "", /\b(kanit|asama|teslim|revize)\b/u);
});
