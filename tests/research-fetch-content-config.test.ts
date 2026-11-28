import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
	KATIP_RECOMMENDED_FETCH_USER_AGENT,
	PI_WEB_DEFAULT_FETCH_PROVIDERS,
	PI_WEB_FETCH_ACCEPT,
} from "../src/pi/web-access.js";

const root = resolve(import.meta.dirname, "..");
const pkg = (file: string) => readFileSync(resolve(root, "node_modules/pi-web-access", file), "utf8");

test("fetch_content: recommended UA is a realistic browser UA", () => {
	assert.match(KATIP_RECOMMENDED_FETCH_USER_AGENT, /^Mozilla\/5\.0 \(.+\) AppleWebKit\/.+ Chrome\/\d+/);
	assert.match(KATIP_RECOMMENDED_FETCH_USER_AGENT, /^[\t\x20-\x7e]+$/);
});

test("fetch_content: package browser Accept keeps the broad html + */*;q=0.8 contract", () => {
	const match = pkg("extract.ts").match(/const BROWSER_ACCEPT = "([^"]+)"/);
	assert.ok(match, "BROWSER_ACCEPT not found in pi-web-access");
	const accept = match[1]!;
	assert.ok(accept.startsWith("text/html,application/xhtml+xml,application/xml;q=0.9,"));
	assert.ok(accept.endsWith("*/*;q=0.8"));
	assert.ok(PI_WEB_FETCH_ACCEPT.endsWith("*/*;q=0.8"));
});

test("fetch_content: remote hosted fallback stays opt-in in the package", () => {
	const src = pkg("extract.ts");
	assert.match(src, /allowRemoteHostedProviders: false/);
	assert.match(src, /REMOTE_HOSTED_FETCH_PROVIDERS = new Set<FetchProvider>\(\["jina"/);
	for (const p of PI_WEB_DEFAULT_FETCH_PROVIDERS) assert.ok(src.includes(`"${p}"`), p);
});

test("fetch_content: project example config enables browser UA and Jina fallback", () => {
	const example = JSON.parse(readFileSync(resolve(root, ".katip/config/web-search.example.json"), "utf8"));
	assert.equal(example.fetchContent.userAgent, KATIP_RECOMMENDED_FETCH_USER_AGENT);
	assert.equal(example.fetchRouting.allowRemoteHostedProviders, true);
	assert.deepEqual(example.fetchRouting.providers, ["http", "jina"]);
});
