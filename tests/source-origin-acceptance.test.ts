import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import type { Tool, ToolCall } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai";

import { captureReceipts, materializeSnapshots } from "../extensions/research-tools/engine/research-bundle-tool.js";
import { EVIDENCE_JUDGMENT_PARAM_SCHEMA } from "../extensions/research-tools/engine/research-engine-schemas.js";
import { registerResearchEngine } from "../extensions/research-tools/engine/research-engine.js";
import { handleBuildEvidenceBundle } from "../extensions/research-tools/engine/research-report-tool.js";
import {
	buildEvidenceBundleProposal,
	renderVerificationMarkdown,
	resolveWorkspaceRoot,
	sha256,
	validateEvidenceBundleSync,
	writeFileAtomicSync,
	type EvidenceSnapshot,
	type EvidenceSource,
	type EvidenceValidationResult,
} from "../scripts/lib/research/index.mjs";

const WARNING_CODE = "W_SINGLE_ORIGIN_SUPPORT";
const REPORT_HEADING = "## Kaynak bağımsızlığı";
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

type OriginEntry = { sourceId: string; originId: string; basis: string };

interface DirectFixture {
	root: string;
	documentPath: string;
	sources: EvidenceSource[];
	snapshots: EvidenceSnapshot[];
	quote: string;
}

function makeTempWorkspace(prefix: string): string {
	const root = mkdtempSync(join(tmpdir(), prefix));
	mkdirSync(join(root, "outputs", ".drafts"), { recursive: true });
	return root;
}

function makeDirectFixture(integrity: "unknown" | "clean" = "unknown"): DirectFixture {
	const root = makeTempWorkspace("katip-origin-accept-");
	const documentPath = "outputs/.drafts/origin-doc.md";
	writeFileSync(join(root, documentPath), "# Belge\n\nAna iddia: sonlanım %18 iyileşti.\n", "utf8");
	const quote = "Klinik denemede birincil sonlanım %18 iyileşti.";
	const text = `${"Ön bağlam. ".repeat(20)}${quote}${" Ek detay.".repeat(110)}`;
	const sourcesDir = join(root, `${documentPath}.sources`);
	mkdirSync(sourcesDir, { recursive: true });
	const artifacts = ["a.json", "b.json"].map((name) => {
		const raw = JSON.stringify({ kind: "text", text });
		writeFileSync(join(sourcesDir, name), raw, "utf8");
		return { path: `${documentPath}.sources/${name}`, hash: sha256(raw) };
	});
	const sources: EvidenceSource[] = [
		{ id: "s1", url: "https://example.org/origin-1", title: "Birinci çalışma", integrity, integrityEvidenceRef: integrity === "clean" ? "n1" : null },
		{ id: "s2", url: "https://example.org/origin-2", title: "İkinci çalışma", integrity, integrityEvidenceRef: integrity === "clean" ? "n2" : null },
	];
	const snapshots: EvidenceSnapshot[] = artifacts.map((artifact, index) => ({
		id: `n${index + 1}`,
		sourceId: `s${index + 1}`,
		origin: "tool_output",
		scope: "full_text",
		capturedAt: "2026-11-21T10:00:00Z",
		artifactPath: artifact.path,
		contentHash: artifact.hash,
		complete: true,
		completenessEvidence: "tam metin",
		toolCallId: `tc-${index + 1}`,
	}));
	return { root, documentPath, sources, snapshots, quote };
}

function buildAndValidate(
	fixture: DirectFixture,
	origins?: OriginEntry[],
): { proposal: EvidenceSource[]; result: EvidenceValidationResult; report: string } {
	const judgment = {
		schemaVersion: 1,
		claims: [{ id: "c1", text: "Birincil sonlanım %18 iyileşti", critical: true }],
		evidence: [
			{ claimId: "c1", snapshotId: "n1", quotes: [fixture.quote], assessment: "assessed", verdict: "supports", rationale: "Birinci kaynak sonucu doğruluyor." },
			{ claimId: "c1", snapshotId: "n2", quotes: [fixture.quote], assessment: "assessed", verdict: "supports", rationale: "İkinci kaynak sonucu doğruluyor." },
		],
		...(origins === undefined ? {} : { origins }),
	};
	const built = buildEvidenceBundleProposal({
		workspace: fixture.root,
		documentPath: fixture.documentPath,
		materialized: { sources: fixture.sources, snapshots: fixture.snapshots },
		judgment,
	});
	assert.equal(built.ok, true, built.ok ? "" : built.feedback);
	if (!built.ok) throw new Error("unreachable");
	const result = validateEvidenceBundleSync({
		workspace: fixture.root,
		documentPath: fixture.documentPath,
		proposalPath: built.proposalPath,
	});
	assert.deepEqual(result.diagnostics, []);
	return { proposal: built.proposal.sources, result, report: renderVerificationMarkdown(result) };
}

function singleOriginWarnings(result: EvidenceValidationResult) {
	return result.warnings.filter((item) => item.code === WARNING_CODE);
}

function registerFakeEngineTool(): Tool & {
	prepareArguments?: (args: unknown) => unknown;
	execute?: (...args: unknown[]) => Promise<unknown>;
} {
	const tools = new Map<string, Tool & { prepareArguments?: (args: unknown) => unknown; execute?: (...args: unknown[]) => Promise<unknown> }>();
	registerResearchEngine({
		on: () => Promise.resolve(),
		registerTool(tool: Tool) {
			tools.set(tool.name, tool as never);
		},
		events: { on: () => () => undefined, emit: () => undefined },
	} as never);
	const tool = tools.get("katip_arastirma");
	assert.ok(tool);
	return tool;
}

describe("KATIP kaynak kökeni denetimi — kabul testleri", () => {
	it("A1: aynı kökeni beyan eden iki kaynak tek uyarı üretir, köken alanları kırpılır ve hüküm PASS WITH NOTES olur", () => {
		const fixture = makeDirectFixture("clean");
		const baseline = makeDirectFixture("clean");
		try {
			const clean = buildAndValidate(baseline);
			assert.deepEqual(clean.result.warnings, [], "köken beyanı olmayan temiz fixture'da başka uyarı olmamalı");
			assert.equal(clean.result.verdict, "PASS");

			const { proposal, result } = buildAndValidate(fixture, [
				{ sourceId: "s1", originId: "  10.1000/COHORT-A  ", basis: "  Methods, 2. paragraf  " },
				{ sourceId: "s2", originId: "  10.1000/COHORT-A ", basis: "  Veri kaynağı bölümü " },
			]);
			assert.equal(proposal[0]?.originId, "10.1000/COHORT-A");
			assert.equal(proposal[0]?.originBasis, "Methods, 2. paragraf");
			assert.equal(proposal[1]?.originId, "10.1000/COHORT-A");
			assert.equal(proposal[1]?.originBasis, "Veri kaynağı bölümü");
			assert.equal(fixture.sources[0]?.originId, undefined, "girdi kaynak nesnesi değiştirilmemeli");

			assert.equal(result.ok, true);
			assert.equal(result.verdict, "PASS WITH NOTES");
			assert.equal(result.warnings.length, 1, "hükmü PASS WITH NOTES yapan tek uyarı köken uyarısı olmalı");
			const warnings = singleOriginWarnings(result);
			assert.equal(warnings.length, 1);
			assert.equal(warnings[0]?.path, "/claims/c1");
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
			rmSync(baseline.root, { recursive: true, force: true });
		}
	});

	it("A2: yalnızca büyük/küçük harf ve dış boşlukla farklılaşan originId yine tek uyarı üretir", () => {
		const fixture = makeDirectFixture("clean");
		try {
			const { proposal, result } = buildAndValidate(fixture, [
				{ sourceId: "s1", originId: "  UKB-COHORT  ", basis: "Methods" },
				{ sourceId: "s2", originId: " ukb-cohort ", basis: "Data availability" },
			]);
			assert.equal(proposal[0]?.originId, "UKB-COHORT");
			assert.equal(proposal[1]?.originId, "ukb-cohort");
			assert.equal(result.ok, true);
			assert.equal(result.verdict, "PASS WITH NOTES");
			assert.equal(result.warnings.length, 1, "hükmü PASS WITH NOTES yapan tek uyarı köken uyarısı olmalı");
			const warnings = singleOriginWarnings(result);
			assert.equal(warnings.length, 1);
			assert.equal(warnings[0]?.path, "/claims/c1");
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("A3: farklı iki köken veya biri beyanlanmamış iki kaynakta tek köken uyarısı çıkmaz", () => {
		const different = makeDirectFixture();
		try {
			const { result } = buildAndValidate(different, [
				{ sourceId: "s1", originId: "10.1000/DATASET-A", basis: "Methods" },
				{ sourceId: "s2", originId: "10.1000/DATASET-B", basis: "Methods" },
			]);
			assert.equal(result.ok, true);
			assert.equal(singleOriginWarnings(result).length, 0);
		} finally {
			rmSync(different.root, { recursive: true, force: true });
		}

		const partial = makeDirectFixture();
		try {
			const { proposal, result } = buildAndValidate(partial, [
				{ sourceId: "s1", originId: "10.1000/DATASET-A", basis: "Methods" },
			]);
			assert.equal(proposal[0]?.originId, "10.1000/DATASET-A");
			assert.equal(proposal[1]?.originId, undefined);
			assert.equal(result.ok, true);
			assert.equal(singleOriginWarnings(result).length, 0);
		} finally {
			rmSync(partial.root, { recursive: true, force: true });
		}
	});

	it("A4: doğrulama raporunda köken beyanı varsa Kaynak bağımsızlığı bölümü, yoksa bu başlık bulunmaz", () => {
		const declared = makeDirectFixture();
		try {
			const { report } = buildAndValidate(declared, [
				{ sourceId: "s1", originId: "10.1000/COHORT-A", basis: "Methods, veri kümesi" },
				{ sourceId: "s2", originId: "10.1000/COHORT-A", basis: "Veri kaynağı notu" },
			]);
			assert.match(report, /## Kaynak bağımsızlığı/u);
			assert.match(report, /`s1`/u);
			assert.match(report, /10\.1000\/COHORT-A/u);
			assert.match(report, /Methods, veri kümesi/u);
			assert.match(report, /Veri kaynağı notu/u);
		} finally {
			rmSync(declared.root, { recursive: true, force: true });
		}

		const undeclared = makeDirectFixture();
		try {
			const { report } = buildAndValidate(undeclared);
			assert.equal(report.includes(REPORT_HEADING), false);
		} finally {
			rmSync(undeclared.root, { recursive: true, force: true });
		}
	});

	it("A5: handleBuildEvidenceBundle(origins) sonrası rapor_uret(autoRevalidate) yazılan öneride ve doğrulanmış JSON'da kökeni ve uyarıyı korur", async () => {
		const workspace = makeTempWorkspace("katip-origin-engine-");
		try {
			const docPath = "outputs/.drafts/origin-engine.md";
			writeFileAtomicSync(join(workspace, docPath), "# Belge\n\nAna bulgu [1].\n");
			const quote1 = "Birinci çalışma birincil sonlanımı %18 iyileştirdi.";
			const quote2 = "İkinci çalışma birincil sonlanımı %18 iyileştirdi.";
			const receipts = captureReceipts({
				toolCallId: "tc-origin-fetch",
				toolName: "fetch_content",
				isError: false,
				details: {},
				structuredContent: {
					urls: [
						{ url: "https://example.org/origin-paper-1", title: "Kaynak 1", content: `${"Ön metin. ".repeat(30)}${quote1}${" Arka metin.".repeat(90)}`, error: null },
						{ url: "https://example.org/origin-paper-2", title: "Kaynak 2", content: `${"Ön metin. ".repeat(30)}${quote2}${" Arka metin.".repeat(90)}`, error: null },
					],
				},
			});
			const workspaceRoot = resolveWorkspaceRoot(workspace);
			const materialized = materializeSnapshots({ workspaceRoot, workspace, documentPath: docPath, receipts });
			const [s1, s2] = materialized.sources;
			const [n1, n2] = materialized.snapshots;
			assert.ok(s1 && s2 && n1 && n2);

			const built = handleBuildEvidenceBundle({
				workspaceRoot,
				workspace,
				documentPath: docPath,
				receipts,
				evidenceJudgment: {
					schemaVersion: 1,
					claims: [{ id: "c1", text: "Sonlanım %18 iyileşti", critical: true }],
					evidence: [
						{ claimId: "c1", snapshotId: n1.id, quotes: [quote1], assessment: "assessed", verdict: "supports", rationale: "Birinci tam metin." },
						{ claimId: "c1", snapshotId: n2.id, quotes: [quote2], assessment: "assessed", verdict: "supports", rationale: "İkinci tam metin." },
					],
					origins: [
						{ sourceId: s1.id, originId: "10.1000/SHARED-COHORT", basis: "Methods, kohort tanımı" },
						{ sourceId: s2.id, originId: "10.1000/SHARED-COHORT", basis: "Veri erişimi paragrafı" },
					],
				},
			});
			assert.equal(built.ok, true, built.text);
			const written = built.details.written as { validatedPath: string; reportPath: string; reused: boolean };
			const proposalPath = built.details.proposalPath as string;
			assert.ok(proposalPath);
			const builtProposal = JSON.parse(readFileSync(join(workspaceRoot, proposalPath), "utf8")) as {
				sources: Array<{ id: string; originId?: string; originBasis?: string }>;
			};
			assert.equal(builtProposal.sources.find((s) => s.id === s1.id)?.originId, "10.1000/SHARED-COHORT");
			assert.equal(builtProposal.sources.find((s) => s.id === s1.id)?.originBasis, "Methods, kohort tanımı");
			assert.equal(builtProposal.sources.find((s) => s.id === s2.id)?.originId, "10.1000/SHARED-COHORT");
			assert.equal(builtProposal.sources.find((s) => s.id === s2.id)?.originBasis, "Veri erişimi paragrafı");

			const builtValidated = JSON.parse(readFileSync(join(workspaceRoot, written.validatedPath), "utf8")) as {
				verdict: string;
				warnings: Array<{ code: string; path: string }>;
				bundle: { sources: Array<{ id: string; originId?: string }> };
			};
			assert.equal(builtValidated.verdict, "PASS WITH NOTES");
			assert.equal(builtValidated.bundle.sources.find((s) => s.id === s1.id)?.originId, "10.1000/SHARED-COHORT");
			assert.equal(builtValidated.warnings.filter((w) => w.code === WARNING_CODE && w.path === "/claims/c1").length, 1);
			assert.match(readFileSync(join(workspaceRoot, written.reportPath), "utf8"), /## Kaynak bağımsızlığı/u);

			const engineTool = registerFakeEngineTool();
			const synthesis = {
				schemaVersion: 1,
				title: "Ortak köken sentezi",
				executiveSummary: ["İki kaynak tek kohorta dayanıyor."],
				sections: [{ title: "Bulgular", blocks: [{ kind: "claim", text: "Sonlanım %18 iyileşti.", claimIds: ["c1"] }] }],
			};
			const prepared = engineTool.prepareArguments!({
				islem: "rapor_uret",
				slug: "origin-accept",
				synthesis,
				validatedBundlePath: written.validatedPath,
				autoRevalidate: true,
			}) as ToolCall["arguments"];
			const validatedArgs = validateToolArguments(engineTool, {
				type: "toolCall",
				id: "tc-origin-report",
				name: "katip_arastirma",
				arguments: prepared,
			});
			const reportOutcome = (await engineTool.execute!("tc-origin-report", validatedArgs, undefined, undefined, { cwd: workspace })) as {
				isError?: boolean;
				text: string;
				details: { outputPath: string; revalidatedPath?: string };
			};
			assert.notEqual(reportOutcome.isError, true, reportOutcome.text);
			const revalidatedPath = reportOutcome.details.revalidatedPath;
			assert.ok(revalidatedPath, "autoRevalidate yeniden doğrulanmış kanıt yolu yazmalı");

			const recheckProposalPath = `${reportOutcome.details.outputPath}.claims.proposed.json`;
			assert.equal(existsSync(join(workspaceRoot, recheckProposalPath)), true);
			const recheckProposal = JSON.parse(readFileSync(join(workspaceRoot, recheckProposalPath), "utf8")) as {
				sources: Array<{ id: string; originId?: string; originBasis?: string }>;
			};
			assert.equal(recheckProposal.sources.find((s) => s.id === s1.id)?.originId, "10.1000/SHARED-COHORT");
			assert.equal(recheckProposal.sources.find((s) => s.id === s1.id)?.originBasis, "Methods, kohort tanımı");
			assert.equal(recheckProposal.sources.find((s) => s.id === s2.id)?.originId, "10.1000/SHARED-COHORT");
			assert.equal(recheckProposal.sources.find((s) => s.id === s2.id)?.originBasis, "Veri erişimi paragrafı");

			const revalidatedJson = JSON.parse(readFileSync(join(workspaceRoot, revalidatedPath), "utf8")) as {
				verdict: string;
				warnings: Array<{ code: string; path: string }>;
				bundle: { sources: Array<{ id: string; originId?: string }> };
			};
			assert.equal(revalidatedJson.verdict, "PASS WITH NOTES");
			assert.equal(revalidatedJson.bundle.sources.find((s) => s.id === s1.id)?.originId, "10.1000/SHARED-COHORT");
			assert.equal(revalidatedJson.warnings.filter((w) => w.code === WARNING_CODE && w.path === "/claims/c1").length, 1);
			assert.match(readFileSync(join(workspaceRoot, `${reportOutcome.details.outputPath}.verification.md`), "utf8"), /## Kaynak bağımsızlığı/u);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("A6: katip_arastirma parametre şeması origins içeren kanıt hükmünü kabul eder", () => {
		const engineTool = registerFakeEngineTool();
		const origins: OriginEntry[] = [
			{ sourceId: "s1", originId: "10.1000/SHARED", basis: "Methods" },
			{ sourceId: "s2", originId: "10.1000/SHARED", basis: "Data availability" },
		];
		const judgment = {
			schemaVersion: 1,
			claims: [{ id: "c1", text: "İddia", critical: true }],
			evidence: [
				{ claimId: "c1", snapshotId: "n1", quotes: ["Alıntı."], assessment: "assessed", verdict: "supports", rationale: "Kanıt." },
			],
			origins,
		};
		const prepared = engineTool.prepareArguments!({
			islem: "kanit_paketi_kur",
			documentPath: "outputs/.drafts/schema-doc.md",
			evidenceJudgment: JSON.stringify(judgment),
		}) as ToolCall["arguments"];
		const validated = validateToolArguments(engineTool, {
			type: "toolCall",
			id: "tc-origin-schema",
			name: "katip_arastirma",
			arguments: prepared,
		}) as { islem: string; evidenceJudgment: { origins: OriginEntry[] } };
		assert.equal(validated.islem, "kanit_paketi_kur");
		assert.deepEqual(validated.evidenceJudgment.origins, origins);
		assert.equal(Object.keys(EVIDENCE_JUDGMENT_PARAM_SCHEMA.properties ?? {}).includes("origins"), true);
	});

	it("A7: reviewer.md çürütme kuralını, verifier.md köken alanlarını ve uyarı kodunu içerir", () => {
		const reviewer = readFileSync(join(REPO_ROOT, ".katip", "agents", "reviewer.md"), "utf8");
		const refutationLine = reviewer.split(/\r?\n/u).find((line) =>
			/çürüt/iu.test(line) && /alternatif/iu.test(line) && /açıklama/iu.test(line) && /koşul/iu.test(line) && /değiştir/iu.test(line),
		);
		assert.ok(refutationLine, "reviewer.md alternatif açıklama ve sonucu değiştirecek koşul kuralını içermeli");

		const verifier = readFileSync(join(REPO_ROOT, ".katip", "agents", "verifier.md"), "utf8");
		for (const term of ["origins", "originId", "basis", WARNING_CODE]) {
			assert.equal(verifier.includes(term), true, `verifier.md "${term}" terimini içermeli`);
		}
	});
});
