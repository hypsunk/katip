import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { getKatipAgentDir, getKatipHome } from "../src/config/paths.js";
import { buildSetupChildEnv, identityDirMismatch, registerSetupCommand } from "../extensions/research-tools/commands/setup-command.js";

const NON_INTERACTIVE = /etkileşimli terminal gerekir/;
const COMPLETED = /Kurulum tamamlandı\. Yeni \.env/;
const CANCELLED = /Kurulum iptal edildi/;
const UNCONFIRMED = /tamamlandığı doğrulanmadı/;
const FAILED = /Kurulum tamamlanamadı/;

class FakeChild extends EventEmitter {
	exitCode: number | null = null;
	killed = false;
	kill(): boolean {
		this.killed = true;
		this.exitCode = 1;
		return true;
	}
	send(): boolean {
		return true;
	}
}

type Harness = {
	notifications: { message: string; type?: string }[];
	spawned: number;
	children: FakeChild[];
	stops: number;
	starts: number;
	renders: number;
	doneCalls: number;
	handler: (args: string, ctx: unknown) => Promise<void>;
};

function makeHarness(options: {
	spawn?: () => FakeChild;
	handshake?: (id: string, active: boolean) => Promise<boolean>;
	spawnThrows?: boolean;
} = {}): Harness {
	const harness: Harness = {
		notifications: [],
		spawned: 0,
		children: [],
		stops: 0,
		starts: 0,
		renders: 0,
		doneCalls: 0,
		handler: async () => {},
	};
	let registered: { handler: (args: string, ctx: unknown) => Promise<void> } | undefined;
	registerSetupCommand(
		{
			registerCommand: (_name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
				registered = command;
			},
		} as never,
		{
			handshake: options.handshake ?? (async () => true),
			spawn: () => {
				harness.spawned += 1;
				if (options.spawnThrows) throw new Error("spawn failed");
				const child = options.spawn?.() ?? new FakeChild();
				harness.children.push(child);
				return child as never;
			},
		},
	);
	harness.handler = registered!.handler;
	return harness;
}

function makeContext(harness: Harness, overrides: { mode?: string; args?: string[]; idle?: boolean } = {}) {
	const ctx = {
		mode: overrides.mode ?? "tui",
		cwd: process.cwd(),
		isIdle: () => overrides.idle ?? true,
		waitForIdle: async () => {},
		ui: {
			notify: (message: string, type?: string) => {
				harness.notifications.push({ message, type });
			},
			custom: async (factory: (tui: unknown, theme: unknown, keys: unknown, done: (value: unknown) => void) => unknown) => {
				return await new Promise((resolvePromise) => {
					const tui = {
						stop: () => {
							harness.stops += 1;
						},
						start: () => {
							harness.starts += 1;
						},
						requestRender: () => {
							harness.renders += 1;
						},
					};
					Promise.resolve(factory(tui, {}, {}, (value: unknown) => {
						harness.doneCalls += 1;
						resolvePromise(value);
					})).catch(() => {
						// The command never rejects; a rejection here would be a bug.
					});
				});
			},
		},
	};
	return ctx;
}

function withTty<T>(run: () => Promise<T>): Promise<T> {
	const stdin = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
	const stdout = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
	Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
	Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
	return run().finally(() => {
		if (stdin) Object.defineProperty(process.stdin, "isTTY", stdin);
		if (stdout) Object.defineProperty(process.stdout, "isTTY", stdout);
	});
}

test("a non-interactive or RPC session never spawns the wizard", async () => {
	for (const mode of ["text", "rpc", "json"]) {
		const harness = makeHarness();
		await harness.handler("", makeContext(harness, { mode }));
		assert.equal(harness.spawned, 0, mode);
		assert.equal(harness.stops, 0, mode);
		assert.match(harness.notifications.at(-1)?.message ?? "", NON_INTERACTIVE, mode);
	}
});

test("arguments and a second concurrent run are refused without touching the terminal", async () => {
	const harness = makeHarness();
	await harness.handler("ekstra", makeContext(harness));
	assert.equal(harness.spawned, 0);
	assert.equal(harness.notifications.at(-1)?.message, "Kullanım: /kurulum");

	await withTty(async () => {
		const child = new FakeChild();
		const busy = makeHarness({ spawn: () => child });
		const first = busy.handler("", makeContext(busy));
		await new Promise((resolvePromise) => setImmediate(resolvePromise));
		await busy.handler("", makeContext(busy));
		assert.equal(busy.notifications.at(-1)?.message, "Kurulum zaten açık.");
		child.emit("close", 0);
		await first;
	});
});

test("the child environment drops only the file's own keys", () => {
	const home = mkdtempSync(join(tmpdir(), "katip-setup-env-"));
	const saved = { ...process.env };
	try {
		process.env.KATIP_HOME = home;
		const cwd = mkdtempSync(join(tmpdir(), "katip-setup-cwd-"));
		try {
			process.env.FROM_FILE = "file";
			process.env.FROM_SHELL = "shell";
			process.env.EMPTY_SHELL = "";
			process.env.KATIP_PROJECT_ENV_PATH = resolve(cwd, ".env");
			process.env.KATIP_PROJECT_ENV_KEYS = JSON.stringify(["FROM_FILE", "NOT_IN_ENV"]);
			const { env, note } = buildSetupChildEnv(cwd);
			assert.equal(note, undefined);
			assert.equal(env.FROM_FILE, undefined, "a file-loaded key must not look like a shell variable");
			assert.equal(env.FROM_SHELL, "shell");
			assert.equal(env.EMPTY_SHELL, "");
			assert.equal(env.KATIP_PROJECT_ENV_KEYS, undefined);
			assert.equal(env.KATIP_PROJECT_ENV_PATH, undefined);
			assert.equal(env.KATIP_HOME, dirname(getKatipHome()));
			// The parent's own environment is untouched.
			assert.equal(process.env.FROM_FILE, "file");
			assert.equal(process.env.KATIP_PROJECT_ENV_KEYS, JSON.stringify(["FROM_FILE", "NOT_IN_ENV"]));
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}

		// Metadata for another project, or no metadata at all, keeps the environment.
		const otherCwd = mkdtempSync(join(tmpdir(), "katip-setup-other-"));
		try {
			process.env.KATIP_PROJECT_ENV_PATH = resolve(otherCwd, "elsewhere", ".env");
			process.env.KATIP_PROJECT_ENV_KEYS = JSON.stringify(["FROM_FILE"]);
			const { env, note } = buildSetupChildEnv(otherCwd);
			assert.equal(env.FROM_FILE, "file");
			assert.match(note ?? "", /öncelikli kalabilir/);
		} finally {
			rmSync(otherCwd, { recursive: true, force: true });
		}
	} finally {
		process.env = saved;
		rmSync(home, { recursive: true, force: true });
	}
});

test("a different Pi identity directory stops the handoff before spawning", async () => {
	const saved = process.env.PI_CODING_AGENT_DIR;
	try {
		process.env.PI_CODING_AGENT_DIR = join(tmpdir(), "katip-other-identity");
		assert.equal(identityDirMismatch(), true);
		const harness = makeHarness();
		await withTty(async () => {
			await harness.handler("", makeContext(harness));
		});
		assert.equal(harness.spawned, 0);
		assert.match(harness.notifications.at(-1)?.message ?? "", /farklı bir Pi kimlik dizini/);
	} finally {
		if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = saved;
	}
});

test("a completed wizard restores the chat once and reports the restart", async () => {
	const child = new FakeChild();
	const harness = makeHarness({ spawn: () => child });
	await withTty(async () => {
		const running = harness.handler("", makeContext(harness));
		await new Promise((resolvePromise) => setImmediate(resolvePromise));
		child.emit("message", { type: "katip.setup.result", completed: true });
		child.emit("close", 0);
		await running;
	});
	assert.equal(harness.stops, 1);
	assert.equal(harness.starts, 1);
	assert.equal(harness.renders, 1);
	assert.equal(harness.doneCalls, 1);
	assert.match(harness.notifications.at(-1)?.message ?? "", COMPLETED);
});

test("an exit without a verified result is never reported as success", async () => {
	const cases: { messages: unknown[]; expected: RegExp }[] = [
		{ messages: [{ type: "katip.setup.result", completed: false }], expected: CANCELLED },
		{ messages: [], expected: UNCONFIRMED },
		{ messages: [{ type: "katip.setup.result", completed: "yes" }], expected: UNCONFIRMED },
	];
	for (const { messages, expected } of cases) {
		const child = new FakeChild();
		const harness = makeHarness({ spawn: () => child });
		await withTty(async () => {
			const running = harness.handler("", makeContext(harness));
			await new Promise((resolvePromise) => setImmediate(resolvePromise));
			for (const message of messages) child.emit("message", message);
			child.emit("close", 0);
			await running;
		});
		assert.match(harness.notifications.at(-1)?.message ?? "", expected);
	}
});

test("a failed or double-signalled child resolves the handoff exactly once", async () => {
	const savedExit = process.exit;
	let exitCalls = 0;
	process.exit = (() => {
		exitCalls += 1;
		return undefined as never;
	}) as never;
	try {
		const child = new FakeChild();
		const harness = makeHarness({ spawn: () => child });
		await withTty(async () => {
			const running = harness.handler("", makeContext(harness));
			await new Promise((resolvePromise) => setImmediate(resolvePromise));
			child.emit("error", new Error("boom"));
			child.emit("close", 1);
			await running;
		});
		assert.equal(harness.starts, 1);
		assert.equal(harness.doneCalls, 1);
		assert.match(harness.notifications.at(-1)?.message ?? "", FAILED);

		const throwing = makeHarness({ spawnThrows: true });
		await withTty(async () => {
			await throwing.handler("", makeContext(throwing));
		});
		assert.equal(throwing.starts, 1);
		assert.equal(throwing.doneCalls, 1);
		assert.match(throwing.notifications.at(-1)?.message ?? "", FAILED);
		assert.equal(exitCalls, 0, "the chat process must never be terminated");
	} finally {
		process.exit = savedExit;
	}
});

test("a failed handshake leaves the chat alive and points at the terminal command", async () => {
	const harness = makeHarness({ handshake: async () => false });
	await withTty(async () => {
		await harness.handler("", makeContext(harness));
	});
	assert.equal(harness.spawned, 0);
	assert.equal(harness.stops, 0);
	assert.match(harness.notifications.at(-1)?.message ?? "", /güvenle askıya alınamadı/);
});

test("an identity check compares the agent directory case-insensitively on Windows", () => {
	const saved = process.env.PI_CODING_AGENT_DIR;
	try {
		process.env.PI_CODING_AGENT_DIR = getKatipAgentDir(getKatipHome()).toUpperCase();
		assert.equal(identityDirMismatch(), process.platform !== "win32");
	} finally {
		if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = saved;
	}
});
