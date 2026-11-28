import test from "node:test";
import assert from "node:assert/strict";

import {
	MIN_NODE_VERSION,
	ensureSupportedNodeVersion,
	isSupportedNodeVersion,
} from "../src/system/node-version.js";

test("isSupportedNodeVersion enforces the exact minimum floor", () => {
	assert.equal(isSupportedNodeVersion(MIN_NODE_VERSION), true);
	assert.equal(isSupportedNodeVersion("23.0.0"), true);
	assert.equal(isSupportedNodeVersion("26.10.0"), true);
	assert.equal(isSupportedNodeVersion("30.0.0"), true);
	assert.equal(isSupportedNodeVersion("22.21.1"), false);
	assert.equal(isSupportedNodeVersion("22.18.0"), false);
	assert.equal(isSupportedNodeVersion("20.19.0"), false);
	assert.equal(isSupportedNodeVersion("18.17.0"), false);
});

test("ensureSupportedNodeVersion rejects unsupported versions", () => {
	assert.throws(() => ensureSupportedNodeVersion("18.17.0"));
	assert.doesNotThrow(() => ensureSupportedNodeVersion(MIN_NODE_VERSION));
});

