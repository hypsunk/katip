import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// Pi runtime packages KATIP declares must remain on the same version; mixed
// versions can fail extension loading even when npm resolves the peer tree.
test("every Pi package KATIP declares is pinned to Pi's version", () => {
	const manifest = JSON.parse(readFileSync("package.json", "utf8")) as {
		dependencies: Record<string, string>;
		peerDependencies: Record<string, string>;
	};
	const pi = JSON.parse(readFileSync("node_modules/@earendil-works/pi-coding-agent/package.json", "utf8")) as {
		version: string;
	};
	for (const requiredPeer of ["@earendil-works/pi-coding-agent", "@earendil-works/pi-agent-core", "@earendil-works/pi-ai"]) {
		assert.equal(manifest.peerDependencies[requiredPeer], pi.version, requiredPeer);
	}
	for (const name of [
		...Object.keys(manifest.dependencies),
		...Object.keys(manifest.peerDependencies),
	].filter((dep) => dep.startsWith("@earendil-works/") && dep !== "@earendil-works/pi-tui")) {
		const pinned = manifest.dependencies[name] ?? manifest.peerDependencies[name];
		assert.equal(pinned, pi.version, name);
	}
	for (const unused of ["@earendil-works/pi-codemode", "@earendil-works/pi-mcp", "@earendil-works/pi-telemetry"]) {
		assert.equal(manifest.dependencies[unused], undefined, unused);
	}
});
