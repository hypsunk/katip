import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { allocateScrapePaths, writeScrapeBundle } from "../scripts/lib/research/render-scrape.mjs";

const RENDER_SCRAPE_MODULE = new URL("../scripts/lib/research/render-scrape.mjs", import.meta.url).href;

function makeTempWorkspace(): string {
	const root = mkdtempSync(join(tmpdir(), "katip-scrape-reserve-"));
	mkdirSync(join(root, "outputs"), { recursive: true });
	return root;
}

interface ChildResult {
	code: number | null;
	stdout: string;
	stderr: string;
}

/**
 * Ayrı süreçte çalışan rezervasyon betiği. Modül yolu author time'da bilindiği için
 * statik `import` ile bağlanır; süreçler `wx` yarışını gerçekten yaşasın diye ortak
 * bir başlangıç anına kadar bekler.
 */
function writeAllocatorRunner(workspace: string): string {
	const runnerPath = join(workspace, ".allocator-runner.mjs");
	writeFileSync(
		runnerPath,
		[
			`import { allocateScrapePaths } from ${JSON.stringify(RENDER_SCRAPE_MODULE)};`,
			"const startAt = Number(process.env.SCRAPE_START_AT);",
			"while (Date.now() < startAt) {}",
			'process.stdout.write(allocateScrapePaths(process.env.SCRAPE_WORKSPACE, "migren").slug);',
			"",
		].join("\n"),
	);
	return runnerPath;
}

function runAllocator(runnerPath: string, workspace: string, startAt: number): Promise<ChildResult> {
	const child = spawn(process.execPath, [runnerPath], {
		env: { ...process.env, SCRAPE_WORKSPACE: workspace, SCRAPE_START_AT: String(startAt) },
	});
	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8");
	child.stdout.on("data", (chunk: string) => {
		stdout += chunk;
	});
	child.stderr.on("data", (chunk: string) => {
		stderr += chunk;
	});
	const { promise, resolve } = Promise.withResolvers<ChildResult>();
	child.on("close", (code) => resolve({ code, stdout, stderr }));
	return promise;
}

describe("scrape slug reservation", () => {
	it("concurrent allocations for the same slug never share paths", async () => {
		const workspace = makeTempWorkspace();
		const outputsDir = join(workspace, "outputs");
		try {
			const runnerPath = writeAllocatorRunner(workspace);
			const startAt = Date.now() + 1000;
			const results = await Promise.all(
				Array.from({ length: 5 }, () => runAllocator(runnerPath, workspace, startAt)),
			);
			for (const result of results) {
				assert.equal(result.code, 0, `alt süreç başarısız: ${result.stderr}`);
			}
			const slugs = results.map((result) => result.stdout.trim());
			assert.equal(new Set(slugs).size, slugs.length, `aynı slug iki kez rezerve edildi: ${slugs.join(", ")}`);
			for (const slug of slugs) {
				assert.equal(existsSync(join(outputsDir, `${slug}-scrape.md`)), true, `${slug} rezervasyon dosyası yok`);
			}
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("reserves the first free -N suffix even when the caller never writes the bundle", () => {
		const workspace = makeTempWorkspace();
		try {
			const first = allocateScrapePaths(workspace, "migren");
			const second = allocateScrapePaths(workspace, "migren");
			const third = allocateScrapePaths(workspace, "migren");

			assert.deepEqual([first.slug, second.slug, third.slug], ["migren", "migren-2", "migren-3"]);
			for (const allocated of [first, second, third]) {
				assert.equal(existsSync(allocated.reportPath.absolute), true);
				assert.equal(statSync(allocated.reportPath.absolute).size, 0, "rezervasyon dosyası boş kalmalı");
			}
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("skips a suffix whose bundle already has a sibling file and retracts its own reservation", () => {
		const workspace = makeTempWorkspace();
		const outputsDir = join(workspace, "outputs");
		try {
			writeFileSync(join(outputsDir, "migren-scrape.bib"), "@misc{a, title={A}}\n");
			const allocated = allocateScrapePaths(workspace, "migren");

			assert.equal(allocated.slug, "migren-2");
			assert.equal(existsSync(join(outputsDir, "migren-scrape.md")), false, "dolu ekte rezervasyon bırakılmamalı");
			assert.equal(readFileSync(join(outputsDir, "migren-scrape.bib"), "utf8"), "@misc{a, title={A}}\n");
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("writeScrapeBundle stages files and publishes the whole bundle", () => {
		const workspace = makeTempWorkspace();
		const outputsDir = join(workspace, "outputs");
		try {
			const allocated = allocateScrapePaths(workspace, "migren");
			writeScrapeBundle(allocated, {
				report: "# rapor\n",
				provenance: "# köken\n",
				bib: "@misc{a}\n",
				json: "[]\n",
				csv: "index\r\n",
			});

			assert.equal(readFileSync(allocated.reportPath.absolute, "utf8"), "# rapor\n");
			assert.equal(readFileSync(allocated.provenancePath.absolute, "utf8"), "# köken\n");
			assert.equal(readFileSync(allocated.bibPath.absolute, "utf8"), "@misc{a}\n");
			assert.equal(readFileSync(allocated.jsonPath.absolute, "utf8"), "[]\n");
			assert.equal(readFileSync(allocated.csvPath.absolute, "utf8"), "index\r\n");
			assert.deepEqual(
				readdirSync(outputsDir).filter((name) => name.startsWith(".scrape-bundle-")),
				[],
				"geçici dizin kalmamalı",
			);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("writeScrapeBundle leaves no half bundle when a write fails midway", () => {
		const workspace = makeTempWorkspace();
		const outputsDir = join(workspace, "outputs");
		try {
			const allocated = allocateScrapePaths(workspace, "migren");
			assert.throws(() => {
				writeScrapeBundle(allocated, {
					report: "# rapor\n",
					provenance: "# köken\n",
					// Geçersiz içerik: geçici yazım sırasında hata verir.
					csv: 42 as unknown as string,
				});
			});

			for (const target of [
				allocated.reportPath.absolute,
				allocated.provenancePath.absolute,
				allocated.bibPath.absolute,
				allocated.jsonPath.absolute,
				allocated.csvPath.absolute,
			]) {
				assert.equal(existsSync(target), false, `yarım paket kaldı: ${target}`);
			}
			assert.deepEqual(
				readdirSync(outputsDir).filter((name) => name.startsWith(".scrape-bundle-")),
				[],
				"geçici dizin kalmamalı",
			);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("writeScrapeBundle refuses to overwrite a non-empty target", () => {
		const workspace = makeTempWorkspace();
		try {
			const allocated = allocateScrapePaths(workspace, "migren");
			writeFileSync(allocated.reportPath.absolute, "# başka koşunun raporu\n");
			assert.throws(
				() => writeScrapeBundle(allocated, { report: "# yeni\n", provenance: "# yeni köken\n" }),
				(error: unknown) =>
					typeof error === "object" && error !== null && "code" in error && error.code === "E_SCRAPE_BUNDLE_EXISTS",
			);
			assert.equal(readFileSync(allocated.reportPath.absolute, "utf8"), "# başka koşunun raporu\n");
			assert.equal(existsSync(allocated.provenancePath.absolute), false);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});
});
