import type { ExtensionAPI, ExtensionContext, InputEventResult } from "@earendil-works/pi-coding-agent";

import {
	LITERATUR_MODES,
	listWorkspaceDocuments,
	listWorkspaceOutputSlugs,
	listWorkspaceThesisSlugs,
	validatePromptCommandInput,
	type CommandGuideSpec,
	type CommandModeOption,
} from "./command-guide-catalog.js";
import { openCommandInputOverlay, openSearchableOverlay } from "./overlay-picker.js";

const MANUAL_ENTRY_OPTION = "Elle yol veya konu gir...";
const DOCUMENT_COMMANDS = new Set(["ozetle", "incele", "denetle", "tekrarla"]);

function canUseOverlay(ctx: ExtensionContext): boolean {
	return typeof ctx.ui?.custom === "function";
}

function formatModeChoice(mode: CommandModeOption): string {
	return `${mode.value} — ${mode.description}`;
}

function parseModeChoice(
	choice: string | undefined,
	modes: readonly CommandModeOption[],
): string | undefined {
	if (!choice) return undefined;
	const trimmed = choice.trim();
	const direct = modes.find(
		(m) =>
			trimmed === m.value ||
			trimmed === m.label ||
			trimmed.startsWith(`${m.value} —`) ||
			trimmed.startsWith(`${m.value} `),
	);
	if (direct) return direct.value;
	const prefix = trimmed.split(/\s+/, 1)[0];
	return modes.find((m) => m.value === prefix)?.value;
}

function extractValidMode(args: string, modes: readonly CommandModeOption[]): string | undefined {
	for (const token of args.split(/\s+/).filter(Boolean)) {
		const match = token.match(/^kip:(.+)$/i);
		if (!match) continue;
		const candidate = match[1].toLowerCase();
		const found = modes.find(
			(m) =>
				m.value.toLowerCase() === candidate ||
				(m.aliases?.some((alias) => alias.toLowerCase() === candidate) ?? false),
		);
		if (found) return found.value;
	}
	return undefined;
}

function formatNonUiMessage(
	command: string,
	guide: CommandGuideSpec,
	status: "missing_arg" | "invalid_mode",
	invalidMode?: string,
): string {
	if (status === "invalid_mode") {
		const validModes = (guide.modes ?? LITERATUR_MODES).map((m) => m.value).join(", ");
		return `/${command}: geçersiz kip "${invalidMode ?? ""}". Geçerliler: ${validModes}. Kullanım: ${guide.usage}`;
	}
	return `/${command} komutu için zorunlu argüman eksik. Kullanım: ${guide.usage} (Örnek: ${guide.example})`;
}

async function promptForModeChoice(
	ctx: ExtensionContext,
	title: string,
	modes: readonly CommandModeOption[],
): Promise<string | undefined> {
	if (canUseOverlay(ctx)) {
		return openSearchableOverlay<string>(ctx, {
			title,
			placeholder: "Kip ara (hizli, kapsam, sistemli, kulliyat, guncelle)...",
			items: modes.map((mode) => ({
				value: mode.value,
				label: `kip:${mode.label}`,
				description: mode.description,
				category: "Tarama Kipleri",
			})),
		});
	}
	if (typeof ctx.ui?.select !== "function") return undefined;
	const pickedRaw = await ctx.ui.select(title, modes.map(formatModeChoice));
	return parseModeChoice(pickedRaw, modes);
}

async function promptForManualInput(
	ctx: ExtensionContext,
	title: string,
	placeholder: string,
	subtitle?: string,
): Promise<string | undefined> {
	if (canUseOverlay(ctx)) {
		const value = await openCommandInputOverlay(ctx, {
			title,
			subtitle,
			placeholder,
		});
		const trimmed = value?.trim();
		return trimmed ? trimmed : undefined;
	}
	if (typeof ctx.ui?.input !== "function") return undefined;
	const value = await ctx.ui.input(title, placeholder);
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
}

async function promptForCandidateOrManual(
	ctx: ExtensionContext,
	title: string,
	candidates: string[],
	inputTitle: string,
	placeholder: string,
	category = "Çalışma Alanı Kaynakları",
): Promise<string | undefined> {
	if (candidates.length > 0 && canUseOverlay(ctx)) {
		const picked = await openSearchableOverlay<string>(ctx, {
			title,
			placeholder: "Belge veya slug filtreleyin...",
			items: [
				...candidates.map((item) => ({
					value: item,
					label: item,
					description: "Çalışma alanından seç",
					category,
				})),
				{
					value: MANUAL_ENTRY_OPTION,
					label: MANUAL_ENTRY_OPTION,
					description: "Özel dosya yolu, URL veya konu yazın",
					category: "Diğer",
				},
			],
		});
		if (!picked) return undefined;
		if (picked === MANUAL_ENTRY_OPTION) {
			return promptForManualInput(ctx, inputTitle, placeholder);
		}
		const trimmed = picked.trim();
		return trimmed ? trimmed : undefined;
	}
	if (candidates.length > 0 && typeof ctx.ui?.select === "function") {
		const picked = await ctx.ui.select(title, [...candidates, MANUAL_ENTRY_OPTION]);
		if (!picked) return undefined;
		if (picked === MANUAL_ENTRY_OPTION) {
			return promptForManualInput(ctx, inputTitle, placeholder);
		}
		const trimmed = picked.trim();
		return trimmed ? trimmed : undefined;
	}
	return promptForManualInput(ctx, inputTitle, placeholder);
}

async function resolveLiteraturTopic(
	ctx: ExtensionContext,
	guide: CommandGuideSpec,
	mode: string,
): Promise<string | undefined> {
	if (mode === "guncelle") {
		const slugs = listWorkspaceOutputSlugs(ctx.cwd);
		return promptForCandidateOrManual(
			ctx,
			"/literatur (kip:guncelle) — Çıktı Seçin",
			slugs,
			"/literatur (kip:guncelle) — Konu veya Slug",
			guide.example,
			"Mevcut Literatür Çıktıları",
		);
	}
	const inputTitle =
		mode === "kulliyat"
			? `/literatur (kip:${mode}) — Yazar, Laboratuvar veya Kurum`
			: `/literatur (${mode === "konu" ? "varsayılan" : `kip:${mode}`}) — Konu Girin`;
	return promptForManualInput(
		ctx,
		inputTitle,
		guide.example,
		`Örnek: ${guide.example}`,
	);
}

function buildLiteraturCommand(topic: string, mode: string): string {
	return mode === "konu" ? `/literatur ${topic}` : `/literatur ${topic} kip:${mode}`;
}

export async function handlePromptCommandInput(
	event: { text: string; source?: string },
	ctx: ExtensionContext,
): Promise<InputEventResult> {
	if (event.source === "extension" || !event.text.trimStart().startsWith("/")) {
		return { action: "continue" };
	}

	const validation = validatePromptCommandInput(event.text);
	if (!validation || validation.status === "ok") {
		return { action: "continue" };
	}

	if (!ctx.hasUI) {
		ctx.ui?.notify?.(
			formatNonUiMessage(
				validation.command,
				validation.guide,
				validation.status,
				validation.invalidMode,
			),
			"warning",
		);
		return { action: "handled" };
	}

	const { command, guide, status } = validation;

	if (status === "invalid_mode") {
		const modes = guide.modes ?? LITERATUR_MODES;
		if (!canUseOverlay(ctx) && typeof ctx.ui?.select !== "function") {
			ctx.ui?.notify?.(
				formatNonUiMessage(command, guide, "invalid_mode", validation.invalidMode),
				"warning",
			);
			return { action: "handled" };
		}

		const pickedMode = await promptForModeChoice(
			ctx,
			`Geçersiz kip "${validation.invalidMode ?? ""}" — Geçerli Kip Seçin`,
			modes,
		);
		if (!pickedMode) {
			return { action: "handled" };
		}

		const cleanArgs = validation.cleanArgsWithoutInvalidMode?.trim() ?? "";
		if (cleanArgs) {
			return {
				action: "transform",
				text: `/${command} ${cleanArgs} kip:${pickedMode}`,
			};
		}

		const topic = await resolveLiteraturTopic(ctx, guide, pickedMode);
		if (!topic) {
			return { action: "handled" };
		}
		return {
			action: "transform",
			text: buildLiteraturCommand(topic, pickedMode),
		};
	}

	if (command === "literatur") {
		const modes = guide.modes ?? LITERATUR_MODES;
		let mode = extractValidMode(validation.args, modes);
		if (!mode) {
			if (!canUseOverlay(ctx) && typeof ctx.ui?.select !== "function") {
				ctx.ui?.notify?.(formatNonUiMessage(command, guide, "missing_arg"), "warning");
				return { action: "handled" };
			}
			mode = await promptForModeChoice(
				ctx,
				"/literatur — Tarama Kipi Seçin",
				modes,
			);
			if (!mode) {
				return { action: "handled" };
			}
		}

		const topic = await resolveLiteraturTopic(ctx, guide, mode);
		if (!topic) {
			return { action: "handled" };
		}
		return {
			action: "transform",
			text: buildLiteraturCommand(topic, mode),
		};
	}

	if (DOCUMENT_COMMANDS.has(command) || command === "tez") {
		const candidates =
			command === "tez"
				? Array.from(
						new Set([
							...listWorkspaceThesisSlugs(ctx.cwd),
							...listWorkspaceOutputSlugs(ctx.cwd),
						]),
					)
				: listWorkspaceDocuments(ctx.cwd);
		const arg = await promptForCandidateOrManual(
			ctx,
			`/${command} için kaynak veya belge seçin:`,
			candidates,
			`/${command} için ${guide.shortHint}`,
			guide.example,
		);
		if (!arg) {
			return { action: "handled" };
		}
		return {
			action: "transform",
			text: `/${command} ${arg}`,
		};
	}

	const value = await promptForManualInput(
		ctx,
		`/${command} için ${guide.shortHint}`,
		guide.example,
	);
	if (!value) {
		return { action: "handled" };
	}
	return {
		action: "transform",
		text: `/${command} ${value}`,
	};
}

export function registerKatipCommandWizard(pi: ExtensionAPI): void {
	pi.on("input", handlePromptCommandInput);
}
