import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteProvider } from "@earendil-works/pi-tui";

import { buildArtifactActions, registerOutputsCommand } from "../extensions/research-tools/commands/project.js";
import { buildResearchRunActions, registerResearchCommand } from "../extensions/research-tools/commands/research-command.js";
import { createKatipCommandAutocomplete } from "../extensions/research-tools/ui/command-autocomplete.js";

type RegisteredCommand = {
	handler: (args: string, ctx: ExtensionContext) => Promise<void>;
};

function createPiCapture() {
	const commands = new Map<string, RegisteredCommand>();
	const pi = {
		registerCommand: (name: string, spec: RegisteredCommand) => {
			commands.set(name, spec);
		},
	} as unknown as ExtensionAPI;
	return { pi, commands };
}

function createMockProvider(): AutocompleteProvider {
	return {
		getSuggestions: async () => ({ items: [{ value: "fallback", label: "fallback" }], prefix: "" }),
		applyCompletion: (lines, cursorLine, cursorCol, item, prefix) => {
			const line = lines[cursorLine] ?? "";
			const nextLines = [...lines];
			nextLines[cursorLine] = line.slice(0, cursorCol - prefix.length) + item.value + line.slice(cursorCol);
			return { lines: nextLines, cursorLine, cursorCol: cursorCol - prefix.length + item.value.length };
		},
	};
}

test("buildArtifactActions builds tailored menus with preview/open/reveal and workflow actions", () => {
	const reportVals = buildArtifactActions("outputs/klinik-rapor.md")?.map((a) => a.value) ?? [];
	assert.ok(reportVals.includes("__katip_preview__:outputs/klinik-rapor.md"));
	assert.ok(reportVals.includes("/docx --rapor outputs/klinik-rapor.md"));
	assert.ok(reportVals.includes("/incele outputs/klinik-rapor.md"));
	assert.ok(reportVals.includes("/taslak klinik-rapor"));

	const paperVals = buildArtifactActions("papers/makale-taslak.md")?.map((a) => a.value) ?? [];
	assert.ok(paperVals.includes("__katip_preview__:papers/makale-taslak.md"));
	assert.ok(paperVals.includes("/incele papers/makale-taslak.md"));
	assert.ok(paperVals.includes("/docx makale-taslak"));

	const reviewVals = buildArtifactActions("outputs/makale-review.md")?.map((a) => a.value) ?? [];
	assert.ok(reviewVals.includes("__katip_preview__:outputs/makale-review.md"));
	assert.ok(reviewVals.some((v) => v.includes("revize et")));

	const oneriVals = buildArtifactActions("outputs/sepsis-oneri.md")?.map((a) => a.value) ?? [];
	assert.ok(oneriVals.includes("/tez baslat sepsis --oneri sepsis"));

	const tezVals = buildArtifactActions("outputs\\.tez\\ornek-tez\\tez.json")?.map((a) => a.value) ?? [];
	assert.ok(tezVals.includes("/tez durum ornek-tez"));
	assert.ok(tezVals.includes("/tez birlestir ornek-tez"));
	assert.ok(tezVals.includes("/docx ornek-tez --tez"));

	const pdfVals = buildArtifactActions("papers/ornek.pdf")?.map((a) => a.value) ?? [];
	assert.ok(pdfVals.includes("__katip_open__:papers/ornek.pdf"));
	assert.ok(pdfVals.includes("__katip_reveal__:papers/ornek.pdf"));
});

test("/ciktilar opens context action menu in TUI and preserves non-TUI select", async () => {
	const workspace = mkdtempSync(join(tmpdir(), "katip-p2-ciktilar-"));
	try {
		mkdirSync(join(workspace, "outputs"), { recursive: true });
		mkdirSync(join(workspace, "papers"), { recursive: true });
		writeFileSync(join(workspace, "outputs", "rapor.md"), "# Rapor\n", "utf8");
		writeFileSync(join(workspace, "papers", "ek.pdf"), "pdf", "utf8");

		const { pi, commands } = createPiCapture();
		registerOutputsCommand(pi);
		const handler = commands.get("ciktilar")!.handler;

		// TUI: outputs/rapor.md opens second overlay for action selection
		let customCalls = 0;
		let editorText = "";
		await handler("", {
			cwd: workspace,
			mode: "tui",
			ui: {
				custom: async () => {
					customCalls += 1;
					return customCalls === 1 ? "outputs/rapor.md" : "/docx rapor";
				},
				setEditorText: (text: string) => {
					editorText = text;
				},
				notify: () => {},
			},
		} as unknown as ExtensionContext);
		assert.equal(customCalls, 2);
		assert.equal(editorText, "/docx rapor");

		// TUI: papers/ek.pdf also opens rich action menu (system open / reveal / read)
		let pdfCustomCalls = 0;
		let pdfEditorText = "";
		await handler("", {
			cwd: workspace,
			mode: "tui",
			ui: {
				custom: async () => {
					pdfCustomCalls += 1;
					return pdfCustomCalls === 1 ? "papers/ek.pdf" : "papers/ek.pdf dosyasını oku";
				},
				setEditorText: (text: string) => {
					pdfEditorText = text;
				},
				notify: () => {},
			},
		} as unknown as ExtensionContext);
		assert.equal(pdfCustomCalls, 2);
		assert.equal(pdfEditorText, "papers/ek.pdf dosyasını oku");

		// Non-TUI fallback unchanged
		let nonTuiText = "";
		await handler("", {
			cwd: workspace,
			ui: {
				select: async (_title: string, options: string[]) => options.find((o) => o.includes("rapor.md")),
				setEditorText: (text: string) => {
					nonTuiText = text;
				},
				notify: () => {},
			},
		} as unknown as ExtensionContext);
		assert.match(nonTuiText, /rapor\.md dosyasını oku$/u);
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});

test("/arastirma panel offers resume-first for incomplete runs and DOCX-first for published runs", async () => {
	const workspace = mkdtempSync(join(tmpdir(), "katip-p2-arastirma-"));
	try {
		const plansDir = join(workspace, "outputs", ".plans");
		mkdirSync(plansDir, { recursive: true });

		const writeState = (slug: string, workflow: string, published: unknown) => {
			const statePath = join(plansDir, `${slug}.state.json`);
			writeFileSync(
				statePath,
				JSON.stringify({
					schema: "katip.researchState.v1",
					runId: `run-${slug}`,
					slug,
					workflow,
					mode: null,
					status: published ? "completed" : "running",
					stage: published ? "teslim" : "sentez",
					next: published ? "tamam" : "dogrulama",
					activeAttempt: 1,
					revision: 1,
					completed: [],
					pendingPublication: false,
					published,
					createdAt: "2026-01-01T00:00:00.000Z",
					paths: { state: statePath },
				}),
				"utf8",
			);
		};

		writeState("devam-kosu", "derinarastir", null);
		writeState("bitmis-kosu", "literatur", { digest: "sha256:12345678901234567890", files: ["outputs/bitmis-kosu.md"] });

		// Pure action builder checks
		const incompleteActions = buildResearchRunActions("devam-kosu", { workflow: "derinarastir", published: null });
		assert.deepEqual(
			incompleteActions.map((a) => a.value),
			[
				"/derinarastir --devam devam-kosu",
				"/arastirma durum devam-kosu",
				"/arastirma kontrol devam-kosu",
				"/arastirma kanal_durum devam-kosu",
			],
		);

		const publishedActions = buildResearchRunActions("bitmis-kosu", {
			workflow: "literatur",
			published: { digest: "sha256:abc", files: ["outputs/bitmis-kosu.md"] } as never,
		});
		assert.deepEqual(
			publishedActions.map((a) => a.value),
			[
				"/docx bitmis-kosu",
				"/arastirma durum bitmis-kosu",
				"/arastirma kontrol bitmis-kosu",
				"/arastirma kanal_durum bitmis-kosu",
			],
		);

		// Handler integration in TUI mode
		const { pi, commands } = createPiCapture();
		registerResearchCommand(pi);
		const handler = commands.get("arastirma")!.handler;

		let overlayStep = 0;
		let chosenEditor = "";
		await handler("panel", {
			cwd: workspace,
			mode: "tui",
			ui: {
				custom: async () => {
					overlayStep += 1;
					return overlayStep === 1 ? "devam-kosu" : "/derinarastir --devam devam-kosu";
				},
				setEditorText: (text: string) => {
					chosenEditor = text;
				},
				notify: () => {},
			},
		} as unknown as ExtensionContext);
		assert.equal(overlayStep, 2);
		assert.equal(chosenEditor, "/derinarastir --devam devam-kosu");

		// Non-TUI (RPC) mode skips `ui.custom` overlay, uses `ui.select` fallback, and preserves direct `/arastirma durum <slug>` placement
		let fallbackEditor = "";
		let nonTuiCustomCalls = 0;
		let nonTuiSelectCalls = 0;
		await handler("panel", {
			mode: "rpc",
			hasUI: true,
			cwd: workspace,
			ui: {
				custom: async () => {
					nonTuiCustomCalls += 1;
					return undefined;
				},
				select: async (_title: string, options: string[]) => {
					nonTuiSelectCalls += 1;
					return options.find((opt) => opt.startsWith("bitmis-kosu"));
				},
				setEditorText: (text: string) => {
					fallbackEditor = text;
				},
				notify: () => {},
			},
		} as unknown as ExtensionContext);
		assert.equal(nonTuiCustomCalls, 0);
		assert.equal(nonTuiSelectCalls, 1);
		assert.equal(fallbackEditor, "/arastirma durum bitmis-kosu");
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});

test("autocomplete suggests output and run slugs for /taslak, /karsilastir, and /oneri", async () => {
	const workspace = mkdtempSync(join(tmpdir(), "katip-p2-ac-"));
	try {
		mkdirSync(join(workspace, "outputs", ".plans"), { recursive: true });
		writeFileSync(join(workspace, "outputs", "ortak-slug.md"), "# Ortak\n", "utf8");
		writeFileSync(join(workspace, "outputs", "cikti-sadece.md"), "# Cikti\n", "utf8");
		writeFileSync(join(workspace, "outputs", ".plans", "ortak-slug.state.json"), "{}", "utf8");
		writeFileSync(join(workspace, "outputs", ".plans", "kosu-sadece.state.json"), "{}", "utf8");

		const provider = createKatipCommandAutocomplete(() => workspace)(createMockProvider());
		const signal = new AbortController().signal;

		for (const cmd of ["taslak", "karsilastir", "oneri"]) {
			const line = `/${cmd} `;
			const res = await provider.getSuggestions([line], 0, line.length, { signal });
			assert.deepEqual(
				res?.items.map((i) => i.value),
				["cikti-sadece", "ortak-slug", "kosu-sadece"],
				`/${cmd} should suggest deduplicated output + run slugs`,
			);

			const filtered = await provider.getSuggestions([`/${cmd} kosu`], 0, `/${cmd} kosu`.length, { signal });
			assert.deepEqual(
				filtered?.items.map((i) => i.value),
				["kosu-sadece"],
			);

			// Does not interfere with second+ token free-text typing
			const secondToken = await provider.getSuggestions([`/${cmd} ortak-slug ek`], 0, `/${cmd} ortak-slug ek`.length, {
				signal,
			});
			assert.deepEqual(
				secondToken?.items.map((i) => i.value),
				["fallback"],
			);
		}
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});
