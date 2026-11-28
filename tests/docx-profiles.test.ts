import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { convertMillimetersToTwip } from "docx";

import {
	BUILTIN_DOCX_PROFILE_IDS,
	listBuiltinDocxProfiles,
	loadDocxProfile,
	profileToTwips,
} from "../src/docx/profiles.js";

const APP_ROOT = process.cwd();

test("listBuiltinDocxProfiles returns all 5 builtin profiles with existing YAML files", () => {
	const profiles = listBuiltinDocxProfiles(APP_ROOT);
	assert.deepEqual(
		profiles.map((p) => p.id),
		[...BUILTIN_DOCX_PROFILE_IDS],
	);
	assert.equal(profiles.length, 5);

	for (const summary of profiles) {
		assert.ok(summary.name.length > 0);
		assert.ok(summary.institution.length > 0);
		assert.ok(existsSync(summary.path), `Profil dosyası mevcut olmalı: ${summary.path}`);
	}

	const byId = new Map(profiles.map((p) => [p.id, p]));
	assert.equal(byId.get("yok-varsayilan")?.citationStyle, "apa");
	assert.equal(byId.get("itu")?.citationStyle, "ieee");
	assert.equal(byId.get("odtu")?.citationStyle, "apa");
	assert.equal(byId.get("hacettepe")?.citationStyle, "apa");
	assert.equal(byId.get("kaeu")?.citationStyle, "vancouver");
});

test("default yok-varsayilan profile matches existing yok-tez constants bit-for-bit", () => {
	const implicitDefault = loadDocxProfile({ appRoot: APP_ROOT });
	const explicitDefault = loadDocxProfile({ profile: "yok-varsayilan", appRoot: APP_ROOT });
	assert.deepEqual(implicitDefault, explicitDefault);

	assert.equal(implicitDefault.id, "yok-varsayilan");
	assert.equal(implicitDefault.citationStyle, "apa");
	assert.equal(implicitDefault.font.body, "Times New Roman");
	assert.equal(implicitDefault.font.mono, "Consolas");
	assert.equal(implicitDefault.font.bodySizePt, 12);
	assert.equal(implicitDefault.font.heading1SizePt, 14);
	assert.equal(implicitDefault.font.heading2SizePt, 12);
	assert.equal(implicitDefault.paragraph.lineSpacing, 1.5);
	assert.equal(implicitDefault.paragraph.firstLineIndentMm, 12.5);
	assert.equal(implicitDefault.colors.primary, "1B365D");
	assert.deepEqual(implicitDefault.marginsMm.portrait, { top: 25, bottom: 25, left: 35, right: 25 });
	assert.deepEqual(implicitDefault.marginsMm.landscape, { top: 35, bottom: 25, left: 25, right: 25 });
	assert.deepEqual(implicitDefault.frontMatterOrder, [
		"cover",
		"abstract_tr",
		"abstract_en",
		"toc",
		"list_of_tables",
		"list_of_figures",
	]);

	const twips = profileToTwips(implicitDefault);
	assert.deepEqual(twips.portraitMarginsTwip, {
		top: convertMillimetersToTwip(25),
		bottom: convertMillimetersToTwip(25),
		left: convertMillimetersToTwip(35),
		right: convertMillimetersToTwip(25),
	});
	assert.deepEqual(twips.landscapeMarginsTwip, {
		top: convertMillimetersToTwip(35),
		bottom: convertMillimetersToTwip(25),
		left: convertMillimetersToTwip(25),
		right: convertMillimetersToTwip(25),
	});
	assert.equal(twips.portraitUsableWidthTwip, convertMillimetersToTwip(150));
	assert.equal(twips.landscapeUsableWidthTwip, convertMillimetersToTwip(247));
	assert.equal(twips.firstLineIndentTwip, convertMillimetersToTwip(12.5));
	assert.equal(twips.lineTwip, 360);
	assert.equal(twips.bodySizeHalfPt, 24);
	assert.equal(twips.heading1SizeHalfPt, 28);
	assert.equal(twips.heading2SizeHalfPt, 24);
});

test("builtin university profiles (itu, odtu, hacettepe) load case-insensitively with expected rules", () => {
	const itu = loadDocxProfile({ profile: "ITU", appRoot: APP_ROOT });
	const ituTr = loadDocxProfile({ profile: "İTÜ", appRoot: APP_ROOT });
	assert.deepEqual(itu, ituTr);
	assert.equal(itu.id, "itu");
	assert.equal(itu.citationStyle, "ieee");
	assert.deepEqual(itu.marginsMm.portrait, { top: 25, bottom: 25, left: 40, right: 25 });
	assert.equal(itu.paragraph.firstLineIndentMm, 0);
	assert.equal(profileToTwips(itu).firstLineIndentTwip, 0);
	assert.equal(profileToTwips(itu).portraitUsableWidthTwip, convertMillimetersToTwip(145));

	const odtu = loadDocxProfile({ profile: "ODTU", appRoot: APP_ROOT });
	assert.equal(odtu.id, "odtu");
	assert.equal(odtu.citationStyle, "apa");
	assert.deepEqual(odtu.marginsMm.portrait, { top: 25, bottom: 25, left: 40, right: 25 });
	assert.ok(
		odtu.frontMatterOrder.indexOf("abstract_en") < odtu.frontMatterOrder.indexOf("abstract_tr"),
		"ODTÜ profilinde abstract_en, abstract_tr öğesinden önce gelmelidir",
	);

	const hacettepe = loadDocxProfile({ profile: "Hacettepe", appRoot: APP_ROOT });
	assert.equal(hacettepe.id, "hacettepe");
	assert.equal(hacettepe.citationStyle, "apa");
	assert.deepEqual(hacettepe.marginsMm.portrait, { top: 30, bottom: 25, left: 35, right: 25 });
	assert.equal(hacettepe.paragraph.firstLineIndentMm, 12.5);
	assert.equal(profileToTwips(hacettepe).firstLineIndentTwip, convertMillimetersToTwip(12.5));
});

test("custom YAML and JSON workspace profiles merge missing fields from yok-varsayilan", (t) => {
	const workspace = mkdtempSync(join(tmpdir(), "katip-docx-profile-custom-"));
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	mkdirSync(join(workspace, "profiles"), { recursive: true });
	const customYamlRel = join("profiles", "ankara.yaml");
	writeFileSync(
		join(workspace, customYamlRel),
		[
			"name: Ankara Üniversitesi Özel Profil",
			"citationStyle: isnad",
			"marginsMm:",
			"  portrait:",
			"    left: 42",
			"paragraph:",
			"  lineSpacing: 2",
			"colors:",
			"  primary: \"#2A4B7C\"",
		].join("\n"),
		"utf8",
	);

	const mergedYaml = loadDocxProfile({ profile: customYamlRel, appRoot: APP_ROOT, workspace });
	assert.equal(mergedYaml.id, "ankara");
	assert.equal(mergedYaml.name, "Ankara Üniversitesi Özel Profil");
	assert.equal(mergedYaml.citationStyle, "isnad");
	assert.equal(mergedYaml.marginsMm.portrait.left, 42);
	assert.equal(mergedYaml.marginsMm.portrait.top, 25);
	assert.deepEqual(mergedYaml.marginsMm.landscape, { top: 35, bottom: 25, left: 25, right: 25 });
	assert.equal(mergedYaml.font.body, "Times New Roman");
	assert.equal(mergedYaml.paragraph.lineSpacing, 2);
	assert.equal(mergedYaml.paragraph.firstLineIndentMm, 12.5);
	assert.equal(mergedYaml.colors.primary, "2A4B7C");
	assert.equal(profileToTwips(mergedYaml).lineTwip, 480);

	const customJsonPath = join(workspace, "custom.json");
	writeFileSync(
		customJsonPath,
		JSON.stringify({
			id: "ozel-json",
			citationStyle: "numeric",
			font: { bodySizePt: 11 },
		}),
		"utf8",
	);

	const mergedJson = loadDocxProfile({ profile: customJsonPath, appRoot: APP_ROOT, workspace });
	assert.equal(mergedJson.id, "ozel-json");
	assert.equal(mergedJson.citationStyle, "numeric");
	assert.equal(mergedJson.font.bodySizePt, 11);
	assert.equal(mergedJson.font.body, "Times New Roman");
	assert.equal(profileToTwips(mergedJson).bodySizeHalfPt, 22);
});

test("rejects directory traversal outside workspace and unknown profile IDs", (t) => {
	const parent = mkdtempSync(join(tmpdir(), "katip-docx-profile-guard-"));
	t.after(() => rmSync(parent, { recursive: true, force: true }));

	const workspace = join(parent, "ws");
	mkdirSync(workspace, { recursive: true });
	const outsideFile = join(parent, "escape.yaml");
	writeFileSync(outsideFile, "citationStyle: apa\n", "utf8");

	assert.throws(
		() => loadDocxProfile({ profile: "../escape.yaml", appRoot: APP_ROOT, workspace }),
		/çalışma alanı dışına çıkamaz/u,
	);
	assert.throws(
		() => loadDocxProfile({ profile: outsideFile, appRoot: APP_ROOT, workspace }),
		/çalışma alanı dışına çıkamaz/u,
	);
	assert.throws(
		() => loadDocxProfile({ profile: "bilinmeyen-uni", appRoot: APP_ROOT, workspace }),
		/Bilinmeyen DOCX profili/u,
	);
	assert.throws(
		() => loadDocxProfile({ profile: "yok-dosya.yaml", appRoot: APP_ROOT, workspace }),
		/bulunamadı/u,
	);
});

test("rejects invalid margins, font sizes, line spacing, citationStyle, and frontMatterOrder", (t) => {
	const workspace = mkdtempSync(join(tmpdir(), "katip-docx-profile-invalid-"));
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	const writeAndLoad = (filename: string, yamlText: string) => {
		writeFileSync(join(workspace, filename), yamlText, "utf8");
		return loadDocxProfile({ profile: filename, appRoot: APP_ROOT, workspace });
	};

	assert.throws(() => writeAndLoad("margin-low.yaml", "marginsMm:\n  portrait:\n    left: 4\n"), /5 ile 80 mm/u);
	assert.throws(() => writeAndLoad("margin-high.yaml", "marginsMm:\n  landscape:\n    top: 85\n"), /5 ile 80 mm/u);
	assert.throws(() => writeAndLoad("font-low.yaml", "font:\n  bodySizePt: 7\n"), /8 ile 24 pt/u);
	assert.throws(() => writeAndLoad("font-high.yaml", "font:\n  heading1SizePt: 26\n"), /8 ile 24 pt/u);
	assert.throws(() => writeAndLoad("line-low.yaml", "paragraph:\n  lineSpacing: 0.8\n"), /1 ile 3 satır/u);
	assert.throws(() => writeAndLoad("line-high.yaml", "paragraph:\n  lineSpacing: 3.5\n"), /1 ile 3 satır/u);
	assert.throws(() => writeAndLoad("bad-cite.yaml", "citationStyle: chicago\n"), /Geçersiz atıf stili/u);
	assert.throws(
		() => writeAndLoad("bad-fm.yaml", "frontMatterOrder:\n  - cover\n  - bilinmeyen\n"),
		/Geçersiz ön bölüm öğesi/u,
	);
	assert.throws(
		() => writeAndLoad("dup-fm.yaml", "frontMatterOrder:\n  - cover\n  - cover\n"),
		/yinelenen öğe/u,
	);
	assert.throws(() => writeAndLoad("bad-yaml.yaml", "font: [\n"), /ayrıştırılamadı/u);
});
