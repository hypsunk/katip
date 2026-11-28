import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { cliCommandSections } from "../metadata/commands.mjs";
import { handleDocxCommand } from "../src/commands/docx.js";
import { handleReferencesCommand } from "../src/commands/references.js";
import { handleThesisCommand } from "../src/commands/thesis.js";
import { detectDocxEngines } from "../src/docx/registry.js";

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

function makeWorkspace(): { workspace: string; cleanup: () => void } {
	const workspace = mkdtempSync(join(tmpdir(), "katip-cli-faz12-"));
	return { workspace, cleanup: () => rmSync(workspace, { recursive: true, force: true }) };
}

function writeSampleLibrary(workspace: string): void {
	const bib = [
		"@article{yilmaz2024,",
		"  author = {Yılmaz, Ahmet and Kaya, Zeynep},",
		"  title = {Yapay Zeka ile Literatür Taraması},",
		"  journal = {Türk Bilim Dergisi},",
		"  year = {2024},",
		"  volume = {12},",
		"  number = {3},",
		"  pages = {45-60},",
		"  doi = {10.1038/clean.2024}",
		"}",
		"@article{cekilmis2020,",
		"  author = {Demir, Ali},",
		"  title = {Geri Çekilmiş Deneysel Çalışma},",
		"  journal = {Deney Dergisi},",
		"  year = {2020},",
		"  doi = {10.1002/retracted.2020}",
		"}",
		"@article{uydurma2025,",
		"  author = {Sahte, Yazar},",
		"  title = {Crossref Kaydı Olmayan Makale},",
		"  journal = {Hayali Dergi},",
		"  year = {2025},",
		"  doi = {10.9999/not-in-crossref}",
		"}",
	].join("\n");
	writeFileSync(join(workspace, "refs.bib"), bib, "utf8");
}

function writeRetractionCsv(workspace: string): string {
	const csvPath = join(workspace, "retraction-watch.csv");
	writeFileSync(
		csvPath,
		[
			"Record ID,Title,Subject,Institution,Date,Reason,RetractionDOI,OriginalPaperDOI,RetractionNature,Paywalled,Notes",
			"1,Geri Çekilmiş Deneysel Çalışma,Tıp,Örnek Üni,2021/06/15,Data Fabrication,10.1002/ret.notice,10.1002/retracted.2020,Retraction,No,",
		].join("\n"),
		"utf8",
	);
	return csvPath;
}

function createMockCrossrefFetch(): typeof fetch {
	const records: Record<string, Record<string, unknown>> = {
		"10.1038/clean.2024": { DOI: "10.1038/clean.2024", title: ["Yapay Zeka ile Literatür Taraması"] },
		"10.1002/retracted.2020": { DOI: "10.1002/retracted.2020" },
	};
	return (async (input: string | URL | Request) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.hostname === "api.crossref.org") {
			if (url.pathname === "/works") {
				const dois = (url.searchParams.get("filter") ?? "")
					.split(",")
					.map((part) => part.trim())
					.filter((part) => part.toLowerCase().startsWith("doi:"))
					.map((part) => part.slice(4).toLowerCase());
				const items = dois.flatMap((d) => (records[d] ? [records[d]] : []));
				return new Response(JSON.stringify({ status: "ok", message: { items } }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			const doi = decodeURIComponent(url.pathname.replace(/^\/works\//, "")).toLowerCase();
			if (records[doi]) {
				return new Response(JSON.stringify({ status: "ok", message: records[doi] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			return new Response(JSON.stringify({ status: "error" }), { status: 404, headers: { "content-type": "application/json" } });
		}
		throw new Error(`Beklenmeyen istek: ${url.toString()}`);
	}) as typeof fetch;
}

test("katip kaynak dogrula: çevrimiçi, çevrimdışı ve --kati kipleri", async () => {
	const { workspace, cleanup } = makeWorkspace();
	try {
		writeSampleLibrary(workspace);
		const cachePath = writeRetractionCsv(workspace);
		const imp = await captureOutput(() => handleReferencesCommand({ subcommand: "ice-aktar", args: ["refs.bib"], cwd: workspace }));
		assert.equal(imp.code, 0);

		const onlineWarn = await captureOutput(() =>
			handleReferencesCommand({
				subcommand: "dogrula",
				args: [],
				cwd: workspace,
				integrityOptions: { fetchFn: createMockCrossrefFetch(), cachePath },
			}),
		);
		assert.equal(onlineWarn.code, 0);
		assert.match(onlineWarn.stdout, /Doğrulandı \(temiz\): 1/);
		assert.match(onlineWarn.stdout, /Geri çekilmiş \(retracted\): 1/);
		assert.match(onlineWarn.stdout, /Bulunamadı \/ olası uydurma \(not_found\): 1/);
		assert.match(onlineWarn.stderr, /Uyarı:/);

		const onlineStrict = await captureOutput(() =>
			handleReferencesCommand({
				subcommand: "dogrula",
				args: ["--kati"],
				cwd: workspace,
				integrityOptions: { fetchFn: createMockCrossrefFetch(), cachePath },
			}),
		);
		assert.equal(onlineStrict.code, 1);

		let netCalls = 0;
		const offlineStrict = await captureOutput(() =>
			handleReferencesCommand({
				subcommand: "dogrula",
				args: ["--cevrimdisi", "--kati"],
				cwd: workspace,
				integrityOptions: {
					cachePath,
					fetchFn: (async () => {
						netCalls += 1;
						throw new Error("Ağ çağrısı yasak");
					}) as typeof fetch,
				},
			}),
		);
		assert.equal(netCalls, 0);
		assert.equal(offlineStrict.code, 1);
		assert.match(offlineStrict.stdout, /GERİ ÇEKİLMİŞ/);
	} finally {
		cleanup();
	}
});

test("katip kaynak coz & liste: --stil apa, isnad ve ieee desteği", async () => {
	const { workspace, cleanup } = makeWorkspace();
	try {
		writeSampleLibrary(workspace);
		await captureOutput(() => handleReferencesCommand({ subcommand: "ice-aktar", args: ["refs.bib"], cwd: workspace }));
		mkdirSync(join(workspace, "outputs"), { recursive: true });
		writeFileSync(join(workspace, "outputs", "draft.md"), "Bu bulgu önemlidir [@yilmaz2024].\n", "utf8");

		const listeApa = await captureOutput(() =>
			handleReferencesCommand({ subcommand: "liste", args: ["--stil", "apa", "--dil", "tr-TR"], cwd: workspace }),
		);
		assert.equal(listeApa.code, 0);
		assert.match(listeApa.stdout, /Yılmaz/);

		const cozApa = await captureOutput(() =>
			handleReferencesCommand({
				subcommand: "coz",
				args: ["outputs/draft.md", "--cikti", "outputs/apa.md", "--stil", "apa", "--dil", "tr-TR"],
				cwd: workspace,
			}),
		);
		assert.equal(cozApa.code, 0);
		const apaText = readFileSync(join(workspace, "outputs", "apa.md"), "utf8");
		assert.match(apaText, /\(Yılmaz (&|ve) Kaya, 2024\)/);

		const cozIsnad = await captureOutput(() =>
			handleReferencesCommand({
				subcommand: "coz",
				args: ["outputs/draft.md", "--cikti", "outputs/isnad.md", "--stil", "isnad", "--dil", "tr-TR"],
				cwd: workspace,
			}),
		);
		assert.equal(cozIsnad.code, 0);
		const isnadText = readFileSync(join(workspace, "outputs", "isnad.md"), "utf8");
		assert.match(isnadText, /Yılmaz.*2024/);

		const cozIeee = await captureOutput(() =>
			handleReferencesCommand({
				subcommand: "coz",
				args: ["outputs/draft.md", "--cikti", "outputs/ieee.md", "--stil", "ieee"],
				cwd: workspace,
			}),
		);
		assert.equal(cozIeee.code, 0);
		const ieeeText = readFileSync(join(workspace, "outputs", "ieee.md"), "utf8");
		assert.match(ieeeText, /\[1\]/);
	} finally {
		cleanup();
	}
});

test("katip tez baslat & birlestir: --stil apa, tutarlılık uyarıları ve --dogrula --cevrimdisi --kati", async () => {
	const { workspace, cleanup } = makeWorkspace();
	try {
		writeSampleLibrary(workspace);
		const cachePath = writeRetractionCsv(workspace);
		await captureOutput(() => handleReferencesCommand({ subcommand: "ice-aktar", args: ["refs.bib"], cwd: workspace }));

		const initRes = await captureOutput(() =>
			handleThesisCommand({
				subcommand: "baslat",
				args: ["ornek-tez", "--baslik", "Örnek Tez", "--stil", "apa", "--dil", "tr-TR", "--profil", "odtu"],
				cwd: workspace,
			}),
		);
		assert.equal(initRes.code, 0);
		const manifest = JSON.parse(readFileSync(join(workspace, "outputs", ".tez", "ornek-tez", "tez.json"), "utf8")) as Record<string, unknown>;
		assert.equal(manifest.citationStyle, "apa");
		assert.equal(manifest.locale, "tr-TR");
		assert.equal(manifest.profile, "odtu");

		writeFileSync(
			join(workspace, "outputs", ".tez", "ornek-tez", "bolum-01-giris.md"),
			"# Giriş\n\nLiteratür bunu doğrular [@yilmaz2024; @cekilmis2020]. Ayrıntılar Şekil 9 ve Tablo 7 içindedir.\n",
			"utf8",
		);

		const merged = await captureOutput(() =>
			handleThesisCommand({
				subcommand: "birlestir",
				args: ["ornek-tez", "--stil", "apa", "--dogrula", "--cevrimdisi", "--kati"],
				cwd: workspace,
				integrityOptions: { cachePath },
			}),
		);
		assert.equal(merged.code, 1);
		assert.match(merged.stdout, /Stil: apa/);
		assert.match(merged.stdout, /GERİ ÇEKİLMİŞ/);
		assert.match(merged.stderr, /Tutarlılık denetimi/);
		assert.match(merged.stderr, /kırık şekil atfı: 9/);
		assert.match(merged.stderr, /kırık tablo atfı: 7/);
	} finally {
		cleanup();
	}
});

test("katip docx profiller & uret: --profil itu --stil ieee, --dogrula --kati ve --on-kontrol", async () => {
	const { workspace, cleanup } = makeWorkspace();
	try {
		const settingsPath = join(workspace, "settings.json");
		const profRes = await captureOutput(() =>
			handleDocxCommand({ subcommand: "profiller", args: [], cwd: workspace, settingsPath, appRoot: APP_ROOT }),
		);
		assert.equal(profRes.code, 0);
		assert.match(profRes.stdout, /yok-varsayilan/);
		assert.match(profRes.stdout, /itu.*ieee/i);
		assert.match(profRes.stdout, /odtu/);
		assert.match(profRes.stdout, /hacettepe/);
		assert.match(profRes.stdout, /kaeu.*vancouver/i);

		mkdirSync(join(workspace, "outputs", ".drafts"), { recursive: true });
		const slug = "faz2-cli-rapor";
		writeFileSync(
			join(workspace, "outputs", `${slug}.md`),
			[
				"# Klinik Yapay Zeka Sentezi",
				"",
				"- **Yazar:** Dr. Ayşe Yılmaz",
				"- **Kurum:** İstanbul Teknik Üniversitesi",
				"- **ORCID:** 0000-0002-1825-0097",
				"- **Etik Kurul Onayı:** Etik kurul onayı alınmıştır (Karar No: 2026/12).",
				"- **Çıkar Çatışması:** Yazarlar çıkar çatışması olmadığını beyan eder.",
				"- **Yazar Katkı Oranı:** A.Y. tasarım ve yazım.",
				"",
				"## Özet",
				"",
				"Bu çalışma örnek bir literatür sentezidir.",
				"",
				"**Anahtar Sözcükler:** yapay zeka, sentez",
				"",
				"## Bulgular",
				"",
				"Temel bulgular Tablo 1 içinde sunulmuştur [1].",
				"",
				"Tablo 1. Örnek çalışma özeti",
				"",
				"| Çalışma | Yıl | Sonuç |",
				"| --- | --- | --- |",
				"| Yılmaz | 2024 | Olumlu |",
				"",
				"## Kaynakça",
				"",
				"1. Yılmaz, A., & Kaya, Z. (2024). Yapay Zeka ile Literatür Taraması. Türk Bilim Dergisi. https://doi.org/10.1038/clean.2024",
				"",
			].join("\n"),
			"utf8",
		);
		writeFileSync(
			join(workspace, "outputs", ".drafts", `${slug}-inventory.json`),
			JSON.stringify({
				records: [{
					recordId: "R1",
					title: "Yapay Zeka ile Literatür Taraması",
					authors: ["Yılmaz, Ahmet", "Kaya, Zeynep"],
					year: 2024,
					venue: "Türk Bilim Dergisi",
					doi: "10.1038/clean.2024",
					integrity: "verified",
				}],
			}),
			"utf8",
		);

		const kaeuRes = await captureOutput(() =>
			handleDocxCommand({
				subcommand: "uret",
				args: [slug, "--bicim", "kaeu"],
				cwd: workspace,
				settingsPath,
				appRoot: APP_ROOT,
			}),
		);
		assert.equal(kaeuRes.code, 0, kaeuRes.stderr);
		assert.ok(existsSync(join(workspace, "outputs", `${slug}-kaeu.docx`)));
		assert.match(kaeuRes.stdout, /Profil: kaeu/);
		assert.match(kaeuRes.stdout, /Atıf stili: vancouver/);

		const durumRes = await captureOutput(() =>
			handleDocxCommand({ subcommand: "durum", args: [], cwd: workspace, settingsPath, appRoot: APP_ROOT }),
		);
		assert.equal(durumRes.code, 0);
		assert.match(durumRes.stdout, /KAEÜ Tez \(Node docx\): hazır \(yerleşik\)/);

		const yokRes = await captureOutput(() =>
			handleDocxCommand({
				subcommand: "uret",
				args: [slug, "--bicim", "yok-tez", "--profil", "itu", "--stil", "ieee"],
				cwd: workspace,
				settingsPath,
				appRoot: APP_ROOT,
			}),
		);
		assert.equal(yokRes.code, 0, yokRes.stderr);
		assert.ok(existsSync(join(workspace, "outputs", `${slug}-yok-tez.docx`)));
		assert.match(yokRes.stdout, /Profil: itu/);
		assert.match(yokRes.stdout, /Atıf stili: ieee/);

		// Retraction Watch eşleşmesi --dogrula --cevrimdisi --kati ile DOCX üretimini engellemeli
		const blockedSlug = "faz2-engelli";
		writeFileSync(join(workspace, "outputs", `${blockedSlug}.md`), "# Test\n\n## Giriş\n\nMetin [1].\n", "utf8");
		writeFileSync(
			join(workspace, "outputs", ".drafts", `${blockedSlug}-inventory.json`),
			JSON.stringify({ records: [{ recordId: "R1", title: "Retracted", doi: "10.1002/retracted.2020" }] }),
			"utf8",
		);
		const cachePath = writeRetractionCsv(workspace);
		const blockedRes = await captureOutput(() =>
			handleDocxCommand({
				subcommand: "uret",
				args: [blockedSlug, "--bicim", "yok-tez", "--dogrula", "--cevrimdisi", "--kati"],
				cwd: workspace,
				settingsPath,
				appRoot: APP_ROOT,
				integrityOptions: { cachePath },
			}),
		);
		assert.equal(blockedRes.code, 1);
		assert.equal(existsSync(join(workspace, "outputs", `${blockedSlug}-yok-tez.docx`)), false);

		// DergiPark --on-kontrol (Python ortamı hazırsa gerçek ön kontrol çıktısını doğrula)
		const engines = detectDocxEngines(APP_ROOT);
		if (engines.dergipark.ok) {
			const dpRes = await captureOutput(() =>
				handleDocxCommand({
					subcommand: "uret",
					args: [slug, "--bicim", "dergipark", "--on-kontrol"],
					cwd: workspace,
					settingsPath,
					appRoot: APP_ROOT,
				}),
			);
			assert.equal(dpRes.code, 0, dpRes.stderr);
			assert.match(dpRes.stdout, /DergiPark Gönderim Öncesi Kontrol Raporu/);
		}
	} finally {
		cleanup();
	}
});

test("metadata/commands.mjs yeni Faz 1-2 alt komutlarını ve bayraklarını içerir", () => {
	const allUsages = cliCommandSections.flatMap((s) => s.commands.map((c) => c.usage));
	assert.ok(allUsages.some((u) => u.includes("katip kaynak dogrula")));
	assert.ok(allUsages.some((u) => u.includes("katip kaynak coz") && u.includes("--stil")));
	assert.ok(allUsages.some((u) => u.includes("katip tez birlestir") && u.includes("--dogrula")));
	assert.ok(allUsages.some((u) => u.includes("katip docx profiller")));
	assert.ok(allUsages.some((u) => u.includes("katip docx ayarla") && u.includes("kaeu") && u.includes("all")));
	assert.ok(allUsages.some((u) => u.includes("katip docx uret") && u.includes("--profil") && u.includes("--kor-hakem")));
});
