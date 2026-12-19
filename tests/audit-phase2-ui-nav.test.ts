import assert from "node:assert/strict";
import test from "node:test";

import {
	createOverlayMultiPickerComponent,
	createOverlayPickerComponent,
	wrapSelectionIndex,
	type OverlayPickerItem,
} from "../extensions/research-tools/ui/overlay-picker.js";
import {
	createResearchInspectorComponent,
	type ResearchRunInspectorItem,
} from "../extensions/research-tools/ui/research-inspector.js";

const LENGTHS = [0, 1, 2, 3, 4, 5, 10] as const;
const DELTAS = [-100, -10, -5, -1, 0, 1, 5, 10, 100] as const;

const KEYS = {
	up: "\x1b[A",
	down: "\x1b[B",
	pageUp: "\x1b[5~",
	pageDown: "\x1b[6~",
	home: "\x1b[H",
	end: "\x1b[F",
	enter: "\r",
	space: " ",
	slash: "/",
	ctrlU: "\x15",
} as const;

const mockTheme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as never;

const mockTui = {
	requestRender: () => undefined,
	terminal: { rows: 32, columns: 100 },
} as never;

const mockKeybindings = {
	matches: () => false,
} as never;

function makePickerItems(count: number): OverlayPickerItem<string>[] {
	return Array.from({ length: count }, (_, i) => ({
		value: `item-${i}`,
		label: `Item ${i}`,
		description: `Desc ${i}`,
		category: "Cat",
	}));
}

function makeInspectorItems(count: number): ResearchRunInspectorItem[] {
	return Array.from({ length: count }, (_, i) => ({
		slug: `run-${i}`,
		file: `run-${i}.state.json`,
		kind: "run",
		workflow: "literatur",
		mode: "fast",
		status: i % 2 === 0 ? "running" : "completed",
		stage: "evidence",
		next: "draft",
		activeAttempt: 1,
		revision: 0,
		completed: [],
		published: null,
		pendingPublication: false,
		statePath: `outputs/.plans/run-${i}.state.json`,
		channelSummary: null,
		consistency: { ok: true, problems: [] },
	}));
}

function findHighlightedLine(lines: readonly string[]): string | undefined {
	return lines.find((line) => line.includes("❯ "));
}

test("wrapSelectionIndex handles all tested lengths and deltas via Euclidean modulo", () => {
	for (const len of LENGTHS) {
		const cursors = len === 0 ? [0, -2, 5] : [...Array.from({ length: len }, (_, i) => i), -2, len + 3];
		for (const cursor of cursors) {
			for (const delta of DELTAS) {
				const idx = wrapSelectionIndex(cursor, delta, len);
				assert.ok(Number.isInteger(idx), `non-integer idx for len=${len}, cursor=${cursor}, delta=${delta}`);
				if (len === 0) {
					assert.ok(Object.is(idx, 0), `expected +0 for len=0, got ${String(idx)}`);
				} else {
					assert.ok(idx >= 0 && idx < len, `out of range idx=${idx} for len=${len}, cursor=${cursor}, delta=${delta}`);
					const mod = (cursor + delta) % len;
					const expected = mod < 0 ? mod + len : mod || 0;
					assert.ok(Object.is(idx, expected), `len=${len}, cursor=${cursor}, delta=${delta}: got ${String(idx)}, expected ${String(expected)}`);
				}
			}
		}
	}
	assert.ok(Object.is(wrapSelectionIndex(2, -5, -3), 0));
});

test("overlay-picker wraps PageUp/PageDown/arrows cleanly across lengths 0..10 and supports Space/Enter after PageUp on len=3", () => {
	for (const len of LENGTHS) {
		const items = makePickerItems(len);
		for (const delta of DELTAS) {
			let selected: string | undefined = "sentinel";
			const picker = createOverlayPickerComponent(
				{ title: "Picker", items },
				mockTui,
				mockTheme,
				mockKeybindings,
				(value) => { selected = value; },
			);

			const steps = Math.abs(delta);
			const key = delta < 0 ? (steps % 5 === 0 ? KEYS.pageUp : KEYS.up) : (steps % 5 === 0 ? KEYS.pageDown : KEYS.down);
			const presses = steps % 5 === 0 ? steps / 5 : steps;
			for (let i = 0; i < presses; i += 1) picker.handleInput!(key);

			const rendered = picker.render(80);
			const highlighted = findHighlightedLine(rendered);
			picker.handleInput!(KEYS.enter);

			if (len === 0) {
				assert.equal(highlighted, undefined);
				assert.equal(selected, undefined);
			} else {
				const expectedIdx = wrapSelectionIndex(0, delta, len);
				assert.ok(highlighted?.includes(`Item ${expectedIdx}`), `len=${len} delta=${delta}: ${highlighted}`);
				assert.equal(selected, `item-${expectedIdx}`, `len=${len} delta=${delta}`);
			}
		}
	}

	// Multi-select: len=3, PageUp from 0 wraps to index 1, highlight + Space + Enter work.
	let multiSelected: string[] | undefined;
	const multi = createOverlayMultiPickerComponent(
		{ title: "Multi", items: makePickerItems(3) },
		mockTui,
		mockTheme,
		mockKeybindings,
		(values) => { multiSelected = values; },
	);
	multi.handleInput!(KEYS.pageUp);
	const multiHighlighted = findHighlightedLine(multi.render(80));
	assert.ok(multiHighlighted?.includes("Item 1"), multiHighlighted);
	multi.handleInput!(KEYS.space);
	assert.ok(findHighlightedLine(multi.render(80))?.includes("[✓]"));
	multi.handleInput!(KEYS.enter);
	assert.deepEqual(multiSelected, ["item-1"]);

	// Home/End and filtered-list shrink clamping (5 -> 1 -> 0).
	let shrunkSelected: string | undefined = "sentinel";
	const shrinkPicker = createOverlayPickerComponent(
		{ title: "Shrink", items: makePickerItems(5) },
		mockTui,
		mockTheme,
		mockKeybindings,
		(value) => { shrunkSelected = value; },
	);
	shrinkPicker.handleInput!(KEYS.end);
	assert.ok(findHighlightedLine(shrinkPicker.render(80))?.includes("Item 4"));
	shrinkPicker.handleInput!(KEYS.home);
	assert.ok(findHighlightedLine(shrinkPicker.render(80))?.includes("Item 0"));
	shrinkPicker.handleInput!(KEYS.end);
	for (const ch of "item 1") shrinkPicker.handleInput!(ch);
	shrinkPicker.handleInput!(KEYS.pageUp);
	assert.ok(findHighlightedLine(shrinkPicker.render(80))?.includes("Item 1"));
	shrinkPicker.handleInput!(KEYS.enter);
	assert.equal(shrunkSelected, "item-1");

	shrinkPicker.handleInput!(KEYS.ctrlU);
	for (const ch of "zzz") shrinkPicker.handleInput!(ch);
	shrinkPicker.handleInput!(KEYS.pageUp);
	shrinkPicker.handleInput!(KEYS.pageDown);
	shrinkPicker.handleInput!(KEYS.end);
	shrinkPicker.handleInput!(KEYS.home);
	shrinkPicker.handleInput!(KEYS.enter);
	assert.equal(shrunkSelected, undefined);
});

test("research-inspector wraps PageUp/PageDown/arrows cleanly across lengths 0..10 and clamps after filter shrink", () => {
	for (const len of LENGTHS) {
		const items = makeInspectorItems(len);
		for (const delta of DELTAS) {
			let selected: string | undefined = "sentinel";
			const inspector = createResearchInspectorComponent(
				items,
				mockTui,
				mockTheme,
				mockKeybindings,
				(slug) => { selected = slug; },
			);

			const steps = Math.abs(delta);
			const key = delta < 0 ? (steps % 5 === 0 ? KEYS.pageUp : KEYS.up) : (steps % 5 === 0 ? KEYS.pageDown : KEYS.down);
			const presses = steps % 5 === 0 ? steps / 5 : steps;
			for (let i = 0; i < presses; i += 1) inspector.handleInput!(key);

			const rendered = inspector.render(100);
			const highlighted = findHighlightedLine(rendered);
			inspector.handleInput!(KEYS.enter);

			if (len === 0) {
				assert.equal(highlighted, undefined);
				assert.equal(selected, undefined);
			} else {
				const expectedIdx = wrapSelectionIndex(0, delta, len);
				assert.ok(highlighted?.includes(`run-${expectedIdx}`), `len=${len} delta=${delta}: ${highlighted}`);
				assert.equal(selected, `run-${expectedIdx}`, `len=${len} delta=${delta}`);
			}
		}
	}

	// Explicit len=3 PageUp -> Enter check + search shrink to 2 items and 0 items.
	let selectedSlug: string | undefined = "sentinel";
	const inspector = createResearchInspectorComponent(
		makeInspectorItems(3),
		mockTui,
		mockTheme,
		mockKeybindings,
		(slug) => { selectedSlug = slug; },
	);
	inspector.handleInput!(KEYS.pageUp);
	assert.ok(findHighlightedLine(inspector.render(100))?.includes("run-1"));
	inspector.handleInput!(KEYS.enter);
	assert.equal(selectedSlug, "run-1");

	inspector.handleInput!(KEYS.slash);
	for (const ch of "run-2") inspector.handleInput!(ch);
	inspector.handleInput!(KEYS.enter);
	inspector.handleInput!(KEYS.pageUp);
	assert.ok(findHighlightedLine(inspector.render(100))?.includes("run-2"));
	inspector.handleInput!(KEYS.enter);
	assert.equal(selectedSlug, "run-2");

	inspector.handleInput!(KEYS.slash);
	for (const ch of "x") inspector.handleInput!(ch);
	inspector.handleInput!(KEYS.enter);
	inspector.handleInput!(KEYS.pageUp);
	inspector.handleInput!(KEYS.enter);
	assert.equal(selectedSlug, undefined);
});
