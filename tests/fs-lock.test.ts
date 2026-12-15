import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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

async function waitUntil(predicate: () => boolean, timeoutMs = 400, intervalMs = 10): Promise<boolean> {
	const deadline = performance.now() + timeoutMs;
	while (!predicate()) {
		if (performance.now() >= deadline) return false;
		await new Promise((r) => setTimeout(r, intervalMs));
	}
	return true;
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

	it("never adopts replacement lock inode during heartbeat touchMtime race and preserves new owner's lock", async (t) => {
		const { dir, file, lockDir } = makeTarget("katip-fslock-ino-race-");
		t.after(() => rmSync(dir, { recursive: true, force: true }));

		for (let i = 0; i < 12; i += 1) {
			const compromised: Error[] = [];
			const releaseA = await acquireFileLock(file, {
				staleMs: 120,
				updateMs: 20,
				onCompromised: (err) => { compromised.push(err); },
			});
			// Replace the lock right around the 20ms heartbeat window (stat -> touchMtime).
			await new Promise((r) => setTimeout(r, 14 + (i % 10)));
			rmSync(lockDir, { recursive: true, force: true });
			const releaseB = await acquireFileLock(file, { staleMs: 5_000, maxRetries: 0 });
			const stB = statSync(lockDir, { bigint: true });
			try {
				await waitUntil(() => compromised.length >= 1, 400, 10);
				assert.ok(compromised.length >= 1, `Holder A must be marked compromised on iteration ${i}`);
				assert.equal((compromised[0] as NodeJS.ErrnoException).code, "ECOMPROMISED");
				await releaseA();
				assert.equal(existsSync(lockDir), true, `Holder A deleted Holder B's live lock on iteration ${i}`);
				const afterB = statSync(lockDir, { bigint: true });
				assert.equal(afterB.ino, stB.ino, `Holder B's inode changed unexpectedly on iteration ${i}`);
				if (process.platform !== "win32") {
					assert.equal(afterB.mtimeNs, stB.mtimeNs, `Holder A's heartbeat touched Holder B's mtime on iteration ${i}`);
				}
			} finally {
				await releaseB();
			}
			assert.equal(existsSync(lockDir), false);
		}
	});

	it("isolates throwing or rejecting onCompromised callbacks consistently on ENOENT and mtime tamper", async (t) => {
		const { dir, file, lockDir } = makeTarget("katip-fslock-cb-throw-");
		t.after(() => rmSync(dir, { recursive: true, force: true }));

		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
		process.on("unhandledRejection", onUnhandled);
		t.after(() => process.off("unhandledRejection", onUnhandled));

		// Case 1: synchronous throw on ENOENT
		let calls = 0;
		const release1 = await acquireFileLock(file, {
			staleMs: 100,
			updateMs: 20,
			onCompromised: () => {
				calls += 1;
				throw new Error("sync callback failure on ENOENT");
			},
		});
		rmSync(lockDir, { recursive: true, force: true });
		await new Promise((r) => setTimeout(r, 70));
		assert.equal(calls, 1);
		await release1();

		// Case 2: synchronous throw + async rejection on external mtime tamper
		let tamperCalls = 0;
		const release2 = await acquireFileLock(file, {
			staleMs: 100,
			updateMs: 20,
			onCompromised: () => {
				tamperCalls += 1;
				throw new Error("sync callback failure on tamper");
			},
		});
		const altered = new Date(Date.now() - 2_000);
		utimesSync(lockDir, altered, altered);
		await new Promise((r) => setTimeout(r, 70));
		assert.equal(tamperCalls, 1);
		await release2();
		rmSync(lockDir, { recursive: true, force: true });

		// Case 3: async rejecting callback on ENOENT
		let asyncCalls = 0;
		const release3 = await acquireFileLock(file, {
			staleMs: 100,
			updateMs: 20,
			onCompromised: (() => {
				asyncCalls += 1;
				return Promise.reject(new Error("async callback failure"));
			}) as unknown as (err: Error) => void,
		});
		rmSync(lockDir, { recursive: true, force: true });
		await new Promise((r) => setTimeout(r, 70));
		assert.equal(asyncCalls, 1);
		await release3();

		assert.equal(unhandled.length, 0, `expected zero unhandled rejections, got ${unhandled.length}`);
	});

	it("recovers future-mtime .recover via monotonic fallback without immediate theft", async (t) => {
		const { dir, file, lockDir } = makeTarget("katip-fslock-recover-skew-");
		t.after(() => rmSync(dir, { recursive: true, force: true }));

		const recoverDir = `${lockDir}.recover`;
		mkdirSync(lockDir);
		const old = new Date(Date.now() - 20_000);
		utimesSync(lockDir, old, old);
		mkdirSync(recoverDir);
		const future = new Date(Date.now() + 60_000);
		utimesSync(recoverDir, future, future);

		// Single-shot attempt must not steal a future-mtime .recover immediately.
		await assert.rejects(
			() => acquireFileLock(file, { staleMs: 80, maxRetries: 0 }),
			(err: unknown) => err instanceof Error && (err as NodeJS.ErrnoException).code === "ELOCKED",
		);
		assert.equal(existsSync(recoverDir), true);

		// Retrying past staleMs clears frozen future-mtime .recover and acquires cleanly.
		const release = await acquireFileLock(file, { staleMs: 80, maxRetries: 15, retryMinMs: 25, retryMaxMs: 30 });
		try {
			assert.equal(existsSync(lockDir), true);
			assert.equal(existsSync(recoverDir), false);
			assert.equal(existsSync(`${recoverDir}.clean`), false);
		} finally {
			await release();
		}
		assert.equal(existsSync(lockDir), false);
	});

	it("recovers stale .lock + stale .recover with maxRetries: 0 under contention without starvation", async (t) => {
		const { dir, file, lockDir } = makeTarget("katip-fslock-stale-recover-");
		t.after(() => rmSync(dir, { recursive: true, force: true }));

		const recoverDir = `${lockDir}.recover`;
		const old = new Date(Date.now() - 20_000);
		mkdirSync(lockDir);
		utimesSync(lockDir, old, old);
		mkdirSync(recoverDir);
		utimesSync(recoverDir, old, old);

		const results = await Promise.allSettled(
			Array.from({ length: 6 }, () => acquireFileLock(file, { staleMs: 5_000, maxRetries: 0 })),
		);
		const winners = results.filter((r): r is PromiseFulfilledResult<() => Promise<void>> => r.status === "fulfilled");
		assert.equal(winners.length, 1, `expected strictly 1 winner clearing stale .recover, got ${winners.length}`);
		assert.equal(existsSync(lockDir), true);
		assert.equal(existsSync(recoverDir), false);
		assert.equal(existsSync(`${recoverDir}.clean`), false);
		await winners[0]!.value();
		assert.equal(existsSync(lockDir), false);
	});

	it("clamps tiny staleMs and excessive updateMs so live locks refresh before expiring", async (t) => {
		const { dir, file, lockDir } = makeTarget("katip-fslock-clamp-");
		t.after(() => rmSync(dir, { recursive: true, force: true }));

		const compromised: Error[] = [];
		const release = await acquireFileLock(file, {
			staleMs: 20,
			updateMs: 999,
			onCompromised: (err) => { compromised.push(err); },
		});
		const initialMtime = statSync(lockDir).mtimeMs;
		try {
			await new Promise((r) => setTimeout(r, 130));
			assert.equal(compromised.length, 0, "live lock with tiny staleMs must not expire before heartbeat");
			assert.ok(statSync(lockDir).mtimeMs > initialMtime, "clamped heartbeat must advance mtime");
			await assert.rejects(
				() => acquireFileLock(file, { staleMs: 20, maxRetries: 0 }),
				(err: unknown) => err instanceof Error && (err as NodeJS.ErrnoException).code === "ELOCKED",
			);
		} finally {
			await release();
		}
		assert.equal(existsSync(lockDir), false);
	});

	it("clamps overflowing timer options to 32-bit signed max without TimeoutOverflowWarning hot-spin", async (t) => {
		const { dir, file } = makeTarget("katip-fslock-overflow-");
		t.after(() => rmSync(dir, { recursive: true, force: true }));

		const warnings: Error[] = [];
		const onWarning = (w: Error) => { warnings.push(w); };
		process.on("warning", onWarning);
		t.after(() => process.off("warning", onWarning));

		const release = await acquireFileLock(file, { staleMs: 3e9, updateMs: 3e9 });
		try {
			const ac = new AbortController();
			setTimeout(() => ac.abort(), 80);
			const t0 = Date.now();
			await assert.rejects(
				() => acquireFileLock(file, {
					staleMs: 3e9,
					maxRetries: 2,
					retryMinMs: 3e9,
					retryMaxMs: 3e9,
					signal: ac.signal,
				}),
				(err: unknown) => err instanceof Error && err.name === "AbortError",
			);
			const elapsed = Date.now() - t0;
			assert.ok(elapsed >= 50, `expected clamped sleep until abort (no 1ms hot-spin), got ${elapsed}ms`);
			const overflowWarnings = warnings.filter((w) => w.name === "TimeoutOverflowWarning");
			assert.equal(overflowWarnings.length, 0, `unexpected TimeoutOverflowWarning: ${overflowWarnings.map((w) => w.message).join("; ")}`);
		} finally {
			await release();
		}
	});

	it("aborts cleanly without deleting stale lock or returning ELOCKED when AbortSignal fires", async (t) => {
		const { dir, file, lockDir } = makeTarget("katip-fslock-abort-stale-");
		t.after(() => rmSync(dir, { recursive: true, force: true }));

		mkdirSync(lockDir);
		const old = new Date(Date.now() - 20_000);
		utimesSync(lockDir, old, old);

		const pre = new AbortController();
		pre.abort();
		await assert.rejects(
			() => acquireFileLock(file, { staleMs: 80, maxRetries: 0, signal: pre.signal }),
			(err: unknown) => err instanceof Error && err.name === "AbortError",
		);
		assert.equal(existsSync(lockDir), true, "pre-aborted acquire must not delete stale lock");

		// Mid-flight abort during contention with maxRetries: 1 rejects with AbortError, never ELOCKED.
		const now = new Date();
		utimesSync(lockDir, now, now);
		const ac = new AbortController();
		const pending = acquireFileLock(file, { staleMs: 10_000, maxRetries: 1, retryMinMs: 500, retryMaxMs: 500, signal: ac.signal });
		queueMicrotask(() => ac.abort());
		await assert.rejects(
			() => pending,
			(err: unknown) => err instanceof Error && err.name === "AbortError",
		);
		assert.equal(existsSync(lockDir), true);
	});

	it("surfaces EBUSY honestly on Windows release() and stale recovery when a handle holds the lock dir", { skip: process.platform !== "win32" }, async (t) => {
		const { dir, file, lockDir } = makeTarget("katip-fslock-ebusy-");
		let holder: ReturnType<typeof spawn> | undefined;
		const stopHolder = async () => {
			if (!holder || holder.exitCode !== null || holder.signalCode !== null) return;
			const exited = new Promise<void>((resolve) => holder!.once("exit", () => resolve()));
			holder.kill();
			await exited;
		};
		t.after(async () => {
			await stopHolder();
			rmSync(dir, { recursive: true, force: true });
		});

		const release = await acquireFileLock(file, { staleMs: 5_000 });
		holder = spawn(process.execPath, ["-e", "process.stdout.write('ready'); setTimeout(() => {}, 30000);"], {
			cwd: lockDir,
			stdio: ["ignore", "pipe", "ignore"],
		});
		await new Promise<void>((resolve, reject) => {
			holder!.stdout!.once("data", () => resolve());
			holder!.once("error", reject);
			holder!.once("exit", (code) => reject(new Error(`holder exited early (${code})`)));
		});

		// release() must NOT silently succeed while lockDir remains on disk.
		await assert.rejects(
			() => release(),
			(err: unknown) => err instanceof Error && (err as NodeJS.ErrnoException).code === "EBUSY",
		);
		assert.equal(existsSync(lockDir), true);

		// Stale recovery must NOT lie and return true when EBUSY prevents removing lockDir.
		const old = new Date(Date.now() - 20_000);
		utimesSync(lockDir, old, old);
		await assert.rejects(
			() => acquireFileLock(file, { staleMs: 80, maxRetries: 0 }),
			(err: unknown) => err instanceof Error && (err as NodeJS.ErrnoException).code === "ELOCKED",
		);
		assert.equal(existsSync(lockDir), true);

		// Once the handle closes, stale recovery succeeds and cleans up cleanly.
		await stopHolder();
		const release2 = await acquireFileLock(file, { staleMs: 80, maxRetries: 5, retryMinMs: 20, retryMaxMs: 40 });
		await release2();
		assert.equal(existsSync(lockDir), false);
	});
});
