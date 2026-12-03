import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { visibleWidth } from "@earendil-works/pi-tui";

import { KATIP_AGENT_LOGO } from "../extensions/research-tools/shared.js";
import { installKatipHeader } from "../extensions/research-tools/ui/header.js";
import {
	computeHeaderAnimState,
	HEADER_DECODE_CYCLE_MS,
	HEADER_DECODE_SWEEP_MS,
	HEADER_ENTRANCE_MS,
	renderAnimatedLogoLines,
	shouldAnimateHeader,
} from "../extensions/research-tools/ui/header-animation.js";

type HeaderFactory = (_tui: unknown, theme: {
	fg: (_color: string, text: string) => string;
	bold: (text: string) => string;
}) => {
	render: (width: number) => string[];
	invalidate: () => void;
	dispose?: () => void;
};

test("KATIP header keeps long workflow descriptions within terminal width", async () => {
	let headerFactory: HeaderFactory | undefined;
	const pi = {
		getCommands: () => [
			{
				source: "prompt",
				name: "karsilastir",
				description: "Yöntemleri, veri kümelerini ve sınırlılıkları karşılaştır; ayrıntılı sonuçları araştırma notlarıyla birlikte değerlendir.",
			},
			{
				source: "prompt",
				name: "scrape",
				description: "Türkçe/İngilizce kaynak taraması; DOI, tam metin, PDF bağlantıları ve kaynakça bilgileri",
			},
			{
				source: "prompt",
				name: "tarif",
				description: "Makale, veri kümesi, belge ve kodla desteklenen sıralı ML eğitim tarifleri",
			},
		],
		getAllTools: () => [],
	};
	const ctx = {
		hasUI: true,
		model: { provider: "openai", id: "gpt-5.5" },
		cwd: process.cwd(),
		sessionManager: {
			getBranch: () => [],
			getSessionName: () => "test",
			getSessionId: () => "session-1",
		},
		ui: {
			setHeader: (factory: HeaderFactory) => {
				headerFactory = factory;
			},
		},
	};
	const cache = {};

	await installKatipHeader(pi as any, ctx as any, cache);
	assert.ok(headerFactory);

	const theme = {
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	};
	for (const width of [121, 50]) {
		const lines = headerFactory(undefined, theme).render(width);
		const output = lines.join("\n");
		assert.ok(output.includes("/scrape"), `expected /scrape in header at width ${width}`);
		assert.equal(output.includes("/tarif"), false, `expected no /tarif in header at width ${width}`);
		for (const line of lines) {
			assert.ok(
				visibleWidth(line) <= width,
				`expected line width ${visibleWidth(line)} to fit terminal width ${width}: ${line}`,
			);
		}
	}
});

const ALL_WORKFLOW_COMMANDS = [
	{ source: "prompt", name: "arastir", description: "Hızlı araştırma" },
	{ source: "prompt", name: "derinarastir", description: "Derin araştırma" },
	{ source: "prompt", name: "literatur", description: "Literatür taraması" },
	{ source: "prompt", name: "scrape", description: "Kaynak taraması" },
	{ source: "prompt", name: "denetle", description: "Kod denetimi" },
	{ source: "prompt", name: "incele", description: "Hakem incelemesi" },
	{ source: "prompt", name: "karsilastir", description: "Kaynak karşılaştırma" },
	{ source: "prompt", name: "ozetle", description: "Belge özeti" },
	{ source: "prompt", name: "deney", description: "Deney çalıştır" },
	{ source: "prompt", name: "taslak", description: "Makale taslağı" },
	{ source: "prompt", name: "tekrarla", description: "Deney tekrarı" },
	{ source: "prompt", name: "tarif", description: "Gizli tarif" },
	{ source: "prompt", name: "gunluk", description: "Gizli günlük" },
];

const EXPECTED_SHORT_DESCRIPTIONS: Record<string, string> = {
	"/arastir": "Tüm kaynaklarda hızlı tarama ve özet",
	"/derinarastir": "Paralel ajanlar, atıf ve inceleme turları",
	"/literatur": "Konu haritalama ve sistemli derleme",
	"/scrape": "DOI, tam metin, PDF ve kaynakça toplar",
	"/denetle": "Makale iddialarını açık kodla karşılaştırır",
	"/incele": "Olası itirazlar ve düzeltme planı çıkarır",
	"/karsilastir": "Kaynak uzlaşı ve güven matrisi kurar",
	"/ozetle": "Makale, PDF veya depoyu RLM ile özetler",
	"/deney": "Hipotez dener, ölçüt kanıtı kaydeder",
	"/taslak": "Bulguları makale taslağına dönüştürür",
	"/tekrarla": "Makale veya ölçüt için tekrarlama planı",
};

function createSpyTheme() {
	const bgTokens = new Set<string>();
	const bgAnsiTokens = new Set<string>();
	const fgColors = new Set<string>();
	let boldCalls = 0;

	const bgMap: Record<string, string> = {
		userMessageBg: "\x1b[48;2;49;50;68m",
		toolSuccessBg: "\x1b[48;2;40;60;50m",
		customMessageBg: "\x1b[48;2;45;45;70m",
	};

	const theme = {
		fg: (color: string, text: string) => {
			fgColors.add(color);
			return `\x1b[38;2;200;200;200m${text}\x1b[39m`;
		},
		bg: (token: string, text: string) => {
			bgTokens.add(token);
			const ansi = bgMap[token] ?? "\x1b[48;2;30;30;46m";
			return `${ansi}${text}\x1b[49m`;
		},
		bold: (text: string) => {
			boldCalls += 1;
			return `\x1b[1m${text}\x1b[22m`;
		},
		getBgAnsi: (token: string) => {
			bgAnsiTokens.add(token);
			return bgMap[token] ?? "\x1b[48;2;30;30;46m";
		},
	};

	return { theme, bgTokens, bgAnsiTokens, fgColors, getBoldCalls: () => boldCalls };
}

function stripAnsi(text: string): string {
	return text.replace(/\x1b\[[0-9;]*m/g, "");
}

test("KATIP 2x2 Bento header renders all groups, rails, backgrounds, and fits all widths", async () => {
	let headerFactory: HeaderFactory | undefined;
	const pi = {
		getCommands: () => ALL_WORKFLOW_COMMANDS,
		getAllTools: () => [{ name: "read" }, { name: "bash" }],
	};
	const ctx = {
		hasUI: true,
		model: { provider: "anthropic", id: "claude-sonnet-4" },
		cwd: process.cwd(),
		sessionManager: {
			getBranch: () => [],
			getSessionName: () => "bento-test",
			getSessionId: () => "session-bento",
		},
		ui: {
			setHeader: (factory: HeaderFactory) => {
				headerFactory = factory;
			},
		},
	};

	await installKatipHeader(pi as any, ctx as any, {});
	assert.ok(headerFactory);

	for (const width of [140, 121, 92, 50]) {
		const spy = createSpyTheme();
		const lines = headerFactory(undefined, spy.theme as any).render(width);
		const plain = stripAnsi(lines.join("\n"));

		for (const line of lines) {
			assert.ok(
				visibleWidth(line) <= width,
				`expected line width ${visibleWidth(line)} <= ${width} at width ${width}: ${stripAnsi(line)}`,
			);
		}

		assert.ok(plain.includes("▌"), `expected Taslak B rail ▌ at width ${width}`);
		assert.ok(spy.bgTokens.has("userMessageBg"), `expected userMessageBg at width ${width}`);
		assert.ok(spy.bgTokens.has("toolSuccessBg"), `expected toolSuccessBg at width ${width}`);
		assert.ok(spy.bgTokens.has("customMessageBg"), `expected customMessageBg at width ${width}`);
		assert.ok(spy.bgAnsiTokens.has("userMessageBg"), `expected getBgAnsi(userMessageBg) at width ${width}`);
		assert.ok(spy.bgAnsiTokens.has("toolSuccessBg"), `expected getBgAnsi(toolSuccessBg) at width ${width}`);
		assert.ok(spy.bgAnsiTokens.has("customMessageBg"), `expected getBgAnsi(customMessageBg) at width ${width}`);
		assert.ok(spy.getBoldCalls() > 0, `expected bold calls at width ${width}`);

		for (const heading of [
			"Keşif & Literatür",
			"Analiz & Doğrulama",
			"Deney & Yazım",
			"Oturum & Ajanlar",
		]) {
			assert.ok(plain.includes(heading), `expected card heading ${heading} at width ${width}`);
		}

		assert.equal(plain.includes("/tarif"), false, `expected /tarif hidden at width ${width}`);
		assert.equal(plain.includes("/gunluk"), false, `expected /gunluk hidden at width ${width}`);

		for (const [cmd, desc] of Object.entries(EXPECTED_SHORT_DESCRIPTIONS)) {
			assert.ok(plain.includes(cmd), `expected ${cmd} at width ${width}`);
			if (width === 140) {
				const lineWithCmd = lines
					.map((l) => stripAnsi(l))
					.find((l) => l.includes(cmd));
				assert.ok(
					lineWithCmd?.includes(desc),
					`expected concise description "${desc}" beside ${cmd} at width 140, got: ${lineWithCmd}`,
				);
			}
		}
	}
});

test("KATIP Bento header does not invent unloaded workflows when only a subset is returned", async () => {
	const emptyWorkspace = mkdtempSync(join(tmpdir(), "katip-header-subset-"));
	try {
		let headerFactory: HeaderFactory | undefined;
		const subset = ALL_WORKFLOW_COMMANDS.filter((c) => c.name === "arastir" || c.name === "ozetle");
		const pi = {
			getCommands: () => subset,
			getAllTools: () => [],
		};
		const ctx = {
			hasUI: true,
			model: { provider: "openai", id: "gpt-5.5" },
			cwd: emptyWorkspace,
			sessionManager: {
				getBranch: () => [],
				getSessionName: () => "subset-test",
				getSessionId: () => "session-subset",
			},
			ui: {
				setHeader: (factory: HeaderFactory) => {
					headerFactory = factory;
				},
			},
		};

		await installKatipHeader(pi as any, ctx as any, {});
		assert.ok(headerFactory);

		const spy = createSpyTheme();
		const fullPlain = stripAnsi(headerFactory(undefined, spy.theme as any).render(140).join("\n"));
		const compactPlain = stripAnsi(
			headerFactory({ terminal: { rows: 20, setTitle: () => {} }, requestRender: () => {} }, spy.theme as any)
				.render(120)
				.join("\n"),
		);

		assert.ok(fullPlain.includes("/arastir"));
		assert.ok(fullPlain.includes("/ozetle"));
		assert.ok(compactPlain.includes("/arastir"));
		for (const absent of ["/derinarastir", "/literatur", "/scrape", "/denetle", "/incele", "/karsilastir", "/deney", "/taslak", "/tekrarla"]) {
			assert.equal(fullPlain.includes(absent), false, `expected unloaded workflow ${absent} not to be invented (full)`);
			assert.equal(compactPlain.includes(absent), false, `expected unloaded workflow ${absent} not to be invented (compact)`);
		}
	} finally {
		rmSync(emptyWorkspace, { recursive: true, force: true });
	}
});

test("KATIP header places centered logo and info card above 2x2 Bento cards", async () => {
	let headerFactory: HeaderFactory | undefined;
	const pi = {
		getCommands: () => ALL_WORKFLOW_COMMANDS,
		getAllTools: () => [{ name: "read" }, { name: "bash" }],
	};
	const ctx = {
		hasUI: true,
		model: { provider: "anthropic", id: "claude-sonnet-4" },
		cwd: process.cwd(),
		sessionManager: {
			getBranch: () => [],
			getSessionName: () => "centered-layout",
			getSessionId: () => "session-centered",
		},
		ui: {
			setHeader: (factory: HeaderFactory) => {
				headerFactory = factory;
			},
		},
	};

	await installKatipHeader(pi as any, ctx as any, {});
	assert.ok(headerFactory);

	const spy = createSpyTheme();
	const lines = headerFactory(undefined, spy.theme as any).render(140);
	const plainLines = lines.map((line) => stripAnsi(line));

	const logoStartIdx = plainLines.findIndex((line) => line.includes(KATIP_AGENT_LOGO[0]!.trim()));
	assert.ok(logoStartIdx >= 0, "expected KATIP_AGENT_LOGO first line in rendered header");

	for (let i = 0; i < KATIP_AGENT_LOGO.length; i += 1) {
		const rawLogo = KATIP_AGENT_LOGO[i]!;
		const line = plainLines[logoStartIdx + i] ?? "";
		assert.equal(line.trim(), rawLogo.trim());
		const leftSpaces = line.length - line.trimStart().length;
		const expectedLeft = 2 + Math.floor((136 - rawLogo.length) / 2) + (rawLogo.length - rawLogo.trimStart().length);
		assert.equal(leftSpaces, expectedLeft, `expected centered logo row ${i} left padding`);
	}

	const infoMarkers = [
		"◆ KATIP v",
		"anthropic/claude-sonnet-4",
		"araç · ",
		"sistem:",
		"dizin:",
	];
	const bentoIdx = plainLines.findIndex((line) => line.includes("Keşif & Literatür"));
	assert.ok(bentoIdx > logoStartIdx + KATIP_AGENT_LOGO.length, "expected Bento cards below logo");

	let prevIdx = logoStartIdx + KATIP_AGENT_LOGO.length - 1;
	for (const marker of infoMarkers) {
		const idx = plainLines.findIndex((line, i) => i > prevIdx && line.includes(marker));
		assert.ok(idx > prevIdx && idx < bentoIdx, `expected centered info line "${marker}" between logo and Bento cards`);
		const line = plainLines[idx]!;
		const leftSpaces = line.length - line.trimStart().length;
		assert.ok(leftSpaces > 10, `expected info card line "${marker}" to be horizontally centered`);
		assert.ok(line.includes("▌"), `expected info card line "${marker}" to use Taslak B rail ▌`);
		prevIdx = idx;
	}
});

test("header animation state machine handles static fallback, Phase 1 entrance, and Phase 2 decode cycles", () => {
	assert.equal(shouldAnimateHeader(undefined, {}), false);
	assert.equal(shouldAnimateHeader({}, {}), false);
	assert.equal(shouldAnimateHeader({ requestRender() {} }, {}), true);
	assert.equal(shouldAnimateHeader({ requestRender() {} }, { NO_COLOR: "1" }), false);
	assert.equal(shouldAnimateHeader({ requestRender() {} }, { KATIP_NO_ANIM: "1" }), false);
	assert.equal(shouldAnimateHeader({ requestRender() {} }, { TERM: "dumb" }), false);

	const staticState = computeHeaderAnimState(250, false);
	assert.equal(staticState.phase, "idle");
	assert.equal(staticState.logoReveal, 1);
	assert.equal(staticState.revealedInfoLines, 5);
	assert.equal(staticState.revealedCards, 4);
	assert.equal(staticState.isDecoding, false);

	const p1Early = computeHeaderAnimState(100, true);
	const p1Mid = computeHeaderAnimState(400, true);
	const p1Late = computeHeaderAnimState(850, true);
	assert.equal(p1Early.phase, "entrance");
	assert.equal(p1Mid.phase, "entrance");
	assert.equal(p1Late.phase, "entrance");
	assert.ok(p1Early.progress > 0 && p1Early.progress < p1Mid.progress && p1Mid.progress < p1Late.progress && p1Late.progress < 1);
	assert.ok(p1Early.logoReveal <= p1Mid.logoReveal && p1Mid.logoReveal <= p1Late.logoReveal);
	assert.ok(p1Early.revealedInfoLines <= p1Mid.revealedInfoLines && p1Mid.revealedInfoLines <= p1Late.revealedInfoLines);
	assert.ok(p1Early.revealedCards <= p1Mid.revealedCards && p1Mid.revealedCards <= p1Late.revealedCards);
	assert.equal(p1Late.revealedInfoLines, 5);
	assert.equal(p1Late.revealedCards, 4);

	const p2Decode1 = computeHeaderAnimState(HEADER_ENTRANCE_MS + 300, true);
	const p2Idle = computeHeaderAnimState(HEADER_ENTRANCE_MS + HEADER_DECODE_SWEEP_MS + 500, true);
	const p2Decode2 = computeHeaderAnimState(HEADER_ENTRANCE_MS + HEADER_DECODE_CYCLE_MS + 300, true);

	assert.equal(p2Decode1.phase, "decode");
	assert.equal(p2Decode1.isDecoding, true);
	assert.equal(p2Idle.phase, "idle");
	assert.equal(p2Idle.isDecoding, false);
	assert.equal(p2Decode2.phase, "decode");
	assert.equal(p2Decode2.isDecoding, true);

	const minimalTheme = {
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	};
	const trueColorTheme = {
		...minimalTheme,
		getColorMode: () => "truecolor",
		appearance: "dark",
	};

	for (const theme of [minimalTheme, trueColorTheme]) {
		for (const state of [p1Early, p2Decode1, staticState]) {
			const rendered = renderAnimatedLogoLines(KATIP_AGENT_LOGO, state, theme as any);
			assert.equal(rendered.length, KATIP_AGENT_LOGO.length);
			for (let i = 0; i < KATIP_AGENT_LOGO.length; i += 1) {
				assert.equal(
					visibleWidth(rendered[i]!),
					visibleWidth(KATIP_AGENT_LOGO[i]!),
					`expected exact visibleWidth on logo row ${i} in phase ${state.phase}`,
				);
			}
		}

		const decodePlain = stripAnsi(renderAnimatedLogoLines(KATIP_AGENT_LOGO, p2Decode1, theme as any).join("\n"));
		assert.ok(/[░▒▓]/.test(decodePlain), "expected decode glyphs ░/▒/▓ during Phase 2 decode sweep");

		const idlePlainLines = renderAnimatedLogoLines(KATIP_AGENT_LOGO, staticState, theme as any).map(stripAnsi);
		assert.deepEqual(idlePlainLines, KATIP_AGENT_LOGO, "expected solid █ logo in idle state");
	}
});

test("installKatipHeader lifecycle handles agent_start, agent_settled, and dispose cleanly", async () => {
	const prevNoColor = process.env.NO_COLOR;
	const prevNoAnim = process.env.KATIP_NO_ANIM;
	const prevTerm = process.env.TERM;
	delete process.env.NO_COLOR;
	delete process.env.KATIP_NO_ANIM;
	if (process.env.TERM === "dumb") process.env.TERM = "xterm-256color";

	try {
		let headerFactory: HeaderFactory | undefined;
		const handlers = new Map<string, () => void>();
		const pi = {
			getCommands: () => ALL_WORKFLOW_COMMANDS,
			getAllTools: () => [{ name: "read" }],
			on: (event: string, handler: () => void) => {
				handlers.set(event, handler);
			},
		};
		const ctx = {
			hasUI: true,
			model: { provider: "openai", id: "gpt-5.5" },
			cwd: process.cwd(),
			sessionManager: {
				getBranch: () => [],
				getSessionName: () => "lifecycle-test",
				getSessionId: () => "session-lifecycle",
			},
			ui: {
				setHeader: (factory: HeaderFactory) => {
					headerFactory = factory;
				},
			},
		};

		await installKatipHeader(pi as any, ctx as any, {});
		assert.ok(headerFactory);

		let renderCalls = 0;
		const tui = {
			requestRender: () => {
				renderCalls += 1;
			},
		};
		const spy = createSpyTheme();
		const component = headerFactory(tui, spy.theme as any);
		const lines = component.render(140);
		assert.ok(lines.length > 0);
		for (const line of lines) {
			assert.ok(visibleWidth(line) <= 140);
		}

		assert.ok(handlers.has("agent_start"));
		assert.ok(handlers.has("agent_settled"));
		assert.ok(handlers.has("session_shutdown"));

		handlers.get("agent_start")?.();
		const callsWhilePaused = renderCalls;
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.equal(renderCalls, callsWhilePaused, "expected no requestRender calls while paused on agent_start");

		handlers.get("agent_settled")?.();
		assert.ok(renderCalls >= callsWhilePaused, "expected clean resume on agent_settled");

		component.dispose?.();
		const callsAfterDispose = renderCalls;
		await new Promise((resolve) => setTimeout(resolve, 170));
		assert.equal(renderCalls, callsAfterDispose, "expected dispose() to stop animation timer");
	} finally {
		if (prevNoColor !== undefined) process.env.NO_COLOR = prevNoColor;
		else delete process.env.NO_COLOR;
		if (prevNoAnim !== undefined) process.env.KATIP_NO_ANIM = prevNoAnim;
		else delete process.env.KATIP_NO_ANIM;
		if (prevTerm !== undefined) process.env.TERM = prevTerm;
		else delete process.env.TERM;
	}
});

test("KATIP header renders expanded Öneri B academic usage flows band below 2x2 Bento and fits all widths", async () => {
	let headerFactory: HeaderFactory | undefined;
	const fullCommands = [
		...ALL_WORKFLOW_COMMANDS,
		{ source: "prompt", name: "oneri", description: "Tez önerisi" },
		{ source: "prompt", name: "tez", description: "Çok bölümlü tez" },
		{ source: "extension", name: "arama", description: "38 veritabanı" },
		{ source: "extension", name: "kaynak", description: "Referans kütüphanesi" },
		{ source: "extension", name: "docx", description: "DOCX üret" },
		{ source: "extension", name: "ciktilar", description: "Çıktılar" },
		{ source: "extension", name: "arastirma", description: "Araştırma koşuları" },
	];
	const pi = {
		getCommands: () => fullCommands,
		getAllTools: () => [{ name: "read" }],
	};
	const ctx = {
		hasUI: true,
		model: { provider: "openai", id: "gpt-5.5" },
		cwd: process.cwd(),
		sessionManager: {
			getBranch: () => [],
			getSessionName: () => "flows-test",
			getSessionId: () => "session-flows",
		},
		ui: {
			setHeader: (factory: HeaderFactory) => {
				headerFactory = factory;
			},
		},
	};

	await installKatipHeader(pi as any, ctx as any, {});
	assert.ok(headerFactory);

	for (const width of [140, 120, 92, 50]) {
		const spy = createSpyTheme();
		const lines = headerFactory(undefined, spy.theme as any).render(width);
		const plain = stripAnsi(lines.join("\n"));

		for (const line of lines) {
			assert.ok(
				visibleWidth(line) <= width,
				`expected line width ${visibleWidth(line)} <= ${width} at width ${width}: ${stripAnsi(line)}`,
			);
		}
		if (width >= 92) {
			assert.ok(plain.includes("Uçtan Uca Akademik Akışlar"), `expected usage flows heading at width ${width}`);
			assert.ok(plain.includes("1. Hızlı Ödev / Seminer"));
			assert.ok(plain.includes("2. Hakemli Dergi Makalesi"));
			assert.ok(plain.includes("3. YL / Doktora Tezi"));
			assert.ok(plain.includes("4. PDF & Kaynakça Yönetimi"));
			assert.ok(plain.includes("5. Kod Denetimi & Deney"));
			assert.ok(plain.includes("6. Devam & Dosya Yönetimi"));
			assert.ok(plain.includes("✦ İpucu:"));
		}
	}
});
