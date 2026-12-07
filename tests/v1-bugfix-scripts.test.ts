import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import { locateQuoteInArtifact } from "../scripts/lib/research/bundle-builder.mjs";
import { CHANNEL_LEDGER_RELATIVE, readChannelReceipts } from "../scripts/lib/research/channel-ledger.mjs";
import { loadRetractionWatch, readCachedRetractionWatchIndex } from "../scripts/lib/research/doi-integrity.mjs";
import { lookupJournalMetadata } from "../scripts/lib/research/journal-validation.mjs";
import {
	DEFAULT_REFERENCE_LIBRARY_RELATIVE,
	readReferenceLibrary,
	updateReferenceLibraryCache,
} from "../scripts/lib/research/reference-library-store.mjs";
import { resolveCitekeysInMarkdown, type ReferenceLibraryEntry } from "../scripts/lib/research/reference-library.mjs";

const APP_ROOT = process.cwd();

describe("v1 bugfix regressions: scripts/lib (BUG-SCR-1..7)", () => {
	it("BUG-SCR-1: readCachedRetractionWatchIndex handles rapid same-size NTFS overwrites and returns an isolated Map clone", () => {
		const dir = mkdtempSync(join(tmpdir(), "katip-bug-scr1-"));
		try {
			const csvPath = join(dir, "rw.csv");
			for (let i = 0; i < 20; i += 1) {
				const tag = String(i).padStart(2, "0");
				const v1 = `OriginalPaperDOI,Reason\n10.1000/a${tag},reasonA\n`;
				const v2 = `OriginalPaperDOI,Reason\n10.1000/b${tag},reasonB\n`;
				assert.equal(Buffer.byteLength(v1), Buffer.byteLength(v2));
				writeFileSync(csvPath, v1, "utf8");
				const m1 = readCachedRetractionWatchIndex(csvPath);
				assert.equal(m1.has(`10.1000/a${tag}`), true);

				writeFileSync(csvPath, v2, "utf8");
				const m2 = readCachedRetractionWatchIndex(csvPath);
				assert.equal(m2.has(`10.1000/b${tag}`), true, `Stale Retraction Watch cache on iteration ${i}`);
				assert.equal(m2.has(`10.1000/a${tag}`), false);
			}

			const exported = readCachedRetractionWatchIndex(csvPath);
			const initialSize = exported.size;
			assert.ok(initialSize > 0);
			exported.clear();
			exported.set("10.9999/poison", { reason: "injected" });

			const reread = readCachedRetractionWatchIndex(csvPath);
			assert.equal(reread.size, initialSize);
			assert.equal(reread.has("10.9999/poison"), false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("BUG-SCR-1b: loadRetractionWatch stores valid bigint memo after download and returns isolated Map clones", async () => {
		const dir = mkdtempSync(join(tmpdir(), "katip-bug-scr1b-"));
		try {
			const csvPath = join(dir, "rw-dl.csv");
			const v1 = "OriginalPaperDOI,Reason\n10.1000/dl01,reasonA\n";
			const v2 = "OriginalPaperDOI,Reason\n10.1000/dl02,reasonB\n";
			assert.equal(Buffer.byteLength(v1), Buffer.byteLength(v2));
			const mockFetch = async () => new Response(v1, { status: 200, headers: { "content-type": "text/csv" } });

			const downloaded = await loadRetractionWatch({
				cachePath: csvPath,
				allowDownload: true,
				fetchFn: mockFetch as typeof fetch,
			});
			assert.equal(downloaded.loaded, true);
			assert.ok(downloaded.index);
			const dlEntry = downloaded.index.get("10.1000/dl01");
			assert.ok(dlEntry);
			downloaded.index.clear();
			downloaded.index.set("10.9999/poison", { reason: "injected" });

			const offline = await loadRetractionWatch({ cachePath: csvPath, offlineOnly: true });
			assert.equal(offline.loaded, true);
			assert.ok(offline.index);
			assert.notEqual(offline.index, downloaded.index);
			assert.equal(offline.index.has("10.9999/poison"), false);
			assert.equal(offline.index.get("10.1000/dl01"), dlEntry, "Post-download memo should hit without reparsing");

			offline.index.clear();
			const reread = readCachedRetractionWatchIndex(csvPath);
			assert.equal(reread.get("10.1000/dl01"), dlEntry);

			writeFileSync(csvPath, v2, "utf8");
			const invalidated = await loadRetractionWatch({ cachePath: csvPath, offlineOnly: true });
			assert.equal(invalidated.index?.has("10.1000/dl02"), true);
			assert.equal(invalidated.index?.has("10.1000/dl01"), false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("BUG-SCR-2: lookupJournalMetadata evicts aborted and all-error responses from shared lookupCache", async () => {
		let calls = 0;
		const lookupCache = new Map();
		const mockFetch = async (url: string | URL, init?: RequestInit) => {
			calls += 1;
			if (init?.signal?.aborted) {
				throw new DOMException("Aborted", "AbortError");
			}
			const isCrossref = String(url).includes("crossref");
			return new Response(
				JSON.stringify(
					isCrossref
						? { message: { title: "Nature", ISSN: ["0028-0836"], publisher: "Springer" } }
						: { display_name: "Nature", issn: ["0028-0836"], is_in_doaj: false },
				),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		};

		const aborted = new AbortController();
		aborted.abort(new Error("caller1 aborted"));
		type LookupOpts = NonNullable<Parameters<typeof lookupJournalMetadata>[1]> & {
			lookupCache?: Map<string, unknown>;
		};
		const failedRes = await lookupJournalMetadata(
			{ issn: "0028-0836", title: "Nature" },
			{ fetchFn: mockFetch as typeof fetch, lookupCache, signal: aborted.signal } as LookupOpts,
		);
		assert.equal(failedRes.status, "error");
		assert.equal(lookupCache.size, 0, "Pre-aborted lookup must not remain in lookupCache");

		const okRes = await lookupJournalMetadata(
			{ issn: "0028-0836", title: "Nature" },
			{ fetchFn: mockFetch as typeof fetch, lookupCache } as LookupOpts,
		);
		assert.equal(okRes.found, true);
		assert.equal(lookupCache.size, 1);

		const callsBeforeTransient = calls;
		const cacheTransient = new Map();
		let attempt = 0;
		const flakyFetch = async (url: string | URL) => {
			attempt += 1;
			if (attempt <= 2) throw new Error("transient network error");
			return mockFetch(url);
		};
		const transientFail = await lookupJournalMetadata(
			{ issn: "1476-4687", title: "Nature" },
			{ fetchFn: flakyFetch as typeof fetch, lookupCache: cacheTransient } as LookupOpts,
		);
		assert.equal(transientFail.status, "error");
		assert.equal(cacheTransient.size, 0, "All-error transient lookup must be evicted from lookupCache");

		const recovered = await lookupJournalMetadata(
			{ issn: "1476-4687", title: "Nature" },
			{ fetchFn: flakyFetch as typeof fetch, lookupCache: cacheTransient } as LookupOpts,
		);
		assert.equal(recovered.found, true);
		assert.ok(calls >= callsBeforeTransient);
	});

	it("BUG-SCR-3: readChannelReceipts matches JSON unicode-escaped runId values", () => {
		const dir = mkdtempSync(join(tmpdir(), "katip-bug-scr3-"));
		try {
			const ledgerPath = join(dir, CHANNEL_LEDGER_RELATIVE);
			mkdirSync(dirname(ledgerPath), { recursive: true });
			writeFileSync(
				ledgerPath,
				[
					'{"ts":"2026-01-01T10:00:00Z","runId":"run-1","source":"openalex","status":"ok"}',
					'{"ts":"2026-01-01T10:01:00Z","runId":"\\u0072un-1","source":"pubmed","status":"ok"}',
					'{"ts":"2026-01-01T10:02:00Z","runId":"other-run","source":"arxiv","status":"ok"}',
					'{"ts":"2026-01-01T10:03:00Z","runId":"run\\/1","source":"crossref","status":"ok"}',
				].join("\n") + "\n",
				"utf8",
			);
			const receipts = readChannelReceipts({ workspace: dir, slug: "demo", runId: "run-1" });
			assert.deepEqual(
				receipts.map((r) => r.source),
				["openalex", "pubmed"],
			);
			const slashReceipts = readChannelReceipts({ workspace: dir, slug: "demo", runId: "run/1" });
			assert.deepEqual(
				slashReceipts.map((r) => r.source),
				["crossref"],
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("BUG-SCR-4: resolveCitekeysInMarkdown probeOnly skips citekeys inside ## Kaynakça by default", () => {
		const md = "Giriş metni [@k1].\n\n## Kaynakça\n\n1. Kaynak [@k2]\n\n## Ekler\n\nEk atıf [@k3].\n";
		const entries: ReferenceLibraryEntry[] = [
			{ citekey: "k1", title: "One", authors: ["Ali Yılmaz"], year: 2024 },
			{ citekey: "k2", title: "Two", authors: ["Ayşe Demir"], year: 2023 },
			{ citekey: "k3", title: "Three", authors: ["Can Kaya"], year: 2022 },
		];
		const full = resolveCitekeysInMarkdown(md, entries, { style: "numeric" });
		const probe = resolveCitekeysInMarkdown(md, entries, { style: "numeric", probeOnly: true });
		assert.deepEqual(
			probe.resolvedSources.map((s) => s.citekey),
			full.resolvedSources.map((s) => s.citekey),
		);
		assert.deepEqual(
			probe.resolvedSources.map((s) => s.citekey),
			["k1", "k3"],
		);
		const probeWithBib = resolveCitekeysInMarkdown(md, entries, {
			style: "numeric",
			appendBibliography: false,
			probeOnly: true,
		});
		assert.deepEqual(
			probeWithBib.resolvedSources.map((s) => s.citekey),
			["k1", "k2", "k3"],
		);
	});

	it("BUG-SCR-5: reference-library buildEntry preserves extra author fields (authorships/creators) when dropping duplicate authors", () => {
		const src = readFileSync(join(APP_ROOT, "scripts", "lib", "research", "reference-library.mjs"), "utf8");
		assert.match(src, /const profileSource = Array\.isArray\(raw\.author\)[\s\S]*?\? \{ \.\.\.raw, authors: undefined \}/u);
	});

	it("BUG-SCR-6: reference-library-store normalizes cache keys case-insensitively on win32", (t) => {
		if (process.platform !== "win32") {
			t.skip("Case-insensitive NTFS cache key check is Windows-only");
			return;
		}
		const parentDir = mkdtempSync(join(tmpdir(), "katip-bug-scr6-longname-"));
		const dir = join(parentDir, "workspace");
		const junctionParent = `${parentDir}-junc`;
		try {
			const absLower = join(dir, DEFAULT_REFERENCE_LIBRARY_RELATIVE);
			mkdirSync(dirname(absLower), { recursive: true });
			const makeDoc = (title: string) =>
				JSON.stringify({ schemaVersion: 1, updatedAt: "2026-01-01T00:00:00Z", entries: [{ citekey: "k1", title, authors: ["A"] }] });
			const past = new Date(Date.now() - 120_000);
			const overwriteSameMtime = (title: string) => {
				const raw = makeDoc(title);
				writeFileSync(absLower, raw, "utf8");
				utimesSync(absLower, past, past);
				return raw;
			};

			overwriteSameMtime("TitleAAA");
			const r1 = readReferenceLibrary(dir, "Outputs/.library/references.json");
			assert.equal(r1.entries[0].title, "TitleAAA");

			const updatedRaw = overwriteSameMtime("TitleBBB");
			updateReferenceLibraryCache(
				absLower,
				"2026-01-01T00:00:00Z",
				[{ citekey: "k1", title: "TitleBBB", authors: ["A"] }],
				updatedRaw,
			);
			const r2 = readReferenceLibrary(dir, "OUTPUTS/.LIBRARY/REFERENCES.JSON");
			assert.equal(r2.entries[0].title, "TitleBBB");

			// Simulate non-canonical Windows ancestor alias (junction + lowercase drive + forward slashes)
			symlinkSync(parentDir, junctionParent, "junction");
			const junctionWs = join(junctionParent, "workspace");
			const junctionAbs = join(junctionWs, DEFAULT_REFERENCE_LIBRARY_RELATIVE)
				.replace(/\\/gu, "/")
				.replace(/^([A-Z]):/u, (_, d: string) => `${d.toLowerCase()}:`);
			const juncRaw = overwriteSameMtime("TitleCCC");
			updateReferenceLibraryCache(
				junctionAbs,
				"2026-01-01T00:00:00Z",
				[{ citekey: "k1", title: "TitleCCC", authors: ["A"] }],
				juncRaw,
			);
			assert.equal(readReferenceLibrary(dir, "Outputs/.library/references.json").entries[0].title, "TitleCCC");
			assert.equal(readReferenceLibrary(junctionWs, "Outputs/.library/references.json").entries[0].title, "TitleCCC");

			// Exercise real NTFS 8.3 short paths (e.g. GitHub Actions windows-latest RUNNER~1) when volume enables them
			let shortParent = "";
			try {
				shortParent = execSync(`for %I in ("${parentDir}") do @echo %~sI`, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
			} catch {
				shortParent = "";
			}
			if (shortParent && shortParent !== parentDir && shortParent.includes("~") && existsSync(shortParent)) {
				const shortWs = join(shortParent, "workspace");
				const shortAbs = join(shortWs, DEFAULT_REFERENCE_LIBRARY_RELATIVE);
				const shortRaw = overwriteSameMtime("TitleDDD");
				updateReferenceLibraryCache(
					shortAbs,
					"2026-01-01T00:00:00Z",
					[{ citekey: "k1", title: "TitleDDD", authors: ["A"] }],
					shortRaw,
				);
				assert.equal(readReferenceLibrary(shortWs, "Outputs/.library/references.json").entries[0].title, "TitleDDD");
				assert.equal(readReferenceLibrary(dir, "Outputs/.library/references.json").entries[0].title, "TitleDDD");
				assert.equal(readReferenceLibrary(dir, shortAbs).entries[0].title, "TitleDDD");
			}

			// Verify cache eviction works via alias after deletion
			unlinkSync(absLower);
			updateReferenceLibraryCache(junctionAbs, null, []);
			assert.equal(readReferenceLibrary(dir, "Outputs/.library/references.json").entries.length, 0);
		} finally {
			try {
				rmdirSync(junctionParent);
			} catch {
				// Junction was not created
			}
			rmSync(parentDir, { recursive: true, force: true });
		}
	});

	it("BUG-SCR-7: locateQuoteInArtifact preserves exact UTF-16 offsets after surrogate pairs", () => {
		const emojiArt = { kind: "text" as const, text: "Emoji 😀 before target quote here!" };
		const emojiHit = locateQuoteInArtifact(emojiArt, "target  quote", { allowNormalizedSnap: true });
		assert.equal(emojiHit.ok, true);
		if (emojiHit.ok) {
			assert.equal(emojiHit.canonicalQuote, "target quote");
			assert.equal(emojiArt.text.slice(emojiHit.locator.start, emojiHit.locator.end), "target quote");
		}

		const mathArt = { kind: "text" as const, text: "Math italic 𝑥 + 𝑦 = 𝑧 then target quote!" };
		const mathHit = locateQuoteInArtifact(mathArt, "target  quote", { allowNormalizedSnap: true });
		assert.equal(mathHit.ok, true);
		if (mathHit.ok) {
			assert.equal(mathHit.canonicalQuote, "target quote");
			assert.equal(mathArt.text.slice(mathHit.locator.start, mathHit.locator.end), "target quote");
		}

		const directEmoji = locateQuoteInArtifact(emojiArt, "Emoji  😀", { allowNormalizedSnap: true });
		assert.equal(directEmoji.ok, true);
		if (directEmoji.ok) {
			assert.equal(directEmoji.canonicalQuote, "Emoji 😀");
		}
	});
});
