import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
	handlePromptCommandInput,
	registerKatipCommandWizard,
} from "../extensions/research-tools/ui/command-wizard.js";

function createMockContext(overrides: {
	cwd?: string;
	hasUI?: boolean;
	select?: (title: string, options: string[]) => Promise<string | undefined>;
	input?: (title: string, placeholder?: string) => Promise<string | undefined>;
	notify?: (message: string, type?: "info" | "warning" | "error") => void;
} = {}): ExtensionContext {
	return {
		cwd: overrides.cwd ?? process.cwd(),
		hasUI: overrides.hasUI ?? true,
		ui: {
			select: overrides.select ?? (async () => undefined),
			input: overrides.input ?? (async () => undefined),
			notify: overrides.notify ?? (() => {}),
		},
	} as unknown as ExtensionContext;
}

test("valid commands, plain text, and extension-sourced inputs pass through with continue", async () => {
	const ctx = createMockContext();

	assert.deepEqual(await handlePromptCommandInput({ text: "/literatur yapay zeka" }, ctx), {
		action: "continue",
	});
	assert.deepEqual(
		await handlePromptCommandInput({ text: "/literatur yapay zeka kip:hizli" }, ctx),
		{ action: "continue" },
	);
	assert.deepEqual(await handlePromptCommandInput({ text: "/gunluk" }, ctx), {
		action: "continue",
	});
	assert.deepEqual(await handlePromptCommandInput({ text: "normal araştırma sorusu" }, ctx), {
		action: "continue",
	});
	assert.deepEqual(
		await handlePromptCommandInput({ text: "/literatur", source: "extension" }, ctx),
		{ action: "continue" },
	);
});

test("missing arg on /literatur selects mode and prompts for topic", async () => {
	let selectCalled = 0;
	let inputCalled = 0;
	const ctx = createMockContext({
		select: async (_title, options) => {
			selectCalled += 1;
			const hizli = options.find((opt) => opt.startsWith("hizli"));
			assert.ok(hizli, "hizli mode should be in select options");
			return hizli;
		},
		input: async () => {
			inputCalled += 1;
			return "uyku apnesi";
		},
	});

	const result = await handlePromptCommandInput({ text: "/literatur" }, ctx);
	assert.equal(selectCalled, 1);
	assert.equal(inputCalled, 1);
	assert.deepEqual(result, {
		action: "transform",
		text: "/literatur uyku apnesi kip:hizli",
	});
});

test("missing arg on /literatur with default konu mode omits redundant kip:konu", async () => {
	const ctx = createMockContext({
		select: async (_title, options) => options.find((opt) => opt.startsWith("konu")),
		input: async () => "graf sinir ağları",
	});

	const result = await handlePromptCommandInput({ text: "/literatur" }, ctx);
	assert.deepEqual(result, {
		action: "transform",
		text: "/literatur graf sinir ağları",
	});
});

test("invalid mode on /literatur repairs mode or returns handled on cancel", async () => {
	const repairCtx = createMockContext({
		select: async (_title, options) => options.find((opt) => opt.startsWith("sistemli")),
	});

	const repaired = await handlePromptCommandInput(
		{ text: "/literatur raga bak kip:yanlis" },
		repairCtx,
	);
	assert.deepEqual(repaired, {
		action: "transform",
		text: "/literatur raga bak kip:sistemli",
	});

	const cancelCtx = createMockContext({
		select: async () => undefined,
	});
	const cancelled = await handlePromptCommandInput(
		{ text: "/literatur raga bak kip:yanlis" },
		cancelCtx,
	);
	assert.deepEqual(cancelled, { action: "handled" });
});

test("/ozetle lists workspace documents + manual entry and transforms selection", async () => {
	const tempRoot = mkdtempSync(join(tmpdir(), "katip-wizard-"));
	try {
		mkdirSync(join(tempRoot, "papers"), { recursive: true });
		writeFileSync(join(tempRoot, "papers", "ornek-makale.pdf"), "pdf", "utf8");

		let capturedOptions: string[] = [];
		const ctx = createMockContext({
			cwd: tempRoot,
			select: async (_title, options) => {
				capturedOptions = options;
				return "papers/ornek-makale.pdf";
			},
		});

		const result = await handlePromptCommandInput({ text: "/ozetle" }, ctx);
		assert.ok(capturedOptions.includes("papers/ornek-makale.pdf"));
		assert.ok(capturedOptions.includes("Elle yol veya konu gir..."));
		assert.deepEqual(result, {
			action: "transform",
			text: "/ozetle papers/ornek-makale.pdf",
		});

		const manualCtx = createMockContext({
			cwd: tempRoot,
			select: async () => "Elle yol veya konu gir...",
			input: async () => "notes/ozel-not.md",
		});
		const manualResult = await handlePromptCommandInput({ text: "/ozetle" }, manualCtx);
		assert.deepEqual(manualResult, {
			action: "transform",
			text: "/ozetle notes/ozel-not.md",
		});
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
});

test("/arastir prompts for topic via input and handles empty/cancel", async () => {
	const okCtx = createMockContext({
		input: async () => "kedilerde omega-3",
	});
	assert.deepEqual(await handlePromptCommandInput({ text: "/arastir" }, okCtx), {
		action: "transform",
		text: "/arastir kedilerde omega-3",
	});

	const emptyCtx = createMockContext({
		input: async () => "   ",
	});
	assert.deepEqual(await handlePromptCommandInput({ text: "/arastir" }, emptyCtx), {
		action: "handled",
	});
});

test("non-UI mode notifies with Turkish usage and returns handled", async () => {
	const notifications: Array<{ message: string; type?: string }> = [];
	const ctx = createMockContext({
		hasUI: false,
		notify: (message, type) => {
			notifications.push({ message, type });
		},
	});

	const missing = await handlePromptCommandInput({ text: "/arastir" }, ctx);
	assert.deepEqual(missing, { action: "handled" });
	assert.equal(notifications.length, 1);
	assert.equal(notifications[0]?.type, "warning");
	assert.ok(notifications[0]?.message.includes("/arastir"));

	const invalid = await handlePromptCommandInput({ text: "/literatur raga bak kip:yanlis" }, ctx);
	assert.deepEqual(invalid, { action: "handled" });
	assert.equal(notifications.length, 2);
	assert.ok(notifications[1]?.message.includes("yanlis"));
});

test("registerKatipCommandWizard registers input handler on ExtensionAPI", () => {
	const events: string[] = [];
	const mockPi = {
		on: (event: string) => {
			events.push(event);
			return () => {};
		},
	} as unknown as ExtensionAPI;

	registerKatipCommandWizard(mockPi);
	assert.deepEqual(events, ["input"]);
});

test("wizard uses bordered overlay windows when ctx.ui.custom is available", async () => {
	const overlayCalls: Array<{ overlay?: boolean }> = [];
	const results = ["kapsam", "yapay zeka tıp etiği"];
	let callIdx = 0;

	const ctx = {
		cwd: process.cwd(),
		hasUI: true,
		mode: "tui",
		ui: {
			custom: async (_factory: unknown, options?: { overlay?: boolean }) => {
				overlayCalls.push({ overlay: options?.overlay });
				return results[callIdx++];
			},
			select: async () => {
				throw new Error("select fallback should not be called when custom overlay is available");
			},
			input: async () => {
				throw new Error("input fallback should not be called when custom overlay is available");
			},
			notify: () => {},
		},
	} as unknown as ExtensionContext;

	const result = await handlePromptCommandInput({ text: "/literatur" }, ctx);
	assert.equal(overlayCalls.length, 2);
	assert.equal(overlayCalls[0]?.overlay, true);
	assert.equal(overlayCalls[1]?.overlay, true);
	assert.deepEqual(result, {
		action: "transform",
		text: "/literatur yapay zeka tıp etiği kip:kapsam",
	});
});
