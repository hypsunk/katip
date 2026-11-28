import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
	buildEvidenceBundleProposal,
	locateQuoteInArtifact,
} from "../scripts/lib/research/bundle-builder.mjs";
import { checkDocumentConsistency } from "../scripts/lib/research/consistency-check.mjs";
import { fetchCrossrefBatch } from "../scripts/lib/research/doi-integrity.mjs";
import {
	renderProvenance,
	renderResearchReport,
	validateSynthesis,
} from "../scripts/lib/research/render.mjs";
import { validateEvidenceBundleSync } from "../scripts/lib/research/evidence.mjs";
import { sha256, writeFileAtomicSync } from "../scripts/lib/research/workspace.mjs";

const locateQuoteAny = locateQuoteInArtifact as (
	artifact: unknown,
	quote: string | { quote?: string; text?: string; occurrence?: number },
	options?: { allowNormalizedSnap?: boolean; occurrence?: number },
) => {
	ok: boolean;
	reason?: string;
	locator?: { kind: string; start: number; end: number; page?: number; section?: string };
	quoteHash?: string;
	canonicalQuote?: string;
	normalizedMatch?: boolean;
	occurrence?: number;
	matchCount?: number;
	matches?: Array<{ occurrence: number; locator: unknown; snippet: string }>;
};

const fetchCrossrefBatchAny = fetchCrossrefBatch as (
	dois: readonly string[],
	options?: Record<string, unknown>,
) => Promise<Map<string, Record<string, unknown>>>;

describe("session-fix w1-render: bundle-builder occurrence & snippets", () => {
	it("returns actionable match count and up to 3 context snippets when quote is ambiguous without occurrence", () => {
		const artifact = {
			kind: "text",
			text: [
				"Alpha context before first hit: battery thermal runaway reduced by 18% under forced air cooling in Module A.",
				"Beta context before second hit: battery thermal runaway reduced by 18% under Z-type manifold in Module B.",
				"Gamma context before third hit: battery thermal runaway reduced by 18% with tapered plenum in Module C.",
				"Delta context before fourth hit: battery thermal runaway reduced by 18% at 2C discharge in Module D.",
			].join(" "),
		};
		const phrase = "battery thermal runaway reduced by 18%";
		const res = locateQuoteAny(artifact, phrase);
		assert.equal(res.ok, false);
		assert.equal(res.matchCount, 4);
		assert.equal(res.matches?.length, 3);
		assert.match(res.reason ?? "", /4 eşleşme/);
		assert.match(res.reason ?? "", /occurrence/);
		assert.match(res.reason ?? "", /Module A|first hit/);
		assert.match(res.reason ?? "", /Module B|second hit/);
		assert.match(res.reason ?? "", /Module C|third hit/);
		assert.match(res.reason ?? "", /\+1 eşleşme daha/);
	});

	it("disambiguates ambiguous exact and normalized quotes via explicit 0-based occurrence and rejects out-of-range", () => {
		const artifact = {
			kind: "pages",
			pages: [
				{ page: 1, text: "First section: forced\u00A0air cooling achieved 38.2 C peak." },
				{ page: 2, text: "Second section: forced  air cooling achieved 38.2 C peak in pack B." },
			],
		};

		// Exact match via quote object on text artifact
		const textArt = { kind: "text", text: "Intro: peak temp 40 C in run 1. Middle: peak temp 40 C in run 2." };
		const hit0 = locateQuoteAny(textArt, { quote: "peak temp 40 C", occurrence: 0 });
		const hit1 = locateQuoteAny(textArt, { quote: "peak temp 40 C", occurrence: 1 });
		assert.equal(hit0.ok, true);
		assert.equal(hit1.ok, true);
		assert.notEqual(hit0.locator?.start, hit1.locator?.start);
		assert.equal(textArt.text.slice(hit1.locator!.start, hit1.locator!.end), "peak temp 40 C");

		// Out-of-range and negative occurrence stay strictly rejected
		const oob = locateQuoteAny(textArt, { quote: "peak temp 40 C", occurrence: 2 });
		assert.equal(oob.ok, false);
		assert.match(oob.reason ?? "", /sınır dışında/);
		const neg = locateQuoteAny(textArt, { quote: "peak temp 40 C", occurrence: -1 });
		assert.equal(neg.ok, false);

		// Normalized snap disambiguation across pages
		const normAmbig = locateQuoteAny(artifact, "forced air cooling achieved 38.2 C peak", { allowNormalizedSnap: true });
		assert.equal(normAmbig.ok, false);
		assert.equal(normAmbig.matchCount, 2);
		assert.match(normAmbig.reason ?? "", /sayfa 1/);
		assert.match(normAmbig.reason ?? "", /sayfa 2/);

		const normHit1 = locateQuoteAny(
			artifact,
			{ quote: "forced air cooling achieved 38.2 C peak", occurrence: 1 },
			{ allowNormalizedSnap: true },
		);
		assert.equal(normHit1.ok, true);
		assert.equal(normHit1.locator?.page, 2);
		assert.equal(normHit1.normalizedMatch, true);
	});

	it("buildEvidenceBundleProposal accepts quote objects with occurrence and passes strict validateEvidenceBundleSync", () => {
		const workspace = mkdtempSync(join(tmpdir(), "katip-w1-occ-"));
		mkdirSync(join(workspace, "outputs", ".drafts"), { recursive: true });
		try {
			const docPath = "outputs/.drafts/occ-doc.md";
			writeFileAtomicSync(join(workspace, docPath), "# Test\n\nBulgular [1].\n");
			const artPath = `${docPath}.sources/dup.json`;
			const artRaw = JSON.stringify({
				kind: "text",
				text: `${"Context A ".repeat(15)}Peak temperature dropped by 4.5 C. ${"Middle ".repeat(15)}Peak temperature dropped by 4.5 C. ${"Tail ".repeat(15)}`,
			});
			writeFileAtomicSync(join(workspace, artPath), artRaw);

			const proposalRes = buildEvidenceBundleProposal({
				workspace,
				documentPath: docPath,
				materialized: {
					sources: [{ id: "s1", url: "https://example.org/1", title: "Study 1", integrity: "unknown", integrityEvidenceRef: null }],
					snapshots: [{
						id: "n1",
						sourceId: "s1",
						origin: "tool_output",
						scope: "full_text",
						capturedAt: "2026-11-28T10:00:00Z",
						artifactPath: artPath,
						contentHash: sha256(artRaw),
						complete: true,
						completenessEvidence: "test",
						toolCallId: "tc-1",
					}],
				},
				judgment: {
					schemaVersion: 1,
					claims: [{ id: "c1", text: "Peak temperature dropped by 4.5 C", critical: true }],
					evidence: [{
						claimId: "c1",
						snapshotId: "n1",
						quotes: [{ quote: "Peak temperature dropped by 4.5 C.", occurrence: 1 }],
						assessment: "assessed",
						verdict: "supports",
						rationale: "Second occurrence explicitly grounded.",
					}],
				},
			});
			assert.equal(proposalRes.ok, true, proposalRes.ok ? "" : proposalRes.feedback);
			if (proposalRes.ok) {
				const validated = validateEvidenceBundleSync({
					workspace,
					documentPath: docPath,
					proposalPath: proposalRes.proposalPath,
				});
				assert.deepEqual(validated.diagnostics, []);
				assert.ok(validated.bundle);
				assert.equal(validated.bundle.passages.length, 1);
				assert.equal(validated.bundle.passages[0]?.quoteHash, sha256("Peak temperature dropped by 4.5 C."));
			}
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});
});

describe("session-fix w1-render: render.mjs [@R30] tokens, includedRecordIds & coverage text", () => {
	const SOURCES = [
		{ id: "R1", title: "Unrelated Background Study", authors: ["Alpha, A."], year: 2020, venue: "Gen J", url: "https://doi.org/10.1000/r1", doi: "10.1000/r1", integrity: "clean" },
		{ id: "R12", title: "Z-Type Air Channel Optimization", authors: ["Wei Zhang", "Li Chen"], year: 2023, venue: "Applied Thermal Engineering", url: "https://doi.org/10.1000/r12", doi: "10.1000/r12", integrity: "clean" },
		{ id: "R30", title: "Forced Air Cooling in EV Packs", authors: ["Yılmaz, A.", "Kaya, B."], year: 2024, venue: "Energy Conversion", url: "https://doi.org/10.1000/r30", doi: "10.1000/r30", integrity: "clean" },
		{ id: "R45", title: "Tapered Plenum Uniformity", authors: ["Smith, J."], year: 2022, venue: "Int J Heat Mass Transf", url: "https://doi.org/10.1000/r45", doi: "10.1000/r45", integrity: "clean" },
	];

	it("resolves [@R30] / [@R12] tokens deterministically in first-appearance order matching ## Kaynakça and scopes by includedRecordIds/citedRecordIds", () => {
		const synthesis = {
			schemaVersion: 1 as const,
			title: "EV Batarya Zorlamalı Hava Soğutması",
			includedRecordIds: ["R30", "R12", "R45"],
			citedRecordIds: ["R30", "R12"],
			executiveSummary: ["İlk bulgu [@R30] çalışmasına dayanmaktadır."],
			sections: [{
				title: "Bulgular",
				blocks: [
					{
						kind: "context" as const,
						text: "Z-tipi kanallarda [@R12] sıcaklık düşüşü raporlanmıştır; birleşik sentezde [@R30; @R12] tutarlıdır. Kod içi `[@R1]` ve bağlantı [@R1](https://example.org) korunmalıdır.",
						table: {
							headers: ["Çalışma", "Kanal"],
							rows: [["[@R30]", "Paralel"], ["[@R12]", "Z-tipi"]],
							artifactRefs: ["outputs/.drafts/snap-1.json"],
						},
					},
				],
			}],
			evidenceGaps: ["Ek doğrulama [@R45] ile karşılaştırılmalıdır."],
		};

		assert.equal(validateSynthesis(synthesis).ok, true);

		const rendered = renderResearchReport({
			slug: "ev-air",
			workflow: "literatur",
			mode: "kapsam",
			synthesis: synthesis as never,
			sources: SOURCES,
		});

		// R30 appeared first -> [1], R12 second -> [2], R45 third -> [3]; R1 excluded!
		assert.match(rendered.final, /İlk bulgu \[1\] çalışmasına dayanmaktadır\./);
		assert.match(rendered.final, /Z-tipi kanallarda \[2\] sıcaklık düşüşü raporlanmıştır; birleşik sentezde \[1, 2\] tutarlıdır\./);
		assert.match(rendered.final, /`\[@R1\]`/);
		assert.match(rendered.final, /\[@R1\]\(https:\/\/example\.org\)/);
		assert.match(rendered.final, /\| \[1\] \| Paralel \|/);
		assert.match(rendered.final, /\| \[2\] \| Z-tipi \|/);
		assert.match(rendered.final, /Ek doğrulama \[3\] ile karşılaştırılmalıdır\./);

		// Bibliography has ONLY R30 (#1), R12 (#2), R45 (#3) in exact matching order
		assert.match(rendered.final, /1\. Forced Air Cooling in EV Packs — Yılmaz, A\. ve ark\./);
		assert.match(rendered.final, /2\. Z-Type Air Channel Optimization — Wei Zhang ve ark\./);
		assert.match(rendered.final, /3\. Tapered Plenum Uniformity — Smith, J\./);
		assert.doesNotMatch(rendered.final, /Unrelated Background Study/);

		// Consistency check on rendered report: zero unresolved citekeys and zero orphan references!
		const consistency = checkDocumentConsistency(rendered.final);
		assert.equal(consistency.ok, true);
		assert.deepEqual(consistency.stats.unresolvedCitekeys, []);
		assert.deepEqual(consistency.stats.orphanReferences, []);
	});

	it("replaces 'hızlı taramada kullanılmaz' with 'bu koşuda çalıştırılmadı' outside hizli workflow/mode", () => {
		const stats = [
			{ channel: "openalex", status: "ok" as const, returned: 15, detail: "" },
			{ channel: "citations", status: "n/a" as const, returned: null, detail: "hızlı taramada kullanılmaz" },
		];
		const baseSynthesis = {
			schemaVersion: 1 as const,
			title: "Kapsam Raporu",
			sections: [{ title: "Özet", blocks: [{ kind: "context" as const, text: "İnceleme özeti [1]." }] }],
		};

		const kapsam = renderResearchReport({
			slug: "kapsam-cov",
			workflow: "literatur",
			mode: "kapsam",
			synthesis: baseSynthesis,
			sources: [SOURCES[2]!],
			channelStats: stats,
		});
		assert.doesNotMatch(kapsam.final, /hızlı taramada kullanılmaz/i);
		assert.match(kapsam.final, /bu koşuda çalıştırılmadı/);
		assert.doesNotMatch(kapsam.provenance, /hızlı taramada kullanılmaz/i);
		assert.match(kapsam.provenance, /bu koşuda çalıştırılmadı/);

		const hizli = renderResearchReport({
			slug: "hizli-cov",
			workflow: "literatur",
			mode: "hizli",
			synthesis: baseSynthesis,
			sources: [SOURCES[2]!],
			channelStats: stats,
		});
		assert.match(hizli.final, /hızlı taramada kullanılmaz/);

		const prov = renderProvenance({
			slug: "derin-cov",
			workflow: "derinarastir",
			mode: null,
			channelStats: stats,
		});
		assert.doesNotMatch(prov, /hızlı taramada kullanılmaz/i);
		assert.match(prov, /bu koşuda çalıştırılmadı/);
	});
});

describe("session-fix w1-render: consistency-check KATIP bibliography author extraction", () => {
	it("extracts primary author surnames from KATIP 'Title — Author — Venue — Year' format across author styles without false orphans", () => {
		const doc = [
			"# Batarya Isıl Yönetimi",
			"",
			"## Bulgular",
			"",
			"Z-tipi kanallarda belirgin düşüş saptandı (Zhang et al., 2023; Yılmaz ve ark., 2024).",
			"Ayrıca van der Berg (2022) ve García-López et al. (2021) akış dağılımını doğrulamıştır.",
			"İkili çalışmalarda (Smith & Jones, 2020; Demir ve Kaya, 2019) benzer sonuçlar raporlanmıştır.",
			"Virgülle ayrılmış yazar listesinde (Chen, 2024) verimlilik artmıştır.",
			"",
			"## Kaynakça",
			"",
			"1. Analysis of 2020 EV Battery Cooling — Wei Zhang ve ark. — Applied Thermal Engineering — 2023 — https://doi.org/10.1000/1 — bütünlük: clean",
			"2. Forced Air Thermal Uniformity — Yılmaz, A. ve ark. — Energy Conversion — 2024 — https://doi.org/10.1000/2 — bütünlük: clean",
			"3. Airflow Optimization in Packs — John van der Berg — Nature Energy — 2022 — https://doi.org/10.1000/3 — bütünlük: clean",
			"4. Manifold Geometry Study — María García-López et al. — Energies — 2021 — https://doi.org/10.1000/4 — bütünlük: clean",
			"5. Parallel Channel Comparison — A. Smith & B. Jones — IEEE Trans — 2020 — https://doi.org/10.1000/5 — bütünlük: clean",
			"6. Batarya Soğutma Analizi — Ahmet Demir ve Ayşe Kaya — Mühendislik Dergisi — 2019 — https://doi.org/10.1000/6 — bütünlük: clean",
			"7. Battery Pack Air Ducts — Li Chen, Wei Wang — J Power Sources — 2024 — https://doi.org/10.1000/7 — bütünlük: clean",
			"8. Uncited Orphan Paper — Öztürk, M. — Unused Journal — 2018 — https://doi.org/10.1000/8 — bütünlük: unknown",
		].join("\n");

		const res = checkDocumentConsistency(doc);
		assert.equal(res.ok, true);
		assert.equal(res.stats.definedReferences, 8);
		// Entries 1..7 are all matched via author-year; ONLY entry 8 is an orphan!
		assert.deepEqual(res.stats.orphanReferences, [8]);
		const orphans = res.warnings.filter((w) => w.code === "W_CONSISTENCY_ORPHAN_REFERENCE");
		assert.equal(orphans.length, 1);
		assert.match(orphans[0]?.message ?? "", /\[8\]/);
	});

	it("preserves APA, İSNAD, IEEE, and Vancouver author-year bibliography matching even with '— bütünlük:' suffix", () => {
		const doc = [
			"# Karışık Stil Testi",
			"",
			"## Bulgular",
			"",
			"APA atfı (Yılmaz, 2024) ve başlığında tire bulunan çalışma (Kaya, 2023) tutarlıdır; Vancouver atfı (Demir, 2022) bunu destekler.",
			"",
			"## Kaynakça",
			"",
			"1. Yılmaz, A., & Demir, B. (2024). CGRP Inhibitors. Headache Journal, 12(3), 45-52. — bütünlük: clean",
			"2. Kaya, C. (2023). Deep learning — a scoping review. Med AI, 5(1), 1-9. — bütünlük: clean",
			"3. Demir D, Can E. Clinical evaluation. Lancet. 2022;400(1):10-18. — bütünlük: clean",
		].join("\n");

		const res = checkDocumentConsistency(doc);
		assert.equal(res.ok, true);
		assert.deepEqual(res.stats.orphanReferences, []);
	});
});

describe("session-fix w1-render: doi-integrity Crossref batch 429/5xx retry with Retry-After", () => {
	it("retries on transient 429 respecting Retry-After (capped) and succeeds on 3rd attempt", async () => {
		let calls = 0;
		const delays: number[] = [];
		const fakeFetch = (async () => {
			calls += 1;
			if (calls === 1) {
				return new Response("Too Many Requests", { status: 429, headers: { "retry-after": "2" } });
			}
			if (calls === 2) {
				return new Response("Service Unavailable", { status: 503, headers: { "retry-after": "120" } });
			}
			return new Response(
				JSON.stringify({
					status: "ok",
					message: { items: [{ DOI: "10.1000/a" }, { DOI: "10.1000/b" }] },
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}) as typeof fetch;

		const map = await fetchCrossrefBatchAny(["10.1000/a", "10.1000/b"], {
			fetchFn: fakeFetch,
			baseDelayMs: 500,
			maxDelayMs: 5000,
			sleepFn: async (ms: number) => { delays.push(ms); },
		});

		assert.equal(calls, 3);
		assert.deepEqual(delays, [2000, 5000]); // Retry-After 2s, then Retry-After 120s capped at 5s
		assert.equal(map.size, 2);
		assert.ok(map.has("10.1000/a"));
		assert.ok(map.has("10.1000/b"));
	});

	it("uses exponential backoff when Retry-After is absent and stops after max 3 attempts on persistent 502", async () => {
		let calls = 0;
		const delays: number[] = [];
		const fakeFetch = (async () => {
			calls += 1;
			return new Response("Bad Gateway", { status: 502 });
		}) as typeof fetch;

		await assert.rejects(
			fetchCrossrefBatchAny(["10.1000/fail"], {
				fetchFn: fakeFetch,
				baseDelayMs: 250,
				maxDelayMs: 2000,
				sleepFn: async (ms: number) => { delays.push(ms); },
			}),
			/502/,
		);
		assert.equal(calls, 3);
		assert.deepEqual(delays, [250, 500]);
	});

	it("does not retry non-retryable 404/500 errors", async () => {
		let calls = 0;
		const delays: number[] = [];
		const fakeFetch = (async () => {
			calls += 1;
			return new Response("Internal Server Error", { status: 500 });
		}) as typeof fetch;

		await assert.rejects(
			fetchCrossrefBatchAny(["10.1000/err500"], {
				fetchFn: fakeFetch,
				sleepFn: async (ms: number) => { delays.push(ms); },
			}),
			/500/,
		);
		assert.equal(calls, 1);
		assert.deepEqual(delays, []);
	});
});
