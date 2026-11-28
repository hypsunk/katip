import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

const root = process.cwd();
const verifier = resolve(root, "scripts", "verify-package-budget.mjs");
const { name, version } = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));

function runBudget(packMetadata: Record<string, unknown>, keyed = false) {
	const tempRoot = mkdtempSync(join(tmpdir(), "katip-package-budget-"));
	const packOutput = join(tempRoot, "pack.json");
	const entry = { name, version, ...packMetadata };
	writeFileSync(
		packOutput,
		`prepack lifecycle output\n${JSON.stringify(keyed ? { [name]: entry } : [entry])}\n`,
		"utf8",
	);
	try {
		return spawnSync(process.execPath, [verifier, packOutput], { encoding: "utf8" });
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
}

test("package release budget accepts an in-budget candidate", () => {
	const result = runBudget({
		filename: "hypsunk-katip-0.6.4.tgz",
		size: 252_462,
		unpackedSize: 999_085,
		entryCount: 104,
	});
	assert.equal(result.status, 0, result.stderr);
});

test("package release budget accepts npm pack totalFiles metadata from older npm releases", () => {
	const result = runBudget({
		filename: "hypsunk-katip-0.6.4.tgz",
		size: 252_462,
		unpackedSize: 999_085,
		totalFiles: 104,
	});
	assert.equal(result.status, 0, result.stderr);
});

test("package budget accepts npm 12 keyed metadata and rejects a foreign package identity", () => {
	const metadata = {
		filename: "hypsunk-katip-0.6.4.tgz", size: 252_462, unpackedSize: 999_085, entryCount: 104,
	};
	assert.equal(runBudget(metadata, true).status, 0);
	assert.notEqual(runBudget({ ...metadata, name: "@foreign/package" }, true).status, 0);
});

test("package release budget rejects compressed size and file-count regressions", () => {
	for (const packMetadata of [
		{
			filename: "hypsunk-katip-0.6.4.tgz",
			size: 2_097_153,
			unpackedSize: 999_085,
			entryCount: 104,
		},
		{
			filename: "hypsunk-katip-0.6.4.tgz",
			size: 252_462,
			unpackedSize: 999_085,
			entryCount: 1_001,
		},
	]) {
		const result = runBudget(packMetadata);
		assert.notEqual(result.status, 0);
	}
});
