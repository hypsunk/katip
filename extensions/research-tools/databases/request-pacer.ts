// Runs requests one after another, each starting at least `minGapMs` after the
// previous one started. Pi runs parallel tool calls in one process, so this keeps
// them under a service's per-second limit.
//
// A test process talks to mocked fetch handlers, so waiting out a real service's
// quota would only add wall time. KATIP_NO_REQUEST_PACING=1 removes the wait and
// is never set by KATIP itself. The flag is read per call, because a test sets it
// after the module graph has already been imported.
import { readDatabaseEnv } from "./database-env.js";

export function pacingDisabled(): boolean {
	return readDatabaseEnv("KATIP_NO_REQUEST_PACING") === "1";
}

export type RequestPacerOptions = {
	/**
	 * `"serial"` (default) waits for each request to settle before starting the
	 * next (required by callers wrapping cross-process locks). `"start-spacing"`
	 * enforces `minGapMs` between request starts while allowing in-flight HTTP
	 * RTTs to overlap.
	 */
	mode?: "serial" | "start-spacing";
};

export function createRequestPacer(
	options?: RequestPacerOptions,
): <T>(minGapMs: number, run: () => Promise<T>) => Promise<T> {
	let queue: Promise<unknown> = Promise.resolve();
	let lastStartedAt = Number.NEGATIVE_INFINITY;
	const overlap = options?.mode === "start-spacing";
	return <T>(minGapMs: number, run: () => Promise<T>): Promise<T> => {
		const acquireSlot = async (): Promise<void> => {
			if (pacingDisabled()) return;
			const now = Date.now();
			const gap = Number.isFinite(minGapMs) && minGapMs > 0 ? minGapMs : 0;
			const wait = now < lastStartedAt ? gap : lastStartedAt + gap - now;
			if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
			lastStartedAt = Date.now();
		};
		if (overlap) {
			const ticket = queue.then(acquireSlot);
			queue = ticket.catch(() => {});
			return ticket.then(run);
		}
		const next = queue.then(async () => {
			await acquireSlot();
			return run();
		});
		queue = next.catch(() => {});
		return next;
	};
}

export function createStartPacer(): <T>(minGapMs: number, run: () => Promise<T>) => Promise<T> {
	return createRequestPacer({ mode: "start-spacing" });
}
