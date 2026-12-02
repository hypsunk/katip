import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { AutocompleteProvider } from "@earendil-works/pi-tui";

import { createKatipCommandAutocomplete } from "../extensions/research-tools/ui/command-autocomplete.js";
import {
	KATIP_COMMAND_GUIDES,
	LITERATUR_MODES,
	formatLiveCommandHint,
	getCommandGuide,
	listWorkspaceDocuments,
	listWorkspaceOutputSlugs,
	listWorkspaceRunSlugs,
	listWorkspaceThesisSlugs,
	validatePromptCommandInput,
} from "../extensions/research-tools/ui/command-guide-catalog.js";

function createMockProvider(): AutocompleteProvider {
	return {
		getSuggestions: async () => ({
			items: [{ value: "fallback", label: "fallback" }],
			prefix: "",
		}),
		applyCompletion: (lines, cursorLine, cursorCol, item, prefix) => {
			const line = lines[cursorLine] ?? "";
			const nextLine = line.slice(0, cursorCol - prefix.length) + item.value + line.slice(cursorCol);
			const nextLines = [...lines];
			nextLines[cursorLine] = nextLine;
			return {
				lines: nextLines,
				cursorLine,
				cursorCol: cursorCol - prefix.length + item.value.length,
			};
		},
	};
}

test("KATIP_COMMAND_GUIDES contains all 15 prompt and 11 extension commands", () => {
	const all = Object.values(KATIP_COMMAND_GUIDES);
	const prompts = all.filter((g) => g.kind === "prompt");
	const extensions = all.filter((g) => g.kind === "extension");

	assert.equal(prompts.length, 15);
	assert.equal(extensions.length, 12);
	assert.equal(all.length, 27);

	assert.equal(getCommandGuide("/gunluk")?.requiresArg, false);
	assert.equal(getCommandGuide("literatur")?.modes?.length, 6);
	assert.equal(LITERATUR_MODES.length, 6);
	assert.equal(getCommandGuide("/ozetle")?.flags?.length, 4);
	assert.equal(getCommandGuide("bilinmeyen"), undefined);

	const docxGuide = getCommandGuide("docx");
	assert.ok(docxGuide?.usage.includes("<slug|ayar>"));
	assert.ok(docxGuide?.usage.includes("kaeu"));
	assert.ok(docxGuide?.usage.includes("all"));

	const docxAyarGuide = getCommandGuide("docx-ayar");
	assert.ok(docxAyarGuide?.usage.includes("kaeu"));
	assert.ok(docxAyarGuide?.usage.includes("all"));
	assert.ok(docxAyarGuide?.shortHint.includes("/docx ayar"));

	const kaynakGuide = getCommandGuide("kaynak");
	assert.equal(kaynakGuide?.kind, "extension");
	assert.deepEqual(
		kaynakGuide?.subcommands?.map((s) => s.value),
		["liste", "ice-aktar", "coz", "dogrula"],
	);

	const tezGuide = getCommandGuide("tez");
	assert.ok(tezGuide?.usage.includes("baslat|durum|birlestir"));
	assert.ok(tezGuide?.shortHint.includes("baslat|durum|birlestir"));

	for (const extName of ["baslat", "ciktilar", "araclar", "kurulum"]) {
		assert.equal(getCommandGuide(extName)?.kind, "extension", `/${extName} rehberi eksik`);
	}
});

test("validatePromptCommandInput handles ok, missing_arg, invalid_mode, and extension commands", () => {
	assert.equal(validatePromptCommandInput("merhaba"), undefined);
	assert.equal(validatePromptCommandInput("/arastirma durum"), undefined);

	const gunluk = validatePromptCommandInput("/gunluk");
	assert.equal(gunluk?.status, "ok");

	const missing = validatePromptCommandInput("/literatur");
	assert.equal(missing?.status, "missing_arg");

	const missingTopicWithMode = validatePromptCommandInput("/literatur kip:sistemli");
	assert.equal(missingTopicWithMode?.status, "missing_arg");

	const validDefault = validatePromptCommandInput("/literatur yapay zeka");
	assert.equal(validDefault?.status, "ok");
	assert.equal(validDefault?.args, "yapay zeka");

	const validAlias = validatePromptCommandInput("/literatur yapay zeka kip:systematic");
	assert.equal(validAlias?.status, "ok");

	const invalidMode = validatePromptCommandInput("/literatur yapay zeka kip:xyz");
	assert.equal(invalidMode?.status, "invalid_mode");
	assert.equal(invalidMode?.invalidMode, "xyz");
	assert.equal(invalidMode?.cleanArgsWithoutInvalidMode, "yapay zeka");
});

test("formatLiveCommandHint returns hints and invalid mode warnings", () => {
	assert.equal(formatLiveCommandHint("normal metin"), undefined);
	assert.equal(formatLiveCommandHint("/lit"), undefined);

	const litHint = formatLiveCommandHint("/literatur");
	assert.equal(litHint?.command, "literatur");
	assert.ok(litHint?.hint.includes("kip:konu|hizli|kapsam|sistemli|kulliyat|guncelle"));
	assert.equal(litHint?.warning, undefined);

	const litWarn = formatLiveCommandHint("/literatur uyku apnesi kip:xyz");
	assert.equal(
		litWarn?.warning,
		"Geçersiz kip: xyz · geçerliler: konu, hizli, kapsam, sistemli, kulliyat, guncelle",
	);

	const ozetHint = formatLiveCommandHint("/ozetle ");
	assert.equal(ozetHint?.command, "ozetle");
	assert.equal(ozetHint?.hint, "<makale-pdf-url-veya-belge>");

	const arastirmaHint = formatLiveCommandHint("/arastirma durum");
	assert.equal(arastirmaHint?.command, "arastirma");
	assert.ok(arastirmaHint?.hint.includes("durum"));
});

test("workspace readers list slugs and documents safely", () => {
	const missingDir = join(tmpdir(), `katip-nonexistent-${Date.now()}`);
	assert.deepEqual(listWorkspaceRunSlugs(missingDir), []);
	assert.deepEqual(listWorkspaceOutputSlugs(missingDir), []);
	assert.deepEqual(listWorkspaceThesisSlugs(missingDir), []);
	assert.deepEqual(listWorkspaceDocuments(missingDir), []);

	const root = mkdtempSync(join(tmpdir(), "katip-guide-ws-"));
	try {
		mkdirSync(join(root, "outputs", ".plans"), { recursive: true });
		mkdirSync(join(root, "outputs", ".tez", "ornek-tez"), { recursive: true });
		mkdirSync(join(root, "papers"), { recursive: true });
		mkdirSync(join(root, "notes"), { recursive: true });

		writeFileSync(join(root, "outputs", ".plans", "kosu-1.state.json"), "{}");
		writeFileSync(join(root, "outputs", "rapor-1.md"), "# Rapor");
		writeFileSync(join(root, "outputs", "rapor-1.provenance.md"), "# Kaynak");
		writeFileSync(join(root, "outputs", ".tez", "ornek-tez", "tez.json"), "{}");
		writeFileSync(join(root, "papers", "makale.pdf"), "pdf");
		writeFileSync(join(root, "notes", "notlar.txt"), "txt");

		assert.deepEqual(listWorkspaceRunSlugs(root), ["kosu-1"]);
		assert.deepEqual(listWorkspaceOutputSlugs(root), ["rapor-1"]);
		assert.deepEqual(listWorkspaceThesisSlugs(root), ["ornek-tez"]);
		assert.deepEqual(listWorkspaceDocuments(root), [
			"outputs/rapor-1.md",
			"outputs/rapor-1.provenance.md",
			"papers/makale.pdf",
			"notes/notlar.txt",
		]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("createKatipCommandAutocomplete suggests kip modes, ozetle flags, and workspace paths", async () => {
	const root = mkdtempSync(join(tmpdir(), "katip-guide-ac-"));
	try {
		mkdirSync(join(root, "outputs", ".tez", "tez-alfa"), { recursive: true });
		mkdirSync(join(root, "papers"), { recursive: true });
		writeFileSync(join(root, "outputs", "cikti-beta.md"), "# Beta");
		writeFileSync(join(root, "outputs", ".tez", "tez-alfa", "tez.json"), "{}");
		writeFileSync(join(root, "papers", "deneme.pdf"), "pdf");

		const provider = createKatipCommandAutocomplete(() => root)(createMockProvider());
		const signal = new AbortController().signal;

		// Typing "/literatur " immediately suggests all 6 kip modes (even in workspaces with no outputs)
		const emptyLiteratur = await provider.getSuggestions(
			["/literatur "],
			0,
			"/literatur ".length,
			{ signal },
		);
		assert.equal(emptyLiteratur?.prefix, "");
		assert.deepEqual(
			emptyLiteratur?.items.map((i) => i.value),
			["kip:konu", "kip:hizli", "kip:kapsam", "kip:sistemli", "kip:kulliyat", "kip:guncelle"],
		);

		// Applying a kip completion inserts a trailing space ready for typing the topic
		const appliedKip = provider.applyCompletion(
			["/literatur "],
			0,
			"/literatur ".length,
			{ value: "kip:hizli", label: "kip:hizli" },
			"",
		);
		assert.equal(appliedKip.lines[0], "/literatur kip:hizli ");
		assert.equal(appliedKip.cursorCol, "/literatur kip:hizli ".length);

		// Multi-token slash argument completion preserves preceding subcommand tokens
		const appliedSubArg = provider.applyCompletion(
			["/arastirma durum "],
			0,
			"/arastirma durum ".length,
			{ value: "alpha-run", label: "alpha-run" },
			"durum ",
		);
		assert.equal(appliedSubArg.lines[0], "/arastirma durum alpha-run ");

		const kipSuggestions = await provider.getSuggestions(
			["/literatur uyku apnesi kip:s"],
			0,
			"/literatur uyku apnesi kip:s".length,
			{ signal },
		);
		assert.equal(kipSuggestions?.prefix, "kip:s");
		assert.deepEqual(
			kipSuggestions?.items.map((i) => i.value),
			["kip:sistemli"],
		);

		const updateSuggestions = await provider.getSuggestions(
			["/literatur kip:guncelle cikti"],
			0,
			"/literatur kip:guncelle cikti".length,
			{ signal },
		);
		assert.equal(updateSuggestions?.prefix, "cikti");
		assert.deepEqual(
			updateSuggestions?.items.map((i) => i.value),
			["cikti-beta"],
		);

		const flagSuggestions = await provider.getSuggestions(
			["/ozetle papers/deneme.pdf --win"],
			0,
			"/ozetle papers/deneme.pdf --win".length,
			{ signal },
		);
		assert.equal(flagSuggestions?.prefix, "--win");
		assert.deepEqual(
			flagSuggestions?.items.map((i) => i.value),
			["--window-size"],
		);

		const docSuggestions = await provider.getSuggestions(
			["/ozetle pap"],
			0,
			"/ozetle pap".length,
			{ signal },
		);
		assert.equal(docSuggestions?.prefix, "pap");
		assert.deepEqual(
			docSuggestions?.items.map((i) => i.value),
			["papers/deneme.pdf"],
		);

		const tezSuggestions = await provider.getSuggestions(["/tez "], 0, "/tez ".length, { signal });
		assert.deepEqual(
			tezSuggestions?.items.map((i) => i.value),
			["panel", "durum", "birlestir", "baslat", "yardim", "tez-alfa", "cikti-beta"],
		);

		const fallback = await provider.getSuggestions(["/bilinmeyen "], 0, 12, { signal });
		assert.deepEqual(
			fallback?.items.map((i) => i.value),
			["fallback"],
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
