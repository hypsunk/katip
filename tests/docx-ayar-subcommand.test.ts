import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
	listWorkspaceDocxSlugs,
	registerDocxCommands,
	resolveDocxReportPath,
} from "../extensions/docx-export/commands/docx-commands.js";
import { getConfiguredDocxExport } from "../dist/docx/settings.js";

type RegisteredCmd = {
	name: string;
	description?: string;
	getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string; description?: string }> | null;
	handler: (args: string, ctx: Record<string, unknown>) => Promise<void>;
};

function setupDocxCommands() {
	const commands = new Map<string, RegisteredCmd>();
	const pi = {
		registerCommand(name: string, def: Omit<RegisteredCmd, "name">) {
			commands.set(name, { name, ...def });
		},
	};
	registerDocxCommands(pi as never);
	return {
		docx: commands.get("docx")!,
		docxAyar: commands.get("docx-ayar")!,
	};
}

function isolateAgentDir(t: test.TestContext): string {
	const dir = mkdtempSync(join(tmpdir(), "katip-docx-ayar-agent-"));
	const prev = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	t.after(() => {
		if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prev;
		rmSync(dir, { recursive: true, force: true });
	});
	return dir;
}

function createCmdCtx(cwd: string) {
	const notices: Array<{ msg: string; level: string }> = [];
	const ctx = {
		cwd,
		hasUI: false,
		ui: {
			notify(msg: string, level: string) {
				notices.push({ msg, level });
			},
			select: async () => undefined,
		},
	};
	return { ctx, notices };
}

test("/docx ayar handles status, formats (kaeu/all/off), style, locale, profile, profiller, and auto toggle", async (t) => {
	const agentDir = isolateAgentDir(t);
	const settingsPath = join(agentDir, "settings.json");
	const { docx } = setupDocxCommands();
	const { ctx, notices } = createCmdCtx(process.cwd());

	// Bare /docx ayar in non-UI mode prints status (case-insensitive)
	await docx.handler("AYAR", ctx);
	assert.equal(notices.at(-1)?.level, "info");
	assert.match(notices.at(-1)?.msg ?? "", /Biçim:/u);

	await docx.handler("ayar durum", ctx);
	assert.equal(notices.at(-1)?.level, "info");
	assert.match(notices.at(-1)?.msg ?? "", /KAEÜ Tez \(Node docx\):/u);

	await docx.handler("ayar profiller", ctx);
	assert.equal(notices.at(-1)?.level, "info");
	assert.match(notices.at(-1)?.msg ?? "", /kaeu/u);
	assert.match(notices.at(-1)?.msg ?? "", /itu/u);

	await docx.handler("ayar kaeu", ctx);
	assert.equal(notices.at(-1)?.level, "info");
	assert.equal(getConfiguredDocxExport(settingsPath).format, "kaeu");
	assert.equal(getConfiguredDocxExport(settingsPath).profile, "kaeu");

	await docx.handler("ayar all", ctx);
	assert.equal(notices.at(-1)?.level, "info");
	assert.equal(getConfiguredDocxExport(settingsPath).format, "all");

	await docx.handler("ayar stil apa", ctx);
	assert.equal(notices.at(-1)?.level, "info");
	assert.equal(getConfiguredDocxExport(settingsPath).citationStyle, "apa");

	await docx.handler("ayar dil tr-TR", ctx);
	assert.equal(notices.at(-1)?.level, "info");
	assert.equal(getConfiguredDocxExport(settingsPath).locale, "tr-TR");

	await docx.handler("ayar profil itu", ctx);
	assert.equal(notices.at(-1)?.level, "info");
	assert.equal(getConfiguredDocxExport(settingsPath).profile, "itu");

	await docx.handler("ayar otomatik kapat", ctx);
	assert.equal(notices.at(-1)?.level, "info");
	assert.equal(getConfiguredDocxExport(settingsPath).autoOnDeliver, false);

	await docx.handler("ayar otomatik ac", ctx);
	assert.equal(notices.at(-1)?.level, "info");
	assert.equal(getConfiguredDocxExport(settingsPath).autoOnDeliver, true);

	// Usage error hints point to /docx ayar (not /docx-ayar)
	await docx.handler("ayar stil", ctx);
	assert.equal(notices.at(-1)?.level, "error");
	assert.match(notices.at(-1)?.msg ?? "", /^Kullanım: \/docx ayar stil/u);

	await docx.handler("ayar dil", ctx);
	assert.equal(notices.at(-1)?.level, "error");
	assert.match(notices.at(-1)?.msg ?? "", /^Kullanım: \/docx ayar dil/u);

	await docx.handler("ayar profil", ctx);
	assert.equal(notices.at(-1)?.level, "error");
	assert.match(notices.at(-1)?.msg ?? "", /^Kullanım: \/docx ayar profil/u);

	// Format off hint points to /docx ayar
	await docx.handler("ayar off", ctx);
	assert.equal(getConfiguredDocxExport(settingsPath).format, "off");
	await docx.handler("ornek-slug", ctx);
	assert.equal(notices.at(-1)?.level, "info");
	assert.match(notices.at(-1)?.msg ?? "", /\/docx ayar/u);
	assert.doesNotMatch(notices.at(-1)?.msg ?? "", /\/docx-ayar/u);
});

test("/docx getArgumentCompletions suggests ayar first-token and delegates ayar subcommand completions", (t) => {
	const workspace = mkdtempSync(join(tmpdir(), "katip-docx-ayar-comp-"));
	t.after(() => rmSync(workspace, { recursive: true, force: true }));
	mkdirSync(join(workspace, "outputs"), { recursive: true });
	writeFileSync(join(workspace, "outputs", "ornek-rapor.md"), "# Rapor\n", "utf8");

	const prevCwd = process.cwd();
	process.chdir(workspace);
	try {
		const { docx } = setupDocxCommands();

		const firstToken = docx.getArgumentCompletions!("") ?? [];
		const ayarItem = firstToken.find((item) => item.value === "ayar" && item.label === "ayar");
		assert.ok(ayarItem, "first-token completions should include ayar");
		assert.match(ayarItem.description ?? "", /DOCX/u);
		assert.ok(firstToken.some((item) => item.label === "ornek-rapor"));

		const partialAyar = docx.getArgumentCompletions!("ay") ?? [];
		assert.ok(partialAyar.some((item) => item.value === "ayar" && item.label === "ayar"));

		// After flag, ayar should NOT be suggested
		const afterFlag = docx.getArgumentCompletions!("--tez ") ?? [];
		assert.ok(!afterFlag.some((item) => item.label === "ayar"));

		// /docx ayar <Tab> delegates to settings subcommands
		const subcommands = docx.getArgumentCompletions!("ayar ") ?? [];
		const subValues = subcommands.map((item) => item.value);
		for (const expected of [
			"ayar durum",
			"ayar profiller",
			"ayar kaeu",
			"ayar yok-tez",
			"ayar dergipark",
			"ayar both",
			"ayar all",
			"ayar off",
			"ayar profil",
			"ayar stil",
			"ayar dil",
			"ayar otomatik ac",
			"ayar otomatik kapat",
		]) {
			assert.ok(subValues.includes(expected), `missing completion ${expected}`);
		}

		// /docx ayar stil <Tab>
		const styles = docx.getArgumentCompletions!("ayar stil ") ?? [];
		assert.deepEqual(
			styles.map((item) => item.value),
			["ayar stil apa", "ayar stil isnad", "ayar stil ieee", "ayar stil numeric", "ayar stil vancouver"],
		);

		// Case-insensitive prefix /docx AYAR dil <Tab>
		const locales = docx.getArgumentCompletions!("AYAR dil ") ?? [];
		assert.deepEqual(
			locales.map((item) => item.value),
			["AYAR dil tr-TR", "AYAR dil en-US"],
		);

		// /docx ayar profil <Tab>
		const profiles = docx.getArgumentCompletions!("ayar profil ") ?? [];
		assert.ok(profiles.some((item) => item.value === "ayar profil kaeu" && item.label === "kaeu"));
		assert.ok(profiles.some((item) => item.value === "ayar profil itu" && item.label === "itu"));
	} finally {
		process.chdir(prevCwd);
	}
});

test("/docx-ayar backwards-compatible alias still delegates to handleDocxSettingsCommand", async (t) => {
	const agentDir = isolateAgentDir(t);
	const settingsPath = join(agentDir, "settings.json");
	const { docxAyar } = setupDocxCommands();
	const { ctx, notices } = createCmdCtx(process.cwd());

	await docxAyar.handler("all", ctx);
	assert.equal(notices.at(-1)?.level, "info");
	assert.equal(getConfiguredDocxExport(settingsPath).format, "all");

	await docxAyar.handler("stil ieee", ctx);
	assert.equal(notices.at(-1)?.level, "info");
	assert.equal(getConfiguredDocxExport(settingsPath).citationStyle, "ieee");

	await docxAyar.handler("otomatik kapat", ctx);
	assert.equal(notices.at(-1)?.level, "info");
	assert.equal(getConfiguredDocxExport(settingsPath).autoOnDeliver, false);
});

test("/docx discovers papers/*.md in slugs/completions and auto-binds reportPath with proper precedence", async (t) => {
	const workspace = mkdtempSync(join(tmpdir(), "katip-docx-papers-"));
	isolateAgentDir(t);
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	mkdirSync(join(workspace, "outputs", ".tez", "tez-only"), { recursive: true });
	mkdirSync(join(workspace, "papers"), { recursive: true });

	const sampleMd = "# Taslak Başlık\n\n## Özet\nKısa özet metni.\n\n## Giriş\nAna içerik paragrafı.\n\n## Kaynakça\n1. Yılmaz, A. (2024). Örnek Çalışma. https://example.org/1\n";
	writeFileSync(join(workspace, "outputs", "ortak-slug.md"), sampleMd, "utf8");
	writeFileSync(join(workspace, "papers", "ortak-slug.md"), sampleMd, "utf8");
	writeFileSync(join(workspace, "papers", "sadece-taslak.md"), sampleMd, "utf8");
	writeFileSync(join(workspace, "papers", "sadece-taslak.provenance.md"), "# Provenance\n", "utf8");
	writeFileSync(join(workspace, "outputs", ".tez", "tez-only", "tez.json"), JSON.stringify({ title: "Tez" }), "utf8");

	// 1. Discovery: !thesisOnly includes papers/*.md (excluding *.provenance.md); thesisOnly excludes papers
	const allSlugs = listWorkspaceDocxSlugs(workspace, false);
	const paperOnly = allSlugs.find((e) => e.slug === "sadece-taslak");
	assert.deepEqual(paperOnly, { slug: "sadece-taslak", hasOutput: false, hasPaper: true, hasThesis: false });
	assert.ok(!allSlugs.some((e) => e.slug.includes("provenance")));
	const shared = allSlugs.find((e) => e.slug === "ortak-slug");
	assert.deepEqual(shared, { slug: "ortak-slug", hasOutput: true, hasPaper: true, hasThesis: false });

	const thesisSlugs = listWorkspaceDocxSlugs(workspace, true);
	assert.deepEqual(
		thesisSlugs.map((e) => e.slug),
		["tez-only"],
	);

	// 2. Completions include papers/*.md labeled `taslak (papers)` and exclude on `--tez `
	const prevCwd = process.cwd();
	process.chdir(workspace);
	try {
		const { docx } = setupDocxCommands();
		const completions = docx.getArgumentCompletions!("") ?? [];
		const paperCompletion = completions.find((item) => item.value === "sadece-taslak");
		assert.ok(paperCompletion, "should suggest papers/*.md slug");
		assert.equal(paperCompletion.description, "taslak (papers)");
		assert.ok(!completions.some((item) => item.label.includes("provenance")));

		const sharedCompletion = completions.find((item) => item.value === "ortak-slug");
		assert.equal(sharedCompletion?.description, "çıktı + taslak (papers)");

		const thesisCompletions = docx.getArgumentCompletions!("--tez ") ?? [];
		assert.ok(!thesisCompletions.some((item) => item.label === "sadece-taslak"));
		assert.ok(thesisCompletions.some((item) => item.label === "tez-only"));
	} finally {
		process.chdir(prevCwd);
	}

	// 3. Precedence: explicit --rapor > --tez > outputs/<slug>.md > papers/<slug>.md
	assert.equal(
		resolveDocxReportPath(workspace, { slug: "sadece-taslak", reportPath: "custom/explicit.md" }),
		"custom/explicit.md",
	);
	assert.equal(resolveDocxReportPath(workspace, { slug: "sadece-taslak", thesisMode: true }), undefined);
	assert.equal(resolveDocxReportPath(workspace, { slug: "ortak-slug" }), undefined);
	assert.equal(resolveDocxReportPath(workspace, { slug: "sadece-taslak" }), "papers/sadece-taslak.md");

	// 4. End-to-end /docx <slug> exports papers/<slug>.md without manual --rapor
	const { docx } = setupDocxCommands();
	const { ctx, notices } = createCmdCtx(workspace);
	await docx.handler("sadece-taslak kaeu", ctx);
	assert.equal(existsSync(join(workspace, "outputs", "sadece-taslak-kaeu.docx")), true);
	assert.ok(notices.some((n) => n.msg.includes("sadece-taslak-kaeu.docx")));

	// 5. Interactive UI selection of `sadece-taslak (taslak (papers))` auto-binds papers/sadece-taslak.md
	rmSync(join(workspace, "outputs", "sadece-taslak-kaeu.docx"), { force: true });
	let seenOptions: string[] = [];
	const uiNotices: Array<{ msg: string; level: string }> = [];
	await docx.handler("", {
		cwd: workspace,
		hasUI: true,
		ui: {
			async select(_title: string, options: string[]) {
				seenOptions = options;
				return options.find((o) => o.startsWith("sadece-taslak "));
			},
			notify(msg: string, level: string) {
				uiNotices.push({ msg, level });
			},
		},
	});
	assert.ok(seenOptions.includes("sadece-taslak (taslak (papers))"));
	assert.equal(existsSync(join(workspace, "outputs", "sadece-taslak-kaeu.docx")), true);
	assert.ok(uiNotices.some((n) => n.msg.includes("sadece-taslak-kaeu.docx")));
});

