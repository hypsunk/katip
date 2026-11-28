import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const appRoot = process.cwd();

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "katip-local-skills-"));
	const source = join(root, "source");
	mkdirSync(join(source, "skills", "literature-review"), { recursive: true });
	mkdirSync(join(source, "prompts"));
	writeFileSync(join(source, "skills", "literature-review", "SKILL.md"), "# Literatür taraması\n");
	writeFileSync(join(source, "prompts", "literatur.md"), "# Kaynakları karşılaştır\n");
	writeFileSync(join(source, "AGENTS.md"), "# Araştırma kuralları\n");
	return { root, source };
}

function install(source: string, cwd: string, target?: string, codexHome?: string) {
	return process.platform === "win32"
		? spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", resolve(appRoot, "scripts/install/install-skills.ps1"), "-Source", source,
			...(target ? ["-TargetDir", target] : ["-Scope", "Codex"])], {
			cwd, encoding: "utf8", env: { ...process.env, CODEX_HOME: codexHome },
		})
		: spawnSync("sh", [resolve(appRoot, "scripts/install/install-skills.sh"), "--source", source,
			...(target ? ["--dir", target] : ["--codex"])], {
			cwd, encoding: "utf8", env: { ...process.env, CODEX_HOME: codexHome },
		});
}

test("local skills installation preserves Turkish research resources in a path with spaces", (context) => {
	const { root, source } = fixture();
	context.after(() => rmSync(root, { recursive: true, force: true }));
	const target = join(root, "installed skills");
	const result = install(source, root, target);
	assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
	assert.equal(readFileSync(join(target, "literature-review", "SKILL.md"), "utf8"), "# Literatür taraması\n");
	assert.equal(readFileSync(join(target, "prompts", "literatur.md"), "utf8"), "# Kaynakları karşılaştır\n");
	assert.equal(readFileSync(join(target, "AGENTS.md"), "utf8"), "# Araştırma kuralları\n");
});

test("both install-skills scripts succeed without CONTRIBUTING.md", (context) => {
	const ps1 = readFileSync(resolve(appRoot, "scripts/install/install-skills.ps1"), "utf8");
	const sh = readFileSync(resolve(appRoot, "scripts/install/install-skills.sh"), "utf8");
	assert.doesNotMatch(ps1, /CONTRIBUTING\.md/);
	assert.doesNotMatch(sh, /CONTRIBUTING\.md/);

	const { root, source } = fixture();
	context.after(() => rmSync(root, { recursive: true, force: true }));
	assert.equal(existsSync(join(source, "CONTRIBUTING.md")), false);

	const target = join(root, "without-contributing");
	const result = install(source, root, target);
	assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
	assert.equal(readFileSync(join(target, "AGENTS.md"), "utf8"), "# Araştırma kuralları\n");

	if (process.platform === "win32") {
		const gitSh = "C:\\Program Files\\Git\\bin\\sh.exe";
		if (existsSync(gitSh)) {
			const shTarget = join(root, "without-contributing-sh");
			const shResult = spawnSync(
				gitSh,
				[resolve(appRoot, "scripts/install/install-skills.sh"), "--source", source, "--dir", shTarget],
				{ cwd: root, encoding: "utf8" },
			);
			assert.equal(shResult.status, 0, `${shResult.stdout}\n${shResult.stderr}`);
			assert.equal(readFileSync(join(shTarget, "AGENTS.md"), "utf8"), "# Araştırma kuralları\n");
		}
	}
});

test("Codex skills installation uses its configured home without touching another namespace", (context) => {
	const { root, source } = fixture();
	context.after(() => rmSync(root, { recursive: true, force: true }));
	const codexHome = join(root, "codex home");
	const existing = join(codexHome, "skills", "unrelated");
	mkdirSync(existing, { recursive: true });
	writeFileSync(join(existing, "SKILL.md"), "keep me\n");
	const result = install(source, root, undefined, codexHome);
	assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
	assert.equal(readFileSync(join(codexHome, "skills", "katip", "prompts", "literatur.md"), "utf8"), "# Kaynakları karşılaştır\n");
	assert.equal(readFileSync(join(existing, "SKILL.md"), "utf8"), "keep me\n");
});

test("invalid skills source cannot erase an existing destination", (context) => {
	const { root } = fixture();
	context.after(() => rmSync(root, { recursive: true, force: true }));
	const target = join(root, "existing");
	mkdirSync(target);
	writeFileSync(join(target, "keep.txt"), "preserve\n");
	const result = install(join(root, "missing"), root, target);
	assert.notEqual(result.status, 0);
	assert.equal(readFileSync(join(target, "keep.txt"), "utf8"), "preserve\n");
});

test("skills installation refuses a destination overlapping its source", (context) => {
	const { root, source } = fixture();
	context.after(() => rmSync(root, { recursive: true, force: true }));
	const result = install(source, root, source);
	assert.notEqual(result.status, 0);
	assert.equal(existsSync(join(source, "skills", "literature-review", "SKILL.md")), true);
	assert.equal(readFileSync(join(source, "prompts", "literatur.md"), "utf8"), "# Kaynakları karşılaştır\n");
});

test("an aliased destination ancestor cannot replace the source repository", (context) => {
	const { root, source } = fixture();
	context.after(() => rmSync(root, { recursive: true, force: true }));
	const alias = join(root, "alias");
	symlinkSync(root, alias, process.platform === "win32" ? "junction" : "dir");
	writeFileSync(join(source, "repository-sentinel.txt"), "source must survive\n");
	const result = install(source, root, join(alias, "source"));
	assert.notEqual(result.status, 0);
	assert.equal(readFileSync(join(source, "repository-sentinel.txt"), "utf8"), "source must survive\n");
	assert.equal(readFileSync(join(source, "prompts", "literatur.md"), "utf8"), "# Kaynakları karşılaştır\n");
});

test("a linked resource cannot authorize replacement of its real parent", (context) => {
	const { root, source } = fixture();
	context.after(() => rmSync(root, { recursive: true, force: true }));
	const store = join(root, "store");
	mkdirSync(store);
	const resource = join(store, "skills");
	mkdirSync(resource);
	writeFileSync(join(resource, "SKILL.md"), "# Original resource\n");
	writeFileSync(join(store, "keep.txt"), "preserve store\n");
	rmSync(join(source, "skills"), { recursive: true });
	symlinkSync(resource, join(source, "skills"), process.platform === "win32" ? "junction" : "dir");
	const result = install(source, root, store);
	assert.notEqual(result.status, 0);
	assert.equal(readFileSync(join(store, "keep.txt"), "utf8"), "preserve store\n");
	assert.equal(readFileSync(join(resource, "SKILL.md"), "utf8"), "# Original resource\n");
});
