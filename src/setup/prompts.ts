import {
	autocomplete as clackAutocomplete,
	box as clackBox,
	type CANCEL_SYMBOL,
	confirm as clackConfirm,
	intro as clackIntro,
	isCancel,
	log as clackLog,
	MULTISELECT_INSTRUCTIONS,
	multiselect as clackMultiselect,
	note as clackNote,
	outro as clackOutro,
	password as clackPassword,
	select as clackSelect,
	SELECT_INSTRUCTIONS,
	spinner as clackSpinner,
	tasks as clackTasks,
	text as clackText,
	type Option,
	settings as clackSettings,
} from "@clack/prompts";

import { colorEnabled } from "../ui/terminal-core.js";
import { createKatipOutput } from "../ui/theme-output.js";

// One stream for every question: clack's colour names are mapped onto the KATIP
// palette here instead of patching the package or a second renderer.
const output = createKatipOutput();

// clack treats h/j/k/l as arrow keys, so a question typed into a setup menu
// moved the selection (often onto Cancel). Only the arrow keys move it.
for (const key of ["h", "j", "k", "l"]) clackSettings.aliases.delete(key);
SELECT_INSTRUCTIONS.splice(0, SELECT_INSTRUCTIONS.length, "↑/↓: gezinme", "Enter: onaylama");
MULTISELECT_INSTRUCTIONS.splice(0, MULTISELECT_INSTRUCTIONS.length, "↑/↓: gezinme", "Boşluk: seçme", "Enter: onaylama");

export class SetupCancelledError extends Error {
	constructor(message = "kurulum iptal edildi") {
		super(message);
		this.name = "SetupCancelledError";
	}
}

export type PromptSelectOption<T = string> = {
	value: T;
	label: string;
	hint?: string;
};

export function nonInteractiveTerminalMessage(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
	return [
		"katip kurulum için etkileşimli bir terminal gerekir.",
		platform === "win32" && env.MSYSTEM
			? "Git Bash'in varsayılan penceresinde Node soru soramaz: `winpty katip kurulum` çalıştırın veya PowerShell ya da Windows Terminal kullanın."
			: "Komutu bir betik veya yapay zekâ kodlama ajanı üzerinden değil, doğrudan bir terminal penceresinde çalıştırın.",
		"Soruları atlamak için sağlayıcınızın API anahtarı değişkenini (örneğin OPENAI_API_KEY veya ANTHROPIC_API_KEY) ayarlayıp `katip model sec <saglayici/model>` çalıştırın.",
	].join("\n");
}

export function noModelMessage(promptGiven = false): string {
	return [
		"Henüz bir model ayarlanmadığı için KATIP yanıt veremez.",
		"`katip model giris` ile oturum açın veya ANTHROPIC_API_KEY ya da OPENAI_API_KEY ayarlayın; ardından katip komutunu yeniden çalıştırın.",
		...(promptGiven ? ["Sorunuz gönderilmedi."] : []),
	].join("\n");
}

function ensureInteractiveTerminal(): void {
	if (!process.stdin.isTTY || !process.stdout.isTTY) {
		throw new Error(nonInteractiveTerminalMessage());
	}
}

function guardCancelled<T>(value: T | typeof CANCEL_SYMBOL): T {
	if (isCancel(value)) {
		throw new SetupCancelledError();
	}

	return value;
}

export function isInteractiveTerminal(): boolean {
	return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

export async function promptIntro(title: string): Promise<void> {
	ensureInteractiveTerminal();
	clackIntro(title, { output });
}

export async function promptOutro(message: string): Promise<void> {
	ensureInteractiveTerminal();
	clackOutro(message, { output });
}

export async function promptText(
	question: string,
	defaultValue = "",
	placeholder?: string,
	signal?: AbortSignal,
	requiredMessage?: string,
	validate?: (value: string) => string | undefined,
): Promise<string> {
	ensureInteractiveTerminal();

	// An empty answer always skips the field, so the required check runs first
	// and the format check only sees a value the user actually typed.
	const validateInput = requiredMessage || validate
		? (input?: string) => {
			const trimmed = (input ?? "").trim();
			if (requiredMessage && !trimmed) return requiredMessage;
			return validate?.(trimmed);
		}
		: undefined;

	const value = guardCancelled(
		await clackText({
			message: question,
			initialValue: defaultValue || undefined,
			placeholder: placeholder ?? (defaultValue || undefined),
			signal,
			validate: validateInput,
			output,
		}),
	);

	const normalized = String(value ?? "").trim();
	return normalized || defaultValue;
}

export async function promptSecret(
	question: string,
	signal?: AbortSignal,
	validate?: (value: string) => string | undefined,
): Promise<string> {
	ensureInteractiveTerminal();
	const value = guardCancelled(
		await clackPassword({
			message: question,
			signal,
			validate: validate ? (input) => validate((input ?? "").trim()) : undefined,
			output,
		}),
	);
	return String(value ?? "").trim();
}

// API keys are printable ASCII. A key typed with a non-Latin keyboard layout
// fails every request with "Cannot convert argument to a ByteString".
export function validateApiKeyInput(value: string): string | undefined {
	return /^[\x21-\x7e]*$/.test(value)
		? undefined
		: "API anahtarları yalnızca ASCII harf, rakam ve simgelerden oluşur. Klavye giriş dilinizi kontrol edip anahtarı yeniden yapıştırın.";
}

export const INVALID_EMAIL_MESSAGE = "Geçerli bir e-posta adresi girin veya boş bırakarak atlayın.";
export const INVALID_URL_MESSAGE = "Geçerli bir HTTP/HTTPS adresi girin veya boş bırakarak atlayın.";

// An empty answer means "skip"; anything else must look like an address the
// research APIs accept.
export function validateEmailInput(value: string): string | undefined {
	if (!value) return undefined;
	if (/[\s\0]/.test(value)) return INVALID_EMAIL_MESSAGE;
	return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) ? undefined : INVALID_EMAIL_MESSAGE;
}

// Base URLs are stored verbatim, so credentials embedded in one would be saved
// to disk in clear text.
export function validateHttpUrlInput(value: string): string | undefined {
	if (!value) return undefined;
	if (/[\s\0]/.test(value)) return INVALID_URL_MESSAGE;
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return INVALID_URL_MESSAGE;
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return INVALID_URL_MESSAGE;
	if (url.username || url.password) return INVALID_URL_MESSAGE;
	return undefined;
}

export async function promptSelect<T>(
	question: string,
	options: PromptSelectOption<T>[],
	initialValue?: T,
	signal?: AbortSignal,
): Promise<T> {
	ensureInteractiveTerminal();

	const selection = guardCancelled(
		await clackSelect({
			message: question,
			options: options.map((option) => ({
				value: option.value,
				label: option.label,
				hint: option.hint,
			})) as Option<T>[],
			initialValue,
			signal,
			output,
		}),
	);

	return selection;
}

export async function promptChoice(question: string, choices: string[], defaultIndex = 0): Promise<number> {
	const options = choices.map((choice, index) => ({
		value: index,
		label: choice,
	}));
	return promptSelect(question, options, Math.max(0, Math.min(defaultIndex, choices.length - 1)));
}

export async function promptConfirm(question: string, initialValue = true): Promise<boolean> {
	ensureInteractiveTerminal();

	return guardCancelled(
		await clackConfirm({
			message: question,
			initialValue,
			active: "Evet",
			inactive: "Hayır",
			output,
		}),
	);
}

export async function promptMultiSelect<T>(
	question: string,
	options: PromptSelectOption<T>[],
	initialValues: T[] = [],
): Promise<T[]> {
	ensureInteractiveTerminal();

	const selection = guardCancelled(
		await clackMultiselect({
			message: question,
			options: options.map((option) => ({
				value: option.value,
				label: option.label,
				hint: option.hint,
			})) as Option<T>[],
			initialValues,
			required: false,
			output,
		}),
	);

	return selection;
}

export async function promptAutocomplete<T>(
	question: string,
	options: PromptSelectOption<T>[],
	initialValue?: T,
	placeholder = "Filtrelemek için yazın...",
	maxItems = 10,
): Promise<T> {
	ensureInteractiveTerminal();

	const selection = guardCancelled(
		await clackAutocomplete({
			message: question,
			options: options.map((option) => ({
				value: option.value,
				label: option.label,
				hint: option.hint,
			})) as Option<T>[],
			initialValue,
			placeholder,
			maxItems,
			completeOnTab: true,
			output,
		}),
	);

	return selection;
}

function stripAnsi(text: string): string {
	return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

function useRichClackOutput(): boolean {
	return Boolean(process.stdout.isTTY) && colorEnabled(process.stdout);
}

export function cliIntro(title: string): void {
	if (!useRichClackOutput()) {
		console.log(`\n◆ ${title}`);
		return;
	}
	clackIntro(title, { output });
}

export function cliOutro(message: string): void {
	if (!useRichClackOutput()) {
		console.log(`└ ${message}\n`);
		return;
	}
	clackOutro(message, { output });
}

export function cliNote(message: string, title?: string): void {
	if (!useRichClackOutput()) {
		if (title) console.log(`\n[${title}]`);
		console.log(stripAnsi(message));
		return;
	}
	clackNote(message, title, { output });
}

export function cliBox(message: string, title?: string): void {
	if (!useRichClackOutput()) {
		if (title) console.log(`\n${title}`);
		console.log(stripAnsi(message));
		return;
	}
	clackBox(message, title, { output, rounded: true, width: "auto" });
}

export type CliTaskItem = {
	title: string;
	task: () => string | Promise<string> | void | Promise<void>;
	enabled?: boolean;
};

export async function cliTasks(items: CliTaskItem[]): Promise<void> {
	if (useRichClackOutput() && process.env.KATIP_NO_ANIM !== "1" && process.env.TERM !== "dumb") {
		await clackTasks(
			items.map((item) => ({
				title: item.title,
				task: () => item.task(),
				enabled: item.enabled,
			})),
			{ output },
		);
		return;
	}

	for (const item of items) {
		if (item.enabled === false) continue;
		const res = await item.task();
		console.log(`✓ ${stripAnsi(res || item.title)}`);
	}
}

export const cliLog = {
	info(message: string): void {
		if (!useRichClackOutput()) {
			console.log(`  ${stripAnsi(message)}`);
			return;
		}
		clackLog.info(message, { output });
	},
	success(message: string): void {
		if (!useRichClackOutput()) {
			console.log(`✓ ${stripAnsi(message)}`);
			return;
		}
		clackLog.success(message, { output });
	},
	warn(message: string): void {
		if (!useRichClackOutput()) {
			console.log(`⚠ ${stripAnsi(message)}`);
			return;
		}
		clackLog.warn(message, { output });
	},
	error(message: string): void {
		if (!useRichClackOutput()) {
			console.log(`✗ ${stripAnsi(message)}`);
			return;
		}
		clackLog.error(message, { output });
	},
	step(message: string): void {
		if (!useRichClackOutput()) {
			console.log(`\n◆ ${stripAnsi(message)}`);
			return;
		}
		clackLog.step(message, { output });
	},
};

export async function withCliSpinner<T>(
	message: string,
	task: () => Promise<T>,
	doneMessage?: string,
): Promise<T> {
	if (!process.stdout.isTTY) {
		return await task();
	}
	const spin = clackSpinner({ output });
	spin.start(message);
	try {
		const result = await task();
		spin.stop(doneMessage ?? message);
		return result;
	} catch (error) {
		spin.error(error instanceof Error ? error.message : String(error));
		throw error;
	}
}
