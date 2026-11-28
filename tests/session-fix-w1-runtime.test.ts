import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import {
	computeInputDigest,
	createRun,
	lastStepFor,
	readReferenceLibrary,
	readRun,
	sha256,
	submitStage,
	validateEvidenceBundleSync,
	writeEvidenceArtifacts,
} from "../scripts/lib/research/index.mjs";
import { runResearchCommand } from "../src/commands/research.js";
import {
	detectDoubledCitations,
	detectUnfilledCoverOrEthicsPlaceholders,
	findDoubledCitationsInText,
	runDergiparkPreflight,
	runYokTezPreflight,
} from "../src/docx/preflight.js";
import { DEFAULT_DOCX_EXPORT_SETTINGS, getConfiguredDocxExport, setConfiguredDocxExport } from "../src/docx/settings.js";
import type { DocxIr } from "../src/docx/types.js";
import { MAGPIE_FALLBACK_MODELS, magpieModelConfigs } from "../src/model/magpie.js";
import {
	ensureKatipCommandShim,
	ensureWindowsPython3Shim,
	findWindowsPython,
	isWindowsStorePythonStub,
} from "../src/pi/runtime.js";
import { CHANNEL_COVERAGE } from "./fixtures/research-channel-coverage.js";
import { writeChannelReceipts } from "./fixtures/research-channel-receipts.js";

const APP_ROOT = resolve(import.meta.dirname, "..");

async function captureOutput(run: () => Promise<number>): Promise<{ code: number; stdout: string; stderr: string }> {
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
		const code = await run();
		return { code, stdout, stderr };
	} finally {
		process.stdout.write = origOut;
		process.stderr.write = origErr;
	}
}

function makeCleanIr(overrides: Partial<DocxIr> = {}): DocxIr {
	const base: DocxIr = {
		slug: "pil-sogutma",
		title: "Elektrikli Araç Bataryalarında Zorlanmış Hava Soğutma",
		metadata: {
			yazar: "Dr. Ayşe Yılmaz",
			kurum: "Kırşehir Ahi Evran Üniversitesi",
			danisman: "Prof. Dr. Mehmet Kaya",
			orcid: "0000-0002-1825-0097",
			etikBeyani: "İkincil literatür sentezidir; etik kurul muafiyeti mevcuttur.",
			cikarCatismasi: "Çıkar çatışması yoktur.",
			telifFormu: "Telif devir formu imzalanmıştır.",
			yazarKatkisi: "AY (%100).",
		},
		abstractTr: "Bu çalışma batarya ısıl yönetim sistemlerini sistematik olarak inceler.",
		keywordsTr: ["batarya", "ısıl yönetim"],
		abstractEn: "This review systematically evaluates battery thermal management systems.",
		keywordsEn: ["battery", "thermal management"],
		sections: [
			{
				level: 1,
				title: "Bulgular",
				blocks: [{ type: "paragraph", text: "Zorlanmış hava soğutma düşük maliyetlidir (Yılmaz, 2024)." }],
			},
		],
		figures: [],
		tables: [],
		prisma: null,
		sources: [
			{
				index: 1,
				id: "s1",
				citekey: "yilmaz2024",
				title: "Batarya Isıl Yönetimi",
				authors: ["Yılmaz, A."],
				year: 2024,
				venue: "Mühendislik Dergisi",
				doi: "10.1000/bat.2024.1",
				arxivId: null,
				pmid: null,
				url: null,
				integrity: "clean",
				channel: "openalex",
			},
		],
		cslJson: [],
		markdownRaw: "# Başlık\n",
		provenanceRaw: null,
		verificationRaw: null,
		paths: {
			final: "outputs/pil-sogutma.md",
			provenance: "outputs/pil-sogutma.provenance.md",
			verification: "outputs/pil-sogutma-verification.md",
			inventory: "outputs/pil-sogutma-inventory.json",
		},
	};
	return {
		...base,
		...overrides,
		metadata: { ...base.metadata, ...(overrides.metadata ?? {}) },
	};
}

async function preparePublishableRun(workspace: string, topic = "Batarya Sentezi"): Promise<string> {
	const run = createRun({ workspace, workflow: "derinarastir", mode: null, topic });
	const slug = run.slug;
	writeChannelReceipts(workspace, slug, run.runId);
	const commitStage = async (stage: "plan" | "evidence" | "draft" | "verify" | "review", extra: Record<string, unknown> = {}) => {
		const state = readRun(workspace, slug);
		const inputDigest = computeInputDigest(state, stage, 1);
		const p = `outputs/.drafts/${slug}-${stage}-a1.proposed.json`;
		writeFileSync(join(workspace, p), JSON.stringify({ schemaVersion: 1, stage, attempt: 1, ...extra }), "utf8");
		return submitStage({ workspace, slug, stage, attempt: 1, proposalPath: p, inputDigest });
	};
	await commitStage("plan");
	await commitStage("evidence", { channelCoverage: CHANNEL_COVERAGE });
	const cited = `# Rapor\n\n${"Kanıt paragrafı [1].\n".repeat(80)}\n## Kaynaklar\n\n1. Yılmaz, A. (2024). Batarya Isıl Yönetimi. Mühendislik Dergisi. https://doi.org/10.1000/bat.2024\n`;
	const draftPath = `outputs/.drafts/${slug}-draft.md`;
	writeFileSync(join(workspace, draftPath), cited, "utf8");
	await commitStage("draft", { markdownPath: draftPath });
	const draftDigest = lastStepFor(readRun(workspace, slug), "draft")!.commitHash;
	const checkDoc = `outputs/.drafts/${slug}-check.md`;
	writeFileSync(join(workspace, checkDoc), cited, "utf8");
	const sources = [];
	const snapshots = [];
	for (let i = 0; i < 5; i += 1) {
		const art = `outputs/.drafts/${slug}-snap-${i}.json`;
		const raw = JSON.stringify({ kind: "text", text: "x".repeat(1200) });
		writeFileSync(join(workspace, art), raw, "utf8");
		sources.push({ id: `s-${i}`, url: `https://example.org/p/${i}`, title: `Batarya Kaynağı ${i}`, integrity: "unknown", integrityEvidenceRef: null });
		snapshots.push({
			id: `n-${i}`,
			sourceId: `s-${i}`,
			origin: "tool_output",
			scope: "full_text",
			capturedAt: new Date().toISOString(),
			artifactPath: art,
			contentHash: sha256(raw),
			complete: true,
			completenessEvidence: "test",
			toolCallId: null,
		});
	}
	const propPath = `outputs/.drafts/${slug}-check.claims.proposed.json`;
	writeFileSync(
		join(workspace, propPath),
		JSON.stringify({
			schemaVersion: 1,
			documentDigest: sha256(cited),
			sources,
			snapshots,
			passages: [],
			claims: [{ id: "c1", text: "Test", critical: false }],
			assessments: [],
		}),
		"utf8",
	);
	const val = validateEvidenceBundleSync({ workspace, documentPath: checkDoc, proposalPath: propPath });
	const written = writeEvidenceArtifacts({ workspace, documentPath: checkDoc, result: val });
	await commitStage("verify", { candidateDigest: draftDigest, markdown: cited, claimsValidated: written.validatedPath });
	await commitStage("review", { candidateDigest: draftDigest, findings: [] });
	writeFileSync(join(workspace, "outputs", ".drafts", `${slug}-cited.md`), cited, "utf8");
	writeFileSync(join(workspace, "outputs", ".drafts", `${slug}-verification.md`), "# İnceleme\n\nFATAL yok.\n", "utf8");
	return slug;
}

test("W1-1: findWindowsPython rejects WindowsApps Store stubs and selects real python.exe", () => {
	const storeStubDir = "C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps";
	const realDir = "C:\\Program Files\\Python313";
	const realExe = `${realDir}\\python.exe`;

	assert.equal(isWindowsStorePythonStub(`${storeStubDir}\\python3.exe`), true);
	assert.equal(isWindowsStorePythonStub("C:/Users/alice/AppData/Local/Microsoft/WindowsApps/python.exe"), true);
	assert.equal(isWindowsStorePythonStub(realExe), false);

	// Only Store stub on PATH -> rejected; returns undefined when no fallback exists
	const onlyStub = findWindowsPython(
		{ PATH: storeStubDir, ProgramFiles: "C:\\Program Files", LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
		(p) => p === `${storeStubDir}\\python.exe` || p === `${storeStubDir}\\python3.exe`,
		() => [],
	);
	assert.equal(onlyStub, undefined);

	// Store stub first on PATH, real Python later on PATH -> picks real Python
	const realOnPath = findWindowsPython(
		{ PATH: `${storeStubDir};${realDir}` },
		(p) => p === `${storeStubDir}\\python3.exe` || p === realExe,
		() => [],
	);
	assert.equal(realOnPath, realExe);

	// Fallback scan prefers higher Python3xx version (Python313 over Python39)
	const fromFallback = findWindowsPython(
		{ PATH: storeStubDir, ProgramFiles: "C:\\Program Files" },
		(p) => p === "C:\\Program Files\\Python39\\python.exe" || p === realExe,
		(dir) => (dir === "C:\\Program Files" ? ["Python39", "Python313", "Git"] : []),
	);
	assert.equal(fromFallback, realExe);
});

test("W1-1: ensureWindowsPython3Shim writes idempotent python3 + python3.cmd shims on win32 only", (t) => {
	const root = mkdtempSync(join(tmpdir(), "katip-py3-shim-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));

	const realExe = "C:\\Program Files\\Python313\\python.exe";
	const env = { PATH: "C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps;C:\\Program Files\\Python313" };
	const exists = (p: string) => p === realExe;

	// Non-win32 is a no-op
	const macResult = ensureWindowsPython3Shim(join(root, "mac-bin"), { platform: "darwin", env, exists });
	assert.equal(macResult, undefined);
	assert.equal(existsSync(join(root, "mac-bin", "python3")), false);

	// win32 creates both POSIX and .cmd shims with PYTHONUTF8=1
	const winBin = join(root, "win-bin");
	const first = ensureWindowsPython3Shim(winBin, { platform: "win32", env, exists, readDir: () => [] });
	assert.ok(first);
	assert.equal(first.pythonPath, realExe);
	assert.equal(first.written, true);

	const posixContent = readFileSync(first.posixShimPath, "utf8");
	const cmdContent = readFileSync(first.cmdShimPath, "utf8");
	assert.match(posixContent, /^#!\/bin\/sh\n/u);
	assert.match(posixContent, /export PYTHONUTF8=1/u);
	assert.match(posixContent, /exec 'C:\/Program Files\/Python313\/python\.exe' "\$@"/u);
	assert.equal(posixContent.includes("\r"), false, "POSIX shim must use LF line endings");

	assert.match(cmdContent, /set "PYTHONUTF8=1"/u);
	assert.match(cmdContent, /"C:\\Program Files\\Python313\\python\.exe" %\*/u);

	// Second call is strictly idempotent (written === false, mtime unchanged)
	const mtimeBefore = statSync(first.posixShimPath).mtimeMs;
	const second = ensureWindowsPython3Shim(winBin, { platform: "win32", env, exists, readDir: () => [] });
	assert.ok(second);
	assert.equal(second.written, false);
	assert.equal(statSync(first.posixShimPath).mtimeMs, mtimeBefore);

	// ensureKatipCommandShim wires up katip shim (and python3 shims on win32 hosts when Python exists)
	const agentDir = join(root, "katip-home", "agent");
	const katipShim = ensureKatipCommandShim(APP_ROOT, agentDir);
	assert.equal(existsSync(katipShim), true);
});

test("W1-2: DEFAULT_DOCX_EXPORT_SETTINGS enables non-blocking preflight by default and preserves explicit opt-out", (t) => {
	assert.equal(DEFAULT_DOCX_EXPORT_SETTINGS.preflight, true);

	const root = mkdtempSync(join(tmpdir(), "katip-docx-preflight-default-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));

	const settingsPath = join(root, "settings.json");
	assert.equal(getConfiguredDocxExport(settingsPath).preflight, true);

	// Legacy settings file without `preflight` inherits default `true`
	writeFileSync(settingsPath, JSON.stringify({ docxExport: { format: "yok-tez", autoOnDeliver: true } }), "utf8");
	assert.equal(getConfiguredDocxExport(settingsPath).preflight, true);

	// Explicit `preflight: false` is preserved
	const disabled = setConfiguredDocxExport(settingsPath, { preflight: false });
	assert.equal(disabled.preflight, false);
	assert.equal(getConfiguredDocxExport(settingsPath).preflight, false);
});

test("W1-2: preflight warns non-blockingly on unfilled cover/ethics placeholders and doubled author-year citations", () => {
	// Clean text produces no doubled citations
	assert.deepEqual(findDoubledCitationsInText("Zorlanmış hava soğutma etkilidir (Hakeem & Solyalı, 2020)."), []);
	assert.deepEqual(findDoubledCitationsInText("Hakeem & Solyalı (2020) benzer bir sonuç bulmuştur."), []);

	// Doubled author-year patterns are caught
	const hits = findDoubledCitationsInText(
		"Bulgular Author (Author, 2020), A & B (A & B, 2020) ve Hakeem & Solyalı (Hakeem & Solyalı, 2020) ile uyumludur.",
	);
	assert.equal(hits.length, 3);

	const irWithDefects = makeCleanIr({
		metadata: {
			yazar: "Adı SOYADI",
			enstitu: "[Enstitü Adı]",
			anabilimDali: "[Anabilim Dalı]",
			etikBeyani: "[YAZAR TARAFINDAN DOLDURULMALIDIR — Etik kurul kararı]",
		},
		sections: [
			{
				level: 1,
				title: "Bulgular",
				blocks: [
					{
						type: "paragraph",
						text: "Hakeem & Solyalı (Hakeem & Solyalı, 2020) tarafından önerilen kanal geometrisi incelenmiştir. Not: [YAZAR TARAFINDAN DOLDURULMALIDIR].",
					},
				],
			},
		],
	});

	assert.ok(detectUnfilledCoverOrEthicsPlaceholders(irWithDefects).length >= 3);
	assert.equal(detectDoubledCitations(irWithDefects).length, 1);

	const dergiReport = runDergiparkPreflight(irWithDefects);
	assert.equal(dergiReport.ok, true, "warnings must be non-blocking");
	assert.equal(dergiReport.checks.find((c) => c.id === "unfilled_placeholders")?.status, "warn");
	assert.equal(dergiReport.checks.find((c) => c.id === "doubled_citations")?.status, "warn");

	const yokReport = runYokTezPreflight(irWithDefects);
	assert.equal(yokReport.ok, true, "warnings must be non-blocking");
	assert.equal(yokReport.checks.find((c) => c.id === "cover_metadata")?.status, "warn");
	assert.equal(yokReport.checks.find((c) => c.id === "placeholders")?.status, "warn");
	assert.equal(yokReport.checks.find((c) => c.id === "doubled_citations")?.status, "warn");
});

test("W1-3: `asama ... kaydet` accepts 5th positional [proposalPath] or --proposal <path>", async (t) => {
	const workspace = mkdtempSync(join(tmpdir(), "katip-asama-proposal-"));
	t.after(() => rmSync(workspace, { recursive: true, force: true }));
	mkdirSync(join(workspace, "outputs", ".drafts"), { recursive: true });

	// Case A: 5th positional proposalPath
	const runA = createRun({ workspace, workflow: "derinarastir", mode: null, topic: "Pozisyonel Öneri" });
	const customPosPath = `outputs/.drafts/${runA.slug}-custom-plan.json`;
	writeFileSync(join(workspace, customPosPath), JSON.stringify({ schemaVersion: 1, stage: "plan", attempt: 1 }), "utf8");
	const resPos = await captureOutput(() =>
		runResearchCommand({
			subcommand: "asama",
			args: [runA.slug, "plan", "1", "kaydet", customPosPath],
			cwd: workspace,
		}),
	);
	assert.equal(resPos.code, 0, resPos.stderr);
	assert.equal(JSON.parse(resPos.stdout).next, "evidence");

	// Case B: --proposal <path> flag
	const runB = createRun({ workspace, workflow: "derinarastir", mode: null, topic: "Bayraklı Öneri" });
	const customFlagPath = `outputs/.drafts/${runB.slug}-flag-plan.json`;
	writeFileSync(join(workspace, customFlagPath), JSON.stringify({ schemaVersion: 1, stage: "plan", attempt: 1 }), "utf8");
	const resFlag = await captureOutput(() =>
		runResearchCommand({
			subcommand: "asama",
			args: [runB.slug, "plan", "1", "kaydet", "--proposal", customFlagPath],
			cwd: workspace,
		}),
	);
	assert.equal(resFlag.code, 0, resFlag.stderr);
	assert.equal(JSON.parse(resFlag.stdout).next, "evidence");

	// Case C: `once` still rejects extra proposal args
	const resBadOnce = await captureOutput(() =>
		runResearchCommand({
			subcommand: "asama",
			args: [runB.slug, "evidence", "1", "once", "--proposal", customFlagPath],
			cwd: workspace,
		}),
	);
	assert.equal(resBadOnce.code, 1);
});

test("W1-3: `teslim` populates outputs/.library/references.json by default and skips on --no-library", async (t) => {
	const ws1 = mkdtempSync(join(tmpdir(), "katip-teslim-lib-on-"));
	const ws2 = mkdtempSync(join(tmpdir(), "katip-teslim-lib-off-"));
	t.after(() => {
		rmSync(ws1, { recursive: true, force: true });
		rmSync(ws2, { recursive: true, force: true });
	});
	mkdirSync(join(ws1, "outputs", ".drafts"), { recursive: true });
	mkdirSync(join(ws2, "outputs", ".drafts"), { recursive: true });

	const slug1 = await preparePublishableRun(ws1, "Kütüphane Açık");
	const res1 = await captureOutput(() =>
		runResearchCommand({ subcommand: "teslim", args: [slug1, "--docx", "off"], cwd: ws1, appRoot: APP_ROOT }),
	);
	assert.equal(res1.code, 0, res1.stderr);
	const payload1 = JSON.parse(res1.stdout) as { ok: boolean; librarySavedCount?: number; libraryPath?: string };
	assert.equal(payload1.ok, true);
	assert.equal(payload1.librarySavedCount, 5);
	assert.ok(payload1.libraryPath);
	assert.equal(readReferenceLibrary(ws1).entries.length, 5);

	const slug2 = await preparePublishableRun(ws2, "Kütüphane Kapalı");
	const res2 = await captureOutput(() =>
		runResearchCommand({ subcommand: "teslim", args: [slug2, "--docx", "off", "--no-library"], cwd: ws2, appRoot: APP_ROOT }),
	);
	assert.equal(res2.code, 0, res2.stderr);
	const payload2 = JSON.parse(res2.stdout) as { ok: boolean; librarySavedCount?: number };
	assert.equal(payload2.ok, true);
	assert.equal(payload2.librarySavedCount, undefined);
	assert.equal(existsSync(join(ws2, "outputs", ".library", "references.json")), false);
});

test("W1-4: magpieModelConfigs parses optional prompt_cache / cache_ttl without affecting fallback models", () => {
	const models = magpieModelConfigs({
		data: [
			{
				id: "cached/object",
				display_name: "Cached Object",
				prompt_cache: { short: 300, long: 3600 },
				pricing: { prompt: "0.000001", completion: "0.000002", input_cache_read: "0.0000001" },
			},
			{
				id: "cached/ttl-number",
				cache_ttl: 600,
			},
			{
				id: "cached/ttl-string",
				cache_ttl: "900",
			},
			{
				id: "uncached/invalid",
				prompt_cache: { short: 0, long: -5 },
				cache_ttl: "nope",
			},
		],
	});

	assert.equal(models.length, 4);
	assert.deepEqual(models[0]?.promptCache, { short: 300, long: 3600 });
	assert.deepEqual(models[1]?.promptCache, { short: 600 });
	assert.deepEqual(models[2]?.promptCache, { short: 900 });
	assert.equal("promptCache" in (models[3] ?? {}), false);

	// Fallback models remain valid and do not set promptCache
	assert.ok(MAGPIE_FALLBACK_MODELS.length >= 3);
	for (const model of MAGPIE_FALLBACK_MODELS) {
		assert.equal(model.promptCache, undefined);
	}
});
