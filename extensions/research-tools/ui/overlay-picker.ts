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
	/** Seçili öğe için alt detay şeridinde gösterilecek özel 1–2 satırlık önizleme. */
	renderPreview?: (item: OverlayPickerItem<T>, width: number) => string[];
	/** Varsayılan true: seçili öğenin tam açıklamasını/önizlemesini alt bantta gösterir. */
	showDetailBar?: boolean;
	/** Çift tıklama eşiği (ms); testler için ayarlanabilir. */
	doubleClickMs?: number;
}

export interface OverlayMultiPickerOptions<T = string> extends OverlayPickerOptions<T> {
	initialSelected?: readonly T[];
}

type DisplayRow<T> =
	| { kind: "category"; title: string }
	| { kind: "item"; item: OverlayPickerItem<T> };

const DOUBLE_CLICK_DEFAULT_MS = 350;

const ASCII_ONLY_RE = /^[\x00-\x7f]*$/;
const TR_FOLD_ALL_RE = /[ÇĞİIÖŞÜçğıöşü]/g;
const TR_FOLD_ALL_MAP: Readonly<Record<string, string>> = {
	Ç: "c", ç: "c", Ğ: "g", ğ: "g", İ: "i", I: "i", ı: "i",
	Ö: "o", ö: "o", Ş: "s", ş: "s", Ü: "u", ü: "u",
};

export function normalizeSearchText(text: string): string {
	if (ASCII_ONLY_RE.test(text)) return text.toLowerCase().trim();
	if (text.includes("\u0307")) {
		return text.toLocaleLowerCase("tr-TR").replace(TR_FOLD_ALL_RE, (ch) => TR_FOLD_ALL_MAP[ch] ?? ch).trim();
	}
	return text
		.replace(TR_FOLD_ALL_RE, (ch) => TR_FOLD_ALL_MAP[ch] ?? ch)
		.toLowerCase()
		.trim();
}

export function wrapSelectionIndex(cursor: number, delta: number, length: number): number {
	if (length <= 0) return 0;
	return (((cursor + delta) % length) + length) % length;
}

function padLine(content: string, innerWidth: number): string {
	const clipped = visibleWidth(content) > innerWidth ? truncateToWidth(content, innerWidth, "…") : content;
	const gap = Math.max(0, innerWidth - visibleWidth(clipped));
	return `${clipped}${" ".repeat(gap)}`;
}

function wrapToTwoLines(text: string, maxWidth: number): string[] {
	const clean = text.replace(/\s+/gu, " ").trim();
	if (!clean) return [];
	if (visibleWidth(clean) <= maxWidth) return [clean];
	const words = clean.split(" ");
	let first = "";
	let restIdx = 0;
	for (let i = 0; i < words.length; i += 1) {
		const cand = first ? `${first} ${words[i]!}` : words[i]!;
		if (visibleWidth(cand) <= maxWidth) {
			first = cand;
			restIdx = i + 1;
		} else {
			break;
		}
	}
	if (!first) {
		return [truncateToWidth(clean, maxWidth, "…")];
	}
	const secondRaw = words.slice(restIdx).join(" ").trim();
	if (!secondRaw) return [first];
	const second = visibleWidth(secondRaw) > maxWidth ? truncateToWidth(secondRaw, maxWidth, "…") : secondRaw;
	return [first, second];
}

function createPickerCore<T, R>(
	options: OverlayPickerOptions<T>,
	tui: TUI,
	theme: Theme,
	keybindings: KeybindingsManager,
	mode: {
		multiSelect: boolean;
		initialSelected?: readonly T[];
		onConfirmSingle?: (value: T | undefined) => void;
		onConfirmMulti?: (values: T[] | undefined) => void;
	},
): Component & Focusable {
	const searchInput = new Input({
		prompt: "⌕ ",
		placeholder: options.placeholder ?? "Filtrelemek için yazın...",
		placeholderStyle: (s) => theme.fg("dim", s),
	});

	const selectedValues = new Set<T>(mode.initialSelected ?? []);
	const doubleClickMs = options.doubleClickMs ?? DOUBLE_CLICK_DEFAULT_MS;
	const hasAnyDescription = options.items.some((item) => Boolean(item.description?.trim()));
	const detailBarEnabled = options.showDetailBar !== false && (Boolean(options.renderPreview) || hasAnyDescription);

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
	let lastClickRowIndex = -1;
	let lastClickAt = 0;

	const finishCancel = () => {
		if (mode.multiSelect) mode.onConfirmMulti?.(undefined);
		else mode.onConfirmSingle?.(undefined);
	};

	const finishConfirm = (explicitItem?: OverlayPickerItem<T>) => {
		if (mode.multiSelect) {
			const ordered = options.items.filter((it) => selectedValues.has(it.value)).map((it) => it.value);
			mode.onConfirmMulti?.(ordered);
			return;
		}
		const target = explicitItem ?? getSelectedItem();
		mode.onConfirmSingle?.(target?.value);
	};

	const precomputedHaystacks = options.items.map((item) =>
		normalizeSearchText(`${item.category} ${item.label} ${item.description ?? ""} ${item.badge ?? ""}`),
	);

	const rebuildRows = () => {
		const q = normalizeSearchText(searchInput.getValue());
		const filtered = q
			? options.items.filter((_item, idx) => precomputedHaystacks[idx]!.includes(q))
			: options.items;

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

		if (itemRowIndices.length === 0 || selectedCursor < 0) {
			selectedCursor = 0;
		} else if (selectedCursor >= itemRowIndices.length) {
			selectedCursor = itemRowIndices.length - 1;
		}
		scrollTop = 0;
	};

	const invalidate = () => {
		cachedWidth = undefined;
		cachedLines = undefined;
	};

	const setSelectionIndex = (nextIndex: number) => {
		if (itemRowIndices.length === 0) return;
		selectedCursor = Math.max(0, Math.min(itemRowIndices.length - 1, nextIndex));
		invalidate();
		tui.requestRender();
	};

	const moveSelection = (delta: number) => {
		if (itemRowIndices.length === 0) {
			selectedCursor = 0;
			return;
		}
		selectedCursor = wrapSelectionIndex(selectedCursor, delta, itemRowIndices.length);
		invalidate();
		tui.requestRender();
	};

	const getSelectedItem = (): OverlayPickerItem<T> | undefined => {
		const rowIndex = itemRowIndices[selectedCursor];
		const row = rowIndex !== undefined ? rows[rowIndex] : undefined;
		return row?.kind === "item" ? row.item : undefined;
	};

	const toggleCurrentSelection = () => {
		const item = getSelectedItem();
		if (!item) return;
		if (selectedValues.has(item.value)) selectedValues.delete(item.value);
		else selectedValues.add(item.value);
		invalidate();
		tui.requestRender();
	};

	rebuildRows();

	const maxListRows = (): number => {
		const termRows = tui.terminal?.rows ?? 24;
		const reserve = detailBarEnabled ? 2 : 0;
		return Math.max(4, Math.min(14 - reserve, Math.floor(termRows * 0.5) - reserve));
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
			if (focusedValue === value && searchInput.focused === value) return;
			focusedValue = value;
			searchInput.focused = value;
			this.invalidate();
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

			const countTag = mode.multiSelect
				? ` ${selectedValues.size} seçili · ${itemRowIndices.length} öğe `
				: ` ${itemRowIndices.length} öğe `;
			const titleText = ` ◆ ${options.title} `;
			const topFill = Math.max(0, safeW - 2 - visibleWidth(titleText) - visibleWidth(countTag));
			const topBorder = truncateToWidth(
				`${border("╭")}${theme.fg("accent", theme.bold(titleText))}${border("─".repeat(topFill))}${theme.fg(mode.multiSelect && selectedValues.size > 0 ? "success" : "dim", countTag)}${border("╮")}`,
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
					const isChecked = mode.multiSelect && selectedValues.has(row.item.value);
					const checkBox = mode.multiSelect
						? (isChecked ? theme.fg("success", "[✓] ") : theme.fg("dim", "[ ] "))
						: "";
					const prefix = `${isSelected ? theme.fg("accent", "❯ ") : "  "}${checkBox}`;
					const prefixWidth = mode.multiSelect ? 6 : 2;
					const badge = row.item.badge ? ` ${theme.fg("dim", row.item.badge)}` : "";
					const labelColW = Math.min(26, Math.max(12, Math.floor(innerW * 0.34)));
					const clippedLabel = truncateToWidth(row.item.label, labelColW, "…");
					const labelGap = " ".repeat(Math.max(1, labelColW - visibleWidth(clippedLabel) + 1));
					const descBudget = Math.max(0, innerW - prefixWidth - visibleWidth(clippedLabel) - labelGap.length - visibleWidth(badge));
					const descText = row.item.description && descBudget > 4
						? truncateToWidth(row.item.description, descBudget, "…")
						: "";
					const styledLabel = isSelected ? theme.fg("accent", theme.bold(clippedLabel)) : theme.fg("text", clippedLabel);
					const styledDesc = isSelected ? theme.fg("text", descText) : theme.fg("dim", descText);
					const content = `${prefix}${styledLabel}${labelGap}${styledDesc}${badge}`;
					listLines.push(boxRow(isSelected ? theme.bg("selectedBg", padLine(content, innerW)) : content));
				}
			}

			const detailLines: string[] = [];
			if (detailBarEnabled) {
				const activeItem = getSelectedItem();
				if (activeItem) {
					const rawPreview = options.renderPreview
						? options.renderPreview(activeItem, innerW).slice(0, 2)
						: activeItem.description
							? wrapToTwoLines(activeItem.description, innerW)
							: [];
					for (const pLine of rawPreview) {
						detailLines.push(boxRow(theme.fg("muted", pLine)));
					}
				}
			}

			const scrollHint = rows.length > windowSize
				? ` · ${scrollTop + 1}-${sliceEnd}/${rows.length}`
				: "";
			const baseHint = mode.multiSelect
				? "↑↓ Gezin · Space İşaretle · Ctrl+U Temizle · Enter Onayla · Esc Kapat"
				: "↑↓ Gezin · Home/End · Ctrl+U Temizle · Enter Seç · Esc Kapat";
			const footerHint = theme.fg("dim", `${baseHint}${scrollHint}`);
			const bottomBorder = truncateToWidth(`${border("╰")}${border("─".repeat(Math.max(0, safeW - 2)))}${border("╯")}`, safeW, "");

			cachedWidth = safeW;
			cachedLines = [
				topBorder,
				boxRow(inputLine),
				sep,
				...listLines,
				...(detailLines.length > 0 ? [sep, ...detailLines] : []),
				sep,
				boxRow(footerHint),
				bottomBorder,
			];
			return cachedLines;
		},
		handleInput(data: string): void {
			if (keybindings.matches(data, "tui.select.cancel") || matchesKey(data, Key.escape)) {
				finishCancel();
				return;
			}
			if (keybindings.matches(data, "tui.select.confirm") || matchesKey(data, Key.enter)) {
				finishConfirm();
				return;
			}
			if (mode.multiSelect && (data === " " || matchesKey(data, Key.tab))) {
				toggleCurrentSelection();
				return;
			}
			if (matchesKey(data, Key.ctrl("u"))) {
				if (searchInput.getValue().length > 0) {
					searchInput.setValue("");
					lastQuery = "";
					rebuildRows();
					invalidate();
					tui.requestRender();
				}
				return;
			}
			if (matchesKey(data, Key.home)) {
				setSelectionIndex(0);
				return;
			}
			if (matchesKey(data, Key.end)) {
				setSelectionIndex(Math.max(0, itemRowIndices.length - 1));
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
					const cursorIdx = itemRowIndices.indexOf(target.rowIndex);
					if (cursorIdx >= 0) selectedCursor = cursorIdx;
					if (mode.multiSelect) {
						toggleCurrentSelection();
						return { handled: true };
					}
					const now = Date.now();
					if (lastClickRowIndex === target.rowIndex && now - lastClickAt <= doubleClickMs) {
						lastClickRowIndex = -1;
						lastClickAt = 0;
						finishConfirm(target.row.item);
						return { handled: true };
					}
					lastClickRowIndex = target.rowIndex;
					lastClickAt = now;
					invalidate();
					tui.requestRender();
					return { handled: true };
				}
			}
			return undefined;
		},
	};
}

export function createOverlayPickerComponent<T>(
	options: OverlayPickerOptions<T>,
	tui: TUI,
	theme: Theme,
	keybindings: KeybindingsManager,
	done: (result: T | undefined) => void,
): Component & Focusable {
	return createPickerCore<T, T | undefined>(options, tui, theme, keybindings, {
		multiSelect: false,
		onConfirmSingle: done,
	});
}

export function createOverlayMultiPickerComponent<T>(
	options: OverlayMultiPickerOptions<T>,
	tui: TUI,
	theme: Theme,
	keybindings: KeybindingsManager,
	done: (result: T[] | undefined) => void,
): Component & Focusable {
	return createPickerCore<T, T[] | undefined>(options, tui, theme, keybindings, {
		multiSelect: true,
		initialSelected: options.initialSelected,
		onConfirmMulti: done,
	});
}

export interface OverlayInputOptions {
	title: string;
	subtitle?: string;
	placeholder?: string;
	initialValue?: string;
	/** Tab tuşuyla boş alana doldurulacak örnek değer (yoksa placeholder kullanılır). */
	exampleValue?: string;
	/** Canlı girdi doğrulama; hata mesajı dönerse kırmızı satır gösterilir ve Enter engellenir. */
	validate?: (value: string) => string | null | undefined;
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
	let validationError: string | null = options.validate && options.initialValue
		? (options.validate(options.initialValue) ?? null)
		: null;
	let touched = Boolean(options.initialValue);

	const runValidation = () => {
		if (!options.validate) {
			validationError = null;
			return;
		}
		validationError = options.validate(input.getValue()) ?? null;
	};

	const invalidate = () => {
		cachedWidth = undefined;
		cachedLines = undefined;
	};

	const fillExample = (): boolean => {
		const sample = (options.exampleValue ?? options.placeholder ?? "").trim();
		if (!sample || input.getValue().length > 0) return false;
		input.setValue(sample);
		touched = true;
		runValidation();
		invalidate();
		tui.requestRender();
		return true;
	};

	return {
		get focused(): boolean {
			return focusedValue;
		},
		set focused(value: boolean) {
			if (focusedValue === value && input.focused === value) return;
			focusedValue = value;
			input.focused = value;
			this.invalidate();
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
			const tabHint = options.exampleValue || options.placeholder ? " · Tab Örnek" : "";
			const footerHint = theme.fg("dim", `Enter Onayla${tabHint} · Ctrl+U Temizle · Esc İptal`);

			cachedWidth = safeW;
			cachedLines = [
				topBorder,
				...(options.subtitle ? [boxRow(theme.fg("dim", options.subtitle))] : []),
				boxRow(inputLine),
				...(touched && validationError ? [boxRow(theme.fg("error", `✗ ${validationError}`))] : []),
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
				touched = true;
				runValidation();
				if (validationError) {
					invalidate();
					tui.requestRender();
					return;
				}
				done(input.getValue());
				return;
			}
			if (matchesKey(data, Key.tab)) {
				if (fillExample()) return;
			}
			if (matchesKey(data, Key.ctrl("u"))) {
				input.setValue("");
				touched = true;
				runValidation();
				invalidate();
				tui.requestRender();
				return;
			}
			input.handleInput(data);
			touched = true;
			runValidation();
			invalidate();
			tui.requestRender();
		},
		handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
			if (event.type === "click" && event.button === "left") {
				focusedValue = true;
				input.focused = true;
				invalidate();
				tui.requestRender();
				return { handled: true };
			}
			return undefined;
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

export async function openMultiSelectOverlay<T>(
	ctx: ExtensionContext,
	options: OverlayMultiPickerOptions<T>,
): Promise<T[] | undefined> {
	return ctx.ui.custom<T[] | undefined>(
		(tui, theme, keybindings, done) => createOverlayMultiPickerComponent(options, tui, theme, keybindings, done),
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
