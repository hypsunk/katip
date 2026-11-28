import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { registerLocalLinks, resolveLocalFilePath, rewriteLocalFileLinks } from "../extensions/research-tools/ui/local-links.js";

// Resolved against the working directory so the expectations hold on every platform.
const cwd = process.cwd();
const fileUrl = (...parts: string[]) => pathToFileURL(join(cwd, ...parts)).href;

test("relative output paths become absolute file URLs", () => {
	assert.equal(resolveLocalFilePath("outputs/rapor.md", cwd), fileUrl("outputs", "rapor.md"));
	assert.equal(resolveLocalFilePath("./notes/taslak.txt", cwd), fileUrl("notes", "taslak.txt"));
	assert.equal(resolveLocalFilePath("papers\\makale.pdf", cwd), fileUrl("papers", "makale.pdf"));
});

test("windows absolute paths become file URLs", () => {
	for (const target of ["C:\\Users\\ozi_t\\Desktop\\rapor.md", "C:/Users/ozi_t/Desktop/rapor.md"]) {
		const url = resolveLocalFilePath(target, cwd);
		assert.ok(url?.startsWith("file:"), target);
		assert.ok(url?.endsWith("/rapor.md"), target);
	}
});

test("remote schemes, anchors, and file URLs stay untouched", () => {
	for (const target of [
		"https://example.com/rapor.md",
		"http://example.com/rapor.md",
		"mailto:bilgi@example.com",
		"tel:+905551112233",
		"data:text/plain,hi",
		"ftp://example.com/rapor.md",
		"file:///C:/rapor.md",
		"#bolum-2",
		"",
		"   ",
	]) {
		assert.equal(resolveLocalFilePath(target, cwd), undefined, target);
	}
});

test("tilde paths expand to the home directory", () => {
	assert.equal(resolveLocalFilePath("~/notes/x.md", cwd), pathToFileURL(join(homedir(), "notes", "x.md")).href);
	assert.equal(resolveLocalFilePath("~\\notes\\x.md", cwd), pathToFileURL(join(homedir(), "notes", "x.md")).href);
});

test("fenced code blocks keep their links verbatim", () => {
	const backticks = "Bak:\n```md\n[Rapor](outputs/rapor.md)\n```\n[Gerçek](outputs/gercek.md)\n";
	const out = rewriteLocalFileLinks(backticks, cwd);
	assert.ok(out.includes("[Rapor](outputs/rapor.md)"));
	assert.ok(out.includes(`[Gerçek](${fileUrl("outputs", "gercek.md")})`));

	const tildes = "~~~\n[Rapor](outputs/rapor.md)\n~~~\n";
	assert.equal(rewriteLocalFileLinks(tildes, cwd), tildes);
});

test("inline code spans keep their links verbatim", () => {
	const text = "Komut `[Rapor](outputs/rapor.md)` ve ``[X](outputs/x.md)`` kalır.";
	assert.equal(rewriteLocalFileLinks(text, cwd), text);
});

test("labels, titles, and surrounding text are preserved", () => {
	assert.equal(
		rewriteLocalFileLinks('Rapor: [Rapor](outputs/rapor.md "Son rapor") hazır.', cwd),
		`Rapor: [Rapor](${fileUrl("outputs", "rapor.md")} "Son rapor") hazır.`,
	);
	assert.equal(
		rewriteLocalFileLinks("![Grafik](outputs/figur.png)", cwd),
		`![Grafik](${fileUrl("outputs", "figur.png")})`,
	);
	assert.equal(
		rewriteLocalFileLinks("[Bulgular](outputs/rapor.md#bulgular)", cwd),
		`[Bulgular](${fileUrl("outputs", "rapor.md")}#bulgular)`,
	);
});

test("plain words and remote links stay normal links", () => {
	assert.equal(resolveLocalFilePath("foo", cwd), undefined);
	assert.equal(rewriteLocalFileLinks("bkz. foo ve [bar](foo)", cwd), "bkz. foo ve [bar](foo)");
	assert.equal(
		rewriteLocalFileLinks("[site](https://example.com/rapor.md)", cwd),
		"[site](https://example.com/rapor.md)",
	);
});

test("message_end rewrites assistant text blocks only", () => {
	let handler: ((event: unknown, ctx: unknown) => unknown) | undefined;
	registerLocalLinks({ on: (_event: string, fn: typeof handler) => { handler = fn; } } as unknown as ExtensionAPI);

	const message = {
		role: "assistant",
		content: [
			{ type: "text", text: "[R](outputs/r.md)" },
			{ type: "thinking", thinking: "[R](outputs/r.md)" },
		],
	};
	const result = handler!({ message }, { cwd }) as {
		message: { role: string; content: Array<{ type: string; text?: string; thinking?: string }> };
	};
	assert.equal(result.message.role, "assistant");
	assert.equal(result.message.content[0]?.text, `[R](${fileUrl("outputs", "r.md")})`);
	assert.equal(result.message.content[1]?.thinking, "[R](outputs/r.md)");

	assert.equal(handler!({ message: { role: "user", content: "x" } }, { cwd }), undefined);
	assert.equal(handler!({ message: { role: "assistant", content: [{ type: "text", text: "değişiklik yok" }] } }, { cwd }), undefined);
});
