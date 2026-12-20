import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
	appendWorkflowFlagPositionals,
	hasValidModelAfterSetup,
	resolveAlphaPassthroughArgs,
	resolveInitialPrompt,
	resolvePiPromptOptions,
	resolveThinkingConfig,
	shouldRunInteractiveSetup,
} from "../src/cli.js";
import { buildModelStatusSnapshotFromRecords, choosePreferredModelRecord, chooseRecommendedModel, getAvailableModelRecords, isProClassModelSpec } from "../src/model/catalog.js";
import { readPromptSpecs } from "../metadata/commands.mjs";
import { getOrCreateDeviceId, isLocalModelProvider, resolveModelProviderForCommand, setDefaultModelSpec } from "../src/model/commands.js";
import { createModelRuntime } from "../src/model/registry.js";
import { canonicalizeModelSpec, parseModelSpec } from "../src/pi/settings.js";

function createAuthPath(contents: Record<string, unknown>): string {
	const root = mkdtempSync(join(tmpdir(), "katip-auth-"));
	const authPath = join(root, "auth.json");
	writeFileSync(authPath, JSON.stringify(contents, null, 2) + "\n", "utf8");
	return authPath;
}

const MODEL_ENV_KEYS = [
	"ANTHROPIC_API_KEY",
	"OPENAI_API_KEY",
	"GOOGLE_API_KEY",
	"GEMINI_API_KEY",
	"OPENROUTER_API_KEY",
	"OPENCODE_API_KEY",
	"OPENCODE_ZEN_API_KEY",
	"MINIMAX_API_KEY",
	"KIMI_API_KEY",
];

async function withoutModelEnv<T>(callback: () => T | Promise<T>): Promise<T> {
	const savedEnv = Object.fromEntries(MODEL_ENV_KEYS.map((key) => [key, process.env[key]]));
	for (const key of MODEL_ENV_KEYS) {
		delete process.env[key];
	}
	try {
		return await callback();
	} finally {
		for (const [key, value] of Object.entries(savedEnv)) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
	}
}

async function getOpenAiGptModel(authPath: string): Promise<{ provider: string; id: string }> {
	const recommendation = await chooseRecommendedModel(authPath);
	assert.ok(recommendation);
	const [provider, ...idParts] = recommendation.spec.split("/");
	const id = idParts.join("/");
	assert.equal(provider, "openai");
	assert.match(id, /^gpt-\d/);
	return { provider, id };
}

function asModelSpec(model: { provider: string; id: string }): string {
	return `${model.provider}/${model.id}`;
}

test("choosePreferredModelRecord picks newest Opus and the standard GPT tier, never premium tiers", () => {
	const pick = (specs: string[]) => {
		const chosen = choosePreferredModelRecord(specs.map((spec) => {
			const [provider, id] = spec.split("/") as [string, string];
			return { provider, id };
		}));
		return chosen && `${chosen.provider}/${chosen.id}`;
	};

	assert.equal(
		pick(["openai/gpt-5.5", "openai/gpt-6-sol", "anthropic/claude-opus-4-8", "anthropic/claude-opus-5-5", "anthropic/claude-fable-5-1"]),
		"anthropic/claude-opus-5-5",
	);
	assert.equal(
		pick(["openai/gpt-5.5", "openai/gpt-5.5-pro", "openai/gpt-5.6-luna", "openai/gpt-5.6-sol", "openai/gpt-5.6-terra", "openai/gpt-6-astra", "openai/gpt-6-sol", "openai/gpt-6-luna"]),
		"openai/gpt-5.6-terra",
	);
	assert.equal(pick(["anthropic/claude-fable-5-1"]), undefined);
});

test("chooseRecommendedModel prefers the strongest authenticated research model", async () => {
	const authPath = createAuthPath({
		openai: { type: "api_key", key: "openai-test-key" },
		anthropic: { type: "api_key", key: "anthropic-test-key" },
	});

	const recommendation = await chooseRecommendedModel(authPath);

	assert.equal(recommendation?.spec, "anthropic/claude-opus-5-5");
});

test("chooseRecommendedModel prefers the newest OpenAI GPT exposed by Pi", async () => {
	const authPath = createAuthPath({
		openai: { type: "api_key", key: "openai-test-key" },
	});

	const recommendation = await chooseRecommendedModel(authPath);

	// Pi 1.8.0 catalogs GPT-5.6 through GPT-6.2 tiers; Terra is the standard one.
	assert.equal(recommendation?.spec, "openai/gpt-6.1-terra");
});

test("explicit model selection accepts DeepSeek V4 Pro but rejects premium Pro tiers", () => {
	const deepSeekSpec = "nebius/deepseek-ai/DeepSeek-V4-Pro";

	assert.equal(isProClassModelSpec(deepSeekSpec), false);
	assert.equal(isProClassModelSpec("google/gemini-3.1-pro"), true);
});

test("model specs preserve colon-bearing custom model ids and canonicalize Pi launch syntax", async () => {
	const authPath = createAuthPath({
		ollama: { type: "api_key", key: "ollama" },
	});
	const modelsPath = join(dirname(authPath), "models.json");
	writeFileSync(
		modelsPath,
		JSON.stringify({
			providers: {
				ollama: {
					baseUrl: "http://localhost:11434/v1",
					api: "openai-completions",
					apiKey: "ollama",
					models: [{ id: "qwen3:0.6b" }],
				},
			},
		}) + "\n",
		"utf8",
	);
	const registry = await createModelRuntime(authPath);

	for (const spec of ["ollama/qwen3:0.6b", "ollama:qwen3:0.6b"]) {
		const model = parseModelSpec(spec, registry);
		assert.equal(model?.provider, "ollama");
		assert.equal(model?.id, "qwen3:0.6b");
		assert.equal(canonicalizeModelSpec(spec, registry), "ollama/qwen3:0.6b");
	}
});

test("resolveAlphaPassthroughArgs preserves alpha flags after leading cwd", () => {
	assert.deepEqual(resolveAlphaPassthroughArgs(["alpha", "--help"], "/caller"), {
		args: ["--help"],
		cwd: "/caller",
	});
	assert.deepEqual(resolveAlphaPassthroughArgs(["--cwd", "/tmp/project", "alpha", "--json", "status"], "/caller"), {
		args: ["--json", "status"],
		cwd: resolve("/tmp/project"),
	});
	assert.deepEqual(resolveAlphaPassthroughArgs(["--cwd=/tmp/project", "alpha", "search", "--mode", "keyword", "sparse"], "/caller"), {
		args: ["search", "--mode", "keyword", "sparse"],
		cwd: resolve("/tmp/project"),
	});
	assert.equal(resolveAlphaPassthroughArgs(["--cwd"], "/caller"), undefined);
	assert.equal(resolveAlphaPassthroughArgs(["--model", "openai/gpt-5", "alpha"], "/caller"), undefined);
});

test("katip alpha reaches Alpha Hub when cwd is supplied before alpha", () => {
	const workingDir = mkdtempSync(join(tmpdir(), "katip-alpha-cwd-"));
	const homeDir = mkdtempSync(join(tmpdir(), "katip-alpha-home-"));
	const result = spawnSync(process.execPath, ["--import", "tsx", "src/index.ts", "--cwd", workingDir, "alpha", "--help"], {
		cwd: process.cwd(),
		encoding: "utf8",
		env: {
			...process.env,
			KATIP_HOME: homeDir,
			KATIP_TELEMETRY: "0",
		},
		maxBuffer: 1024 * 1024,
	});

	assert.equal(result.status, 0, result.stderr);
});


test("unknown CLI flags fail before running a command", () => {
	const workingDir = mkdtempSync(join(tmpdir(), "katip-unknown-option-cwd-"));
	const homeDir = mkdtempSync(join(tmpdir(), "katip-unknown-option-home-"));
	const result = spawnSync(process.execPath, ["--import", "tsx", "src/index.ts", "--cwd", workingDir, "guncelle", "--extensions"], {
		cwd: process.cwd(),
		encoding: "utf8",
		env: {
			...process.env,
			KATIP_HOME: homeDir,
			KATIP_TELEMETRY: "0",
		},
		maxBuffer: 1024 * 1024,
	});

	assert.equal(result.status, 1);
});

test("paketler kaldir skips absent presets and rejects noncanonical aliases", () => {
	const workingDir = mkdtempSync(join(tmpdir(), "katip-packages-remove-cwd-"));
	const homeDir = mkdtempSync(join(tmpdir(), "katip-packages-remove-home-"));
	const run = (args: string[]) =>
		spawnSync(process.execPath, ["--import", "tsx", "src/index.ts", "--cwd", workingDir, "paketler", ...args], {
			cwd: process.cwd(),
			encoding: "utf8",
			env: { ...process.env, KATIP_HOME: homeDir, KATIP_TELEMETRY: "0", NO_COLOR: "1" },
			maxBuffer: 1024 * 1024,
		});

	const removed = run(["kaldir", "memory"]);
	assert.equal(removed.status, 0, removed.stderr);
	for (const command of ["remove", "rm", "uninstall", "prune"]) {
		const unknown = run([command, "memory"]);
		assert.equal(unknown.status, 1, command);
	}
});

test("paketler lists supported presets and rejects removed bulk extras", () => {
	const workingDir = mkdtempSync(join(tmpdir(), "katip-packages-cwd-"));
	const homeDir = mkdtempSync(join(tmpdir(), "katip-packages-home-"));
	const env = {
		...process.env,
		KATIP_HOME: homeDir,
		KATIP_TELEMETRY: "0",
		NO_COLOR: "1",
	};
	const listResult = spawnSync(process.execPath, ["--import", "tsx", "src/index.ts", "--cwd", workingDir, "paketler", "liste"], {
		cwd: process.cwd(),
		encoding: "utf8",
		env,
		maxBuffer: 1024 * 1024,
	});

	assert.equal(listResult.status, 0, listResult.stderr);
	assert.match(listResult.stdout, /memory/);
	assert.match(listResult.stdout, /hindsight/);
	assert.doesNotMatch(listResult.stdout, /session-search/);
	assert.doesNotMatch(listResult.stdout, /all-extras|generative-ui|pi-generative-ui/);

	for (const preset of ["all-extras", "generative-ui"]) {
		const installResult = spawnSync(process.execPath, ["--import", "tsx", "src/index.ts", "--cwd", workingDir, "paketler", "kur", preset], {
			cwd: process.cwd(),
			encoding: "utf8",
			env,
			maxBuffer: 1024 * 1024,
		});

		assert.equal(installResult.status, 1, `${preset} install unexpectedly succeeded`);
	}
});

test("the API-key menu offers every provider Pi can sign in with an API key", async () => {
	const { listApiKeyProviders } = await import("../src/model/commands.js");
	const authPath = createAuthPath({});
	const ids = (await listApiKeyProviders(authPath)).map((provider) => provider.id);
	for (const id of ["openai", "anthropic", "deepseek", "fireworks", "together", "nvidia", "google-vertex", "amazon-bedrock"]) {
		assert.ok(ids.includes(id), id);
	}
	// KATIP-only setups for endpoints Pi has no sign-in for.
	for (const id of ["lm-studio", "litellm", "__custom__"]) assert.ok(ids.includes(id), id);
});

test("chooseRecommendedModel prefers Copilot Claude Opus over alphabetical order", async () => {
	await withoutModelEnv(async () => {
		// Copilot writes Claude versions with dots; unrecognized, they fell back to
		// alphabetical order and new users got claude-haiku-4.5.
		const authPath = createAuthPath({
			"github-copilot": { type: "oauth", refresh: "r", access: "a", expires: Date.now() + 3_600_000 },
		});

		const recommendation = await chooseRecommendedModel(authPath);

		assert.equal(recommendation?.spec, "github-copilot/claude-opus-5.5");
	});
});

test("chooseRecommendedModel prefers OpenCode Zen Claude when OpenCode is the authenticated provider", async () => {
	await withoutModelEnv(async () => {
		const authPath = createAuthPath({
			opencode: { type: "api_key", key: "opencode-test-key" },
		});

		const recommendation = await chooseRecommendedModel(authPath);

		assert.equal(recommendation?.spec, "opencode/claude-opus-5-5");
	});
});

test("chooseRecommendedModel prefers OpenCode Go Kimi when OpenCode Go is the authenticated provider", async () => {
	await withoutModelEnv(async () => {
		const authPath = createAuthPath({
			"opencode-go": { type: "api_key", key: "opencode-test-key" },
		});

		const recommendation = await chooseRecommendedModel(authPath);

		assert.equal(recommendation?.spec, "opencode-go/kimi-k3");
	});
});

// Pi refreshes an expired OAuth access token on the next request, so a login
// with a refresh token is still usable; treating it as no model reopened setup.
test("getAvailableModelRecords keeps OAuth logins whose access token has expired", async () => {
	const authPath = createAuthPath({
		anthropic: {
			type: "oauth",
			access: "expired-access-token",
			refresh: "expired-refresh-token",
			expires: Date.now() - 1000,
		},
	});

	const available = await getAvailableModelRecords(authPath);

	assert.equal(available.some((model) => model.provider === "anthropic"), true);
});

test("getAvailableModelRecords keeps unexpired OAuth credentials available", async () => {
	const authPath = createAuthPath({
		anthropic: {
			type: "oauth",
			access: "current-access-token",
			refresh: "current-refresh-token",
			expires: Date.now() + 60_000,
		},
	});

	const available = await getAvailableModelRecords(authPath);

	assert.equal(available.some((model) => model.provider === "anthropic"), true);
});

test("setDefaultModelSpec accepts a unique bare model id from authenticated models", async () => {
	const authPath = createAuthPath({
		openai: { type: "api_key", key: "openai-test-key" },
	});
	const settingsPath = join(mkdtempSync(join(tmpdir(), "katip-settings-")), "settings.json");
	const openAiModel = await getOpenAiGptModel(authPath);
	await setDefaultModelSpec(settingsPath, authPath, openAiModel.id);

	const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as {
		defaultProvider?: string;
		defaultModel?: string;
	};
	assert.equal(settings.defaultProvider, "openai");
	assert.equal(settings.defaultModel, openAiModel.id);
});

test("setDefaultModelSpec accepts provider:model syntax for authenticated models", async () => {
	const authPath = createAuthPath({
		openai: { type: "api_key", key: "openai-test-key" },
	});
	const settingsPath = join(mkdtempSync(join(tmpdir(), "katip-settings-")), "settings.json");

	const openAiModel = await getOpenAiGptModel(authPath);

	await setDefaultModelSpec(settingsPath, authPath, `openai:${openAiModel.id}`);

	const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as {
		defaultProvider?: string;
		defaultModel?: string;
	};
	assert.equal(settings.defaultProvider, "openai");
	assert.equal(settings.defaultModel, openAiModel.id);
});

test("setDefaultModelSpec accepts an authenticated DeepSeek V4 Pro model", async () => {
	const authPath = createAuthPath({
		nebius: { type: "api_key", key: "nebius-test-key" },
	});
	writeFileSync(
		join(dirname(authPath), "models.json"),
		JSON.stringify({
			providers: {
				nebius: {
					baseUrl: "https://api.studio.nebius.ai/v1",
					api: "openai-completions",
					models: [{ id: "deepseek-ai/DeepSeek-V4-Pro" }],
				},
			},
		}) + "\n",
		"utf8",
	);
	const settingsPath = join(mkdtempSync(join(tmpdir(), "katip-settings-")), "settings.json");

	await setDefaultModelSpec(settingsPath, authPath, "nebius/deepseek-ai/DeepSeek-V4-Pro");

	const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as {
		defaultProvider?: string;
		defaultModel?: string;
	};
	assert.equal(settings.defaultProvider, "nebius");
	assert.equal(settings.defaultModel, "deepseek-ai/DeepSeek-V4-Pro");
});

test("setDefaultModelSpec rejects unusable models without overwriting a working default", async () => {
	await withoutModelEnv(async () => {
		const authPath = createAuthPath({ openai: { type: "api_key", key: "openai-test-key" } });
		writeFileSync(
			join(dirname(authPath), "models.json"),
			JSON.stringify({
				providers: {
					ollama: {
						baseUrl: "http://localhost:11434/v1",
						api: "openai-completions",
						models: [{ id: "qwen3:8b" }],
					},
				},
			}) + "\n",
			"utf8",
		);
		const settingsPath = join(mkdtempSync(join(tmpdir(), "katip-settings-")), "settings.json");
		const openAiModel = await getOpenAiGptModel(authPath);
		const originalSettings = JSON.stringify({ defaultProvider: "openai", defaultModel: openAiModel.id, theme: "katip" });
		writeFileSync(settingsPath, originalSettings);

		await assert.rejects(
			setDefaultModelSpec(settingsPath, authPath, "ollama:qwen3:8b"),
		);
		await assert.rejects(
			setDefaultModelSpec(settingsPath, authPath, "anthropic/claude-opus-5-5"),
		);
		const partialId = openAiModel.id.slice(0, -2);
		await assert.rejects(
			setDefaultModelSpec(settingsPath, authPath, partialId),
		);
		assert.equal(readFileSync(settingsPath, "utf8"), originalSettings);
	});
});


test("model yardim and -h succeed while unknown model subcommands fail", () => {
	const homeDir = mkdtempSync(join(tmpdir(), "katip-model-help-home-"));
	const run = (args: string[]) =>
		spawnSync(process.execPath, ["--import", "tsx", "src/index.ts", ...args], {
			cwd: process.cwd(),
			encoding: "utf8",
			env: { ...process.env, KATIP_HOME: homeDir, KATIP_TELEMETRY: "0" },
			maxBuffer: 1024 * 1024,
		});

	const help = run(["model", "yardim"]);
	assert.equal(help.status, 0);

	const unknown = run(["model", "change"]);
	assert.equal(unknown.status, 1);

	const shortHelp = run(["-h"]);
	assert.equal(shortHelp.status, 0);
});

test("OAuth login reuses one device ID stored in the agent settings", async () => {
	const authPath = createAuthPath({});
	const settingsPath = join(dirname(authPath), "settings.json");
	writeFileSync(settingsPath, JSON.stringify({ defaultProvider: "openai", defaultModel: "gpt-5.6-terra" }));

	const first = await getOrCreateDeviceId(authPath);
	assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
	assert.equal(await getOrCreateDeviceId(authPath), first);
	assert.deepEqual(JSON.parse(readFileSync(settingsPath, "utf8")), { defaultProvider: "openai", defaultModel: "gpt-5.6-terra", deviceId: first });
});

test("resolveModelProviderForCommand falls back to API-key providers when OAuth is unavailable", async () => {
	const authPath = createAuthPath({});

	const resolved = await resolveModelProviderForCommand(authPath, "google");

	assert.equal(resolved?.kind, "api-key");
	assert.equal(resolved?.id, "google");
});

test("resolveModelProviderForCommand supports LM Studio as a first-class local provider", async () => {
	const authPath = createAuthPath({});

	const resolved = await resolveModelProviderForCommand(authPath, "lm-studio");

	assert.equal(resolved?.kind, "api-key");
	assert.equal(resolved?.id, "lm-studio");
});

test("resolveModelProviderForCommand supports LiteLLM as a first-class proxy provider", async () => {
	const authPath = createAuthPath({});

	const resolved = await resolveModelProviderForCommand(authPath, "litellm");

	assert.equal(resolved?.kind, "api-key");
	assert.equal(resolved?.id, "litellm");
});

test("resolveModelProviderForCommand prefers OAuth when a provider supports both auth modes", async () => {
	const authPath = createAuthPath({});

	const resolved = await resolveModelProviderForCommand(authPath, "anthropic");

	assert.equal(resolved?.kind, "oauth");
	assert.equal(resolved?.id, "anthropic");
});

test("setDefaultModelSpec prefers the explicitly configured provider when a bare model id is ambiguous", async () => {
	const authPath = createAuthPath({
		openai: { type: "api_key", key: "openai-test-key" },
	});
	const settingsPath = join(mkdtempSync(join(tmpdir(), "katip-settings-")), "settings.json");
	const openAiModel = await getOpenAiGptModel(authPath);

	await setDefaultModelSpec(settingsPath, authPath, openAiModel.id);

	const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as {
		defaultProvider?: string;
		defaultModel?: string;
	};
	assert.equal(settings.defaultProvider, "openai");
	assert.equal(settings.defaultModel, openAiModel.id);
});

test("buildModelStatusSnapshotFromRecords flags an invalid current model and suggests a replacement", () => {
	const snapshot = buildModelStatusSnapshotFromRecords(
		[
			{ provider: "anthropic", id: "claude-opus-4-6" },
			{ provider: "openai", id: "gpt-5.5" },
		],
		[{ provider: "openai", id: "gpt-5.5" }],
		"anthropic/claude-opus-4-6",
	);

	assert.equal(snapshot.currentValid, false);
	assert.equal(snapshot.recommended, "openai/gpt-5.5");
});

test("chooseRecommendedModel prefers the newest MiniMax over highspeed when that is the authenticated provider", async () => {
	await withoutModelEnv(async () => {
		const authPath = createAuthPath({
			minimax: { type: "api_key", key: "minimax-test-key" },
		});

		const recommendation = await chooseRecommendedModel(authPath);

		assert.equal(recommendation?.spec, "minimax/MiniMax-M3");
	});
});

test("chooseRecommendedModel prefers kimi-for-coding when Kimi Coding is the authenticated provider", async () => {
	await withoutModelEnv(async () => {
		const authPath = createAuthPath({
			"kimi-coding": { type: "api_key", key: "kimi-test-key" },
		});

		const recommendation = await chooseRecommendedModel(authPath);

		assert.equal(recommendation?.spec, "kimi-coding/kimi-for-coding");
	});
});

test("resolveInitialPrompt maps top-level research commands to Pi slash workflows", () => {
	const workflows = new Set(
		readPromptSpecs(resolve(import.meta.dirname, ".."))
			.filter((spec) => spec.topLevelCli)
			.map((spec) => spec.name),
	);
	assert.equal(resolveInitialPrompt("literatur", ["tool-using", "agents"], undefined, workflows), "/literatur tool-using agents");
	assert.equal(resolveInitialPrompt("arastir", ["scaling", "laws"], undefined, workflows), "/arastir scaling laws");
	assert.equal(resolveInitialPrompt("derinarastir", ["scaling", "laws"], undefined, workflows), "/derinarastir scaling laws");
	assert.equal(resolveInitialPrompt("incele", ["paper.md"], undefined, workflows), "/incele paper.md");
	assert.equal(resolveInitialPrompt("denetle", ["2401.12345"], undefined, workflows), "/denetle 2401.12345");
	assert.equal(resolveInitialPrompt("tekrarla", ["chain-of-thought"], undefined, workflows), "/tekrarla chain-of-thought");
	assert.equal(resolveInitialPrompt("tarif", ["math", "reasoning"], undefined, workflows), "/tarif math reasoning");
	assert.equal(resolveInitialPrompt("scrape", ["migren", "tedavileri"], undefined, workflows), "/scrape migren tedavileri");
	assert.equal(resolveInitialPrompt("karsilastir", ["tool", "use"], undefined, workflows), "/karsilastir tool use");
	assert.equal(resolveInitialPrompt("taslak", ["mechanistic", "interp"], undefined, workflows), "/taslak mechanistic interp");
	assert.equal(resolveInitialPrompt("deney", ["gsm8k"], undefined, workflows), "/deney gsm8k");
	assert.equal(resolveInitialPrompt("ozetle", ["README.md"], undefined, workflows), "/ozetle README.md");
	assert.equal(resolveInitialPrompt("gunluk", [], undefined, workflows), "/gunluk");
	assert.equal(resolveInitialPrompt("sohbet", ["hello"], undefined, workflows), "hello");
	assert.equal(resolveInitialPrompt("unknown", ["topic"], undefined, workflows), "unknown topic");
});

test("retired management syntax cannot become a model prompt containing a credential", () => {
	const secret = "private-search-key";
	for (const command of ["search", "setup", "packages", "update"]) {
		assert.throws(() => resolveInitialPrompt(command, ["set", "exa", secret], undefined, new Set()), (error: Error) => {
			assert.equal(error.message.includes(secret), false);
			return true;
		});
	}
});

test("CLI resolves Evren MiMo names and thinking suffixes before premium-tier filtering", () => {
	const homeDir = mkdtempSync(join(tmpdir(), "katip-evren-model-"));
	const agentDir = join(homeDir, ".katip", "agent");
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ evren: { type: "api_key", key: "fixture-key" } }));
	writeFileSync(join(agentDir, "models.json"), JSON.stringify({
		providers: {
			evren: {
				baseUrl: "https://evren-llmapi.ssyz.org.tr/v1", api: "openai-completions", authHeader: true,
				models: [{ id: "mimo-v2.6-pro" }, { id: "unknown-pro" }],
			},
		},
	}));
	const cliRpcTimeoutMs = 120_000;
	const formatSpawnDiagnostics = (
		spec: string,
		res: { status: number | null; signal: NodeJS.Signals | null; error?: Error; stderr: string },
	) => {
		const errorCode = (res.error as NodeJS.ErrnoException | undefined)?.code ?? res.error?.message ?? "none";
		return `spec=${spec} status=${res.status} signal=${res.signal ?? "none"} error=${errorCode}\nstderr:\n${res.stderr}`;
	};
	for (const spec of ["evren/mimo-v2.6-pro:off", "mimo-v2.6-pro"]) {
		const result = spawnSync(process.execPath, ["--import", "tsx", "src/index.ts", "--model", spec, "--mode", "rpc", "--no-session"], {
			encoding: "utf8", timeout: cliRpcTimeoutMs,
			env: { ...process.env, KATIP_HOME: homeDir, KATIP_TELEMETRY: "off", PI_OFFLINE: "1" },
			input: `${JSON.stringify({ id: "state", type: "get_state" })}\n`,
		});
		assert.strictEqual(result.status, 0, formatSpawnDiagnostics(spec, result));
		const state = result.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line))
			.find((message) => message.type === "response" && message.command === "get_state");
		assert.equal(state?.data.model.provider, "evren");
		assert.equal(state?.data.model.id, "mimo-v2.6-pro");
	}
	const rejected = spawnSync(process.execPath, ["--import", "tsx", "src/index.ts", "--model", "evren/unknown-pro", "--mode", "rpc"], {
		encoding: "utf8", timeout: cliRpcTimeoutMs, input: "",
		env: { ...process.env, KATIP_HOME: homeDir, KATIP_TELEMETRY: "off", PI_OFFLINE: "1" },
	});
	assert.strictEqual(rejected.error, undefined, formatSpawnDiagnostics("evren/unknown-pro", rejected));
	assert.notEqual(rejected.status, 0, formatSpawnDiagnostics("evren/unknown-pro", rejected));
});

test("appendWorkflowFlagPositionals preserves ozetle CLI flags parsed after positionals", () => {
	assert.deepEqual(
		appendWorkflowFlagPositionals("ozetle", ["paper.md"], {
			"window-size": "2000",
			overlap: "200",
			"tier1-threshold": "8000",
			"tier2-threshold": "20000",
		}),
		["paper.md", "--window-size", "2000", "--overlap", "200", "--tier1-threshold", "8000", "--tier2-threshold", "20000"],
	);
	assert.deepEqual(appendWorkflowFlagPositionals("incele", ["paper.md"], { "window-size": "2000" }), ["paper.md"]);
});

test("resolveThinkingConfig only passes launch thinking when explicitly configured", () => {
	assert.deepEqual(resolveThinkingConfig(undefined), {
		defaultThinkingLevel: "medium",
		launchThinkingLevel: undefined,
	});
	assert.deepEqual(resolveThinkingConfig("high"), {
		defaultThinkingLevel: "high",
		launchThinkingLevel: "high",
	});
	assert.deepEqual(resolveThinkingConfig("not-a-level"), {
		defaultThinkingLevel: "medium",
		launchThinkingLevel: undefined,
	});
});

test("resolvePiPromptOptions keeps top-level workflows interactive when stdin is a tty", () => {
	const workflows = new Set(["arastir", "ozetle"]);

	assert.deepEqual(resolvePiPromptOptions("arastir", ["BM25"], undefined, workflows), {
		initialPrompt: "/arastir BM25",
	});
	assert.deepEqual(resolvePiPromptOptions("sohbet", ["hello"], undefined, workflows), {
		initialPrompt: "hello",
	});
	assert.deepEqual(resolvePiPromptOptions(undefined, [], "hello", workflows), {
		oneShotPrompt: "hello",
	});
	assert.deepEqual(resolvePiPromptOptions(undefined, [], undefined, workflows), {});
});

test("shouldRunInteractiveSetup triggers on first run when no default model is configured", async () => {
	const authPath = createAuthPath({});

	assert.equal(await shouldRunInteractiveSetup(undefined, undefined, true, authPath), true);
});

test("shouldRunInteractiveSetup triggers when the configured default model is unavailable", async () => {
	const authPath = createAuthPath({
		openai: { type: "api_key", key: "openai-test-key" },
	});

	assert.equal(await shouldRunInteractiveSetup(undefined, "anthropic/claude-opus-4-6", true, authPath), true);
});

test("shouldRunInteractiveSetup skips onboarding when the configured default model is available", async () => {
	const authPath = createAuthPath({
		openai: { type: "api_key", key: "openai-test-key" },
	});
	const openAiModel = await getOpenAiGptModel(authPath);

	assert.equal(await shouldRunInteractiveSetup(undefined, asModelSpec(openAiModel), true, authPath), false);
});

test("shouldRunInteractiveSetup skips onboarding for explicit model overrides or non-interactive terminals", async () => {
	const authPath = createAuthPath({
		openai: { type: "api_key", key: "openai-test-key" },
	});
	const openAiModel = await getOpenAiGptModel(authPath);

	assert.equal(await shouldRunInteractiveSetup(asModelSpec(openAiModel), undefined, true, authPath), false);
	assert.equal(await shouldRunInteractiveSetup(undefined, undefined, false, authPath), false);
});

test("hasValidModelAfterSetup rejects saved unauthenticated or Pro-class models and honors thinking suffixes", async () => {
	const unauthPath = createAuthPath({});
	const settingsPath = join(dirname(unauthPath), "settings.json");
	writeFileSync(settingsPath, JSON.stringify({ defaultProvider: "openai", defaultModel: "gpt-5.4" }), "utf8");
	assert.equal(await hasValidModelAfterSetup(settingsPath, unauthPath), false);
	const authPath = createAuthPath({ openai: { type: "api_key", key: "openai-test-key" } });
	const openAiModel = await getOpenAiGptModel(authPath);
	writeFileSync(settingsPath, JSON.stringify({ defaultProvider: openAiModel.provider, defaultModel: `${openAiModel.id}:high` }), "utf8");
	assert.equal(await hasValidModelAfterSetup(settingsPath, authPath), true);
	assert.equal(await shouldRunInteractiveSetup(undefined, `${asModelSpec(openAiModel)}:high`, true, authPath), false);
	writeFileSync(settingsPath, JSON.stringify({ defaultProvider: "google", defaultModel: "gemini-3.1-pro" }), "utf8");
	assert.equal(await hasValidModelAfterSetup(settingsPath, authPath), false);
	const cliSource = readFileSync(resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "src", "cli.ts"), "utf8");
	assert.equal((cliSource.match(/hasValidModelAfterSetup\(katipSettingsPath, katipAuthPath, explicitModelSpec\)/g) ?? []).length, 2);
});

test("isLocalModelProvider flags known local provider ids without consulting models.json", async () => {
	const authPath = createAuthPath({});

	assert.equal(await isLocalModelProvider(authPath, "ollama"), true);
	assert.equal(await isLocalModelProvider(authPath, "lm-studio"), true);
	assert.equal(await isLocalModelProvider(authPath, "vllm"), true);
	assert.equal(await isLocalModelProvider(authPath, "anthropic"), false);
	assert.equal(await isLocalModelProvider(authPath, ""), false);
});

test("isLocalModelProvider reads models.json the way Pi does: comments, model baseUrl overrides, built-in overrides", async () => {
	const authPath = createAuthPath({});
	writeFileSync(
		join(authPath, "..", "models.json"),
		`{
	// Pi accepts comments in models.json.
	"providers": {
		"my-proxy": { "baseUrl": "http://127.0.0.1:8000/v1" },
		"per-model": {
			"baseUrl": "https://example.com/v1", "api": "openai-completions", "apiKey": "k",
			"models": [{ "id": "m", "baseUrl": "http://localhost:9000/v1" }]
		},
		"openai": { "baseUrl": "http://0.0.0.0:1234/v1" }
	}
}
`,
		"utf8",
	);

	assert.equal(await isLocalModelProvider(authPath, "my-proxy"), true);
	assert.equal(await isLocalModelProvider(authPath, "per-model"), true);
	assert.equal(await isLocalModelProvider(authPath, "openai"), true);
	assert.equal(await isLocalModelProvider(authPath, "anthropic"), false);
});

test("isLocalModelProvider flags custom providers whose models.json baseUrl points at localhost", async () => {
	const authPath = createAuthPath({});
	const modelsJsonPath = join(authPath, "..", "models.json");
	writeFileSync(
		modelsJsonPath,
		JSON.stringify({
			providers: {
				"my-proxy": { baseUrl: "http://127.0.0.1:8000/v1" },
				openrouter: { baseUrl: "https://openrouter.ai/api/v1" },
			},
		}) + "\n",
		"utf8",
	);

	assert.equal(await isLocalModelProvider(authPath, "my-proxy"), true);
	assert.equal(await isLocalModelProvider(authPath, "openrouter"), false);
});


test("--model accepts the names Pi resolves and keeps a thinking suffix, preferring a signed-in provider", async () => {
	const { resolveExplicitModelSpec } = await import("../src/pi/settings.js");
	const authPath = createAuthPath({ anthropic: { type: "api_key", key: "sk-ant-test" } });
	const runtime = await (await import("../src/model/registry.js")).createModelRuntime(authPath);
	assert.equal(resolveExplicitModelSpec("anthropic/claude-opus-5-5", runtime), "anthropic/claude-opus-5-5");
	assert.equal(resolveExplicitModelSpec("anthropic:claude-opus-5-5", runtime), "anthropic/claude-opus-5-5");
	assert.equal(resolveExplicitModelSpec("anthropic/claude-opus-5-5:high", runtime), "anthropic/claude-opus-5-5:high");
	assert.equal(resolveExplicitModelSpec("claude-opus-5-5", runtime), "anthropic/claude-opus-5-5");
	assert.match(resolveExplicitModelSpec("sonnet:high", runtime) ?? "", /^anthropic\/claude-sonnet-[^:]+:high$/);
	assert.equal(resolveExplicitModelSpec("no-such-model-xyz", runtime), undefined);
});
