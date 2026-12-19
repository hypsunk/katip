// Phase 3 deterministic seeded PRNG fuzz/property suite for scripts/lib/research/*.mjs.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { canonicalizeCorpusAuthors, normalizeOrcid } from "../scripts/lib/research/author-identity.mjs";
import { formatBibliography, formatCitationCluster } from "../scripts/lib/research/csl-formatter.mjs";
import { retractionWatchIndexFromCsv, verifyReferencesIntegrity } from "../scripts/lib/research/doi-integrity.mjs";
import { validateEvidenceBundleSync } from "../scripts/lib/research/evidence.mjs";
import {
	foldTurkish,
	isZenodoDoi,
	normalizeArxivId,
	normalizeDoi,
	normalizePmcid,
	normalizePmid,
	normalizeTitle,
} from "../scripts/lib/research/identity.mjs";
import {
	formatIntegrityLabelTr,
	getIntegrityRank,
	normalizeIntegrityStatus,
	resolveIntegrityStatus,
} from "../scripts/lib/research/inventory-biblio.mjs";
import { normalizeEnumFields, parseTolerantJson } from "../scripts/lib/research/normalize-json.mjs";
import { lintRenderedReport } from "../scripts/lib/research/output-linter.mjs";
import { importReferencesToLibrary } from "../scripts/lib/research/reference-library.mjs";
import { validateQuickScanJudgment } from "../scripts/lib/research/quick-scan-schema.mjs";
import { sha256 } from "../scripts/lib/research/workspace.mjs";

const BASE_SEED = 0x51a7_2026;
const TMP_ROOT = mkdtempSync(join(tmpdir(), "katip-fuzz-lib-"));
after(() => { try { rmSync(TMP_ROOT, { recursive: true, force: true }); } catch {} });

function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
const pick = <T,>(rng: () => number, arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)]!;
const randInt = (rng: () => number, min: number, max: number) => min + Math.floor(rng() * (max - min + 1));
const chance = (rng: () => number, p: number) => rng() < p;

function makeOrcid(digits15: string): string {
	let total = 0;
	for (let i = 0; i < 15; i += 1) total = (total + (digits15.charCodeAt(i) - 48)) * 2;
	const res = (12 - (total % 11)) % 11;
	const compact = `${digits15}${res === 10 ? "X" : String(res)}`;
	return `${compact.slice(0, 4)}-${compact.slice(4, 8)}-${compact.slice(8, 12)}-${compact.slice(12, 16)}`;
}

function recordFailure(fails: string[], seed: number, trial: number, msg: string) {
	if (fails.length < 5) fails.push(`[seed=${seed} trial=${trial}] ${msg}`);
}
function failIfAny(label: string, seed: number, totalFails: number, samples: string[]) {
	if (totalFails > 0) assert.fail(`${label}: ${totalFails} violation(s) (seed=${seed}). Samples:\n${samples.join("\n")}`);
}

const CANON_INTEGRITY = [
	"unknown", "unchecked", "pending", "unverified", "error", "clean", "verified",
	"reinstated", "corrected", "expression_of_concern", "concern", "metadata_mismatch", "not_found", "retracted",
] as const;
const PROTO_KEYS = ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf"] as const;
const HIGH_SEVERITY = new Set(["retracted", "concern", "metadata_mismatch", "expression_of_concern"]);

function mutateIntegrityToken(rng: () => number, token: string): string {
	const mode = randInt(rng, 0, 5);
	if (mode === 0) return token;
	if (mode === 1) return `  ${token.toUpperCase()}  `;
	if (mode === 2) return token.replaceAll("_", chance(rng, 0.5) ? "-" : " ");
	if (mode === 3) return token.replaceAll("i", "İ");
	if (mode === 4) return token.replaceAll("i", "ı");
	return [...token].map((c) => (chance(rng, 0.4) ? c.toUpperCase() : c)).join("");
}

test("fuzz 1: inventory-biblio canonical integrity lattice (1000 pairs/triples)", () => {
	const seed = BASE_SEED ^ 0x101;
	const rng = mulberry32(seed);
	const samples: string[] = [];
	let totalFails = 0;
	const pool = () => {
		const r = rng();
		if (r < 0.7) return mutateIntegrityToken(rng, pick(rng, CANON_INTEGRITY));
		if (r < 0.85) return pick(rng, PROTO_KEYS);
		return pick(rng, ["", "   ", "bogus_status", "ĞÜŞİÖÇ", "retract\u0307ed", "verif\u0307ied", "null", "undefined"]);
	};
	const canonKey = (raw: string) => foldTurkish(raw).trim().replace(/[\s-]+/gu, "_");
	for (let i = 0; i < 1000; i += 1) {
		const a = pool(), b = pool(), c = pool();
		const normA = normalizeIntegrityStatus(a), normB = normalizeIntegrityStatus(b);
		const rA = getIntegrityRank(a), rB = getIntegrityRank(b);
		const ab = resolveIntegrityStatus(a, b);
		const abc = resolveIntegrityStatus(ab, c);
		const rAB = getIntegrityRank(ab), rABC = getIntegrityRank(abc);
		const lbl = formatIntegrityLabelTr(a);
		if (typeof lbl !== "string" || ("polluted" in ({} as Record<string, unknown>))) {
			totalFails += 1; recordFailure(samples, seed, i, `proto/label anomaly on ${JSON.stringify(a)} -> ${JSON.stringify(lbl)}`);
		}
		if (normA !== undefined && resolveIntegrityStatus(a, a) !== normA) {
			totalFails += 1; recordFailure(samples, seed, i, `non-idempotent resolve(${JSON.stringify(a)})`);
		}
		const expA = canonKey(a), expB = canonKey(b);
		if ((CANON_INTEGRITY as readonly string[]).includes(expA) && getIntegrityRank(a) !== getIntegrityRank(expA)) {
			totalFails += 1;
			recordFailure(samples, seed, i, `canonical rank mismatch for ${JSON.stringify(a)}: got ${rA}, expected ${getIntegrityRank(expA)} (${expA})`);
		}
		if (normA && normB && rAB < Math.max(rA, rB)) {
			totalFails += 1; recordFailure(samples, seed, i, `monotonicity broken: resolve(${JSON.stringify(a)}[${rA}], ${JSON.stringify(b)}[${rB}]) -> ${JSON.stringify(ab)}[${rAB}]`);
		}
		if (normA && normB && normalizeIntegrityStatus(c) && rABC < Math.max(rAB, getIntegrityRank(c))) {
			totalFails += 1; recordFailure(samples, seed, i, `triple monotonicity broken: (${a},${b},${c}) -> ${abc}`);
		}
		const high = [expA, expB].filter((k) => HIGH_SEVERITY.has(k));
		if (high.length > 0 && rAB < Math.max(...high.map((k) => getIntegrityRank(k)))) {
			totalFails += 1;
			recordFailure(samples, seed, i, `downgraded high severity: resolve(${JSON.stringify(a)}, ${JSON.stringify(b)}) -> ${JSON.stringify(ab)}[${rAB}]`);
		}
		if (expA === "retracted" || expB === "retracted") {
			if (ab !== "retracted" && rAB < 8) {
				totalFails += 1;
				recordFailure(samples, seed, i, `retracted lost: resolve(${JSON.stringify(a)}, ${JSON.stringify(b)}) -> ${JSON.stringify(ab)}`);
			}
		}
	}
	failIfAny("inventory-biblio lattice", seed, totalFails, samples);
});

const TR_TITLES = [
	"İstanbul'da Öğrenme Analitiği ve Yapay Zekâ",
	"Türkiye'de İklim Değişikliği Etkileri Üzerine İnceleme",
	"Sağlık Hizmetlerinde Dijital Dönüşüm",
	"Deep Learning for Biomedical Literature Triage",
	"Systematic Review of Evidence Verification",
];
const ALL_DOIS = ["10.1000/alpha.1", "10.1000/beta.2", "10.1000/GAMMA.3", "10.5281/zenodo.1001", "10.5281/zenodo.1002", "10.48550/arxiv.2401.00001"];
const ALL_PMIDS = ["12345678", "23456789", "34567890"];
const ALL_PMCIDS = ["PMC111111", "PMC222222"];
const ALL_ARXIV = ["2401.00001", "2402.00002", "2403.00003"];
const BIB_INTEG = ["verified", "clean", "concern", "corrected", "retracted", "unverified", "metadata_mismatch"] as const;

type CslItem = Record<string, unknown>;
type RawIds = { doi?: string; pmid?: string; pmcid?: string; arxiv?: string; integrity?: string; isZenodo: boolean };

function extractRawIds(item: CslItem): RawIds {
	const url = typeof item.URL === "string" ? item.URL : undefined;
	const doi = normalizeDoi(item.DOI) ?? (url && /doi\.org\//iu.test(url) ? normalizeDoi(url) : undefined);
	const arxiv = (doi?.startsWith("10.48550/arxiv.") ? normalizeArxivId(doi.slice("10.48550/arxiv.".length)) : undefined) ?? normalizeArxivId(url);
	return {
		doi, pmid: normalizePmid(item.PMID), pmcid: normalizePmcid(item.PMCID), arxiv,
		integrity: typeof item.integrity === "string" ? item.integrity : undefined,
		isZenodo: Boolean(doi && isZenodoDoi(doi)),
	};
}

function idsConflict(a: RawIds, b: RawIds): string | null {
	if (a.doi && b.doi && a.doi !== b.doi && !(a.isZenodo && b.isZenodo)) return `DOI ${a.doi} != ${b.doi}`;
	if (a.pmid && b.pmid && a.pmid !== b.pmid) return `PMID ${a.pmid} != ${b.pmid}`;
	if (a.pmcid && b.pmcid && a.pmcid !== b.pmcid) return `PMCID ${a.pmcid} != ${b.pmcid}`;
	if (a.arxiv && b.arxiv && a.arxiv !== b.arxiv) return `arXiv ${a.arxiv} != ${b.arxiv}`;
	return null;
}

test("fuzz 2: reference-library CSL-JSON import isolation & worst-wins merge (150 batches)", () => {
	const seed = BASE_SEED ^ 0x202;
	const rng = mulberry32(seed);
	const samples: string[] = [];
	let totalFails = 0;
	for (let b = 0; b < 150; b += 1) {
		const ws = join(TMP_ROOT, `ref-ws-${b}`);
		mkdirSync(ws, { recursive: true });
		const n = randInt(rng, 2, 6);
		const sharedTitle = chance(rng, 0.75) ? pick(rng, TR_TITLES) : undefined;
		const sharedYear = chance(rng, 0.7) ? randInt(rng, 2019, 2025) : undefined;
		const batch: CslItem[] = [];
		const raws: RawIds[] = [];
		for (let i = 0; i < n; i += 1) {
			const item: CslItem = { "citation-key": `ref-${i + 1}` };
			if (sharedTitle && chance(rng, 0.8)) item.title = sharedTitle;
			else if (chance(rng, 0.65)) item.title = pick(rng, TR_TITLES);
			if (sharedYear && chance(rng, 0.8)) item.issued = { "date-parts": [[sharedYear]] };
			else if (chance(rng, 0.5)) item.year = randInt(rng, 2018, 2026);
			if (chance(rng, 0.65)) item.DOI = chance(rng, 0.3) ? `https://doi.org/${pick(rng, ALL_DOIS)}` : pick(rng, ALL_DOIS);
			if (chance(rng, 0.45)) item.PMID = chance(rng, 0.3) ? `PMID:${pick(rng, ALL_PMIDS)}` : pick(rng, ALL_PMIDS);
			if (chance(rng, 0.35)) item.PMCID = pick(rng, ALL_PMCIDS);
			if (chance(rng, 0.5)) {
				item.URL = chance(rng, 0.6) ? `https://arxiv.org/abs/${pick(rng, ALL_ARXIV)}` : `https://example.org/p/${i}`;
			}
			if (chance(rng, 0.7)) item.integrity = pick(rng, BIB_INTEG);
			batch.push(item);
			raws.push(extractRawIds(item));
		}
		// Inject 3-record arXiv-drop sequence occasionally (guaranteed coverage of URL shadowing).
		if (b % 15 === 0) {
			const seq: CslItem[] = [
				{ "citation-key": "ref-1", title: "İstanbul Ortak Çalışma", year: 2024, DOI: "10.1000/shadow.1", URL: "https://example.org/landing", integrity: "verified" },
				{ "citation-key": "ref-2", title: "İstanbul Ortak Çalışma", year: 2024, DOI: "10.1000/shadow.1", URL: "https://arxiv.org/abs/2401.00001", integrity: "retracted" },
				{ "citation-key": "ref-3", title: "İstanbul Ortak Çalışma", year: 2024, URL: "https://arxiv.org/abs/2402.00002", integrity: "verified" },
			];
			batch.splice(0, batch.length, ...seq);
			raws.splice(0, raws.length, ...seq.map(extractRawIds));
		}
		// Track exact merge groups by incremental import.
		const groups: RawIds[][] = [];
		let prevLen = 0;
		let prevSnap: string[] = [];
		for (let i = 0; i < batch.length; i += 1) {
			const inPath = `in-${i}.json`;
			writeFileSync(join(ws, inPath), JSON.stringify([batch[i]]), "utf8");
			const res = importReferencesToLibrary({ workspace: ws, inputPath: inPath });
			const curSnap = res.entries.map((e) => JSON.stringify(e));
			if (res.total > prevLen) {
				groups.push([raws[i]!]);
			} else {
				const idx = curSnap.findIndex((s: string, k: number) => s !== prevSnap[k]);
				if (idx >= 0) {
					const grp = groups[idx]!;
					for (const prev of grp) {
						const conflict = idsConflict(prev, raws[i]!);
						if (conflict) {
							totalFails += 1;
							recordFailure(samples, seed, b, `merged conflicting IDs (${conflict}) into entry #${idx}: batch=${JSON.stringify(batch)}`);
						}
					}
					grp.push(raws[i]!);
				}
			}
			prevLen = res.total;
			prevSnap = curSnap;
		}
		// Check pigeonhole minimum: entries count must be >= max distinct non-Zenodo DOI, PMID, PMCID, arXiv.
		const distinctDoi = new Set(raws.filter((r) => r.doi && !r.isZenodo).map((r) => r.doi!)).size;
		const distinctPmid = new Set(raws.filter((r) => r.pmid).map((r) => r.pmid!)).size;
		const distinctPmcid = new Set(raws.filter((r) => r.pmcid).map((r) => r.pmcid!)).size;
		const distinctArxiv = new Set(raws.filter((r) => r.arxiv).map((r) => r.arxiv!)).size;
		const minExpected = Math.max(distinctDoi, distinctPmid, distinctPmcid, distinctArxiv);
		// Verify worst-wins integrity across each merged group (and confirm one-shot matches incremental count).
		const wsOne = join(TMP_ROOT, `ref-one-${b}`);
		mkdirSync(wsOne, { recursive: true });
		writeFileSync(join(wsOne, "batch.json"), JSON.stringify(batch), "utf8");
		const oneRes = importReferencesToLibrary({ workspace: wsOne, inputPath: "batch.json" });
		if (oneRes.total < minExpected) {
			totalFails += 1;
			recordFailure(samples, seed, b, `conflicting IDs collapsed: total=${oneRes.total} < minExpected=${minExpected} (doi=${distinctDoi}, pmid=${distinctPmid}, pmcid=${distinctPmcid}, arxiv=${distinctArxiv}) batch=${JSON.stringify(batch)}`);
		}
		for (let g = 0; g < groups.length; g += 1) {
			const grpIntegs = groups[g]!.map((r) => r.integrity).filter((v): v is string => Boolean(v));
			if (grpIntegs.length === 0) continue;
			const expected = grpIntegs.reduce((acc, cur) => resolveIntegrityStatus(acc, cur) ?? acc);
			const actual = oneRes.entries[g]?.integrity;
			if (oneRes.total === groups.length && actual !== expected) {
				totalFails += 1;
				recordFailure(samples, seed, b, `group #${g} integrity ${JSON.stringify(actual)} != worst-wins ${JSON.stringify(expected)}`);
			}
		}
	}
	failIfAny("reference-library merge invariants", seed, totalFails, samples);
});

test("fuzz 3: evidence bundle passageRef soundness across stances (250 trials)", () => {
	const seed = BASE_SEED ^ 0x303;
	const rng = mulberry32(seed);
	const ws = join(TMP_ROOT, "ev-ws");
	mkdirSync(ws, { recursive: true });
	const docText = "# Rapor\n\nMetin iddiası burada yer alır.\n";
	const docDigest = sha256(docText);
	const snapText = "Bu çalışma yöntemin etkinliğini   doğruladı. Ek olarak örneklem boyutu 120 kişidir. 😊 İstanbul verisi.";
	const snapText2 = "İkinci kaynak tamamen farklı bir sonuç bildirmiştir ve kontrol grubu bulunmamaktadır.";
	const art1 = JSON.stringify({ kind: "text", text: snapText });
	const art2 = JSON.stringify({ kind: "text", text: snapText2 });
	const artHash1 = sha256(Buffer.from(art1, "utf8"));
	const artHash2 = sha256(Buffer.from(art2, "utf8"));
	writeFileSync(join(ws, "s1.json"), art1, "utf8");
	writeFileSync(join(ws, "s2.json"), art2, "utf8");
	const realStart = 0, realEnd = 45;
	const realQuote = snapText.slice(realStart, realEnd);
	const wsQuote = realQuote.replace(/\s+/gu, "  ").normalize("NFD");
	const fabQuote = "Bu uydurma alıntı kaynak metinde kesinlikle yoktur.";
	const stances = ["supports", "contradicts", "does_not_address"] as const;
	const modes = ["real", "ws_varied", "missing", "empty", "wrong_snap", "fab_quote", "fab_hash", "bad_span", "wrong_kind", "mixed_bad", "proto_id"] as const;
	const samples: string[] = [];
	let totalFails = 0;

	for (let i = 0; i < 250; i += 1) {
		const verdict = pick(rng, stances);
		const mode = pick(rng, modes);
		const scope = verdict === "does_not_address" ? (chance(rng, 0.7) ? "full_text" : "abstract") : pick(rng, ["full_text", "abstract", "snippet"] as const);
		const complete = scope === "full_text" ? chance(rng, 0.85) : false;
		const integrity = pick(rng, ["unknown", "clean", "retracted", "expression_of_concern"] as const);
		const passages: Record<string, unknown>[] = [];
		let passageRefs: string[] = [];
		if (mode === "real") {
			passages.push({ id: "p-ok", snapshotId: "s1", quote: realQuote, quoteHash: sha256(realQuote), locator: { kind: "text", start: realStart, end: realEnd } });
			passageRefs = ["p-ok"];
		} else if (mode === "ws_varied") {
			passages.push({ id: "p-ws", snapshotId: "s1", quote: wsQuote, quoteHash: sha256(wsQuote), locator: { kind: "text", start: realStart, end: realEnd } });
			passageRefs = ["p-ws"];
		} else if (mode === "missing") {
			passageRefs = ["p-missing"];
		} else if (mode === "proto_id") {
			passageRefs = [pick(rng, PROTO_KEYS)];
		} else if (mode === "empty") {
			passageRefs = [];
		} else if (mode === "wrong_snap") {
			const q2 = snapText2.slice(0, 30);
			passages.push({ id: "p-s2", snapshotId: "s2", quote: q2, quoteHash: sha256(q2), locator: { kind: "text", start: 0, end: 30 } });
			passageRefs = ["p-s2"];
		} else if (mode === "fab_quote") {
			passages.push({ id: "p-fab", snapshotId: "s1", quote: fabQuote, quoteHash: sha256(fabQuote), locator: { kind: "text", start: 0, end: fabQuote.length } });
			passageRefs = ["p-fab"];
		} else if (mode === "fab_hash") {
			passages.push({ id: "p-h", snapshotId: "s1", quote: realQuote, quoteHash: sha256("wrong"), locator: { kind: "text", start: realStart, end: realEnd } });
			passageRefs = ["p-h"];
		} else if (mode === "bad_span") {
			const start = chance(rng, 0.5) ? snapText.indexOf("\u{1F60A}") + 1 : snapText.length + 5;
			passages.push({ id: "p-sp", snapshotId: "s1", quote: realQuote, quoteHash: sha256(realQuote), locator: { kind: "text", start, end: start + 10 } });
			passageRefs = ["p-sp"];
		} else if (mode === "wrong_kind") {
			passages.push({ id: "p-wk", snapshotId: "s1", quote: realQuote, quoteHash: sha256(realQuote), locator: { kind: "page_text", page: 1, start: 0, end: realEnd } });
			passageRefs = ["p-wk"];
		} else {
			passages.push({ id: "p-ok", snapshotId: "s1", quote: realQuote, quoteHash: sha256(realQuote), locator: { kind: "text", start: realStart, end: realEnd } });
			passages.push({ id: "p-fab", snapshotId: "s1", quote: fabQuote, quoteHash: sha256(fabQuote), locator: { kind: "text", start: 0, end: fabQuote.length } });
			passageRefs = ["p-ok", "p-fab"];
		}
		const proposal = {
			schemaVersion: 1, documentDigest: docDigest,
			sources: [
				{ id: "src1", url: "https://example.org/1", title: "Kaynak 1", integrity, integrityEvidenceRef: integrity === "clean" ? "s1" : null },
				{ id: "src2", url: "https://example.org/2", title: "Kaynak 2", integrity: "unknown", integrityEvidenceRef: null },
			],
			snapshots: [
				{ id: "s1", sourceId: "src1", origin: "tool_output", scope, capturedAt: "2026-01-01T00:00:00Z", artifactPath: "s1.json", contentHash: artHash1, complete, completenessEvidence: complete ? "tam" : "" },
				{ id: "s2", sourceId: "src2", origin: "tool_output", scope: "full_text", capturedAt: "2026-01-01T00:00:00Z", artifactPath: "s2.json", contentHash: artHash2, complete: true, completenessEvidence: "tam" },
			],
			passages,
			claims: [{ id: "c1", text: "İddia 1", critical: true }],
			assessments: [{
				id: "a1", claimId: "c1", sourceId: "src1", snapshotId: "s1",
				assessment: "assessed", verdict, scope, rationale: "test", passageRefs,
				assessedCoverage: 1, assessor: { kind: "agent", id: "tester" },
			}],
		};
		const res = validateEvidenceBundleSync({ workspace: ws, documentPath: "doc.md", proposalPath: "prop.json", documentText: docText, proposal, skipStaleCheck: true });
		const invalidMode = mode !== "real" && mode !== "ws_varied";
		if (invalidMode && (res.ok || res.verdict !== "BLOCKED")) {
			totalFails += 1; recordFailure(samples, seed, i, `invalid passage mode=${mode} stance=${verdict} passed: ok=${res.ok} verdict=${res.verdict}`);
		}
		if (scope === "snippet" && res.ok) {
			totalFails += 1; recordFailure(samples, seed, i, `snippet evidence passed under stance=${verdict}`);
		}
		if (integrity === "retracted" && verdict === "supports" && res.ok) {
			totalFails += 1; recordFailure(samples, seed, i, `retracted support passed`);
		}
		if (verdict === "does_not_address" && (scope !== "full_text" || !complete) && res.ok) {
			totalFails += 1; recordFailure(samples, seed, i, `does_not_address passed with scope=${scope} complete=${complete}`);
		}
	}
	failIfAny("evidence passageRef invariants", seed, totalFails, samples);
});

test("fuzz 4: doi-integrity metadataRetracted + Retraction Watch + fuzzy resolution (200 records)", async () => {
	const seed = BASE_SEED ^ 0x404;
	const rng = mulberry32(seed);
	const samples: string[] = [];
	let totalFails = 0;
	const rwRows = ["OriginalPaperDOI,Reason,RetractionNature,RetractionDOI,RetractionDate"];
	const rwState = new Map<string, "retracted" | "concern" | "corrected" | "clean">();
	const poolDois: string[] = [];
	for (let k = 0; k < 24; k += 1) {
		const d = `10.1000/fuzz.${k}`;
		poolDois.push(d);
		const st = pick(rng, ["retracted", "concern", "corrected", "clean"] as const);
		rwState.set(d, st);
		if (st === "retracted") {
			const nat = pick(rng, ["Retraction", "Withdrawal", "Removal"]);
			rwRows.push(`${chance(rng, 0.3) ? d.toUpperCase() : d},"+Falsification",${nat},10.1000/notice.${k},2025/05/01`);
			if (chance(rng, 0.4)) rwRows.push(`${d},"+Update",Correction,10.1000/corr.${k},2025/06/01`);
		} else if (st === "concern") {
			rwRows.push(`${d},"+Inquiry",Expression of Concern,10.1000/eoc.${k},2025/05/01`);
		} else if (st === "corrected") {
			rwRows.push(`${d},"+Typo",Correction,10.1000/corr.${k},2025/05/01`);
		}
	}
	const rwPath = join(TMP_ROOT, "rw-fuzz.csv");
	const rwCsv = rwRows.join("\n");
	writeFileSync(rwPath, rwCsv, "utf8");
	const parsedRw = retractionWatchIndexFromCsv(rwCsv);
	assert.ok(parsedRw.size > 0);

	const entries: Record<string, unknown>[] = [];
	const expectedRetracted: boolean[] = [];
	const doiByTitle = new Map<string, string>();
	for (let i = 0; i < 200; i += 1) {
		const hasDoi = chance(rng, 0.5);
		const targetDoi = pick(rng, poolDois);
		const metaRet = chance(rng, 0.35);
		const title = `Fuzz Study Number ${i} On Verification Methods`;
		doiByTitle.set(title, targetDoi);
		const entry: Record<string, unknown> = { citekey: `k${i}`, title, authors: ["Ahmet Yılmaz"], year: 2023 };
		if (metaRet) entry[chance(rng, 0.5) ? "retracted" : "isRetracted"] = true;
		if (hasDoi) entry.doi = chance(rng, 0.25) ? `https://doi.org/${targetDoi.toUpperCase()}` : targetDoi;
		else if (chance(rng, 0.15)) entry.rawDoi = "bad-doi";
		entries.push(entry);
		const rwRet = rwState.get(targetDoi) === "retracted";
		// Note: fuzzy resolves every DOI-less entry with title to targetDoi unless we simulate 404.
		expectedRetracted.push(metaRet || rwRet);
	}
	const mockFetch: typeof globalThis.fetch = async (urlInput) => {
		const u = new URL(String(urlInput));
		if (u.hostname === "api.crossref.org" && u.searchParams.has("query.bibliographic")) {
			const q = u.searchParams.get("query.bibliographic") ?? "";
			const m = /Fuzz Study Number \d+ On Verification Methods/u.exec(q);
			const matchedDoi = m ? doiByTitle.get(m[0]) : undefined;
			const items = matchedDoi && m ? [{ DOI: matchedDoi, title: [m[0]], author: [{ given: "Ahmet", family: "Yılmaz" }], issued: { "date-parts": [[2023]] } }] : [];
			return new Response(JSON.stringify({ message: { items } }), { status: 200 });
		}
		if (u.hostname === "api.crossref.org" && u.searchParams.has("filter")) {
			const filter = u.searchParams.get("filter") ?? "";
			const items = filter.split(",").map((s) => s.replace(/^doi:/u, "")).map((d) => ({
				DOI: d, title: ["Shared Fuzz Work"], author: [{ given: "Ahmet", family: "Yılmaz" }], issued: { "date-parts": [[2023]] },
			}));
			return new Response(JSON.stringify({ message: { items } }), { status: 200 });
		}
		if (u.hostname === "api.openalex.org") return new Response(JSON.stringify({ results: [] }), { status: 200 });
		return new Response(JSON.stringify({}), { status: 404 });
	};
	const report = await verifyReferencesIntegrity(entries, {
		cachePath: rwPath, offlineOnly: false, checkJournals: false, checkMetadataMatch: false,
		fetchFn: mockFetch, crossrefBatchSize: 20, crossrefConcurrency: 2, doiLessConcurrency: 8,
	});
	// Check duplicate-DOI metadataRetracted propagation carefully.
	const metaRetDois = new Set(entries.filter((e) => e.doi && (e.retracted || e.isRetracted)).map((e) => normalizeDoi(e.doi)));
	for (let i = 0; i < entries.length; i += 1) {
		const res = report.results[i]!;
		const e = entries[i]!;
		const d = e.doi ? normalizeDoi(e.doi) : res.resolvedDoi;
		const mustRet = Boolean(e.retracted || e.isRetracted || (e.doi && metaRetDois.has(normalizeDoi(e.doi))) || (d && rwState.get(d) === "retracted"));
		if (mustRet && (!res.isRetracted || res.status !== "retracted")) {
			totalFails += 1;
			recordFailure(samples, seed, i, `retracted dropped: doi=${d} metaRet=${Boolean(e.retracted || e.isRetracted)} rw=${d ? rwState.get(d) : "?"} -> status=${res.status} isRetracted=${res.isRetracted}`);
		}
		if (res.status === "retracted" && !res.isRetracted) {
			totalFails += 1; recordFailure(samples, seed, i, `status=retracted but isRetracted=${res.isRetracted}`);
		}
		if (!expectedRetracted[i] && mustRet && !metaRetDois.has(d)) {
			totalFails += 1; recordFailure(samples, seed, i, `unexpected mustRet mismatch at ${i}`);
		}
	}
	failIfAny("doi-integrity invariants", seed, totalFails, samples);
});

const STYLES = ["apa", "ieee", "vancouver", "isnad"] as const;

test("fuzz 5a: csl-formatter + output-linter baseline across all styles (100 bibliographies)", () => {
	const seed = BASE_SEED ^ 0x501;
	const rng = mulberry32(seed);
	const samples: string[] = [];
	let totalFails = 0;
	for (let b = 0; b < 100; b += 1) {
		const count = randInt(rng, 2, 6);
		const items = Array.from({ length: count }, (_, idx) => ({
			id: `k${idx + 1}`, type: pick(rng, ["article-journal", "book", "paper-conference"]),
			title: `Araştırma Konusu ${idx + 1} İncelemesi`,
			author: [{ given: pick(rng, ["Ahmet", "Zeynep", "Osman"]), family: pick(rng, ["Yılmaz", "Demir", "Yüksel"]) }],
			issued: { "date-parts": [[randInt(rng, 2015, 2025)]] },
			"container-title": "Türkçe Bilim Dergisi", volume: String(randInt(rng, 1, 20)), issue: String(randInt(rng, 1, 6)), page: "10-20",
			DOI: `10.1000/csl.${b}.${idx}`,
		}));
		for (const style of STYLES) {
			const bib = formatBibliography(items, { style, locale: "tr-TR" });
			const idxMap = Object.fromEntries(items.map((it, i) => [it.id, i + 1]));
			const citeText = style === "ieee"
				? items.map((_, i) => `[${i + 1}]`).join(" ")
				: style === "vancouver"
					? formatCitationCluster(items, { style, locale: "tr-TR", indexMap: idxMap })
					: formatCitationCluster(items, { style, locale: "tr-TR" });
			const md = `# Başlık\n\n## Bulgular\n\nBu bulgu literatürde raporlanmıştır ${citeText}.\n\n## Kaynakça\n\n${bib.text}\n`;
			const lint = lintRenderedReport(md, { requireCitations: style === "ieee", language: "tr" });
			const orphans = lint.errors.filter((e: { code: string }) => e.code === "E_LINT_ORPHAN_CITATION");
			if (style === "ieee" && orphans.length > 0) {
				totalFails += 1; recordFailure(samples, seed, b, `IEEE false orphan: ${JSON.stringify(orphans)}`);
			}
			if (!bib.text.trim()) { totalFails += 1; recordFailure(samples, seed, b, `empty bib for style=${style}`); }
		}
	}
	failIfAny("csl-formatter + output-linter baseline", seed, totalFails, samples);
});

test("fuzz 5b: output-linter ranges, inline code, and nested fenced code blocks (100 trials)", () => {
	const seed = BASE_SEED ^ 0x502;
	const rng = mulberry32(seed);
	const samples: string[] = [];
	let totalFails = 0;
	for (let b = 0; b < 100; b += 1) {
		const count = randInt(rng, 3, 5);
		const items = Array.from({ length: count }, (_, idx) => ({
			id: `r${idx + 1}`, type: "article-journal", title: `Deneysel Çalışma ${idx + 1}`,
			author: [{ given: "Ayşe", family: "Kaya" }], issued: { "date-parts": [[2024]] },
			"container-title": "Bilim Dergisi", DOI: `10.1000/lint.${b}.${idx}`,
		}));
		const bib = formatBibliography(items, { style: "ieee", locale: "tr-TR" }).text;
		const variant = b % 4;
		let body = "";
		if (variant === 0) body = `Bulgular birlikte uyumludur [1-${count}].`;
		else if (variant === 1) body = `Bulgular uyumludur [1–${count}].`;
		else if (variant === 2) body = `Bulgular ${items.map((_, i) => `[${i + 1}]`).join(", ")} ve örnek kod \`[99]\` şeklindedir.`;
		else {
			const outer = chance(rng, 0.5) ? "````" : "```";
			const inner = outer === "````" ? "```" : "~~~";
			body = `Bulgular ${items.map((_, i) => `[${i + 1}]`).join(", ")}.\n\n${outer}md\n${inner}\nörnek [99]\n${inner}\nörnek2 [98]\n${outer}`;
		}
		const md = `# Başlık\n\n## Bulgular\n\n${body}\n\n## Kaynakça\n\n${bib}\n`;
		const lint = lintRenderedReport(md, { requireCitations: true, language: "tr" });
		const orphans = lint.errors.filter((e: { code: string }) => e.code === "E_LINT_ORPHAN_CITATION");
		if (orphans.length > 0) {
			totalFails += 1;
			recordFailure(samples, seed, b, `variant=${variant} body=${JSON.stringify(body)} -> ${JSON.stringify(orphans.map((o: { message: string }) => o.message))}`);
		}
	}
	failIfAny("output-linter ranges/inline-code/fences", seed, totalFails, samples);
});

const TR_SURNAMES = ["Yüksel", "Yılmaz", "Demir", "Kaya", "Özdemir", "Smith"];
const SAME_INIT_GIVENS: Record<string, string[]> = {
	O: ["Osman", "Oğuzhan", "Onur", "Orhan"],
	A: ["Ahmet", "Ali", "Ayşe", "Arda"],
	J: ["John", "Jane", "James", "Julia"],
};

test("fuzz 6: author-identity no false merge of distinct full first names (150 clusters)", () => {
	const seed = BASE_SEED ^ 0x606;
	const rng = mulberry32(seed);
	const samples: string[] = [];
	let totalFails = 0;
	for (let i = 0; i < 150; i += 1) {
		const surname = pick(rng, TR_SURNAMES);
		const init = pick(rng, ["O", "A", "J"] as const);
		const givens = SAME_INIT_GIVENS[init]!;
		const g1 = givens[0]!, g2 = givens[1]!;
		const orcid1 = makeOrcid(String(100000000000000 + i * 2));
		const orcid2 = makeOrcid(String(100000000000001 + i * 2));
		assert.equal(normalizeOrcid(orcid1), orcid1);
		assert.equal(normalizeOrcid(orcid1.slice(0, -1) + (orcid1.endsWith("0") ? "1" : "0")), undefined);
		const initForm = pick(rng, [`${init}. ${surname}`, `${surname}, ${init}.`, `${surname} ${init}`]);
		const useInitOrcid = chance(rng, 0.45);
		const records = [
			{ id: "r0", authors: [useInitOrcid ? { name: initForm, orcid: orcid1 } : initForm] },
			{ id: "r1", authors: [chance(rng, 0.25) ? { name: `${g1} ${surname}`, orcid: orcid1 } : `${g1} ${surname}`] },
			{ id: "r2", authors: [chance(rng, 0.25) ? { name: `${g2} ${surname}`, orcid: orcid2 } : `${g2} ${surname}`] },
		];
		const out = canonicalizeCorpusAuthors(records);
		const c1 = out[1]!.authors[0]!, c2 = out[2]!.authors[0]!;
		const r1Orcid = out[1]!.authorProfiles?.[0]?.orcid;
		const r2Orcid = out[2]!.authorProfiles?.[0]?.orcid;
		if (c1 === c2) {
			totalFails += 1;
			recordFailure(samples, seed, i, `distinct full names merged (${g1} ${surname} & ${g2} ${surname}) via ${JSON.stringify(records[0]!.authors[0])} -> both became ${JSON.stringify(c1)}`);
		}
		if (r1Orcid && r2Orcid && r1Orcid === r2Orcid) {
			totalFails += 1; recordFailure(samples, seed, i, `same ORCID assigned to distinct full names ${g1}/${g2} ${surname}`);
		}
	}
	failIfAny("author-identity distinct full-name separation", seed, totalFails, samples);
});

const STRENGTH_VARIANTS = [
	{ raw: "GÜÇLÜ", expected: "güçlü" }, { raw: "guclu", expected: "güçlü" },
	{ raw: "ORTA", expected: "orta" }, { raw: "SINIRLI", expected: "sınırlı" },
	{ raw: "ÇELİŞKİLİ", expected: "çelişkili" }, { raw: "celiskili", expected: "çelişkili" },
	{ raw: "CELİSKİLİ", expected: "çelişkili" }, { raw: "c\u0327eli\u0307s\u0327kili\u0307", expected: "çelişkili" },
] as const;

test("fuzz 7: quick-scan-schema Turkish casing & RETRACTED integrity guard (150 judgments)", () => {
	const seed = BASE_SEED ^ 0x707;
	const rng = mulberry32(seed);
	const samples: string[] = [];
	let totalFails = 0;
	for (let i = 0; i < 150; i += 1) {
		const isRetractTest = i % 2 === 0;
		const integ = isRetractTest ? pick(rng, ["RETRACTED", "Retracted", " retracted ", "retracted"]) : "verified";
		const strVar = pick(rng, STRENGTH_VARIANTS);
		const inv = {
			records: [
				{ recordId: "R1", integrity: integ },
				{ recordId: "R2", integrity: "verified" },
				{ recordId: "R3", integrity: "verified" },
			],
		};
		const judgment = {
			schemaVersion: 1, title: "Hızlı Tarama", question: "Test sorusu?",
			scores: [
				{ recordId: "R1", relevance: 92, reason: "İlgili" },
				{ recordId: "R2", relevance: 90, reason: "İlgili" },
				{ recordId: "R3", relevance: 88, reason: "İlgili" },
			],
			summaries: [
				{ recordId: "R1", summary: "Özet 1" },
				{ recordId: "R2", summary: "Özet 2" },
				{ recordId: "R3", summary: "Özet 3" },
			],
			takeaways: [{ text: "Çıkarım", recordIds: [isRetractTest ? "R1" : "R2"], evidenceLevel: strVar.raw }],
			themes: [{ heading: "Tema", explanation: "Açıklama", recordIds: [isRetractTest ? "R1" : "R2"], evidenceStrength: strVar.raw }],
			limitations: ["Kısıt 1"],
		};
		const res = validateQuickScanJudgment(judgment, inv as unknown as Parameters<typeof validateQuickScanJudgment>[1]);
		if (isRetractTest && res.ok) {
			totalFails += 1; recordFailure(samples, seed, i, `retracted integrity ${JSON.stringify(integ)} bypassed validation (ok=true)`);
		}
		if (!isRetractTest) {
			if (!res.ok) {
				totalFails += 1; recordFailure(samples, seed, i, `Turkish strength ${JSON.stringify(strVar.raw)} rejected: ${res.feedback}`);
			} else if (!res.value || res.value.takeaways[0]?.evidenceLevel !== strVar.expected || res.value.themes?.[0]?.evidenceStrength !== strVar.expected) {
				totalFails += 1; recordFailure(samples, seed, i, `strength not normalized: got ${res.value?.takeaways[0]?.evidenceLevel}, expected ${strVar.expected}`);
			}
		}
	}
	failIfAny("quick-scan-schema Turkish casing & RETRACTED guard", seed, totalFails, samples);
});

test("fuzz 8: normalize-json + identity idempotence, surrogates, huge inputs & proto keys (300 trials)", () => {
	const seed = BASE_SEED ^ 0x808;
	const rng = mulberry32(seed);
	const samples: string[] = [];
	let totalFails = 0;
	const weird = [
		null, undefined, 0, 42, {}, [], "", "   ", "\uD800", "\uDC00", "10.1000/\uD800abc",
		`10.1000/${"a".repeat(20_000)}`, "https://dx.doi.org/10.1000/XYZ(1).", "doi: https://doi.org/10.1000/ABC)",
		"https://arxiv.org/pdf/2401.12345v3.pdf", "arXiv:cs.LG/0601001v2", "PMID: 12345678",
		"https://pmc.ncbi.nlm.nih.gov/articles/PMC123456/", "İIıiŞĞÜÖÇâîû", "a\u0307b\u0307",
		"```json\n{\"status\":\"ok\",}\n```", "{\"status\":\"constructor\"}", "{\"status\":\"__proto__\"}",
		"{\"status\":\"toString\"}", "{\"constructor\":\"name\"}",
		"{\"__proto__\":{\"polluted\":true}}", "x".repeat(25_000), "{".repeat(500),
	];
	const rules = { status: { ok: "ok", fail: "fail" } };
	for (let i = 0; i < 300; i += 1) {
		const raw = i < weird.length ? weird[i] : pick(rng, weird);
		const d1 = normalizeDoi(raw), a1 = normalizeArxivId(raw), p1 = normalizePmid(raw), c1 = normalizePmcid(raw), t1 = normalizeTitle(raw);
		if (d1 !== undefined && normalizeDoi(d1) !== d1) { totalFails += 1; recordFailure(samples, seed, i, `normalizeDoi not idempotent: ${d1}`); }
		if (a1 !== undefined && normalizeArxivId(a1) !== a1) { totalFails += 1; recordFailure(samples, seed, i, `normalizeArxivId not idempotent: ${a1}`); }
		if (p1 !== undefined && normalizePmid(p1) !== p1) { totalFails += 1; recordFailure(samples, seed, i, `normalizePmid not idempotent: ${p1}`); }
		if (c1 !== undefined && normalizePmcid(c1) !== c1) { totalFails += 1; recordFailure(samples, seed, i, `normalizePmcid not idempotent: ${c1}`); }
		if (t1 !== undefined && normalizeTitle(t1) !== t1) { totalFails += 1; recordFailure(samples, seed, i, `normalizeTitle not idempotent: ${t1}`); }
		if (typeof raw === "string") {
			const f1 = foldTurkish(raw);
			if (foldTurkish(f1) !== f1) { totalFails += 1; recordFailure(samples, seed, i, `foldTurkish not idempotent`); }
		}
		const pj = parseTolerantJson(raw);
		if (pj.ok && pj.value !== null && typeof pj.value === "object") {
			const orig = pj.value as Record<string, unknown>;
			const norm = normalizeEnumFields(pj.value, rules) as Record<string, unknown>;
			if ("polluted" in ({} as Record<string, unknown>)) {
				totalFails += 1; recordFailure(samples, seed, i, `Object.prototype polluted!`);
			}
			for (const [k, v] of Object.entries(norm)) {
				if (typeof v === "function") {
					totalFails += 1; recordFailure(samples, seed, i, `normalizeEnumFields coerced ${k} into function from ${JSON.stringify(raw)}`);
				} else if (k === "status" && orig[k] === "__proto__" && v === Object.prototype) {
					totalFails += 1; recordFailure(samples, seed, i, `normalizeEnumFields coerced status="__proto__" into Object.prototype`);
				} else if (k === "constructor" && typeof orig[k] === "string" && v !== orig[k]) {
					totalFails += 1; recordFailure(samples, seed, i, `normalizeEnumFields coerced ${k}=${JSON.stringify(orig[k])} into ${JSON.stringify(v)}`);
				}
			}
		}
	}
	failIfAny("normalize-json + identity invariants", seed, totalFails, samples);
});
