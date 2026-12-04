import { KATIP_ASCII_LOGO } from "../../logo.mjs";

export const SPLASH_DURATION_MS = 5000;
export const SPLASH_TICK_MS = 40;

const RESET = "\x1b[0m";
const HOME = "\x1b[H";
const ENTER_ALT_SCREEN = "\x1b[?1049h";
const CLEAR_AND_HOME = "\x1b[?2J\x1b[H";
const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";
const LEAVE_ALT_SCREEN = "\x1b[?1049l";

/** Full scene needs enough room for the 68-wide mark, a subtitle and a water band. */
const SCENE_MIN_WIDTH = 76;
const SCENE_MIN_HEIGHT = 22;

const HINT = "atlamak için bir tuşa bas";
const SUBTITLE = "araştırma ajanı";

/** Catppuccin Mocha accents: pink → mauve → blue → sapphire → teal. */
const STOPS: readonly (readonly [number, number, number])[] = [
	[245, 194, 231],
	[203, 166, 247],
	[137, 180, 250],
	[116, 199, 236],
	[148, 226, 213],
];

const SHINE_HALF_WIDTH = 0.18;
/** Colour channels are rounded to this step so neighbouring cells share SGR runs. */
const COLOR_STEP = 4;
/** Gradient samples per frame; the mark and the water each get one. */
const LUT_SIZE = 512;

const OVERLAY1: readonly [number, number, number] = [127, 132, 156];
const DEEP_OVERLAY: readonly [number, number, number] = [88, 91, 112];

const HINT_SGR = sgr(OVERLAY1[0], OVERLAY1[1], OVERLAY1[2]);
const STAR_BRIGHT_SGR = sgr(245, 194, 231);
const STAR_FAINT_SGR = HINT_SGR;

/** Density ramp for the rippling water, heaviest → lightest. */
const WATER_RAMP: readonly { readonly min: number; readonly char: string }[] = [
	{ min: 0.62, char: "█" },
	{ min: 0.5, char: "▓" },
	{ min: 0.36, char: "▒" },
	{ min: 0.24, char: "░" },
];

/** Brand mark at 2x: every glyph doubled horizontally, every row doubled vertically. */
const MARK_2X: readonly string[] = KATIP_ASCII_LOGO.flatMap((line) => {
	let wide = "";
	for (const char of line) wide += char === " " ? "  " : `${char}${char}`;
	return [wide, wide];
});
const MARK_2X_WIDTH = Math.max(...MARK_2X.map((line) => line.length));
const MARK_2X_HEIGHT = MARK_2X.length;
const MARK_1X_WIDTH = Math.max(...KATIP_ASCII_LOGO.map((line) => line.length));
const MARK_1X_HEIGHT = KATIP_ASCII_LOGO.length;

function sgr(red: number, green: number, blue: number): string {
	return `\x1b[38;2;${red};${green};${blue}m`;
}

function quantize(value: number): number {
	const rounded = Math.round(value / COLOR_STEP) * COLOR_STEP;
	return rounded < 0 ? 0 : rounded > 255 ? 255 : rounded;
}

/** Ramps the five accent stops and mixes the travelling shine highlight toward white. */
function gradientEscape(t: number, shinePos: number, shineStrength: number): string {
	const clamped = t < 0 ? 0 : t > 1 ? 1 : t;
	const scaled = clamped * (STOPS.length - 1);
	let index = Math.floor(scaled);
	if (index >= STOPS.length - 1) index = STOPS.length - 2;
	const fraction = scaled - index;
	const from = STOPS[index];
	const to = STOPS[index + 1];
	let red = from[0] + (to[0] - from[0]) * fraction;
	let green = from[1] + (to[1] - from[1]) * fraction;
	let blue = from[2] + (to[2] - from[2]) * fraction;
	if (shineStrength > 0) {
		let distance = Math.abs(clamped - shinePos);
		if (distance > 0.5) distance = 1 - distance;
		if (distance < SHINE_HALF_WIDTH) {
			const mix = (1 - distance / SHINE_HALF_WIDTH) * shineStrength;
			red += (255 - red) * mix;
			green += (255 - green) * mix;
			blue += (255 - blue) * mix;
		}
	}
	return sgr(quantize(red), quantize(green), quantize(blue));
}

/** One frame's gradient table; sampling 512 times per frame is far cheaper than per cell. */
function buildGradientLut(shinePos: number, shineStrength: number): string[] {
	const lut = new Array<string>(LUT_SIZE + 1);
	for (let index = 0; index <= LUT_SIZE; index++) {
		lut[index] = gradientEscape(index / LUT_SIZE, shinePos, shineStrength);
	}
	return lut;
}

// The water samples three sines per cell; a lookup table keeps the frame inside budget.
const SIN_SIZE = 2048;
const SIN_LUT = new Float64Array(SIN_SIZE);
for (let index = 0; index < SIN_SIZE; index++) SIN_LUT[index] = Math.sin((index / SIN_SIZE) * Math.PI * 2);

function sinApprox(radians: number): number {
	let index = ((radians / (Math.PI * 2)) % 1) * SIN_SIZE;
	if (index < 0) index += SIN_SIZE;
	return SIN_LUT[index | 0] as number;
}

/** Static value-jitter in [0,1) that softens the water's threshold banding. */
function waterJitter(x: number, y: number): number {
	let hash = Math.imul(x, 374761393) + Math.imul(y, 668265263);
	hash = Math.imul(hash ^ (hash >>> 13), 1274126177);
	hash ^= hash >>> 16;
	return (hash >>> 0) / 4294967296;
}

function starBucket(x: number, y: number, frame: number): number {
	const hash = (x * 73856093) ^ (y * 19349663) ^ (frame * 83492791);
	return Math.abs(hash) % 220;
}

/**
 * Rippling water amplitude in [0,1] at (x, y): three travelling sines interfere,
 * then a radial falloff around the horizontal centre and a downward fade keep the
 * ripples under the mark and dissolve them toward the edges and the bottom.
 */
function waterAmplitude(
	x: number,
	y: number,
	cx: number,
	waterTop: number,
	waterHeight: number,
	width: number,
	time: number,
): number {
	const dx = (x - cx) / 2;
	const dy = y - waterTop;
	const distance = Math.sqrt(dx * dx + dy * dy);
	const wave =
		0.5 * sinApprox(distance * 0.55 - time) +
		0.3 * sinApprox(x * 0.22 + y * 0.45 - time * 0.7) +
		0.2 * sinApprox(Math.abs(dx) * 0.8 + dy * 0.5 - time * 1.4);
	const level = 0.5 + 0.5 * wave;
	const edge = Math.max(0, 1 - Math.abs(x - cx) / (width * 0.5));
	const fade = Math.max(0, 1 - (dy / Math.max(1, waterHeight)) * 0.55);
	return level * edge ** 0.7 * fade;
}

function waterChar(amplitude: number): string | null {
	for (const step of WATER_RAMP) {
		if (amplitude > step.min) return step.char;
	}
	return null;
}

/**
 * Pure splash frame. Deterministic in (width, height, elapsedMs) only: no clock,
 * no terminal, no I/O. Every line is exactly `width` columns wide because the
 * scene is painted into a width×height cell grid of single-column glyphs.
 */
export function renderSplashFrame(width: number, height: number, elapsedMs: number): string[] {
	const w = Math.max(1, Math.floor(width));
	const h = Math.max(1, Math.floor(height));
	const elapsed = Number.isFinite(elapsedMs) ? Math.min(Math.max(elapsedMs, 0), SPLASH_DURATION_MS) : 0;
	const progress = elapsed / SPLASH_DURATION_MS;
	const phase = progress * 1.6;
	const frame = Math.floor(elapsed / SPLASH_TICK_MS);

	const chars = new Array<string>(w * h).fill(" ");
	const sgrs = new Array<string>(w * h).fill("");

	if (w >= SCENE_MIN_WIDTH && h >= SCENE_MIN_HEIGHT) {
		paintScene(w, h, progress, phase, frame, chars, sgrs);
	} else {
		paintCompact(w, h, progress, phase, chars, sgrs);
	}
	return emit(w, h, chars, sgrs);
}

type Painter = (x: number, y: number, char: string, style: string) => void;

function makePainter(w: number, h: number, chars: string[], sgrs: string[]): Painter {
	return (x, y, char, style) => {
		if (x < 0 || x >= w || y < 0 || y >= h) return;
		const index = y * w + x;
		chars[index] = char;
		sgrs[index] = style;
	};
}

function paintScene(
	w: number,
	h: number,
	progress: number,
	phase: number,
	frame: number,
	chars: string[],
	sgrs: string[],
): void {
	const put = makePainter(w, h, chars, sgrs);
	const span = w + h - 1;
	const shinePos = (progress * 2.2) % 1;
	const shineStrength = 0.9 * (1 - progress * 0.25);
	const heroLut = buildGradientLut(shinePos, shineStrength);
	// The water shares the screen-wide gradient so the scene reads as one light source;
	// only a whisper of the shine carries into the surface.
	const waterLut = buildGradientLut(shinePos, shineStrength * 0.15);
	const lutIndex = (x: number, y: number): number => {
		const base = (x + (h - 1 - y)) / span + phase;
		const t = base % 1;
		const index = Math.floor((t < 0 ? t + 1 : t) * LUT_SIZE);
		return index > LUT_SIZE ? LUT_SIZE : index;
	};

	const logoTop = Math.max(2, Math.floor(h * 0.14));
	const logoLeft = Math.floor((w - MARK_2X_WIDTH) / 2);
	const subtitleVisible = progress > 0.2;
	const subtitleRow = logoTop + MARK_2X_HEIGHT;
	const waterTop = Math.min(h - 1, subtitleRow + (subtitleVisible ? 1 : 0));
	const waterHeight = Math.max(1, h - waterTop);
	const cx = Math.floor(w / 2);
	const waterTime = frame * 0.12;

	// 1. Water surface, painted first so the mark and the hint sit on top of it.
	for (let y = waterTop; y < h; y++) {
		for (let x = 0; x < w; x++) {
			const amplitude =
				waterAmplitude(x, y, cx, waterTop, waterHeight, w, waterTime) + (waterJitter(x, y) - 0.5) * 0.06;
			const char = waterChar(amplitude);
			if (char === null) continue;
			put(x, y, char, waterLut[lutIndex(x, y)] as string);
		}
	}

	// 2. Sparse twinkling sky above the water line; the bucket changes every 8 frames.
	const starFrame = frame >> 3;
	for (let y = 0; y < waterTop - 1; y++) {
		for (let x = 0; x < w; x++) {
			const bucket = starBucket(x, y, starFrame);
			if (bucket === 0) put(x, y, "✦", STAR_BRIGHT_SGR);
			else if (bucket === 1) put(x, y, "·", STAR_FAINT_SGR);
		}
	}

	// 3. Hero mark, revealed in diagonal order while p < 0.15. Its box is cleared
	// first so sky stars cannot shine through the gaps inside the letterforms.
	const wipeFront = progress < 0.15 ? progress / 0.15 : 1;
	for (let row = 0; row < MARK_2X_HEIGHT; row++) {
		const y = logoTop + row;
		if (y >= h) break;
		for (let col = -1; col <= MARK_2X_WIDTH; col++) put(logoLeft + col, y, " ", "");
	}
	for (let row = 0; row < MARK_2X_HEIGHT; row++) {
		const y = logoTop + row;
		if (y >= h) break;
		const line = MARK_2X[row] as string;
		for (let col = 0; col < line.length; col++) {
			const char = line[col] as string;
			if (char === " ") continue;
			const x = logoLeft + col;
			if (wipeFront < 1 && (x + (h - 1 - y)) / span > wipeFront) continue;
			put(x, y, char, heroLut[lutIndex(x, y)] as string);
		}
	}

	// 4. Subtitle under the mark, once the wipe has had time to land.
	if (subtitleVisible && subtitleRow < h) {
		const fadeOut = progress > 0.7 ? ((progress - 0.7) / 0.3) * 0.5 : 0;
		const subtitleSgr = sgr(
			quantize(OVERLAY1[0] + (DEEP_OVERLAY[0] - OVERLAY1[0]) * fadeOut),
			quantize(OVERLAY1[1] + (DEEP_OVERLAY[1] - OVERLAY1[1]) * fadeOut),
			quantize(OVERLAY1[2] + (DEEP_OVERLAY[2] - OVERLAY1[2]) * fadeOut),
		);
		const left = Math.floor((w - SUBTITLE.length) / 2);
		for (let index = 0; index < SUBTITLE.length; index++) {
			const char = SUBTITLE[index] as string;
			put(left + index, subtitleRow, char, char === " " ? "" : subtitleSgr);
		}
	}

	// 5. Skip hint on an erased strip so it stays legible over the water.
	paintHint(w, h, put);
}

function paintCompact(w: number, h: number, progress: number, phase: number, chars: string[], sgrs: string[]): void {
	const put = makePainter(w, h, chars, sgrs);
	const span = w + h - 1;
	const shinePos = (progress * 2.2) % 1;
	const shineStrength = 0.9 * (1 - progress * 0.25);
	const lut = buildGradientLut(shinePos, shineStrength);
	const top = Math.max(0, Math.floor((h - MARK_1X_HEIGHT) / 2));
	const left = Math.floor((w - MARK_1X_WIDTH) / 2);
	for (let row = 0; row < MARK_1X_HEIGHT; row++) {
		const y = top + row;
		if (y >= h) break;
		const line = KATIP_ASCII_LOGO[row] as string;
		for (let col = 0; col < line.length; col++) {
			const char = line[col] as string;
			if (char === " ") continue;
			const x = left + col;
			if (x < 0 || x >= w) continue;
			const base = (x + (h - 1 - y)) / span + phase;
			const t = base % 1;
			let index = Math.floor((t < 0 ? t + 1 : t) * LUT_SIZE);
			if (index > LUT_SIZE) index = LUT_SIZE;
			put(x, y, char, lut[index] as string);
		}
	}
	if (h >= 6) paintHint(w, h, put);
}

function paintHint(w: number, h: number, put: Painter): void {
	const row = h - 1;
	const left = Math.floor((w - HINT.length) / 2);
	// Blank the cells behind the hint (and one column either side) first.
	for (let x = left - 1; x <= left + HINT.length; x++) put(x, row, " ", "");
	for (let index = 0; index < HINT.length; index++) {
		const char = HINT[index] as string;
		put(left + index, row, char, char === " " ? "" : HINT_SGR);
	}
}

/**
 * Serializes the cell grid. Adjacent cells that share an SGR code collapse into a
 * single escape + a run of glyphs + one reset, which is roughly a quarter of the
 * bytes an escape-per-cell frame would cost.
 */
function emit(w: number, h: number, chars: string[], sgrs: string[]): string[] {
	const lines = new Array<string>(h);
	for (let y = 0; y < h; y++) {
		const base = y * w;
		let out = "";
		let x = 0;
		while (x < w) {
			const style = sgrs[base + x] as string;
			let end = x + 1;
			while (end < w && sgrs[base + end] === style) end++;
			if (style !== "") out += style;
			for (let index = x; index < end; index++) out += chars[base + index];
			if (style !== "") out += RESET;
			x = end;
		}
		lines[y] = out;
	}
	return lines;
}

export type SplashIo = {
	readonly columns: number;
	readonly rows: number;
	write(data: string): void;
	refreshSize?(): void;
};

export type PlaySplashOptions = {
	io?: SplashIo;
	stdin?: NodeJS.ReadStream;
	now?: () => number;
	durationMs?: number;
	tickMs?: number;
	signal?: AbortSignal;
	platform?: NodeJS.Platform;
};

function stdoutIo(): SplashIo {
	return {
		// Getters, not copies: the launcher maximizes the window right before the
		// splash starts and Windows applies that resize asynchronously, so a value
		// captured once here would leave the scene at the old width.
		get columns(): number {
			return process.stdout.columns ?? 80;
		},
		get rows(): number {
			return process.stdout.rows ?? 24;
		},
		write: (data: string) => {
			process.stdout.write(data);
		},
		refreshSize: () => {
			try {
				(process.stdout as NodeJS.WriteStream & { _refreshSize?: () => void })._refreshSize?.();
			} catch {
				// Ignore when stdout is not a real TTY or has already closed.
			}
		},
	};
}

/** Pops the alternate screen the splash opened, after Pi (its child) has exited. */
export function leaveSplashAltScreen(io: SplashIo = stdoutIo()): void {
	io.write(LEAVE_ALT_SCREEN);
}

/**
 * Plays the startup splash and resolves once it is over or skipped. It opens the
 * alternate screen and leaves it open for Pi; the caller pops it after Pi exits.
 */
export function playStartupSplash(options: PlaySplashOptions = {}): Promise<"done" | "skipped"> {
	const io = options.io ?? stdoutIo();
	const stdin = options.stdin ?? process.stdin;
	const now = options.now ?? (() => performance.now());
	const durationMs = options.durationMs ?? SPLASH_DURATION_MS;
	const tickMs = options.tickMs ?? SPLASH_TICK_MS;
	const signal = options.signal;
	const platform = options.platform ?? process.platform;
	if (signal?.aborted) return Promise.resolve("skipped");
	try {
		io.refreshSize?.();
	} catch {
		// Best-effort refresh; keep going with reported dimensions.
	}
	// A pane this small cannot hold a readable scene; clearing it would just trash the shell.
	if (io.columns < 20 || io.rows < 6) return Promise.resolve("done");

	// lib: ES2022 has no Promise.withResolvers, so the executor form is required here.
	return new Promise<"done" | "skipped">((resolve) => {
		const start = now();
		let timer: ReturnType<typeof setTimeout> | undefined;
		let finished = false;
		let paintedSize = "";
		let resizedDuringSplash = false;

		function safeRefreshSize(): void {
			try {
				io.refreshSize?.();
			} catch {
				// Ignore errors from mock or closed TTY handles.
			}
		}

		function finish(result: "done" | "skipped"): void {
			if (finished) return;
			finished = true;
			if (timer !== undefined) {
				clearTimeout(timer);
				timer = undefined;
			}
			signal?.removeEventListener("abort", onAbort);
			stdin.off("data", onKey);
			try {
				stdin.setRawMode?.(false);
			} catch {}
			stdin.pause();
			safeRefreshSize();
			if (paintedSize !== "" && `${io.columns}x${io.rows}` !== paintedSize) {
				resizedDuringSplash = true;
			}
			// Restore the cursor. Normally we keep this alternate screen open so Pi draws
			// without a shell flash, and the launcher pops it after Pi exits. However, on
			// Windows ConPTY, if the terminal was resized while this alternate screen was
			// active (e.g. manual resize during splash), handing the stale alt-screen to
			// Pi (which writes \x1b[?1049h again) can leave ConPTY's viewport clipped to
			// the pre-resize size. Leaving the alt-screen here forces Pi to allocate a
			// fresh alt-screen matching the current viewport dimensions.
			const leavePrefix = resizedDuringSplash && platform === "win32" ? LEAVE_ALT_SCREEN : "";
			io.write(`${leavePrefix}${SHOW_CURSOR}`);
			resolve(result);
		}

		function onKey(): void {
			finish("skipped");
		}

		function onAbort(): void {
			finish("skipped");
		}

		function paint(): void {
			const elapsed = Math.min(now() - start, durationMs);
			safeRefreshSize();
			const columns = io.columns;
			const rows = io.rows;
			const size = `${columns}x${rows}`;
			// The window can be resized while the scene is playing. Clear the stale,
			// differently sized frame in the same write so the redraw cannot flicker.
			const resized = paintedSize !== "" && size !== paintedSize;
			if (resized) resizedDuringSplash = true;
			paintedSize = size;
			const lines = renderSplashFrame(columns, rows, elapsed);
			// One write per frame: home the cursor, then CRLF-joined rows. No trailing
			// newline, which would scroll the alternate screen one row per tick.
			io.write(`${resized ? CLEAR_AND_HOME : ""}${HOME}${lines.join("\r\n")}`);
			if (elapsed >= durationMs) {
				finish("done");
				return;
			}
			timer = setTimeout(paint, tickMs);
		}

		io.write(`${ENTER_ALT_SCREEN}${CLEAR_AND_HOME}${HIDE_CURSOR}`);
		try {
			stdin.setRawMode?.(true);
		} catch {}
		stdin.resume();
		stdin.on("data", onKey);
		signal?.addEventListener("abort", onAbort, { once: true });
		paint();
	});
}
