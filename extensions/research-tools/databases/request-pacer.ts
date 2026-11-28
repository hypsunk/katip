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

export function createRequestPacer(): <T>(minGapMs: number, run: () => Promise<T>) => Promise<T> {
	if (pacingDisabled()) return <T>(_minGapMs: number, run: () => Promise<T>): Promise<T> => run();
	let queue: Promise<unknown> = Promise.resolve();
	let lastStartedAt = Number.NEGATIVE_INFINITY;
	return <T>(minGapMs: number, run: () => Promise<T>): Promise<T> => {
		const next = queue.then(async () => {
			if (pacingDisabled()) return run();
			const wait = lastStartedAt + minGapMs - Date.now();
			if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
			lastStartedAt = Date.now();
			return run();
		});
		queue = next.catch(() => {});
		return next;
	};
}
