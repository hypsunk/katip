import test from "node:test";
import assert from "node:assert/strict";

import { describeOAuthLoginFailure } from "../src/model/commands.js";

test("unrelated login errors pass through unchanged", () => {
	const error = new Error("Login cancelled");
	assert.equal(describeOAuthLoginFailure("openai", error), error);
});

