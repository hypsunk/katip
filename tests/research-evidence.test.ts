import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
	pickArtifactPath,
	sha256,
	validateEvidenceBundleSync,
	writeEvidenceArtifacts,
} from "../scripts/lib/research/index.mjs";

interface Workspace {
	root: string;
	documentPath: string;
	proposalPath: string;
	artifactPath: string;
	artifactHash: string;
	text: string;
}

const DOCUMENT = "Bulgu: Transformer modelleri MMLU testinde yüksek başarı gösterir. 😀 Sınır.";
const PAGE_TEXT = "Özet satırı. Transformer modelleri MMLU testinde yüksek başarı gösterir. Sonuç: evet.";

function createWorkspace(options: { document?: string; artifact?: unknown } = {}): Workspace {
	const root = mkdtempSync(join(tmpdir(), "katip-evidence-"));
	const text = options.document ?? DOCUMENT;
	const documentPath = "draft.md";
	writeFileSync(join(root, documentPath), text, "utf8");
	mkdirSync(join(root, "draft.md.sources"), { recursive: true });
	const artifact = options.artifact ?? { kind: "pages", pages: [{ page: 3, text: PAGE_TEXT }] };
	const artifactText = JSON.stringify(artifact);
	writeFileSync(join(root, "draft.md.sources", "page3.json"), artifactText, "utf8");
	return {
		root,
		documentPath,
		proposalPath: "draft.md.claims.proposed.json",
		artifactPath: "draft.md.sources/page3.json",
		artifactHash: sha256(artifactText),
		text,
	};
}

function spanOf(text: string, quote: string): { start: number; end: number } {
	const start = text.indexOf(quote);
	assert.ok(start >= 0, `fixture: "${quote}" metinde yok`);
	return { start, end: start + quote.length };
}

const QUOTE = "Transformer modelleri MMLU testinde yüksek başarı gösterir.";

function baseBundle(workspace: Workspace, overrides: Record<string, unknown> = {}) {
	return {
		schemaVersion: 1,
		documentDigest: sha256(workspace.text),
		sources: [
			{
				id: "s1",
				url: "https://example.org/makale",
				title: "Örnek çalışma",
				integrity: "clean",
				integrityEvidenceRef: "n0",
			},
		],
		snapshots: [
			{
				id: "n0",
				sourceId: "s1",
				origin: "tool_output",
				scope: "selected_passages",
				capturedAt: "2026-11-02T09:00:00Z",
				artifactPath: workspace.artifactPath,
				contentHash: workspace.artifactHash,
				complete: false,
				completenessEvidence: "bütünlük araması makbuzu",
				toolCallId: "tc0",
			},
			{
				id: "n1",
				sourceId: "s1",
				origin: "tool_output",
				scope: "full_text",
				capturedAt: "2026-11-02T09:00:01Z",
				artifactPath: workspace.artifactPath,
				contentHash: workspace.artifactHash,
				complete: true,
				completenessEvidence: "tam sayfa 3 metni",
				toolCallId: "tc1",
			},
		],
		passages: [
			{
				id: "p1",
				snapshotId: "n1",
				quote: QUOTE,
				quoteHash: sha256(QUOTE),
				locator: { kind: "page_text", page: 3, ...spanOf(PAGE_TEXT, QUOTE) },
			},
		],
		claims: [{ id: "c1", text: "Transformer modelleri MMLU'da yüksek başarı gösterir.", critical: true }],
		assessments: [
			{
				id: "a1",
				claimId: "c1",
				sourceId: "s1",
				snapshotId: "n1",
				assessment: "assessed",
				verdict: "supports",
				scope: "full_text",
				rationale: "Pasaj iddiayı doğrudan destekliyor.",
				passageRefs: ["p1"],
				assessedCoverage: 1,
				assessor: { kind: "agent", id: "verifier" },
			},
		],
		...overrides,
	};
}

function check(workspace: Workspace, bundle: unknown) {
	const proposalPath = "draft.md.claims.proposed.json";
	writeFileSync(join(workspace.root, proposalPath), JSON.stringify(bundle, null, 2));
	return validateEvidenceBundleSync({
		workspace: workspace.root,
		documentPath: workspace.documentPath,
		proposalPath,
	});
}

function codes(result: { diagnostics: { code: string }[]; warnings: { code: string }[] }) {
	return [...result.diagnostics, ...result.warnings].map((item) => item.code);
}

test("üç anlamsal hüküm ayrı kayıt olarak korunur ve pasajlar birebir doğrulanır", () => {
	const workspace = createWorkspace();
	const pageSpan = spanOf(PAGE_TEXT, QUOTE);
	const otherQuote = "Sonuç: evet.";
	const bundle = baseBundle(workspace, {
		claims: [
			{ id: "c1", text: "Transformer modelleri MMLU'da yüksek başarı gösterir.", critical: true },
			{ id: "c2", text: "Aynı sonuç evrenseldir.", critical: false },
		],
		passages: [
			{ id: "p1", snapshotId: "n1", quote: QUOTE, quoteHash: sha256(QUOTE), locator: { kind: "page_text", page: 3, ...pageSpan } },
			{
				id: "p2",
				snapshotId: "n1",
				quote: otherQuote,
				quoteHash: sha256(otherQuote),
				locator: { kind: "page_text", page: 3, ...spanOf(PAGE_TEXT, otherQuote) },
			},
		],
		assessments: [
			{
				id: "a1",
				claimId: "c1",
				sourceId: "s1",
				snapshotId: "n1",
				assessment: "assessed",
				verdict: "supports",
				scope: "full_text",
				rationale: "Pasaj doğrudan destekliyor.",
				passageRefs: ["p1"],
				assessedCoverage: 1,
				assessor: { kind: "agent", id: "verifier" },
			},
			{
				id: "a2",
				claimId: "c2",
				sourceId: "s1",
				snapshotId: "n1",
				assessment: "assessed",
				verdict: "contradicts",
				scope: "full_text",
				rationale: "Metin evrensellik iddiasını çürütüyor.",
				passageRefs: ["p2"],
				assessedCoverage: 1,
				assessor: { kind: "agent", id: "verifier" },
			},
			{
				id: "a3",
				claimId: "c2",
				sourceId: "s1",
				snapshotId: "n1",
				assessment: "assessed",
				verdict: "does_not_address",
				scope: "full_text",
				rationale: "Tam metin incelendi; iddiaya değinmiyor.",
				passageRefs: ["p2"],
				assessedCoverage: 1,
				assessor: { kind: "agent", id: "verifier" },
			},
		],
	});
	const result = check(workspace, bundle);
	assert.deepEqual(result.diagnostics, []);
	assert.equal(result.verdict, "PASS");
	assert.equal(result.summary.supports, 1);
	assert.equal(result.summary.contradicts, 1);
	assert.equal(result.summary.doesNotAddress, 1);
});

test("erişilemeyen kaynak unassessable/null olarak kalır; kritik iddia bulgu sayılmaz", () => {
	const workspace = createWorkspace();
	const bundle = baseBundle(workspace, {
		assessments: [
			{
				id: "a1",
				claimId: "c1",
				sourceId: "s1",
				snapshotId: "n1",
				assessment: "unassessable",
				verdict: null,
				scope: null,
				rationale: "PDF indirilemedi (403).",
				passageRefs: [],
				assessedCoverage: null,
				assessor: { kind: "agent", id: "verifier" },
			},
		],
	});
	const result = check(workspace, bundle);
	assert.deepEqual(result.diagnostics, []);
	assert.equal(result.verdict, "BLOCKED");
	assert.deepEqual(result.summary.criticalWithoutSupport, ["c1"]);
	assert.equal(result.summary.unassessable, 1);

	const wrongVerdict = baseBundle(workspace, {
		assessments: [
			{
				id: "a1",
				claimId: "c1",
				sourceId: "s1",
				snapshotId: "n1",
				assessment: "unassessable",
				verdict: "does_not_address",
				scope: "full_text",
				rationale: "Erişilemedi.",
				passageRefs: [],
				assessedCoverage: null,
				assessor: { kind: "agent", id: "verifier" },
			},
		],
	});
	assert.ok(codes(check(workspace, wrongVerdict)).includes("E_VERDICT_INVALID"));
});

test("vekilli çift (surrogate pair) ve Türkçe metinde UTF-16 konumu birebir eşleşir", () => {
	const text = "A😀B Şğü";
	const workspace = createWorkspace({ document: text, artifact: { kind: "text", text } });
	const bundle = baseBundle(workspace, {
		passages: [
			{ id: "p1", snapshotId: "n1", quote: "😀B Şğü", quoteHash: sha256("😀B Şğü"), locator: { kind: "text", start: 1, end: 8 } },
		],
	});
	const result = check(workspace, bundle);
	assert.deepEqual(result.diagnostics, []);
	assert.deepEqual(result.validated?.passageChecks, [{ passageId: "p1", match: "exact" }]);

	const split = baseBundle(workspace, {
		passages: [
			{ id: "p1", snapshotId: "n1", quote: "\uDE00B", quoteHash: sha256("\uDE00B"), locator: { kind: "text", start: 2, end: 4 } },
		],
	});
	assert.ok(codes(check(workspace, split)).includes("E_SPAN_INVALID"));
});

test("NFC/whitespace farkı uyarıdır, çevrilmiş alıntı ve yanlış hash reddedilir", () => {
	const artifactText = "Değer  art arda  boşluk ve birleşik karakter: e\u0301.";
	const workspace = createWorkspace({ artifact: { kind: "text", text: artifactText } });
	const normalized = "Değer art arda boşluk ve birleşik karakter: é.";
	const bundle = baseBundle(workspace, {
		passages: [
			{
				id: "p1",
				snapshotId: "n1",
				quote: normalized,
				quoteHash: sha256(normalized),
				locator: { kind: "text", start: 0, end: normalized.length + 3 },
			},
		],
	});
	const result = check(workspace, bundle);
	assert.deepEqual(result.diagnostics, []);
	assert.ok(codes(result).includes("W_QUOTE_NORMALIZED"));
	assert.equal(result.verdict, "PASS WITH NOTES");

	const translated = baseBundle(workspace, {
		passages: [
			{
				id: "p1",
				snapshotId: "n1",
				quote: "The value has repeated spaces.",
				quoteHash: sha256("The value has repeated spaces."),
				locator: { kind: "text", start: 0, end: 30 },
			},
		],
	});
	assert.ok(codes(check(workspace, translated)).includes("E_QUOTE_SPAN_MISMATCH"));

	const badHash = baseBundle(workspace, {
		passages: [{ id: "p1", snapshotId: "n1", quote: normalized, quoteHash: sha256("başka bir metin"), locator: { kind: "text", start: 0, end: normalized.length + 3 } }],
	});
	assert.ok(codes(check(workspace, badHash)).includes("E_QUOTE_HASH_MISMATCH"));

	const wrongSpan = baseBundle(workspace, {
		passages: [
			{ id: "p1", snapshotId: "n1", quote: "art arda", quoteHash: sha256("art arda"), locator: { kind: "text", start: 0, end: 9 } },
		],
	});
	assert.ok(codes(check(workspace, wrongSpan)).includes("E_QUOTE_SPAN_MISMATCH"));
});

test("snippet ve abstract kapsamı anlamsal hükme dayanak olamaz", () => {
	const workspace = createWorkspace();
	const snippet = baseBundle(workspace, {
		snapshots: [
			baseBundle(workspace).snapshots[0],
			{ ...baseBundle(workspace).snapshots[1], scope: "snippet", complete: false },
		],
	});
	assert.ok(codes(check(workspace, snippet)).includes("E_SNIPPET_NOT_EVIDENCE"));

	const abstractOnly = baseBundle(workspace, {
		snapshots: [
			baseBundle(workspace).snapshots[0],
			{ ...baseBundle(workspace).snapshots[1], scope: "abstract" },
		],
	});
	const result = check(workspace, abstractOnly);
	assert.deepEqual(result.diagnostics, []);
	assert.ok(codes(result).includes("W_ABSTRACT_ONLY"));
});

test("ele almıyor yalnız kayıtlı tam metinle ve temsili pasajla verilebilir", () => {
	const workspace = createWorkspace();
	const incomplete = baseBundle(workspace, {
		snapshots: [baseBundle(workspace).snapshots[0], { ...baseBundle(workspace).snapshots[1], complete: false }],
		assessments: [
			{
				id: "a1",
				claimId: "c1",
				sourceId: "s1",
				snapshotId: "n1",
				assessment: "assessed",
				verdict: "does_not_address",
				scope: "full_text",
				rationale: "İncelendi.",
				passageRefs: ["p1"],
				assessedCoverage: 1,
				assessor: { kind: "agent", id: "verifier" },
			},
		],
	});
	assert.ok(codes(check(workspace, incomplete)).includes("E_INSUFFICIENT_SCOPE"));

	const noPassage = baseBundle(workspace, {
		assessments: [
			{
				id: "a1",
				claimId: "c1",
				sourceId: "s1",
				snapshotId: "n1",
				assessment: "assessed",
				verdict: "does_not_address",
				scope: "full_text",
				rationale: "İncelendi.",
				passageRefs: [],
				assessedCoverage: 1,
				assessor: { kind: "agent", id: "verifier" },
			},
		],
	});
	assert.ok(codes(check(workspace, noPassage)).includes("E_EVIDENCE_REQUIRED"));
});

test("geri çekilmiş kaynak destek dayanağı olamaz; bütünlük hükmü makbuz ister", () => {
	const workspace = createWorkspace();
	const retracted = baseBundle(workspace, {
		sources: [{ ...baseBundle(workspace).sources[0], integrity: "retracted" }],
	});
	assert.ok(codes(check(workspace, retracted)).includes("E_RETRACTED_SUPPORT"));

	const unreceipted = baseBundle(workspace, {
		sources: [{ ...baseBundle(workspace).sources[0], integrityEvidenceRef: null }],
	});
	assert.ok(codes(check(workspace, unreceipted)).includes("E_INTEGRITY_EVIDENCE_MISSING"));

	const importedReceipt = baseBundle(workspace, {
		sources: [{ ...baseBundle(workspace).sources[0], integrityEvidenceRef: "n2" }],
		snapshots: [
			...baseBundle(workspace).snapshots,
			{ ...baseBundle(workspace).snapshots[0], id: "n2", origin: "imported_file", capturedAt: "2026-11-02T09:00:02Z" },
		],
	});
	assert.ok(codes(check(workspace, importedReceipt)).includes("E_INTEGRITY_EVIDENCE_MISSING"));
});

test("belge özeti uyuşmazlığı ve bozuk referanslar yapısal hata sayılır", () => {
	const workspace = createWorkspace();
	const staleDocument = baseBundle(workspace, { documentDigest: sha256("eski belge") });
	assert.ok(codes(check(workspace, staleDocument)).includes("E_DOCUMENT_DIGEST_MISMATCH"));

	const brokenRef = baseBundle(workspace, {
		passages: [{ ...baseBundle(workspace).passages[0], snapshotId: "n-yok" }],
	});
	assert.ok(codes(check(workspace, brokenRef)).includes("E_REF_SNAPSHOT_MISSING"));

	const wrongHash = baseBundle(workspace, {
		snapshots: [baseBundle(workspace).snapshots[0], { ...baseBundle(workspace).snapshots[1], contentHash: sha256("başka artefakt") }],
	});
	assert.ok(codes(check(workspace, wrongHash)).includes("E_SNAPSHOT_HASH_MISMATCH"));

	const conflictingIds = baseBundle(workspace, {
		claims: [...baseBundle(workspace).claims, { id: "c1", text: "Farklı metin.", critical: false }],
	});
	assert.ok(codes(check(workspace, conflictingIds)).includes("E_ID_CONFLICT"));

	const schemaBroken = { ...baseBundle(workspace), schemaVersion: 2 };
	assert.ok(codes(check(workspace, schemaBroken)).includes("E_SCHEMA"));
});

test("doğrulama artefaktları mevcut farklı içeriği ezmez, aynı içerikte yeniden kullanılır", () => {
	const workspace = createWorkspace();
	const bundle = baseBundle(workspace);
	const first = check(workspace, bundle);
	assert.equal(first.verdict, "PASS");

	const written = writeEvidenceArtifacts({ workspace: workspace.root, documentPath: workspace.documentPath, result: first });
	assert.equal(written.validatedPath, "draft.md.claims.validated.json");
	assert.equal(written.reportPath, "draft.md.verification.md");
	assert.equal(written.reused, false);
	const report = readFileSync(join(workspace.root, written.reportPath), "utf8");
	assert.match(report, /\| İddia \| Kaynak \| Ajan hükmü \| Pasaj \| Konum\/kapsam \| Programın kayıt kontrolü \|/u);
	assert.match(report, /destekliyor/u);

	const again = writeEvidenceArtifacts({ workspace: workspace.root, documentPath: workspace.documentPath, result: first });
	assert.equal(again.reused, true);
	assert.equal(again.validatedPath, written.validatedPath);

	assert.deepEqual(pickArtifactPath(join(workspace.root, "a.json"), "bir"), { path: join(workspace.root, "a.json"), reused: false });
	writeFileSync(join(workspace.root, "a.json"), "iki", "utf8");
	const fresh = pickArtifactPath(join(workspace.root, "a.json"), "üç");
	assert.notEqual(fresh.path, join(workspace.root, "a.json"));
	assert.equal(fresh.reused, false);

	// Belge değişince eski doğrulama eskimiş sayılır, silinmez.
	writeFileSync(join(workspace.root, workspace.documentPath), "Yeni belge metni.", "utf8");
	const updated = baseBundle({ ...workspace, text: "Yeni belge metni." });
	const afterChange = check(workspace, updated);
	assert.ok(afterChange.summary.staleValidatedPaths.length > 0);
});
