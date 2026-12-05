// Shared low-overhead database helpers: bounded-concurrency ordered map and
// O(W) OpenAlex inverted-index abstract reconstruction.

/**
 * Runs `fn` over `items` with at most `concurrency` promises in flight,
 * preserving exact input order in the returned array.
 */
export async function mapWithConcurrency<T, R>(
	items: readonly T[],
	concurrency: number,
	fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	const count = items.length;
	if (count === 0) return [];
	const limit = Math.max(1, Math.min(Math.floor(concurrency), count));
	const results = new Array<R>(count);
	if (limit === 1) {
		for (let i = 0; i < count; i += 1) results[i] = await fn(items[i]!, i);
		return results;
	}
	let cursor = 0;
	const worker = async (): Promise<void> => {
		while (true) {
			const idx = cursor;
			cursor += 1;
			if (idx >= count) return;
			results[idx] = await fn(items[idx]!, idx);
		}
	};
	await Promise.all(Array.from({ length: limit }, worker));
	return results;
}

const MAX_DENSE_ABSTRACT_INDEX = 20_000;

function parseWordPosition(value: unknown): number | undefined {
	if (typeof value === "number") return Number.isInteger(value) && value >= 0 ? value : undefined;
	if (typeof value === "string" && value.trim()) {
		const parsed = Number(value);
		return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
	}
	return undefined;
}

/**
 * Reconstructs an OpenAlex `abstract_inverted_index` in O(W) using direct
 * indexed placement when indices are bounded and unique, falling back to a
 * stable position sort for sparse or duplicate-index inputs.
 */
export function reconstructInvertedAbstract(
	index: unknown,
	options?: { maxPosition?: number; dedupeLast?: boolean },
): string | undefined {
	if (!index || typeof index !== "object" || Array.isArray(index)) return undefined;
	const entries = Object.entries(index as Record<string, unknown>);
	if (entries.length === 0) return undefined;
	const maxAllowed = options?.maxPosition;
	const dedupeLast = options?.dedupeLast === true;

	const dense: Array<string | undefined> = [];
	let maxPos = -1;
	let count = 0;
	let needFallback = false;

	for (let i = 0; i < entries.length; i += 1) {
		const [word, rawPositions] = entries[i]!;
		if (!word || !Array.isArray(rawPositions)) continue;
		for (let j = 0; j < rawPositions.length; j += 1) {
			const pos = parseWordPosition(rawPositions[j]);
			if (pos === undefined || (maxAllowed !== undefined && pos > maxAllowed)) continue;
			if (pos > MAX_DENSE_ABSTRACT_INDEX) {
				needFallback = true;
				break;
			}
			if (dense[pos] !== undefined) {
				if (dedupeLast) {
					dense[pos] = word;
					continue;
				}
				needFallback = true;
				break;
			}
			dense[pos] = word;
			if (pos > maxPos) maxPos = pos;
			count += 1;
		}
		if (needFallback) break;
	}

	if (!needFallback) {
		if (count === 0) return undefined;
		if (count === maxPos + 1) return (dense as string[]).join(" ");
		const compacted = new Array<string>(count);
		let out = 0;
		for (let i = 0; i <= maxPos; i += 1) {
			const w = dense[i];
			if (w !== undefined) compacted[out++] = w;
		}
		return compacted.join(" ");
	}

	if (dedupeLast) {
		const map = new Map<number, string>();
		for (let i = 0; i < entries.length; i += 1) {
			const [word, rawPositions] = entries[i]!;
			if (!word || !Array.isArray(rawPositions)) continue;
			for (let j = 0; j < rawPositions.length; j += 1) {
				const pos = parseWordPosition(rawPositions[j]);
				if (pos !== undefined && (maxAllowed === undefined || pos <= maxAllowed)) map.set(pos, word);
			}
		}
		if (map.size === 0) return undefined;
		return [...map.entries()].sort((a, b) => a[0] - b[0]).map((item) => item[1]).join(" ");
	}

	const pairs: Array<{ position: number; word: string }> = [];
	for (let i = 0; i < entries.length; i += 1) {
		const [word, rawPositions] = entries[i]!;
		if (!word || !Array.isArray(rawPositions)) continue;
		for (let j = 0; j < rawPositions.length; j += 1) {
			const pos = parseWordPosition(rawPositions[j]);
			if (pos !== undefined && (maxAllowed === undefined || pos <= maxAllowed)) pairs.push({ position: pos, word });
		}
	}
	if (pairs.length === 0) return undefined;
	pairs.sort((a, b) => a.position - b.position);
	return pairs.map((item) => item.word).join(" ");
}
