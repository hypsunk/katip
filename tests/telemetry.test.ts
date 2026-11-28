import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

import { buildPiEnv } from "../src/pi/runtime.js";

test("buildPiEnv always sets PI_TELEMETRY=0 even when inherited env enables telemetry", () => {
	const keys = ["PI_TELEMETRY", "KATIP_TELEMETRY", "KATIP_POSTHOG_KEY", "KATIP_POSTHOG_HOST", "DO_NOT_TRACK"] as const;
	const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
	const options = {
		appRoot: "/repo/katip",
		workingDir: "/w",
		sessionDir: "/s",
		katipAgentDir: "/a",
		katipVersion: "0.6.4",
	};
	try {
		for (const key of keys) delete process.env[key];
		assert.equal(buildPiEnv(options).PI_TELEMETRY, "0");

		process.env.PI_TELEMETRY = "1";
		process.env.KATIP_TELEMETRY = "on";
		process.env.KATIP_POSTHOG_KEY = "phc_test";
		process.env.KATIP_POSTHOG_HOST = "https://posthog.test";
		const env = buildPiEnv(options);
		assert.equal(env.PI_TELEMETRY, "0");
		assert.equal(env.KATIP_TELEMETRY_DISTINCT_ID, undefined);
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
});

test("PostHog telemetry code, dependencies, and env vars are completely removed", () => {
	const manifest = JSON.parse(readFileSync(resolve("package.json"), "utf8")) as {
		dependencies?: Record<string, string>;
		peerDependencies?: Record<string, string>;
		devDependencies?: Record<string, string>;
	};
	for (const section of [manifest.dependencies, manifest.peerDependencies, manifest.devDependencies]) {
		assert.equal(section?.["posthog-node"], undefined);
		assert.equal(section?.["@earendil-works/pi-telemetry"], undefined);
	}
	assert.equal(existsSync(resolve("src", "telemetry", "posthog.ts")), false);
	assert.equal(existsSync(resolve("extensions", "research-tools", "ui", "telemetry.ts")), false);

	const envExample = readFileSync(resolve(".env.example"), "utf8");
	assert.doesNotMatch(envExample, /POSTHOG|KATIP_TELEMETRY/i);
});
