import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";

const APP_ROOT = resolve(import.meta.dirname, "..");
const AUDIT_SCRIPT = resolve(APP_ROOT, "scripts", "npm-audit.mjs");

interface AuditOutcome {
	ok: boolean;
	allowed: string[];
	blocking: string[];
	error?: string;
}

interface AuditModule {
	ALLOWED_ADVISORIES: Record<string, { reason: string; nodes: RegExp }>;
	MAX_AUDIT_BUFFER_BYTES: number;
	extractAdvisoryId: (url: unknown) => string;
	evaluateAuditReport: (
		report: unknown,
		options?: { status?: number | null; allowedAdvisories?: Record<string, { reason: string; nodes: RegExp }> },
	) => AuditOutcome;
	resolveNpmAuditCommand: (
		extraArgs?: string[],
		options?: { env?: NodeJS.ProcessEnv; execPath?: string; platform?: NodeJS.Platform; fileExists?: (p: string) => boolean },
	) => { command: string; args: string[]; shell: boolean; windowsVerbatimArguments: boolean };
}

async function loadAuditModule(): Promise<AuditModule> {
	return (await import(pathToFileURL(AUDIT_SCRIPT).href)) as AuditModule;
}

function makeFakeNpmCli(dir: string, scriptBody: string): string {
	const fakeCli = join(dir, "fake-npm-cli.mjs");
	writeFileSync(fakeCli, scriptBody, "utf8");
	return fakeCli;
}

function runAuditScript(args: string[], env?: NodeJS.ProcessEnv) {
	return spawnSync(process.execPath, [AUDIT_SCRIPT, ...args], {
		cwd: APP_ROOT,
		encoding: "utf8",
		env: env ?? process.env,
		stdio: ["ignore", "pipe", "pipe"],
	});
}

describe("scripts/npm-audit.mjs fail-closed security gate", () => {
	it("fails closed on offline/unreachable registry (ECONNREFUSED) without DEP0190", () => {
		const res = runAuditScript(["--registry=http://127.0.0.1:1"]);
		assert.equal(res.error, undefined);
		assert.notEqual(res.status, 0, `expected non-zero exit on ECONNREFUSED, stdout=${res.stdout} stderr=${res.stderr}`);
		assert.doesNotMatch(res.stdout, /engelleyici güvenlik bildirimi yok/);
		assert.doesNotMatch(res.stderr, /DEP0190/);
	});

	it("fails closed on missing lockfile (ENOLOCK) without DEP0190", (t) => {
		const dir = mkdtempSync(join(tmpdir(), "katip-audit-nolock-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "no-lock-test", version: "1.0.0" }), "utf8");

		const res = runAuditScript(["--prefix", dir]);
		assert.equal(res.error, undefined);
		assert.notEqual(res.status, 0, `expected non-zero exit on ENOLOCK, stdout=${res.stdout} stderr=${res.stderr}`);
		assert.match(res.stderr, /ENOLOCK|hata döndürdü/i);
		assert.doesNotMatch(res.stdout, /engelleyici güvenlik bildirimi yok/);
		assert.doesNotMatch(res.stderr, /DEP0190/);
	});

	it("preserves spaces in --prefix path without shell splitting or DEP0190", (t) => {
		const root = mkdtempSync(join(tmpdir(), "katip-audit-space-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const spacedDir = join(root, "dir with spaces inside");
		mkdirSync(spacedDir, { recursive: true });
		writeFileSync(join(spacedDir, "package.json"), JSON.stringify({ name: "spaced-test", version: "1.0.0" }), "utf8");

		// 1) Stubbed npm-cli verifies exact argv integrity (spaces never split into extra args).
		const fakeCli = makeFakeNpmCli(
			root,
			[
				'const args = process.argv.slice(2);',
				'const idx = args.indexOf("--prefix");',
				'const got = idx >= 0 ? args[idx + 1] : "";',
				`if (got !== ${JSON.stringify(spacedDir)}) {`,
				'  console.error("SPLIT_PREFIX:" + JSON.stringify(args));',
				'  process.exit(2);',
				'}',
				'process.stdout.write(JSON.stringify({ auditReportVersion: 2, vulnerabilities: {}, metadata: { vulnerabilities: { total: 0 } } }));',
			].join("\n"),
		);
		const stubRes = runAuditScript(["--prefix", spacedDir], { ...process.env, npm_execpath: fakeCli });
		assert.equal(stubRes.status, 0, `expected clean exit with intact spaced prefix, stderr=${stubRes.stderr}`);
		assert.match(stubRes.stdout, /engelleyici güvenlik bildirimi yok/);
		assert.doesNotMatch(stubRes.stderr, /DEP0190/);

		// 2) Real npm CLI with spaced --prefix (no lockfile) returns ENOLOCK cleanly without DEP0190.
		const realRes = runAuditScript(["--prefix", spacedDir]);
		assert.notEqual(realRes.status, 0);
		assert.match(realRes.stderr, /ENOLOCK|hata döndürdü/i);
		assert.doesNotMatch(realRes.stderr, /DEP0190/);
	});

	it("handles /constructor URL safely, strips trailing slashes, and fails closed on malformed or unresolved reports", async () => {
		const mod = await loadAuditModule();
		assert.equal(Object.getPrototypeOf(mod.ALLOWED_ADVISORIES), null);
		assert.equal(mod.MAX_AUDIT_BUFFER_BYTES, 16 * 1024 * 1024);
		assert.equal(mod.extractAdvisoryId("https://github.com/advisories/GHSA-1111-2222-3333///"), "GHSA-1111-2222-3333");
		assert.equal(mod.extractAdvisoryId("https://example.com/advisories/constructor/"), "constructor");

		// URL ending in /constructor must never throw TypeError even against a plain object allowlist.
		const ctorOutcome = mod.evaluateAuditReport(
			{
				vulnerabilities: {
					evilpkg: {
						severity: "high",
						nodes: ["node_modules/evilpkg"],
						via: [{ title: "Proto probe", url: "https://example.com/advisories/constructor", severity: "high" }],
					},
				},
				metadata: { vulnerabilities: { total: 1 } },
			},
			{ status: 1, allowedAdvisories: {} },
		);
		assert.equal(ctorOutcome.ok, false);
		assert.equal(ctorOutcome.blocking.length, 1);

		// report.error must fail closed even if status is 0.
		assert.equal(mod.evaluateAuditReport({ error: { code: "ECONNREFUSED", summary: "offline" } }, { status: 0 }).ok, false);

		// Non-object report.vulnerabilities must fail closed.
		assert.equal(mod.evaluateAuditReport({}, { status: 0 }).ok, false);
		assert.equal(mod.evaluateAuditReport({ vulnerabilities: null }, { status: 0 }).ok, false);
		assert.equal(mod.evaluateAuditReport({ vulnerabilities: [] }, { status: 0 }).ok, false);

		// String-only via referencing missing entry or cycle must fail closed.
		const danglingVia = mod.evaluateAuditReport(
			{
				vulnerabilities: {
					parent: { severity: "moderate", nodes: ["node_modules/parent"], via: ["missing-child"] },
				},
				metadata: { vulnerabilities: { total: 1 } },
			},
			{ status: 1 },
		);
		assert.equal(danglingVia.ok, false);
		assert.equal(danglingVia.blocking.length, 1);

		const cyclicVia = mod.evaluateAuditReport(
			{
				vulnerabilities: {
					a: { severity: "high", nodes: ["node_modules/a"], via: ["b"] },
					b: { severity: "high", nodes: ["node_modules/b"], via: ["a"] },
				},
				metadata: { vulnerabilities: { total: 2 } },
			},
			{ status: 1 },
		);
		assert.equal(cyclicVia.ok, false);
		assert.equal(cyclicVia.blocking.length, 2);

		// metadata.vulnerabilities.total > 0 with empty vulnerabilities fails closed.
		const metaMismatch = mod.evaluateAuditReport(
			{ vulnerabilities: {}, metadata: { vulnerabilities: { total: 2 } } },
			{ status: 0 },
		);
		assert.equal(metaMismatch.ok, false);

		// Non-zero exit status with no allowed advisories fails closed.
		const nonZeroEmpty = mod.evaluateAuditReport(
			{ vulnerabilities: {}, metadata: { vulnerabilities: { total: 0 } } },
			{ status: 1 },
		);
		assert.equal(nonZeroEmpty.ok, false);

		// Explicitly allowed advisory (with trailing slash) + transitive dependent passes.
		const allowlist = Object.assign(Object.create(null), {
			"GHSA-allow-1": { reason: "pinned upstream", nodes: /^node_modules\/leaf$/ },
		});
		const allowedOutcome = mod.evaluateAuditReport(
			{
				vulnerabilities: {
					wrapper: { severity: "low", nodes: ["node_modules/wrapper"], via: ["leaf"] },
					leaf: {
						severity: "low",
						nodes: ["node_modules/leaf"],
						via: [{ title: "Allowed issue", url: "https://github.com/advisories/GHSA-allow-1/", severity: "low" }],
					},
				},
				metadata: { vulnerabilities: { total: 2 } },
			},
			{ status: 1, allowedAdvisories: allowlist },
		);
		assert.equal(allowedOutcome.ok, true);
		assert.equal(allowedOutcome.allowed.length, 1);
		assert.equal(allowedOutcome.blocking.length, 0);
	});

	it("handles >1 MiB audit JSON without ENOBUFS and blocks /constructor advisories end-to-end", (t) => {
		const root = mkdtempSync(join(tmpdir(), "katip-audit-large-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));

		// >1.5 MiB clean JSON exceeds Node's default 1 MiB spawnSync maxBuffer.
		const largeCli = makeFakeNpmCli(
			root,
			'const pad = "x".repeat(1600 * 1024); process.stdout.write(JSON.stringify({ vulnerabilities: {}, metadata: { vulnerabilities: { total: 0 }, pad } }));',
		);
		const largeRes = runAuditScript([], { ...process.env, npm_execpath: largeCli });
		assert.equal(largeRes.status, 0, `expected >1.5 MiB audit JSON to succeed, stderr=${largeRes.stderr}`);
		assert.match(largeRes.stdout, /engelleyici güvenlik bildirimi yok/);

		// End-to-end /constructor advisory exits 1 cleanly without TypeError crash.
		const ctorCli = makeFakeNpmCli(
			root,
			[
				'process.stdout.write(JSON.stringify({',
				'  vulnerabilities: { pkg: { severity: "high", nodes: ["node_modules/pkg"], via: [{ title: "x", url: "https://example.com/constructor", severity: "high" }] } },',
				'  metadata: { vulnerabilities: { total: 1 } }',
				'}));',
				'process.exit(1);',
			].join("\n"),
		);
		const ctorRes = runAuditScript([], { ...process.env, npm_execpath: ctorCli });
		assert.equal(ctorRes.status, 1);
		assert.doesNotMatch(ctorRes.stderr, /TypeError/);
		assert.match(ctorRes.stderr, /engelleyici güvenlik bildirimi buldu/);
	});
});
