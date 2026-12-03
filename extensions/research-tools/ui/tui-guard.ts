export interface TuiOverlayContext {
	mode?: unknown;
	hasUI?: unknown;
	ui?: {
		custom?: unknown;
	};
}

/**
 * Pi 1.4 RPC kipinde `ctx.hasUI === true` ve `typeof ctx.ui.custom === "function"` olur,
 * ancak `ctx.ui.custom()` her zaman anında `undefined` döndürür. Özel TUI katmanlarını
 * yalnızca gerçek `tui` kipinde aç.
 */
export function canUseTuiOverlay(ctx: TuiOverlayContext | undefined): boolean {
	return ctx?.mode === "tui" && ctx.hasUI !== false && typeof ctx.ui?.custom === "function";
}
