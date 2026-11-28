import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { resolveArxivDoi } from "../extensions/research-tools/databases/science-database-arxiv-doi.js";
import { citationContexts } from "../extensions/research-tools/databases/science-database-citation-contexts.js";
import {
	fetchSemanticScholar,
	parseRetryAfterMs,
	ScienceDatabaseRequestError,
	SEMANTIC_SCHOLAR_MIN_GAP_MS,
} from "../extensions/research-tools/databases/science-database-http.js";
import { registerScienceDatabaseTools } from "../extensions/research-tools/databases/science-databases.js";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const originalFetch = globalThis.fetch;
const originalApiKey = process.env.SEMANTIC_SCHOLAR_API_KEY;
const originalPacing = process.env.KATIP_NO_REQUEST_PACING;
const originalTemp = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };

afterEach(() => {
	globalThis.fetch = originalFetch;
	if (originalApiKey === undefined) delete process.env.SEMANTIC_SCHOLAR_API_KEY;
	else process.env.SEMANTIC_SCHOLAR_API_KEY = originalApiKey;
	if (originalPacing === undefined) delete process.env.KATIP_NO_REQUEST_PACING;
	else process.env.KATIP_NO_REQUEST_PACING = originalPacing;
	for (const name of ["TMPDIR", "TEMP", "TMP"] as const) {
		const value = originalTemp[name];
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

type Tool = {
	execute: (toolCallId: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; details: unknown }>;
	name: string;
};

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});
}

function s2Url(slug: string): URL {
	return new URL(`https://api.semanticscholar.org/graph/v1/paper/DOI:10.1000/${slug}/citations`);
}

// Üretim koduyla aynı yol: tmpdir()/katip-semantic-scholar/<sha256(anahtar)>.json
function statePathFor(apiKey: string): string {
	const bucket = createHash("sha256").update(apiKey).digest("hex");
	return join(tmpdir(), "katip-semantic-scholar", `${bucket}.json`);
}

type Outcome<T> = { value?: T; error?: unknown };

// Bekleme gereken testlerde sahte saat kullanılır: gerçek kotayı beklemek testi
// yavaşlatır, davranışı değiştirmez. Cooldown fail-fast dalı beklemediği için
// saate ihtiyaç duymaz.
async function drive<T>(t: TestContext, promise: Promise<T>): Promise<Outcome<T>> {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
	try {
		const outcome: Outcome<T> = {};
		let settled = false;
		promise.then(
			(value) => {
				outcome.value = value;
				settled = true;
			},
			(error: unknown) => {
				outcome.error = error;
				settled = true;
			},
		);
		for (let i = 0; i < 4_000 && !settled; i += 1) {
			await new Promise((resolve) => setImmediate(resolve));
			t.mock.timers.tick(250);
		}
		if (!settled) throw new Error("Semantic Scholar çağrısı zaman aşımına uğradı.");
		return outcome;
	} finally {
		t.mock.timers.reset();
	}
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("Hata bekleniyordu ama çağrı başarılı oldu.");
}

test("Retry-After saniye sayısı, HTTP tarihi ve bozuk değerlerle ayrıştırılır", () => {
	assert.equal(parseRetryAfterMs("2"), 2_000);
	assert.equal(parseRetryAfterMs(" 0 "), 0);
	assert.equal(parseRetryAfterMs(null), undefined);
	assert.equal(parseRetryAfterMs(""), undefined);
	assert.equal(parseRetryAfterMs("   "), undefined);
	assert.equal(parseRetryAfterMs("yakında"), undefined);
	assert.equal(parseRetryAfterMs("-3"), undefined);
	const nowMs = Date.parse("2026-11-05T00:00:00Z");
	assert.equal(parseRetryAfterMs("05 Nov 2026 00:00:30 GMT", nowMs), 30_000);
	// Geçmiş tarih negatif bekleme üretmez, sıfıra iner.
	assert.equal(parseRetryAfterMs("05 Nov 2026 00:00:00 GMT", nowMs + 5_000), 0);
});

test("pacing kapalıyken 429 tek yeniden denemeyle başarıya döner", async () => {
	process.env.KATIP_NO_REQUEST_PACING = "1";
	delete process.env.SEMANTIC_SCHOLAR_API_KEY;
	let calls = 0;
	globalThis.fetch = async () => {
		calls += 1;
		if (calls === 1) return jsonResponse({ message: "rate limited" }, 429, { "retry-after": "0" });
		return jsonResponse({ data: [] });
	};

	assert.deepEqual(await fetchSemanticScholar(s2Url("bypass-retry")), { data: [] });
	assert.equal(calls, 2);
});

test("pacing kapalıyken ikinci 429 terminal hatadır", async () => {
	process.env.KATIP_NO_REQUEST_PACING = "1";
	delete process.env.SEMANTIC_SCHOLAR_API_KEY;
	let calls = 0;
	globalThis.fetch = async () => {
		calls += 1;
		return jsonResponse({ message: "rate limited" }, 429, { "retry-after": "0" });
	};

	await assert.rejects(fetchSemanticScholar(s2Url("bypass-terminal")), (error: unknown) => {
		assert.ok(error instanceof ScienceDatabaseRequestError);
		assert.equal(error.status, 429);
		assert.match(error.message, /bir yeniden denemeden sonra/);
		return true;
	});
	assert.equal(calls, 2);
});

test("uzun Retry-After kırpılmaz: tek istek yapılır, kalan süre hatada bildirilir", async () => {
	delete process.env.KATIP_NO_REQUEST_PACING;
	const apiKey = "katip-http-long-retry";
	process.env.SEMANTIC_SCHOLAR_API_KEY = apiKey;
	const statePath = statePathFor(apiKey);
	rmSync(statePath, { force: true });
	let calls = 0;
	globalThis.fetch = async () => {
		calls += 1;
		return jsonResponse({ message: "slow down" }, 429, { "retry-after": "60" });
	};

	const firstError = await rejectionOf(fetchSemanticScholar(s2Url("long-retry")));
	assert.equal(calls, 1);
	assert.ok(firstError instanceof ScienceDatabaseRequestError);
	assert.equal(firstError.status, 429);
	assert.ok((firstError.retryAfterMs ?? 0) >= 50_000, `kalan süre bildirilmeliydi: ${firstError.retryAfterMs}`);

	// Aynı kova: cooldown dolmadan hiç ağ isteği gönderilmez.
	const secondError = await rejectionOf(fetchSemanticScholar(s2Url("long-retry-next")));
	assert.equal(calls, 1);
	assert.ok(secondError instanceof ScienceDatabaseRequestError);
	assert.equal(secondError.status, 429);
	assert.ok((secondError.retryAfterMs ?? 0) > 0);

	rmSync(statePath, { force: true });
});

test("kuyruktaki bağımsız istek etkin cooldown'u atlayamaz", async (t) => {
	delete process.env.KATIP_NO_REQUEST_PACING;
	const apiKey = "katip-http-queued";
	process.env.SEMANTIC_SCHOLAR_API_KEY = apiKey;
	const statePath = statePathFor(apiKey);
	mkdirSync(dirname(statePath), { recursive: true });
	const cooldownUntil = Date.now() + 3_000;
	writeFileSync(statePath, JSON.stringify({ lastStartedAt: 0, cooldownUntil }));
	const starts: number[] = [];
	globalThis.fetch = async () => {
		starts.push(Date.now());
		return jsonResponse({ data: [] });
	};

	const outcome = await drive(t, Promise.all([
		fetchSemanticScholar(s2Url("queued-a")),
		fetchSemanticScholar(s2Url("queued-b")),
	]));

	assert.equal(outcome.error, undefined, String(outcome.error));
	assert.equal(starts.length, 2);
	assert.ok(starts[0]! >= cooldownUntil, `ilk istek cooldown'dan önce başladı: ${starts[0]} < ${cooldownUntil}`);
	assert.ok(starts[1]! - starts[0]! >= SEMANTIC_SCHOLAR_MIN_GAP_MS, `aralık korunmadı: ${starts[1]! - starts[0]!}`);

	rmSync(statePath, { force: true });
});

test("bozuk kota durumu ağ isteği göndermeden açıklayıcı hata verir", async () => {
	delete process.env.KATIP_NO_REQUEST_PACING;
	const apiKey = "katip-http-corrupt-state";
	process.env.SEMANTIC_SCHOLAR_API_KEY = apiKey;
	const statePath = statePathFor(apiKey);
	mkdirSync(dirname(statePath), { recursive: true });
	writeFileSync(statePath, "{bu json değil");
	let calls = 0;
	globalThis.fetch = async () => {
		calls += 1;
		return jsonResponse({ data: [] });
	};

	await assert.rejects(fetchSemanticScholar(s2Url("corrupt")), /kota durumu geçerli JSON değil/);
	assert.equal(calls, 0);

	rmSync(statePath, { force: true });
});

test("kota dizini kullanılamıyorsa ağ isteği gönderilmez", async () => {
	delete process.env.KATIP_NO_REQUEST_PACING;
	const root = mkdtempSync(join(tmpdir(), "katip-http-dir-"));
	process.env.TMPDIR = process.env.TEMP = process.env.TMP = root;
	try {
		writeFileSync(join(root, "katip-semantic-scholar"), "dizin değil");
		process.env.SEMANTIC_SCHOLAR_API_KEY = "katip-http-bad-dir";
		let calls = 0;
		globalThis.fetch = async () => {
			calls += 1;
			return jsonResponse({ data: [] });
		};

		await assert.rejects(fetchSemanticScholar(s2Url("bad-dir")), /kota dizini kullanılamıyor/);
		assert.equal(calls, 0);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("API anahtarı kota dosyasına veya istek adresine yazılmaz", async () => {
	delete process.env.KATIP_NO_REQUEST_PACING;
	const apiKey = "katip-http-secret-key-9f3a";
	process.env.SEMANTIC_SCHOLAR_API_KEY = apiKey;
	const statePath = statePathFor(apiKey);
	rmSync(statePath, { force: true });
	const requested: string[] = [];
	globalThis.fetch = async (input) => {
		requested.push(String(input));
		return jsonResponse({ data: [] });
	};

	await fetchSemanticScholar(s2Url("secret"));

	const stateText = readFileSync(statePath, "utf8");
	assert.equal(stateText.includes(apiKey), false);
	assert.deepEqual(Object.keys(JSON.parse(stateText) as Record<string, unknown>).sort(), ["cooldownUntil", "lastStartedAt"]);
	assert.equal(requested.every((url) => !url.includes(apiKey)), true);

	rmSync(statePath, { force: true });
});

test("aynı anahtarla süreç içi ve alt süreç çağrıları en az 1100 ms arayla başlar", async () => {
	delete process.env.KATIP_NO_REQUEST_PACING;
	const apiKey = "katip-http-quota-clock";
	process.env.SEMANTIC_SCHOLAR_API_KEY = apiKey;
	const statePath = statePathFor(apiKey);
	rmSync(statePath, { force: true });
	const starts: number[] = [];
	globalThis.fetch = async (input) => {
		starts.push(Date.now());
		const url = new URL(String(input));
		if (url.pathname.endsWith("/citations")) return jsonResponse({ data: [] });
		if (url.pathname.startsWith("/graph/v1/paper/DOI:")) return jsonResponse({ externalIds: { DOI: "10.1000/quota" } });
		return jsonResponse({ total: 0, data: [] });
	};

	const tools = new Map<string, Tool>();
	registerScienceDatabaseTools({
		registerTool(tool: Tool) {
			tools.set(tool.name, tool);
		},
	} as never);
	await tools.get("katip_science_database_search")!.execute("quota-search", { source: "semanticscholar", query: "sparse autoencoders", limit: 1 });
	await citationContexts({ query: "DOI:10.1000/quota" });
	await resolveArxivDoi({ query: "10.1000/quota" }, "10.1000/quota", async () => {
		throw new Error("arXiv isteği beklenmiyordu");
	});

	// Alt süreçler ana sürecin ortamını miras alır: aynı TMPDIR -> aynı durum
	// dosyası. isolate-tmpdir preload'u ve pacing bayrağı bilerek verilmez.
	const script = join(tmpdir(), "katip-quota-child.mjs");
	writeFileSync(script, `// Statik import olamaz: alt süreç betiği çalışma anında yazılır ve modül
// yolu mutlak dosya URL'si olarak hesaplanır.
const { fetchSemanticScholar } = await import(${JSON.stringify(pathToFileURL(join(repoRoot, "extensions/research-tools/databases/science-database-http.ts")).href)});
const starts = [];
globalThis.fetch = async () => {
	starts.push(Date.now());
	return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } });
};
await fetchSemanticScholar(new URL("https://api.semanticscholar.org/graph/v1/paper/DOI:10.1000/child-a/citations"));
await fetchSemanticScholar(new URL("https://api.semanticscholar.org/graph/v1/paper/DOI:10.1000/child-b/citations"));
process.stdout.write(JSON.stringify(starts));
`);
	const children = await Promise.all([runChild(script), runChild(script)]);
	for (const childStarts of children) starts.push(...childStarts);
	starts.sort((left, right) => left - right);

	assert.equal(starts.length, 7, `beklenen 7 istek, görülen ${starts.length}`);
	for (let i = 1; i < starts.length; i += 1) {
		assert.ok(starts[i]! - starts[i - 1]! >= 1_000, `${i}. aralık çok kısa: ${starts[i]! - starts[i - 1]!} ms`);
	}

	rmSync(statePath, { force: true });
	rmSync(script, { force: true });
});

function runChild(script: string): Promise<number[]> {
	const { promise, resolve, reject } = Promise.withResolvers<number[]>();
	const child = spawn(process.execPath, ["--import", "tsx", script], {
		cwd: repoRoot,
		env: process.env,
	});
	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		stdout += chunk;
	});
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
		stderr += chunk;
	});
	child.on("error", reject);
	child.on("close", (code) => {
		if (code !== 0) {
			reject(new Error(`alt süreç ${code} koduyla kapandı: ${stderr}`));
			return;
		}
		try {
			resolve(JSON.parse(stdout) as number[]);
		} catch (error) {
			reject(new Error(`alt süreç çıktısı okunamadı (${String(error)}): ${stdout} ${stderr}`));
		}
	});
	return promise;
}
