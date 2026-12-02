import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { registerDocxCommands } from "../extensions/docx-export/commands/docx-commands.js";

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

function createWorkspaceFixture(t: test.TestContext): string {
	const root = mkdtempSync(join(tmpdir(), "katip-docx-guide-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, "outputs", ".tez", "tez-projesi"), { recursive: true });
	writeFileSync(join(root, "outputs", "yapay-zeka.md"), "# Yapay Zeka\n", "utf8");
	writeFileSync(join(root, "outputs", "yapay-zeka.provenance.md"), "# Provenance\n", "utf8");
	writeFileSync(join(root, "outputs", ".tez", "tez-projesi", "tez.json"), JSON.stringify({ title: "Tez" }), "utf8");
	return root;
}

function isolateAgentDir(t: test.TestContext): string {
	const dir = mkdtempSync(join(tmpdir(), "katip-agent-dir-"));
	const prev = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	t.after(() => {
		if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prev;
		rmSync(dir, { recursive: true, force: true });
	});
	return dir;
}

test("/docx getArgumentCompletions suggests slugs, flags, and flag values", (t) => {
	const workspace = createWorkspaceFixture(t);
	const prevCwd = process.cwd();
	process.chdir(workspace);
	try {
		const { docx } = setupDocxCommands();
		assert.ok(docx.getArgumentCompletions);

		const initial = docx.getArgumentCompletions!("") ?? [];
		const labels = initial.map((item) => item.label);
		assert.ok(labels.includes("yapay-zeka"));
		assert.ok(labels.includes("tez-projesi"));
		assert.ok(!labels.includes("yapay-zeka.provenance"));
		assert.ok(labels.includes("--stil"));
		assert.ok(labels.includes("--profil"));
		assert.ok(labels.includes("--tez"));

		const styles = docx.getArgumentCompletions!("yapay-zeka --stil ") ?? [];
		assert.deepEqual(
			styles.map((item) => item.value),
			[
				"yapay-zeka --stil apa",
				"yapay-zeka --stil isnad",
				"yapay-zeka --stil ieee",
				"yapay-zeka --stil numeric",
				"yapay-zeka --stil vancouver",
			],
		);

		const profiles = docx.getArgumentCompletions!("yapay-zeka --profil ") ?? [];
		assert.ok(profiles.some((item) => item.value === "yapay-zeka --profil kaeu" && item.label === "kaeu"));
		assert.ok(profiles.some((item) => item.value === "yapay-zeka --profil itu" && item.label === "itu"));

		const locales = docx.getArgumentCompletions!("yapay-zeka --dil tr") ?? [];
		assert.deepEqual(
			locales.map((item) => item.value),
			["yapay-zeka --dil tr-TR"],
		);
	} finally {
		process.chdir(prevCwd);
	}
});

test("/docx-ayar getArgumentCompletions suggests subcommands and values for stil, dil, and profil", () => {
	const { docxAyar } = setupDocxCommands();
	assert.ok(docxAyar.getArgumentCompletions);

	const first = docxAyar.getArgumentCompletions!("") ?? [];
	const firstValues = first.map((item) => item.value);
	for (const expected of ["durum", "profiller", "off", "yok-tez", "dergipark", "both", "profil", "stil", "dil", "otomatik ac", "otomatik kapat"]) {
		assert.ok(firstValues.includes(expected), `missing ${expected}`);
	}

	const styles = docxAyar.getArgumentCompletions!("stil ") ?? [];
	assert.deepEqual(
		styles.map((item) => item.value),
		["stil apa", "stil isnad", "stil ieee", "stil numeric", "stil vancouver"],
	);

	const locales = docxAyar.getArgumentCompletions!("dil ") ?? [];
	assert.deepEqual(
		locales.map((item) => item.value),
		["dil tr-TR", "dil en-US"],
	);

	const profiles = docxAyar.getArgumentCompletions!("profil ") ?? [];
	assert.ok(profiles.some((item) => item.value === "profil kaeu" && item.label === "kaeu"));
	assert.ok(profiles.some((item) => item.value === "profil odtu" && item.label === "odtu"));
});

test("/docx opens interactive slug selector when hasUI is true and notifies usage when hasUI is false", async (t) => {
	const workspace = createWorkspaceFixture(t);
	isolateAgentDir(t);
	const { docx } = setupDocxCommands();

	// 1. Non-UI: notifies Kullanım:
	const nonUiNotices: Array<{ msg: string; level: string }> = [];
	await docx.handler("", {
		cwd: workspace,
		hasUI: false,
		ui: {
			notify(msg: string, level: string) {
				nonUiNotices.push({ msg, level });
			},
		},
	});
	assert.equal(nonUiNotices.length, 1);
	assert.match(nonUiNotices[0].msg, /^Kullanım: \/docx <slug>/u);
	assert.equal(nonUiNotices[0].level, "info");

	// 2. UI: opens slug selector and exits silently if cancelled
	let selectTitle = "";
	let selectOptions: string[] = [];
	const uiNotices: Array<{ msg: string; level: string }> = [];
	await docx.handler("", {
		cwd: workspace,
		hasUI: true,
		ui: {
			async select(title: string, options: string[]) {
				selectTitle = title;
				selectOptions = options;
				return undefined;
			},
			notify(msg: string, level: string) {
				uiNotices.push({ msg, level });
			},
		},
	});
	assert.match(selectTitle, /seçin/u);
	assert.ok(selectOptions.some((o) => o.startsWith("yapay-zeka ")));
	assert.ok(selectOptions.some((o) => o.startsWith("tez-projesi ")));
	assert.ok(!selectOptions.some((o) => o.includes("provenance")));
	assert.equal(uiNotices.length, 0);

	// 3. UI with --tez: lists only thesis slugs
	let thesisOptions: string[] = [];
	await docx.handler("--tez", {
		cwd: workspace,
		hasUI: true,
		ui: {
			async select(_title: string, options: string[]) {
				thesisOptions = options;
				return undefined;
			},
			notify() {},
		},
	});
	assert.equal(thesisOptions.length, 1);
	assert.ok(thesisOptions[0].startsWith("tez-projesi "));
});

test("/docx-ayar stil and dil open interactive selector when value is omitted in UI mode and keep usage error in non-UI mode", async (t) => {
	const agentDir = isolateAgentDir(t);
	const { docxAyar } = setupDocxCommands();

	// Non-UI preserves Kullanım: error
	const nonUiErrors: Array<{ msg: string; level: string }> = [];
	await docxAyar.handler("stil", {
		cwd: process.cwd(),
		hasUI: false,
		ui: {
			notify(msg: string, level: string) {
				nonUiErrors.push({ msg, level });
			},
		},
	});
	assert.equal(nonUiErrors[0].level, "error");
	assert.match(nonUiErrors[0].msg, /^Kullanım: \/docx ayar stil/u);

	// UI opens selector for stil and saves
	const uiNotices: Array<{ msg: string; level: string }> = [];
	await docxAyar.handler("stil", {
		cwd: process.cwd(),
		hasUI: true,
		ui: {
			async select(_title: string, options: string[]) {
				assert.ok(options.includes("ieee"));
				return "ieee";
			},
			notify(msg: string, level: string) {
				uiNotices.push({ msg, level });
			},
		},
	});
	assert.match(uiNotices[0].msg, /ieee olarak ayarlandı/u);

	// UI opens selector for dil and saves
	await docxAyar.handler("--dil", {
		cwd: process.cwd(),
		hasUI: true,
		ui: {
			async select(_title: string, options: string[]) {
				assert.ok(options.includes("en-US"));
				return "en-US";
			},
			notify(msg: string, level: string) {
				uiNotices.push({ msg, level });
			},
		},
	});
	assert.match(uiNotices[1].msg, /en-US olarak ayarlandı/u);

	const saved = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")) as {
		docxExport: { citationStyle?: string; locale?: string };
	};
	assert.equal(saved.docxExport.citationStyle, "ieee");
	assert.equal(saved.docxExport.locale, "en-US");
});
