import type { Theme } from "@earendil-works/pi-coding-agent";

export const HEADER_ENTRANCE_MS = 900;
export const HEADER_DECODE_SWEEP_MS = 1050;
export const HEADER_DECODE_CYCLE_MS = 4200;

export interface HeaderAnimState {
	phase: "entrance" | "decode" | "idle";
	progress: number;
	frame: number;
	logoReveal: number;
	revealedInfoLines: number;
	revealedCards: number;
	isDecoding: boolean;
	decodeWave: number;
}

type Rgb = readonly [number, number, number];

const DARK_GRADIENT_STOPS: readonly Rgb[] = [
	[245, 194, 231], // #f5c2e7 (pink)
	[203, 166, 247], // #cba6f7 (mauve)
	[137, 180, 250], // #89b4fa (blue)
	[116, 199, 236], // #74c7ec (sapphire)
	[148, 226, 213], // #94e2d5 (teal)
];

const LIGHT_GRADIENT_STOPS: readonly Rgb[] = [
	[234, 118, 203], // #ea76cb (pink)
	[136, 57, 239],  // #8839ef (mauve)
	[30, 102, 245],  // #1e66f5 (blue)
	[32, 159, 181],  // #209fb5 (sapphire)
	[23, 146, 153],  // #179299 (teal)
];

const DARK_DECODE_RGB: Rgb = [116, 199, 236]; // #74c7ec
const LIGHT_DECODE_RGB: Rgb = [32, 159, 181]; // #209fb5
const DARK_DIM_RGB: Rgb = [108, 112, 134];    // #6c7086 (overlay0)
const LIGHT_DIM_RGB: Rgb = [140, 143, 161];   // #8c8fa1 (overlay1)

const DECODE_GLYPHS = ["░", "▒", "▓"] as const;

/** Determine whether the startup header should run its TUI animation loop. */
export function shouldAnimateHeader(
	tui: { requestRender?: () => void } | undefined,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	if (!tui || typeof tui.requestRender !== "function") return false;
	if (typeof env.NO_COLOR === "string" && env.NO_COLOR.length > 0) return false;
	if (env.KATIP_NO_ANIM === "1") return false;
	if (env.TERM === "dumb") return false;
	return true;
}

/** Compute deterministic header animation state for a given elapsed time in ms. */
export function computeHeaderAnimState(elapsedMs: number, animate: boolean): HeaderAnimState {
	if (!animate) {
		return {
			phase: "idle",
			progress: 1,
			frame: 0,
			logoReveal: 1,
			revealedInfoLines: 5,
			revealedCards: 4,
			isDecoding: false,
			decodeWave: 1,
		};
	}

	const t = Math.max(0, Number.isFinite(elapsedMs) ? elapsedMs : 0);

	if (t < HEADER_ENTRANCE_MS) {
		return {
			phase: "entrance",
			progress: t / HEADER_ENTRANCE_MS,
			frame: Math.floor(t / 60),
			logoReveal: Math.min(1, t / 350),
			revealedInfoLines: t < 220 ? 0 : Math.min(5, 1 + Math.floor((t - 220) / 72)),
			revealedCards: t < 500 ? 0 : Math.min(4, 1 + Math.floor((t - 500) / 90)),
			isDecoding: false,
			decodeWave: 1,
		};
	}

	const after = t - HEADER_ENTRANCE_MS;
	const cyclePos = after % HEADER_DECODE_CYCLE_MS;

	if (cyclePos < HEADER_DECODE_SWEEP_MS) {
		const decodeWave = cyclePos / HEADER_DECODE_SWEEP_MS;
		return {
			phase: "decode",
			progress: decodeWave,
			frame: Math.floor(after / 80),
			logoReveal: 1,
			revealedInfoLines: 5,
			revealedCards: 4,
			isDecoding: true,
			decodeWave,
		};
	}

	return {
		phase: "idle",
		progress: 1,
		frame: 0,
		logoReveal: 1,
		revealedInfoLines: 5,
		revealedCards: 4,
		isDecoding: false,
		decodeWave: 1,
	};
}

function interpolateStops(stops: readonly Rgb[], ratio: number): Rgb {
	const clamped = Math.max(0, Math.min(1, ratio));
	const scaled = clamped * (stops.length - 1);
	const idx = Math.min(stops.length - 2, Math.floor(scaled));
	const frac = scaled - idx;
	const a = stops[idx]!;
	const b = stops[idx + 1]!;
	return [
		Math.round(a[0] + (b[0] - a[0]) * frac),
		Math.round(a[1] + (b[1] - a[1]) * frac),
		Math.round(a[2] + (b[2] - a[2]) * frac),
	];
}

function styleTrueColor(ch: string, rgb: Rgb, bold: boolean): string {
	const prefix = bold ? "1;38;2" : "38;2";
	return `\x1b[${prefix};${rgb[0]};${rgb[1]};${rgb[2]}m${ch}\x1b[0m`;
}

/** Render the ASCII logo lines with Catppuccin gradient and deterministic phase effects. */
export function renderAnimatedLogoLines(
	logo: readonly string[],
	state: HeaderAnimState,
	theme: Theme,
): string[] {
	if (logo.length === 0) return [];

	const themeExt = theme as unknown as {
		getColorMode?: () => unknown;
		appearance?: unknown;
	};
	const isTrueColor =
		typeof themeExt.getColorMode === "function" && themeExt.getColorMode() === "truecolor";
	const isLight = themeExt.appearance === "light";

	const stops = isLight ? LIGHT_GRADIENT_STOPS : DARK_GRADIENT_STOPS;
	const decodeRgb = isLight ? LIGHT_DECODE_RGB : DARK_DECODE_RGB;
	const dimRgb = isLight ? LIGHT_DIM_RGB : DARK_DIM_RGB;

	const maxWidth = Math.max(1, ...logo.map((line) => line.length));

	return logo.map((line, y) => {
		let out = "";
		for (let x = 0; x < line.length; x += 1) {
			const ch = line[x]!;
			if (ch === " ") {
				out += " ";
				continue;
			}

			const pos = x / maxWidth;
			const gradRatio = maxWidth > 1 ? x / (maxWidth - 1) : 0;

			if (state.phase === "entrance") {
				if (pos > state.logoReveal) {
					out += isTrueColor ? styleTrueColor("░", dimRgb, false) : theme.fg("dim", "░");
					continue;
				}
				if (pos > state.logoReveal - 0.12) {
					const shade = ((x + y + state.frame) % 2 === 0) ? "▓" : "▒";
					out += isTrueColor
						? styleTrueColor(shade, interpolateStops(stops, gradRatio), false)
						: theme.fg("mdLink", shade);
					continue;
				}
			} else if (
				state.phase === "decode" &&
				pos >= state.decodeWave - 0.16 &&
				pos <= state.decodeWave + 0.06
			) {
				const glyphIdx = (((x + y + state.frame) % 3) + 3) % 3;
				const glyph = DECODE_GLYPHS[glyphIdx]!;
				out += isTrueColor
					? styleTrueColor(glyph, decodeRgb, false)
					: theme.fg("mdLink", glyph);
				continue;
			}

			out += isTrueColor
				? styleTrueColor(ch, interpolateStops(stops, gradRatio), true)
				: theme.fg("accent", theme.bold(ch));
		}
		return out;
	});
}
