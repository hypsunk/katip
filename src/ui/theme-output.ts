import { Writable } from "node:stream";

import { ASH, MAUVE, ROSE, SAGE, YELLOW } from "./terminal.js";

/**
 * clack only exposes ANSI colour names (red/green/yellow/magenta/cyan/gray), so
 * the setup wizard gets the KATIP palette by rewriting those SGR foreground
 * codes on their way to the terminal. Nothing else is touched.
 */
const FOREGROUND_MAP: Readonly<Record<string, string>> = {
	"31": ROSE,
	"32": SAGE,
	"33": YELLOW,
	"35": MAUVE,
	"36": MAUVE,
	"90": ASH,
};

/** Extended colour introducers whose following parameters are data, not codes. */
const EXTENDED_COLOURS: Readonly<Record<string, true>> = { "38": true, "48": true, "58": true };

const SGR_PATTERN = /\x1b\[([0-9;]*)m/g;

function rewriteSgr(params: string): string {
	// "\x1b[m" is a bare reset; keep it byte-identical.
	if (params === "") return "\x1b[m";

	const parts = params.split(";");
	const out: string[] = [];
	let pending: string[] = [];
	const flush = (): void => {
		if (pending.length === 0) return;
		out.push(`\x1b[${pending.join(";")}m`);
		pending = [];
	};

	for (let index = 0; index < parts.length; index++) {
		const part = parts[index];
		if (EXTENDED_COLOURS[part]) {
			const mode = parts[index + 1];
			if (mode === "2") {
				// 38;2;r;g;b — five parameters, none of them a palette code.
				pending.push(...parts.slice(index, index + 5));
				index += 4;
				continue;
			}
			if (mode === "5") {
				// 38;5;n — three parameters.
				pending.push(...parts.slice(index, index + 3));
				index += 2;
				continue;
			}
			pending.push(part);
			continue;
		}

		const mapped = FOREGROUND_MAP[part];
		if (mapped) {
			flush();
			out.push(mapped);
			continue;
		}
		pending.push(part);
	}

	flush();
	return out.join("");
}

/**
 * A stdout proxy for clack: it forwards `isTTY`/`columns`/`rows` and resize
 * events to the real stream, maps the palette on write, and never ends stdout.
 */
export function createKatipOutput(target: NodeJS.WriteStream = process.stdout): Writable {
	const proxy = new Writable({
		write(chunk: Buffer | string, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
			const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
			target.write(text.replace(SGR_PATTERN, (_match, params: string) => rewriteSgr(params)), callback);
		},
	});

	Object.defineProperties(proxy, {
		isTTY: { get: () => target.isTTY, configurable: true },
		columns: { get: () => target.columns, configurable: true },
		rows: { get: () => target.rows, configurable: true },
	});

	// One listener for the lifetime of the proxy: clack re-reads columns at every
	// render, so it only needs the event forwarded, not a subscription per prompt.
	target.on("resize", () => proxy.emit("resize"));

	return proxy;
}
