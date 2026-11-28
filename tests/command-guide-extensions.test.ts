import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { registerHelpCommand, toEditableCommandPrefix } from "../extensions/research-tools/commands/help.js";
import { registerResearchCommand } from "../extensions/research-tools/commands/research-command.js";
import { registerSearchCommand } from "../extensions/research-tools/commands/search-command.js";
import { registerServiceTierControls } from "../extensions/research-tools/ui/service-tier.js";

type CompletionItem = { value: string; label: string; description?: string };
type RegisteredCommand = {
	description?: string;
	getArgumentCompletions?: (prefix: string) => CompletionItem[] | null;
	handler: (args: string, ctx: unknown) => Promise<void>;
};

function createPiCapture() {
	const commands = new Map<string, RegisteredCommand>();
	const pi = {
		on: () => {},
		getCommands: () => [
			{ name: "literatur", description: "Literatür taraması" },
			{ name: "arama", description: "Kaynak araması" },
			{ name: "baslat", description: "Oturumu başlatır" },
		],
		registerCommand: (name: string, spec: RegisteredCommand) => {
			commands.set(name, spec);
		},
		sendMessage: () => {},
		sendUserMessage: () => {},
	};
	return { pi: pi as never, commands };
}

function createResearchStateDir(slugs: string[]): string {
	const dir = mkdtempSync(join(tmpdir(), "katip-cmd-guide-ext-"));
	const plansDir = join(dir, "outputs", ".plans");
	mkdirSync(plansDir, { recursive: true });
	for (const slug of slugs) {
		const statePath = join(plansDir, `${slug}.state.json`);
		writeFileSync(
			statePath,
			JSON.stringify({
				schema: "katip.researchState.v1",
				runId: `run-${slug}`,
				slug,
				workflow: "arastir",
				mode: "hizli",
				status: "running",
				stage: "arama",
				next: "sentez",
				activeAttempt: 1,
				revision: 1,
				completed: [],
				pendingPublication: false,
				published: null,
				createdAt: "2026-01-01T00:00:00.000Z",
				paths: { state: statePath },
			}),
			"utf8",
		);
	}
	return dir;
}

test("/arastirma getArgumentCompletions suggests subcommands and workspace slugs", () => {
	const { pi, commands } = createPiCapture();
	registerResearchCommand(pi);
	const cmd = commands.get("arastirma");
	assert.ok(cmd?.getArgumentCompletions);

	const initial = cmd.getArgumentCompletions("");
	assert.deepEqual(
		initial?.map((item) => item.value),
		["panel", "liste", "durum", "kontrol", "kanal_durum"],
	);
	assert.deepEqual(
		cmd.getArgumentCompletions("du")?.map((item) => item.value),
		["durum"],
	);
	assert.equal(cmd.getArgumentCompletions("panel "), null);
	assert.equal(cmd.getArgumentCompletions("durum slug "), null);

	const prevCwd = process.cwd();
	const workspace = createResearchStateDir(["alpha-run", "beta-run"]);
	try {
		process.chdir(workspace);
		assert.deepEqual(
			cmd.getArgumentCompletions("durum ")?.map((item) => item.value),
			["alpha-run", "beta-run"],
		);
		assert.deepEqual(
			cmd.getArgumentCompletions("kontrol al")?.map((item) => item.value),
			["alpha-run"],
		);
		assert.deepEqual(
			cmd.getArgumentCompletions("kanal_durum be")?.map((item) => item.value),
			["beta-run"],
		);
		assert.equal(cmd.getArgumentCompletions("durum nonexistent"), null);
	} finally {
		process.chdir(prevCwd);
		rmSync(workspace, { recursive: true, force: true });
	}
});

test("/arastirma durum|kontrol|kanal_durum opens select picker when slug is omitted in interactive UI", async () => {
	const { pi, commands } = createPiCapture();
	registerResearchCommand(pi);
	const handler = commands.get("arastirma")!.handler;

	const emptyDir = mkdtempSync(join(tmpdir(), "katip-cmd-guide-empty-"));
	const workspace = createResearchStateDir(["alpha-run"]);
	try {
		const emptyNotes: Array<{ message: string; type?: string }> = [];
		await handler("durum", {
			cwd: emptyDir,
			ui: {
				select: async () => undefined,
				notify: (message: string, type?: string) => emptyNotes.push({ message, type }),
			},
		});
		assert.equal(emptyNotes.at(-1)?.message, "Bu çalışma alanında kayıtlı araştırma koşusu yok.");

		const cancelNotes: Array<{ message: string; type?: string }> = [];
		await handler("kontrol", {
			cwd: workspace,
			ui: {
				select: async () => undefined,
				notify: (message: string, type?: string) => cancelNotes.push({ message, type }),
			},
		});
		assert.equal(cancelNotes.length, 0);

		const runNotes: Array<{ message: string; type?: string }> = [];
		await handler("durum", {
			cwd: workspace,
			ui: {
				select: async (_title: string, options: string[]) => options.find((o) => o.startsWith("alpha-run")),
				notify: (message: string, type?: string) => runNotes.push({ message, type }),
			},
		});
		assert.match(runNotes.at(-1)?.message ?? "", /alpha-run/);

		const minimalNotes: Array<{ message: string; type?: string }> = [];
		await handler("durum", {
			cwd: workspace,
			ui: {
				notify: (message: string, type?: string) => minimalNotes.push({ message, type }),
			},
		});
		assert.equal(minimalNotes.at(-1)?.type, "warning");
		assert.match(minimalNotes.at(-1)?.message ?? "", /Eksik ya da fazla argüman\./);
	} finally {
		rmSync(emptyDir, { recursive: true, force: true });
		rmSync(workspace, { recursive: true, force: true });
	}
});

test("/hizmet-katmani getArgumentCompletions suggests tiers and temizle on first token only", () => {
	const { pi, commands } = createPiCapture();
	registerServiceTierControls(pi);
	const cmd = commands.get("hizmet-katmani");
	assert.ok(cmd?.getArgumentCompletions);

	const all = cmd.getArgumentCompletions("");
	assert.deepEqual(
		all?.map((item) => item.value),
		["auto", "default", "flex", "priority", "standard_only", "temizle"],
	);
	assert.ok(all?.every((item) => Boolean(item.description)));
	assert.deepEqual(
		cmd.getArgumentCompletions("pr")?.map((item) => item.value),
		["priority"],
	);
	assert.deepEqual(
		cmd.getArgumentCompletions("te")?.map((item) => item.value),
		["temizle"],
	);
	assert.equal(cmd.getArgumentCompletions("auto "), null);
	assert.equal(cmd.getArgumentCompletions("auto extra"), null);
});

test("/arama getArgumentCompletions suggests flags on -- prefix without blocking normal queries", () => {
	const { pi, commands } = createPiCapture();
	registerSearchCommand(pi);
	const cmd = commands.get("arama");
	assert.ok(cmd?.getArgumentCompletions);

	const flags = cmd.getArgumentCompletions("trdizin --");
	assert.deepEqual(
		flags?.map((item) => item.value),
		["--sayfa", "--oku", "--kaydet"],
	);
	assert.ok(flags?.every((item) => Boolean(item.description)));
	assert.deepEqual(
		cmd.getArgumentCompletions("trdizin makine --o")?.map((item) => item.value),
		["--oku"],
	);
	assert.equal(cmd.getArgumentCompletions("trdizin "), null);
	assert.equal(cmd.getArgumentCompletions("trdizin makine ogrenmesi"), null);
});

test("/yardim toEditableCommandPrefix strips placeholders and places clean prefix into editor", async () => {
	assert.equal(toEditableCommandPrefix("/literatur <konu> [kip:...]"), "/literatur ");
	assert.equal(toEditableCommandPrefix("/arama [kaynak] ..."), "/arama ");
	assert.equal(toEditableCommandPrefix("/baslat"), "/baslat");

	const { pi, commands } = createPiCapture();
	registerHelpCommand(pi);
	const handler = commands.get("yardim")!.handler;

	let editorText = "";
	const notes: Array<{ message: string; type?: string }> = [];
	await handler("", {
		ui: {
			select: async (_title: string, items: string[]) => items.find((line) => line.startsWith("/literatur ")),
			setEditorText: (text: string) => {
				editorText = text;
			},
			notify: (message: string, type?: string) => notes.push({ message, type }),
		},
	});

	assert.equal(editorText, "/literatur ");
	assert.equal(notes.at(-1)?.message, "/literatur düzenleyiciye yerleştirildi.");
});
