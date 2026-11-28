import assert from "node:assert/strict";
import test from "node:test";

import { getResearchWorkflows } from "../extensions/research-tools/ui/header.js";

const katipPromptCommands = [
	{ name: "literatur", description: "Literatür taraması", source: "prompt" },
	{ name: "arastir", description: "Hızlı araştırma", source: "prompt" },
	{ name: "derinarastir", description: "Çok kaynaklı derin araştırma", source: "prompt" },
	{ name: "scrape", description: "Türkçe/İngilizce kaynak taraması", source: "prompt" },
	{ name: "tarif", description: "Eğitim tarifleri", source: "prompt" },
	{ name: "parallel-review", description: "Parallel subagents review", source: "prompt" },
	{ name: "review-loop", description: "Review/fix loop until clean", source: "prompt" },
	{ name: "yardim", description: "Yardım", source: "extension" },
];

test("the startup header lists only KATIP workflows, not other packages' prompts", () => {
	const workflows = getResearchWorkflows({ getCommands: () => katipPromptCommands } as never, process.cwd());
	const names = workflows.map((workflow) => workflow.name);
	assert.ok(names.includes("/scrape"), `expected /scrape in ${JSON.stringify(names)}`);
	assert.equal(names.includes("/tarif"), false);
	assert.equal(names.includes("/parallel-review"), false);
	assert.equal(names.includes("/review-loop"), false);
	assert.equal(names.includes("/yardim"), false);
	assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b)));
});

test("the startup header does not invent workflows Pi has not loaded", () => {
	const commands = katipPromptCommands.filter((command) => command.name !== "scrape");
	const workflows = getResearchWorkflows({ getCommands: () => commands } as never, process.cwd());
	assert.equal(workflows.map((workflow) => workflow.name).includes("/scrape"), false);
});
