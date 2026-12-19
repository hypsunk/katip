// KATIP'in tek strict argüman ayrıştırıcısı.
//
// Hem normal ajan başlatma hem de model çağırmayan `arastirma` komutları buradan
// geçer; ikinci bir serbest parser yoktur.
import { parseArgs } from "node:util";

export const CLI_OPTIONS = {
	cwd: { type: "string" },
	devam: { type: "string" },
	continue: { type: "boolean", short: "c" },
	export: { type: "string" },
	fork: { type: "string" },
	help: { type: "boolean", short: "h" },
	tumu: { type: "boolean" },
	gelismis: { type: "boolean" },
	version: { type: "boolean", short: "v" },
	"alpha-login": { type: "boolean" },
	"alpha-logout": { type: "boolean" },
	"alpha-status": { type: "boolean" },
	mode: { type: "string" },
	model: { type: "string" },
	"new-session": { type: "boolean" },
	"no-session": { type: "boolean" },
	"no-themes": { type: "boolean" },
	"no-splash": { type: "boolean" },
	"no-anim": { type: "boolean" },
	"tui-mode": { type: "string" },
	prompt: { type: "string", short: "p" },
	resume: { type: "boolean", short: "r" },
	"service-tier": { type: "string" },
	session: { type: "string" },
	"session-dir": { type: "string" },
	"tier1-threshold": { type: "string" },
	"tier2-threshold": { type: "string" },
	thinking: { type: "string" },
	overlap: { type: "string" },
	"window-size": { type: "string" },
} as const;

// Common flag mistakes point to the canonical KATIP command or retained Pi flag.
const UNKNOWN_OPTION_HINTS: Record<string, string> = {
	"--setup": "katip kurulum",
	"--list-models": "katip model liste",
	"--new": "katip --new-session",
	"--json": "katip --mode json",
	"--work-dir": "katip --cwd <yol>",
	"--path": "katip --cwd <yol>",
	"--update": "katip guncelle",
};

export interface KatipCliValues {
	cwd?: string;
	devam?: string;
	continue?: boolean;
	export?: string;
	fork?: string;
	help?: boolean;
	tumu?: boolean;
	gelismis?: boolean;
	version?: boolean;
	"alpha-login"?: boolean;
	"alpha-logout"?: boolean;
	"alpha-status"?: boolean;
	mode?: string;
	model?: string;
	"new-session"?: boolean;
	"no-session"?: boolean;
	"no-themes"?: boolean;
	"no-splash"?: boolean;
	"no-anim"?: boolean;
	"tui-mode"?: string;
	prompt?: string;
	resume?: boolean;
	"service-tier"?: string;
	session?: string;
	"session-dir"?: string;
	"tier1-threshold"?: string;
	"tier2-threshold"?: string;
	thinking?: string;
	overlap?: string;
	"window-size"?: string;
}

export interface KatipCliArgs {
	values: KatipCliValues;
	positionals: string[];
}

export function parseKatipArgs(argv: string[]): KatipCliArgs {
	try {
		return parseArgs({ args: argv, allowPositionals: true, options: CLI_OPTIONS });
	} catch (error) {
		if (error && typeof error === "object" && "code" in error && error.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
			const message = error instanceof Error ? error.message : String(error);
			const option = /Unknown option '([^']+)'/.exec(message)?.[1];
			const hint = option ? UNKNOWN_OPTION_HINTS[option] : undefined;
			throw new Error(
				`Bilinmeyen seçenek: ${option ?? message}\n${hint ? `\`${hint}\` komutunu mu demek istediniz? ` : ""}Kullanılabilir komut ve seçenekleri görmek için \`katip yardim\` komutunu çalıştırın.`,
			);
		}
		throw error;
	}
}

export interface FiniteResearchCommand {
	subcommand: string | undefined;
	args: string[];
	cwd: string | undefined;
}

/**
 * `katip arastirma ...` çağrısını sonlu (model çağırmayan) yola yönlendirir.
 * Diğer tüm komutlar ajan başlatma yolunda kalır.
 */
export function resolveFiniteResearchCommand(parsed: KatipCliArgs): FiniteResearchCommand | null {
	const [command, ...rest] = parsed.positionals;
	if (command !== "arastirma") return null;
	return { subcommand: rest[0], args: rest.slice(1), cwd: parsed.values.cwd };
}

const DEFAULT_PASSTHROUGH_COMMANDS = ["docx", "kaynak", "tez", "arastirma"] as const;
const FINITE_THESIS_SUBCOMMANDS = new Set(["baslat", "birlestir", "durum", "yardim", "--help", "-h"]);

export interface SubcommandPassthroughArgs {
	command: string;
	subcommand: string | undefined;
	args: string[];
	cwd: string | undefined;
}

/**
 * Alt komutların kendi bayraklarını (`--bicim`, `--tez`, `--kutuphane` vb.) strict `parseKatipArgs`
 * çalıştırılmadan önce ayırır; `--cwd` değerini komutun önünde veya arkasında yakalar.
 * Serbest konulu `katip tez "konu"` çağrısını Pi `/tez` iş akışına bırakmak için `null` döner.
 */
export function resolveSubcommandPassthroughArgs(
	rawArgs: string[],
	commands: readonly string[] = DEFAULT_PASSTHROUGH_COMMANDS,
): SubcommandPassthroughArgs | null {
	const allowed = new Set(commands);
	let cwd: string | undefined;
	let cmdIndex = -1;

	for (let i = 0; i < rawArgs.length; i += 1) {
		const arg = rawArgs[i];
		if (arg === "--cwd") {
			const next = rawArgs[i + 1];
			if (!next) return null;
			cwd = next;
			i += 1;
			continue;
		}
		if (arg.startsWith("--cwd=")) {
			const val = arg.slice("--cwd=".length);
			if (!val) return null;
			cwd = val;
			continue;
		}
		if (arg.startsWith("-")) return null;
		if (allowed.has(arg)) {
			cmdIndex = i;
			break;
		}
		return null;
	}

	if (cmdIndex === -1) return null;
	const command = rawArgs[cmdIndex];
	const rest: string[] = [];
	for (let i = cmdIndex + 1; i < rawArgs.length; i += 1) {
		const arg = rawArgs[i];
		if (arg === "--") {
			rest.push(...rawArgs.slice(i));
			break;
		}
		if (arg === "--cwd") {
			const next = rawArgs[i + 1];
			if (!next) return null;
			cwd = next;
			i += 1;
			continue;
		}
		if (arg.startsWith("--cwd=")) {
			const val = arg.slice("--cwd=".length);
			if (!val) return null;
			cwd = val;
			continue;
		}
		rest.push(arg);
	}

	const rawSub = rest[0];
	if (command === "tez" && rawSub !== undefined && !FINITE_THESIS_SUBCOMMANDS.has(rawSub)) {
		return null;
	}
	const subcommand = rawSub === "--help" || rawSub === "-h" ? "yardim" : rawSub;
	return { command, subcommand, args: rest.slice(1), cwd };
}
