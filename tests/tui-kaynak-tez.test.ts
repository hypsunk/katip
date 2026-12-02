import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteProvider } from "@earendil-works/pi-tui";

import { registerReferenceCommand } from "../extensions/research-tools/commands/reference-command.js";
import { createKatipCommandAutocomplete } from "../extensions/research-tools/ui/command-autocomplete.js";
import { handlePromptCommandInput } from "../extensions/research-tools/ui/command-wizard.js";
import { readThesisManifest } from "../scripts/lib/research/thesis-assembler.mjs";

type CompletionItem = { value: string; label: string; description?: string };
type RegisteredCommand = {
	description?: string;
	getArgumentCompletions?: (prefix: string) => CompletionItem[] | null;
	handler: (args: string, ctx: ExtensionContext) => Promise<void>;
};

function createPiCapture() {
	const commands = new Map<string, RegisteredCommand>();
	const pi = {
		registerCommand: (name: string, spec: RegisteredCommand) => {
			commands.set(name, spec);
		},
	} as unknown as ExtensionAPI;
	return { pi, commands };
}

function createMockCtx(overrides: {
	cwd: string;
	hasUI?: boolean;
	select?: (title: string, options: string[]) => Promise<string | undefined>;
	input?: (title: string, placeholder?: string) => Promise<string | undefined>;
	custom?: (...args: unknown[]) => Promise<unknown>;
} ) {
	const notifications: Array<{ message: string; type?: string }> = [];
	const ctx = {
		cwd: overrides.cwd,
		hasUI: overrides.hasUI ?? true,
		ui: {
			...(overrides.custom ? { custom: overrides.custom } : {}),
			select: overrides.select ?? (async () => undefined),
			input: overrides.input ?? (async () => undefined),
			notify: (message: string, type?: string) => {
				notifications.push({ message, type });
			},
		},
	} as unknown as ExtensionContext;
	return { ctx, notifications };
}

function writeSampleBib(workspace: string, fileName = "refs.bib"): void {
	writeFileSync(
		join(workspace, fileName),
		[
			"@article{yilmaz2024,",
			"  author = {Yılmaz, Ahmet and Kaya, Zeynep},",
			"  title = {Yapay Zeka Destekli Klinik Sentez},",
			"  journal = {Türk Tıp Dergisi},",
			"  year = {2024},",
			"  volume = {14},",
			"  number = {2},",
			"  pages = {10-22},",
			"  doi = {10.1038/clean.2024}",
			"}",
		].join("\n"),
		"utf8",
	);
}

function createMockProvider(): AutocompleteProvider {
	return {
		getSuggestions: async () => ({ items: [{ value: "fallback", label: "fallback" }], prefix: "" }),
		applyCompletion: (lines, cursorLine, cursorCol, item, prefix) => {
			const line = lines[cursorLine] ?? "";
			const nextLines = [...lines];
			nextLines[cursorLine] = line.slice(0, cursorCol - prefix.length) + item.value + line.slice(cursorCol);
			return { lines: nextLines, cursorLine, cursorCol: cursorCol - prefix.length + item.value.length };
		},
	};
}

test("/kaynak deterministic flow: liste, ice-aktar, coz, dogrula --cevrimdisi, yardim", async () => {
	const workspace = mkdtempSync(join(tmpdir(), "katip-tui-kaynak-"));
	try {
		mkdirSync(join(workspace, "outputs"), { recursive: true });
		writeSampleBib(workspace, "refs.bib");
		writeFileSync(join(workspace, "outputs", "draft.md"), "Klinik analiz önemlidir [@yilmaz2024].\n", "utf8");
		writeFileSync(join(workspace, "outputs", "missing.md"), "Eksik kaynak [@yok2099].\n", "utf8");

		const { pi, commands } = createPiCapture();
		registerReferenceCommand(pi);
		const cmd = commands.get("kaynak");
		assert.ok(cmd, "/kaynak command should be registered");

		// Empty library liste
		const emptyCtx = createMockCtx({ cwd: workspace });
		await cmd.handler("liste", emptyCtx.ctx);
		assert.equal(emptyCtx.notifications.at(-1)?.type, "info");
		assert.match(emptyCtx.notifications.at(-1)?.message ?? "", /boş/u);

		// ice-aktar explicit file
		const importCtx = createMockCtx({ cwd: workspace });
		await cmd.handler("ice-aktar refs.bib", importCtx.ctx);
		assert.equal(importCtx.notifications.at(-1)?.type, "info");
		assert.match(importCtx.notifications.at(-1)?.message ?? "", /1 eklendi/u);

		// liste with style and locale
		const listCtx = createMockCtx({ cwd: workspace });
		await cmd.handler("liste --stil vancouver --dil tr-TR", listCtx.ctx);
		assert.equal(listCtx.notifications.at(-1)?.type, "info");
		assert.match(listCtx.notifications.at(-1)?.message ?? "", /Toplam 1 kaynak/u);
		assert.match(listCtx.notifications.at(-1)?.message ?? "", /@yilmaz2024/u);
		assert.match(listCtx.notifications.at(-1)?.message ?? "", /Yılmaz A, Kaya Z/u);

		// coz explicit file + output
		const resolveCtx = createMockCtx({ cwd: workspace });
		await cmd.handler("coz outputs/draft.md --cikti outputs/resolved.md --stil apa --dil tr-TR", resolveCtx.ctx);
		assert.equal(resolveCtx.notifications.at(-1)?.type, "info");
		assert.match(resolveCtx.notifications.at(-1)?.message ?? "", /Çözülen kaynak: 1/u);
		assert.match(readFileSync(join(workspace, "outputs", "resolved.md"), "utf8"), /\(Yılmaz (&|ve) Kaya, 2024\)/u);

		// coz with unresolved citekey warns
		const warnCtx = createMockCtx({ cwd: workspace });
		await cmd.handler("coz outputs/missing.md --cikti outputs/missing-out.md", warnCtx.ctx);
		assert.equal(warnCtx.notifications.at(-1)?.type, "warning");
		assert.match(warnCtx.notifications.at(-1)?.message ?? "", /@yok2099/u);

		// dogrula --cevrimdisi runs offline
		const verifyCtx = createMockCtx({ cwd: workspace });
		await cmd.handler("dogrula --cevrimdisi", verifyCtx.ctx);
		assert.match(verifyCtx.notifications.at(-1)?.message ?? "", /DOI|doğrulama|Doğrulama|kayıt|kaynak/iu);

		// yardim & non-UI empty args
		const helpCtx = createMockCtx({ cwd: workspace, hasUI: false });
		await cmd.handler("yardim", helpCtx.ctx);
		assert.match(helpCtx.notifications.at(-1)?.message ?? "", /\/kaynak <alt-komut>/u);
		await cmd.handler("", helpCtx.ctx);
		assert.match(helpCtx.notifications.at(-1)?.message ?? "", /ice-aktar/u);
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});

test("/kaynak interactive TUI pickers for empty args, ice-aktar, and coz + getArgumentCompletions", async () => {
	const workspace = mkdtempSync(join(tmpdir(), "katip-tui-kaynak-ui-"));
	const prevCwd = process.cwd();
	try {
		mkdirSync(join(workspace, "outputs"), { recursive: true });
		writeSampleBib(workspace, "ornek.bib");
		writeFileSync(join(workspace, "outputs", "bolum.md"), "Bulgu [@yilmaz2024].\n", "utf8");

		const { pi, commands } = createPiCapture();
		registerReferenceCommand(pi);
		const cmd = commands.get("kaynak")!;

		// Empty args with UI opens selector and runs chosen subcommand (ice-aktar -> file picker)
		let selectStep = 0;
		const uiCtx = createMockCtx({
			cwd: workspace,
			hasUI: true,
			select: async (_title, options) => {
				selectStep += 1;
				if (selectStep === 1) return options.find((o) => o.startsWith("ice-aktar"));
				assert.ok(options.includes("ornek.bib"), "bib file should be offered in picker");
				return "ornek.bib";
			},
		});
		await cmd.handler("", uiCtx.ctx);
		assert.equal(selectStep, 2);
		assert.match(uiCtx.notifications.at(-1)?.message ?? "", /1 eklendi/u);

		// coz without file arg picks workspace markdown
		const cozUiCtx = createMockCtx({
			cwd: workspace,
			hasUI: true,
			select: async (_title, options) => {
				assert.ok(options.includes("outputs/bolum.md"));
				return "outputs/bolum.md";
			},
		});
		await cmd.handler("coz --stil numeric", cozUiCtx.ctx);
		assert.match(cozUiCtx.notifications.at(-1)?.message ?? "", /Çözülen kaynak: 1/u);

		// getArgumentCompletions
		process.chdir(workspace);
		assert.deepEqual(
			cmd.getArgumentCompletions?.("")?.map((i) => i.value),
			["panel", "liste", "ice-aktar", "coz", "dogrula", "yardim"],
		);
		assert.deepEqual(
			cmd.getArgumentCompletions?.("liste --")?.map((i) => i.value),
			["--kutuphane", "--stil", "--dil"],
		);
		assert.deepEqual(
			cmd.getArgumentCompletions?.("liste --stil ap")?.map((i) => i.value),
			["apa"],
		);
		assert.deepEqual(
			cmd.getArgumentCompletions?.("liste --dil ")?.map((i) => i.value),
			["tr-TR", "en-US"],
		);
		assert.deepEqual(
			cmd.getArgumentCompletions?.("dogrula --")?.map((i) => i.value),
			["--kutuphane", "--cevrimdisi", "--kati"],
		);
		assert.ok(cmd.getArgumentCompletions?.("ice-aktar ")?.some((i) => i.value === "ornek.bib"));
		assert.ok(cmd.getArgumentCompletions?.("coz ")?.some((i) => i.value === "outputs/bolum.md"));
	} finally {
		process.chdir(prevCwd);
		rmSync(workspace, { recursive: true, force: true });
	}
});

test("/tez deterministic subcommands (baslat, durum, birlestir, yardim) and LLM passthrough invariant", async () => {
	const workspace = mkdtempSync(join(tmpdir(), "katip-tui-tez-"));
	try {
		mkdirSync(join(workspace, "outputs"), { recursive: true });
		writeSampleBib(workspace, "refs.bib");

		// Import a reference first via /kaynak so /tez birlestir can resolve it
		const { pi, commands } = createPiCapture();
		registerReferenceCommand(pi);
		const impCtx = createMockCtx({ cwd: workspace });
		await commands.get("kaynak")!.handler("ice-aktar refs.bib", impCtx.ctx);

		// 1. /tez yardim
		const helpCtx = createMockCtx({ cwd: workspace });
		const helpRes = await handlePromptCommandInput({ text: "/tez yardim" }, helpCtx.ctx);
		assert.deepEqual(helpRes, { action: "handled" });
		assert.match(helpCtx.notifications.at(-1)?.message ?? "", /\/tez <konu-veya-slug>/u);
		assert.match(helpCtx.notifications.at(-1)?.message ?? "", /\/tez baslat/u);

		// 2. /tez baslat with quoted flags
		const initCtx = createMockCtx({ cwd: workspace });
		const initRes = await handlePromptCommandInput(
			{
				text: '/tez baslat klinik-tez --baslik "Derin Öğrenme ile Klinik Karar" --yazar "Ayşe Yılmaz" --danisman "Prof. Dr. Mehmet Kaya" --kurum "Kırşehir Ahi Evran Üniversitesi" --derece "Yüksek Lisans" --stil apa --dil tr-TR',
			},
			initCtx.ctx,
		);
		assert.deepEqual(initRes, { action: "handled" });
		assert.equal(initCtx.notifications.at(-1)?.type, "info");
		assert.match(initCtx.notifications.at(-1)?.message ?? "", /Tez çalışma alanı oluşturuldu/u);

		const manifest = readThesisManifest(workspace, "klinik-tez");
		assert.equal(manifest.title, "Derin Öğrenme ile Klinik Karar");
		assert.equal(manifest.author, "Ayşe Yılmaz");
		assert.equal(manifest.advisor, "Prof. Dr. Mehmet Kaya");
		assert.equal(manifest.university, "Kırşehir Ahi Evran Üniversitesi");
		assert.equal(manifest.degree, "Yüksek Lisans");
		assert.equal(manifest.citationStyle, "apa");
		assert.equal(manifest.locale, "tr-TR");

		// Write chapter content with a citation
		const firstChapter = join(workspace, "outputs", ".tez", "klinik-tez", manifest.chapters[0]!.file);
		writeFileSync(firstChapter, "# Giriş\n\nKlinik değerlendirme [@yilmaz2024] önemlidir.\n", "utf8");

		// 3. /tez durum with explicit slug
		const statusCtx = createMockCtx({ cwd: workspace });
		const statusRes = await handlePromptCommandInput({ text: "/tez durum klinik-tez" }, statusCtx.ctx);
		assert.deepEqual(statusRes, { action: "handled" });
		assert.equal(statusCtx.notifications.at(-1)?.type, "info");
		assert.match(statusCtx.notifications.at(-1)?.message ?? "", /Derin Öğrenme ile Klinik Karar/u);
		assert.match(statusCtx.notifications.at(-1)?.message ?? "", /Toplam sözcük/u);

		// 4. /tez durum without slug opens thesis slug picker
		const statusPickCtx = createMockCtx({
			cwd: workspace,
			select: async (_title, options) => {
				assert.deepEqual(options, ["klinik-tez"]);
				return "klinik-tez";
			},
		});
		const statusPickRes = await handlePromptCommandInput({ text: "/tez durum" }, statusPickCtx.ctx);
		assert.deepEqual(statusPickRes, { action: "handled" });
		assert.match(statusPickCtx.notifications.at(-1)?.message ?? "", /klinik-tez/u);

		// 5. /tez birlestir with --dogrula --cevrimdisi
		const assembleCtx = createMockCtx({ cwd: workspace });
		const assembleRes = await handlePromptCommandInput(
			{ text: "/tez birlestir klinik-tez --stil apa --dil tr-TR --dogrula --cevrimdisi" },
			assembleCtx.ctx,
		);
		assert.deepEqual(assembleRes, { action: "handled" });
		assert.match(assembleCtx.notifications.at(-1)?.message ?? "", /Birleştirilen tez yazıldı/u);
		const assembledPath = join(workspace, "outputs", "klinik-tez-tez.md");
		assert.ok(existsSync(assembledPath));
		assert.match(readFileSync(assembledPath, "utf8"), /\(Yılmaz (&|ve) Kaya, 2024\)/u);

		// 6. CRITICAL INVARIANT: free topic & slug passthrough to LLM workflow
		const passCtx = createMockCtx({ cwd: workspace });
		assert.deepEqual(
			await handlePromptCommandInput({ text: "/tez derin-ogrenme-tibbi-goruntu" }, passCtx.ctx),
			{ action: "continue" },
		);
		assert.deepEqual(
			await handlePromptCommandInput({ text: "/tez yapay zeka destekli klinik karar" }, passCtx.ctx),
			{ action: "continue" },
		);
		assert.equal(passCtx.notifications.length, 0);

		// 7. Empty /tez still triggers normal wizard transform
		const wizardCtx = createMockCtx({
			cwd: workspace,
			select: async (_title, options) => {
				assert.ok(options.includes("klinik-tez"));
				return "klinik-tez";
			},
		});
		assert.deepEqual(await handlePromptCommandInput({ text: "/tez" }, wizardCtx.ctx), {
			action: "transform",
			text: "/tez klinik-tez",
		});
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});

test("/tez autocomplete suggests subcommands + slugs and completes thesis slugs for durum/birlestir", async () => {
	const workspace = mkdtempSync(join(tmpdir(), "katip-tui-tez-ac-"));
	try {
		mkdirSync(join(workspace, "outputs", ".tez", "tez-alfa"), { recursive: true });
		writeFileSync(join(workspace, "outputs", ".tez", "tez-alfa", "tez.json"), "{}");
		writeFileSync(join(workspace, "outputs", "cikti-beta.md"), "# Beta");

		const provider = createKatipCommandAutocomplete(() => workspace)(createMockProvider());
		const signal = new AbortController().signal;

		const rootSuggestions = await provider.getSuggestions(["/tez "], 0, "/tez ".length, { signal });
		assert.deepEqual(
			rootSuggestions?.items.map((i) => i.value),
			["panel", "durum", "birlestir", "baslat", "yardim", "tez-alfa", "cikti-beta"],
		);

		const durumSlugs = await provider.getSuggestions(["/tez durum "], 0, "/tez durum ".length, { signal });
		assert.deepEqual(
			durumSlugs?.items.map((i) => i.value),
			["tez-alfa"],
		);

		const birlestirSlugs = await provider.getSuggestions(["/tez birlestir tez"], 0, "/tez birlestir tez".length, {
			signal,
		});
		assert.deepEqual(
			birlestirSlugs?.items.map((i) => i.value),
			["tez-alfa"],
		);

		const birlestirFlags = await provider.getSuggestions(
			["/tez birlestir tez-alfa --d"],
			0,
			"/tez birlestir tez-alfa --d".length,
			{ signal },
		);
		assert.deepEqual(
			birlestirFlags?.items.map((i) => i.value),
			["--dil", "--dogrula"],
		);
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});
