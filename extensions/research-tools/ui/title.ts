import { basename } from "node:path";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Terminals already wrapped, so repeated brands never double-wrap. */
const brandedTerminals = new WeakSet<object>();

/** A session already named KATIP would otherwise read `KATIP - KATIP: ...`. */
export function collapseBrand(title: string): string {
	return title.replace(/^KATIP - (?=KATIP\b)/, "");
}

/**
 * Mirrors Pi's own terminal title layout (`π - session - dir`) with KATIP in place of π.
 */
export function katipSessionTitle(ctx: Pick<ExtensionContext, "cwd" | "sessionManager">): string {
	const dir = basename(ctx.cwd);
	const sessionName = ctx.sessionManager.getSessionName()?.trim();
	return collapseBrand(sessionName ? `KATIP - ${sessionName} - ${dir}` : `KATIP - ${dir}`);
}

/**
 * Rewrites titles Pi sets itself (`π ...`) at the terminal layer, which extensions cannot configure.
 */
export function brandTerminalTitle(terminal: { setTitle(title: string): void } | undefined): void {
	if (!terminal || brandedTerminals.has(terminal)) return;
	const original = terminal.setTitle.bind(terminal);
	terminal.setTitle = (title: string): void => {
		original(collapseBrand(title.replace(/^π(?=\s|$)/, "KATIP")));
	};
	brandedTerminals.add(terminal);
}

export function installKatipTitle(ctx: ExtensionContext): void {
	if (!ctx.hasUI) return;
	ctx.ui.setTitle(katipSessionTitle(ctx));
}
