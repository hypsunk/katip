import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { createStatFileCache } from "../shared.js";
import { openSearchableOverlay } from "./overlay-picker.js";
import { canUseTuiOverlay } from "./tui-guard.js";

const SERVICE_TIER_CACHE = createStatFileCache<KatipServiceTier | undefined>(8);
const TIER_SUPPORTED_PROVIDERS = new Set(["openai", "openai-codex", "anthropic"]);

const KATIP_SERVICE_TIERS = [
	"auto",
	"default",
	"flex",
	"priority",
	"standard_only",
] as const;

type KatipServiceTier = (typeof KATIP_SERVICE_TIERS)[number];

const SERVICE_TIER_SET = new Set<string>(KATIP_SERVICE_TIERS);
const OPENAI_SERVICE_TIERS = new Set<KatipServiceTier>(["auto", "default", "flex", "priority"]);
const ANTHROPIC_SERVICE_TIERS = new Set<KatipServiceTier>(["auto", "standard_only"]);

type CommandContext = Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1];

type SelectOption<T> = {
	label: string;
	value: T;
};

function resolveKatipSettingsPath(): string {
	return resolve(getAgentDir(), "settings.json");
}

function normalizeServiceTier(value: string | undefined): KatipServiceTier | undefined {
	if (!value) return undefined;
	const normalized = value.trim().toLowerCase();
	return SERVICE_TIER_SET.has(normalized) ? (normalized as KatipServiceTier) : undefined;
}

// serviceTier is KATIP's key; Pi's SettingsManager has no getter or setter for it, so it is read and written directly.
function getConfiguredServiceTier(settingsPath: string): KatipServiceTier | undefined {
	return SERVICE_TIER_CACHE.get(settingsPath, () => {
		try {
			const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as { serviceTier?: string };
			return normalizeServiceTier(parsed.serviceTier);
		} catch {
			return undefined;
		}
	});
}

function setConfiguredServiceTier(settingsPath: string, tier: KatipServiceTier | undefined): void {
	let settings: Record<string, unknown> = {};
	try {
		settings = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
	} catch {}

	if (tier) {
		settings.serviceTier = tier;
	} else {
		delete settings.serviceTier;
	}

	writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n", "utf8");
	SERVICE_TIER_CACHE.invalidate(settingsPath);
}

function resolveActiveServiceTier(settingsPath: string): KatipServiceTier | undefined {
	return normalizeServiceTier(process.env.KATIP_SERVICE_TIER) ?? getConfiguredServiceTier(settingsPath);
}

function resolveProviderServiceTier(
	provider: string | undefined,
	tier: KatipServiceTier | undefined,
): KatipServiceTier | undefined {
	if (!provider || !tier) return undefined;
	if ((provider === "openai" || provider === "openai-codex") && OPENAI_SERVICE_TIERS.has(tier)) {
		return tier;
	}
	if (provider === "anthropic" && ANTHROPIC_SERVICE_TIERS.has(tier)) {
		return tier;
	}
	return undefined;
}

async function selectOption<T>(
	ctx: CommandContext,
	title: string,
	options: SelectOption<T>[],
): Promise<T | undefined> {
	const selected = await ctx.ui.select(
		title,
		options.map((option) => option.label),
	);
	if (!selected) return undefined;
	return options.find((option) => option.label === selected)?.value;
}

function parseRequestedTier(rawArgs: string): KatipServiceTier | null | undefined {
	const trimmed = rawArgs.trim();
	if (!trimmed) return undefined;
	if (trimmed === "temizle") return null;
	return normalizeServiceTier(trimmed);
}

const SERVICE_TIER_COMPLETIONS = [
	{ value: "auto", label: "auto", description: "Sağlayıcı varsayılanını kullanır (OpenAI / Anthropic)" },
	{ value: "default", label: "default", description: "Standart hizmet katmanı (OpenAI)" },
	{ value: "flex", label: "flex", description: "Düşük maliyetli esnek katman (OpenAI)" },
	{ value: "priority", label: "priority", description: "Düşük gecikmeli öncelikli katman (OpenAI)" },
	{ value: "standard_only", label: "standard_only", description: "Yalnızca standart kapasite (Anthropic)" },
	{ value: "temizle", label: "temizle", description: "Kayıtlı hizmet katmanı tercihini kaldırır" },
] as const;

function syncTierStatusBadge(ctx: CommandContext, tier: KatipServiceTier | undefined): void {
	const ui = ctx.ui as { setStatus?: (key: string, value: string | undefined) => void };
	ui?.setStatus?.("katip-tier", tier ? `Katman: ${tier}` : undefined);
}

export function registerServiceTierControls(pi: ExtensionAPI): void {
	pi.on("session_start", (_event, ctx) => {
		const activeTier = resolveActiveServiceTier(resolveKatipSettingsPath());
		const ui = ctx.ui as { setStatus?: (key: string, value: string | undefined) => void };
		ui?.setStatus?.("katip-tier", activeTier ? `Katman: ${activeTier}` : undefined);
	});

	pi.on("before_provider_request", (event, ctx) => {
		if (!ctx.model || !TIER_SUPPORTED_PROVIDERS.has(ctx.model.provider) || !event.payload || typeof event.payload !== "object") {
			return;
		}

		const activeTier = resolveActiveServiceTier(resolveKatipSettingsPath());
		const providerTier = resolveProviderServiceTier(ctx.model.provider, activeTier);
		if (!providerTier) {
			return;
		}

		return {
			...(event.payload as Record<string, unknown>),
			service_tier: providerTier,
		};
	});

	pi.registerCommand("hizmet-katmani", {
		description: "Desteklenen modeller için sağlayıcı hizmet katmanı tercihini gösterir veya ayarlar.",
		getArgumentCompletions: (prefix: string) => {
			const trimmedStart = prefix.trimStart();
			if (/\s/u.test(trimmedStart)) return null;
			const needle = trimmedStart.toLowerCase();
			const matches = SERVICE_TIER_COMPLETIONS.filter((item) => !needle || item.value.startsWith(needle));
			return matches.length > 0 ? [...matches] : null;
		},
		handler: async (args, ctx) => {
			const settingsPath = resolveKatipSettingsPath();
			const requested = parseRequestedTier(args);

			if ((requested === undefined && !args.trim()) || args.trim().toLowerCase() === "durum") {
				const isNonTuiMode = Boolean(ctx.mode && ctx.mode !== "tui");
				const current = getConfiguredServiceTier(settingsPath);
				if (!ctx.hasUI || isNonTuiMode || args.trim().toLowerCase() === "durum") {
					ctx.ui.notify(current ? `Mevcut hizmet katmanı: ${current}` : "Mevcut hizmet katmanı: ayarlanmadı", "info");
					return;
				}
				let selected: KatipServiceTier | null | undefined;
				if (canUseTuiOverlay(ctx)) {
					selected = await openSearchableOverlay<KatipServiceTier | null>(ctx as unknown as ExtensionContext, {
						title: "Sağlayıcı Hizmet Katmanı",
						placeholder: "Katman filtrele...",
						items: [
							...SERVICE_TIER_COMPLETIONS.filter((c) => c.value !== "temizle").map((c) => ({
								value: c.value as KatipServiceTier,
								label: c.label,
								description: c.description,
								badge: c.value === current ? "mevcut" : undefined,
								category: "Hizmet Katmanları",
							})),
							{
								value: null,
								label: "temizle",
								description: "Kayıtlı hizmet katmanı tercihini kaldırır",
								badge: !current ? "mevcut" : undefined,
								category: "Sıfırla",
							},
						],
					});
				} else {
					selected = await selectOption(
						ctx,
						"Hizmet katmanı seçin",
						[
							{ label: current ? `temizle (mevcut: ${current})` : "temizle (mevcut)", value: null },
							...KATIP_SERVICE_TIERS.map((tier) => ({
								label: tier === current ? `${tier} (mevcut)` : tier,
								value: tier,
							})),
						],
					);
				}
				if (selected === undefined) return;
				if (selected === null) {
					setConfiguredServiceTier(settingsPath, undefined);
					syncTierStatusBadge(ctx, undefined);
					ctx.ui.notify("Hizmet katmanı tercihi temizlendi.", "info");
					return;
				}
				setConfiguredServiceTier(settingsPath, selected);
				syncTierStatusBadge(ctx, selected);
				ctx.ui.notify(`Hizmet katmanı ${selected} olarak ayarlandı.`, "info");
				return;
			}

			if (requested === null) {
				setConfiguredServiceTier(settingsPath, undefined);
				syncTierStatusBadge(ctx, undefined);
				ctx.ui.notify("Hizmet katmanı tercihi temizlendi.", "info");
				return;
			}

			if (!requested) {
				ctx.ui.notify("auto, default, flex, priority, standard_only veya temizle kullanın.", "error");
				return;
			}

			setConfiguredServiceTier(settingsPath, requested);
			syncTierStatusBadge(ctx, requested);
			ctx.ui.notify(`Hizmet katmanı ${requested} olarak ayarlandı.`, "info");
		},
	});
}
