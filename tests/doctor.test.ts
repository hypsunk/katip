import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";


test("doctor warns only about custom providers Pi has no credential for", () => {
	const home = mkdtempSync(join(tmpdir(), "katip-doctor-"));
	try {
		const authPath = join(home, "auth.json");
		// A key stored through Pi (`katip model giris`) counts, as does models.json `apiKey`.
		writeFileSync(authPath, JSON.stringify({ "stored-key": { type: "api_key", key: "sk-stored" } }));
		writeFileSync(join(home, "models.json"), JSON.stringify({
			providers: {
				"stored-key": { baseUrl: "http://localhost:8000/v1", api: "openai-completions", models: [{ id: "a" }] },
				"inline-key": { baseUrl: "http://localhost:8001/v1", api: "openai-completions", apiKey: "local", models: [{ id: "b" }] },
				"no-key": { baseUrl: "http://localhost:8002/v1", api: "openai-completions", models: [{ id: "c" }] },
			},
		}));
		const options = {
			settingsPath: join(home, "settings.json"), authPath, sessionDir: join(home, "sessions"),
			workingDir: home, appRoot: process.cwd(),
		};
		const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
			import { runDoctor } from ${JSON.stringify(new URL("../src/setup/doctor.ts", import.meta.url).href)};
			await runDoctor(${JSON.stringify(options)});
		`], {
			encoding: "utf8", timeout: 30_000,
			env: { ...process.env, HOME: home, USERPROFILE: home, KATIP_HOME: home, KATIP_TELEMETRY: "off", PI_OFFLINE: "1" },
		});
		assert.equal(result.status, 0, result.stderr);
		const missingCredentialLines = result.stdout.split("\n").filter((line) => line.includes("no-key"));
		assert.equal(missingCredentialLines.length, 1, result.stdout);
		assert.equal(missingCredentialLines[0]!.includes("stored-key"), false);
		assert.equal(missingCredentialLines[0]!.includes("inline-key"), false);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("runStatus produces clean NO_COLOR output with full sessionDir path", () => {
	const home = mkdtempSync(join(tmpdir(), "katip-status-"));
	try {
		const sessionDir = join(home, "custom-sessions");
		const options = {
			settingsPath: join(home, "settings.json"),
			authPath: join(home, "auth.json"),
			sessionDir,
			workingDir: home,
			appRoot: process.cwd(),
		};
		const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
			import { runStatus } from ${JSON.stringify(new URL("../src/setup/doctor.ts", import.meta.url).href)};
			await runStatus(${JSON.stringify(options)});
		`], {
			encoding: "utf8",
			timeout: 30_000,
			env: { ...process.env, HOME: home, USERPROFILE: home, KATIP_HOME: home, KATIP_TELEMETRY: "off", NO_COLOR: "1", PI_OFFLINE: "1" },
		});
		assert.equal(result.status, 0, result.stderr);
		assert.doesNotMatch(result.stdout, /\x1b\[/);
		assert.ok(result.stdout.includes("✓ Pi çalışma ortamı"), result.stdout);
		assert.ok(result.stdout.includes("✓ Model:"), result.stdout);
		assert.ok(result.stdout.includes("✓ Pandoc:"), result.stdout);
		assert.ok(result.stdout.includes("✓ Web erişimi:"), result.stdout);
		assert.ok(result.stdout.includes("Hazırlık Özeti"), result.stdout);
		assert.ok(result.stdout.includes(`Oturumlar: ${sessionDir}`), result.stdout);
		assert.ok(result.stdout.includes(sessionDir), result.stdout);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});
