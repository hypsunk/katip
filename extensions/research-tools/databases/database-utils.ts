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
	const safeConcurrency = Number.isFinite(concurrency)
		? Math.floor(concurrency)
		: concurrency === Number.POSITIVE_INFINITY
			? count
			: 1;
	const limit = Math.max(1, Math.min(safeConcurrency, count));
	const results = new Array<R>(count);
	if (limit === 1) {
		for (let i = 0; i < count; i += 1) results[i] = await fn(items[i]!, i);
		return results;
	}
	let cursor = 0;
	let failed = false;
	const worker = async (): Promise<void> => {
		while (!failed) {
			const idx = cursor;
			cursor += 1;
			if (idx >= count) return;
			try {
				results[idx] = await fn(items[idx]!, idx);
			} catch (error) {
				failed = true;
				throw error;
			}
		}
	};
	await Promise.all(Array.from({ length: limit }, worker));
	return results;
}

const MAX_DENSE_ABSTRACT_INDEX = 20_000;

const DECIMAL_UINT_RE = /^\d+$/;

function parseWordPosition(value: unknown): number | undefined {
	if (typeof value === "number") {
		return Number.isSafeInteger(value) && value >= 0 ? (value === 0 ? 0 : value) : undefined;
	}
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (!trimmed || !DECIMAL_UINT_RE.test(trimmed)) return undefined;
		const parsed = Number(trimmed);
		return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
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
		if (count === maxPos + 1) {
			const joined = (dense as string[]).join(" ");
			return joined.trim() ? joined : undefined;
		}
		const compacted = new Array<string>(count);
		let out = 0;
		for (let i = 0; i <= maxPos; i += 1) {
			const w = dense[i];
			if (w !== undefined) compacted[out++] = w;
		}
		const joined = compacted.join(" ");
		return joined.trim() ? joined : undefined;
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
		const joined = [...map.entries()].sort((a, b) => a[0] - b[0]).map((item) => item[1]).join(" ");
		return joined.trim() ? joined : undefined;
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
	const joined = pairs.map((item) => item.word).join(" ");
	return joined.trim() ? joined : undefined;
}

const HEAD_SCAN_RE = /<!--[\s\S]*?-->|<(script|style)(?=[\s/>])(?:"[^"]*"|'[^']*'|[^>"'])*?(\/?)>|<\/head\s*>|<[a-zA-Z](?:"[^"]*"|'[^']*'|[^>"'])*>/gi;
const CLOSE_SCRIPT_RE = /<\/script\s*>/gi;
const CLOSE_STYLE_RE = /<\/style\s*>/gi;

/**
 * Returns the index of the first real `</head>` tag outside HTML comments,
 * quoted tag attributes, `<script>`, and `<style>` blocks, or `-1` if none exists.
 */
export function findHtmlHeadEnd(html: string): number {
	HEAD_SCAN_RE.lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = HEAD_SCAN_RE.exec(html)) !== null) {
		const full = match[0];
		if (full.charCodeAt(1) === 33) continue; // <!-- comment -->
		const rawTag = match[1];
		if (rawTag) {
			if (match[2] === "/") continue;
			const closeRe = rawTag.length === 6 ? CLOSE_SCRIPT_RE : CLOSE_STYLE_RE;
			closeRe.lastIndex = HEAD_SCAN_RE.lastIndex;
			const closeMatch = closeRe.exec(html);
			if (!closeMatch) return -1;
			HEAD_SCAN_RE.lastIndex = closeRe.lastIndex;
			continue;
		}
		if (full.charCodeAt(1) === 47) return match.index; // </head>
	}
	return -1;
}

// Disjoint-first-char token regex: avoids exponential backtracking on malformed/unclosed DOCTYPE or tag inputs.
const DIRECT_XML_TOKEN_RE = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<!DOCTYPE\b(?:"[^"]*"|'[^']*'|\[(?:"[^"]*"|'[^']*'|[^\]"'])*\]|[^>"'[\]])*>|<(\/?)(?:[a-zA-Z_][\w.-]*:)?([a-zA-Z_][\w.-]*)(?=[\s/>])(?:"[^"]*"|'[^']*'|[^>"'])*?(\/?)>/g;

/**
 * Extracts direct-child XML element blocks matching `tagName` (case-sensitive,
 * optional namespace prefix) inside `parentXml`, skipping comments, CDATA, PIs,
 * DOCTYPE subsets, and deeper descendant elements in linear time.
 */
export function extractDirectChildXmlBlocks(
	parentXml: string,
	tagName: string,
	maxBlocks = Number.POSITIVE_INFINITY,
	keepSelfClosing = true,
): string[] {
	if (maxBlocks <= 0) return [];
	DIRECT_XML_TOKEN_RE.lastIndex = 0;
	const openMatch = DIRECT_XML_TOKEN_RE.exec(parentXml);
	if (!openMatch || openMatch[0].charCodeAt(1) === 33 || openMatch[0].charCodeAt(1) === 63 || openMatch[1] === "/" || openMatch[3] === "/") {
		return [];
	}
	const blocks: string[] = [];
	let depth = 0;
	let captureStart = -1;
	let m: RegExpExecArray | null;
	while ((m = DIRECT_XML_TOKEN_RE.exec(parentXml)) !== null) {
		const c1 = m[0].charCodeAt(1);
		if (c1 === 33 || c1 === 63) continue;
		const isClose = m[1] === "/";
		const name = m[2];
		const isSelfClosing = m[3] === "/";
		if (isSelfClosing) {
			if (depth === 0 && name === tagName) {
				blocks.push(keepSelfClosing ? m[0] : "");
				if (blocks.length >= maxBlocks) break;
			}
			continue;
		}
		if (!isClose) {
			if (depth === 0 && name === tagName) captureStart = m.index;
			depth += 1;
		} else {
			if (depth === 0) break;
			depth -= 1;
			if (depth === 0 && captureStart >= 0) {
				blocks.push(parentXml.slice(captureStart, m.index + m[0].length));
				captureStart = -1;
				if (blocks.length >= maxBlocks) break;
			}
		}
	}
	return blocks;
}

/**
 * Returns the first root XML element slice if and only if the document's root
 * element local name equals `tagName` (case-sensitive).
 */
export function findRootXmlElementStart(xml: string, tagName: string): { index: number; selfClosing: string | null } | undefined {
	DIRECT_XML_TOKEN_RE.lastIndex = 0;
	let m: RegExpExecArray | null;
	while ((m = DIRECT_XML_TOKEN_RE.exec(xml)) !== null) {
		const c1 = m[0].charCodeAt(1);
		if (c1 === 33 || c1 === 63) continue;
		if (m[1] === "/" || m[2] !== tagName) return undefined;
		return { index: m.index, selfClosing: m[3] === "/" ? m[0] : null };
	}
	return undefined;
}
