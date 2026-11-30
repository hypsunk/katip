import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { readPromptSpecs } from "../metadata/commands.mjs";

const promptsDir = join(import.meta.dirname, "..", "prompts");

test("15 komut şablonu katalogda kayıtlı ve iki uzun iş akışı keşfi devreder", () => {
	const specs = readPromptSpecs(join(promptsDir, ".."));
	assert.equal(specs.length, 15);
	assert.equal(new Set(specs.map((spec) => spec.name)).size, specs.length);
	for (const name of ["derinarastir", "literatur"]) {
		const prompt = readFileSync(join(promptsDir, `${name}.md`), "utf8");
		assert.match(prompt, /ana ajan.*katip_kesif_yurut/u);
		assert.match(prompt, /queryLog/u);
		assert.match(prompt, /kanal–sorgu–filtre–sayfa/u);
	}
});

test("her KATIP istem şablonu Pi'nin frontmatter ayrıştırıcısıyla okunur", () => {
	for (const file of readdirSync(promptsDir).filter((name) => name.endsWith(".md"))) {
		const text = readFileSync(join(promptsDir, file), "utf8");
		assert.doesNotThrow(
			() => parseFrontmatter(text),
			`${file} frontmatter'ı Pi tarafından ayrıştırılamadı; komut sessizce yüklenmez`,
		);
	}
});

test("literatur istemi kip ipucunu ve CLI yüzeyini taşır", () => {
	const { frontmatter } = parseFrontmatter(readFileSync(join(promptsDir, "literatur.md"), "utf8"));
	assert.match(String(frontmatter.args), /kip:/);
	assert.equal(frontmatter.topLevelCli, true);
});

test("araştırma ve tarama istemleri standartlaştırılmış ASCII slug kuralını içerir", () => {
	for (const file of ["arastir.md", "derinarastir.md", "literatur.md", "scrape.md"]) {
		const text = readFileSync(join(promptsDir, file), "utf8");
		assert.match(text, /ğ→g, ü→u, ş→s, ı\/İ→i, ö→o, ç→c/, `${file} Türkçe ASCII slug dönüşümünü içermeli`);
		assert.match(text, /2–5 somut çekirdek terim/, `${file} 2–5 çekirdek terim slug kuralını içermeli`);
	}
});

test("arastir, derinarastir ve literatur istemleri geniş hatırlama için sorgu kurallarını taşır", () => {
	for (const file of ["arastir.md", "derinarastir.md", "literatur.md"]) {
		const text = readFileSync(join(promptsDir, file), "utf8");
		assert.match(text, /extraEnglishQueries/, `${file} extraEnglishQueries kullanımını yönergelemeli`);
		assert.match(text, /2–4 çekirdek kavram/, `${file} 2–4 çekirdek kavram kuralını içermeli`);
		assert.match(text, /6\+ sözcüğ/, `${file} 6+ sözcük strict-AND uyarısını içermeli`);
		assert.match(text, /turkishDirect/, `${file} turkishDirect yönergesini içermeli`);
		assert.match(text, /turkishSynonym/, `${file} turkishSynonym yönergesini içermeli`);
		assert.match(text, /yearFrom`?\s*\/\s*`?yearTo/, `${file} yearFrom/yearTo kullanım sınırını içermeli`);
	}
});

test("scrape istemi 2-4 sözcüklü TR/EN sorgu ve tarih süzgeci kurallarına uyumludur", () => {
	const scrape = readFileSync(join(promptsDir, "scrape.md"), "utf8");
	assert.match(scrape, /2–4 çekirdek kavram/);
	assert.match(scrape, /6\+ sözcüğ/);
	assert.match(scrape, /turkishDirect/);
	assert.match(scrape, /turkishSynonym/);
	assert.match(scrape, /englishDirect/);
	assert.match(scrape, /englishSynonym/);
	assert.match(scrape, /yearFrom`?\s*\/\s*`?yearTo/);
});
