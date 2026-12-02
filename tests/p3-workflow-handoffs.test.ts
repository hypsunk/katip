import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

import {
	formatLiveCommandHint,
	getCommandGuide,
} from "../extensions/research-tools/ui/command-guide-catalog.js";
import { readPromptSpecs } from "../metadata/commands.mjs";

const P3_PROMPTS = [
	"ozetle",
	"karsilastir",
	"oneri",
	"incele",
	"denetle",
	"tekrarla",
	"taslak",
	"gunluk",
] as const;

function readPromptBody(name: string): string {
	return readFileSync(resolve(process.cwd(), "prompts", `${name}.md`), "utf8");
}

test("all 8 P3 workflow prompts retain valid frontmatter", () => {
	const specs = new Map(readPromptSpecs(process.cwd()).map((spec) => [spec.name, spec]));

	for (const name of P3_PROMPTS) {
		const spec = specs.get(name);
		assert.ok(spec, `prompts/${name}.md frontmatter okunamadı`);
		assert.ok(spec.description.length > 10, `prompts/${name}.md açıklaması boş`);
		assert.equal(spec.topLevelCli, true, `prompts/${name}.md topLevelCli: true olmalı`);
	}
});

test("ozetle, karsilastir, and oneri persist sources via katip_kaynak and provide downstream handoffs", () => {
	const ozetle = readPromptBody("ozetle");
	assert.match(ozetle, /katip_kaynak/);
	assert.match(ozetle, /outputs\/\.library\/references\.json/);
	assert.match(ozetle, /\/karsilastir/);
	assert.match(ozetle, /\/taslak/);
	assert.match(ozetle, /\/tez/);
	assert.match(ozetle, /docKind:\s*"ozet"/);

	const karsilastir = readPromptBody("karsilastir");
	assert.match(karsilastir, /katip_kaynak/);
	assert.match(karsilastir, /outputs\/\.library\/references\.json/);
	assert.match(karsilastir, /varsayılan olarak/);
	assert.match(karsilastir, /\/taslak/);
	assert.match(karsilastir, /\/tez/);
	assert.match(karsilastir, /\/docx/);
	assert.match(karsilastir, /docKind:\s*"karsilastir"/);

	const oneri = readPromptBody("oneri");
	assert.match(oneri, /katip_kaynak/);
	assert.match(oneri, /outputs\/\.library\/references\.json/);
	assert.match(oneri, /\/tez baslat <slug> --oneri <slug>/);
	assert.match(oneri, /docKind:\s*"oneri"/);
});

test("incele, denetle, tekrarla, taslak, and gunluk close downstream workflow handoff loops", () => {
	const incele = readPromptBody("incele");
	assert.match(incele, /outputs\/<slug>-review\.md/);
	assert.match(incele, /\/taslak/);
	assert.match(incele, /\/tez/);
	assert.match(incele, /docKind:\s*"incele"/);

	const denetle = readPromptBody("denetle");
	assert.match(denetle, /outputs\/<slug>-audit\.md/);
	assert.match(denetle, /\/tekrarla/);
	assert.match(denetle, /\/incele/);
	assert.match(denetle, /\/taslak/);
	assert.match(denetle, /docKind:\s*"denetle"/);

	const tekrarla = readPromptBody("tekrarla");
	assert.match(tekrarla, /outputs\/<slug>-reproduction\.md/);
	assert.match(tekrarla, /\/deney/);
	assert.match(tekrarla, /\/taslak/);
	assert.match(tekrarla, /docKind:\s*"tekrarla"/);

	const taslak = readPromptBody("taslak");
	assert.match(taslak, /outputs\/<slug>-review\.md/);
	assert.match(taslak, /outputs\/<slug>-hizli\.md/);
	assert.match(taslak, /outputs\/<slug>-comparison\.md/);
	assert.match(taslak, /\/incele papers\/<slug>\.md/);
	assert.match(taslak, /\/docx <slug>/);
	assert.match(taslak, /docKind:\s*"taslak"/);

	const gunluk = readPromptBody("gunluk");
	assert.match(gunluk, /notes\/session-logs\//);
	assert.match(gunluk, /\/tez/);
	assert.match(gunluk, /\/taslak/);
	assert.match(gunluk, /\/literatur/);
	assert.match(gunluk, /--devam/);
});

test("ozetle guide hides raw tier/window flags in shortHint and usage while keeping flags for autocomplete", () => {
	const guide = getCommandGuide("ozetle");
	assert.ok(guide);
	assert.equal(guide.usage, "/ozetle <kaynak>");
	assert.equal(guide.shortHint, "<makale-pdf-url-veya-belge>");
	assert.equal(guide.shortHint.includes("--window-size"), false);
	assert.equal(guide.shortHint.includes("--tier"), false);
	assert.equal(guide.usage.includes("--window-size"), false);
	assert.equal(guide.usage.includes("--tier"), false);
	assert.equal(guide.flags?.length, 4);

	const liveHint = formatLiveCommandHint("/ozetle ");
	assert.equal(liveHint?.hint, "<makale-pdf-url-veya-belge>");
});
