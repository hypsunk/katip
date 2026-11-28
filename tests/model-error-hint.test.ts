import test from "node:test";
import assert from "node:assert/strict";

import { modelErrorHint } from "../extensions/research-tools/ui/model-error-hint.js";

test("recognized provider failures produce hints but unknown errors do not", () => {
	const cases: Array<[string, string]> = [
		["github-copilot", '400 {"error":{"message":"The requested model is not supported.","code":"model_not_supported"}}'],
		["openrouter", "402: This request requires more credits"],
		["google", '{"error":{"code":429,"message":"You exceeded your current quota"}}'],
		["anthropic", '401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}'],
		["google", '{"error":{"code":503,"message":"This model is currently experiencing high demand."}}'],
		["llmhub", "Request timed out."],
		["e-infra", '404 {"detail":"Not Found"}'],
		["anthropic", "The model refused to complete the request"],
		["openai", 'OpenAI API error (403): {"message":"Project `proj_x` does not have access to model `gpt-5.6-terra`","code":"model_not_found"}'],
		["openai", "Request too large for gpt-4o-mini in project proj_x on tokens per min (TPM): Limit 2700, Requested 6116."],
	];
	for (const [provider, error] of cases) assert.ok(modelErrorHint(provider, error), error);
	assert.equal(modelErrorHint("openai", "Something unexpected"), undefined);
});

test("the hint waits until the run settles and skips errors Pi retried past", async () => {
	const { registerModelErrorHint } = await import("../extensions/research-tools/ui/model-error-hint.js");
	const handlers: Record<string, (event: unknown, ctx: unknown) => void> = {};
	registerModelErrorHint({ on: (name: string, handler: (event: unknown, ctx: unknown) => void) => { handlers[name] = handler; } } as never);
	const notes: string[] = [];
	const ctx = { hasUI: true, ui: { notify: (text: string) => notes.push(text) } };
	const failed = { role: "assistant", stopReason: "error", provider: "google", errorMessage: "429 quota" };
	handlers.message_end!({ message: failed }, ctx);
	assert.equal(notes.length, 0);
	handlers.message_end!({ message: { role: "assistant", stopReason: "stop", provider: "google" } }, ctx);
	handlers.agent_settled!({ aborted: false }, ctx);
	assert.equal(notes.length, 0);
	handlers.message_end!({ message: failed }, ctx);
	handlers.agent_settled!({ aborted: false }, ctx);
	assert.equal(notes.length, 1);
});
