import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import { KATIP_ASCII_LOGO } from "../../logo.mjs";

export const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";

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

function paint(text: string, ...codes: string[]): string {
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

export function printPanel(title: string, subtitleLines: string[] = []): void {
	const pal = getCliPalette();
	const termCols = process.stdout.columns ?? 80;
	const inner = Math.min(Math.max(48, termCols - 6), 88);
	const border = "─".repeat(inner + 2);
	const renderLine = (text: string, color: string, bold = false): string => {
		const clipped = visibleWidth(text) > inner ? truncateToWidth(text, inner, "…") : text;
		const padded = `${clipped}${" ".repeat(Math.max(0, inner - visibleWidth(clipped)))}`;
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
}

/** Brand mark at 2x: every glyph doubled horizontally, every row doubled vertically (same rule as the splash). */
const MARK_2X: readonly string[] = KATIP_ASCII_LOGO.flatMap((line) => {
	let wide = "";
	for (const char of line) wide += char === " " ? "  " : `${char}${char}`;
	return [wide, wide];
});
const MARK_2X_WIDTH = Math.max(...MARK_2X.map((line) => visibleWidth(line)));
const MARK_2X_HEIGHT = MARK_2X.length;
const MARK_1X_WIDTH = Math.max(...KATIP_ASCII_LOGO.map((line) => visibleWidth(line)));

const SETUP_SUBTITLE = "araştırma ajanı";
const SETUP_TITLE = "Kurulum";

function centerLine(text: string, width: number): string {
	const textWidth = visibleWidth(text);
	if (textWidth >= width) {
		// Header text is plain, so a code-point slice is exact and leaves no stray reset.
		return colorEnabled(process.stdout)
			? truncateToWidth(text, width, "")
			: Array.from(text).slice(0, width).join("");
	}
	const left = Math.floor((width - textWidth) / 2);
	return `${" ".repeat(left)}${text}`;
}

/**
 * One static brand header for the interactive setup: the splash logo when the
 * terminal is wide enough, otherwise the wordmark, then the muted subtitle.
 * No animation, timer or alternate screen; questions start right below it.
 */
export function printSetupHeader(output: NodeJS.WriteStream = process.stdout): void {
	const columns = Math.max(0, output.columns ?? 80);
	const rows = Math.max(0, output.rows ?? 24);

	const logo =
		// 72x18 for the 2x mark, 38 columns for the 1x mark: the logo plus a margin.
		columns >= MARK_2X_WIDTH + 4 && rows >= MARK_2X_HEIGHT + 8
			? MARK_2X
			: columns >= MARK_1X_WIDTH + 4
				? KATIP_ASCII_LOGO
				: null;

	const pal = getCliPalette();
	const lines: string[] = [];
	if (logo) {
		for (const line of logo) lines.push(paint(centerLine(line, columns), pal.mauve, BOLD));
		lines.push("");
	} else if (columns >= 5) {
		lines.push(paint(centerLine("KATIP", columns), pal.mauve, BOLD));
		lines.push("");
	}
	lines.push(paint(centerLine(SETUP_SUBTITLE, columns), pal.ash));
	lines.push(paint(centerLine(SETUP_TITLE, columns), pal.ash, BOLD));
	lines.push("");

	output.write(`${lines.join("\n")}\n`);
}
