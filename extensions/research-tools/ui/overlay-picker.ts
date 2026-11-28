import type { ExtensionContext, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type Focusable,
	Input,
	Key,
	matchesKey,
	truncateToWidth,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	visibleWidth,
} from "@earendil-works/pi-tui";

export interface OverlayPickerItem<T = string> {
	value: T;
	label: string;
	description?: string;
	category: string;
	badge?: string;
}

export interface OverlayPickerOptions<T = string> {
	title: string;
	items: OverlayPickerItem<T>[];
	placeholder?: string;
	emptyMessage?: string;
}

type DisplayRow<T> =
	| { kind: "category"; title: string }
	| { kind: "item"; item: OverlayPickerItem<T> };

const TURKISH_ASCII_MAP: Record<string, string> = {
	ç: "c",
	ğ: "g",
	ı: "i",
	i: "i",
	ö: "o",
	ş: "s",
	ü: "u",
};

export function normalizeSearchText(text: string): string {
	return text
		.toLocaleLowerCase("tr-TR")
		.replace(/[çğıiöşü]/g, (ch) => TURKISH_ASCII_MAP[ch] ?? ch)
		.trim();
}

function padLine(content: string, innerWidth: number): string {
	const clipped = visibleWidth(content) > innerWidth ? truncateToWidth(content, innerWidth, "…") : content;
	const gap = Math.max(0, innerWidth - visibleWidth(clipped));
	return `${clipped}${" ".repeat(gap)}`;
}

export function createOverlayPickerComponent<T>(
	options: OverlayPickerOptions<T>,
	tui: TUI,
	theme: Theme,
	keybindings: KeybindingsManager,
	done: (result: T | undefined) => void,
): Component & Focusable {
	const searchInput = new Input({
		prompt: "⌕ ",
		placeholder: options.placeholder ?? "Filtrelemek için yazın...",
		placeholderStyle: (s) => theme.fg("dim", s),
	});

	let focusedValue = false;
	let lastQuery = "";
	let rows: DisplayRow<T>[] = [];
	let itemRowIndices: number[] = [];
	let selectedCursor = 0;
	let scrollTop = 0;
	let cachedWidth: number | undefined;
	let cachedLines: string[] | undefined;
	let renderedRowsStart = 3;
	let renderedVisibleRows: { rowIndex: number; row: DisplayRow<T> }[] = [];

	const rebuildRows = () => {
		const q = normalizeSearchText(searchInput.getValue());
		const filtered = options.items.filter((item) => {
			if (!q) return true;
			const haystack = normalizeSearchText(`${item.category} ${item.label} ${item.description ?? ""} ${item.badge ?? ""}`);
			return haystack.includes(q);
		});

		const grouped = new Map<string, OverlayPickerItem<T>[]>();
		for (const item of filtered) {
			const list = grouped.get(item.category) ?? [];
			list.push(item);
			grouped.set(item.category, list);
		}

		rows = [];
		itemRowIndices = [];
		for (const [category, items] of grouped) {
			rows.push({ kind: "category", title: category });
			for (const item of items) {
				itemRowIndices.push(rows.length);
				rows.push({ kind: "item", item });
			}
		}

		if (selectedCursor >= itemRowIndices.length) {
			selectedCursor = Math.max(0, itemRowIndices.length - 1);
		}
		scrollTop = 0;
	};

	const invalidate = () => {
		cachedWidth = undefined;
		cachedLines = undefined;
	};

	const moveSelection = (delta: number) => {
		if (itemRowIndices.length === 0) return;
		selectedCursor = (selectedCursor + delta + itemRowIndices.length) % itemRowIndices.length;
		invalidate();
		tui.requestRender();
	};

	const getSelectedItem = (): OverlayPickerItem<T> | undefined => {
		const rowIndex = itemRowIndices[selectedCursor];
		const row = rowIndex !== undefined ? rows[rowIndex] : undefined;
		return row?.kind === "item" ? row.item : undefined;
	};

	rebuildRows();

	const maxListRows = (): number => {
		const termRows = tui.terminal?.rows ?? 24;
		return Math.max(5, Math.min(14, Math.floor(termRows * 0.55)));
	};

	const ensureVisible = (windowSize: number) => {
		const activeRow = itemRowIndices[selectedCursor] ?? 0;
		if (activeRow < scrollTop) {
			scrollTop = Math.max(0, activeRow - 1);
		} else if (activeRow >= scrollTop + windowSize) {
			scrollTop = Math.max(0, activeRow - windowSize + 1);
		}
	};

	return {
		get focused(): boolean {
			return focusedValue;
		},
		set focused(value: boolean) {
			focusedValue = value;
			searchInput.focused = value;
		},
		invalidate,
		render(width: number): string[] {
			const safeW = Math.max(12, Math.floor(width));
			if (cachedLines && cachedWidth === safeW) return cachedLines;

			const innerW = Math.max(4, safeW - 4);
			const border = (s: string) => theme.fg("borderAccent", s);
			const boxRow = (content: string): string => {
				const line = `${border("│")} ${padLine(content, innerW)} ${border("│")}`;
				return visibleWidth(line) > safeW ? truncateToWidth(line, safeW, "") : line;
			};

			const countTag = ` ${itemRowIndices.length} öğe `;
			const titleText = ` ◆ ${options.title} `;
			const topFill = Math.max(0, safeW - 2 - visibleWidth(titleText) - visibleWidth(countTag));
			const topBorder = truncateToWidth(
				`${border("╭")}${theme.fg("accent", theme.bold(titleText))}${border("─".repeat(topFill))}${theme.fg("dim", countTag)}${border("╮")}`,
				safeW,
				"",
			);

			const inputLine = searchInput.render(innerW)[0] ?? "";
			const sep = truncateToWidth(`${border("├")}${border("─".repeat(Math.max(0, safeW - 2)))}${border("┤")}`, safeW, "");

			const windowSize = maxListRows();
			ensureVisible(windowSize);
			const activeRowIndex = itemRowIndices[selectedCursor];
			const sliceEnd = Math.min(rows.length, scrollTop + windowSize);

			const listLines: string[] = [];
			renderedVisibleRows = [];
			renderedRowsStart = 3;

			if (rows.length === 0) {
				listLines.push(boxRow(theme.fg("dim", options.emptyMessage ?? "Eşleşen kayıt bulunamadı.")));
			} else {
				for (let index = scrollTop; index < sliceEnd; index++) {
					const row = rows[index]!;
					renderedVisibleRows.push({ rowIndex: index, row });
					if (row.kind === "category") {
						listLines.push(boxRow(theme.fg("accent", theme.bold(row.title))));
						continue;
					}
					const isSelected = index === activeRowIndex;
					const prefix = isSelected ? theme.fg("accent", "❯ ") : "  ";
					const badge = row.item.badge ? ` ${theme.fg("dim", row.item.badge)}` : "";
					const labelColW = Math.min(26, Math.max(12, Math.floor(innerW * 0.34)));
					const clippedLabel = truncateToWidth(row.item.label, labelColW, "…");
					const labelGap = " ".repeat(Math.max(1, labelColW - visibleWidth(clippedLabel) + 1));
					const descBudget = Math.max(0, innerW - 2 - visibleWidth(clippedLabel) - labelGap.length - visibleWidth(badge));
					const descText = row.item.description && descBudget > 4
						? truncateToWidth(row.item.description, descBudget, "…")
						: "";
					const styledLabel = isSelected ? theme.fg("accent", theme.bold(clippedLabel)) : theme.fg("text", clippedLabel);
					const styledDesc = isSelected ? theme.fg("text", descText) : theme.fg("dim", descText);
					const content = `${prefix}${styledLabel}${labelGap}${styledDesc}${badge}`;
					listLines.push(boxRow(isSelected ? theme.bg("selectedBg", padLine(content, innerW)) : content));
				}
			}

			const scrollHint = rows.length > windowSize
				? ` · ${scrollTop + 1}-${sliceEnd}/${rows.length}`
				: "";
			const footerHint = theme.fg("dim", `↑↓ Gezin · Yazarak filtrele · Enter Seç · Esc Kapat${scrollHint}`);
			const bottomBorder = truncateToWidth(`${border("╰")}${border("─".repeat(Math.max(0, safeW - 2)))}${border("╯")}`, safeW, "");

			cachedWidth = safeW;
			cachedLines = [topBorder, boxRow(inputLine), sep, ...listLines, sep, boxRow(footerHint), bottomBorder];
			return cachedLines;
		},
		handleInput(data: string): void {
			if (keybindings.matches(data, "tui.select.cancel") || matchesKey(data, Key.escape)) {
				done(undefined);
				return;
			}
			if (keybindings.matches(data, "tui.select.confirm") || matchesKey(data, Key.enter)) {
				done(getSelectedItem()?.value);
				return;
			}
			if (keybindings.matches(data, "tui.select.up") || matchesKey(data, Key.up)) {
				moveSelection(-1);
				return;
			}
			if (keybindings.matches(data, "tui.select.down") || matchesKey(data, Key.down)) {
				moveSelection(1);
				return;
			}
			if (matchesKey(data, Key.pageUp)) {
				moveSelection(-5);
				return;
			}
			if (matchesKey(data, Key.pageDown)) {
				moveSelection(5);
				return;
			}

			searchInput.handleInput(data);
			const nextQuery = searchInput.getValue();
			if (nextQuery !== lastQuery) {
				lastQuery = nextQuery;
				rebuildRows();
			}
			invalidate();
			tui.requestRender();
		},
		handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
			if (event.type === "wheel" && typeof event.wheelDelta === "number") {
				moveSelection(event.wheelDelta > 0 ? 1 : -1);
				return { handled: true };
			}
			if (event.type === "click" && event.button === "left") {
				const listOffset = event.y - renderedRowsStart;
				const target = listOffset >= 0 ? renderedVisibleRows[listOffset] : undefined;
				if (target?.row.kind === "item") {
					done(target.row.item.value);
					return { handled: true };
				}
			}
			return undefined;
		},
	};
}

export interface OverlayInputOptions {
	title: string;
	subtitle?: string;
	placeholder?: string;
	initialValue?: string;
}

export function createOverlayInputComponent(
	options: OverlayInputOptions,
	tui: TUI,
	theme: Theme,
	keybindings: KeybindingsManager,
	done: (result: string | undefined) => void,
): Component & Focusable {
	const input = new Input({
		prompt: "› ",
		placeholder: options.placeholder ?? "Değer yazın...",
		placeholderStyle: (s) => theme.fg("dim", s),
	});
	if (options.initialValue) {
		input.setValue(options.initialValue);
	}

	let focusedValue = false;
	let cachedWidth: number | undefined;
	let cachedLines: string[] | undefined;

	const invalidate = () => {
		cachedWidth = undefined;
		cachedLines = undefined;
	};

	return {
		get focused(): boolean {
			return focusedValue;
		},
		set focused(value: boolean) {
			focusedValue = value;
			input.focused = value;
		},
		invalidate,
		render(width: number): string[] {
			const safeW = Math.max(16, Math.floor(width));
			if (cachedLines && cachedWidth === safeW) return cachedLines;

			const innerW = Math.max(6, safeW - 4);
			const border = (s: string) => theme.fg("borderAccent", s);
			const boxRow = (content: string): string => {
				const line = `${border("│")} ${padLine(content, innerW)} ${border("│")}`;
				return visibleWidth(line) > safeW ? truncateToWidth(line, safeW, "") : line;
			};

			const titleText = ` ◆ ${options.title} `;
			const topFill = Math.max(0, safeW - 2 - visibleWidth(titleText));
			const topBorder = truncateToWidth(
				`${border("╭")}${theme.fg("accent", theme.bold(titleText))}${border("─".repeat(topFill))}${border("╮")}`,
				safeW,
				"",
			);
			const sep = truncateToWidth(
				`${border("├")}${border("─".repeat(Math.max(0, safeW - 2)))}${border("┤")}`,
				safeW,
				"",
			);
			const bottomBorder = truncateToWidth(
				`${border("╰")}${border("─".repeat(Math.max(0, safeW - 2)))}${border("╯")}`,
				safeW,
				"",
			);

			const inputLine = input.render(innerW)[0] ?? "";
			const footerHint = theme.fg("dim", "Enter Onayla · Esc İptal");

			cachedWidth = safeW;
			cachedLines = [
				topBorder,
				...(options.subtitle ? [boxRow(theme.fg("dim", options.subtitle))] : []),
				boxRow(inputLine),
				sep,
				boxRow(footerHint),
				bottomBorder,
			];
			return cachedLines;
		},
		handleInput(data: string): void {
			if (keybindings.matches(data, "tui.select.cancel") || matchesKey(data, Key.escape)) {
				done(undefined);
				return;
			}
			if (keybindings.matches(data, "tui.select.confirm") || matchesKey(data, Key.enter)) {
				done(input.getValue());
				return;
			}
			input.handleInput(data);
			invalidate();
			tui.requestRender();
		},
	};
}

export async function openCommandInputOverlay(
	ctx: ExtensionContext,
	options: OverlayInputOptions,
): Promise<string | undefined> {
	return ctx.ui.custom<string | undefined>(
		(tui, theme, keybindings, done) => createOverlayInputComponent(options, tui, theme, keybindings, done),
		{
			overlay: true,
			overlayOptions: {
				width: "78%",
				minWidth: 44,
				maxHeight: "45%",
				anchor: "center",
				margin: 1,
			},
		},
	);
}

export async function openSearchableOverlay<T>(
	ctx: ExtensionContext,
	options: OverlayPickerOptions<T>,
): Promise<T | undefined> {
	return ctx.ui.custom<T | undefined>(
		(tui, theme, keybindings, done) => createOverlayPickerComponent(options, tui, theme, keybindings, done),
		{
			overlay: true,
			overlayOptions: {
				width: "86%",
				minWidth: 46,
				maxHeight: "78%",
				anchor: "center",
				margin: 1,
			},
		},
	);
}
