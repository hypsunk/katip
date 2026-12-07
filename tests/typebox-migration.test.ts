import assert from "node:assert/strict";
import test from "node:test";

import type { JsonObject, Tool, ToolCall } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { registerAlphaTools } from "../extensions/research-tools/providers/alpha.js";

test("Pi runtime validation omits null alpha_get_paper sections without losing optional arrays", () => {
	const tools = new Map<string, Tool>();
	const fakePi = {
		registerTool(tool: Parameters<ExtensionAPI["registerTool"]>[0]) {
			tools.set(tool.name, tool as unknown as Tool);
		},
		on() {
			return () => {};
		},
	};
	registerAlphaTools(fakePi as unknown as ExtensionAPI, true);

	const tool = tools.get("alpha_get_paper");
	assert.ok(tool);

	const validate = (arguments_: JsonObject) =>
		validateToolArguments(tool, {
			type: "toolCall",
			id: "typebox-regression",
			name: tool.name,
			arguments: arguments_,
		} satisfies ToolCall);

	assert.deepEqual(validate({ paper: "2401.00001" }), { paper: "2401.00001" });
	assert.deepEqual(validate({ paper: "2401.00001", sections: ["methodology", "results"] }), {
		paper: "2401.00001",
		sections: ["methodology", "results"],
	});
	assert.deepEqual(validate({ paper: "2401.00001", sections: null }), {
		paper: "2401.00001",
	});
	// Pi 1.5+ pi-schema coerces single scalars into 1-element arrays while still rejecting invalid element types.
	assert.deepEqual(validate({ paper: "2401.00001", sections: "methodology" }), {
		paper: "2401.00001",
		sections: ["methodology"],
	});
	assert.throws(() => validate({ paper: "2401.00001", sections: { bad: true } }));
});

test("without an alphaXiv account only the local annotation tools are registered", () => {
	const names = (signedIn: boolean) => {
		const registered: string[] = [];
		registerAlphaTools({ registerTool: (tool: { name: string }) => registered.push(tool.name), on: () => () => {} } as unknown as ExtensionAPI, signedIn);
		return registered.sort();
	};
	assert.deepEqual(names(false), ["alpha_annotate_paper", "alpha_list_annotations"]);
	assert.deepEqual(names(true), ["alpha_annotate_paper", "alpha_ask_paper", "alpha_get_paper", "alpha_list_annotations", "alpha_read_code", "alpha_search"]);
});
