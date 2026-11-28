import type { ExtensionAPI, MarkdownTransformContext } from "@earendil-works/pi-coding-agent";
import { renderLatex } from "@earendil-works/pi-tui";

const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_SEP = /^\s*\|(?:\s*:?-+:?\s*\|)+\s*$/;

function isBlankTableRow(line: string): boolean {
	if (!TABLE_ROW.test(line)) return false;
	const cells = line.trim().slice(1, -1).split("|");
	return cells.every((cell) => cell.trim() === "");
}

function cleanEmptyTableHeaders(markdown: string): string {
	const lines = markdown.split("\n");
	const out: string[] = [];
	let inFence = false;

	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i]!;
		const trimmed = line.trimStart();
		if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
			inFence = !inFence;
			out.push(line);
			continue;
		}
		if (
			!inFence &&
			i + 2 < lines.length &&
			isBlankTableRow(line) &&
			TABLE_SEP.test(lines[i + 1]!) &&
			TABLE_ROW.test(lines[i + 2]!)
		) {
			// Boş başlık satırını atla; ilk veri satırını başlık konumuna taşı.
			out.push(lines[i + 2]!);
			out.push(lines[i + 1]!);
			i += 2;
			continue;
		}
		out.push(line);
	}
	return out.join("\n");
}

function formatThinkingBlockquote(markdown: string): string {
	if (markdown.trimStart().startsWith("> ✦ **Düşünme Süreci**")) {
		return markdown;
	}
	const lines = markdown.split("\n").map((line) => (line.trim() === "" ? ">" : `> ${line}`));
	return `> ✦ **Düşünme Süreci**\n>\n${lines.join("\n")}`;
}

function isEscapedAt(text: string, index: number): boolean {
	let backslashes = 0;
	for (let k = index - 1; k >= 0 && text[k] === "\\"; k -= 1) {
		backslashes += 1;
	}
	return backslashes % 2 === 1;
}

function matchFenceOpen(
	markdown: string,
	lineStart: number,
): { char: "`" | "~"; length: number; lineEnd: number } | undefined {
	let pos = lineStart;
	let spaces = 0;
	while (pos < markdown.length && markdown[pos] === " " && spaces < 3) {
		pos += 1;
		spaces += 1;
	}
	const ch = markdown[pos];
	if (ch !== "`" && ch !== "~") return undefined;
	let length = 0;
	while (pos + length < markdown.length && markdown[pos + length] === ch) {
		length += 1;
	}
	if (length < 3) return undefined;
	const nlIdx = markdown.indexOf("\n", pos + length);
	const lineEnd = nlIdx === -1 ? markdown.length : nlIdx + 1;
	if (ch === "`" && markdown.slice(pos + length, lineEnd).includes("`")) {
		return undefined;
	}
	return { char: ch, length, lineEnd };
}

function isFenceClose(markdown: string, lineStart: number, fenceChar: "`" | "~", minLength: number): number | undefined {
	let pos = lineStart;
	let spaces = 0;
	while (pos < markdown.length && markdown[pos] === " " && spaces < 3) {
		pos += 1;
		spaces += 1;
	}
	let length = 0;
	while (pos + length < markdown.length && markdown[pos + length] === fenceChar) {
		length += 1;
	}
	if (length < minLength) return undefined;
	let rest = pos + length;
	while (rest < markdown.length && (markdown[rest] === " " || markdown[rest] === "\t" || markdown[rest] === "\r")) {
		rest += 1;
	}
	if (rest < markdown.length && markdown[rest] !== "\n") return undefined;
	return rest < markdown.length ? rest + 1 : markdown.length;
}

function findClosingBackticks(markdown: string, start: number, tickLen: number): number {
	let pos = start;
	while (pos < markdown.length) {
		if (markdown[pos] === "`") {
			let run = 0;
			while (pos + run < markdown.length && markdown[pos + run] === "`") {
				run += 1;
			}
			if (run === tickLen) return pos + run;
			pos += run;
			continue;
		}
		pos += 1;
	}
	return -1;
}

function findClosingBlockMath(markdown: string, start: number): number {
	let pos = start;
	while (pos < markdown.length - 1) {
		if (markdown[pos] === "$" && markdown[pos + 1] === "$" && !isEscapedAt(markdown, pos)) {
			return pos;
		}
		pos += 1;
	}
	return -1;
}

/**
 * Markdown içindeki `$$...$$` ve `$...$` LaTeX formüllerini terminal uyumlu Unicode metne çevirir.
 * Çitli kod blokları, satır içi kod aralıkları, kaçışlı `\$` ve para birimleri korunur.
 */
export function renderMarkdownLatex(markdown: string): string {
	if (!markdown.includes("$")) return markdown;

	const out: string[] = [];
	let i = 0;
	const len = markdown.length;

	while (i < len) {
		if (i === 0 || markdown[i - 1] === "\n") {
			const fence = matchFenceOpen(markdown, i);
			if (fence) {
				let pos = fence.lineEnd;
				let closeEnd: number | undefined;
				while (pos < len) {
					closeEnd = isFenceClose(markdown, pos, fence.char, fence.length);
					if (closeEnd !== undefined) break;
					const nextNl = markdown.indexOf("\n", pos);
					pos = nextNl === -1 ? len : nextNl + 1;
				}
				const end = closeEnd ?? len;
				out.push(markdown.slice(i, end));
				i = end;
				continue;
			}
		}

		if (markdown[i] === "`" && !isEscapedAt(markdown, i)) {
			let tickLen = 0;
			while (i + tickLen < len && markdown[i + tickLen] === "`") {
				tickLen += 1;
			}
			const closeEnd = findClosingBackticks(markdown, i + tickLen, tickLen);
			if (closeEnd !== -1) {
				out.push(markdown.slice(i, closeEnd));
				i = closeEnd;
			} else {
				out.push(markdown.slice(i, i + tickLen));
				i += tickLen;
			}
			continue;
		}

		if (markdown[i] === "$" && !isEscapedAt(markdown, i)) {
			if (markdown[i + 1] === "$") {
				const closeIdx = findClosingBlockMath(markdown, i + 2);
				if (closeIdx !== -1) {
					const expr = markdown.slice(i + 2, closeIdx).trim();
					const rendered = expr ? renderLatex(expr, { display: true }) : undefined;
					out.push(rendered !== undefined ? rendered : markdown.slice(i, closeIdx + 2));
					i = closeIdx + 2;
					continue;
				}
				out.push("$$");
				i += 2;
				continue;
			}

			const prevChar = i > 0 ? markdown[i - 1]! : "";
			const nextChar = i + 1 < len ? markdown[i + 1]! : "";
			if ((!prevChar || !/[0-9A-Za-z]/.test(prevChar)) && nextChar && !/\s/.test(nextChar)) {
				let matchedEnd = -1;
				let renderedInline: string | undefined;
				for (let j = i + 1; j < len; j += 1) {
					const ch = markdown[j]!;
					if (ch === "\n" || ch === "\r") break;
					if (ch === "$" && !isEscapedAt(markdown, j)) {
						if (markdown[j + 1] === "$") break;
						const beforeClose = markdown[j - 1]!;
						const afterClose = j + 1 < len ? markdown[j + 1]! : "";
						const inner = markdown.slice(i + 1, j);
						if (
							inner.length > 0 &&
							!/\s/.test(beforeClose) &&
							(!afterClose || !/[0-9]/.test(afterClose)) &&
							!/^\d[\d.,\s]*$/.test(inner)
						) {
							matchedEnd = j + 1;
							renderedInline = renderLatex(inner, { display: false });
						}
						break;
					}
				}
				if (matchedEnd !== -1) {
					out.push(renderedInline !== undefined ? renderedInline : markdown.slice(i, matchedEnd));
					i = matchedEnd;
					continue;
				}
			}
		}

		out.push(markdown[i]!);
		i += 1;
	}

	return out.join("");
}

export function transformKatipMarkdown(markdown: string, context: MarkdownTransformContext): string {
	if (context.messageType === "user") {
		const trimmed = markdown.trimStart();
		if (!trimmed || trimmed.startsWith("▌") || trimmed.startsWith("**▌") || trimmed.startsWith(">") || trimmed.startsWith("#")) {
			return markdown;
		}
		return `**▌ Siz**  \n${markdown}`;
	}
	if (context.messageType === "assistant-thinking") {
		return formatThinkingBlockquote(markdown);
	}
	if (context.messageType === "assistant") {
		let out = markdown.includes("|") ? cleanEmptyTableHeaders(markdown) : markdown;
		if (out.includes("$")) out = renderMarkdownLatex(out);
		return out;
	}
	return markdown;
}

export function registerKatipMarkdownPolish(pi: ExtensionAPI): void {
	if (typeof pi.registerMarkdownTransformer !== "function") return;
	pi.registerMarkdownTransformer(transformKatipMarkdown);
}
