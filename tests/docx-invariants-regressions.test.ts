import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { handleDocxCommand } from "../src/commands/docx.js";
import { parseKatipWorkspace } from "../src/docx/parser.js";
import { checkDergiparkRuntime, exportDergiparkDocx } from "../src/docx/plugins/dergipark/index.js";
import { exportYokTezDocx } from "../src/docx/plugins/yok-tez/index.js";
import { exportKaeuDocx } from "../src/docx/plugins/yok-tez/kaeu.js";
import { loadDocxProfile } from "../src/docx/profiles.js";
import { exportLiteraturDocx } from "../src/docx/registry.js";

const APP_ROOT = process.cwd();

function makeFailingPreflightWorkspace(slug: string): string {
	const dir = mkdtempSync(join(tmpdir(), "katip-docx-strict-pf-"));
	mkdirSync(join(dir, "outputs"), { recursive: true });
	const md = [
		"# Klinik Doğrulama Denemesi",
		"- **Yazar:** Dr. Ayşe Yılmaz",
		"- **Kurum:** Kırşehir Ahi Evran Üniversitesi",
		"- **ORCID:** 0000-0000-0000-0001",
		"- **Etik Kurul Onayı:** TODO: doldurulacak",
		"- **Çıkar Çatışması:** TODO: doldurulacak",
		"",
		"## Özet",
		"TODO: özet eklenecek.",
		"",
		"## Bulgular",
		"Bu çalışma üniversitemiz Dr. Ayşe Yılmaz tarafından yürütülmüştür.",
		"",
	].join("\n");
	writeFileSync(join(dir, "outputs", `${slug}.md`), md, "utf8");
	return dir;
}

test("DOCX-18: strict preflight writes no DOCX artifact across yok-tez, kaeu, dergipark, and CLI; non-strict still writes", async (t) => {
	const slug = "kati-on-kontrol";
	const ws = makeFailingPreflightWorkspace(slug);
	t.after(() => rmSync(ws, { recursive: true, force: true }));
	const settingsPath = join(ws, "settings.json");
	const ir = parseKatipWorkspace({ workspace: ws, slug });
	const kaeuProfile = loadDocxProfile({ profile: "kaeu", appRoot: APP_ROOT });
	const yokProfile = loadDocxProfile({ profile: "yok-varsayilan", appRoot: APP_ROOT });

	const yokOut = join(ws, "outputs", "direct-yok-tez.docx");
	const yokRes = await exportYokTezDocx({
		ir,
		outPath: yokOut,
		profile: yokProfile,
		preflight: true,
		preflightStrict: true,
	});
	assert.equal(yokRes.preflight?.ok, false);
	assert.equal(yokRes.validation.ok, false);
	assert.equal(yokRes.validation.sizeBytes, 0);
	assert.equal(existsSync(yokOut), false);

	const kaeuOut = join(ws, "outputs", "direct-kaeu.docx");
	const kaeuRes = await exportKaeuDocx({
		ir,
		outPath: kaeuOut,
		profile: kaeuProfile,
		citationStyle: "vancouver",
		locale: "tr-TR",
		pluginId: "kaeu",
		preflight: true,
		preflightStrict: true,
	});
	assert.equal(kaeuRes.preflight?.ok, false);
	assert.equal(kaeuRes.validation.ok, false);
	assert.equal(kaeuRes.validation.sizeBytes, 0);
	assert.equal(existsSync(kaeuOut), false);

	const dergiOut = join(ws, "outputs", "direct-dergipark.docx");
	const dergiBlindOut = join(ws, "outputs", "direct-dergipark-kor-hakem.docx");
	const prismaOut = join(ws, "outputs", "direct-prisma.png");
	if (checkDergiparkRuntime(APP_ROOT).ok) {
		const dergiRes = await exportDergiparkDocx({
			ir,
			outPath: dergiOut,
			prismaImgPath: prismaOut,
			appRoot: APP_ROOT,
			blindReview: true,
			preflight: true,
			preflightStrict: true,
		});
		assert.equal(dergiRes.preflight?.ok, false);
		assert.equal(dergiRes.validation.ok, false);
		assert.equal(dergiRes.validation.sizeBytes, 0);
		assert.deepEqual(dergiRes.auxiliaryFiles, []);
		assert.equal(existsSync(dergiOut), false);
		assert.equal(existsSync(dergiBlindOut), false);
		assert.equal(existsSync(prismaOut), false);
	}

	const regStrict = await exportLiteraturDocx({
		workspace: ws,
		slug,
		formats: ["kaeu", "yok-tez"],
		appRoot: APP_ROOT,
		preflight: true,
		preflightStrict: true,
	});
	assert.equal(regStrict.ok, false);
	assert.equal(existsSync(join(ws, "outputs", `${slug}-kaeu.docx`)), false);
	assert.equal(existsSync(join(ws, "outputs", `${slug}-yok-tez.docx`)), false);

	const strictCode = await handleDocxCommand({
		subcommand: "uret",
		args: [slug, "--bicim", "kaeu", "--on-kontrol", "--kati"],
		cwd: ws,
		settingsPath,
		appRoot: APP_ROOT,
	});
	assert.equal(strictCode, 1);
	assert.equal(existsSync(join(ws, "outputs", `${slug}-kaeu.docx`)), false);

	const nonStrictCode = await handleDocxCommand({
		subcommand: "uret",
		args: [slug, "--bicim", "kaeu", "--on-kontrol"],
		cwd: ws,
		settingsPath,
		appRoot: APP_ROOT,
	});
	assert.equal(nonStrictCode, 0);
	assert.equal(existsSync(join(ws, "outputs", `${slug}-kaeu.docx`)), true);
});

test("DOCX-23: concurrent cross-process setConfiguredDocxExport calls preserve every field without torn JSON", async (t) => {
	const ws = mkdtempSync(join(tmpdir(), "katip-docx-settings-race-"));
	t.after(() => rmSync(ws, { recursive: true, force: true }));
	const settingsPath = join(ws, "settings.json");
	writeFileSync(settingsPath, JSON.stringify({ theme: "keep-me", docxExport: { format: "kaeu", autoOnDeliver: true, profile: "kaeu" } }) + "\n", "utf8");

	const settingsModUrl = pathToFileURL(join(APP_ROOT, "src", "docx", "settings.ts")).href;
	const patches = [
		{ format: "both" },
		{ autoOnDeliver: false },
		{ profile: "itu" },
		{ citationStyle: "ieee" },
		{ locale: "en-US" },
		{ blindReview: true },
		{ preflight: false },
	];

	await Promise.all(
		patches.map(
			(patch) =>
				new Promise<void>((resolvePromise, rejectPromise) => {
					const script = `import { setConfiguredDocxExport } from ${JSON.stringify(settingsModUrl)}; setConfiguredDocxExport(${JSON.stringify(settingsPath)}, ${JSON.stringify(patch)});`;
					const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
						cwd: APP_ROOT,
						stdio: ["ignore", "pipe", "pipe"],
					});
					let stderr = "";
					child.stderr.on("data", (chunk) => {
						stderr += String(chunk);
					});
					child.on("error", rejectPromise);
					child.on("close", (code) => {
						if (code === 0) resolvePromise();
						else rejectPromise(new Error(`child exited ${code}: ${stderr}`));
					});
				}),
		),
	);

	const saved = JSON.parse(readFileSync(settingsPath, "utf8")) as { theme?: string; docxExport?: Record<string, unknown> };
	assert.equal(saved.theme, "keep-me");
	assert.deepEqual(saved.docxExport, {
		format: "both",
		autoOnDeliver: false,
		profile: "itu",
		citationStyle: "ieee",
		locale: "en-US",
		blindReview: true,
		preflight: false,
	});
});
