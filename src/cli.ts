import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ensureKatipAgentDir } from "./bootstrap/home.js";
import { ensureKatipHome, getDefaultSessionDir, getKatipAgentDir, getKatipHome } from "./config/paths.js";
import { loadCliEnv, type ProjectEnvContext } from "./config/env-file.js";
import {
	canSkipModelRuntimeValidationFast,
	getCurrentModelSpecFast,
	getCurrentModelSpecFromSettings,
	getModelsJsonPathFast,
	hasCompletedSetupFast,
	isKatipSettingsUpToDateFast,
	isLocalModelProviderFast,
	isRecord,
	normalizeThinkingLevel,
	readModelsJsonFast,
	readSettingsJsonFast,
	stripThinkingSuffix,
	type ThinkingLevel,
} from "./pi/settings-fast.js";
import { BUNDLED_PI_PACKAGES, buildPiEnv, findWindowsBash, WINDOWS_BASH_MISSING_NOTICE, type PiRuntimeOptions } from "./pi/runtime.js";
import {
	parseKatipArgs,
	resolveFiniteResearchCommand,
	resolveSubcommandPassthroughArgs,
	type KatipCliArgs,
	type SubcommandPassthroughArgs,
} from "./cli-args.js";
import {
	cliCommandSections,
	readPromptSpecs,
	topLevelCommandNames,
} from "../metadata/commands.mjs";

const TOP_LEVEL_COMMANDS = new Set(topLevelCommandNames);

// Removed commands fail instead of falling through to a chat prompt.
const REMOVED_COMMANDS: Record<string, true> = {
	jobs: true, paper: true, rank: true, serve: true, watch: true,
	chat: true, help: true, setup: true, doctor: true, status: true, packages: true, search: true, update: true,
};
const ALPHA_HUB_PACKAGE_PATH = ["@companion-ai", "alpha-hub"] as const;

export function resolveBundledAlphaCliPath(appRoot: string): string {
	let resolvedPackageAlpha: string | undefined;
	try {
		const requireFromApp = createRequire(resolve(appRoot, "package.json"));
		const packageEntryPath = requireFromApp.resolve("@companion-ai/alpha-hub");
		resolvedPackageAlpha = resolve(dirname(packageEntryPath), "..", "bin", "alpha");
	} catch {
		resolvedPackageAlpha = undefined;
	}
	const candidates = [
		resolvedPackageAlpha,
		resolve(appRoot, "node_modules", ...ALPHA_HUB_PACKAGE_PATH, "bin", "alpha"),
	].filter((candidate): candidate is string => Boolean(candidate));
	const found = candidates.find((candidate) => existsSync(candidate));
	if (!found) {
		throw new Error(`Birlikte gelen alphaXiv komut satırı istemcisi bulunamadı. Aranan yollar: ${candidates.join(", ")}`);
	}
	return found;
}

type AlphaPassthroughArgs = {
	args: string[];
	cwd: string;
};

export function resolveAlphaPassthroughArgs(rawArgs: string[], defaultCwd = process.cwd()): AlphaPassthroughArgs | undefined {
	let cwd = defaultCwd;
	for (let index = 0; index < rawArgs.length; index += 1) {
		const arg = rawArgs[index];
		if (arg === "alpha") {
			return { args: rawArgs.slice(index + 1), cwd };
		}
		if (arg === "--cwd") {
			const next = rawArgs[index + 1];
			if (!next) {
				return undefined;
			}
			cwd = resolve(next);
			index += 1;
			continue;
		}
		if (arg?.startsWith("--cwd=")) {
			cwd = resolve(arg.slice("--cwd=".length));
			continue;
		}
		return undefined;
	}
	return undefined;
}

export async function runBundledAlphaCli(appRoot: string, args: string[], options: { cwd?: string } = {}): Promise<void> {
	const alphaCliPath = resolveBundledAlphaCliPath(appRoot);
	const child = spawn(process.execPath, [alphaCliPath, ...args], {
		cwd: options.cwd ?? process.cwd(),
		stdio: "inherit",
		env: process.env,
	});

	await new Promise<void>((resolvePromise, reject) => {
		child.on("error", reject);
		child.on("exit", (code, signal) => {
			if (signal) {
				process.exitCode = 1;
				console.error(`alpha alt süreci ${signal} sinyaliyle kapandığı için katip alpha sonlandırıldı.`);
				resolvePromise();
				return;
			}
			process.exitCode = code ?? 0;
			resolvePromise();
		});
	});
}

async function handleAlphaCommand(action: string | undefined): Promise<void> {
	const {
		getUserName: getAlphaUserName,
		getValidToken: getValidAlphaToken,
		login: loginAlpha,
		logout: logoutAlpha,
	} = await import("@companion-ai/alpha-hub/lib/auth");

	if (action === "login") {
		const result = await loginAlpha();
		const name =
			result.userInfo &&
			typeof result.userInfo === "object" &&
			"name" in result.userInfo &&
			typeof result.userInfo.name === "string"
				? result.userInfo.name
				: getAlphaUserName();
		console.log(name ? `alphaXiv oturumu açıldı: ${name}` : "alphaXiv oturumu açıldı");
		return;
	}

	if (action === "logout") {
		logoutAlpha();
		console.log("alphaXiv kimlik bilgileri temizlendi");
		return;
	}

	if (!action || action === "status") {
		const { verifyAlphaAuthStatus } = await import("./alpha-auth-status.js");
		const status = await verifyAlphaAuthStatus({ getValidToken: getValidAlphaToken });
		if (status.authenticated) {
			const name = status.name ?? getAlphaUserName();
			console.log(name ? `alphaXiv oturumu açık: ${name}` : "alphaXiv oturumu açık");
		} else {
			console.log("alphaXiv oturumu açık değil");
			process.exitCode = 1;
		}
		return;
	}

	throw new Error(`Bilinmeyen alpha komutu: ${action}`);
}

async function handleModelCommand(subcommand: string | undefined, args: string[], katipSettingsPath: string, katipAuthPath: string): Promise<void> {
	if (!subcommand || subcommand === "liste") {
		const { printModelList } = await import("./model/commands.js");
		await printModelList(katipSettingsPath, katipAuthPath);
		return;
	}

	if (subcommand === "giris") {
		const { authenticateModelProvider, loginModelProvider } = await import("./model/commands.js");
		if (args[0]) {
			// Specific provider given - resolve OAuth vs API-key setup automatically
			await loginModelProvider(katipAuthPath, args[0], katipSettingsPath);
		} else {
			// No provider specified - show auth method choice
			await authenticateModelProvider(katipAuthPath, katipSettingsPath);
		}
		return;
	}

	if (subcommand === "cikis") {
		const { logoutModelProvider } = await import("./model/commands.js");
		await logoutModelProvider(katipAuthPath, args[0]);
		return;
	}

	if (subcommand === "sec") {
		const { selectDefaultModel, setDefaultModelSpec } = await import("./model/commands.js");
		const spec = args[0];
		if (spec) {
			await setDefaultModelSpec(katipSettingsPath, katipAuthPath, spec);
		} else if (process.stdin.isTTY && process.stdout.isTTY) {
			await selectDefaultModel(katipSettingsPath, katipAuthPath);
		} else {
			throw new Error("Kullanım: katip model sec <saglayici/model|saglayici:model>");
		}
		return;
	}

	if (subcommand === "katman") {
		const { getConfiguredServiceTier, normalizeServiceTier, setConfiguredServiceTier } = await import("./model/service-tier.js");
		const requested = args[0];
		if (!requested) {
			console.log(getConfiguredServiceTier(katipSettingsPath) ?? "ayarlanmamış");
			return;
		}

		if (requested === "temizle") {
			setConfiguredServiceTier(katipSettingsPath, undefined);
			console.log("Hizmet katmanı tercihi temizlendi");
			return;
		}

		const tier = normalizeServiceTier(requested);
		if (!tier) {
			throw new Error("Kullanım: katip model katman <auto|default|flex|priority|standard_only|temizle>");
		}

		setConfiguredServiceTier(katipSettingsPath, tier);
		console.log(`Hizmet katmanı ayarlandı: ${tier}`);
		return;
	}

	if (subcommand === "yardim") {
		await printModelHelp();
		return;
	}

	const setHint = /[/:]/.test(subcommand)
		? `\`katip model sec ${subcommand}\` komutunu mu demek istediniz? `
		: subcommand === "kurulum"
			? "Oturum açmak için `katip model giris` komutunu çalıştırın. "
			: "";
	throw new Error(`Bilinmeyen model komutu: ${subcommand}\n${setHint}Model komutlarını görmek için \`katip model yardim\` komutunu çalıştırın.`);
}

async function handleUpdateCommand(piOptions: PiRuntimeOptions, source?: string): Promise<void> {
	const [{ resolvePackageSource, updatePiPackages }, { getKatipUpgradeLines }] = await Promise.all([
		import("./pi/packages.js"),
		import("./system/self-update.js"),
	]);
	try {
		// Bundled packages move with the local KATIP build, not with `pi update`.
		process.exitCode = await updatePiPackages(piOptions, source ? resolvePackageSource(source) : undefined);
	} finally {
		for (const line of getKatipUpgradeLines()) {
			console.log(line);
		}
	}
}

async function printModelHelp(): Promise<void> {
	const [{ printHelpLine }, { printSection }] = await Promise.all([
		import("./commands/help.js"),
		import("./ui/terminal-core.js"),
	]);
	printSection("Model Yönetimi");
	for (const command of cliCommandSections.find((section) => section.title === "Model Yönetimi")?.commands ?? []) {
		printHelpLine(command.usage, command.description);
	}
}

async function handlePackagesCommand(
	subcommand: string | undefined,
	args: string[],
	piOptions: PiRuntimeOptions,
	preloadedSettings?: Record<string, unknown>,
): Promise<void> {
	const [
		{
			installPiPackage,
			listOptionalPackagePresets,
			normalizeOptionalPackagePresetName,
			removePiPackage,
			resolvePackageSource,
		},
		{ printInfo, printSection, tryPrintSimplePanel },
	] = await Promise.all([
		import("./pi/packages.js"),
		import("./ui/terminal-core.js"),
	]);

	const settingsPath = resolve(piOptions.katipAgentDir, "settings.json");
	const fastSettings = preloadedSettings ?? readSettingsJsonFast(settingsPath);
	let packageEntries: unknown[];
	if (fastSettings !== undefined) {
		packageEntries = Array.isArray(fastSettings.packages) ? fastSettings.packages : [];
	} else if (existsSync(settingsPath)) {
		const { SettingsManager } = await import("@earendil-works/pi-coding-agent");
		packageEntries = SettingsManager.create(process.cwd(), piOptions.katipAgentDir, { projectTrusted: false }).getPackages();
	} else {
		packageEntries = [];
	}
	const configuredSources = new Set(
		packageEntries
			.map((entry) => (typeof entry === "string" ? entry : isRecord(entry) && typeof entry.source === "string" ? entry.source : undefined))
			.filter((source): source is string => Boolean(source)),
	);

	if (!subcommand || subcommand === "liste") {
		const panelTitle = "KATIP Paketleri";
		const panelLines = ["Temel paketler KATIP ile birlikte gelir ve onunla güncellenir."];
		if (!tryPrintSimplePanel(panelTitle, panelLines)) {
			const { printPanel } = await import("./ui/terminal.js");
			printPanel(panelTitle, panelLines);
		}
		printSection("Temel Paketler");
		for (const name of BUNDLED_PI_PACKAGES) {
			printInfo(name);
		}
		printSection("İsteğe Bağlı Paketler");
		const optionalPresets = listOptionalPackagePresets();
		for (const preset of optionalPresets) {
			printInfo(`${preset.name}${configuredSources.has(preset.source) ? " (kurulu)" : ""}  ${preset.description}`);
		}
		printInfo(`Kurmak için: katip paketler kur <${optionalPresets.map((preset) => preset.name).join("|")}>`);
		return;
	}

	const remove = subcommand === "kaldir";
	if (subcommand !== "kur" && !remove) {
		throw new Error(`Bilinmeyen paket komutu: ${subcommand}\nKullanım: katip paketler liste, kur <paket> veya kaldir <paket>.`);
	}

	const target = args[0];
	if (!target) {
		throw new Error(`Kullanım: katip paketler ${remove ? "kaldir" : "kur"} <${listOptionalPackagePresets().map((preset) => preset.name).join("|")}>`);
	}

	const presetName = normalizeOptionalPackagePresetName(target);
	if (!presetName) {
		throw new Error(`Bilinmeyen hazır paket: ${target}`);
	}
	const source = resolvePackageSource(presetName);
	if (remove) {
		if (!configuredSources.has(source)) {
			console.log(`${source} kurulu değil`);
			return;
		}
		process.exitCode = await removePiPackage(piOptions, source);
		return;
	}
	if (configuredSources.has(source)) {
		console.log(`${source} zaten kurulu`);
		return;
	}
	process.exitCode = await installPiPackage(piOptions, source);
}

async function handleSearchCommand(subcommand: string | undefined, args: string[]): Promise<void> {
	const { clearSearchConfig, printSearchStatus, searchSetUsage, setSearchProvider } = await import("./search/commands.js");
	if (!subcommand || subcommand === "durum") {
		printSearchStatus();
		return;
	}

	if (subcommand === "ayarla") {
		if (!args[0]) throw new Error(searchSetUsage());
		setSearchProvider(args[0], args[1]);
		return;
	}

	if (subcommand === "temizle") {
		clearSearchConfig();
		return;
	}

	throw new Error(`Bilinmeyen arama komutu: ${subcommand}\nKullanım: katip ara durum, ayarla <saglayici> [api-anahtari] veya temizle.`);
}

function loadPackageVersion(appRoot: string): { version?: string } {
	try {
		return JSON.parse(readFileSync(resolve(appRoot, "package.json"), "utf8")) as { version?: string };
	} catch {
		return {};
	}
}

export function resolveInitialPrompt(
	command: string | undefined,
	rest: string[],
	oneShotPrompt: string | undefined,
	workflowCommands: Set<string>,
): string | undefined {
	if (command && Object.hasOwn(REMOVED_COMMANDS, command)) {
		throw new Error("Bu yönetim komutu artık kullanılamıyor. Geçerli komutlar için `katip yardim` komutunu çalıştırın.");
	}
	if (oneShotPrompt) {
		return oneShotPrompt;
	}
	if (!command) {
		return undefined;
	}
	if (command === "sohbet") {
		return rest.length > 0 ? rest.join(" ") : undefined;
	}
	if (workflowCommands.has(command)) {
		return [`/${command}`, ...rest].join(" ").trim();
	}
	if (!TOP_LEVEL_COMMANDS.has(command)) {
		return [command, ...rest].join(" ");
	}
	return undefined;
}

export function resolvePiPromptOptions(
	command: string | undefined,
	rest: string[],
	oneShotPrompt: string | undefined,
	workflowCommands: Set<string>,
): { oneShotPrompt?: string; initialPrompt?: string } {
	const resolvedPrompt = resolveInitialPrompt(command, rest, oneShotPrompt, workflowCommands);
	if (!resolvedPrompt) {
		return {};
	}
	if (oneShotPrompt) {
		return { oneShotPrompt: resolvedPrompt };
	}
	return { initialPrompt: resolvedPrompt };
}

export function buildLocalModelWorkflowNotice(modelSpec: string, workflowName: string): string {
	return [
		`Uyarı: ${modelSpec} yerel bir sağlayıcı kullanıyor.`,
		`Küçük yerel modeller /${workflowName} komutunun çok adımlı iş akışını atlayıp outputs/ altında dosya oluşturmadan yalnızca sohbet yanıtı verebilir.`,
		"Bu çalıştırma çıktı üretmezse `katip model sec <saglayici/model>` ile daha güçlü, onaylı bir araştırma modeli seçin.",
	].join(" ");
}

export interface WorkflowFlagValues {
	"window-size"?: string | boolean;
	overlap?: string | boolean;
	"tier1-threshold"?: string | boolean;
	"tier2-threshold"?: string | boolean;
}

export function appendWorkflowFlagPositionals(
	command: string | undefined,
	rest: string[],
	values: WorkflowFlagValues,
): string[] {
	if (command !== "ozetle") {
		return rest;
	}

	const appended = [...rest];
	for (const flag of ["window-size", "overlap", "tier1-threshold", "tier2-threshold"] as const) {
		const value = values[flag];
		if (typeof value === "string") {
			appended.push(`--${flag}`, value);
		}
	}
	return appended;
}

export function resolveThinkingConfig(rawValue: string | undefined): {
	defaultThinkingLevel: ThinkingLevel;
	launchThinkingLevel?: ThinkingLevel;
} {
	const explicitThinkingLevel = normalizeThinkingLevel(rawValue);
	return {
		defaultThinkingLevel: explicitThinkingLevel ?? "medium",
		launchThinkingLevel: explicitThinkingLevel,
	};
}

export async function shouldRunInteractiveSetup(
	explicitModelSpec: string | undefined,
	currentModelSpec: string | undefined,
	isInteractiveTerminal: boolean,
	authPath: string,
	fastOptions?: { setupCompleted?: boolean; modelsJson?: Record<string, unknown> | null | undefined },
): Promise<boolean> {
	if (explicitModelSpec || !isInteractiveTerminal) {
		return false;
	}
	if (!currentModelSpec) {
		return true;
	}
	if (canSkipModelRuntimeValidationFast(currentModelSpec, authPath, process.env, fastOptions)) {
		return false;
	}

	const { buildModelStatusSnapshotFromRecords, getModelRecordsPair } = await import("./model/catalog.js");
	const { supported, authenticated } = await getModelRecordsPair(authPath);
	const status = buildModelStatusSnapshotFromRecords(supported, authenticated, stripThinkingSuffix(currentModelSpec));
	return !status.currentValid;
}

export async function hasValidModelAfterSetup(
	settingsPath: string,
	authPath: string,
	explicitModelSpec?: string,
): Promise<boolean> {
	// A saved model string is not proof: the provider may still be unauthenticated or Pro-class.
	const candidate = explicitModelSpec ?? getCurrentModelSpecFast(settingsPath);
	if (!candidate) return false;
	const { buildModelStatusSnapshotFromRecords, getModelRecordsPair } = await import("./model/catalog.js");
	const { supported, authenticated } = await getModelRecordsPair(authPath);
	const status = buildModelStatusSnapshotFromRecords(supported, authenticated, stripThinkingSuffix(candidate));
	return status.currentValid;
}

// The `/kurulum` slash command reads this over the IPC channel the launcher
// opened; a terminal run has no channel and simply returns.
function reportSetupResult(completed: boolean): Promise<void> {
	const send = process.send;
	if (typeof send !== "function" || !process.connected) return Promise.resolve();
	return new Promise<void>((resolvePromise) => {
		try {
			send({ type: "katip.setup.result", completed }, () => {
				try {
					if (process.connected) process.disconnect?.();
				} catch {
					// Already disconnected.
				}
				resolvePromise();
			});
		} catch {
			// A failed send leaves the parent with no verified result, which is the
			// honest outcome; never surface it as a crash.
			resolvePromise();
		}
	});
}

export async function main(): Promise<void> {
	const here = dirname(fileURLToPath(import.meta.url));
	const appRoot = resolve(here, "..");
	const rawArgs = process.argv.slice(2);
	// Alpha ve alt komut passthrough kendi bayraklarını taşır; strict ayrıştırıcıyı atlar.
	const alphaPassthrough = resolveAlphaPassthroughArgs(rawArgs);
	const subcommandPassthrough = !alphaPassthrough ? resolveSubcommandPassthroughArgs(rawArgs) : null;
	let parsedArgs: KatipCliArgs | undefined;
	if ((!alphaPassthrough || alphaPassthrough.args[0] === "status") && !subcommandPassthrough) {
		parsedArgs = parseKatipArgs(rawArgs);
	}
	// Exactly one workspace .env is loaded (plus ~/.katip/.env fallback).
	// Loading the caller's first would shadow `--cwd`'s file with shell-style precedence.
	const projectEnv = loadCliEnv(
		resolve(
			alphaPassthrough && alphaPassthrough.args[0] !== "status"
				? alphaPassthrough.cwd
				: (subcommandPassthrough?.cwd ?? parsedArgs?.values.cwd ?? process.cwd()),
		),
	);
	if (subcommandPassthrough && subcommandPassthrough.command !== "docx") {
		if (subcommandPassthrough.command === "arastirma") {
			const { runResearchCommand } = await import("./commands/research-cli.js");
			process.exitCode = await runResearchCommand({
				subcommand: subcommandPassthrough.subcommand,
				args: subcommandPassthrough.args,
				cwd: subcommandPassthrough.cwd,
				settingsPath: resolve(getKatipAgentDir(), "settings.json"),
				appRoot,
			});
			return;
		}
		const cwd = resolve(subcommandPassthrough.cwd ?? process.cwd());
		const passthroughInput = { subcommand: subcommandPassthrough.subcommand, args: subcommandPassthrough.args, cwd };
		if (subcommandPassthrough.command === "kaynak") {
			const { handleReferencesCommand } = await import("./commands/references.js");
			process.exitCode = await handleReferencesCommand(passthroughInput);
		} else {
			const { handleThesisCommand } = await import("./commands/thesis.js");
			process.exitCode = await handleThesisCommand(passthroughInput);
		}
		return;
	}
	if (parsedArgs) {
		// Sonlu, model çağırmayan yol: ayar ve Pi başlatma uygulanmaz.
		const finite = resolveFiniteResearchCommand(parsedArgs);
		if (finite) {
			const { runResearchCommand } = await import("./commands/research-cli.js");
			process.exitCode = await runResearchCommand({
				...finite,
				settingsPath: resolve(getKatipAgentDir(), "settings.json"),
				appRoot,
			});
			return;
		}
	}
	await runMain({ here, appRoot, alphaPassthrough, parsedArgs, subcommandPassthrough, projectEnv });
}

async function resolveSessionDir(
	workingDir: string,
	katipHome: string,
	katipAgentDir: string,
	katipSettingsPath: string,
	cliSessionDir: string | undefined,
	preloadedGlobalSettings?: Record<string, unknown>,
): Promise<string> {
	const explicit = cliSessionDir ?? process.env.PI_CODING_AGENT_SESSION_DIR;
	if (explicit) return resolve(workingDir, explicit);
	const projectSettingsPath = resolve(workingDir, ".pi", "settings.json");
	if (existsSync(projectSettingsPath)) {
		const projectSettings = readSettingsJsonFast(projectSettingsPath);
		// Skip importing Pi's SettingsManager when strict JSON parses cleanly and defines no sessionDir.
		if (projectSettings === undefined || typeof projectSettings.sessionDir === "string") {
			const { SettingsManager } = await import("@earendil-works/pi-coding-agent");
			return resolve(
				workingDir,
				SettingsManager.create(workingDir, katipAgentDir).getSessionDir() ?? getDefaultSessionDir(katipHome),
			);
		}
	}
	const globalSettings = preloadedGlobalSettings ?? readSettingsJsonFast(katipSettingsPath);
	const configured = typeof globalSettings?.sessionDir === "string" ? globalSettings.sessionDir : undefined;
	return resolve(workingDir, configured ?? getDefaultSessionDir(katipHome));
}

async function ensureKatipSettingsIfNeeded(
	katipSettingsPath: string,
	bundledSettingsPath: string,
	appRoot: string,
	defaultThinkingLevel: ThinkingLevel,
	katipAuthPath: string,
	preloadedCurrent?: Record<string, unknown>,
): Promise<boolean> {
	if (isKatipSettingsUpToDateFast(katipSettingsPath, bundledSettingsPath, appRoot, defaultThinkingLevel, katipAuthPath, preloadedCurrent)) {
		return false;
	}
	const { ensureKatipSettings } = await import("./pi/settings.js");
	await ensureKatipSettings(katipSettingsPath, bundledSettingsPath, appRoot, defaultThinkingLevel, katipAuthPath);
	return true;
}

function providerNeedsCapabilitiesInObject(modelsJson: Record<string, unknown> | null, providerId: string): boolean {
	if (!modelsJson || !isRecord(modelsJson.providers)) return false;
	const provider = modelsJson.providers[providerId];
	const models = isRecord(provider) ? provider.models : undefined;
	if (!Array.isArray(models) || models.length === 0) return false;
	return models.some((model) => !model || typeof model !== "object" || !("reasoning" in model));
}

async function runMain(input: {
	here: string;
	appRoot: string;
	alphaPassthrough?: AlphaPassthroughArgs;
	parsedArgs?: KatipCliArgs;
	subcommandPassthrough?: SubcommandPassthroughArgs | null;
	projectEnv: ProjectEnvContext;
}): Promise<void> {
	const { appRoot } = input;

	if (input.subcommandPassthrough?.command === "docx") {
		const katipHome = getKatipHome();
		const katipAgentDir = getKatipAgentDir(katipHome);
		const sub = input.subcommandPassthrough.subcommand;
		if (sub && sub !== "yardim" && sub !== "--help" && sub !== "-h") {
			ensureKatipHome(katipHome);
			ensureKatipAgentDir(appRoot, katipAgentDir);
		}
		const { handleDocxCommand } = await import("./commands/docx.js");
		process.exitCode = await handleDocxCommand({
			subcommand: sub,
			args: input.subcommandPassthrough.args,
			cwd: resolve(input.subcommandPassthrough.cwd ?? process.cwd()),
			settingsPath: resolve(katipAgentDir, "settings.json"),
			appRoot,
		});
		return;
	}

	const alphaPassthrough = input.alphaPassthrough;
	if (alphaPassthrough && alphaPassthrough.args[0] !== "status") {
		await runBundledAlphaCli(appRoot, alphaPassthrough.args, { cwd: alphaPassthrough.cwd });
		return;
	}

	const resolvedArgs = input.parsedArgs ?? parseKatipArgs(process.argv.slice(2));
	const { values, positionals } = resolvedArgs;
	const [command, ...rest] = positionals;

	if (values.help) {
		const { isFullHelpRequested, printHelp } = await import("./commands/help.js");
		printHelp(appRoot, { showAll: isFullHelpRequested(values, positionals) });
		return;
	}

	if (values.version) {
		const katipVersion = loadPackageVersion(appRoot).version;
		if (katipVersion) {
			console.log(katipVersion);
			return;
		}
		throw new Error("Kurulu KATIP sürümü belirlenemedi.");
	}

	if (!values.export && !values["alpha-login"] && !values["alpha-logout"] && !values["alpha-status"] && values.devam === undefined) {
		if (command && Object.hasOwn(REMOVED_COMMANDS, command)) {
			console.error(`\`katip ${command}\` komutu artık kullanılamıyor. Geçerli komutları görmek için \`katip yardim\` komutunu çalıştırın.`);
			process.exitCode = 1;
			return;
		}
		if (command === "yardim") {
			const { isFullHelpRequested, printHelp } = await import("./commands/help.js");
			printHelp(appRoot, { showAll: isFullHelpRequested(values, rest) });
			return;
		}
		if (command === "model" && rest[0] === "yardim") {
			await printModelHelp();
			return;
		}
	}

	const bundledSettingsPath = resolve(appRoot, ".katip", "settings.json");
	const katipHome = getKatipHome();
	const katipAgentDir = getKatipAgentDir(katipHome);
	ensureKatipHome(katipHome);
	ensureKatipAgentDir(appRoot, katipAgentDir);

	const workingDir = resolve(values.cwd ?? process.cwd());
	const katipSettingsPath = resolve(katipAgentDir, "settings.json");
	const katipAuthPath = resolve(katipAgentDir, "auth.json");
	let cachedSettings = readSettingsJsonFast(katipSettingsPath);
	// Pi's order: --session-dir, then PI_CODING_AGENT_SESSION_DIR, then the sessionDir
	// setting; KATIP's own default comes last.
	const sessionDir = await resolveSessionDir(workingDir, katipHome, katipAgentDir, katipSettingsPath, values["session-dir"], cachedSettings);
	const { defaultThinkingLevel, launchThinkingLevel } = resolveThinkingConfig(values.thinking ?? process.env.KATIP_THINKING);
	const getKatipVersion = (() => {
		let loaded: string | undefined;
		let done = false;
		return () => {
			if (!done) {
				loaded = loadPackageVersion(appRoot).version;
				done = true;
			}
			return loaded;
		};
	})();
	const piOptions: PiRuntimeOptions = {
		appRoot,
		workingDir,
		sessionDir,
		katipAgentDir: katipAgentDir,
		get katipVersion() {
			return getKatipVersion();
		},
		projectEnv: input.projectEnv,
	};

	const settingsRewritten = await ensureKatipSettingsIfNeeded(
		katipSettingsPath,
		bundledSettingsPath,
		appRoot,
		defaultThinkingLevel,
		katipAuthPath,
		cachedSettings,
	);
	if (settingsRewritten) {
		cachedSettings = readSettingsJsonFast(katipSettingsPath);
	}

	if (values.export) {
		const { runPi } = await import("./pi/launch.js");
		process.exitCode = await runPi(piOptions, ["--export", values.export, ...positionals], buildPiEnv(piOptions));
		return;
	}

	if (values["alpha-login"]) {
		await handleAlphaCommand("login");
		return;
	}

	if (values["alpha-logout"]) {
		await handleAlphaCommand("logout");
		return;
	}

	if (values["alpha-status"]) {
		await handleAlphaCommand("status");
		return;
	}

	if (command && Object.hasOwn(REMOVED_COMMANDS, command)) {
		console.error(`\`katip ${command}\` komutu artık kullanılamıyor. Geçerli komutları görmek için \`katip yardim\` komutunu çalıştırın.`);
		process.exitCode = 1;
		return;
	}

	const resume = values.devam !== undefined
		? (await import("./commands/research.js")).validateResumeRequest({
			workspace: workingDir,
			workflow: command,
			slug: values.devam,
			rest,
			prompt: values.prompt,
			mode: values.mode,
			sessionFlags: Boolean(values.continue || values.resume || values.session || values.fork || values["new-session"]),
		})
		: undefined;

	if (command === "yardim") {
		const { isFullHelpRequested, printHelp } = await import("./commands/help.js");
		printHelp(appRoot, { showAll: isFullHelpRequested(values, rest) });
		return;
	}

	if (command === "kurulum") {
		if (rest[0] === "onizleme") {
			const { setupPreviewDependencies } = await import("./setup/preview.js");
			const result = setupPreviewDependencies();
			console.log(result.message);
			return;
		}
		if (rest[0] === "docx") {
			const { configureDocxExport } = await import("./setup/docx.js");
			await configureDocxExport(katipSettingsPath, appRoot);
			return;
		}
		if (rest[0]) {
			throw new Error(`Bilinmeyen kurulum komutu: ${rest[0]}${rest[0] === "model" ? "\nModel seçmek için `katip model giris` veya `katip model sec` komutunu çalıştırın." : "\nKullanım: katip kurulum [onizleme|docx]"}`);
		}
		const { runSetup } = await import("./setup/setup.js");
		const result = await runSetup({
			settingsPath: katipSettingsPath,
			bundledSettingsPath,
			authPath: katipAuthPath,
			workingDir,
			sessionDir,
			appRoot,
			defaultThinkingLevel,
			projectEnv: input.projectEnv,
		});
		await reportSetupResult(result.completed);
		return;
	}

	if (command === "docx") {
		const { handleDocxCommand } = await import("./commands/docx.js");
		process.exitCode = await handleDocxCommand({
			subcommand: rest[0],
			args: rest.slice(1),
			cwd: workingDir,
			settingsPath: katipSettingsPath,
			appRoot,
		});
		return;
	}

	if (command === "tani") {
		const { runDoctor } = await import("./setup/doctor.js");
		await runDoctor({
			settingsPath: katipSettingsPath,
			authPath: katipAuthPath,
			sessionDir,
			workingDir,
			appRoot,
			projectEnv: input.projectEnv,
		});
		return;
	}

	if (command === "durum") {
		const { runStatus } = await import("./setup/doctor.js");
		await runStatus({
			settingsPath: katipSettingsPath,
			authPath: katipAuthPath,
			sessionDir,
			workingDir,
			appRoot,
			projectEnv: input.projectEnv,
		});
		return;
	}

	if (command === "model") {
		await handleModelCommand(rest[0], rest.slice(1), katipSettingsPath, katipAuthPath);
		return;
	}

	if (command === "ara") {
		await handleSearchCommand(rest[0], rest.slice(1));
		return;
	}

	if (command === "paketler") {
		await handlePackagesCommand(rest[0], rest.slice(1), piOptions, cachedSettings);
		return;
	}

	if (command === "guncelle") {
		await handleUpdateCommand(piOptions, rest[0]);
		return;
	}

	if (command === "alpha") {
		if (rest[0] === "status") {
			await handleAlphaCommand("status");
			return;
		}
		await runBundledAlphaCli(appRoot, rest, { cwd: workingDir });
		return;
	}

	const requestedExplicitModelSpec = values.model ?? process.env.KATIP_MODEL;
	let explicitModelSpec = requestedExplicitModelSpec;
	const rawServiceTier = values["service-tier"] ?? process.env.KATIP_SERVICE_TIER;
	const explicitServiceTier = rawServiceTier
		? (await import("./model/service-tier.js")).normalizeServiceTier(rawServiceTier)
		: undefined;
	const mode = values.mode;
	if (mode !== undefined && mode !== "text" && mode !== "json" && mode !== "rpc") {
		throw new Error("Bilinmeyen kip. text, json veya rpc kullanın.");
	}
	if (rawServiceTier && !explicitServiceTier) {
		throw new Error("Bilinmeyen hizmet katmanı. auto, default, flex, priority veya standard_only kullanın.");
	}
	if (explicitServiceTier) {
		process.env.KATIP_SERVICE_TIER = explicitServiceTier;
	}
	if (requestedExplicitModelSpec) {
		const [{ createModelRuntime }, { resolveExplicitModelSpec }, { isProClassModelSpec }] = await Promise.all([
			import("./model/registry.js"),
			import("./pi/settings.js"),
			import("./model/catalog.js"),
		]);
		const modelRuntime = await createModelRuntime(katipAuthPath);
		const canonicalModelSpec = resolveExplicitModelSpec(requestedExplicitModelSpec, modelRuntime);
		if (!canonicalModelSpec) {
			throw new Error(`Bilinmeyen model: ${requestedExplicitModelSpec}. Kullanılabilir modelleri görmek için \`katip model liste\` komutunu çalıştırın.`);
		}
		// Check the resolved model too: a short name can resolve to a Pro-class one.
		if (isProClassModelSpec(stripThinkingSuffix(canonicalModelSpec))) {
			throw new Error(`Pro sınıfı model devre dışı: ${canonicalModelSpec}. Onaylı bir araştırma modeli seçin.`);
		}
		explicitModelSpec = canonicalModelSpec;
	}

	const effectiveCommand = resume ? resume.workflow : command;
	const needsWorkflowLookup = Boolean(effectiveCommand && effectiveCommand !== "sohbet" && !values.prompt);
	const workflowCommandNames = needsWorkflowLookup
		? new Set(readPromptSpecs(appRoot).filter((s) => s.topLevelCli).map((s) => s.name))
		: new Set<string>();
	const resumeRest = resume ? ["--devam", resume.slug] : rest;
	const workflowRest = appendWorkflowFlagPositionals(effectiveCommand, resumeRest, values);
	const promptOptions = resolvePiPromptOptions(effectiveCommand, workflowRest, values.prompt, workflowCommandNames);
	const promptGiven = Boolean(promptOptions.oneShotPrompt || promptOptions.initialPrompt);
	const currentModelSpec = getCurrentModelSpecFromSettings(cachedSettings);
	const interactiveTerminal = Boolean(process.stdin.isTTY && process.stdout.isTTY);
	let cachedModelsJson: Record<string, unknown> | null | undefined;
	let modelsJsonLoaded = false;
	const getCachedModelsJson = () => {
		if (!modelsJsonLoaded) {
			cachedModelsJson = readModelsJsonFast(katipAuthPath);
			modelsJsonLoaded = true;
		}
		return cachedModelsJson;
	};
	// The first interactive launch offers the full review once; every later
	// launch only repairs a broken model.
	const plainSession =
		(!command || command === "sohbet") &&
		!values.prompt &&
		mode !== "rpc" &&
		mode !== "json" &&
		!values.continue &&
		!values.resume &&
		!values.session &&
		!values.fork;
	const setupCompleted = interactiveTerminal ? hasCompletedSetupFast(katipAuthPath) : undefined;
	if (plainSession && interactiveTerminal && !setupCompleted) {
		const { runSetup } = await import("./setup/setup.js");
		await runSetup({
			settingsPath: katipSettingsPath,
			bundledSettingsPath,
			authPath: katipAuthPath,
			workingDir,
			sessionDir,
			appRoot,
			defaultThinkingLevel,
			projectEnv: input.projectEnv,
		});
		if (!(await hasValidModelAfterSetup(katipSettingsPath, katipAuthPath, explicitModelSpec))) {
			const { noModelMessage } = await import("./setup/prompts.js");
			console.error(noModelMessage(promptGiven));
			process.exitCode = 1;
			return;
		}
		await ensureKatipSettingsIfNeeded(katipSettingsPath, bundledSettingsPath, appRoot, defaultThinkingLevel, katipAuthPath);
		cachedSettings = readSettingsJsonFast(katipSettingsPath);
		modelsJsonLoaded = false;
	} else if (
		await shouldRunInteractiveSetup(explicitModelSpec, currentModelSpec, interactiveTerminal, katipAuthPath, {
			setupCompleted,
			modelsJson: interactiveTerminal && !explicitModelSpec && currentModelSpec ? getCachedModelsJson() : undefined,
		})
	) {
		const { runSetup } = await import("./setup/setup.js");
		await runSetup({
			settingsPath: katipSettingsPath,
			bundledSettingsPath,
			authPath: katipAuthPath,
			workingDir,
			sessionDir,
			appRoot,
			defaultThinkingLevel,
			modelOnly: true,
			projectEnv: input.projectEnv,
		});
		if (!(await hasValidModelAfterSetup(katipSettingsPath, katipAuthPath, explicitModelSpec))) {
			const { noModelMessage } = await import("./setup/prompts.js");
			console.error(noModelMessage(promptGiven));
			process.exitCode = 1;
			return;
		}
		await ensureKatipSettingsIfNeeded(katipSettingsPath, bundledSettingsPath, appRoot, defaultThinkingLevel, katipAuthPath);
		cachedSettings = readSettingsJsonFast(katipSettingsPath);
		modelsJsonLoaded = false;
	}
	if (!explicitModelSpec && mode !== "rpc" && !interactiveTerminal) {
		const canSkip = canSkipModelRuntimeValidationFast(currentModelSpec, katipAuthPath, process.env, {
			modelsJson: currentModelSpec ? getCachedModelsJson() : undefined,
		});
		if (!canSkip) {
			const { getAuthenticatedModelRecords } = await import("./model/catalog.js");
			if ((await getAuthenticatedModelRecords(katipAuthPath)).length === 0) {
				const { noModelMessage } = await import("./setup/prompts.js");
				console.error(noModelMessage(promptGiven));
				process.exitCode = 1;
				return;
			}
		}
	}

	// Pi's own session flags pass through. KATIP no longer resumes implicitly:
	// every launch starts a new session, and resuming is an explicit flag.
	const piArgs = [
		...(values.continue ? ["--continue"] : []),
		...(values.resume ? ["--resume"] : []),
		...(values.session ? ["--session", values.session] : []),
		...(values.fork ? ["--fork", values.fork] : []),
		...(values["no-session"] ? ["--no-session"] : []),
	];
	let preLaunchNotice: string | undefined;
	if (effectiveCommand && workflowCommandNames.has(effectiveCommand) && mode !== "rpc" && mode !== "json" && process.stdout.isTTY) {
		const effectiveSpec = explicitModelSpec ?? getCurrentModelSpecFromSettings(cachedSettings);
		const providerId = effectiveSpec?.split("/")[0] ?? "";
		if (effectiveSpec) {
			const fastLocal = isLocalModelProviderFast(katipAuthPath, providerId, getCachedModelsJson());
			const isLocal = fastLocal !== undefined
				? fastLocal
				: await (await import("./model/custom-provider-setup.js")).isLocalModelProvider(katipAuthPath, providerId);
			if (isLocal) {
				preLaunchNotice = buildLocalModelWorkflowNotice(effectiveSpec, effectiveCommand);
			}
		}
	}
	let windowsBash: { path: string; addDir?: string } | null | undefined;
	if (process.platform === "win32" && mode !== "rpc" && mode !== "json" && process.stdout.isTTY) {
		const configuredShellPath = typeof cachedSettings?.shellPath === "string" ? cachedSettings.shellPath : undefined;
		if (configuredShellPath) {
			windowsBash = null;
		} else {
			windowsBash = findWindowsBash() ?? null;
			if (!windowsBash) {
				preLaunchNotice = [preLaunchNotice, WINDOWS_BASH_MISSING_NOTICE].filter(Boolean).join("\n");
			}
		}
	}

	// Eski models.json kayıtları Evren'in düşünme yeteneğini taşımaz; bir kez
	// arka planda sessizce tazele ki etkileşimli açılışı ağ isteğiyle kilitlemesin.
	if (mode !== "rpc" && mode !== "json") {
		const modelsSnapshot = getCachedModelsJson();
		const needsEvrenRefresh = modelsSnapshot !== undefined
			? providerNeedsCapabilitiesInObject(modelsSnapshot, "evren")
			: (await import("./model/models-json.js")).providerNeedsCapabilities(getModelsJsonPathFast(katipAuthPath), "evren");
		if (needsEvrenRefresh) {
			void import("./model/evren.js")
				.then(({ refreshEvrenCapabilities }) => refreshEvrenCapabilities(katipAuthPath))
				.catch(() => {});
		}
	}

	if (values["no-splash"]) process.env.KATIP_NO_SPLASH = "1";
	if (values["no-anim"]) process.env.KATIP_NO_ANIM = "1";

	const { launchPiChat } = await import("./pi/launch.js");
	await launchPiChat(
		{
			...piOptions,
			katipVersion: getKatipVersion(),
			mode,
			thinkingLevel: launchThinkingLevel,
			explicitModelSpec,
			// ACP adapters such as pi-acp pass --no-themes with --mode rpc.
			piArgs: [
				...piArgs,
				...(values["no-themes"] ? ["--no-themes"] : []),
				...(values["tui-mode"] ? ["--tui-mode", values["tui-mode"]] : []),
			],
			preLaunchNotice,
			...promptOptions,
		},
		{ cachedSettings, windowsBash },
	);
}
