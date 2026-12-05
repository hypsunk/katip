import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Pi renders assistant markdown links straight into OSC8 hyperlinks, so the
// terminal hands a relative `outputs/rapor.md` to the OS opener, which cannot
// resolve it. Rewriting the targets to `file://` URLs at message_end keeps the
// visible label and the transcript intact while making the link clickable.

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const WINDOWS_DRIVE = /^[a-z]:[\\/]/i;
const UNC_PATH = /^\\\\/;
// Plain file names are links only when they name a document we plausibly wrote.
const FILE_EXTENSION =
	/\.(?:md|markdown|txt|json|jsonl|pdf|csv|tsv|ya?ml|toml|html?|tsx?|js|mjs|cjs|py|ipynb|png|jpe?g|svg|webp|zip|docx|xlsx|pptx)$/i;
const LOCAL_PREFIX = /^(?:\.{1,2}[\\/]|~(?=[\\/]|$)|(?:outputs|papers|experiments|notes)[\\/])/;

// `![alt](target "title")` and `[label](target)`, with an optional `<target>` form.
const MARKDOWN_LINK = /(!?)\[([^\]]*)\]\((\s*)(<[^>]*>|[^\s()]*)((?:\s+(?:"[^"]*"|'[^']*'))?\s*\))/g;

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})\s*$/;

function windowsFileUrl(target: string): string {
	if (process.platform === "win32") return pathToFileURL(target).href;
	// Keep the drive letter intact when the tests or a session run off Windows.
	return pathToFileURL(`/${target.replace(/\\/g, "/")}`).href;
}

/** Markdown links may use Windows separators even when the host is POSIX. */
function localPath(target: string): string {
	return process.platform === "win32" ? target : target.replace(/\\/g, "/");
}

/**
 * Turns a markdown link target into an absolute `file://` URL when it points at
 * a local document, and returns undefined for anchors, remote schemes, and
 * anything that is not a path.
 */
export function resolveLocalFilePath(href: string, cwd: string): string | undefined {
	let target = href.trim();
	if (target.startsWith("<") && target.endsWith(">")) target = target.slice(1, -1).trim();
	if (!target || target.startsWith("#")) return undefined;

	// `outputs/rapor.md#bulgular` and `?satir=12` keep their suffix on the URL.
	const marker = target.search(/[#?]/);
	const suffix = marker === -1 ? "" : target.slice(marker);
	if (marker !== -1) target = target.slice(0, marker);
	if (!target) return undefined;

	if (WINDOWS_DRIVE.test(target)) return `${windowsFileUrl(target)}${suffix}`;
	if (SCHEME.test(target)) return undefined;
	if (UNC_PATH.test(target)) return `${pathToFileURL(localPath(target)).href}${suffix}`;

	if (target.startsWith("~")) {
		const home = homedir();
		if (target === "~") return `${pathToFileURL(home).href}${suffix}`;
		if (target.startsWith("~/") || target.startsWith("~\\")) {
			return `${pathToFileURL(join(home, localPath(target.slice(2)))).href}${suffix}`;
		}
	}
	if (isAbsolute(target)) return `${pathToFileURL(localPath(target)).href}${suffix}`;
	if (!LOCAL_PREFIX.test(target) && !FILE_EXTENSION.test(target)) return undefined;
	return `${pathToFileURL(resolve(cwd, localPath(target))).href}${suffix}`;
}

function rewriteLinks(text: string, cwd: string): string {
	if (!text.includes("](")) return text;
	return text.replace(
		MARKDOWN_LINK,
		(match, bang: string, label: string, space: string, target: string, tail: string) => {
			const url = resolveLocalFilePath(target, cwd);
			return url ? `${bang}[${label}](${space}${url}${tail}` : match;
		},
	);
}

/** Index of a backtick run of exactly `size` at or after `from`, or -1. */
function closingRun(line: string, from: number, size: number): number {
	for (let index = from; index < line.length; index++) {
		if (line[index] !== "`") continue;
		let end = index;
		while (end < line.length && line[end] === "`") end++;
		if (end - index === size) return index;
		index = end - 1;
	}
	return -1;
}

/** Rewrites links in one line, leaving inline code spans untouched. */
function rewriteInline(line: string, cwd: string): string {
	if (!line.includes("](")) return line;
	if (!line.includes("`")) return rewriteLinks(line, cwd);
	let result = "";
	let index = 0;
	while (index < line.length) {
		const start = line.indexOf("`", index);
		if (start === -1) {
			result += rewriteLinks(line.slice(index), cwd);
			break;
		}
		result += rewriteLinks(line.slice(index, start), cwd);
		let end = start;
		while (end < line.length && line[end] === "`") end++;
		const size = end - start;
		const close = closingRun(line, end, size);
		if (close === -1) {
			// Unmatched backticks render as literal text, so the rest is prose.
			result += rewriteLinks(line.slice(start), cwd);
			break;
		}
		result += line.slice(start, close + size);
		index = close + size;
	}
	return result;
}

/**
 * Rewrites local document links to absolute `file://` URLs, skipping fenced
 * code blocks and inline code so quoted examples stay verbatim.
 */
export function rewriteLocalFileLinks(text: string, cwd: string): string {
	if (!text.includes("](")) return text;
	let fence: { char: string; size: number } | undefined;
	let changed = false;
	const lines = text.split("\n").map((line) => {
		if (fence) {
			const close = FENCE_CLOSE.exec(line);
			const marker = close?.[1];
			if (marker && marker[0] === fence.char && marker.length >= fence.size) fence = undefined;
			return line;
		}
		const open = FENCE_OPEN.exec(line);
		if (open?.[1]) {
			fence = { char: open[1][0]!, size: open[1].length };
			return line;
		}
		const next = rewriteInline(line, cwd);
		if (next !== line) changed = true;
		return next;
	});
	return changed ? lines.join("\n") : text;
}

export function registerLocalLinks(pi: ExtensionAPI): void {
	pi.on("message_end", (event, ctx) => {
		const message = event.message;
		if (message.role !== "assistant") return;
		let changed = false;
		const content = message.content.map((block) => {
			if (block.type !== "text") return block;
			const text = rewriteLocalFileLinks(block.text, ctx.cwd);
			if (text === block.text) return block;
			changed = true;
			return { ...block, text };
		});
		if (!changed) return;
		return { message: { ...message, content } };
	});
}
