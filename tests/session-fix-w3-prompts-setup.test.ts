import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

import { cliCommandSections } from "../metadata/commands.mjs";
import {
	ensureKatipWebSearchConfig,
	getPiWebAccessStatus,
	KATIP_RECOMMENDED_FETCH_USER_AGENT,
	loadPiWebAccessConfig,
} from "../src/pi/web-access.js";

const ROOT = resolve(import.meta.dirname, "..");

function readRoot(relPath: string): string {
	return readFileSync(join(ROOT, relPath), "utf8");
}

describe("session-fix w3: prompts, setup web-search seeding, CLI docs & version parity", () => {
	it("keeps pure LF line endings (zero CR) in .katip/SYSTEM.md and workflow prompts", () => {
		for (const relPath of [
			".katip/SYSTEM.md",
			"prompts/literatur.md",
			"prompts/arastir.md",
			"prompts/derinarastir.md",
		]) {
			const raw = readRoot(relPath);
			assert.equal(raw.includes("\r"), false, `${relPath} must use LF-only line endings (0 \\r)`);
			assert.ok(raw.includes("\n"), `${relPath} must contain valid LF newlines`);
		}
	});

	it(".katip/SYSTEM.md documents Windows node/python/py -3, ~/.katip/bin python3 shim, and bash heredoc guidance", () => {
		const systemMd = readRoot(".katip/SYSTEM.md");
		assert.match(systemMd, /Windows'ta.*`node`/);
		assert.match(systemMd, /`python`.*`py -3`/);
		assert.match(systemMd, /~\/\.katip\/bin/);
		assert.match(systemMd, /Windows Store/);
		assert.match(systemMd, /node - <<'EOF'/);
	});

	it("prompts/literatur.md mandates deterministic [@recordId] tokens, synthesis rules, domainHint auto/engineering, OA full-text priority, and katip_arastirma tools", () => {
		const literatur = readRoot("prompts/literatur.md");
		assert.doesNotMatch(literatur, /Metin içi `\[1\]`, `\[2\]` atıfları ve DOI\/URL'li kaynakça kullan/);
		assert.match(literatur, /\[@R30\]/);
		assert.match(literatur, /\[@<recordId>\]/);
		assert.match(literatur, /includedRecordIds/);
		assert.match(literatur, /citedRecordIds/);
		assert.match(literatur, /katip_arastirma\(islem: "rapor_uret"/);
		assert.match(literatur, /block\.kind: "claim"/);
		assert.match(literatur, /claimIds/);
		assert.match(literatur, /kind: "context"/);
		assert.match(literatur, /## Kapsam Tablosu/);
		assert.match(literatur, /## Kanıt Boşlukları/);
		assert.match(literatur, /## Açık Sorular/);
		assert.match(literatur, /## Kaynakça/);
		assert.match(literatur, /domainHint: "auto"/);
		assert.match(literatur, /domainHint: "engineering"/);
		assert.match(literatur, /fullTextUrl/);
		assert.match(literatur, /openAccessPdf/);
		assert.match(literatur, /pmcLinks/);
		for (const op of ["asama_once", "asama_kaydet", "kaynak_hazirla", "kanit_paketi_kur", "rapor_uret", "inceleme_kaydet", "revize", "teslim"]) {
			assert.ok(literatur.includes(op), `prompts/literatur.md should mention katip_arastirma op: ${op}`);
		}
		// Wave 3 session-friction clarifications in prompts/literatur.md
		assert.match(literatur, /asama_kaydet.*stage:\s*"plan".*proposal:/);
		assert.match(literatur, /\.proposed\.json/);
		assert.match(literatur, /candidateDigest.*isteğe bağlı/);
		assert.match(literatur, /cited\.md/);
		assert.match(literatur, /docxWritten/);
		assert.match(literatur, /katip_docx_kaeu.*elle yeniden çağırma/);
		assert.match(literatur, /fetch_content.*PDF.*makbuzlara otomatik/);
		assert.match(literatur, /grep.*belge_parcala/);
		assert.match(literatur, /get_search_content.*findText.*limit:\s*2000/);
		assert.match(literatur, /\.pending\.json/);
		assert.match(literatur, /synthesisPath/);
		assert.match(literatur, /evidenceJudgmentPath/);
	});

	it("prompts/arastir.md documents optional readFullTextIds and .pending.json + judgmentPath retry flow", () => {
		const arastir = readRoot("prompts/arastir.md");
		assert.match(arastir, /readFullTextIds.*isteğe bağlı/);
		assert.match(arastir, /outputs\/\.drafts\/<slug>-hizli_yayinla\.pending\.json/);
		assert.match(arastir, /edit/);
		assert.match(arastir, /judgmentPath/);
	});

	it("ensureKatipWebSearchConfig seeds missing web-search.json with browser UA and opt-in remote fallback without overwriting existing config", () => {
		const dir = mkdtempSync(join(tmpdir(), "katip-w3-web-seed-"));
		try {
			const configPath = join(dir, ".katip", "agent", "web-search.json");
			assert.equal(existsSync(configPath), false);

			const first = ensureKatipWebSearchConfig(configPath);
			assert.equal(first.created, true);
			assert.equal(first.configPath, configPath);
			assert.equal(existsSync(configPath), true);

			const seeded = loadPiWebAccessConfig(configPath);
			assert.equal(seeded.fetchContent?.userAgent, KATIP_RECOMMENDED_FETCH_USER_AGENT);
			assert.equal(seeded.fetchRouting?.allowRemoteHostedProviders, false);

			const status = getPiWebAccessStatus(seeded, configPath);
			assert.equal(status.configExists, true);
			assert.equal(status.fetchUserAgent, KATIP_RECOMMENDED_FETCH_USER_AGENT);
			assert.equal(status.remoteHostedFetchEnabled, false);

			// Existing user config must never be overwritten.
			const customRaw = `${JSON.stringify({ searchProvider: "exa", fetchContent: { userAgent: "CustomUA/1.0" }, fetchRouting: { allowRemoteHostedProviders: true } }, null, 2)}\n`;
			mkdirSync(join(dir, ".katip", "agent"), { recursive: true });
			writeFileSync(configPath, customRaw, "utf8");

			const second = ensureKatipWebSearchConfig(configPath);
			assert.equal(second.created, false);
			assert.equal(readFileSync(configPath, "utf8"), customRaw);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("syncs metadata/commands.mjs CLI docs for asama [--proposal] and teslim [--no-library]", () => {
		const usages = cliCommandSections.flatMap((section) => section.commands.map((cmd) => cmd.usage));
		assert.ok(
			usages.some((u) => u.includes("katip arastirma asama") && u.includes("--proposal")),
			"metadata/commands.mjs should document katip arastirma asama --proposal",
		);
		assert.ok(
			usages.some((u) => u.includes("katip arastirma teslim") && u.includes("--no-library")),
			"metadata/commands.mjs should document katip arastirma teslim --no-library",
		);
	});

	it("keeps package.json, package-lock.json, AGENTS.md, README.md, README.en.md, RELEASES.md, and assets/*.svg version in parity", () => {
		const pkg = JSON.parse(readRoot("package.json")) as { version: string };
		const lock = JSON.parse(readRoot("package-lock.json")) as {
			version: string;
			packages?: Record<string, { version?: string }>;
		};
		const version = pkg.version;
		const katipVersionRe = /^\d+\.\d+\.\d+$/;
		assert.match(version, katipVersionRe, `expected stable X.Y.Z SemVer version (no -devNNN), got ${version}`);
		assert.match("0.6.8", katipVersionRe, "stable SemVer release must be accepted");
		assert.doesNotMatch("0.6.8-dev001", katipVersionRe, "dev prerelease must be rejected under direct SemVer policy");
		assert.doesNotMatch("0.6.5-001", katipVersionRe, "numeric leading-zero prerelease must be rejected");
		assert.doesNotMatch("0.6.5-dev.001", katipVersionRe, "dotted leading-zero prerelease must be rejected");
		assert.equal(lock.version, version, "package-lock.json root version must match package.json");
		assert.equal(lock.packages?.[""]?.version, version, 'package-lock.json packages[""].version must match package.json');

		const agentsMd = readRoot("AGENTS.md");
		if (/`@hypsunk\/katip`\s+\d+\.\d+\.\d+/.test(agentsMd)) {
			assert.ok(agentsMd.includes(`\`@hypsunk/katip\` ${version}`), `AGENTS.md must mention ${version}`);
		}

		const readmeMd = readRoot("README.md");
		const badgeVersion = version.replace("-", "--");
		assert.ok(
			readmeMd.includes(`s%C3%BCr%C3%BCm-${badgeVersion}-`),
			`README.md badge must mention s%C3%BCr%C3%BCm-${badgeVersion}-`,
		);

		const readmeEnMd = readRoot("README.en.md");
		assert.ok(
			readmeEnMd.includes(`version-${badgeVersion}-`),
			`README.en.md badge must mention version-${badgeVersion}-`,
		);

		const releasesMd = readRoot("RELEASES.md");
		assert.ok(releasesMd.includes(`v${version}`), `RELEASES.md must document v${version}`);

		const svgFiles = readdirSync(join(ROOT, "assets")).filter((f) => f.endsWith(".svg"));
		assert.ok(svgFiles.length > 0, "assets/ must contain SVG diagrams");
		for (const file of svgFiles) {
			const svg = readRoot(join("assets", file));
			const matches = svg.match(/\bv\d+\.\d+\.\d+\b/g) ?? [];
			assert.ok(matches.length > 0, `assets/${file} must include version label v${version}`);
			for (const tag of matches) {
				assert.equal(tag, `v${version}`, `assets/${file} has stale version ${tag} (expected v${version})`);
			}
		}
		assert.ok(readmeMd.includes(`KATIP v${version}`), `README.md hero SVG alt must reference v${version}`);
		assert.ok(readmeEnMd.includes(`KATIP v${version}`), `README.en.md hero SVG alt must reference v${version}`);
	});
});
