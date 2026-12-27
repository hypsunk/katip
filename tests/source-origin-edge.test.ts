// Kaynak kökeni denetimi (`origins` beyanı, `originId`/`originBasis`,
// `W_SINGLE_ORIGIN_SUPPORT`) için sınır, geçersiz girdi ve regresyon testleri.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

import {
	buildEvidenceBundleProposal,
	renderVerificationMarkdown,
	sha256,
	validateEvidenceBundleSync,
	type BuildEvidenceProposalResult,
	type EvidenceBundle,
	type EvidenceSnapshot,
	type EvidenceSource,
	type EvidenceValidationResult,
} from "../scripts/lib/research/index.mjs";

const DOCUMENT_PATH = "draft.md";
const REPO_ROOT = resolve(import.meta.dirname, "..");
const REVIEWER_PROMPT_PATH = join(REPO_ROOT, ".katip/agents/reviewer.md");
const REFUTATION_BULLET_PREFIX = "- **Ana bulguları çürütmeyi dene:**";
const RETRACTED_SUPPORT_CODE = "E_RETRACTED_SUPPORT";
const REF_SOURCE_MISSING_CODE = "E_REF_SOURCE_MISSING";
const PROPOSAL_PATH = "draft.md.claims.proposed.json";
const DOCUMENT_TEXT = "# Rapor\n\nAna bulgu: birincil sonlanım %18 iyileşti.\n";
const SOURCE_IDS = ["s1", "s2", "s3"];
const ORIGIN_BASIS = "Yöntem bölümü, veri kümesi beyanı.";
const ORIGIN_SECTION_HEADING = "## Kaynak bağımsızlığı";
const ORIGIN_WARNING = "W_SINGLE_ORIGIN_SUPPORT";

function quoteFor(sourceId: string): string {
	return `${sourceId} kaynağı birincil sonlanımın iyileştiğini bildirir.`;
}

function artifactTextFor(sourceId: string): string {
	return `Yöntem özeti. ${quoteFor(sourceId)} Sonuç özeti.`;
}

interface Workspace {
	root: string;
	sources: EvidenceSource[];
	snapshots: EvidenceSnapshot[];
}

function createWorkspace(): Workspace {
	const root = mkdtempSync(join(tmpdir(), "katip-source-origin-edge-"));
	writeFileSync(join(root, DOCUMENT_PATH), DOCUMENT_TEXT, "utf8");
	mkdirSync(join(root, `${DOCUMENT_PATH}.sources`), { recursive: true });
	const sources: EvidenceSource[] = [];
	const snapshots: EvidenceSnapshot[] = [];
	for (const sourceId of SOURCE_IDS) {
		const raw = JSON.stringify({ kind: "text", text: artifactTextFor(sourceId) });
		const artifactPath = `${DOCUMENT_PATH}.sources/${sourceId}.json`;
		writeFileSync(join(root, artifactPath), raw, "utf8");
		sources.push({
			id: sourceId,
			url: `https://example.org/${sourceId}`,
			title: `Çalışma ${sourceId}`,
			integrity: "clean",
			integrityEvidenceRef: `n-${sourceId}`,
		});
		snapshots.push({
			id: `n-${sourceId}`,
			sourceId,
			origin: "tool_output",
			scope: "full_text",
			capturedAt: "2026-11-21T10:00:00Z",
			artifactPath,
			contentHash: sha256(raw),
			complete: true,
			completenessEvidence: "tam metin indirildi",
			toolCallId: `tc-${sourceId}`,
		});
	}
	return { root, sources, snapshots };
}

/** Verilen kaynaklar `c1` iddiasını tam metinle destekleyen kompakt yargı. */
function supportingJudgment(sourceIds: string[]) {
	return {
		claims: [{ id: "c1", text: "Birincil sonlanım %18 iyileşti.", critical: false }],
		evidence: sourceIds.map((sourceId) => ({
			claimId: "c1",
			snapshotId: `n-${sourceId}`,
			quotes: [quoteFor(sourceId)],
			assessment: "assessed",
			verdict: "supports",
			rationale: "Tam metin sonucu iddiayı doğrudan destekliyor.",
		})),
	};
}

function build(workspace: Workspace, judgment: unknown): BuildEvidenceProposalResult {
	return buildEvidenceBundleProposal({
		workspace: workspace.root,
		documentPath: DOCUMENT_PATH,
		materialized: { sources: workspace.sources, snapshots: workspace.snapshots },
		judgment,
	});
}

function errorPaths(result: BuildEvidenceProposalResult): string[] {
	return result.ok ? [] : result.errors.map((item) => item.path);
}

function assertErrorUnder(paths: string[], base: string, context: string): void {
	const hit = paths.find((path) => path === base || path.startsWith(`${base}/`));
	assert.ok(hit, `${context}: ${base} altında hata yolu yok (gelen yollar: ${JSON.stringify(paths)})`);
}

function codesOf(result: EvidenceValidationResult): string[] {
	return [...result.diagnostics, ...result.warnings].map((item) => item.code);
}

function originWarningCount(result: EvidenceValidationResult): number {
	return result.warnings.filter((item) => item.code === ORIGIN_WARNING).length;
}

interface AssessmentSpec {
	id: string;
	claimId: string;
	sourceId: string;
	snapshotId?: string;
	verdict: "supports" | "contradicts" | "unassessable";
}

/** Doğrulayıcıya verilecek tam kanıt paketi. */
function makeBundle(
	workspace: Workspace,
	spec: {
		assessments: AssessmentSpec[];
		claims?: { id: string; text: string; critical: boolean }[];
		origins?: Record<string, string>;
		snapshots?: EvidenceSnapshot[];
	},
): EvidenceBundle {
	const sources = workspace.sources.map((source) => {
		const originId = spec.origins?.[source.id];
		return originId === undefined ? source : { ...source, originId, originBasis: ORIGIN_BASIS };
	});
	const passages = spec.assessments
		.filter((item) => item.verdict !== "unassessable")
		.map((item) => {
			const quote = quoteFor(item.sourceId);
			const start = artifactTextFor(item.sourceId).indexOf(quote);
			return {
				id: `p-${item.id}`,
				snapshotId: item.snapshotId ?? `n-${item.sourceId}`,
				quote,
				quoteHash: sha256(quote),
				locator: { kind: "text" as const, start, end: start + quote.length },
			};
		});
	const assessments = spec.assessments.map((item) => {
		const snapshotId = item.snapshotId ?? `n-${item.sourceId}`;
		if (item.verdict === "unassessable") {
			return {
				id: item.id,
				claimId: item.claimId,
				sourceId: item.sourceId,
				snapshotId,
				assessment: "unassessable" as const,
				verdict: null,
				scope: null,
				rationale: "Tam metne erişilemedi.",
				passageRefs: [],
				assessedCoverage: null,
				assessor: { kind: "agent" as const, id: "verifier" },
			};
		}
		return {
			id: item.id,
			claimId: item.claimId,
			sourceId: item.sourceId,
			snapshotId,
			assessment: "assessed" as const,
			verdict: item.verdict,
			scope: "full_text" as const,
			rationale: "Tam metin kaydı iddiayla karşılaştırıldı.",
			passageRefs: [`p-${item.id}`],
			assessedCoverage: 1,
			assessor: { kind: "agent" as const, id: "verifier" },
		};
	});
	return {
		schemaVersion: 1,
		documentDigest: sha256(DOCUMENT_TEXT),
		sources,
		snapshots: spec.snapshots ?? workspace.snapshots,
		passages,
		claims: spec.claims ?? [{ id: "c1", text: "Birincil sonlanım %18 iyileşti.", critical: false }],
		assessments,
	};
}

function validate(workspace: Workspace, bundle: unknown): EvidenceValidationResult {
	writeFileSync(join(workspace.root, PROPOSAL_PATH), JSON.stringify(bundle, null, 2), "utf8");
	return validateEvidenceBundleSync({
		workspace: workspace.root,
		documentPath: DOCUMENT_PATH,
		proposalPath: PROPOSAL_PATH,
	});
}

/** `## Kaynak bağımsızlığı` bölümündeki tablo satırları (başlık + ayraç + veri). */
function originTableLines(report: string): string[] {
	const lines = report.split("\n");
	const start = lines.findIndex((line) => line.trim() === ORIGIN_SECTION_HEADING);
	assert.ok(start >= 0, `raporda "${ORIGIN_SECTION_HEADING}" bölümü yok`);
	const rest = lines.slice(start + 1);
	const end = rest.findIndex((line) => line.startsWith("## "));
	const section = end >= 0 ? rest.slice(0, end) : rest;
	return section.filter((line) => line.startsWith("|"));
}

/** Kaçırılmamış `|` işaretlerine göre hücreleri ayırır; dış boruları atar. */
function splitTableRow(line: string): string[] {
	const cells: string[] = [];
	let current = "";
	for (let index = 0; index < line.length; index += 1) {
		const char = line[index];
		if (char === "\\" && index + 1 < line.length) {
			current += char + line[index + 1];
			index += 1;
			continue;
		}
		if (char === "|") {
			cells.push(current.trim());
			current = "";
			continue;
		}
		current += char;
	}
	cells.push(current.trim());
	return cells.slice(1, -1);
}

describe("kaynak kökeni: geçersiz origins girdileri", () => {
	it("bilinmeyen sourceId reddedilir, hata kimliği adlandırır ve öneri dosyası yazılmaz", () => {
		const workspace = createWorkspace();
		try {
			const result = build(workspace, {
				...supportingJudgment(["s1"]),
				origins: [{ sourceId: "s-yok", originId: "DOI:10.1000/ornek", basis: ORIGIN_BASIS }],
			});
			assert.equal(result.ok, false);
			if (!result.ok) {
				const hit = result.errors.find((item) => item.path === "/origins/0/sourceId");
				assert.ok(hit, `beklenen hata yolu yok: ${JSON.stringify(result.errors)}`);
				assert.ok(hit.message.includes("s-yok"), `hata mesajı bilinmeyen kimliği adlandırmıyor: ${hit.message}`);
			}
			assert.equal(existsSync(join(workspace.root, PROPOSAL_PATH)), false);
		} finally {
			rmSync(workspace.root, { recursive: true, force: true });
		}
	});

	it("aynı kaynağa iki farklı köken reddedilir; aynı kökenin yinelenmesi ve yalnız harf farkı kabul edilir", () => {
		const workspace = createWorkspace();
		try {
			const conflicting = build(workspace, {
				...supportingJudgment(["s1"]),
				origins: [
					{ sourceId: "s1", originId: "DOI:10.1000/a", basis: "Yöntem bölümü." },
					{ sourceId: "s1", originId: "DOI:10.1000/b", basis: "Ek dosya, veri kümesi beyanı." },
				],
			});
			assert.equal(conflicting.ok, false);
			assert.ok(
				errorPaths(conflicting).includes("/origins/1/originId"),
				`beklenen yol /origins/1/originId: ${JSON.stringify(errorPaths(conflicting))}`,
			);

			const repeated = build(workspace, {
				...supportingJudgment(["s1"]),
				origins: [
					{ sourceId: "s1", originId: "DOI:10.1000/a", basis: "Yöntem bölümü." },
					{ sourceId: "s1", originId: "DOI:10.1000/a", basis: "Yöntem bölümü." },
				],
			});
			assert.equal(repeated.ok, true, repeated.ok ? "" : repeated.feedback);
			if (repeated.ok) {
				const source = repeated.proposal.sources.find((item) => item.id === "s1");
				assert.equal(source?.originId, "DOI:10.1000/a");
				assert.equal(source?.originBasis, "Yöntem bölümü.");
			}

			const caseOnly = build(workspace, {
				...supportingJudgment(["s1"]),
				origins: [
					{ sourceId: "s1", originId: "DOI:10.1000/ABC", basis: "Yöntem bölümü." },
					{ sourceId: "s1", originId: "  doi:10.1000/abc  ", basis: "Ek dosya, veri kümesi beyanı." },
				],
			});
			assert.equal(caseOnly.ok, true, caseOnly.ok ? "" : caseOnly.feedback);
			if (caseOnly.ok) {
				const source = caseOnly.proposal.sources.find((item) => item.id === "s1");
				assert.equal(source?.originId?.toLowerCase(), "doi:10.1000/abc");
			}
		} finally {
			rmSync(workspace.root, { recursive: true, force: true });
		}
	});

	it("eksik, boş veya yalnız boşluk olan basis/originId /origins/0 altında hata verir", () => {
		const workspace = createWorkspace();
		try {
			const cases: { label: string; entry: Record<string, unknown> }[] = [
				{ label: "basis alanı yok", entry: { sourceId: "s1", originId: "DOI:10.1000/a" } },
				{ label: "basis boş dize", entry: { sourceId: "s1", originId: "DOI:10.1000/a", basis: "" } },
				{ label: "basis yalnız boşluk", entry: { sourceId: "s1", originId: "DOI:10.1000/a", basis: "  \t  " } },
				{ label: "originId boş dize", entry: { sourceId: "s1", originId: "", basis: "Yöntem bölümü." } },
				{ label: "originId yalnız boşluk", entry: { sourceId: "s1", originId: "   ", basis: "Yöntem bölümü." } },
				{ label: "sourceId yalnız boşluk", entry: { sourceId: "  ", originId: "DOI:10.1000/a", basis: "Yöntem bölümü." } },
				{ label: "originId 200 sınırını aşıyor", entry: { sourceId: "s1", originId: "x".repeat(201), basis: "Yöntem bölümü." } },
				{ label: "basis 500 sınırını aşıyor", entry: { sourceId: "s1", originId: "DOI:10.1000/a", basis: "x".repeat(501) } },
			];
			for (const item of cases) {
				const result = build(workspace, { ...supportingJudgment(["s1"]), origins: [item.entry] });
				assert.equal(result.ok, false, `${item.label}: kayıt kabul edilmemeliydi`);
				assertErrorUnder(errorPaths(result), "/origins/0", item.label);
				assert.equal(
					existsSync(join(workspace.root, PROPOSAL_PATH)),
					false,
					`${item.label}: reddedilen yargı öneri dosyası yazmamalı`,
				);
			}

			// Sınırın tam kendisi kabul edilir.
			const atLimit = build(workspace, {
				...supportingJudgment(["s1"]),
				origins: [{ sourceId: "s1", originId: "x".repeat(200), basis: "x".repeat(500) }],
			});
			assert.equal(atLimit.ok, true, atLimit.ok ? "" : atLimit.feedback);
		} finally {
			rmSync(workspace.root, { recursive: true, force: true });
		}
	});

	it("köken kaydındaki fazladan alan reddedilir", () => {
		const workspace = createWorkspace();
		try {
			const control = build(workspace, {
				...supportingJudgment(["s1"]),
				origins: [{ sourceId: "s1", originId: "DOI:10.1000/a", basis: "Yöntem bölümü." }],
			});
			assert.equal(control.ok, true, control.ok ? "" : control.feedback);

			const withExtra = build(workspace, {
				...supportingJudgment(["s1"]),
				origins: [{ sourceId: "s1", originId: "DOI:10.1000/a", basis: "Yöntem bölümü.", note: "ek açıklama" }],
			});
			assert.equal(withExtra.ok, false);
			assertErrorUnder(errorPaths(withExtra), "/origins/0", "fazladan alan");
		} finally {
			rmSync(workspace.root, { recursive: true, force: true });
		}
	});
});

describe("kaynak kökeni: tek köken uyarısının sınırları", () => {
	it("aynı kökeni paylaşan kaynaklardan biri çelişiyor veya değerlendirilemiyorsa uyarı verilmez", () => {
		const workspace = createWorkspace();
		try {
			const origins = { s1: "DOI:10.1000/ortak", s2: "DOI:10.1000/ortak" };

			// Kontrol: ikisi de desteklerse uyarı çıkar.
			const bothSupport = validate(
				workspace,
				makeBundle(workspace, {
					origins,
					assessments: [
						{ id: "a1", claimId: "c1", sourceId: "s1", verdict: "supports" },
						{ id: "a2", claimId: "c1", sourceId: "s2", verdict: "supports" },
					],
				}),
			);
			assert.equal(bothSupport.ok, true, JSON.stringify(bothSupport.diagnostics));
			assert.equal(originWarningCount(bothSupport), 1);

			const contradicts = validate(
				workspace,
				makeBundle(workspace, {
					origins,
					assessments: [
						{ id: "a1", claimId: "c1", sourceId: "s1", verdict: "supports" },
						{ id: "a2", claimId: "c1", sourceId: "s2", verdict: "contradicts" },
					],
				}),
			);
			assert.equal(contradicts.ok, true, JSON.stringify(contradicts.diagnostics));
			assert.equal(codesOf(contradicts).includes(ORIGIN_WARNING), false);

			const unassessable = validate(
				workspace,
				makeBundle(workspace, {
					origins,
					assessments: [
						{ id: "a1", claimId: "c1", sourceId: "s1", verdict: "supports" },
						{ id: "a2", claimId: "c1", sourceId: "s2", verdict: "unassessable" },
					],
				}),
			);
			assert.equal(unassessable.ok, true, JSON.stringify(unassessable.diagnostics));
			assert.equal(codesOf(unassessable).includes(ORIGIN_WARNING), false);
		} finally {
			rmSync(workspace.root, { recursive: true, force: true });
		}
	});

	it("tek kaynağın iki destekleyici snapshot kaydı tek köken uyarısı üretmez", () => {
		const workspace = createWorkspace();
		try {
			const secondSnapshot: EvidenceSnapshot = {
				...workspace.snapshots[0],
				id: "n-s1b",
				capturedAt: "2026-11-21T10:00:05Z",
				toolCallId: "tc-s1b",
			};
			const result = validate(
				workspace,
				makeBundle(workspace, {
					origins: { s1: "DOI:10.1000/a" },
					snapshots: [...workspace.snapshots, secondSnapshot],
					assessments: [
						{ id: "a1", claimId: "c1", sourceId: "s1", verdict: "supports" },
						{ id: "a2", claimId: "c1", sourceId: "s1", snapshotId: "n-s1b", verdict: "supports" },
					],
				}),
			);
			assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
			assert.equal(result.summary.supports, 2);
			assert.equal(codesOf(result).includes(ORIGIN_WARNING), false);
		} finally {
			rmSync(workspace.root, { recursive: true, force: true });
		}
	});

	it("üç kaynaktan ikisi aynı kökeni paylaşıyorsa uyarı yok, üçü de paylaşıyorsa tam bir uyarı var", () => {
		const workspace = createWorkspace();
		try {
			const assessments: AssessmentSpec[] = [
				{ id: "a1", claimId: "c1", sourceId: "s1", verdict: "supports" },
				{ id: "a2", claimId: "c1", sourceId: "s2", verdict: "supports" },
				{ id: "a3", claimId: "c1", sourceId: "s3", verdict: "supports" },
			];

			const twoOfThree = validate(
				workspace,
				makeBundle(workspace, {
					assessments,
					origins: { s1: "DOI:10.1000/a", s2: "DOI:10.1000/a", s3: "DOI:10.1000/b" },
				}),
			);
			assert.equal(twoOfThree.ok, true, JSON.stringify(twoOfThree.diagnostics));
			assert.equal(codesOf(twoOfThree).includes(ORIGIN_WARNING), false);

			const allThree = validate(
				workspace,
				makeBundle(workspace, {
					assessments,
					origins: { s1: "DOI:10.1000/a", s2: "DOI:10.1000/a", s3: "DOI:10.1000/a" },
				}),
			);
			assert.equal(allThree.ok, true, JSON.stringify(allThree.diagnostics));
			assert.equal(originWarningCount(allThree), 1);
			const warning = allThree.warnings.find((item) => item.code === ORIGIN_WARNING);
			assert.equal(warning?.path, "/claims/c1");
			assert.equal(allThree.verdict, "PASS WITH NOTES");
		} finally {
			rmSync(workspace.root, { recursive: true, force: true });
		}
	});

	it("kökeni beyan edilmemiş kaynağın kimliği başka kaynağın originId'sine eşit olsa da ayrı köken sayılır", () => {
		const workspace = createWorkspace();
		try {
			const assessments: AssessmentSpec[] = [
				{ id: "a1", claimId: "c1", sourceId: "s1", verdict: "supports" },
				{ id: "a2", claimId: "c1", sourceId: "s2", verdict: "supports" },
			];

			// s1'in kökeni "s2"; s2 hiç beyan edilmemiş -> iki ayrı köken.
			const separate = validate(workspace, makeBundle(workspace, { assessments, origins: { s1: "s2" } }));
			assert.equal(separate.ok, true, JSON.stringify(separate.diagnostics));
			assert.equal(codesOf(separate).includes(ORIGIN_WARNING), false);

			// Kontrol: s2 de aynı kökeni beyan ederse tek köken olur ve uyarı çıkar.
			const shared = validate(workspace, makeBundle(workspace, { assessments, origins: { s1: "s2", s2: "s2" } }));
			assert.equal(shared.ok, true, JSON.stringify(shared.diagnostics));
			assert.equal(originWarningCount(shared), 1);
		} finally {
			rmSync(workspace.root, { recursive: true, force: true });
		}
	});
});

describe("kaynak kökeni: yeniden kurulum ve regresyon", () => {
	it("köken beyanı olmayan yeniden kurulum eski originId/originBasis alanlarını siler, girdi kaynaklarını değiştirmez", () => {
		const workspace = createWorkspace();
		try {
			const first = build(workspace, {
				...supportingJudgment(["s1", "s2"]),
				origins: [
					{ sourceId: "s1", originId: "DOI:10.1000/a", basis: "Yöntem bölümü." },
					{ sourceId: "s2", originId: "DOI:10.1000/a", basis: "Ek dosya." },
				],
			});
			assert.equal(first.ok, true, first.ok ? "" : first.feedback);
			if (!first.ok) return;

			const carried = first.proposal.sources;
			assert.equal(carried.find((item) => item.id === "s1")?.originId, "DOI:10.1000/a");
			const before = JSON.parse(JSON.stringify(carried)) as EvidenceSource[];

			const second = buildEvidenceBundleProposal({
				workspace: workspace.root,
				documentPath: DOCUMENT_PATH,
				materialized: { sources: carried, snapshots: workspace.snapshots },
				judgment: supportingJudgment(["s1", "s2"]),
			});
			assert.equal(second.ok, true, second.ok ? "" : second.feedback);

			// Girdi nesneleri yerinde değiştirilmez; eski değerleri üzerinde kalır.
			assert.deepEqual(carried, before, "girdi kaynak nesneleri değiştirilmemeli");
			assert.equal(carried.find((item) => item.id === "s1")?.originId, "DOI:10.1000/a");

			if (second.ok) {
				const written = JSON.parse(readFileSync(join(workspace.root, second.proposalPath), "utf8")) as EvidenceBundle;
				for (const source of [...second.proposal.sources, ...written.sources]) {
					assert.equal(Object.hasOwn(source, "originId"), false, `originId taşınıyor: ${source.id}`);
					assert.equal(Object.hasOwn(source, "originBasis"), false, `originBasis taşınıyor: ${source.id}`);
				}
			}
		} finally {
			rmSync(workspace.root, { recursive: true, force: true });
		}
	});

	it("köken beyanı yokken kaynaklarda origin alanı, yeni uyarı ve raporda bağımsızlık bölümü yoktur; origins: [] aynı davranır", () => {
		const workspace = createWorkspace();
		try {
			const plain = build(workspace, supportingJudgment(["s1", "s2"]));
			assert.equal(plain.ok, true, plain.ok ? "" : plain.feedback);
			if (!plain.ok) return;
			for (const source of plain.proposal.sources) {
				assert.equal(Object.hasOwn(source, "originId"), false, `originId alanı eklenmiş: ${source.id}`);
				assert.equal(Object.hasOwn(source, "originBasis"), false, `originBasis alanı eklenmiş: ${source.id}`);
			}
			const plainResult = validateEvidenceBundleSync({
				workspace: workspace.root,
				documentPath: DOCUMENT_PATH,
				proposalPath: plain.proposalPath,
			});
			assert.equal(plainResult.ok, true, JSON.stringify(plainResult.diagnostics));
			assert.deepEqual(plainResult.warnings, [], "köken beyanı yokken uyarı eklenmemeli");
			assert.equal(plainResult.verdict, "PASS");
			assert.equal(
				renderVerificationMarkdown(plainResult).includes(ORIGIN_SECTION_HEADING),
				false,
				"köken beyanı yokken raporda bağımsızlık bölümü olmamalı",
			);

			const empty = build(workspace, { ...supportingJudgment(["s1", "s2"]), origins: [] });
			assert.equal(empty.ok, true, empty.ok ? "" : empty.feedback);
			if (!empty.ok) return;
			assert.deepEqual(empty.proposal, plain.proposal, "origins: [] boş beyanla aynı paketi üretmeli");
			for (const source of empty.proposal.sources) {
				assert.equal(Object.hasOwn(source, "originId"), false);
				assert.equal(Object.hasOwn(source, "originBasis"), false);
			}
			const emptyResult = validateEvidenceBundleSync({
				workspace: workspace.root,
				documentPath: DOCUMENT_PATH,
				proposalPath: empty.proposalPath,
			});
			assert.equal(emptyResult.ok, true, JSON.stringify(emptyResult.diagnostics));
			assert.deepEqual(emptyResult.warnings, []);
			assert.equal(renderVerificationMarkdown(emptyResult).includes(ORIGIN_SECTION_HEADING), false);
		} finally {
			rmSync(workspace.root, { recursive: true, force: true });
		}
	});

	it("originId veya basis içindeki dikey çizgi ve satır sonu rapor tablosu satırını bozmaz", () => {
		const workspace = createWorkspace();
		try {
			const originId = "DOI:10.1000/a|b";
			const basis = "Tablo 1 | sütun 2\nikinci satır";
			const bundle = makeBundle(workspace, {
				assessments: [{ id: "a1", claimId: "c1", sourceId: "s1", verdict: "supports" }],
			});
			bundle.sources = bundle.sources.map((source) =>
				source.id === "s1" ? { ...source, originId, originBasis: basis } : source,
			);

			const result = validate(workspace, bundle);
			assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
			const report = renderVerificationMarkdown(result);
			const rows = originTableLines(report);
			assert.equal(rows.length, 3, `köken tablosu 3 satır olmalı (başlık, ayraç, tek kayıt):\n${rows.join("\n")}`);

			const cells = splitTableRow(rows[2]);
			assert.equal(cells.length, 3, `tablo satırı 3 hücreye bölünmeli: ${JSON.stringify(cells)}`);
			assert.equal(cells[1].replace(/\\\|/gu, "|"), originId);
			assert.ok(cells[2].includes("sütun 2"), `basis hücresi dikey çizgide kesilmiş: ${cells[2]}`);
			assert.ok(cells[2].includes("ikinci satır"), `satır sonu sonrası metin aynı hücrede değil: ${cells[2]}`);
		} finally {
			rmSync(workspace.root, { recursive: true, force: true });
		}
	});

	it("köken beyan edilse de yalnız değerlendirilemeyen kaydı olan kritik iddia BLOCKED kalır", () => {
		const workspace = createWorkspace();
		try {
			const result = validate(
				workspace,
				makeBundle(workspace, {
					claims: [{ id: "c1", text: "Birincil sonlanım %18 iyileşti.", critical: true }],
					origins: { s1: "DOI:10.1000/a" },
					assessments: [{ id: "a1", claimId: "c1", sourceId: "s1", verdict: "unassessable" }],
				}),
			);
			assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
			assert.deepEqual(result.summary.criticalWithoutSupport, ["c1"]);
			assert.equal(result.verdict, "BLOCKED");
			assert.equal(codesOf(result).includes(ORIGIN_WARNING), false);
		} finally {
			rmSync(workspace.root, { recursive: true, force: true });
		}
	});
});

/** Verilen kaynak kayıtlarını geri çekilmiş olarak işaretler. */
function withRetracted(bundle: EvidenceBundle, sourceIds: string[]): EvidenceBundle {
	bundle.sources = bundle.sources.map((source) =>
		sourceIds.includes(source.id) ? { ...source, integrity: "retracted" as const } : source,
	);
	return bundle;
}

describe("kaynak kökeni: yalnız kendi denetiminden geçen destek kayıtları sayılır", () => {
	it("iki geçerli destekleyici kaynak (köken A) ile geri çekilmiş destekleyici kaynak (köken B) tam bir tek köken uyarısı üretir", () => {
		const workspace = createWorkspace();
		try {
			const result = validate(
				workspace,
				withRetracted(
					makeBundle(workspace, {
						origins: { s1: "DOI:10.1000/a", s2: "DOI:10.1000/a", s3: "DOI:10.1000/b" },
						assessments: [
							{ id: "a1", claimId: "c1", sourceId: "s1", verdict: "supports" },
							{ id: "a2", claimId: "c1", sourceId: "s2", verdict: "supports" },
							{ id: "a3", claimId: "c1", sourceId: "s3", verdict: "supports" },
						],
					}),
					["s3"],
				),
			);
			assert.ok(
				result.diagnostics.some((item) => item.code === RETRACTED_SUPPORT_CODE && item.path === "/assessments/a3/verdict"),
				`geri çekilmiş destek kaydı yakalanmalı: ${JSON.stringify(result.diagnostics)}`,
			);
			// Üç kayıt da "supports" hükmü taşır; geri çekilmiş kayıt sayılsaydı kökenler A, A, B olur ve uyarı çıkmazdı.
			assert.equal(result.summary.supports, 3, "üç kayıt da destek hükmü taşımalı");
			assert.equal(originWarningCount(result), 1, `tek köken uyarısı beklenirdi: ${JSON.stringify(result.warnings)}`);
			assert.equal(result.warnings.find((item) => item.code === ORIGIN_WARNING)?.path, "/claims/c1");
			assert.equal(result.verdict, "BLOCKED");
		} finally {
			rmSync(workspace.root, { recursive: true, force: true });
		}
	});

	it("biri geri çekilmiş iki destekleyici kaynak aynı kökene bağlıysa tek köken uyarısı verilmez", () => {
		const workspace = createWorkspace();
		try {
			const result = validate(
				workspace,
				withRetracted(
					makeBundle(workspace, {
						origins: { s1: "DOI:10.1000/a", s2: "DOI:10.1000/a" },
						assessments: [
							{ id: "a1", claimId: "c1", sourceId: "s1", verdict: "supports" },
							{ id: "a2", claimId: "c1", sourceId: "s2", verdict: "supports" },
						],
					}),
					["s2"],
				),
			);
			assert.ok(
				result.diagnostics.some((item) => item.code === RETRACTED_SUPPORT_CODE && item.path === "/assessments/a2/verdict"),
				`geri çekilmiş destek kaydı yakalanmalı: ${JSON.stringify(result.diagnostics)}`,
			);
			// İki kayıt da destek hükmü taşır; geri çekilmiş kayıt sayılsaydı iki kaynak tek kökende buluşur ve uyarı çıkardı.
			assert.equal(result.summary.supports, 2, "iki kayıt da destek hükmü taşımalı");
			assert.equal(originWarningCount(result), 0, `tek köken uyarısı beklenmezdi: ${JSON.stringify(result.warnings)}`);
			assert.equal(result.verdict, "BLOCKED");
		} finally {
			rmSync(workspace.root, { recursive: true, force: true });
		}
	});

	it("bilinmeyen kaynağa işaret eden destek kaydı tek köken uyarısını gizlemez", () => {
		const workspace = createWorkspace();
		try {
			const bundle = makeBundle(workspace, {
				origins: { s1: "DOI:10.1000/a", s2: "DOI:10.1000/a", s3: "DOI:10.1000/b" },
				assessments: [
					{ id: "a1", claimId: "c1", sourceId: "s1", verdict: "supports" },
					{ id: "a2", claimId: "c1", sourceId: "s2", verdict: "supports" },
					{ id: "a3", claimId: "c1", sourceId: "s3", verdict: "supports" },
				],
			});

			// Kontrol: kayıt geçerliyken kökenler A, A, B -> uyarı yok.
			const untouched = validate(workspace, JSON.parse(JSON.stringify(bundle)) as EvidenceBundle);
			assert.equal(untouched.ok, true, JSON.stringify(untouched.diagnostics));
			assert.equal(originWarningCount(untouched), 0, `kontrol paketinde uyarı beklenmezdi: ${JSON.stringify(untouched.warnings)}`);

			// Öneri doğrulamadan önce düzenlenir: a3 kaydı var olmayan bir kaynağa bağlanır.
			const edited = JSON.parse(JSON.stringify(bundle)) as EvidenceBundle;
			const target = edited.assessments.find((item) => item.id === "a3");
			assert.ok(target, "a3 kaydı bulunamadı");
			target.sourceId = "s-hayalet";

			const result = validate(workspace, edited);
			assert.ok(
				result.diagnostics.some((item) => item.code === REF_SOURCE_MISSING_CODE && item.path === "/assessments/a3/sourceId"),
				`bilinmeyen kaynak yakalanmalı: ${JSON.stringify(result.diagnostics)}`,
			);
			// Bilinmeyen kaynağa bağlı kayıt sayılsaydı kökenler A, A, bilinmeyen olur ve uyarı çıkmazdı.
			assert.equal(originWarningCount(result), 1, `tek köken uyarısı beklenirdi: ${JSON.stringify(result.warnings)}`);
			assert.equal(result.warnings.find((item) => item.code === ORIGIN_WARNING)?.path, "/claims/c1");
		} finally {
			rmSync(workspace.root, { recursive: true, force: true });
		}
	});

	it("bilinmeyen origins sourceId hatası mesajı kaynak_hazirla tablosunu gösterir", () => {
		const workspace = createWorkspace();
		try {
			const result = build(workspace, {
				...supportingJudgment(["s1"]),
				origins: [{ sourceId: "n-s1", originId: "DOI:10.1000/a", basis: ORIGIN_BASIS }],
			});
			assert.equal(result.ok, false);
			if (result.ok) return;
			const hit = result.errors.find((item) => item.path === "/origins/0/sourceId");
			assert.ok(hit, `beklenen hata yolu yok: ${JSON.stringify(result.errors)}`);
			assert.ok(hit.message.includes("n-s1"), `hata mesajı bilinmeyen kimliği adlandırmıyor: ${hit.message}`);
			assert.ok(
				hit.message.includes("kaynak_hazirla"),
				`hata mesajı kaynak_hazirla tablosunu göstermiyor: ${hit.message}`,
			);
		} finally {
			rmSync(workspace.root, { recursive: true, force: true });
		}
	});
});

describe("kaynak kökeni: inceleme ajanı promptu", () => {
	it("çürütme maddesi FATAL'ı yalnız mevcut kanıtla sınırlar ve varsayımsal alternatifi yeterli saymaz", () => {
		const lines = readFileSync(REVIEWER_PROMPT_PATH, "utf8").split("\n");
		const bullets = lines.filter((line) => line.startsWith(REFUTATION_BULLET_PREFIX));
		assert.equal(bullets.length, 1, `tek çürütme maddesi beklenirdi, bulunan: ${bullets.length}`);
		const bullet = bullets[0];

		const fatalSentence = bullet.split(/\.\s+/u).find((part) => part.includes("FATAL"));
		assert.ok(fatalSentence, `çürütme maddesinde FATAL geçmiyor: ${bullet}`);
		assert.ok(fatalSentence.includes("mevcut kanıt"), `FATAL mevcut kanıta bağlanmamış: ${fatalSentence}`);
		assert.ok(fatalSentence.includes("geçersiz kıl"), `FATAL sonucu geçersiz kılma koşuluna bağlanmamış: ${fatalSentence}`);
		assert.ok(fatalSentence.includes("varsayımsal"), `varsayımsal alternatiften söz edilmiyor: ${fatalSentence}`);
		assert.ok(fatalSentence.includes("yetmez"), `varsayımsal alternatifin yetmediği yazılmamış: ${fatalSentence}`);
		assert.equal(
			bullet.includes("tersine çeviriyorsa"),
			false,
			`eski kural (alternatif sonucu tersine çeviriyorsa FATAL) hâlâ maddede: ${bullet}`,
		);
	});
});
