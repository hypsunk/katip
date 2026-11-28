import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { parseFrontmatter } from "@earendil-works/pi-coding-agent";

import { readPromptSpecs } from "../metadata/commands.mjs";
import {
	DEFAULT_THESIS_CHAPTERS,
	assembleThesis,
	initThesisWorkspace,
	readThesisManifest,
	thesisStatus,
	thesisWorkspaceDir,
} from "../scripts/lib/research/thesis-assembler.mjs";
import { handleThesisCommand, THESIS_USAGE } from "../src/commands/thesis.js";
import { parseKatipWorkspace } from "../src/docx/parser.js";

function createWorkspace(): string {
	return mkdtempSync(join(tmpdir(), "katip-thesis-"));
}

async function captureOutput(fn: () => Promise<number>): Promise<{ code: number; stdout: string; stderr: string }> {
	let stdout = "";
	let stderr = "";
	const origOut = process.stdout.write.bind(process.stdout);
	const origErr = process.stderr.write.bind(process.stderr);
	process.stdout.write = ((chunk: string | Uint8Array) => {
		stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
		return true;
	}) as typeof process.stdout.write;
	process.stderr.write = ((chunk: string | Uint8Array) => {
		stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
		return true;
	}) as typeof process.stderr.write;
	try {
		const code = await fn();
		return { code, stdout, stderr };
	} finally {
		process.stdout.write = origOut;
		process.stderr.write = origErr;
	}
}

test("initThesisWorkspace tez.json ve 5 başlangıç bölümünü oluşturur, dolu bölümü ezmez", () => {
	const workspace = createWorkspace();
	const init = initThesisWorkspace({
		workspace,
		slug: "Derin Öğrenme Tezi",
		title: "Derin Öğrenme Tabanlı Klinik Analiz",
		author: "Ayşe Yılmaz",
		advisor: "Prof. Dr. Mehmet Kaya",
		university: "Ankara Üniversitesi",
		degree: "Yüksek Lisans",
	});

	assert.equal(init.slug, "derin-ogrenme-tezi");
	assert.equal(init.chapters.length, DEFAULT_THESIS_CHAPTERS.length);
	assert.equal(existsSync(join(workspace, init.manifestPath)), true);

	const manifest = readThesisManifest(workspace, init.slug);
	assert.equal(manifest.schemaVersion, 1);
	assert.equal(manifest.title, "Derin Öğrenme Tabanlı Klinik Analiz");
	assert.equal(manifest.author, "Ayşe Yılmaz");
	assert.equal(manifest.advisor, "Prof. Dr. Mehmet Kaya");
	assert.equal(manifest.university, "Ankara Üniversitesi");
	assert.equal(manifest.ethicsStatement, undefined);

	for (const ch of DEFAULT_THESIS_CHAPTERS) {
		assert.equal(existsSync(join(thesisWorkspaceDir(workspace, init.slug), ch.file)), true);
	}

	const initialStatus = thesisStatus({ workspace, slug: init.slug });
	assert.equal(initialStatus.assembled, false);
	assert.equal(initialStatus.totalWords, 0);
	assert.ok(initialStatus.chapters.every((c) => c.exists && c.wordCount === 0 && c.status === "bos"));

	// Dolu bir bölüm yazıp yeniden init çağırıldığında ezilmemeli
	const ch1Path = join(thesisWorkspaceDir(workspace, init.slug), "bolum-01-giris.md");
	writeFileSync(ch1Path, "# 1. Giriş\n\nÖzgün bölüm içeriği burada yer alır.\n", "utf8");
	initThesisWorkspace({ workspace, slug: init.slug, title: "Güncel Başlık" });
	assert.match(readFileSync(ch1Path, "utf8"), /Özgün bölüm içeriği/);

	const updatedStatus = thesisStatus({ workspace, slug: init.slug });
	assert.equal(updatedStatus.chapters[0].status, "taslak");
	assert.ok(updatedStatus.chapters[0].wordCount >= 5);
});

test("assembleThesis boş veya yalnızca iskelet bölümlerde E_THESIS_EMPTY fırlatır", () => {
	const workspace = createWorkspace();
	assert.throws(
		() => assembleThesis({ workspace, slug: "olmayan-tez" }),
		(err: unknown) => typeof err === "object" && err !== null && (err as { code?: string }).code === "E_THESIS_MANIFEST_MISSING",
	);

	initThesisWorkspace({ workspace, slug: "bos-tez", title: "Boş Tez" });
	assert.throws(
		() => assembleThesis({ workspace, slug: "bos-tez" }),
		(err: unknown) => typeof err === "object" && err !== null && (err as { code?: string }).code === "E_THESIS_EMPTY",
	);
});

test("assembleThesis çok bölümlü çakışan yerel atıfları ve kütüphane citekey'lerini tekilleştirip yeniden eşler", () => {
	const workspace = createWorkspace();
	const init = initThesisWorkspace({
		workspace,
		slug: "cok-bolumlu-tez",
		title: "Çok Bölümlü Araştırma Tezi",
		author: "Zeynep Demir",
		advisor: "Doç. Dr. Ali Çelik",
		university: "İstanbul Teknik Üniversitesi",
		institute: "Lisansüstü Eğitim Enstitüsü",
		ethicsStatement: "İTÜ Etik Kurulu 2026/42 sayılı karar ile onaylanmıştır.",
		conflictStatement: "Yazar çıkar çatışması olmadığını beyan eder.",
		authorContributions: "Tek yazarlı tez çalışmasıdır.",
		abstractTr: "Bu tez çok bölümlü kaynakça birleştirmeyi sınar.",
		keywordsTr: ["tez", "kaynakça", "tekilleştirme"],
		abstractEn: "This thesis tests multi-chapter bibliography unification.",
		keywordsEn: ["thesis", "bibliography", "deduplication"],
	});

	// Referans kütüphanesi: libkey (DOI A -> Ch1 [1] ile aynı!) ve libonly (yeni kaynak)
	const libDir = join(workspace, "outputs", ".library");
	mkdirSync(libDir, { recursive: true });
	writeFileSync(
		join(libDir, "references.json"),
		JSON.stringify(
			{
				schemaVersion: 1,
				updatedAt: "2026-11-24T00:00:00Z",
				entries: [
					{
						citekey: "libkey",
						title: "Alpha Foundation Study",
						authors: ["Alpha, A."],
						year: 2023,
						venue: "Journal of Alpha",
						doi: "10.1000/alpha",
						url: "https://doi.org/10.1000/alpha",
					},
					{
						citekey: "libonly",
						title: "Delta Library Exclusive Study",
						authors: ["Delta, D."],
						year: 2025,
						venue: "Journal of Delta",
						doi: "10.1000/delta",
						url: "https://doi.org/10.1000/delta",
					},
				],
			},
			null,
			2,
		),
		"utf8",
	);

	const dir = thesisWorkspaceDir(workspace, init.slug);
	writeFileSync(
		join(dir, "bolum-01-giris.md"),
		[
			"# 1. Giriş",
			"",
			"## 1.1 Arka Plan",
			"",
			"İlk bulgu [1] ve ikinci çalışma [2] temel çerçeveyi kurar.",
			"",
			"## Kaynakça",
			"",
			"1. Alpha, A. (2023). Alpha Foundation Study. Journal of Alpha. https://doi.org/10.1000/alpha",
			"2. Beta, B. (2024). Beta Comparative Analysis. Journal of Beta. https://doi.org/10.1000/beta",
			"",
		].join("\n"),
		"utf8",
	);

	writeFileSync(
		join(dir, "bolum-02-literatur.md"),
		[
			"# 2. Literatür Taraması",
			"",
			"## 2.1 Çapraz Karşılaştırma",
			"",
			"Yerel birinci kaynak [1] aslında Beta çalışmasıdır; ikinci kaynak [2] ise Gamma çalışmasıdır.",
			"Kütüphaneden gelen aynı Alpha çalışması [@libkey] ve yeni kaynak [@libonly] birlikte değerlendirilir.",
			"Çelişen kanıt [1; çelişki: 2] ve aralık [1-2] doğru yeniden eşlenmelidir.",
			"Çözülemeyen anahtar [@bilinmeyen2026] korunmalı ve bildirilmelidir.",
			"Satır içi kod `[1]` ve `[@libkey]` ile [bağlantı](https://example.com/[1]/[@libkey]) dokunulmamalıdır.",
			"",
			"```ts",
			"// Kod bloğu içindeki [1] ve [@libkey] asla değişmemeli",
			"const arr = [1, 2];",
			"```",
			"",
			"## Kaynakça",
			"",
			"- [1] Beta, B. (2024). Beta Comparative Analysis. Journal of Beta. doi:10.1000/beta",
			"- [2] Gamma, C. (2025). Gamma Longitudinal Trial. Journal of Gamma. https://doi.org/10.1000/gamma",
			"",
		].join("\n"),
		"utf8",
	);

	const result = assembleThesis({ workspace, slug: init.slug });
	assert.equal(result.chapterCount, 2);
	assert.equal(result.totalSources, 6);
	assert.equal(result.dedupedSources, 4);
	assert.deepEqual(result.unresolvedCitekeys, ["bilinmeyen2026"]);

	const assembledMd = readFileSync(join(workspace, result.outputPath), "utf8");
	// Tekil H1 belge başlığı + her bölüm için tam 1 H1 (duplikasyon yok)
	assert.equal((assembledMd.match(/^# 1\. Giriş$/gmu) ?? []).length, 1);
	assert.equal((assembledMd.match(/^# 2\. Literatür Taraması$/gmu) ?? []).length, 1);
	assert.match(assembledMd, /^## 1\.1 Arka Plan$/mu);
	assert.match(assembledMd, /^## 2\.1 Çapraz Karşılaştırma$/mu);

	// Üst veri, etik beyanları, Özet & Abstract
	assert.match(assembledMd, /- \*\*Yazar:\*\* Zeynep Demir/);
	assert.match(assembledMd, /- \*\*Danışman:\*\* Doç\. Dr\. Ali Çelik/);
	assert.match(assembledMd, /- \*\*Kurum:\*\* İstanbul Teknik Üniversitesi \/ Lisansüstü Eğitim Enstitüsü/);
	assert.match(assembledMd, /- \*\*Etik Kurul Onayı:\*\* İTÜ Etik Kurulu 2026\/42/);
	assert.match(assembledMd, /- \*\*Çıkar Çatışması:\*\* Yazar çıkar çatışması olmadığını beyan eder\./);
	assert.match(assembledMd, /- \*\*Yazar Katkı Oranı:\*\* Tek yazarlı tez çalışmasıdır\./);
	assert.match(assembledMd, /## Özet[\s\S]*\*\*Anahtar Sözcükler:\*\* tez, kaynakça, tekilleştirme/);
	assert.match(assembledMd, /## Abstract[\s\S]*\*\*Keywords:\*\* thesis, bibliography, deduplication/);

	// Ch1 atıfları: [1] -> [1], [2] -> [2]
	assert.match(assembledMd, /İlk bulgu \[1\] ve ikinci çalışma \[2\]/);
	// Ch2 atıfları: yerel [1]->[2], yerel [2]->[3], [@libkey]->[1], [@libonly]->[4], [1; çelişki: 2]->[2; çelişki: 3], [1-2]->[2-3]
	assert.match(assembledMd, /Yerel birinci kaynak \[2\] aslında Beta çalışmasıdır; ikinci kaynak \[3\] ise Gamma çalışmasıdır\./);
	assert.match(assembledMd, /aynı Alpha çalışması \[1\] ve yeni kaynak \[4\] birlikte değerlendirilir\./);
	assert.match(assembledMd, /Çelişen kanıt \[2; çelişki: 3\] ve aralık \[2-3\] doğru yeniden eşlenmelidir\./);
	assert.match(assembledMd, /Çözülemeyen anahtar \[@bilinmeyen2026\] korunmalı/);

	// Kod bloğu, satır içi kod ve Markdown bağlantısı korunmuş olmalı
	assert.match(assembledMd, /Satır içi kod `\[1\]` ve `\[@libkey\]` ile \[bağlantı\]\(https:\/\/example\.com\/\[1\]\/\[@libkey\]\) dokunulmamalıdır\./);
	assert.match(assembledMd, /\/\/ Kod bloğu içindeki \[1\] ve \[@libkey\] asla değişmemeli/);
	assert.match(assembledMd, /const arr = \[1, 2\];/);

	// Tek birleşik Kaynakça (4 tekil kaynak: 1=Alpha, 2=Beta, 3=Gamma, 4=Delta)
	assert.equal((assembledMd.match(/^## Kaynakça$/gmu) ?? []).length, 1);
	const bibSection = assembledMd.slice(assembledMd.indexOf("## Kaynakça"));
	assert.match(bibSection, /^1\..*10\.1000\/alpha/mu);
	assert.match(bibSection, /^2\..*10\.1000\/beta/mu);
	assert.match(bibSection, /^3\..*10\.1000\/gamma/mu);
	assert.match(bibSection, /^4\..*10\.1000\/delta/mu);
	assert.doesNotMatch(bibSection, /^5\./mu);

	// Provenance ve DOCX uyumlu inventory JSON
	const provMd = readFileSync(join(workspace, result.provenancePath), "utf8");
	assert.match(provMd, /Tekil kaynak:\*\* 4/);
	assert.match(provMd, /@bilinmeyen2026/);

	const inv = JSON.parse(readFileSync(join(workspace, result.inventoryPath), "utf8"));
	assert.equal(inv.schemaVersion, 1);
	assert.equal(inv.slug, init.slug);
	assert.equal(inv.sources.length, 4);
	assert.equal(inv.records.length, 4);
	assert.equal(inv.sources[0].doi, "10.1000/alpha");
	assert.equal(inv.sources[0].citekey, "libkey");
	assert.equal(inv.sources[3].doi, "10.1000/delta");
	assert.equal(inv.sources[3].citekey, "libonly");

	const statusAfter = thesisStatus({ workspace, slug: init.slug });
	assert.equal(statusAfter.assembled, true);

	// P0-1/P0-3 DOCX ayrıştırıcısıyla uçtan uca uyumluluk (multi-H1 + etik meta + inventory.records)
	const docxIr = parseKatipWorkspace({ workspace, slug: `${init.slug}-tez` });
	assert.equal(docxIr.title, "Çok Bölümlü Araştırma Tezi");
	assert.equal(docxIr.metadata.etikBeyani, "İTÜ Etik Kurulu 2026/42 sayılı karar ile onaylanmıştır.");
	assert.equal(docxIr.metadata.yazar, "Zeynep Demir");
	assert.equal(docxIr.sources.length, 4);
	assert.ok(docxIr.sections.some((s) => s.level === 1 && s.title === "1. Giriş"));
	assert.ok(docxIr.sections.some((s) => s.level === 1 && s.title === "2. Literatür Taraması"));
});

test("assembleThesis URL ve başlık tekilleştirmesi, ardışık olmayan aralık eşlemesi ve bolum-*.md otomatik keşfini destekler", () => {
	const workspace = createWorkspace();
	const dir = thesisWorkspaceDir(workspace, "url-baslik-tez");
	mkdirSync(dir, { recursive: true });
	// chapters alanı belirtilmeden bolum-*.md sırasıyla okunabilmeli
	writeFileSync(
		join(dir, "tez.json"),
		JSON.stringify({ schemaVersion: 1, slug: "url-baslik-tez", title: "Otomatik Bölüm Keşfi" }, null, 2),
		"utf8",
	);
	writeFileSync(
		join(dir, "bolum-01-giris.md"),
		[
			"# Giriş Bölümü",
			"",
			"Web kaynağı [1] ve başlıklı kaynak [2] incelendi.",
			"",
			"## Kaynaklar",
			"",
			"[1] Kaya, A. (2024). Açık Veri Rehberi. https://Example.ORG/open-data/",
			"[2] Demir, B. (2023). Yerel Derlem Yöntemleri. Dergi.",
			"",
		].join("\n"),
		"utf8",
	);
	writeFileSync(
		join(dir, "bolum-02-yontem.md"),
		[
			"# Yöntem Bölümü",
			"",
			"Ardışık olmayan aralık [1-3] burada yeniden eşlenmelidir.",
			"",
			"## Kaynaklar",
			"",
			"1. Demir, B. (2023). Yerel Derlem Yöntemleri. Dergi.",
			"2. Yeni, C. (2025). Özgün Yöntem. https://example.org/new-method",
			"3. Kaya, A. (2024). Açık Veri Rehberi. https://example.org/open-data",
			"",
		].join("\n"),
		"utf8",
	);

	const res = assembleThesis({ workspace, slug: "url-baslik-tez" });
	assert.equal(res.chapterCount, 2);
	assert.equal(res.totalSources, 5);
	assert.equal(res.dedupedSources, 3);
	const md = readFileSync(join(workspace, res.outputPath), "utf8");
	// Ch2'de 1->2 (Demir), 2->3 (Yeni), 3->1 (Kaya) => ardışık olmadığından [2, 3, 1]
	assert.match(md, /Ardışık olmayan aralık \[2, 3, 1\] burada yeniden eşlenmelidir\./);
	assert.match(md, /^# Giriş Bölümü$/mu);
	assert.match(md, /^# Yöntem Bölümü$/mu);
});

test("assembleThesis etik beyanları manifestte yoksa uydurma metin eklemez", () => {
	const workspace = createWorkspace();
	initThesisWorkspace({ workspace, slug: "sade-tez", title: "Sade Tez" });
	writeFileSync(join(thesisWorkspaceDir(workspace, "sade-tez"), "bolum-01-giris.md"), "# 1. Giriş\n\nKısa metin.\n", "utf8");
	const res = assembleThesis({ workspace, slug: "sade-tez" });
	const md = readFileSync(join(workspace, res.outputPath), "utf8");
	assert.doesNotMatch(md, /Etik Kurul Onayı/);
	assert.doesNotMatch(md, /Çıkar Çatışması/);
	assert.doesNotMatch(md, /Yazar Katkı Oranı/);
});

test("handleThesisCommand baslat, durum, birlestir ve yardim alt komutlarını doğru çalıştırır", async () => {
	const workspace = createWorkspace();

	const help = await captureOutput(() => handleThesisCommand({ subcommand: "yardim", args: [], cwd: workspace }));
	assert.equal(help.code, 0);
	assert.ok(help.stdout.includes("Kullanım: katip tez"));
	assert.ok(THESIS_USAGE.includes("birlestir"));

	const missingSub = await captureOutput(() => handleThesisCommand({ subcommand: undefined, args: [], cwd: workspace }));
	assert.equal(missingSub.code, 0);

	const badSub = await captureOutput(() => handleThesisCommand({ subcommand: "gecersiz", args: [], cwd: workspace }));
	assert.equal(badSub.code, 1);
	assert.match(badSub.stderr, /Bilinmeyen tez alt komutu/);

	const started = await captureOutput(() =>
		handleThesisCommand({
			subcommand: "baslat",
			args: ["cli-tez", "--baslik", "CLI Tez Başlığı", "--yazar", "Ece Kaya", "--danisman", "Dr. Can", "--kurum", "ODTÜ"],
			cwd: workspace,
		}),
	);
	assert.equal(started.code, 0);
	assert.match(started.stdout, /outputs\/\.tez\/cli-tez/);

	const statusEmpty = await captureOutput(() => handleThesisCommand({ subcommand: "durum", args: ["cli-tez"], cwd: workspace }));
	assert.equal(statusEmpty.code, 0);
	assert.match(statusEmpty.stdout, /CLI Tez Başlığı/);
	assert.match(statusEmpty.stdout, /bolum-01-giris\.md/);

	const emptyAssemble = await captureOutput(() => handleThesisCommand({ subcommand: "birlestir", args: ["cli-tez"], cwd: workspace }));
	assert.equal(emptyAssemble.code, 1);
	assert.match(emptyAssemble.stderr, /E_THESIS_EMPTY/);

	writeFileSync(
		join(thesisWorkspaceDir(workspace, "cli-tez"), "bolum-01-giris.md"),
		"# 1. Giriş\n\nDeneysel bulgu [1].\n\n## Kaynakça\n\n1. Kaya, E. (2025). Çalışma. https://example.org/kaya\n",
		"utf8",
	);
	const assembled = await captureOutput(() => handleThesisCommand({ subcommand: "birlestir", args: ["cli-tez"], cwd: workspace }));
	assert.equal(assembled.code, 0);
	assert.match(assembled.stdout, /outputs\/cli-tez-tez\.md/);
	assert.equal(existsSync(join(workspace, "outputs", "cli-tez-tez.md")), true);
});

test("prompts/tez.md LF satır sonları, Pi parseFrontmatter ve readPromptSpecs ile uyumludur", () => {
	const appRoot = resolve(import.meta.dirname, "..");
	const raw = readFileSync(join(appRoot, "prompts", "tez.md"), "utf8");
	assert.equal(raw.includes("\r"), false, "prompts/tez.md CRLF değil LF satır sonları kullanmalıdır");

	const { frontmatter } = parseFrontmatter(raw);
	assert.equal(frontmatter.args, "<konu-veya-slug>");
	assert.equal(frontmatter.section, "Araştırma İş Akışları");
	assert.equal(frontmatter.topLevelCli, true);
	assert.match(String(frontmatter.description), /[çğıöşüÇĞİÖŞÜ]/);
	assert.equal(String(frontmatter.description).includes(":"), false);

	const specs = readPromptSpecs(appRoot);
	const tezSpec = specs.find((s) => s.name === "tez");
	assert.ok(tezSpec, "readPromptSpecs içinde tez istemi bulunamadı");
	assert.equal(tezSpec.args, "<konu-veya-slug>");
	assert.equal(tezSpec.section, "Araştırma İş Akışları");
	assert.equal(tezSpec.topLevelCli, true);
	assert.match(tezSpec.description, /[çğıöşüÇĞİÖŞÜ]/);
});
