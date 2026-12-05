import { KATIP_ASCII_LOGO } from "../../logo.mjs";

export const RESET = "\x1b[0m";
export const BOLD = "\x1b[1m";

function rgb(red: number, green: number, blue: number): string {
	return `\x1b[38;2;${red};${green};${blue}m`;
}

// The outer CLI uses the bundled KATIP Pi theme's Catppuccin Mocha values so the
// launcher output and the TUI never disagree: text, subtext0, overlay1, surface2,
// mauve (accent), green (success), yellow (warning), red (error).
export const INK = rgb(205, 214, 244);
export const ASH = rgb(127, 132, 156);
export const DARK_ASH = rgb(88, 91, 112);
export const SAGE = rgb(166, 227, 161);
export const MAUVE = rgb(203, 166, 247);
export const YELLOW = rgb(249, 226, 175);
export const ROSE = rgb(243, 139, 168);

const LIGHT_PALETTE = {
	ink: rgb(76, 79, 105),
	ash: rgb(108, 111, 133),
	darkAsh: rgb(140, 143, 161),
	sage: rgb(64, 160, 43),
	mauve: rgb(136, 57, 239),
	yellow: rgb(223, 142, 29),
	rose: rgb(210, 15, 57),
} as const;

const DARK_PALETTE = {
	ink: INK,
	ash: ASH,
	darkAsh: DARK_ASH,
	sage: SAGE,
	mauve: MAUVE,
	yellow: YELLOW,
	rose: ROSE,
} as const;

export type TerminalAppearance = "light" | "dark";

export function detectTerminalAppearance(env: NodeJS.ProcessEnv = process.env): TerminalAppearance {
	const explicit = (env.KATIP_THEME ?? "").trim().toLowerCase();
	if (explicit === "light" || explicit === "latte" || explicit === "katip-latte") return "light";
	if (explicit === "dark" || explicit === "mocha" || explicit === "katip") return "dark";
	const colorfgbg = env.COLORFGBG?.trim();
	if (colorfgbg) {
		const parts = colorfgbg.split(";").map((n) => Number.parseInt(n, 10)).filter(Number.isFinite);
		const bg = parts.at(-1);
		if (bg !== undefined && (bg === 7 || bg === 15 || (bg >= 231 && bg <= 255))) return "light";
	}
	return "dark";
}

export function getCliPalette(env: NodeJS.ProcessEnv = process.env) {
	return detectTerminalAppearance(env) === "light" ? LIGHT_PALETTE : DARK_PALETTE;
}

/**
 * Colour follows the same switch as the rest of the terminal toolchain:
 * NO_COLOR/TERM=dumb/FORCE_COLOR=0 silence SGR, a TTY or a positive FORCE_COLOR
 * enable it. Cursor and clear sequences are never affected.
 */
export function colorEnabled(output: NodeJS.WriteStream = process.stdout): boolean {
	const env = process.env;
	if (env.NO_COLOR !== undefined) return false;
	if (env.TERM === "dumb") return false;
	const force = env.FORCE_COLOR;
	if (force === "0") return false;
	if (force !== undefined && force !== "") return true;
	return Boolean(output.isTTY);
}

export function paint(text: string, ...codes: string[]): string {
	if (!colorEnabled(process.stdout)) return text;
	return `${codes.join("")}${text}${RESET}`;
}

export function printInfo(text: string): void {
	console.log(paint(`  ${text}`, getCliPalette().ash));
}

export function printSuccess(text: string): void {
	console.log(paint(`✓ ${text}`, getCliPalette().sage, BOLD));
}

export function printWarning(text: string): void {
	console.log(paint(`⚠ ${text}`, getCliPalette().yellow, BOLD));
}

export function printError(text: string): void {
	console.log(paint(`✗ ${text}`, getCliPalette().rose, BOLD));
}

export function printSection(title: string): void {
	console.log("");
	console.log(paint(`◆ ${title}`, getCliPalette().mauve, BOLD));
}

export function printAsciiHeader(subtitleLines: string[] = []): void {
	const pal = getCliPalette();
	console.log("");
	for (const line of KATIP_ASCII_LOGO) {
		console.log(paint(`  ${line}`, pal.mauve, BOLD));
	}
	for (const line of subtitleLines) {
		console.log(paint(`  ${line}`, pal.ash));
	}
	console.log("");
}

// Single-column BMP printable ASCII + Latin/Turkish letters (excl. U+00AD soft hyphen) + common punctuation.
const SIMPLE_SINGLE_WIDTH_RE = /^[\x20-\x7e\u00a0-\u00ac\u00ae-\u024f\u2013\u2014\u2026\u2500-\u257f]*$/;

/** Fast zero-dep panel renderer for plain single-width Turkish/Latin lines; returns false if full pi-tui width logic is needed. */
export function tryPrintSimplePanel(title: string, subtitleLines: string[] = []): boolean {
	if (!SIMPLE_SINGLE_WIDTH_RE.test(title) || subtitleLines.some((line) => !SIMPLE_SINGLE_WIDTH_RE.test(line))) {
		return false;
	}
	const pal = getCliPalette();
	const termCols = process.stdout.columns ?? 80;
	const inner = Math.min(Math.max(48, termCols - 6), 88);
	const border = "─".repeat(inner + 2);
	const renderLine = (text: string, color: string, bold = false): string => {
		const clipped = text.length > inner ? `${text.slice(0, Math.max(0, inner - 1))}…` : text;
		const padded = `${clipped}${" ".repeat(Math.max(0, inner - clipped.length))}`;
		return `${paint("│", pal.darkAsh, BOLD)} ${paint(padded, color, bold ? BOLD : "")} ${paint("│", pal.darkAsh, BOLD)}`;
	};

	console.log("");
	console.log(paint(`╭${border}╮`, pal.darkAsh, BOLD));
	console.log(renderLine(title, pal.mauve, true));
	if (subtitleLines.length > 0) {
		console.log(paint(`├${border}┤`, pal.darkAsh, BOLD));
		for (const line of subtitleLines) {
			console.log(renderLine(line, pal.ink));
		}
	}
	console.log(paint(`╰${border}╯`, pal.darkAsh, BOLD));
	console.log("");
	return true;
}
