import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { acquireFileLock } from "../extensions/research-tools/databases/fs-lock.js";

function makeTarget(prefix: string): { dir: string; file: string; lockDir: string } {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	const file = join(dir, "state.json");
	writeFileSync(file, "{}", "utf8");
	return { dir, file, lockDir: `${file}.lock` };
}

describe("fs-lock pure node:fs atomic directory lock", () => {
	it("enforces mutual exclusion via <filePath>.lock and supports idempotent release", async (t) => {
		const { dir, file, lockDir } = makeTarget("katip-fslock-basic-");
		t.after(() => rmSync(dir, { recursive: true, force: true }));

		const release = await acquireFileLock(file, { staleMs: 5_000 });
		assert.equal(existsSync(lockDir), true);

		await assert.rejects(
			() => acquireFileLock(file, { staleMs: 5_000, maxRetries: 0 }),
			(err: unknown) => err instanceof Error && (err as NodeJS.ErrnoException).code === "ELOCKED",
		);

		await Promise.all([release(), release()]);
		await release();
		assert.equal(existsSync(lockDir), false);

		// Re-acquiring after release succeeds, and releasing after external removal tolerates ENOENT.
		const release2 = await acquireFileLock(file, { staleMs: 5_000 });
		rmSync(lockDir, { recursive: true, force: true });
		await release2();
	});

	it("aborts immediately on pre-aborted and in-flight AbortSignal during contention", async (t) => {
		const { dir, file, lockDir } = makeTarget("katip-fslock-abort-");
		t.after(() => rmSync(dir, { recursive: true, force: true }));

		const pre = new AbortController();
		pre.abort(Object.assign(new Error("already cancelled"), { name: "AbortError" }));
		await assert.rejects(
			() => acquireFileLock(file, { signal: pre.signal }),
			(err: unknown) => err instanceof Error && err.name === "AbortError",
		);
		assert.equal(existsSync(lockDir), false);

		const release = await acquireFileLock(file, { staleMs: 10_000 });
		try {
			const ac = new AbortController();
			setTimeout(() => ac.abort(), 50);
			const t0 = Date.now();
			await assert.rejects(
				() => acquireFileLock(file, { staleMs: 10_000, maxRetries: 10, retryMinMs: 2_000, retryMaxMs: 2_000, signal: ac.signal }),
				(err: unknown) => err instanceof Error && err.name === "AbortError",
			);
			const elapsed = Date.now() - t0;
			assert.ok(elapsed < 800, `expected immediate abort exit, got ${elapsed}ms`);
		} finally {
			await release();
		}
	});

	it("recovers stale locks atomically under concurrent contention without wiping the winner's fresh lock", async (t) => {
		const { dir, file, lockDir } = makeTarget("katip-fslock-stale-");
		t.after(() => rmSync(dir, { recursive: true, force: true }));

		mkdirSync(lockDir);
		const old = new Date(Date.now() - 20_000);
		utimesSync(lockDir, old, old);

		const results = await Promise.allSettled(
			Array.from({ length: 6 }, () => acquireFileLock(file, { staleMs: 5_000, maxRetries: 0 })),
		);
		const winners = results.filter((r): r is PromiseFulfilledResult<() => Promise<void>> => r.status === "fulfilled");
		assert.equal(winners.length, 1, `expected strictly 1 winner recovering stale lock, got ${winners.length}`);
		assert.equal(existsSync(lockDir), true);
		await winners[0]!.value();
		assert.equal(existsSync(lockDir), false);
	});

	it("handles future-mtime clock skew safely without stealing immediately, then recovers frozen lock", async (t) => {
		const { dir, file, lockDir } = makeTarget("katip-fslock-skew-");
		t.after(() => rmSync(dir, { recursive: true, force: true }));

		mkdirSync(lockDir);
		const future = new Date(Date.now() + 60_000);
		utimesSync(lockDir, future, future);

		// Immediate single-shot attempt must NOT treat a future-mtime lock as immediately stale.
		await assert.rejects(
			() => acquireFileLock(file, { staleMs: 80, maxRetries: 0 }),
			(err: unknown) => err instanceof Error && (err as NodeJS.ErrnoException).code === "ELOCKED",
		);

		// Waiting past staleMs while mtime never advances recovers the frozen future-mtime lock.
		const release = await acquireFileLock(file, { staleMs: 80, maxRetries: 15, retryMinMs: 25, retryMaxMs: 30 });
		try {
			assert.equal(existsSync(lockDir), true);
		} finally {
			await release();
		}
	});

	it("refreshes mtime via heartbeat, reports compromise on external tampering, and preserves replacement lock on release", async (t) => {
		const { dir, file, lockDir } = makeTarget("katip-fslock-beat-");
		t.after(() => rmSync(dir, { recursive: true, force: true }));

		const compromised: Error[] = [];
		const release1 = await acquireFileLock(file, {
			staleMs: 120,
			updateMs: 35,
			onCompromised: (err) => { compromised.push(err); },
		});
		const initialMtime = statSync(lockDir).mtimeMs;

		// Wait > staleMs (180ms > 120ms): heartbeat keeps the lock alive and advances mtime.
		await new Promise((r) => setTimeout(r, 180));
		assert.equal(compromised.length, 0);
		assert.ok(statSync(lockDir).mtimeMs > initialMtime, "heartbeat must advance lock mtime");
		await assert.rejects(
			() => acquireFileLock(file, { staleMs: 120, maxRetries: 0 }),
			(err: unknown) => err instanceof Error && (err as NodeJS.ErrnoException).code === "ELOCKED",
		);

		// Simulate external removal + new owner taking over the lock.
		rmSync(lockDir, { recursive: true, force: true });
		const release2 = await acquireFileLock(file, { staleMs: 5_000, maxRetries: 0 });
		try {
			await new Promise((r) => setTimeout(r, 90));
			assert.ok(compromised.length >= 1, "original holder must be notified of compromise");
			assert.equal((compromised[0] as NodeJS.ErrnoException).code, "ECOMPROMISED");

			// Original holder's release() must NOT delete the new owner's active lock.
			await release1();
			assert.equal(existsSync(lockDir), true, "compromised release must not remove replacement lock");
		} finally {
			await release2();
		}
		assert.equal(existsSync(lockDir), false);
	});

	it("cleans up lock directory cleanly when release() overlaps an in-flight heartbeat", async (t) => {
		const { dir, file, lockDir } = makeTarget("katip-fslock-beat-race-");
		t.after(() => rmSync(dir, { recursive: true, force: true }));

		for (let i = 0; i < 15; i += 1) {
			const release = await acquireFileLock(file, { staleMs: 120, updateMs: 20 });
			// Release right across the 20ms heartbeat boundary to stress mid-flight touchMtime vs release().
			await new Promise((r) => setTimeout(r, 18 + (i % 6)));
			await release();
			assert.equal(existsSync(lockDir), false, `lock dir leaked after concurrent heartbeat/release on iteration ${i}`);
		}
	});
});
