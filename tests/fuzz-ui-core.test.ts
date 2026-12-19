import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { parseEnv } from "node:util";

import type { ExtensionAPI, ExtensionContext, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { type TUI, visibleWidth } from "@earendil-works/pi-tui";

import { createBuiltinToolRenderer } from "../extensions/research-tools/ui/builtin-tool-renderers.js";
import { installKatipHeader } from "../extensions/research-tools/ui/header.js";
import { resolveLocalFilePath, rewriteLocalFileLinks } from "../extensions/research-tools/ui/local-links.js";
import { renderMarkdownLatex, transformKatipMarkdown } from "../extensions/research-tools/ui/markdown-polish.js";
import {
	createOverlayMultiPickerComponent,
	createOverlayPickerComponent,
	normalizeSearchText,
	type OverlayPickerItem,
} from "../extensions/research-tools/ui/overlay-picker.js";
import {
	createResearchInspectorComponent,
	type ResearchRunInspectorItem,
} from "../extensions/research-tools/ui/research-inspector.js";
import { parseKatipArgs, resolveFiniteResearchCommand, resolveSubcommandPassthroughArgs } from "../src/cli-args.js";
import { updateEnvText } from "../src/config/env-file.js";
import { BUILTIN_DOCX_PROFILE_IDS, loadDocxProfile, profileToTwips } from "../src/docx/profiles.js";
import { buildModelStatusSnapshotFromRecords } from "../src/model/catalog.js";

const APP_ROOT = resolve(import.meta.dirname, "..");
const ANSI_RE = /\x1b\[[0-9;]*m/g;
const SEL_OPEN = "\u0001S\u0002";
const SEL_CLOSE = "\u0001E\u0002";

function mulberry32(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const randInt = (rng: () => number, min: number, max: number): number =>
	min + Math.floor(rng() * (max - min + 1));
const pick = <T,>(rng: () => number, items: readonly T[]): T =>
	items[Math.floor(rng() * items.length)]!;
const failCtx = (label: string, seed: number, iter: number, repro: unknown): string =>
	`[${label}] seed=${seed} iter=${iter} repro=${JSON.stringify(repro)}`;
const stripAnsi = (s: string): string => s.replace(ANSI_RE, "");
const stripMarkers = (s: string): string => stripAnsi(s).replaceAll(SEL_OPEN, "").replaceAll(SEL_CLOSE, "");

function makeTheme(): Theme {
	return {
		fg: (_c: string, text: string) => text,
		bg: (token: string, text: string) => (token === "selectedBg" ? `${SEL_OPEN}${text}${SEL_CLOSE}` : text),
		bold: (text: string) => text,
		getBgAnsi: () => "",
	} as unknown as Theme;
}
const makeKeys = (): KeybindingsManager => ({ matches: () => false }) as unknown as KeybindingsManager;
const makeTui = (rows = 24): TUI => ({ terminal: { rows, setTitle: () => {} }, requestRender: () => {} }) as unknown as TUI;

const KEY_SEQ: Record<string, string> = {
	up: "\x1b[A", down: "\x1b[B", pageUp: "\x1b[5~", pageDown: "\x1b[6~",
	home: "\x1b[H", end: "\x1b[F", space: " ", enter: "\r", escape: "\x1b", ctrlU: "\x15", backspace: "\x7f",
};

function groupOverlayItems(items: OverlayPickerItem<string>[], query: string): OverlayPickerItem<string>[] {
	const q = normalizeSearchText(query);
	const filtered = q
		? items.filter((it) => normalizeSearchText(`${it.category} ${it.label} ${it.description ?? ""} ${it.badge ?? ""}`).includes(q))
		: items;
	const grouped = new Map<string, OverlayPickerItem<string>[]>();
	for (const it of filtered) {
		const list = grouped.get(it.category) ?? [];
		list.push(it);
		grouped.set(it.category, list);
	}
	return [...grouped.values()].flat();
}

function makeOverlayItems(rng: () => number, count: number): OverlayPickerItem<string>[] {
	const cats = ["Araştırma", "Tez", "İnceleme", "Kaynak"];
	const tokens = ["rapor", "analiz", "tez", "İstanbul", "ığdır", "ölçüm", "veri", "özet"];
	return Array.from({ length: count }, (_, idx) => ({
		value: `item-${idx}`,
		label: `${pick(rng, tokens)}-${idx}`,
		description: rng() < 0.7 ? `Açıklama ${pick(rng, tokens)} #${idx}` : undefined,
		category: pick(rng, cats),
		badge: rng() < 0.4 ? `b${idx}` : undefined,
	}));
}

function makeInspectorItems(rng: () => number, count: number): ResearchRunInspectorItem[] {
	const statuses = ["active", "completed", "published", "blocked", "failed"];
	const stages = ["plan", "evidence", "draft", "verify", "review", "publish"];
	const tokens = ["rapor", "tez", "makale", "deney", "analiz"];
	return Array.from({ length: count }, (_, idx) => {
		const isThesis = rng() < 0.3;
		const status = pick(rng, statuses);
		return {
			slug: `${pick(rng, tokens)}-${idx}`,
			file: isThesis ? "tez.json" : `run-${idx}.state.json`,
			kind: isThesis ? "thesis" : "run",
			workflow: isThesis ? "tez" : "arastir",
			mode: rng() < 0.5 ? "sistemli" : null,
			status,
			stage: pick(rng, stages),
			next: pick(rng, stages),
			activeAttempt: randInt(rng, 1, 4),
			revision: randInt(rng, 0, 5),
			completed: stages.slice(0, randInt(rng, 0, 3)),
			published: status === "published" ? { digest: "sha256:0123456789abcdef0123", files: ["a.md"] } : null,
			pendingPublication: rng() < 0.2,
			statePath: `outputs/.plans/run-${idx}.state.json`,
			channelSummary: rng() < 0.6 ? { channels: ["openalex"], topicChannels: ["openalex"], web: true, receipts: idx } : null,
			consistency: rng() < 0.7 ? { ok: true, problems: [] } : { ok: false, problems: [`sorun-${idx}`] },
			...(isThesis ? { thesisTitle: `Başlık ${pick(rng, tokens)} ${idx}`, thesisChapterCount: randInt(rng, 1, 6), thesisAssembled: rng() < 0.5 } : {}),
			corrupt: rng() < 0.1,
		};
	});
}

function inspectorMatches(item: ResearchRunInspectorItem, mode: string, query: string): boolean {
	if (mode === "thesis" && item.kind !== "thesis") return false;
	if (mode === "completed" && !(item.status === "completed" || item.status === "published" || Boolean(item.published))) return false;
	if (mode === "problem" && !(item.corrupt || item.status === "blocked" || item.status === "failed" || (item.consistency && !item.consistency.ok))) return false;
	if (mode === "active" && (item.status === "completed" || item.status === "published" || Boolean(item.published))) return false;
	const q = query.trim().toLowerCase();
	if (!q) return true;
	return `${item.slug} ${item.workflow} ${item.mode ?? ""} ${item.status} ${item.thesisTitle ?? ""}`.toLowerCase().includes(q);
}

function labelMatchesTruncated(plainRow: string, label: string, availCols: number): boolean {
	const probeLen = Math.max(1, Math.min(4, label.length, availCols - 2));
	return plainRow.includes(label.slice(0, probeLen));
}

test("fuzz: overlay-picker single & multi (500 action sequences, items 0..25, width 1..180)", () => {
	const seed = 0x10a101;
	const rng = mulberry32(seed);
	const actions = ["up", "down", "pageUp", "pageDown", "home", "end", "space", "filter", "enter"] as const;
	const filterChars = ["a", "r", "i", "İ", "ı", "t", "0", "1", "z", "backspace", "ctrlU"];

	for (let iter = 0; iter < 500; iter += 1) {
		const multi = rng() < 0.5;
		const items = makeOverlayItems(rng, randInt(rng, 0, 25));
		const width = randInt(rng, 1, 180);
		let confirmed: string | string[] | undefined = "UNSET";
		const picker = multi
			? createOverlayMultiPickerComponent({ title: "Seçici", items }, makeTui(randInt(rng, 10, 48)), makeTheme(), makeKeys(), (r) => { confirmed = r; })
			: createOverlayPickerComponent({ title: "Seçici", items }, makeTui(randInt(rng, 10, 48)), makeTheme(), makeKeys(), (r) => { confirmed = r; });

		let query = "";
		let cursor = 0;
		const selected = new Set<string>();
		const trace: string[] = [];

		const check = () => {
			const ordered = groupOverlayItems(items, query);
			if (ordered.length === 0) assert.equal(cursor, 0, failCtx("overlay-cursor-empty", seed, iter, { cursor, trace }));
			else assert.ok(cursor >= 0 && cursor < ordered.length, failCtx("overlay-cursor-range", seed, iter, { cursor, len: ordered.length, trace }));
			const lines = picker.render(width);
			assert.ok(lines.length > 0, failCtx("overlay-render-empty", seed, iter, { width, trace }));
			const safeW = Math.max(12, Math.floor(width));
			for (const line of lines) {
				const clean = stripMarkers(line);
				assert.ok(visibleWidth(clean) <= safeW, failCtx("overlay-width", seed, iter, { width, got: visibleWidth(clean), clean, trace }));
				assert.ok(!/· 0-\d+\//.test(clean) && !/· -\d+/.test(clean), failCtx("overlay-negative-index", seed, iter, { clean, trace }));
			}
			const highlights = lines.filter((l) => l.includes(SEL_OPEN) || stripMarkers(l).includes("❯ "));
			if (ordered.length === 0) {
				assert.equal(highlights.length, 0, failCtx("overlay-empty-highlight", seed, iter, { highlights, trace }));
			} else {
				assert.equal(highlights.length, 1, failCtx("overlay-highlight-count", seed, iter, { width, cursor, len: ordered.length, highlights, trace }));
				const plainRow = stripMarkers(highlights[0]!);
				const availCols = Math.max(0, safeW - 4 - (multi ? 6 : 2));
				const expectedLabel = ordered[cursor]!.label;
				if (availCols >= 3) {
					assert.ok(labelMatchesTruncated(plainRow, expectedLabel, availCols), failCtx("overlay-highlight-mismatch", seed, iter, { width, cursor, expectedLabel, plainRow, trace }));
				}
			}
		};

		check();
		for (let step = 0; step < randInt(rng, 1, 18); step += 1) {
			const action = pick(rng, actions);
			const ordered = groupOverlayItems(items, query);
			trace.push(action);
			if (action === "up") { cursor = ordered.length === 0 ? 0 : (cursor - 1 + ordered.length) % ordered.length; picker.handleInput!(KEY_SEQ.up!); }
			else if (action === "down") { cursor = ordered.length === 0 ? 0 : (cursor + 1) % ordered.length; picker.handleInput!(KEY_SEQ.down!); }
			else if (action === "pageUp") { cursor = ordered.length === 0 ? 0 : (((cursor - 5) % ordered.length) + ordered.length) % ordered.length; picker.handleInput!(KEY_SEQ.pageUp!); }
			else if (action === "pageDown") { cursor = ordered.length === 0 ? 0 : (((cursor + 5) % ordered.length) + ordered.length) % ordered.length; picker.handleInput!(KEY_SEQ.pageDown!); }
			else if (action === "home") { if (ordered.length > 0) cursor = 0; picker.handleInput!(KEY_SEQ.home!); }
			else if (action === "end") { if (ordered.length > 0) cursor = ordered.length - 1; picker.handleInput!(KEY_SEQ.end!); }
			else if (action === "space") {
				if (multi) {
					const cur = ordered[cursor];
					if (cur) { if (selected.has(cur.value)) selected.delete(cur.value); else selected.add(cur.value); }
				} else {
					query += " ";
					const n = groupOverlayItems(items, query).length;
					cursor = n === 0 ? 0 : Math.min(cursor, n - 1);
				}
				picker.handleInput!(KEY_SEQ.space!);
			} else if (action === "filter") {
				const ch = pick(rng, filterChars);
				if (ch === "ctrlU") { query = ""; picker.handleInput!(KEY_SEQ.ctrlU!); }
				else if (ch === "backspace") { query = query.slice(0, -1); picker.handleInput!(KEY_SEQ.backspace!); }
				else { query += ch; picker.handleInput!(ch); }
				const n = groupOverlayItems(items, query).length;
				cursor = n === 0 ? 0 : Math.min(cursor, n - 1);
			} else {
				confirmed = "UNSET";
				picker.handleInput!(KEY_SEQ.enter!);
				if (multi) assert.deepEqual(confirmed, items.filter((it) => selected.has(it.value)).map((it) => it.value), failCtx("overlay-multi-enter", seed, iter, { confirmed, trace }));
				else assert.equal(confirmed, ordered[cursor]?.value, failCtx("overlay-single-enter", seed, iter, { confirmed, expected: ordered[cursor]?.value, trace }));
			}
			check();
		}
	}
});

test("fuzz: research-inspector (500 action sequences, items 0..25, width 1..180)", () => {
	const seed = 0x10b202;
	const rng = mulberry32(seed);
	const actions = ["up", "down", "pageUp", "pageDown", "home", "end", "space", "filter", "enter"] as const;
	const modes = ["all", "active", "completed", "problem", "thesis"] as const;
	const searchTokens = ["a", "r", "t", "0", "1", "z", " "];

	for (let iter = 0; iter < 500; iter += 1) {
		const width = randInt(rng, 1, 180);
		const allItems = makeInspectorItems(rng, randInt(rng, 0, 25));
		let confirmed: string | undefined = "UNSET";
		const inspector = createResearchInspectorComponent(allItems, makeTui(randInt(rng, 12, 48)), makeTheme(), makeKeys(), (slug) => { confirmed = slug; });
		let modeIdx = 0;
		let searchMode = false;
		let query = "";
		let cursor = 0;
		const trace: string[] = [];
		const currentItems = () => allItems.filter((it) => inspectorMatches(it, modes[modeIdx]!, query));

		const check = () => {
			const filtered = currentItems();
			if (filtered.length === 0) assert.equal(cursor, 0, failCtx("inspector-cursor-empty", seed, iter, { cursor, trace }));
			else assert.ok(cursor >= 0 && cursor < filtered.length, failCtx("inspector-cursor-range", seed, iter, { cursor, len: filtered.length, trace }));
			const lines = inspector.render(width);
			assert.ok(lines.length > 0, failCtx("inspector-render-empty", seed, iter, { width, trace }));
			const safeW = Math.max(12, Math.floor(width));
			for (const line of lines) assert.ok(visibleWidth(stripMarkers(line)) <= safeW, failCtx("inspector-width", seed, iter, { width, trace }));
			const highlights = lines.filter((l) => l.includes(SEL_OPEN) || stripMarkers(l).includes("❯ "));
			if (filtered.length === 0) assert.equal(highlights.length, 0, failCtx("inspector-empty-highlight", seed, iter, { highlights, trace }));
			else {
				assert.equal(highlights.length, 1, failCtx("inspector-highlight-count", seed, iter, { width, cursor, len: filtered.length, trace }));
				const expected = filtered[cursor]!;
				const label = expected.kind === "thesis" ? `tez:${expected.slug}` : expected.slug;
				const plainRow = stripMarkers(highlights[0]!);
				const availCols = Math.max(0, safeW - 4 - 6);
				if (availCols >= 3) {
					assert.ok(labelMatchesTruncated(plainRow, label, availCols), failCtx("inspector-highlight-mismatch", seed, iter, { width, cursor, label, plainRow, trace }));
				}
			}
		};

		check();
		for (let step = 0; step < randInt(rng, 1, 18); step += 1) {
			const action = pick(rng, actions);
			const filtered = currentItems();
			trace.push(action);
			if (action === "up" && !searchMode) { cursor = filtered.length === 0 ? 0 : (cursor - 1 + filtered.length) % filtered.length; inspector.handleInput!(KEY_SEQ.up!); }
			else if (action === "down" && !searchMode) { cursor = filtered.length === 0 ? 0 : (cursor + 1) % filtered.length; inspector.handleInput!(KEY_SEQ.down!); }
			else if (action === "pageUp" && !searchMode) { cursor = filtered.length === 0 ? 0 : (((cursor - 5) % filtered.length) + filtered.length) % filtered.length; inspector.handleInput!(KEY_SEQ.pageUp!); }
			else if (action === "pageDown" && !searchMode) { cursor = filtered.length === 0 ? 0 : (((cursor + 5) % filtered.length) + filtered.length) % filtered.length; inspector.handleInput!(KEY_SEQ.pageDown!); }
			else if (action === "home" && !searchMode) inspector.handleInput!(KEY_SEQ.home!);
			else if (action === "end" && !searchMode) inspector.handleInput!(KEY_SEQ.end!);
			else if (action === "space") {
				if (searchMode) { query += " "; const n = currentItems().length; cursor = n === 0 ? 0 : Math.min(cursor, n - 1); }
				inspector.handleInput!(KEY_SEQ.space!);
			} else if (action === "filter") {
				if (!searchMode && rng() < 0.5) { modeIdx = (modeIdx + 1) % modes.length; inspector.handleInput!("f"); }
				else if (!searchMode) { searchMode = true; inspector.handleInput!("/"); }
				else if (rng() < 0.3) { searchMode = false; query = ""; inspector.handleInput!(KEY_SEQ.escape!); }
				else { const ch = pick(rng, searchTokens); query += ch; inspector.handleInput!(ch); }
				const n = currentItems().length;
				cursor = n === 0 ? 0 : Math.min(cursor, n - 1);
			} else if (action === "enter") {
				if (searchMode) { searchMode = false; inspector.handleInput!(KEY_SEQ.enter!); }
				else { confirmed = "UNSET"; inspector.handleInput!(KEY_SEQ.enter!); assert.equal(confirmed, filtered[cursor]?.slug, failCtx("inspector-enter", seed, iter, { confirmed, trace })); }
			}
			check();
		}
	}
});

const fuzzLocalInputs = (seed: number, count: number): Array<{ kind: string; raw: string }> => {
	const rng = mulberry32(seed);
	const hosts = ["evil-host", "10.0.0.1", "fileserver.local", "sunucu"];
	const shares = ["share", "c$", "IPC$", "belgeler"];
	const exes = ["x.exe", "setup.msi", "run.bat", "evil.ps1", "cmd.cmd", "payload.scr", "macro.hta", "link.lnk"];
	const docs = ["rapor.md", "makale.pdf", "tez.docx", "özet-ğüşiöç.md", "İSTANBUL_ısparta.pdf"];
	const ctrl = ["\x00", "\x07", "\x1b", "\x1b]8;;https://evil\x07", "\n"];
	const schemes = ["javascript:alert(1)", "JAVASCRIPT:void(0)", "vbscript:msgbox(1)", "file:///C:/a.exe", "file://host/s/x.pdf", "data:text/html,<script>", "https://example.com/a.md"];
	return Array.from({ length: count }, (_, i) => {
		const b = i % 6;
		if (b === 0) return { kind: "unc", raw: `\\\\${pick(rng, hosts)}\\${pick(rng, shares)}\\${rng() < 0.7 ? pick(rng, exes) : pick(rng, docs)}` };
		if (b === 1) return { kind: "win-exe", raw: `${pick(rng, ["C", "D", "c"])}:\\dir\\${pick(rng, exes)}` };
		if (b === 2) return { kind: "tilde-exe", raw: `~/${pick(rng, ["bin/", "Downloads/", ""])}${pick(rng, exes)}` };
		if (b === 3) return { kind: "scheme", raw: pick(rng, schemes) };
		if (b === 4) return { kind: "ctrl", raw: `outputs/a${pick(rng, ctrl)}b.md` };
		return { kind: "valid-doc", raw: `${pick(rng, ["outputs/", "./notes/", "papers\\", "~/", ""])}${pick(rng, docs)}` };
	});
};

test("fuzz: local-links valid workspace docs & schemes (300 inputs)", () => {
	const seed = 0x20a303;
	const cwd = process.cwd();
	for (const [i, s] of fuzzLocalInputs(seed, 300).entries()) {
		const got = resolveLocalFilePath(s.raw, cwd);
		if (s.kind === "scheme") assert.equal(got, undefined, failCtx("local-links-scheme", seed, i, s));
		else if (s.kind === "valid-doc") {
			assert.ok(got?.startsWith("file://"), failCtx("local-links-valid-doc", seed, i, { s, got }));
			assert.equal(rewriteLocalFileLinks(`[dosya](${s.raw})`, cwd), `[dosya](${got})`, failCtx("local-links-rewrite", seed, i, { s, got }));
		}
	}
});

test("fuzz: local-links blocks UNC file:// leaks", () => {
	const seed = 0x20b304;
	const samples = fuzzLocalInputs(seed, 300).filter((s) => s.kind === "unc");
	for (const [i, s] of samples.entries()) {
		const got = resolveLocalFilePath(s.raw, process.cwd());
		assert.equal(got, undefined, failCtx("local-links-unc-leak", seed, i, { input: s.raw, got }));
	}
});

test("fuzz: local-links gates non-document executable paths", () => {
	const seed = 0x20c305;
	const samples = fuzzLocalInputs(seed, 300).filter((s) => s.kind === "win-exe" || s.kind === "tilde-exe");
	for (const [i, s] of samples.entries()) {
		const got = resolveLocalFilePath(s.raw, process.cwd());
		assert.equal(got, undefined, failCtx("local-links-exe-link", seed, i, { input: s.raw, got }));
	}
});

test("fuzz: local-links rejects control characters in paths", () => {
	const seed = 0x20d306;
	const samples = fuzzLocalInputs(seed, 300).filter((s) => s.kind === "ctrl");
	for (const [i, s] of samples.entries()) {
		const got = resolveLocalFilePath(s.raw, process.cwd());
		assert.equal(got, undefined, failCtx("local-links-ctrl-char", seed, i, { input: s.raw, got }));
	}
});

function extractFenceSpans(markdown: string): Array<{ fence: string; body: string }> {
	const lines = markdown.split("\n");
	const spans: Array<{ fence: string; body: string }> = [];
	let open: { char: string; len: number; start: number } | null = null;
	for (let i = 0; i < lines.length; i += 1) {
		if (!open) {
			const m = /^ {0,3}(`{3,}|~{3,})/.exec(lines[i]!);
			if (m && (m[1]![0] !== "`" || !lines[i]!.slice(m[0].length).includes("`"))) {
				open = { char: m[1]![0]!, len: m[1]!.length, start: i };
			}
		} else {
			const c = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(lines[i]!);
			if (c && c[1]![0] === open.char && c[1]!.length >= open.len) {
				spans.push({ fence: open.char.repeat(open.len), body: lines.slice(open.start + 1, i).join("\n") });
				open = null;
			}
		}
	}
	assert.equal(open, null, `unclosed test fence: ${open?.char}`);
	return spans;
}

function makeMarkdownSnippet(rng: () => number, withDollar: boolean): string {
	const outer = pick(rng, ["```", "````", "`````", "~~~", "~~~~"]);
	const trLines = ["Türkçe özet: ğüşiöç İSTANBUL ısparta.", "Değerler ve | iç içe | boru | karakterleri | burada."];
	const inner = outer[0] === "`" ? (outer.length >= 4 ? pick(rng, ["```", "~~~"]) : "~~~") : "```";
	const emptyTable = ["| | |", "|---|---|", "| veri-1 | veri-2 |"];
	const body = [
		pick(rng, trLines),
		...(withDollar ? ["const expr = '$x^2 + y^2$';", "Tutar $$a+b=c$$ sabit."] : []),
		...(rng() < 0.7 ? [inner, ...emptyTable, inner] : emptyTable),
	];
	const prefix = rng() < 0.5 ? [pick(rng, trLines), ""] : [];
	const suffix = rng() < 0.6 ? ["", "|  |  |", "| --- | --- |", "| Başlık | Değer |"] : [];
	return [...prefix, `${outer}markdown`, ...body, outer, ...suffix].join("\n");
}

test("fuzz: markdown-polish preserves code fences & never corrupts blocks (250 snippets)", () => {
	const seed = 0x30a404;
	const rng = mulberry32(seed);
	for (let iter = 0; iter < 250; iter += 1) {
		const md = makeMarkdownSnippet(rng, false);
		const out = transformKatipMarkdown(md, { messageType: "assistant" } as never);
		const before = extractFenceSpans(md);
		const after = extractFenceSpans(out);
		assert.equal(after.length, before.length, failCtx("md-fence-count", seed, iter, { md, out }));
		for (let j = 0; j < before.length; j += 1) {
			assert.equal(after[j]!.body, before[j]!.body, failCtx("md-code-block-corrupted", seed, iter, { before: before[j]!.body, after: after[j]!.body, outer: before[j]!.fence }));
		}
	}
});

test("fuzz: markdown-polish renderMarkdownLatex leaves fenced code untouched (250 snippets)", () => {
	const seed = 0x30b405;
	const rng = mulberry32(seed);
	for (let iter = 0; iter < 250; iter += 1) {
		const md = makeMarkdownSnippet(rng, true);
		const out = renderMarkdownLatex(md);
		const before = extractFenceSpans(md);
		const after = extractFenceSpans(out);
		assert.equal(after.length, before.length, failCtx("latex-fence-count", seed, iter, { md, out }));
		for (let j = 0; j < before.length; j += 1) {
			assert.equal(after[j]!.body, before[j]!.body, failCtx("latex-code-corrupted", seed, iter, { before: before[j]!.body, after: after[j]!.body }));
		}
	}
});

test("fuzz: builtin-tool-renderers read offset/limit exact line ranges (250 args)", () => {
	const seed = 0x40a505;
	const rng = mulberry32(seed);
	const renderer = createBuiltinToolRenderer("read");
	for (let iter = 0; iter < 250; iter += 1) {
		const offset = rng() < 0.75 ? randInt(rng, 1, 500) : undefined;
		const limit = rng() < 0.75 ? randInt(rng, 1, 200) : undefined;
		if (offset === undefined && limit === undefined) continue;
		const args = { path: "outputs/rapor.md", ...(offset !== undefined ? { offset } : {}), ...(limit !== undefined ? { limit } : {}) };
		const rendered = renderer.renderCall!(args, makeTheme(), { isPartial: false, isError: false, outputPad: 0 } as never).render(120).join("\n");
		const start = offset ?? 1;
		const expectedRange = limit !== undefined ? `(${start}..${start + limit - 1})` : `(${start}..son)`;
		assert.ok(rendered.includes(expectedRange), failCtx("read-range", seed, iter, { args, expectedRange, rendered: rendered.trim() }));
	}
});

test("fuzz: builtin-tool-renderers shell output ignores spoofed exit codes in stdout (250 outputs)", () => {
	const seed = 0x40b506;
	const rng = mulberry32(seed);
	const renderer = createBuiltinToolRenderer("bash");
	for (let iter = 0; iter < 250; iter += 1) {
		const realCode = pick(rng, [0, 1, 2, 127]);
		const fakeCode = realCode === 0 ? pick(rng, [1, 42, 99]) : 0;
		const stdout = [`info: exit code: ${fakeCode}`, `stdout line ${iter}`, `exit code: ${realCode}`].join("\n");
		const rendered = renderer.renderResult!(
			{ content: [{ type: "text", text: stdout }] } as never,
			{ expanded: false, isPartial: false } as never,
			makeTheme(),
			{ isError: false, outputPad: 0 } as never,
		).render(120).join("\n");
		if (realCode === 0) assert.ok(rendered.includes("✓ tamam"), failCtx("bash-exit-spoof-false-err", seed, iter, { realCode, fakeCode, rendered: rendered.trim() }));
		else assert.ok(rendered.includes(`✗ çıkış ${realCode}`), failCtx("bash-exit-spoof-false-ok", seed, iter, { realCode, fakeCode, rendered: rendered.trim() }));
	}
});

test("fuzz: builtin-tool-renderers grep preserves Windows drive letters & file counts (250 outputs)", () => {
	const seed = 0x40c507;
	const rng = mulberry32(seed);
	const renderer = createBuiltinToolRenderer("grep");
	for (let iter = 0; iter < 250; iter += 1) {
		const drive = pick(rng, ["C", "D"]);
		const fileCount = randInt(rng, 2, 5);
		const lines = Array.from({ length: fileCount }, (_, f) => `${drive}:\\dir\\file-${f}.ts:${randInt(rng, 1, 500)}:const x = ${iter};`);
		const rendered = renderer.renderResult!(
			{ content: [{ type: "text", text: lines.join("\n") }] } as never,
			{ expanded: false, isPartial: false } as never,
			makeTheme(),
			{ isError: false, outputPad: 0 } as never,
		).render(160).join("\n");
		assert.ok(rendered.includes(`(${fileCount} dosya)`), failCtx("grep-win-drive-count", seed, iter, { lines, expectedCount: fileCount, rendered: rendered.trim() }));
	}
});

async function runHeaderPathCase(seed: number, kind: number): Promise<void> {
	const rng = mulberry32(seed);
	const origUp = process.env.USERPROFILE;
	const origHome = process.env.HOME;
	const origNoAnim = process.env.KATIP_NO_ANIM;
	process.env.KATIP_NO_ANIM = "1";
	const pi = { on: () => {}, getCommands: () => [], getAllTools: () => [] } as unknown as ExtensionAPI;
	try {
		for (let iter = 0; iter < 50; iter += 1) {
			const name = pick(rng, ["alice", "bob", "ayse", "ozi"]);
			const [home, cwd, expected] = kind === 0
				? [`/home/${name}`, `/home/${name}2/proj-${iter}`, `/home/${name}2/proj-${iter}`]
				: kind === 1
					? [`/home/${name}/`, `/home/${name}/proj-${iter}`, `~/proj-${iter}`]
					: kind === 2
						? [`C:\\Users\\${name}`, `c:\\users\\${name}\\proj-${iter}`, `~\\proj-${iter}`]
						: [`C:\\Users\\${name}`, `C:\\Users\\${name}2\\proj-${iter}`, `C:\\Users\\${name}2\\proj-${iter}`];
			process.env.USERPROFILE = home;
			process.env.HOME = home;
			let factory: ((tui: TUI, theme: Theme) => { render: (w: number) => string[] }) | undefined;
			const ctx = {
				hasUI: true, cwd, model: { provider: "openai", id: "gpt-5" },
				sessionManager: { getBranch: () => [], getSessionName: () => "t", getSessionId: () => "s" },
				ui: { setHeader: (fn: typeof factory) => { factory = fn; } },
			} as unknown as ExtensionContext;
			await installKatipHeader(pi, ctx, {});
			const dirLine = factory!(makeTui(20), makeTheme()).render(200).find((l) => l.includes("KATIP v")) ?? "";
			assert.ok(dirLine.includes(`· ${expected}`), failCtx(`header-case-${kind}`, seed, iter, { home, cwd, expected, dirLine: dirLine.trim() }));
		}
	} finally {
		if (origUp === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = origUp;
		if (origHome === undefined) delete process.env.HOME; else process.env.HOME = origHome;
		if (origNoAnim === undefined) delete process.env.KATIP_NO_ANIM; else process.env.KATIP_NO_ANIM = origNoAnim;
	}
}

test("fuzz: header formatHeaderPath rejects /home/alice prefix match on /home/alice2", () => runHeaderPathCase(0x50a601, 0));
test("fuzz: header formatHeaderPath preserves separator for trailing slash home", () => runHeaderPathCase(0x50a602, 1));
test("fuzz: header formatHeaderPath handles Windows drive/folder casing", () => runHeaderPathCase(0x50a603, 2));
test("fuzz: header formatHeaderPath rejects C:\\Users\\alice prefix on alice2", () => runHeaderPathCase(0x50a604, 3));

function buildEnvSample(rng: () => number, allowSpaceAfterEq: boolean): { source: string; updates: Record<string, string> } {
	const eol = rng() < 0.5 ? "\r\n" : "\n";
	const keys = ["KEY_A", "KEY_B", "KEY_C", "KEY_D"];
	const trVals = ["Istanbul-İı", "değer=1=2", "şğüöç", "a b c", "tok=abc=="];
	const lines: string[] = [rng() < 0.3 ? "\uFEFF# Türkçe yorum: KEY_A=sahte" : "# yorum satırı"];
	for (const k of keys) {
		const mode = randInt(rng, 0, 4);
		if (mode === 0) lines.push(`${k}=${pick(rng, trVals)}`);
		else if (mode === 1) lines.push(`${k}=${allowSpaceAfterEq ? " " : ""}"${pick(rng, trVals)}"`);
		else if (mode === 2) lines.push(`${k}=${allowSpaceAfterEq ? " " : ""}'line1${eol}INNER_${k}=val${eol}line2'`);
		else if (mode === 3) lines.push(`export ${k}=${pick(rng, trVals)} # inline`);
	}
	const updates: Record<string, string> = { [pick(rng, keys)]: pick(rng, ["yeni-İı", "a=b=c", "güncel değer", "hash#val", "plain123"]) };
	if (rng() < 0.25) updates.NEW_KEY = pick(rng, ["ek=1", "türkçe-şğü"]);
	return { source: `${lines.join(eol)}${eol}`, updates };
}

test("fuzz: env-file parse/update roundtrip preserves untouched keys & blocks key injection (250 files)", () => {
	const seed = 0x60a707;
	const rng = mulberry32(seed);
	const stripBom = (s: string) => (s.startsWith("\uFEFF") ? s.slice(1) : s);
	for (let iter = 0; iter < 250; iter += 1) {
		const { source, updates } = buildEnvSample(rng, false);
		const before = parseEnv(stripBom(source)) as Record<string, string>;
		const afterText = updateEnvText(source, updates);
		const after = parseEnv(stripBom(afterText)) as Record<string, string>;
		if (source.startsWith("\uFEFF")) assert.ok(afterText.startsWith("\uFEFF"), failCtx("env-bom", seed, iter, { source }));
		for (const [k, v] of Object.entries(updates)) assert.equal(after[k], v, failCtx("env-updated-mismatch", seed, iter, { k, v, got: after[k] }));
		for (const [k, v] of Object.entries(before)) {
			if (!Object.hasOwn(updates, k)) assert.equal(after[k], v, failCtx("env-untouched-lost", seed, iter, { k, expected: v, got: after[k] }));
		}
		const allowed = new Set([...Object.keys(before), ...Object.keys(updates)]);
		for (const k of Object.keys(after)) assert.ok(allowed.has(k), failCtx("env-key-injected", seed, iter, { injectedKey: k, source, afterText }));
	}
	assert.throws(() => updateEnvText("KEEP=1\n", { "BAD\nINJ": "x" }));
	assert.throws(() => updateEnvText("KEEP=1\n", { GOOD: "a\nINJ=1" }));
});

test("fuzz: env-file space-after-equals multiline quoted value blocks inner key rewrite & injection", () => {
	const seed = 0x60b708;
	const rng = mulberry32(seed);
	const stripBom = (s: string) => (s.startsWith("\uFEFF") ? s.slice(1) : s);
	for (let iter = 0; iter < 50; iter += 1) {
		const { source } = buildEnvSample(rng, true);
		const before = parseEnv(stripBom(source)) as Record<string, string>;
		let afterText: string;
		try { afterText = updateEnvText(source, { KEY_A: "updated-val" }); } catch { continue; }
		const after = parseEnv(stripBom(afterText)) as Record<string, string>;
		const allowed = new Set([...Object.keys(before), "KEY_A"]);
		for (const k of Object.keys(after)) assert.ok(allowed.has(k), failCtx("env-space-eq-injection", seed, iter, { injectedKey: k, source, afterText }));
		for (const [k, v] of Object.entries(before)) {
			if (k !== "KEY_A") assert.equal(after[k], v, failCtx("env-space-eq-corrupt", seed, iter, { k, expected: v, got: after[k] }));
		}
	}
});

type ModelRec = { provider: string; id: string };
const cmpModels = (a: ModelRec, b: ModelRec): number => {
	const aSpec = `${a.provider}/${a.id}`;
	const bSpec = `${b.provider}/${b.id}`;
	if (aSpec === bSpec) return 0;
	return buildModelStatusSnapshotFromRecords([], [a, b], undefined).availableModels[0] === aSpec ? -1 : 1;
};

const MODEL_POOL: readonly ModelRec[] = [
	{ provider: "anthropic", id: "claude-opus-4-1" },
	{ provider: "anthropic", id: "claude-opus-4-5-20251101" },
	{ provider: "anthropic", id: "claude-opus-4-5-20251201" },
	{ provider: "anthropic", id: "claude-sonnet-4-0" },
	{ provider: "openai", id: "gpt-4-terra" },
	{ provider: "openai", id: "gpt-5" },
	{ provider: "openai", id: "gpt-5-luna" },
	{ provider: "openai", id: "gpt-4.1" },
	{ provider: "opencode", id: "claude-opus-4.5" },
	{ provider: "opencode", id: "claude-opus-4-1" },
	{ provider: "google", id: "gemini-2.5-flash" },
	{ provider: "google", id: "gemini-2.0-flash" },
];

test("fuzz: model catalog comparator strict weak ordering (antisymmetry & transitivity, all pool triples)", () => {
	const seed = 0x70a808;
	for (let i = 0; i < MODEL_POOL.length; i += 1) {
		for (let j = 0; j < MODEL_POOL.length; j += 1) {
			const a = MODEL_POOL[i]!;
			const b = MODEL_POOL[j]!;
			const ab = cmpModels(a, b);
			const ba = cmpModels(b, a);
			if (ab === 0) assert.equal(ba, 0, failCtx("catalog-antisymmetry-zero", seed, i * 100 + j, { a, b, ab, ba }));
			else assert.equal(ab, -ba, failCtx("catalog-antisymmetry", seed, i * 100 + j, { a, b, ab, ba }));
			for (let k = 0; k < MODEL_POOL.length; k += 1) {
				const c = MODEL_POOL[k]!;
				const bc = cmpModels(b, c);
				const ac = cmpModels(a, c);
				if (ab < 0 && bc < 0) assert.ok(ac < 0, failCtx("catalog-transitivity", seed, i * 10000 + j * 100 + k, { a, b, c, ab, bc, ac }));
			}
		}
	}
});

test("fuzz: model catalog newer major/minor versions rank above older (200 pairs)", () => {
	const seed = 0x70b809;
	const rng = mulberry32(seed);
	const pairs: Array<[ModelRec, ModelRec]> = [
		[{ provider: "openai", id: "gpt-5" }, { provider: "openai", id: "gpt-4.1" }],
		[{ provider: "anthropic", id: "claude-opus-4-5-20251101" }, { provider: "anthropic", id: "claude-opus-4-1" }],
		[{ provider: "google", id: "gemini-2.5-flash" }, { provider: "google", id: "gemini-2.0-flash" }],
	];
	for (let iter = 0; iter < 200; iter += 1) {
		const [newer, older] = pick(rng, pairs);
		assert.equal(cmpModels(newer, older), -1, failCtx("catalog-version-order", seed, iter, { newer, older, got: cmpModels(newer, older) }));
	}
});

test("fuzz: model catalog GPT standard terra tier ranks ahead of unsuffixed and sol tiers", () => {
	assert.equal(cmpModels({ provider: "openai", id: "gpt-4-terra" }, { provider: "openai", id: "gpt-5" }), -1);
	assert.equal(cmpModels({ provider: "openai", id: "gpt-5.6-terra" }, { provider: "openai", id: "gpt-6-sol" }), -1);
});

test("fuzz: model catalog claude-opus-4-5-20251101 ranks above claude-opus-4-1", () => {
	const newer: ModelRec = { provider: "anthropic", id: "claude-opus-4-5-20251101" };
	const older: ModelRec = { provider: "anthropic", id: "claude-opus-4-1" };
	assert.equal(cmpModels(newer, older), -1, failCtx("catalog-claude-minor", 0x70b811, 0, { newer, older, got: cmpModels(newer, older) }));
});

test("fuzz: model catalog newer dated Claude snapshot ranks above older snapshot", () => {
	const newer: ModelRec = { provider: "anthropic", id: "claude-opus-4-5-20251201" };
	const older: ModelRec = { provider: "anthropic", id: "claude-opus-4-5-20251101" };
	assert.equal(cmpModels(newer, older), -1, failCtx("catalog-date-order", 0x70c810, 0, { newer, older, got: cmpModels(newer, older) }));
});

test("fuzz: docx profiles Turkish İ/ı normalization & determinism (200 inputs)", () => {
	const seed = 0x80a909;
	const rng = mulberry32(seed);
	const inputs = [
		...BUILTIN_DOCX_PROFILE_IDS, "YÖK_VARSAYILAN", "yok varsayılan", "İTÜ", "itü", "ODTÜ",
		"KAEÜ", "kaeü-sbe", "Ahi Evran", "kırşehir", "HACETTEPE", "", "   ", "unknown-profile",
		"../../package.json", "C:\\outside\\bad.yaml", "İıŞşĞğÖöÜüÇç", "yok-varsayılan",
	];
	for (let iter = 0; iter < 200; iter += 1) {
		const profile = pick(rng, inputs);
		const run = () => {
			try {
				const loaded = loadDocxProfile({ appRoot: APP_ROOT, workspace: APP_ROOT, profile });
				const twips = profileToTwips(loaded);
				assert.ok(Number.isFinite(twips.portraitUsableWidthTwip) && twips.portraitUsableWidthTwip > 0);
				return { ok: true as const, id: loaded.id, twips };
			} catch (err) {
				return { ok: false as const, msg: err instanceof Error ? err.message : String(err) };
			}
		};
		const first = run();
		assert.deepEqual(first, run(), failCtx("profiles-nondeterministic", seed, iter, { profile }));
		if (profile === "İTÜ" || profile === "itü") assert.equal(first.ok && first.id, "itu", failCtx("profiles-tr-itu", seed, iter, { profile, first }));
		if (profile === "KAEÜ" || profile === "kırşehir") assert.equal(first.ok && first.id, "kaeu", failCtx("profiles-tr-kaeu", seed, iter, { profile, first }));
		if (profile === "../../package.json" || profile === "C:\\outside\\bad.yaml") assert.equal(first.ok, false, failCtx("profiles-escape", seed, iter, { profile, first }));
	}
});

test("fuzz: cli-args deterministic parsing, unknown flags, --, Turkish & empty strings (200 inputs)", () => {
	const seed = 0x80b910;
	const rng = mulberry32(seed);
	const tokens = [
		"--cwd", "proje", "--cwd=alt", "--continue", "-c", "--help", "-h", "--version",
		"--no-anim", "--mode", "json", "--", "", "--setup", "--json", "--bilinmeyen",
		"--İ", "--ı", "arastirma", "durum", "docx", "tez", "başlat", "İSTANBUL", "ısparta", "-",
	];
	for (let iter = 0; iter < 200; iter += 1) {
		const argv = Array.from({ length: randInt(rng, 0, 8) }, () => pick(rng, tokens));
		const runParse = () => {
			try {
				const parsed = parseKatipArgs(argv);
				return { ok: true as const, parsed, fin: resolveFiniteResearchCommand(parsed) };
			} catch (err) {
				return { ok: false as const, msg: err instanceof Error ? err.message : String(err) };
			}
		};
		assert.deepEqual(runParse(), runParse(), failCtx("cli-parse-nondeterministic", seed, iter, { argv }));
		assert.deepEqual(resolveSubcommandPassthroughArgs(argv), resolveSubcommandPassthroughArgs(argv), failCtx("cli-pass-nondeterministic", seed, iter, { argv }));
	}
});

test("fuzz: cli-args resolveSubcommandPassthroughArgs respects -- terminator", () => {
	const res = resolveSubcommandPassthroughArgs(["docx", "sub", "--", "--cwd", "not-a-cwd"]);
	assert.deepEqual(res, { command: "docx", subcommand: "sub", args: ["--", "--cwd", "not-a-cwd"], cwd: undefined }, failCtx("cli-pass-double-dash", 1, 0, res));
});
