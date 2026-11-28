import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { buildSetupChildEnv } from "../extensions/research-tools/commands/setup-command.js";
import { loadCliEnv, type ProjectEnvContext } from "../src/config/env-file.js";
import { getKatipHome } from "../src/config/paths.js";
import { buildPiEnv } from "../src/pi/runtime.js";
import { envStatus, serviceHint } from "../src/setup/research.js";
import { RESEARCH_GROUPS } from "../src/setup/research-fields.js";

const TSX_URL = import.meta.resolve("tsx");
const CLI_PATH = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const CLI_ENTRY = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const TARGET_KEYS = ["UNPAYWALL_EMAIL", "OPENALEX_API_KEY", "SEMANTIC_SCHOLAR_API_KEY", "CORE_API_KEY"] as const;

function makeCleanChildEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
	const stripped = new Set<string>([
		...TARGET_KEYS,
		"KATIP_HOME",
		"HOME",
		"USERPROFILE",
		"KATIP_PROJECT_ENV_PATH",
		"KATIP_PROJECT_ENV_KEYS",
	]);
	const clean: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value === undefined) continue;
		const upper = key.toUpperCase();
		if (stripped.has(upper) || /_API_KEY$|_TOKEN$/.test(upper)) continue;
		clean[key] = value;
	}
	return {
		...clean,
		KATIP_TELEMETRY: "off",
		...overrides,
	};
}

function runCliMain(
	args: string[],
	options: { cwd: string; env?: NodeJS.ProcessEnv },
): { status: number | null; env: Record<string, string | undefined>; katipHome?: string; stderr: string } {
	const script = [
		`process.argv = ["node", "katip", ...${JSON.stringify(args)}];`,
		`const { main } = await import(${JSON.stringify(pathToFileURL(CLI_PATH).href)});`,
		`await main();`,
		`const keys = ${JSON.stringify(TARGET_KEYS)};`,
		`const snapshot = Object.fromEntries(keys.map((k) => [k, process.env[k]]));`,
		`process.stdout.write("\\n__ENV_JSON__" + JSON.stringify({ env: snapshot, katipHome: process.env.KATIP_HOME }));`,
	].join("\n");
	const result = spawnSync(process.execPath, ["--import", TSX_URL, "--input-type=module", "--eval", script], {
		cwd: options.cwd,
		encoding: "utf8",
		env: makeCleanChildEnv(options.env),
		input: "",
		maxBuffer: 1024 * 1024,
	});
	const marker = "\n__ENV_JSON__";
	const index = result.stdout.lastIndexOf(marker);
	const payload = index >= 0 ? (JSON.parse(result.stdout.slice(index + marker.length)) as { env: Record<string, string | undefined>; katipHome?: string }) : { env: {} };
	return { status: result.status, env: payload.env, katipHome: payload.katipHome, stderr: result.stderr };
}

function runCliEntry(args: string[], options: { cwd: string; env?: NodeJS.ProcessEnv }) {
	const result = spawnSync(process.execPath, ["--import", TSX_URL, CLI_ENTRY, ...args], {
		cwd: options.cwd,
		encoding: "utf8",
		env: makeCleanChildEnv(options.env),
		input: "",
		maxBuffer: 1024 * 1024,
	});
	return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
}

test("CLI main() loads all 4 keys from ~/.katip/.env when cwd/.env is absent", () => {
	const root = mkdtempSync(join(tmpdir(), "katip-global-cli-"));
	try {
		const cwd = join(root, "workspace");
		const katipHome = join(root, "katip-home");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(join(katipHome, ".katip"), { recursive: true });
		writeFileSync(
			join(katipHome, ".katip", ".env"),
			[
				"UNPAYWALL_EMAIL=synth@example.test",
				"OPENALEX_API_KEY=oa-global",
				"SEMANTIC_SCHOLAR_API_KEY=s2-global",
				"CORE_API_KEY=core-global",
				"",
			].join("\n"),
			"utf8",
		);

		for (const args of [["arastirma", "yardim"], ["--help"]]) {
			const res = runCliMain(args, { cwd, env: { KATIP_HOME: katipHome, HOME: katipHome, USERPROFILE: katipHome } });
			assert.equal(res.status, 0, res.stderr);
			assert.deepEqual(res.env, {
				UNPAYWALL_EMAIL: "synth@example.test",
				OPENALEX_API_KEY: "oa-global",
				SEMANTIC_SCHOLAR_API_KEY: "s2-global",
				CORE_API_KEY: "core-global",
			});
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("CLI main() honors shell (including empty) > cwd/.env > ~/.katip/.env precedence", () => {
	const root = mkdtempSync(join(tmpdir(), "katip-global-prec-"));
	try {
		const cwd = join(root, "workspace");
		const katipHome = join(root, "katip-home");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(join(katipHome, ".katip"), { recursive: true });
		writeFileSync(
			join(katipHome, ".katip", ".env"),
			[
				"UNPAYWALL_EMAIL=global@example.test",
				"OPENALEX_API_KEY=oa-global",
				"SEMANTIC_SCHOLAR_API_KEY=s2-global",
				"CORE_API_KEY=core-global",
				"",
			].join("\n"),
			"utf8",
		);
		writeFileSync(
			join(cwd, ".env"),
			["OPENALEX_API_KEY=oa-cwd", "CORE_API_KEY=core-cwd", ""].join("\n"),
			"utf8",
		);

		const res = runCliMain(["arastirma", "yardim"], {
			cwd,
			env: {
				KATIP_HOME: katipHome,
				HOME: katipHome,
				USERPROFILE: katipHome,
				CORE_API_KEY: "",
			},
		});
		assert.equal(res.status, 0, res.stderr);
		assert.deepEqual(res.env, {
			UNPAYWALL_EMAIL: "global@example.test",
			OPENALEX_API_KEY: "oa-cwd",
			SEMANTIC_SCHOLAR_API_KEY: "s2-global",
			CORE_API_KEY: "",
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("CLI main() redirects fallback when cwd/.env sets KATIP_HOME and tolerates missing global .env", () => {
	const root = mkdtempSync(join(tmpdir(), "katip-global-redirect-"));
	try {
		const cwd = join(root, "workspace");
		const defaultHome = join(root, "default-home");
		const altHome = join(root, "alt-home");
		const emptyHome = join(root, "empty-home");
		const emptyCwd = join(root, "empty-workspace");
		for (const dir of [cwd, defaultHome, join(altHome, ".katip"), emptyCwd]) mkdirSync(dir, { recursive: true });

		writeFileSync(join(altHome, ".katip", ".env"), "OPENALEX_API_KEY=oa-alt\nCORE_API_KEY=core-alt\n", "utf8");
		writeFileSync(join(cwd, ".env"), `KATIP_HOME=${altHome}\n`, "utf8");

		const redirected = runCliMain(["arastirma", "yardim"], {
			cwd,
			env: { HOME: defaultHome, USERPROFILE: defaultHome },
		});
		assert.equal(redirected.status, 0, redirected.stderr);
		assert.equal(redirected.katipHome, altHome);
		assert.equal(redirected.env.OPENALEX_API_KEY, "oa-alt");
		assert.equal(redirected.env.CORE_API_KEY, "core-alt");

		const durumRedirect = runCliEntry(["--cwd", cwd, "durum"], {
			cwd: emptyCwd,
			env: { HOME: defaultHome, USERPROFILE: defaultHome },
		});
		assert.equal(durumRedirect.status, 0, durumRedirect.output);
		assert.match(durumRedirect.output, /alt-home/i);

		const missing = runCliEntry(["durum"], {
			cwd: emptyCwd,
			env: { KATIP_HOME: emptyHome, HOME: emptyHome, USERPROFILE: emptyHome },
		});
		assert.equal(missing.status, 0, missing.output);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("buildPiEnv and buildSetupChildEnv hand off fallback keys without turning them into shell vars", () => {
	const root = mkdtempSync(join(tmpdir(), "katip-global-pi-"));
	const saved = { ...process.env };
	try {
		const cwd = join(root, "workspace");
		const katipHome = join(root, "home");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(join(katipHome, ".katip"), { recursive: true });
		writeFileSync(join(katipHome, ".katip", ".env"), "OPENALEX_API_KEY=oa-global\nCORE_API_KEY=core-global\n", "utf8");
		writeFileSync(join(cwd, ".env"), "UNPAYWALL_EMAIL=cwd@example.test\n", "utf8");

		for (const key of ["OPENALEX_API_KEY", "CORE_API_KEY", "UNPAYWALL_EMAIL", "SHELL_ONLY", "KATIP_HOME"]) {
			delete process.env[key];
		}
		process.env.KATIP_HOME = katipHome;
		process.env.SHELL_ONLY = "from-shell";
		const context = loadCliEnv(cwd, process.env);
		const mockContext: ProjectEnvContext = {
			...context,
			values: { ...context.values, "BAD-KEY": "ignored" },
		};

		const piEnv = buildPiEnv({
			appRoot: process.cwd(),
			workingDir: cwd,
			sessionDir: join(katipHome, ".katip", "sessions"),
			katipAgentDir: join(katipHome, ".katip", "agent"),
			projectEnv: mockContext,
		});
		assert.equal(piEnv.KATIP_PROJECT_ENV_PATH, resolve(cwd, ".env"));
		const exportedKeys = JSON.parse(piEnv.KATIP_PROJECT_ENV_KEYS ?? "[]") as string[];
		assert.deepEqual([...exportedKeys].sort(), ["CORE_API_KEY", "OPENALEX_API_KEY", "UNPAYWALL_EMAIL"]);
		assert.equal(piEnv.OPENALEX_API_KEY, "oa-global");
		assert.equal(piEnv.SHELL_ONLY, "from-shell");

		process.env.KATIP_PROJECT_ENV_PATH = piEnv.KATIP_PROJECT_ENV_PATH;
		process.env.KATIP_PROJECT_ENV_KEYS = JSON.stringify(
			process.platform === "win32" ? ["unpaywall_email", "openalex_api_key", "core_api_key"] : exportedKeys,
		);
		const child = buildSetupChildEnv(cwd);
		assert.equal(child.note, undefined);
		assert.equal(child.env.UNPAYWALL_EMAIL, undefined);
		assert.equal(child.env.OPENALEX_API_KEY, undefined);
		assert.equal(child.env.CORE_API_KEY, undefined);
		assert.equal(child.env.SHELL_ONLY, "from-shell");
		assert.equal(child.env.KATIP_HOME, resolve(getKatipHome(), ".."));
	} finally {
		process.env = saved;
		rmSync(root, { recursive: true, force: true });
	}
});

test("envStatus and serviceHint classify shell > file > fallback > none accurately", () => {
	const scienceGroup = RESEARCH_GROUPS.find((group) => group.id === "science");
	assert.ok(scienceGroup);
	const openalexService = scienceGroup.services.find((service) => service.id === "openalex");
	assert.ok(openalexService);

	const context: ProjectEnvContext = {
		path: "/tmp/project/.env",
		source: "",
		values: {
			FILE_KEY: "file-val",
			SHADOW_EMPTY: "",
		},
		inheritedKeys: new Set(["SHELL_KEY"]),
		fallbackPath: "/tmp/home/.katip/.env",
		fallbackValues: {
			OPENALEX_API_KEY: "oa-global",
			SHADOW_EMPTY: "global-val",
			FALLBACK_EMPTY: "",
		},
		fallbackKeys: new Set(["OPENALEX_API_KEY", "SHADOW_EMPTY", "FALLBACK_EMPTY"]),
	};

	assert.equal(envStatus(context, "SHELL_KEY"), "shell");
	assert.equal(envStatus(context, "FILE_KEY"), "file");
	assert.equal(envStatus(context, "OPENALEX_API_KEY"), "fallback");
	assert.equal(envStatus(context, "SHADOW_EMPTY"), "none");
	assert.equal(envStatus(context, "FALLBACK_EMPTY"), "none");
	assert.equal(envStatus(context, "MISSING_KEY"), "none");
	assert.match(serviceHint(openalexService, context), /^genel \.env'de tanımlı/);
});
