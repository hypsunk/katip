import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import {
	DEFAULT_DOCX_EXPORT_SETTINGS,
	expandFormatToPlugins,
	formatDocxExportLabel,
	getConfiguredDocxExport,
	normalizeDocxExportFormat,
	normalizeDocxProfile,
	resolveActiveDocxExport,
	setConfiguredDocxExport,
} from "../src/docx/settings.js";
import { ensureKatipSettings } from "../src/pi/settings.js";

const APP_ROOT = process.cwd();
const BUNDLED_SETTINGS_PATH = resolve(APP_ROOT, ".katip", "settings.json");

test("normalizeDocxExportFormat accepts valid formats case-insensitively and rejects invalid ones", () => {
	assert.equal(normalizeDocxExportFormat("off"), "off");
	assert.equal(normalizeDocxExportFormat("kaeu"), "kaeu");
	assert.equal(normalizeDocxExportFormat("yok-tez"), "yok-tez");
	assert.equal(normalizeDocxExportFormat("dergipark"), "dergipark");
	assert.equal(normalizeDocxExportFormat("both"), "both");
	assert.equal(normalizeDocxExportFormat("all"), "all");
	assert.equal(normalizeDocxExportFormat("  KAEU  "), "kaeu");
	assert.equal(normalizeDocxExportFormat("  YOK-TEZ  "), "yok-tez");
	assert.equal(normalizeDocxExportFormat("DergiPark"), "dergipark");
	assert.equal(normalizeDocxExportFormat("BOTH"), "both");
	assert.equal(normalizeDocxExportFormat("  ALL "), "all");

	assert.equal(normalizeDocxExportFormat(undefined), undefined);
	assert.equal(normalizeDocxExportFormat(""), undefined);
	assert.equal(normalizeDocxExportFormat("   "), undefined);
	assert.equal(normalizeDocxExportFormat("pdf"), undefined);
	assert.equal(normalizeDocxExportFormat("latex"), undefined);
});

test("expandFormatToPlugins maps each format to the expected plugin list", () => {
	assert.equal(DEFAULT_DOCX_EXPORT_SETTINGS.format, "kaeu");
	assert.equal(DEFAULT_DOCX_EXPORT_SETTINGS.autoOnDeliver, true);
	assert.equal(DEFAULT_DOCX_EXPORT_SETTINGS.profile, "kaeu");

	assert.deepEqual(expandFormatToPlugins("off"), []);
	assert.deepEqual(expandFormatToPlugins("kaeu"), ["kaeu"]);
	assert.deepEqual(expandFormatToPlugins("yok-tez"), ["yok-tez"]);
	assert.deepEqual(expandFormatToPlugins("dergipark"), ["dergipark"]);
	assert.deepEqual(expandFormatToPlugins("both"), ["dergipark", "yok-tez"]);
	assert.deepEqual(expandFormatToPlugins("all"), ["kaeu", "yok-tez", "dergipark"]);
	assert.match(formatDocxExportLabel("kaeu"), /KAEÜ Tez/u);
	assert.match(formatDocxExportLabel("yok-tez"), /YÖK Tez/u);
	assert.match(formatDocxExportLabel("all"), /Tümü/u);
});

test("getConfiguredDocxExport returns defaults when file is missing or malformed", (t) => {
	const root = mkdtempSync(join(tmpdir(), "katip-docx-settings-missing-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));

	const missingPath = join(root, "missing.json");
	assert.deepEqual(getConfiguredDocxExport(missingPath), DEFAULT_DOCX_EXPORT_SETTINGS);

	const badJsonPath = join(root, "bad.json");
	writeFileSync(badJsonPath, "{not-valid-json", "utf8");
	assert.deepEqual(getConfiguredDocxExport(badJsonPath), DEFAULT_DOCX_EXPORT_SETTINGS);

	const arrayPath = join(root, "array.json");
	writeFileSync(arrayPath, "[]", "utf8");
	assert.deepEqual(getConfiguredDocxExport(arrayPath), DEFAULT_DOCX_EXPORT_SETTINGS);
});

test("setConfiguredDocxExport preserves unrelated keys in settings.json and supports partial updates", (t) => {
	const root = mkdtempSync(join(tmpdir(), "katip-docx-settings-preserve-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));

	const settingsPath = join(root, "settings.json");
	writeFileSync(
		settingsPath,
		JSON.stringify({
			theme: "katip-latte/katip",
			quietStartup: true,
			customNested: { keep: 42 },
		}),
		"utf8",
	);

	const saved1 = setConfiguredDocxExport(settingsPath, { format: "yok-tez" });
	assert.deepEqual(saved1, { format: "yok-tez", autoOnDeliver: true, profile: "kaeu", preflight: true });

	const saved2 = setConfiguredDocxExport(settingsPath, { autoOnDeliver: false });
	assert.deepEqual(saved2, { format: "yok-tez", autoOnDeliver: false, profile: "kaeu", preflight: true });

	const saved3 = setConfiguredDocxExport(settingsPath, { profile: "itu" });
	assert.deepEqual(saved3, { format: "yok-tez", autoOnDeliver: false, profile: "itu", preflight: true });

	const raw = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
	assert.equal(raw.theme, "katip-latte/katip");
	assert.equal(raw.quietStartup, true);
	assert.deepEqual(raw.customNested, { keep: 42 });
	assert.deepEqual(raw.docxExport, { format: "yok-tez", autoOnDeliver: false, profile: "itu", preflight: true });
	assert.equal(normalizeDocxProfile("  kaeu  "), "kaeu");
	assert.equal(normalizeDocxProfile("   "), undefined);
});

test("resolveActiveDocxExport applies KATIP_DOCX_FORMAT and KATIP_DOCX_PROFILE env overrides", (t) => {
	const root = mkdtempSync(join(tmpdir(), "katip-docx-settings-env-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));

	const settingsPath = join(root, "settings.json");
	setConfiguredDocxExport(settingsPath, { format: "yok-tez", autoOnDeliver: true });

	const prevFormat = process.env.KATIP_DOCX_FORMAT;
	const prevProfile = process.env.KATIP_DOCX_PROFILE;
	try {
		delete process.env.KATIP_DOCX_PROFILE;
		process.env.KATIP_DOCX_FORMAT = "  DergiPark ";
		assert.deepEqual(resolveActiveDocxExport(settingsPath), {
			format: "dergipark",
			autoOnDeliver: true,
			profile: "kaeu",
			preflight: true,
		});

		process.env.KATIP_DOCX_FORMAT = "invalid-format";
		process.env.KATIP_DOCX_PROFILE = "  odtu  ";
		assert.deepEqual(resolveActiveDocxExport(settingsPath), {
			format: "yok-tez",
			autoOnDeliver: true,
			profile: "odtu",
			preflight: true,
		});
	} finally {
		if (prevFormat === undefined) delete process.env.KATIP_DOCX_FORMAT;
		else process.env.KATIP_DOCX_FORMAT = prevFormat;
		if (prevProfile === undefined) delete process.env.KATIP_DOCX_PROFILE;
		else process.env.KATIP_DOCX_PROFILE = prevProfile;
	}
});

test("ensureKatipSettings seeds docxExport without overwriting user preferences or breaking idempotency", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "katip-docx-settings-seed-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));

	const freshSettings = join(root, "fresh-settings.json");
	const freshAuth = join(root, "fresh-auth.json");
	writeFileSync(freshAuth, "{}\n", "utf8");

	await ensureKatipSettings(freshSettings, BUNDLED_SETTINGS_PATH, APP_ROOT, "medium", freshAuth);
	const seeded = JSON.parse(readFileSync(freshSettings, "utf8")) as Record<string, unknown>;
	assert.deepEqual(seeded.docxExport, { format: "kaeu", autoOnDeliver: true, profile: "kaeu" });

	// Second run must be idempotent (file unchanged)
	const before = readFileSync(freshSettings, "utf8");
	const mtimeBefore = statSync(freshSettings).mtimeMs;
	await ensureKatipSettings(freshSettings, BUNDLED_SETTINGS_PATH, APP_ROOT, "medium", freshAuth);
	assert.equal(readFileSync(freshSettings, "utf8"), before);
	assert.equal(statSync(freshSettings).mtimeMs, mtimeBefore);

	// Existing user preference must not be overwritten
	const customSettings = join(root, "custom-settings.json");
	const customAuth = join(root, "custom-auth.json");
	writeFileSync(customAuth, "{}\n", "utf8");
	writeFileSync(
		customSettings,
		JSON.stringify({ docxExport: { format: "yok-tez", autoOnDeliver: false } }),
		"utf8",
	);

	await ensureKatipSettings(customSettings, BUNDLED_SETTINGS_PATH, APP_ROOT, "medium", customAuth);
	const preserved = JSON.parse(readFileSync(customSettings, "utf8")) as Record<string, unknown>;
	assert.deepEqual(preserved.docxExport, { format: "yok-tez", autoOnDeliver: false });
});
