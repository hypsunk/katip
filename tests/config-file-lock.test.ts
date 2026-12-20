import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
	parseJsonText,
	updateJsonFileSync,
	withFileLockSync,
	writeFileAtomicallySync,
} from "../src/config/json-file.js";

const TSX_URL = import.meta.resolve("tsx");
const JSON_FILE_URL = pathToFileURL(join(import.meta.dirname, "../src/config/json-file.ts")).href;

function withTempDir(prefix: string, fn: (dir: string) => void | Promise<void>): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	return Promise.resolve()
		.then(() => fn(dir))
		.finally(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
}

function runChild(script: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ["--import", TSX_URL, "--input-type=module", "--eval", script], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => { stdout += String(chunk); });
		child.stderr.on("data", (chunk) => { stderr += String(chunk); });
		child.once("error", reject);
		child.once("exit", (code) => resolve({ code, stdout, stderr }));
	});
}

test("withFileLockSync uses an empty lock directory, supports reentrancy, cleans up on throw, and enforces ELOCKED", async () => {
	await withTempDir("katip-flock-basic-", (dir) => {
		const target = join(dir, "settings.json");
		const lockDir = `${target}.lock`;

		withFileLockSync(target, () => {
			assert.equal(statSync(lockDir).isDirectory(), true);
			assert.deepEqual(readdirSync(lockDir), [], "lock dir must stay empty for Pi proper-lockfile interop");
			const nested = withFileLockSync(target, () => "ok", { timeoutMs: 20 });
			assert.equal(nested, "ok");
		});
		assert.equal(existsSync(lockDir), false);
		assert.equal(existsSync(`${lockDir}.owner`), false);

		assert.throws(
			() => withFileLockSync(target, () => { throw new Error("boom"); }),
			/boom/,
		);
		assert.equal(existsSync(lockDir), false);
		assert.equal(existsSync(`${lockDir}.owner`), false);

		mkdirSync(lockDir);
		assert.throws(
			() => withFileLockSync(target, () => "unreachable", { timeoutMs: 120, staleMs: 10_000 }),
			(err: unknown) => err instanceof Error && (err as NodeJS.ErrnoException).code === "ELOCKED",
		);
		assert.equal(existsSync(lockDir), true);
	});
});

test("withFileLockSync recovers a matching dead-PID lock immediately and ignores mismatched stale owner metadata", async () => {
	await withTempDir("katip-flock-deadpid-", (dir) => {
		const target = join(dir, "state.json");
		const lockDir = `${target}.lock`;
		const ownerPath = `${lockDir}.owner`;

		mkdirSync(lockDir);
		const st = statSync(lockDir, { bigint: true });
		writeFileSync(
			ownerPath,
			JSON.stringify({
				pid: 999_999_999,
				host: hostname(),
				token: "dead-token",
				dev: st.dev.toString(),
				ino: st.ino.toString(),
				mtimeNs: st.mtimeNs.toString(),
				ctimeNs: st.ctimeNs.toString(),
			}),
			"utf8",
		);
		const recovered = withFileLockSync(target, () => "recovered", { timeoutMs: 300, staleMs: 60_000 });
		assert.equal(recovered, "recovered");
		assert.equal(existsSync(lockDir), false);
		assert.equal(existsSync(ownerPath), false);

		// A mismatched sidecar (e.g. left before Pi acquired lockDir) must never cause theft.
		mkdirSync(lockDir);
		writeFileSync(
			ownerPath,
			JSON.stringify({
				pid: 999_999_999,
				host: hostname(),
				token: "wrong-token",
				dev: st.dev.toString(),
				ino: st.ino.toString(),
				mtimeNs: "1",
				ctimeNs: "1",
			}),
			"utf8",
		);
		assert.throws(
			() => withFileLockSync(target, () => "stolen", { timeoutMs: 120, staleMs: 60_000 }),
			(err: unknown) => err instanceof Error && (err as NodeJS.ErrnoException).code === "ELOCKED",
		);
	});
});

test("updateJsonFileSync serializes concurrent processes, handles invalid JSON modes, and preserves file mode", async () => {
	await withTempDir("katip-json-rmw-", async (dir) => {
		const target = join(dir, "config.json");
		writeFileSync(target, "{}\n", "utf8");
		if (process.platform !== "win32") chmodSync(target, 0o640);

		const workers = 6;
		const results = await Promise.all(
			Array.from({ length: workers }, (_, i) =>
				runChild(
					`import { updateJsonFileSync } from ${JSON.stringify(JSON_FILE_URL)};
					 updateJsonFileSync(${JSON.stringify(target)}, (current) => ({
					   next: { ...current, ["k" + ${i}]: ${i} },
					   result: undefined,
					 }));`,
				),
			),
		);
		for (const res of results) assert.equal(res.code, 0, res.stderr);

		const parsed = parseJsonText(readFileSync(target, "utf8")) as Record<string, number>;
		for (let i = 0; i < workers; i += 1) assert.equal(parsed[`k${i}`], i);
		assert.equal(readdirSync(dir).some((name) => name.endsWith(".tmp")), false);
		assert.equal(existsSync(`${target}.lock`), false);
		if (process.platform !== "win32") assert.equal(statSync(target).mode & 0o777, 0o640);

		const secretPath = join(dir, "secret.json");
		writeFileAtomicallySync(secretPath, '{"ok":true}\n', { mode: 0o600 });
		if (process.platform !== "win32") assert.equal(statSync(secretPath).mode & 0o777, 0o600);

		// Invalid JSON fails closed by default and resets only with onInvalidJson: "empty".
		const corruptPath = join(dir, "corrupt.json");
		writeFileSync(corruptPath, "{broken", "utf8");
		assert.throws(() => updateJsonFileSync(corruptPath, (cur) => ({ next: cur, result: true })));
		const repaired = updateJsonFileSync(
			corruptPath,
			(cur, raw) => ({ next: { ...cur, fixed: true }, result: raw }),
			{ onInvalidJson: "empty" },
		);
		assert.equal(repaired, "{broken");
		assert.deepEqual(parseJsonText(readFileSync(corruptPath, "utf8")), { fixed: true });
	});
});
