import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
	getUserName as getAlphaUserName,
	login as loginAlpha,
	logout as logoutAlpha,
} from "@companion-ai/alpha-hub/lib";
import { getValidToken as getValidAlphaToken } from "@companion-ai/alpha-hub/lib/auth";

import { verifyAlphaAuthStatus } from "./alpha-auth-status.js";
import { ensureKatipAgentDir } from "./bootstrap/home.js";
import { ensureKatipHome, getDefaultSessionDir, getKatipAgentDir, getKatipHome } from "./config/paths.js";
import { loadCliEnv, type ProjectEnvContext } from "./config/env-file.js";
import { launchPiChat, runPi } from "./pi/launch.js";
import {
	installPiPackage,
	removePiPackage,
	listOptionalPackagePresets,
	normalizeOptionalPackagePresetName,
	resolvePackageSource,
	updatePiPackages,
} from "./pi/packages.js";
import {
	canonicalizeModelSpec,
	resolveExplicitModelSpec,
	ensureKatipSettings,
	normalizeThinkingLevel,
	type ThinkingLevel,
} from "./pi/settings.js";
import { BUNDLED_PI_PACKAGES, buildPiEnv, findWindowsBash, WINDOWS_BASH_MISSING_NOTICE, type PiRuntimeOptions } from "./pi/runtime.js";
import { getConfiguredServiceTier, normalizeServiceTier, setConfiguredServiceTier } from "./model/service-tier.js";
import {
	authenticateModelProvider,
	getCurrentModelSpec,
	isLocalModelProvider,
	loginModelProvider,
	logoutModelProvider,
	printModelList,
	selectDefaultModel,
	setDefaultModelSpec,
} from "./model/commands.js";
import {
	buildModelStatusSnapshotFromRecords,
	getAuthenticatedModelRecords,
	isProClassModelSpec,
	getSupportedModelRecords,
} from "./model/catalog.js";
import { clearSearchConfig, printSearchStatus, searchSetUsage, setSearchProvider } from "./search/commands.js";
import { getKatipUpgradeLines } from "./system/self-update.js";
import { runDoctor, runStatus } from "./setup/doctor.js";
import { configureDocxExport } from "./setup/docx.js";
import { setupPreviewDependencies } from "./setup/preview.js";
import { hasCompletedSetup, runSetup } from "./setup/setup.js";
import {
	parseKatipArgs,
	resolveFiniteResearchCommand,
	resolveSubcommandPassthroughArgs,
	type KatipCliArgs,
	type SubcommandPassthroughArgs,
} from "./cli-args.js";
import { handleDocxCommand } from "./commands/docx.js";
import { handleReferencesCommand } from "./commands/references.js";
import { runResearchCommand, validateResumeRequest } from "./commands/research.js";
import { handleThesisCommand } from "./commands/thesis.js";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { noModelMessage } from "./setup/prompts.js";
import { ASH, MAUVE, printAsciiHeader, printInfo, printPanel, printSection, RESET } from "./ui/terminal.js";
import { createModelRuntime } from "./model/registry.js";
import { refreshEvrenCapabilities } from "./model/evren.js";
import {
	cliCommandSections,
	formatCliWorkflowUsage,
	legacyFlags,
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

function printHelpLine(usage: string, description: string): void {
	const width = 30;
	const padding = Math.max(1, width - usage.length);
	console.log(`  ${MAUVE}${usage}${RESET}${" ".repeat(padding)}${ASH}${description}${RESET}`);
}

function printHelp(appRoot: string): void {
	const workflowCommands = readPromptSpecs(appRoot).filter(
		(command) => command.section === "Araştırma İş Akışları" && command.topLevelCli,
	);

	printAsciiHeader([
		"Açık kaynaklı yapay zekâ araştırma ajanı.",
		"Yeni bir makinede önce `katip kurulum` komutunu çalıştırın.",
	]);

	printSection("Komutlar");
	for (const section of cliCommandSections) {
		for (const command of section.commands) {
			printHelpLine(command.usage, command.description);
		}
	}

	printSection("Araştırma İş Akışları");
	for (const command of workflowCommands) {
		printHelpLine(formatCliWorkflowUsage(command), command.description);
	}

	printSection("Seçenekler");
	for (const flag of legacyFlags) {
		printHelpLine(flag.usage, flag.description);
	}

	printSection("Etkileşimli Oturum");
	printInfo("Oturumda /yardim komutuyla yüklü iş akışlarını, uzantı komutlarını ve paket komutlarını Türkçe açıklamalarıyla görebilirsiniz. Pi'nin kendi yerleşik komutları ve paketlerin otomatik tamamlama metinleri İngilizce kalır.");
}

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
		await printModelList(katipSettingsPath, katipAuthPath);
		return;
	}

	if (subcommand === "giris") {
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
		await logoutModelProvider(katipAuthPath, args[0]);
		return;
	}

	if (subcommand === "sec") {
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
		printSection("Model Yönetimi");
		for (const command of cliCommandSections.find((section) => section.title === "Model Yönetimi")?.commands ?? []) {
			printHelpLine(command.usage, command.description);
		}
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
	try {
		// Bundled packages move with the local KATIP build, not with `pi update`.
		process.exitCode = await updatePiPackages(piOptions, source ? resolvePackageSource(source) : undefined);
	} finally {
		for (const line of getKatipUpgradeLines()) {
			console.log(line);
		}
	}
}

async function handlePackagesCommand(subcommand: string | undefined, args: string[], piOptions: PiRuntimeOptions): Promise<void> {
	const configuredSources = new Set(
		SettingsManager.create(process.cwd(), piOptions.katipAgentDir, { projectTrusted: false })
			.getPackages()
			.map((entry) => (typeof entry === "string" ? entry : entry.source)),
	);

	if (!subcommand || subcommand === "liste") {
		printPanel("KATIP Paketleri", [
			"Temel paketler KATIP ile birlikte gelir ve onunla güncellenir.",
		]);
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

function handleSearchCommand(subcommand: string | undefined, args: string[]): void {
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
): Promise<boolean> {
	if (explicitModelSpec || !isInteractiveTerminal) {
		return false;
	}

	const status = buildModelStatusSnapshotFromRecords(
		await getSupportedModelRecords(authPath),
		await getAuthenticatedModelRecords(authPath),
		currentModelSpec,
	);
	return !status.currentValid;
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
	const katipVersion = loadPackageVersion(appRoot).version;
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
		process.exitCode =
			subcommandPassthrough.command === "kaynak"
				? await handleReferencesCommand(passthroughInput)
				: await handleThesisCommand(passthroughInput);
		return;
	}
	if (parsedArgs) {
		// Sonlu, model çağırmayan yol: ayar ve Pi başlatma uygulanmaz.
		const finite = resolveFiniteResearchCommand(parsedArgs);
		if (finite) {
			process.exitCode = await runResearchCommand({
				...finite,
				settingsPath: resolve(getKatipAgentDir(), "settings.json"),
				appRoot,
			});
			return;
		}
	}
	await runMain({ here, appRoot, katipVersion: katipVersion, parsedArgs, subcommandPassthrough, projectEnv });
}

async function runMain(input: {
	here: string;
	appRoot: string;
	katipVersion: string | undefined;
	parsedArgs?: KatipCliArgs;
	subcommandPassthrough?: SubcommandPassthroughArgs | null;
	projectEnv: ProjectEnvContext;
}): Promise<void> {
	const { appRoot, katipVersion: katipVersion } = input;
	const bundledSettingsPath = resolve(appRoot, ".katip", "settings.json");
	const katipHome = getKatipHome();
	const katipAgentDir = getKatipAgentDir(katipHome);

	ensureKatipHome(katipHome);
	ensureKatipAgentDir(appRoot, katipAgentDir);

	if (input.subcommandPassthrough?.command === "docx") {
		process.exitCode = await handleDocxCommand({
			subcommand: input.subcommandPassthrough.subcommand,
			args: input.subcommandPassthrough.args,
			cwd: resolve(input.subcommandPassthrough.cwd ?? process.cwd()),
			settingsPath: resolve(katipAgentDir, "settings.json"),
			appRoot,
		});
		return;
	}

	const rawArgs = process.argv.slice(2);
	const alphaPassthrough = resolveAlphaPassthroughArgs(rawArgs);
	if (alphaPassthrough && alphaPassthrough.args[0] !== "status") {
		await runBundledAlphaCli(appRoot, alphaPassthrough.args, { cwd: alphaPassthrough.cwd });
		return;
	}

	const resolvedArgs = input.parsedArgs ?? parseKatipArgs(process.argv.slice(2));
	const { values, positionals } = resolvedArgs;

	if (values.help) {
		printHelp(appRoot);
		return;
	}

	if (values.version) {
		if (katipVersion) {
			console.log(katipVersion);
			return;
		}
		throw new Error("Kurulu KATIP sürümü belirlenemedi.");
	}

	const workingDir = resolve(values.cwd ?? process.cwd());
	// Pi's order: --session-dir, then PI_CODING_AGENT_SESSION_DIR, then the sessionDir
	// setting; KATIP's own default comes last.
	const sessionDir = resolve(
		workingDir,
		values["session-dir"] ??
			process.env.PI_CODING_AGENT_SESSION_DIR ??
			SettingsManager.create(workingDir, katipAgentDir).getSessionDir() ??
			getDefaultSessionDir(katipHome),
	);
	const katipSettingsPath = resolve(katipAgentDir, "settings.json");
	const katipAuthPath = resolve(katipAgentDir, "auth.json");
	const { defaultThinkingLevel, launchThinkingLevel } = resolveThinkingConfig(values.thinking ?? process.env.KATIP_THINKING);
	const piOptions: PiRuntimeOptions = {
		appRoot,
		workingDir,
		sessionDir,
		katipAgentDir: katipAgentDir,
		katipVersion: katipVersion,
		projectEnv: input.projectEnv,
	};

	await ensureKatipSettings(katipSettingsPath, bundledSettingsPath, appRoot, defaultThinkingLevel, katipAuthPath);

	if (values.export) {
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

	const [command, ...rest] = positionals;
	if (command && Object.hasOwn(REMOVED_COMMANDS, command)) {
		console.error(`\`katip ${command}\` komutu artık kullanılamıyor. Geçerli komutları görmek için \`katip yardim\` komutunu çalıştırın.`);
		process.exitCode = 1;
		return;
	}

	const resume = values.devam !== undefined
		? validateResumeRequest({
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
		printHelp(appRoot);
		return;
	}

	if (command === "kurulum") {
		if (rest[0] === "onizleme") {
			const result = setupPreviewDependencies();
			console.log(result.message);
			return;
		}
		if (rest[0] === "docx") {
			await configureDocxExport(katipSettingsPath, appRoot);
			return;
		}
		if (rest[0]) {
			throw new Error(`Bilinmeyen kurulum komutu: ${rest[0]}${rest[0] === "model" ? "\nModel seçmek için `katip model giris` veya `katip model sec` komutunu çalıştırın." : "\nKullanım: katip kurulum [onizleme|docx]"}`);
		}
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
		handleSearchCommand(rest[0], rest.slice(1));
		return;
	}

	if (command === "paketler") {
		await handlePackagesCommand(rest[0], rest.slice(1), piOptions);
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
	const explicitServiceTier = normalizeServiceTier(values["service-tier"] ?? process.env.KATIP_SERVICE_TIER);
	const mode = values.mode;
	if (mode !== undefined && mode !== "text" && mode !== "json" && mode !== "rpc") {
		throw new Error("Bilinmeyen kip. text, json veya rpc kullanın.");
	}
	if ((values["service-tier"] ?? process.env.KATIP_SERVICE_TIER) && !explicitServiceTier) {
		throw new Error("Bilinmeyen hizmet katmanı. auto, default, flex, priority veya standard_only kullanın.");
	}
	if (explicitServiceTier) {
		process.env.KATIP_SERVICE_TIER = explicitServiceTier;
	}
	if (requestedExplicitModelSpec) {
		const modelRuntime = await createModelRuntime(katipAuthPath);
		const canonicalModelSpec = resolveExplicitModelSpec(requestedExplicitModelSpec, modelRuntime);
		if (!canonicalModelSpec) {
			throw new Error(`Bilinmeyen model: ${requestedExplicitModelSpec}. Kullanılabilir modelleri görmek için \`katip model liste\` komutunu çalıştırın.`);
		}
		// Check the resolved model too: a short name can resolve to a Pro-class one.
		if (isProClassModelSpec(canonicalModelSpec.replace(/:(off|minimal|low|medium|high|xhigh|max)$/, ""))) {
			throw new Error(`Pro sınıfı model devre dışı: ${canonicalModelSpec}. Onaylı bir araştırma modeli seçin.`);
		}
		explicitModelSpec = canonicalModelSpec;
	}

	const workflowCommandNames = new Set(readPromptSpecs(appRoot).filter((s) => s.topLevelCli).map((s) => s.name));
	const resumeRest = resume ? ["--devam", resume.slug] : rest;
	const workflowRest = appendWorkflowFlagPositionals(command, resumeRest, values);
	const promptOptions = resolvePiPromptOptions(command, workflowRest, values.prompt, workflowCommandNames);
	const promptGiven = Boolean(promptOptions.oneShotPrompt || promptOptions.initialPrompt);
	const currentModelSpec = getCurrentModelSpec(katipSettingsPath);
	const interactiveTerminal = Boolean(process.stdin.isTTY && process.stdout.isTTY);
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
	if (plainSession && interactiveTerminal && !hasCompletedSetup(katipAuthPath)) {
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
		// A saved model string is not proof: the provider may still be unauthenticated.
		const status = buildModelStatusSnapshotFromRecords(
			await getSupportedModelRecords(katipAuthPath),
			await getAuthenticatedModelRecords(katipAuthPath),
			(explicitModelSpec ?? getCurrentModelSpec(katipSettingsPath))?.replace(
				/:(off|minimal|low|medium|high|xhigh|max)$/,
				"",
			),
		);
		if (!status.currentValid) {
			console.error(noModelMessage(promptGiven));
			process.exitCode = 1;
			return;
		}
		await ensureKatipSettings(katipSettingsPath, bundledSettingsPath, appRoot, defaultThinkingLevel, katipAuthPath);
	} else if (await shouldRunInteractiveSetup(explicitModelSpec, currentModelSpec, interactiveTerminal, katipAuthPath)) {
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
		if (!getCurrentModelSpec(katipSettingsPath)) {
			console.error(noModelMessage(promptGiven));
			process.exitCode = 1;
			return;
		}
		await ensureKatipSettings(katipSettingsPath, bundledSettingsPath, appRoot, defaultThinkingLevel, katipAuthPath);
	}
	if (!explicitModelSpec && mode !== "rpc" && !(process.stdin.isTTY && process.stdout.isTTY)
		&& (await getAuthenticatedModelRecords(katipAuthPath)).length === 0) {
		console.error(noModelMessage(promptGiven));
		process.exitCode = 1;
		return;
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
	if (command && workflowCommandNames.has(command) && mode !== "rpc" && mode !== "json" && process.stdout.isTTY) {
		const effectiveSpec = explicitModelSpec ?? getCurrentModelSpec(katipSettingsPath);
		const providerId = effectiveSpec?.split("/")[0] ?? "";
		if (effectiveSpec && await isLocalModelProvider(katipAuthPath, providerId)) {
			preLaunchNotice = buildLocalModelWorkflowNotice(effectiveSpec, command);
		}
	}
	if (process.platform === "win32" && mode !== "rpc" && mode !== "json" && process.stdout.isTTY) {
		if (!SettingsManager.create(workingDir, katipAgentDir, { projectTrusted: false }).getShellPath() && !findWindowsBash()) {
			preLaunchNotice = [preLaunchNotice, WINDOWS_BASH_MISSING_NOTICE].filter(Boolean).join("\n");
		}
	}

	// Eski models.json kayıtları Evren'in düşünme yeteneğini taşımaz; bir kez
	// sessizce tazele ki /thinking ve durum çubuğu göstergesi çalışsın.
	if (mode !== "rpc" && mode !== "json") {
		await refreshEvrenCapabilities(katipAuthPath);
	}

	await launchPiChat({
		...piOptions,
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
	});
}
