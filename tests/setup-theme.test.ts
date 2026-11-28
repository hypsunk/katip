import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { Writable } from "node:stream";
import test from "node:test";

import { visibleWidth } from "@earendil-works/pi-tui";

import { colorEnabled, MAUVE, printSetupHeader } from "../src/ui/terminal.js";
import { createKatipOutput } from "../src/ui/theme-output.js";

/** The proxy exposes the terminal size clack reads on every render. */
type SizedOutput = Writable & { readonly columns: number; readonly rows: number };

class FakeStream extends EventEmitter {
	chunks: string[] = [];
	isTTY = true;
	columns = 80;
	rows = 24;

	write(chunk: string, callback?: (error?: Error | null) => void): boolean {
		this.chunks.push(String(chunk));
		callback?.();
		return true;
	}

	get text(): string {
		return this.chunks.join("");
	}
}

function asStream(stream: FakeStream): NodeJS.WriteStream {
	return stream as unknown as NodeJS.WriteStream;
}

function writeTo(stream: NodeJS.WritableStream, text: string): Promise<void> {
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	stream.write(text, (error?: Error | null) => (error ? reject(error) : resolve()));
	return promise;
}

function withEnv(overrides: Record<string, string | undefined>, run: () => void): void {
	const saved = new Map<string, string | undefined>();
	for (const [key, value] of Object.entries(overrides)) {
		saved.set(key, process.env[key]);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		run();
	} finally {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

test("combined SGR parameters keep their non-colour codes and gain the KATIP accent", async () => {
	const target = new FakeStream();
	const output = createKatipOutput(asStream(target));

	await writeTo(output, "\x1b[1;36mKATIP\x1b[0m");

	assert.equal(target.text, `\x1b[1m${MAUVE}KATIP\x1b[0m`);
});

test("extended RGB colour groups are forwarded byte for byte", async () => {
	const target = new FakeStream();
	const output = createKatipOutput(asStream(target));
	const sequence = "\x1b[38;2;32;33;90mRGB\x1b[0m";

	await writeTo(output, sequence);

	assert.equal(target.text, sequence);
});

test("NO_COLOR drops colour SGR but cursor and clear controls survive", async () => {
	const target = new FakeStream();
	const output = createKatipOutput(asStream(target));

	withEnv({ NO_COLOR: undefined, TERM: "xterm-256color", FORCE_COLOR: "1" }, () => {
		assert.equal(colorEnabled(asStream(target)), true);
		printSetupHeader(asStream(target));
	});
	const colored = target.text;
	assert.match(colored, /\x1b\[38;2;/);

	target.chunks = [];
	withEnv({ NO_COLOR: "1" }, () => {
		assert.equal(colorEnabled(asStream(target)), false);
		printSetupHeader(asStream(target));
	});
	assert.doesNotMatch(target.text, /\x1b\[/);

	target.chunks = [];
	await writeTo(output, "\x1b[?25l\x1b[2J\x1b[?25h");
	assert.equal(target.text, "\x1b[?25l\x1b[2J\x1b[?25h");
});

test("the proxy reports the live terminal size after a resize", () => {
	const target = new FakeStream();
	const output = createKatipOutput(asStream(target)) as SizedOutput;
	let forwarded = 0;
	output.on("resize", () => {
		forwarded += 1;
	});

	assert.equal(output.columns, 80);
	assert.equal(output.rows, 24);
	assert.equal(target.listenerCount("resize"), 1);

	target.columns = 40;
	target.rows = 12;
	target.emit("resize");

	assert.equal(output.columns, 40);
	assert.equal(output.rows, 12);
	assert.equal(forwarded, 1);
});

test("the setup header picks the logo size from the terminal width", () => {
	const render = (columns: number, rows: number): string[] => {
		const target = new FakeStream();
		target.columns = columns;
		target.rows = rows;
		withEnv({ NO_COLOR: "1" }, () => printSetupHeader(asStream(target)));
		return target.text.split("\n");
	};

	const wide = render(100, 30).filter((line) => line.includes("█"));
	assert.equal(wide.length, 10);
	assert.deepEqual(new Set(wide.map((line) => visibleWidth(line.trimStart()))), new Set([68]));
	assert.equal(visibleWidth(wide[0]) - visibleWidth(wide[0].trimStart()), 16);

	const normal = render(60, 20).filter((line) => line.includes("█"));
	assert.equal(normal.length, 5);
	assert.deepEqual(new Set(normal.map((line) => visibleWidth(line.trimStart()))), new Set([34]));

	const wordmark = render(30, 16).map((line) => line.trim());
	assert.ok(wordmark.includes("KATIP"));

	const tiny = render(4, 10);
	assert.ok(!tiny.some((line) => line.includes("█")));
});
