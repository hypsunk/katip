import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import { KATIP_ASCII_LOGO } from "../../logo.mjs";
import {
	BOLD,
	colorEnabled,
	getCliPalette,
	paint,
	tryPrintSimplePanel,
} from "./terminal-core.js";

export {
	ASH,
	colorEnabled,
	DARK_ASH,
	detectTerminalAppearance,
	getCliPalette,
	INK,
	MAUVE,
	printAsciiHeader,
	printError,
	printInfo,
	printSection,
	printSuccess,
	printWarning,
	RESET,
	ROSE,
	SAGE,
	type TerminalAppearance,
	YELLOW,
} from "./terminal-core.js";

export function printPanel(title: string, subtitleLines: string[] = []): void {
	if (tryPrintSimplePanel(title, subtitleLines)) return;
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

type LogoMetrics = {
	mark2x: readonly string[];
	mark2xWidth: number;
	mark2xHeight: number;
	mark1xWidth: number;
};

let cachedLogoMetrics: LogoMetrics | undefined;

function getLogoMetrics(): LogoMetrics {
	if (!cachedLogoMetrics) {
		// Brand mark at 2x: every glyph doubled horizontally, every row doubled vertically (same rule as the splash).
		const mark2x = KATIP_ASCII_LOGO.flatMap((line) => {
			let wide = "";
			for (const char of line) wide += char === " " ? "  " : `${char}${char}`;
			return [wide, wide];
		});
		cachedLogoMetrics = {
			mark2x,
			mark2xWidth: Math.max(...mark2x.map((line) => visibleWidth(line))),
			mark2xHeight: mark2x.length,
			mark1xWidth: Math.max(...KATIP_ASCII_LOGO.map((line) => visibleWidth(line))),
		};
	}
	return cachedLogoMetrics;
}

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
	const { mark2x, mark2xWidth, mark2xHeight, mark1xWidth } = getLogoMetrics();

	const logo =
		// 72x18 for the 2x mark, 38 columns for the 1x mark: the logo plus a margin.
		columns >= mark2xWidth + 4 && rows >= mark2xHeight + 8
			? mark2x
			: columns >= mark1xWidth + 4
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
