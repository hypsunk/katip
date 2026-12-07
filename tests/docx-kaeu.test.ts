import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { convertMillimetersToTwip } from "docx";
import { loadZip } from "./helpers/zip-test.js";

import { handlePublishRun } from "../extensions/research-tools/engine/research-stage-tool.js";
import { runResearchCommand } from "../src/commands/research.js";
import { validateDocx } from "../src/docx/ooxml.js";
import { loadDocxProfile, profileToTwips } from "../src/docx/profiles.js";
import { exportLiteraturDocx } from "../src/docx/registry.js";
import { DEFAULT_DOCX_EXPORT_SETTINGS, resolveActiveDocxExport } from "../src/docx/settings.js";
import {
	computeInputDigest,
	createRun,
	publishRun,
	readRun,
	renderResearchReport,
	submitStage,
	writeFileAtomicSync,
	type ResearchSynthesis,
} from "../scripts/lib/research/index.mjs";

const APP_ROOT = process.cwd();

async function createKaeuLiteraturFixture(publishNow: boolean): Promise<{ workspace: string; slug: string; settingsPath: string }> {
	const workspace = mkdtempSync(join(tmpdir(), "katip-kaeu-"));
	mkdirSync(join(workspace, "outputs", ".drafts"), { recursive: true });
	const settingsPath = join(workspace, "settings.json");
	const run = createRun({
		workspace,
		workflow: "literatur",
		mode: "hizli",
		topic: "Yoğun Bakım Hemşireliğinde Klinik Karar Destek Sistemleri",
	});
	const { slug } = run;

	const sources = [
		{
			id: "R1",
			title: "Çok Merkezli Yoğun Bakım Beslenme ve Triyaj Değerlendirmesi",
			url: "https://doi.org/10.5336/healthsci.2025.1001",
			authors: ["Ömer Demir", "Şeyma Çelik", "İbrahim Güneş", "Ümit Işık", "Çağrı Aydın", "Fatma Şahin", "Ali Kaya", "Zeynep Arslan"],
			year: 2025,
			venue: "Türkiye Klinikleri Sağlık Bilimleri Dergisi",
			volume: "10",
			issue: "1",
			pages: "12-24",
			doi: "10.5336/healthsci.2025.1001",
			integrity: "clean",
		},
		{
			id: "R2",
			title: "Hemşirelik Öğrencilerinde Klinik Stres ve Karar Verme Düzeyi",
			url: "https://doi.org/10.1234/ahd.2024.02",
			authors: ["Ahmet Yılmaz", "Ayşe Kaya"],
			year: 2024,
			venue: "Anadolu Hemşirelik Dergisi",
			volume: "14",
			issue: "2",
			pages: "45-58",
			doi: "10.1234/ahd.2024.02",
			integrity: "clean",
		},
	];

	writeFileAtomicSync(
		join(workspace, `outputs/.drafts/${slug}-inventory.json`),
		JSON.stringify({
			schemaVersion: 1,
			slug,
			topic: run.topic,
			createdAt: "2026-11-27T10:00:00.000Z",
			updatedAt: "2026-11-27T10:00:00.000Z",
			queries: { englishQuery: "intensive care nursing clinical decision support", turkishDirect: "yoğun bakım hemşireliği", turkishSynonym: null, extraEnglishQueries: [] },
			channelStats: [{ channel: "pubmed", status: "ok", returned: 2, detail: "" }],
			queryLog: [],
			rawCount: 2,
			duplicates: 0,
			records: sources.map((s) => ({
				recordId: s.id,
				title: s.title,
				authors: s.authors,
				year: s.year,
				venue: s.venue,
				volume: s.volume,
				issue: s.issue,
				pages: s.pages,
				abstract: "Klinik uygulamalarda GRADE ve PRISMA tabanlı kanıt özeti.",
				citationCount: 12,
				doi: s.doi,
				arxivId: null,
				pmid: null,
				pmcid: null,
				url: s.url,
				doiUrl: s.url,
				openAccessPdf: null,
				scidbPdf: null,
				scidbStatus: "n/a",
				arxivDoiStatus: "n/a",
				unpaywallStatus: "n/a",
				doiResolution: "existing",
				integrity: "clean",
				integrityNotices: [],
				sources: ["pubmed"],
				effectiveIndexes: ["pubmed"],
				preprintOfDoi: null,
				publishedVersionDoi: null,
			})),
		}),
	);

	for (const stage of ["plan", "evidence"] as const) {
		const rel = `outputs/.drafts/${slug}-${stage}-a1.proposed.json`;
		writeFileAtomicSync(join(workspace, rel), JSON.stringify({ schemaVersion: 1, stage, attempt: 1 }));
		await submitStage({ workspace, slug, stage, attempt: 1, proposalPath: rel, inputDigest: computeInputDigest(readRun(workspace, slug), stage, 1) });
	}

	const synthesis: ResearchSynthesis = {
		schemaVersion: 1,
		title: "Yoğun Bakım Hemşireliğinde Klinik Karar Destek Sistemleri",
		profile: "hizli",
		executiveSummary: ["Bu çalışma yoğun bakım hemşireliğinde klinik karar destek sistemlerinin DOI ve PRISMA temelli bulgularını sentezler [1, 2]."],
		sections: [
			{
				title: "Karşılaştırmalı Çalışma Özeti",
				blocks: [{
					kind: "context",
					text: "İlk olarak çok merkezli beslenme çalışması [1], ardından hemşirelik öğrencisi değerlendirmesi [2] GRADE ölçütleriyle incelenmiştir.",
					table: {
						headers: ["Çalışma", "Yöntem", "Örneklem", "Ana Bulgu", "Sınırlılık"],
						rows: [
							["Demir ve ark. (2025)", "Çok merkezli", "n=480", "Hata oranı %22 azaldı", "Kısa izlem"],
							["Yılmaz ve Kaya (2024)", "Kesitsel", "n=215", "Karar süresi kısaldı", "Tek merkez"],
						],
						artifactRefs: [`outputs/.drafts/${slug}-inventory.json`],
					},
				}],
			},
			{
				title: "Yöntem ve Tarama Özeti",
				blocks: [{
					kind: "context",
					text: "Tarama sürecinde PRISMA 2020 ve TR Dizin indeks kayıtları kullanılmıştır.",
					table: {
						headers: ["Ölçüt", "Sayı"],
						rows: [["Tanımlanan kayıt", "24"], ["Dahil edilen çalışma", "2"]],
						artifactRefs: [`outputs/.drafts/${slug}-inventory.json`],
					},
				}],
			},
		],
	};

	const rendered = renderResearchReport({
		slug,
		workflow: "literatur",
		topic: run.topic,
		synthesis,
		sources,
		channelStats: [{ channel: "pubmed", status: "ok", returned: 2, detail: "" }],
		queryLog: [],
	});

	const draftMdRel = `outputs/.drafts/${slug}-draft-a1.md`;
	const draftPropRel = `outputs/.drafts/${slug}-draft-a1.proposed.json`;
	writeFileAtomicSync(join(workspace, draftMdRel), rendered.final);
	writeFileAtomicSync(join(workspace, `outputs/.drafts/${slug}-verification.md`), rendered.verification);
	writeFileAtomicSync(join(workspace, draftPropRel), JSON.stringify({ schemaVersion: 1, stage: "draft", attempt: 1, markdown: rendered.final, synthesis }));
	const afterDraft = await submitStage({ workspace, slug, stage: "draft", attempt: 1, proposalPath: draftPropRel, inputDigest: computeInputDigest(readRun(workspace, slug), "draft", 1) });
	const draftHash = afterDraft.steps.at(-1)!.commitHash;

	const verifyPropRel = `outputs/.drafts/${slug}-verify-a1.proposed.json`;
	writeFileAtomicSync(join(workspace, verifyPropRel), JSON.stringify({ schemaVersion: 1, stage: "verify", attempt: 1, candidateDigest: draftHash, markdown: draftMdRel, synthesis }));
	await submitStage({ workspace, slug, stage: "verify", attempt: 1, proposalPath: verifyPropRel, inputDigest: computeInputDigest(readRun(workspace, slug), "verify", 1) });

	const reviewPropRel = `outputs/.drafts/${slug}-review-a1.proposed.json`;
	writeFileAtomicSync(
		join(workspace, reviewPropRel),
		JSON.stringify({
			schemaVersion: 1,
			stage: "review",
			attempt: 1,
			candidateDigest: draftHash,
			review: { schemaVersion: 1, summary: "Doğrulama tamamlandı.", strengths: [], findings: [], questions: [], decision: "Yayınlanabilir", revisionPlan: [] },
		}),
	);
	await submitStage({ workspace, slug, stage: "review", attempt: 1, proposalPath: reviewPropRel, inputDigest: computeInputDigest(readRun(workspace, slug), "review", 1) });

	if (publishNow) {
		await publishRun({ workspace, slug, files: { final: rendered.final, provenance: rendered.provenance, verification: rendered.verification } });
	}
	return { workspace, slug, settingsPath };
}

async function readDocxXmlParts(docxPath: string): Promise<{ documentXml: string; stylesXml: string; plainText: string }> {
	const zip = loadZip(readFileSync(docxPath));
	const documentXml = await zip.file("word/document.xml")!.async("string");
	const stylesXml = (await zip.file("word/styles.xml")?.async("string")) ?? "";
	const plainText = documentXml.replace(/<[^>]+>/gu, " ").replace(/&amp;/gu, "&").replace(/&lt;/gu, "<").replace(/&gt;/gu, ">").replace(/\s+/gu, " ");
	return { documentXml, stylesXml, plainText };
}

test("loadDocxProfile loads kaeu and aliases with exact university-wide KAEÜ rules", () => {
	assert.equal(DEFAULT_DOCX_EXPORT_SETTINGS.format, "kaeu");
	assert.equal(DEFAULT_DOCX_EXPORT_SETTINGS.autoOnDeliver, true);
	assert.equal(DEFAULT_DOCX_EXPORT_SETTINGS.profile, "kaeu");
	const kaeu = loadDocxProfile({ profile: "kaeu", appRoot: APP_ROOT });
	for (const alias of ["kaeu-sbe", "ahievran", "ahi-evran", "kirsehir"]) {
		assert.deepEqual(loadDocxProfile({ profile: alias, appRoot: APP_ROOT }), kaeu);
	}

	assert.equal(kaeu.id, "kaeu");
	assert.equal(kaeu.templateMode, "kaeu");
	assert.equal(kaeu.citationStyle, "vancouver");
	assert.equal(kaeu.institution.includes("Sağlık Bilimleri"), false);
	assert.deepEqual(kaeu.pageSize, { widthMm: 210, heightMm: 297 });
	assert.deepEqual(kaeu.marginsMm.portrait, { top: 25, bottom: 25, left: 30, right: 25 });
	assert.deepEqual(kaeu.marginsMm.landscape, { top: 30, bottom: 25, left: 25, right: 25 });
	assert.equal(kaeu.font.body, "Times New Roman");
	assert.equal(kaeu.font.bodySizePt, 12);
	assert.equal(kaeu.font.heading1SizePt, 14);
	assert.equal(kaeu.font.heading2SizePt, 12);
	assert.equal(kaeu.paragraph.lineSpacing, 1.5);
	assert.equal(kaeu.paragraph.spacingBeforeTwip, 200);
	assert.equal(kaeu.paragraph.spacingAfterTwip, 40);
	assert.equal(kaeu.paragraph.firstLineIndentMm, 0);
	assert.equal(kaeu.headings?.h1BeforeTwip, 1200);
	assert.equal(kaeu.headings?.h1AfterTwip, 480);
	assert.equal(kaeu.headings?.h2BeforeTwip, 480);
	assert.equal(kaeu.headings?.h2AfterTwip, 120);
	assert.equal(kaeu.pageNumbering?.frontMatterStart, 4);
	assert.equal(kaeu.pageNumbering?.fontSizePt, 10);
	assert.equal(kaeu.pageNumbering?.bold, true);
	assert.equal(kaeu.tables?.style, "three-line");
	assert.equal(kaeu.tables?.chapterNumbering, true);
	assert.equal(kaeu.tables?.captionSeparator, ":");

	const twips = profileToTwips(kaeu);
	assert.equal(twips.portraitMarginsTwip.left, convertMillimetersToTwip(30));
	assert.equal(twips.portraitMarginsTwip.top, convertMillimetersToTwip(25));
	assert.equal(twips.lineTwip, 360);
	assert.equal(twips.firstLineIndentTwip, 0);
});

test("exportLiteraturDocx with first-class format kaeu creates outputs/<slug>-kaeu.docx and satisfies all KAEÜ OOXML rules", async (t) => {
	const { workspace, slug } = await createKaeuLiteraturFixture(true);
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	const runRes = await exportLiteraturDocx({ workspace, slug, formats: ["kaeu"], appRoot: APP_ROOT });
	assert.equal(runRes.ok, true, JSON.stringify(runRes.errors));
	assert.equal(runRes.format, "kaeu");
	assert.equal(runRes.results.length, 1);

	const outPath = runRes.results[0]!.outputPath;
	assert.equal(outPath, join(workspace, "outputs", `${slug}-kaeu.docx`));
	assert.equal(existsSync(outPath), true);
	assert.equal(runRes.results[0]!.pluginId, "kaeu");
	assert.equal(runRes.results[0]!.profileId, "kaeu");
	assert.equal(runRes.results[0]!.citationStyle, "vancouver");

	const validation = await validateDocx(outPath);
	assert.equal(validation.ok, true, validation.errors.join("; "));
	assert.equal(validation.hasUpdateFields, true);
	assert.equal(validation.turkishCharsPresent, true);
	assert.equal(validation.pageNumberFormats.includes("lowerRoman"), true);
	assert.equal(validation.pageNumberFormats.includes("decimal"), true);

	const { documentXml, stylesXml, plainText } = await readDocxXmlParts(outPath);
	const allXml = `${stylesXml}\n${documentXml}`;

	// Margins (left ~1701 twip = 30mm; top/right/bottom ~1417 twip = 25mm)
	assert.match(documentXml, /<w:pgMar\b[^>]*w:left="170[01]"[^>]*>/u);
	assert.match(documentXml, /<w:pgMar\b[^>]*w:top="141[78]"[^>]*>/u);
	assert.match(documentXml, /<w:pgMar\b[^>]*w:right="141[78]"[^>]*>/u);
	assert.match(documentXml, /<w:pgMar\b[^>]*w:bottom="141[78]"[^>]*>/u);

	// Pagination: Roman starting at iv (4) and Arabic starting at 1
	assert.match(documentXml, /<w:pgNumType\b(?=[^>]*w:fmt="lowerRoman")(?=[^>]*w:start="4")[^>]*\/?>/u);
	assert.match(documentXml, /<w:pgNumType\b(?=[^>]*w:fmt="decimal")(?=[^>]*w:start="1")[^>]*\/?>/u);

	// Body paragraphs: before 200 (10 nk), after 40 (2 nk), line 360 (1.5x), no first-line indent
	assert.match(allXml, /<w:spacing\b(?=[^>]*w:before="200")(?=[^>]*w:after="40")(?=[^>]*w:line="360")[^>]*\/?>/u);
	const normalStyleMatch = /<w:style\b[^>]*w:styleId="Normal"[^>]*>[\s\S]*?<\/w:style>/u.exec(stylesXml);
	if (normalStyleMatch) assert.doesNotMatch(normalStyleMatch[0], /w:firstLine="[1-9]/u);

	// H1 (14 pt = 28, 60/24 nk = 1200/480) & H2 (12 pt = 24, 24/6 nk = 480/120)
	assert.match(allXml, /<w:sz\b[^>]*w:val="28"[^>]*\/?>/u);
	assert.match(allXml, /<w:spacing\b(?=[^>]*w:before="1200")(?=[^>]*w:after="480")[^>]*\/?>/u);
	assert.match(allXml, /<w:sz\b[^>]*w:val="24"[^>]*\/?>/u);
	assert.match(allXml, /<w:spacing\b(?=[^>]*w:before="480")(?=[^>]*w:after="120")[^>]*\/?>/u);

	// University-wide KAEÜ header (not hardcoded to Sağlık Bilimleri Enstitüsü)
	assert.equal(plainText.includes("SAĞLIK BİLİMLERİ ENSTİTÜSÜ"), false);
	const requiredSections = [
		"KIRŞEHİR AHİ EVRAN ÜNİVERSİTESİ", "KABUL VE ONAY",
		"ETİK BEYAN VE ARAŞTIRMA FONU DESTEĞİ", "ÖNSÖZ", "İÇİNDEKİLER", "TABLO LİSTESİ",
		"ŞEKİL LİSTESİ", "SİMGE VE KISALTMA LİSTESİ", "ÖZET", "ABSTRACT",
		"1. GİRİŞ", "2. GENEL BİLGİLER", "3. GEREÇ VE YÖNTEM", "4. BULGULAR",
		"5. TARTIŞMA VE SONUÇ", "KAYNAKLAR", "EKLER", "EK-1:", "ÖZGEÇMİŞ",
	];
	for (const heading of requiredSections) {
		assert.ok(plainText.includes(heading), `KAEÜ bölümü eksik: "${heading}"`);
	}

	// Chapter-numbered captions "Tablo X.Y:" above 3-line vertical-borderless tables
	assert.match(plainText, /Tablo\s+\d+\.\d+\s*:/u);
	assert.match(documentXml, /<w:insideV\b[^>]*w:val="none"[^>]*\/?>/u);

	// Vancouver bibliography: appearance order (Demir 1. -> Yılmaz 2.) and "ve ark." for >6 authors
	const bibIdx = plainText.indexOf("KAYNAKLAR");
	assert.ok(bibIdx >= 0);
	const bibSection = plainText.slice(bibIdx);
	const demirPos = bibSection.indexOf("Demir Ö");
	const yilmazPos = bibSection.indexOf("Yılmaz A");
	assert.ok(demirPos >= 0, "Vancouver kaynakçasında ilk kaynak (Demir Ö) bulunmalı");
	assert.ok(yilmazPos > demirPos, "Vancouver kaynakçası görünüm sırasını korumalı (Demir -> Yılmaz)");
	assert.ok(bibSection.includes("ve ark."), "6+ yazarlı Türkçe kaynakta 've ark.' yer almalı");
});

test("default /literatur teslim (handlePublishRun and CLI) auto-generates outputs/<slug>-kaeu.docx and honors env overrides", async (t) => {
	const prevProfile = process.env.KATIP_DOCX_PROFILE;
	const prevFormat = process.env.KATIP_DOCX_FORMAT;
	delete process.env.KATIP_DOCX_PROFILE;
	delete process.env.KATIP_DOCX_FORMAT;
	t.after(() => {
		if (prevProfile === undefined) delete process.env.KATIP_DOCX_PROFILE;
		else process.env.KATIP_DOCX_PROFILE = prevProfile;
		if (prevFormat === undefined) delete process.env.KATIP_DOCX_FORMAT;
		else process.env.KATIP_DOCX_FORMAT = prevFormat;
	});

	// 1. handlePublishRun default settings -> outputs/<slug>-kaeu.docx
	const chatFix = await createKaeuLiteraturFixture(false);
	t.after(() => rmSync(chatFix.workspace, { recursive: true, force: true }));
	const pubOutcome = await handlePublishRun({ workspace: chatFix.workspace, slug: chatFix.slug, settingsPath: chatFix.settingsPath, appRoot: APP_ROOT });
	assert.equal(pubOutcome.ok, true);
	assert.deepEqual(pubOutcome.details.docxWritten, [`outputs/${chatFix.slug}-kaeu.docx`]);
	const chatDocx = join(chatFix.workspace, `outputs/${chatFix.slug}-kaeu.docx`);
	assert.equal(existsSync(chatDocx), true);
	const chatParts = await readDocxXmlParts(chatDocx);
	assert.ok(chatParts.plainText.includes("KIRŞEHİR AHİ EVRAN ÜNİVERSİTESİ"));
	assert.match(chatParts.documentXml, /<w:pgNumType\b(?=[^>]*w:fmt="lowerRoman")(?=[^>]*w:start="4")[^>]*\/?>/u);

	// 2. CLI teslim default settings -> outputs/<slug>-kaeu.docx
	const cliFix = await createKaeuLiteraturFixture(false);
	t.after(() => rmSync(cliFix.workspace, { recursive: true, force: true }));
	assert.equal(await runResearchCommand({ subcommand: "teslim", args: [cliFix.slug], cwd: cliFix.workspace, settingsPath: cliFix.settingsPath, appRoot: APP_ROOT }), 0);
	const cliDocx = join(cliFix.workspace, `outputs/${cliFix.slug}-kaeu.docx`);
	assert.equal(existsSync(cliDocx), true);
	assert.ok((await readDocxXmlParts(cliDocx)).plainText.includes("KIRŞEHİR AHİ EVRAN ÜNİVERSİTESİ"));

	// 3. KATIP_DOCX_FORMAT + KATIP_DOCX_PROFILE env overrides (yok-tez + itu -> 40mm left margin = 2268 twip)
	const envFix = await createKaeuLiteraturFixture(false);
	t.after(() => rmSync(envFix.workspace, { recursive: true, force: true }));
	process.env.KATIP_DOCX_FORMAT = "yok-tez";
	process.env.KATIP_DOCX_PROFILE = "itu";
	assert.equal(resolveActiveDocxExport(envFix.settingsPath).format, "yok-tez");
	assert.equal(resolveActiveDocxExport(envFix.settingsPath).profile, "itu");
	assert.equal(await runResearchCommand({ subcommand: "teslim", args: [envFix.slug], cwd: envFix.workspace, settingsPath: envFix.settingsPath, appRoot: APP_ROOT }), 0);
	const envParts = await readDocxXmlParts(join(envFix.workspace, `outputs/${envFix.slug}-yok-tez.docx`));
	assert.equal(envParts.plainText.includes("KIRŞEHİR AHİ EVRAN ÜNİVERSİTESİ"), false);
	assert.match(envParts.documentXml, /<w:pgMar\b[^>]*w:left="226[78]"[^>]*>/u);
});
