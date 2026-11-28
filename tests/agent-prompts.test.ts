import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { parseFrontmatter } from "@earendil-works/pi-coding-agent";

const rootDir = join(import.meta.dirname, "..");
const agentsDir = join(rootDir, ".katip", "agents");
const skillsDir = join(rootDir, "skills");
const systemMdPath = join(rootDir, ".katip", "SYSTEM.md");

const EXPECTED_AGENTS = ["researcher.md", "reviewer.md", "verifier.md"] as const;

function parseToolList(rawTools: unknown): string[] {
	if (Array.isArray(rawTools)) {
		return rawTools.map((t) => String(t).trim()).filter(Boolean);
	}
	if (typeof rawTools === "string") {
		return rawTools
			.split(",")
			.map((t) => t.trim())
			.filter(Boolean);
	}
	return [];
}

test(".katip/agents yalnızca 3 çekirdek ajanı içerir ve writer.md yoktur", () => {
	const files = readdirSync(agentsDir)
		.filter((name) => name.endsWith(".md"))
		.sort();
	assert.deepEqual(files, [...EXPECTED_AGENTS]);
	assert.equal(existsSync(join(agentsDir, "writer.md")), false);
});

test("tüm ajan dosyaları geçerli YAML frontmatter ve açık tools listesi taşır", () => {
	for (const file of EXPECTED_AGENTS) {
		const expectedName = file.replace(/\.md$/, "");
		const text = readFileSync(join(agentsDir, file), "utf8");
		const parsed = parseFrontmatter(text);
		const fm = parsed.frontmatter as Record<string, unknown>;

		assert.equal(fm.name, expectedName, `${file} frontmatter name alanı eşleşmiyor`);
		const tools = parseToolList(fm.tools);
		assert.ok(tools.length > 0, `${file} için boş olmayan tools listesi zorunlu`);
		assert.ok(tools.includes("katip_arastirma"), `${file} tools listesinde katip_arastirma olmalı`);

		assert.doesNotMatch(text, /web_enable\(\{\}\)/, `${file} listelenmemiş web_enable({}) içermemeli`);
		assert.doesNotMatch(text, /18 kanalın tamamını/, `${file} eski "18 kanalın tamamını" ifadesini içermemeli`);
		assert.doesNotMatch(
			text,
			/katip_arastirma` aracının `kanit_kontrol` işlemi/,
			`${file} eski kanit_kontrol kalıp metnini içermemeli`,
		);
	}
});

test("researcher, reviewer ve verifier ajan sözleşmeleri günceldir", () => {
	const researcher = readFileSync(join(agentsDir, "researcher.md"), "utf8");
	assert.doesNotMatch(researcher, /scripts\/lib\/research\/identity\.mjs/);
	assert.match(researcher, /harman/);
	assert.match(researcher, /28 kaynak/);
	assert.match(researcher, /extraEnglishQueries/);
	assert.match(researcher, /2–4 çekirdek kavram/);
	assert.match(researcher, /ğ→g, ü→u, ş→s, ı\/İ→i, ö→o, ç→c/);
	assert.match(researcher, /yearFrom`?\/`?yearTo/);

	const reviewer = readFileSync(join(agentsDir, "reviewer.md"), "utf8");
	assert.match(reviewer, /inceleme_kaydet/);
	assert.match(reviewer, /<belge-yolu>\.verification\.md/);

	const verifier = readFileSync(join(agentsDir, "verifier.md"), "utf8");
	assert.doesNotMatch(verifier, /kaynak_hazirla çağrısından ÖNCE/);
	assert.match(verifier, /kanit_paketi_kur/);
	assert.match(verifier, /autoRevalidate/);
});

test(".katip/SYSTEM.md 3 çekirdek ajanı listeler ve writer alt-ajanını yönergelemez", () => {
	const systemMd = readFileSync(systemMdPath, "utf8");
	assert.match(systemMd, /`researcher`/);
	assert.match(systemMd, /`verifier`/);
	assert.match(systemMd, /`reviewer`/);
	assert.doesNotMatch(systemMd, /`writer`/);
	assert.match(systemMd, /28 kaynaklı/);
});

function listSkillFiles(): string[] {
	return readdirSync(skillsDir, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => join(skillsDir, entry.name, "SKILL.md"))
		.filter((filePath) => existsSync(filePath))
		.sort();
}

test("tüm skills/*/SKILL.md dosyalarındaki Kullanılan ajanlar kayıtları .katip/agents altında tanımlıdır", () => {
	const skillFiles = listSkillFiles();
	assert.ok(skillFiles.length > 0, "skills dizininde en az bir SKILL.md bulunmalı");

	let checkedLines = 0;
	for (const skillPath of skillFiles) {
		const text = readFileSync(skillPath, "utf8");
		for (const match of text.matchAll(/^Kullanılan ajan(?:lar)?:\s*(.+)$/gmu)) {
			checkedLines += 1;
			const rawList = match[1].trim();
			const backtickNames = [...rawList.matchAll(/`([a-z0-9_-]+)`/gu)].map((m) => m[1]);
			const names =
				backtickNames.length > 0
					? backtickNames
					: rawList
							.split(",")
							.map((item) => item.replace(/\bgerektiğinde\b/giu, "").trim())
							.filter(Boolean);
			assert.ok(names.length > 0, `${skillPath}: Kullanılan ajanlar satırında ajan adı bulunamadı`);
			for (const agentName of names) {
				assert.equal(
					existsSync(join(agentsDir, `${agentName}.md`)),
					true,
					`${skillPath}: '${agentName}' ajanı .katip/agents/${agentName}.md olarak tanımlı değil`,
				);
			}
		}
	}
	assert.ok(checkedLines >= 6, "en az 6 skill dosyasında Kullanılan ajanlar satırı doğrulanmalı");
});

test("hiçbir skills/*/SKILL.md dosyası eski kanit_kontrol kalıp metnini içermez", () => {
	const skillFiles = listSkillFiles();
	assert.ok(skillFiles.length > 0, "skills dizininde en az bir SKILL.md bulunmalı");

	for (const skillPath of skillFiles) {
		const text = readFileSync(skillPath, "utf8");
		assert.doesNotMatch(
			text,
			/`katip_arastirma` aracının `kanit_kontrol` işlemi/,
			`${skillPath} eski kanit_kontrol kalıp metnini içermemeli`,
		);
	}
});
