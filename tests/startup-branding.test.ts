import assert from "node:assert/strict";
import test from "node:test";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { brandTerminalTitle, katipSessionTitle } from "../extensions/research-tools/ui/title.js";

function mkCtx(
	sessionName: string | undefined,
	cwd = "/home/u/proj",
): Pick<ExtensionContext, "cwd" | "sessionManager"> {
	return { cwd, sessionManager: { getSessionName: () => sessionName } } as unknown as Pick<
		ExtensionContext,
		"cwd" | "sessionManager"
	>;
}

test("katipSessionTitle mirrors Pi layout with KATIP branding", () => {
	assert.equal(katipSessionTitle(mkCtx("tez")), "KATIP - tez - proj");
	assert.equal(katipSessionTitle(mkCtx("  ")), "KATIP - proj");
	assert.equal(katipSessionTitle(mkCtx(undefined)), "KATIP - proj");
	// A session already named KATIP must not read `KATIP - KATIP: ...`.
	assert.equal(katipSessionTitle(mkCtx("KATIP: Katip tam boyut")), "KATIP: Katip tam boyut - proj");
	assert.equal(katipSessionTitle(mkCtx("katipos")), "KATIP - katipos - proj");
});

test("brandTerminalTitle rewrites Pi's π titles idempotently", () => {
	const seen: string[] = [];
	const terminal = { setTitle: (title: string) => { seen.push(title); } };

	brandTerminalTitle(terminal);
	terminal.setTitle("π - a - b");
	terminal.setTitle("π");
	terminal.setTitle("KATIP - a");
	terminal.setTitle("zsh");
	terminal.setTitle("π - KATIP: Katip tam boyut - b");

	assert.deepEqual(seen, ["KATIP - a - b", "KATIP", "KATIP - a", "zsh", "KATIP: Katip tam boyut - b"]);

	// Second call must not double-wrap.
	brandTerminalTitle(terminal);
	terminal.setTitle("π - a - b");
	assert.deepEqual(seen.slice(5), ["KATIP - a - b"]);

	// Unrelated titles are untouched and no terminal is required.
	brandTerminalTitle(undefined);
});
