import assert from "node:assert/strict";
import { test } from "node:test";

import { registerHelpCommand } from "../extensions/research-tools/commands/help.js";
import { hiddenCommandNames } from "../extensions/research-tools/ui/command-filter.js";
import { extensionCommandSpecs, livePackageCommandGroups, readPromptSpecs } from "../metadata/commands.mjs";

type Rendered = { title: string; items: string[] };

const promptSpecs = readPromptSpecs(process.cwd());
const ownedDescriptions = new Map<string, string>([
	...promptSpecs.map((spec) => [spec.name, spec.description] as const),
	...extensionCommandSpecs.map((spec) => [spec.name, spec.description] as const),
]);

// Runs the real /yardim handler and captures what the selector was given. KATIP
// commands report their own Turkish description (Pi reads it from the prompt or
// extension); package commands report the text the package ships, in English.
async function renderHelp(liveNames: string[], args = ""): Promise<Rendered> {
	const captured: { value?: Rendered } = {};
	let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
	const pi = {
		getCommands: () => liveNames.map((name) => ({
			name,
			description: ownedDescriptions.get(name) ?? "Package description in English",
			sourceInfo: { path: "/packages/x/index.js" },
		})),
		registerCommand: (name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
			if (name === "yardim") handler = options.handler;
		},
	} as never;
	registerHelpCommand(pi);
	assert.ok(handler, "/yardim kaydedilmedi");
	await handler(args, {
		ui: {
			select: async (title: string, items: string[]) => {
				captured.value = { title, items };
				return undefined;
			},
			setEditorText: () => {},
			notify: () => {},
		},
	});
	assert.ok(captured.value, "/yardim seçim listesi açmadı");
	return captured.value;
}

const packageNames = livePackageCommandGroups.flatMap((group) => group.commands.map((command) => command.name));
const ownedNames = [...ownedDescriptions.keys()];
const hidden = hiddenCommandNames(process.cwd());

test("/yardim lists every visible package command and none of the hidden ones", async () => {
	const { items } = await renderHelp([...ownedNames, ...packageNames]);
	for (const name of packageNames) {
		const listed = items.some((line) => line.startsWith(`/${name} `) || line.startsWith(`/${name} —`));
		if (hidden.has(name)) {
			assert.equal(listed, false, `gizli /${name} hâlâ /yardim içinde`);
		} else {
			assert.ok(listed, `/yardim içinde /${name} yok`);
		}
	}
	assert.equal(
		items.some((line) => line.startsWith("/docx-ayar ") || line.startsWith("/docx-ayar —")),
		false,
		"gizli /docx-ayar varsayılan /yardim içinde olmamalı",
	);
	assert.equal(
		items.some((line) => line.startsWith("/docparser:doctor ") || line.startsWith("/docparser:doctor —")),
		false,
		"gizli /docparser:doctor varsayılan /yardim içinde olmamalı",
	);
});

test("/yardim --tumu and /yardim tumu include hidden KATIP and package commands", async () => {
	for (const flag of ["--tumu", "tumu"]) {
		const { title, items } = await renderHelp([...ownedNames, ...packageNames], flag);
		assert.equal(title, "KATIP Yardım (Tümü)");
		for (const name of ["docparser:doctor", "docx-ayar", "subagents", "websearch"]) {
			const listed = items.some((line) => line.startsWith(`/${name} `) || line.startsWith(`/${name} —`));
			assert.ok(listed, `/yardim ${flag} içinde /${name} yok`);
		}
	}
});

test("/yardim describes package commands in Turkish instead of the package text", async () => {
	const { items } = await renderHelp([...ownedNames, ...packageNames]);
	for (const line of items.filter((entry) => !entry.startsWith("---"))) {
		const description = line.split(" — ")[1] ?? "";
		assert.notEqual(description, "Package description in English", `${line} paket metnini kullanıyor`);
		assert.match(description, /[çğıöşüÇĞİÖŞÜ]/, `${line} Türkçe açıklama taşımıyor`);
	}
});

test("removed pi-btw commands leave no BTW section behind", async () => {
	const { items } = await renderHelp([...ownedNames, ...packageNames, "btw", "btw:ask", "btw:inject", "btw:model", "side"]);
	assert.equal(items.includes("--- Yan Sohbet (BTW) ---"), false, "BTW bölümü hâlâ var");
	for (const name of ["btw", "btw:ask", "btw:inject", "btw:model", "side"]) {
		assert.equal(items.some((line) => line.startsWith(`/${name} `)), false, `kaldırılan /${name} hâlâ yardımda`);
	}
});

test("commands a package does not register are left out of /yardim", async () => {
	const { items } = await renderHelp(["arastir", "hotkeys"]);
	const listed = items.filter((line) => !line.startsWith("---"));
	assert.equal(listed.length, 2);
	assert.ok(listed.every((line) => line.startsWith("/arastir") || line.startsWith("/hotkeys")));
});
