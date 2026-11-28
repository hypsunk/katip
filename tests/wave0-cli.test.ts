import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createRun } from "../scripts/lib/research/index.mjs";
import { resolveSubcommandPassthroughArgs } from "../src/cli-args.js";
import { main } from "../src/cli.js";
import { handleReferencesCommand, REFERENCES_USAGE } from "../src/commands/references.js";
import { RESEARCH_USAGE, runResearchCommand } from "../src/commands/research.js";
import { handleThesisCommand, THESIS_USAGE } from "../src/commands/thesis.js";

function makeWorkspace(): { workspace: string; cleanup: () => void } {
	const workspace = mkdtempSync(join(tmpdir(), "katip-wave0-cli-"));
	return { workspace, cleanup: () => rmSync(workspace, { recursive: true, force: true }) };
}

async function captureOutput<T>(run: () => Promise<T>): Promise<{ result: T; stdout: string; stderr: string }> {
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
	const origArgv = process.argv;
	const origExitCode = process.exitCode;
	process.argv = [origArgv[0] ?? "node", origArgv[1] ?? "katip", ...args];
	process.exitCode = 0;
	try {
		const { stdout, stderr } = await captureOutput(() => main());
		return { exitCode: Number(process.exitCode ?? 0), stdout, stderr };
	} finally {
		process.argv = origArgv;
		process.exitCode = origExitCode;
	}
}

test("arastirma passthrough: resolveSubcommandPassthroughArgs --docx ve --cwd bayraklarını ayırır", () => {
	assert.deepEqual(
		resolveSubcommandPassthroughArgs(["arastirma", "teslim", "demo", "--docx", "yok-tez", "--cwd", "/tmp"]),
		{
			command: "arastirma",
			subcommand: "teslim",
			args: ["demo", "--docx", "yok-tez"],
			cwd: "/tmp",
		},
	);

	assert.deepEqual(
		resolveSubcommandPassthroughArgs(["--cwd=/tmp", "arastirma", "teslim", "demo", "--docx=both"]),
		{
			command: "arastirma",
			subcommand: "teslim",
			args: ["demo", "--docx=both"],
			cwd: "/tmp",
		},
	);

	assert.deepEqual(resolveSubcommandPassthroughArgs(["arastirma", "--help"]), {
		command: "arastirma",
		subcommand: "yardim",
		args: [],
		cwd: undefined,
	});
});

test("arastirma passthrough: gerçek CLI main() yolu --docx bayrağında ERR_PARSE_ARGS_UNKNOWN_OPTION üretmez", async () => {
	const { workspace, cleanup } = makeWorkspace();
	try {
		const res = await runCliMain(["arastirma", "teslim", "olmayan-kosu", "--docx", "yok-tez", "--cwd", workspace]);
		assert.equal(res.exitCode, 1);
		assert.doesNotMatch(res.stderr, /Bilinmeyen seçenek|ERR_PARSE_ARGS_UNKNOWN_OPTION/u);
		assert.match(res.stderr, /E_RUN_MISSING/u);

		const listRes = await runCliMain(["arastirma", "liste", "--cwd", workspace]);
		assert.equal(listRes.exitCode, 0);
		assert.match(listRes.stdout, /Kayıtlı araştırma koşusu bulunamadı\./u);
	} finally {
		cleanup();
	}
});

test("katip arastirma liste: boş çalışma alanı ve kayıtlı koşu özetleri", async () => {
	assert.match(RESEARCH_USAGE, /\bliste\b/u);
	const { workspace, cleanup } = makeWorkspace();
	try {
		const emptyRes = await captureOutput(() =>
			runResearchCommand({ subcommand: "liste", args: [], cwd: workspace }),
		);
		assert.equal(emptyRes.result, 0);
		assert.equal(emptyRes.stdout.trim(), "Kayıtlı araştırma koşusu bulunamadı.");

		const created = createRun({ workspace, workflow: "derinarastir", mode: null, topic: "Klinik Yapay Zeka" });
		mkdirSync(join(workspace, "outputs", ".drafts"), { recursive: true });
		writeFileSync(
			join(workspace, "outputs", ".drafts", "taslak-kosu.state.json"),
			JSON.stringify({
				slug: "taslak-kosu",
				workflow: "literatur",
				mode: "sistemli",
				stage: "draft",
				next: "verify",
				status: "active",
			}),
			"utf8",
		);

		const listRes = await captureOutput(() =>
			runResearchCommand({ subcommand: "liste", args: [], cwd: workspace }),
		);
		assert.equal(listRes.result, 0);
		assert.match(listRes.stdout, /Kayıtlı araştırma koşuları \(2\):/u);
		assert.match(listRes.stdout, new RegExp(`${created.slug}.*derinarastir.*plan.*active`, "u"));
		assert.match(listRes.stdout, /taslak-kosu.*literatur \(sistemli\).*draft -> verify.*active/u);
	} finally {
		cleanup();
	}
});

test("katip kaynak coz & liste: --stil vancouver desteği ve kullanım metni", async () => {
	assert.match(REFERENCES_USAGE, /apa\|isnad\|ieee\|vancouver\|numeric/u);
	const { workspace, cleanup } = makeWorkspace();
	try {
		writeFileSync(
			join(workspace, "refs.bib"),
			[
				"@article{yilmaz2024,",
				"  author = {Yılmaz, Ahmet and Kaya, Zeynep},",
				"  title = {Klinik Karar Destek Sistemleri},",
				"  journal = {Türk Tıp Dergisi},",
				"  year = {2024},",
				"  volume = {10},",
				"  number = {2},",
				"  pages = {12-20},",
				"  doi = {10.1000/vancouver.2024}",
				"}",
			].join("\n"),
			"utf8",
		);
		const imp = await captureOutput(() =>
			handleReferencesCommand({ subcommand: "ice-aktar", args: ["refs.bib"], cwd: workspace }),
		);
		assert.equal(imp.result, 0);

		const listRes = await captureOutput(() =>
			handleReferencesCommand({ subcommand: "liste", args: ["--stil", "vancouver"], cwd: workspace }),
		);
		assert.equal(listRes.result, 0);
		assert.match(listRes.stdout, /Yılmaz/u);

		mkdirSync(join(workspace, "outputs"), { recursive: true });
		writeFileSync(join(workspace, "outputs", "taslak.md"), "Klinik sonuçlar tutarlıdır [@yilmaz2024].\n", "utf8");
		const cozRes = await captureOutput(() =>
			handleReferencesCommand({
				subcommand: "coz",
				args: ["outputs/taslak.md", "--cikti", "outputs/vancouver.md", "--stil", "vancouver"],
				cwd: workspace,
			}),
		);
		assert.equal(cozRes.result, 0, cozRes.stderr);
		assert.match(cozRes.stdout, /Stil: vancouver/u);
		const outText = readFileSync(join(workspace, "outputs", "vancouver.md"), "utf8");
		assert.match(outText, /\(1\)/u);
		assert.match(outText, /## Kaynakça/u);
	} finally {
		cleanup();
	}
});

test("katip tez baslat: --stil vancouver desteği ve kullanım metni", async () => {
	assert.match(THESIS_USAGE, /apa\|isnad\|ieee\|vancouver\|numeric/u);
	const { workspace, cleanup } = makeWorkspace();
	try {
		const initRes = await captureOutput(() =>
			handleThesisCommand({
				subcommand: "baslat",
				args: ["vancouver-tez", "--baslik", "Tıp Tezi", "--stil", "vancouver", "--dil", "tr-TR"],
				cwd: workspace,
			}),
		);
		assert.equal(initRes.result, 0, initRes.stderr);
		const manifest = JSON.parse(
			readFileSync(join(workspace, "outputs", ".tez", "vancouver-tez", "tez.json"), "utf8"),
		) as Record<string, unknown>;
		assert.equal(manifest.citationStyle, "vancouver");
		assert.equal(manifest.locale, "tr-TR");
	} finally {
		cleanup();
	}
});
