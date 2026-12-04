import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import { visibleWidth } from "@earendil-works/pi-tui";

import {
	SPLASH_DURATION_MS,
	SPLASH_TICK_MS,
	leaveSplashAltScreen,
	playStartupSplash,
	renderSplashFrame,
	type SplashIo,
} from "../src/ui/splash.js";

const SGR = /\x1b\[38;2;\d+;\d+;\d+m/g;
const WATER_RAMP = /[▓▒░]/;

function stripEscapes(text: string): string {
	return text.replace(/\x1b\[[0-9;]*m/g, "");
}

function assertRectangular(width: number, height: number, lines: string[]): void {
	assert.equal(lines.length, height);
	lines.forEach((line, index) => {
		assert.equal(visibleWidth(line), width, `row ${index} of ${width}x${height} is ${visibleWidth(line)} wide`);
	});
}

class FakeStdin extends EventEmitter {
	rawMode = false;
	paused = true;
	setRawMode(value: boolean): this {
		this.rawMode = value;
		return this;
	}
	resume(): this {
		this.paused = false;
		return this;
	}
	pause(): this {
		this.paused = true;
		return this;
	}
}

type DriverHarness = {
	io: SplashIo;
	stdin: FakeStdin;
	writes: string[];
	clock: { value: number };
};

function makeHarness(columns = 60, rows = 20): DriverHarness {
	const writes: string[] = [];
	const io: SplashIo = {
		columns,
		rows,
		write: (data: string) => {
			writes.push(data);
		},
	};
	return { io, stdin: new FakeStdin(), writes, clock: { value: 0 } };
}

test("renderSplashFrame is always exactly height lines of exactly width columns", () => {
	const viewports: readonly (readonly [number, number])[] = [
		[121, 40],
		[100, 30],
		[60, 20],
		[20, 5],
		[1, 1],
	];
	for (const [width, height] of viewports) {
		for (let elapsed = 0; elapsed <= SPLASH_DURATION_MS; elapsed += SPLASH_TICK_MS * 25) {
			assertRectangular(width, height, renderSplashFrame(width, height, elapsed));
		}
	}
});

test("renderSplashFrame clamps degenerate sizes instead of throwing", () => {
	assertRectangular(1, 1, renderSplashFrame(0, 0, 0));
	assertRectangular(1, 3, renderSplashFrame(-40, 3, 1500));
	assertRectangular(50, 1, renderSplashFrame(50, -9, 1500));
	assertRectangular(1, 1, renderSplashFrame(1, 1, Number.NaN));
});

test("renderSplashFrame is deterministic and saturates at the duration", () => {
	const once = renderSplashFrame(121, 40, 1234).join("\n");
	const twice = renderSplashFrame(121, 40, 1234).join("\n");
	assert.equal(once, twice);
	// Past the duration the scene is frozen on the final frame rather than animating on.
	assert.equal(
		renderSplashFrame(121, 40, SPLASH_DURATION_MS * 10).join("\n"),
		renderSplashFrame(121, 40, SPLASH_DURATION_MS).join("\n"),
	);
});

test("full scene shows the gradient-lit mark and stays colourful", () => {
	const half = renderSplashFrame(121, 40, SPLASH_DURATION_MS / 2);
	const text = half.join("\n");
	assert.ok((text.match(/█/g) ?? []).length > 40, "the mark should be made of many █ glyphs");
	const codes = new Set(text.match(SGR) ?? []);
	assert.ok(codes.size >= 4, `expected at least 4 truecolor codes, got ${codes.size}`);
	// The hero gradient and the shine move, so two distant frames cannot match.
	assert.notEqual(
		renderSplashFrame(121, 40, 1000).join("\n"),
		renderSplashFrame(121, 40, 3000).join("\n"),
	);
	// The subtitle arrives only after the wipe.
	assert.ok(!stripEscapes(renderSplashFrame(121, 40, 200).join("\n")).includes("araştırma ajanı"));
	assert.ok(stripEscapes(half.join("\n")).includes("araştırma ajanı"));
	// The skip hint owns the bottom row.
	assert.ok(stripEscapes(renderSplashFrame(121, 40, 2500)[39] as string).includes("atlamak için bir tuşa bas"));
});

test("the mark writes itself in during the opening wipe", () => {
	const width = 121;
	const height = 40;
	const top = Math.max(2, Math.floor(height * 0.14));
	// Count the mark's glyphs only: the water band below may also use █.
	const heroBlocks = (elapsed: number): number =>
		(stripEscapes(renderSplashFrame(width, height, elapsed).slice(top, top + 10).join("")).match(/█/g) ?? []).length;
	assert.equal(heroBlocks(0), 0);
	assert.ok(heroBlocks(SPLASH_DURATION_MS * 0.08) < heroBlocks(SPLASH_DURATION_MS * 0.5));
	assert.ok(heroBlocks(SPLASH_DURATION_MS * 0.5) > 40, "the finished mark is fully drawn");
});

test("compact viewport centres the 1x mark and draws no water", () => {
	const lines = renderSplashFrame(60, 20, 2000);
	assertRectangular(60, 20, lines);
	const text = stripEscapes(lines.join("\n"));
	assert.ok(text.includes("██████"));
	assert.ok(!WATER_RAMP.test(text), "the compact fallback must not draw the water ramp");
	assert.ok(!text.includes("✦"), "the compact fallback must not draw stars");
	assert.ok(text.includes("atlamak için bir tuşa bas"));

	// Too short for the hint: the mark still fills the pane.
	const shortLines = renderSplashFrame(40, 5, 2000);
	assertRectangular(40, 5, shortLines);
	assert.ok(!stripEscapes(shortLines.join("\n")).includes("atlamak"));
});

test("the driver enters the alternate screen, hides the cursor and finishes on duration", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { io, stdin, writes, clock } = makeHarness();
	const done = playStartupSplash({
		io,
		stdin: stdin as unknown as NodeJS.ReadStream,
		now: () => clock.value,
		durationMs: 100,
		tickMs: 10,
	});

	assert.ok(writes[0]?.includes("\x1b[?1049h"), "enters the alternate screen once");
	assert.ok(writes[0]?.includes("\x1b[?25l"), "hides the cursor");
	assert.ok(writes[0]?.includes("\x1b[?2J"), "clears the screen");
	assert.equal(stdin.rawMode, true);
	assert.equal(stdin.paused, false);

	for (let step = 0; step < 10; step++) {
		clock.value += 10;
		t.mock.timers.tick(10);
	}
	assert.equal(await done, "done");

	const frames = writes.slice(1, -1);
	assert.ok(frames.length >= 5, `expected several painted frames, got ${frames.length}`);
	for (const frame of frames) {
		assert.ok(frame.startsWith("\x1b[H"), "each frame homes the cursor");
		assert.ok(!frame.endsWith("\n"), "no trailing newline may scroll the alternate screen");
		assert.equal(frame.split("\r\n").length, 20);
	}
	// The splash hands its alternate screen to Pi: the launcher pops it after Pi exits,
	// because Pi's own enter/exit pair nests inside this one.
	assert.equal(writes.at(-1), "\x1b[?25h");
	assert.ok(!writes.some((chunk) => chunk.includes("\x1b[?1049l")));
	assert.equal(stdin.rawMode, false);
	assert.equal(stdin.paused, true);
	assert.equal(stdin.listenerCount("data"), 0);
});

test("a keypress skips the splash immediately and restores the terminal", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { io, stdin, writes, clock } = makeHarness();
	const result = playStartupSplash({
		io,
		stdin: stdin as unknown as NodeJS.ReadStream,
		now: () => clock.value,
		durationMs: 5000,
		tickMs: 40,
	});

	clock.value += 40;
	t.mock.timers.tick(40);
	stdin.emit("data", Buffer.from(" "));

	assert.equal(await result, "skipped");
	assert.equal(stdin.rawMode, false);
	assert.equal(stdin.paused, true);
	assert.equal(stdin.listenerCount("data"), 0);
	assert.equal(writes.at(-1), "\x1b[?25h");
	assert.ok(!writes.some((chunk) => chunk.includes("\x1b[?1049l")));

	// The tick timer is gone: advancing the clock paints nothing more.
	const painted = writes.length;
	clock.value += 1000;
	t.mock.timers.tick(1000);
	assert.equal(writes.length, painted);
});

test("a tiny pane resolves done and trashes nothing", async () => {
	const { io, stdin, writes } = makeHarness(10, 20);
	assert.equal(await playStartupSplash({ io, stdin: stdin as unknown as NodeJS.ReadStream }), "done");
	assert.deepEqual(writes, []);
	assert.equal(stdin.listenerCount("data"), 0);
});

test("leaveSplashAltScreen pops the alternate screen the splash left open for Pi", () => {
	const { io, writes } = makeHarness();
	leaveSplashAltScreen(io);
	assert.equal(writes.join(""), "\x1b[?1049l");
});

test("the scene follows a window that is maximized while it plays", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const writes: string[] = [];
	// Live size, like the real stdout: the launcher maximizes the window and Windows
	// applies that resize asynchronously, mid-scene.
	let live = { columns: 40, rows: 12 };
	const io = {
		get columns(): number {
			return live.columns;
		},
		get rows(): number {
			return live.rows;
		},
		write: (data: string) => {
			writes.push(data);
		},
	};
	const stdin = new FakeStdin();
	const clock = { value: 0 };
	const done = playStartupSplash({
		io,
		stdin: stdin as unknown as NodeJS.ReadStream,
		now: () => clock.value,
		durationMs: 100,
		tickMs: 10,
	});

	// writes[0] is the enter sequence; paint() draws the first frame synchronously.
	assert.equal(writes[1]?.split("\r\n").length, 12, "first frame uses the old size");

	clock.value += 10;
	t.mock.timers.tick(10);
	live = { columns: 100, rows: 30 };
	clock.value += 10;
	t.mock.timers.tick(10);
	const afterResize = writes.at(-1) ?? "";
	assert.ok(afterResize.includes("\x1b[?2J"), "a resize clears the stale, smaller frame");
	assert.equal(afterResize.split("\r\n").length, 30, "the frame grows to the new size");
	for (const line of afterResize.split("\r\n")) {
		assert.equal(visibleWidth(line), 100, "every row fills the new width");
	}

	for (let step = 0; step < 12; step++) {
		clock.value += 10;
		t.mock.timers.tick(10);
	}
	assert.equal(await done, "done");
	t.mock.timers.reset();
});

test("aborting the splash signal stops animation immediately and restores terminal", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { io, stdin, writes, clock } = makeHarness();
	const abort = new AbortController();
	const result = playStartupSplash({
		io,
		stdin: stdin as unknown as NodeJS.ReadStream,
		now: () => clock.value,
		durationMs: 5000,
		tickMs: 40,
		signal: abort.signal,
	});

	clock.value += 40;
	t.mock.timers.tick(40);
	abort.abort();

	assert.equal(await result, "skipped");
	assert.equal(stdin.rawMode, false);
	assert.equal(stdin.paused, true);
	assert.equal(stdin.listenerCount("data"), 0);
	assert.equal(writes.at(-1), "\x1b[?25h");
	t.mock.timers.reset();
});

test("mid-splash resize on win32 leaves the stale alternate screen so Pi enters a fresh post-resize buffer", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const runCase = async (platform: NodeJS.Platform): Promise<string[]> => {
		const writes: string[] = [];
		let live = { columns: 120, rows: 30 };
		const io = {
			get columns(): number {
				return live.columns;
			},
			get rows(): number {
				return live.rows;
			},
			write: (data: string) => {
				writes.push(data);
			},
		};
		const stdin = new FakeStdin();
		const clock = { value: 0 };
		const done = playStartupSplash({
			io,
			stdin: stdin as unknown as NodeJS.ReadStream,
			now: () => clock.value,
			durationMs: 40,
			tickMs: 10,
			platform,
		});
		clock.value += 10;
		t.mock.timers.tick(10);
		live = { columns: 240, rows: 60 };
		for (let step = 0; step < 4; step++) {
			clock.value += 10;
			t.mock.timers.tick(10);
		}
		assert.equal(await done, "done");
		return writes;
	};

	const winWrites = await runCase("win32");
	assert.equal(winWrites.at(-1), "\x1b[?1049l\x1b[?25h");

	const linuxWrites = await runCase("linux");
	assert.equal(linuxWrites.at(-1), "\x1b[?25h");
	t.mock.timers.reset();
});

test("mid-splash resize detected via refreshSize on immediate keypress skip still leaves alt screen on win32", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const runSkipCase = async (platform: NodeJS.Platform): Promise<{ writes: string[]; refreshCount: number }> => {
		const writes: string[] = [];
		let pendingResize = false;
		let live = { columns: 120, rows: 30 };
		let refreshCount = 0;
		const io: SplashIo = {
			get columns(): number {
				return live.columns;
			},
			get rows(): number {
				return live.rows;
			},
			write: (data: string) => {
				writes.push(data);
			},
			refreshSize: () => {
				refreshCount += 1;
				if (pendingResize) {
					live = { columns: 240, rows: 60 };
				}
			},
		};
		const stdin = new FakeStdin();
		const clock = { value: 0 };
		const done = playStartupSplash({
			io,
			stdin: stdin as unknown as NodeJS.ReadStream,
			now: () => clock.value,
			durationMs: 5000,
			tickMs: 40,
			platform,
		});
		// Frame 0 was painted at 120x30. Now resize happens between ticks, and user
		// skips immediately BEFORE the next paint() tick fires.
		pendingResize = true;
		stdin.emit("data", Buffer.from(" "));
		assert.equal(await done, "skipped");
		return { writes, refreshCount };
	};

	const win = await runSkipCase("win32");
	assert.ok(win.refreshCount >= 3, `expected refreshSize before start, on paint, and on finish; got ${win.refreshCount}`);
	assert.equal(win.writes.at(-1), "\x1b[?1049l\x1b[?25h");

	const linux = await runSkipCase("linux");
	assert.equal(linux.writes.at(-1), "\x1b[?25h");
	t.mock.timers.reset();
});
