#!/usr/bin/env node
// SciDB DDoS-Guard manuel doğrulama (clearance) yardımcısı.
// Aynı tarayıcı profilini (~/.katip/.state/scidb-browser/profile) GÖRÜNÜR
// (headed) Chrome/Edge ile açar; kullanıcı doğrulamayı pencerede kendisi
// tamamlar, böylece clearance çerezi kalıcı profilde saklanır ve sonraki
// SciDB tarayıcı oturumları bunu yeniden kullanır.
//
// Bu betik CAPTCHA ÇÖZMEZ, tıklamaz, belirteç enjekte etmez ve anti-bot
// doğrulamasını atlatmaz; yalnızca kullanıcının kendi tarayıcı penceresini
// açar ve kapatır. Bağımlılık yok, Node 22 yeterli.
//
// Kullanım:
//   npm run scidb:clearance            (doğrulama penceresi; Enter ile kapanır)
//   npm run scidb:clearance -- --check (açılışı sınar, ~3 sn sonra kapatır)
//   npm run scidb:clearance -- https://annas-archive.gd

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const DEFAULT_MIRROR = "https://annas-archive.gl";
const CHECK_WAIT_MS = 3000;
const IS_WIN = process.platform === "win32";

function expandHomePath(value) {
	if (value === "~") return homedir();
	return /^~[\\/]/.test(value) ? join(homedir(), value.slice(2)) : value;
}

// dist/config/paths.js ile aynı çözüm: KATIP_HOME (varsa) -> <home>/.katip,
// ardından .state/scidb-browser/profile (scidb-browser.ts ile aynı profil).
function scidbProfileDir() {
	const rawHome = process.env.KATIP_HOME?.trim() || homedir();
	const katipHome = resolve(expandHomePath(rawHome), ".katip");
	return resolve(katipHome, ".state", "scidb-browser", "profile");
}

function fallbackBrowserPaths() {
	if (IS_WIN) {
		const programFiles = process.env.PROGRAMFILES;
		const programFilesX86 = process.env["PROGRAMFILES(X86)"];
		const localAppData = process.env.LOCALAPPDATA;
		const roots = [programFiles, programFilesX86].filter(Boolean);
		const paths = [];
		for (const root of roots) {
			paths.push(
				join(root, "Google", "Chrome", "Application", "chrome.exe"),
				join(root, "Microsoft", "Edge", "Application", "msedge.exe"),
				join(root, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
			);
		}
		if (localAppData) {
			paths.push(
				join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
				join(localAppData, "Microsoft", "Edge", "Application", "msedge.exe"),
				join(localAppData, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
			);
		}
		return paths;
	}
	if (process.platform === "darwin") {
		return ["/Applications", join(homedir(), "Applications")].flatMap((dir) => [
			join(dir, "Google Chrome.app", "Contents", "MacOS", "Google Chrome"),
			join(dir, "Chromium.app", "Contents", "MacOS", "Chromium"),
			join(dir, "Brave Browser.app", "Contents", "MacOS", "Brave Browser"),
			join(dir, "Microsoft Edge.app", "Contents", "MacOS", "Microsoft Edge"),
		]);
	}
	return [
		"/usr/bin/google-chrome",
		"/usr/bin/google-chrome-stable",
		"/usr/bin/chromium",
		"/usr/bin/chromium-browser",
		"/snap/bin/chromium",
		"/usr/bin/microsoft-edge",
		"/usr/bin/brave-browser",
		"/opt/google/chrome/chrome",
	];
}

function pathBrowserCommands() {
	if (IS_WIN) return ["chrome.exe", "msedge.exe", "brave.exe"];
	if (process.platform === "darwin") return [];
	return ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "brave-browser"];
}

function resolveBrowser() {
	for (const key of ["KATIP_CHROME_PATH", "PUPPETEER_EXECUTABLE_PATH"]) {
		const configured = process.env[key]?.trim();
		if (configured && existsSync(configured)) return configured;
	}
	const known = fallbackBrowserPaths().find((candidate) => existsSync(candidate));
	if (known) return known;
	const dirs = (process.env.PATH ?? "")
		.split(IS_WIN ? ";" : ":")
		.map((dir) => dir.trim().replace(/^"(.*)"$/, "$1"))
		.filter(Boolean);
	for (const name of pathBrowserCommands()) {
		for (const dir of dirs) {
			const candidate = join(dir, name);
			if (existsSync(candidate)) return candidate;
		}
	}
	return undefined;
}

function launchBrowser(browser, profile, url) {
	mkdirSync(profile, { recursive: true });
	const args = [
		`--user-data-dir=${profile}`,
		"--no-first-run",
		"--no-default-browser-check",
		"--window-size=1280,900",
		url,
	];
	return spawn(browser, args, { stdio: "ignore", windowsHide: false, detached: !IS_WIN });
}

function closeBrowser(child) {
	if (!child || child.pid === undefined || child.exitCode !== null) return;
	if (IS_WIN) {
		spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
		return;
	}
	try {
		process.kill(-child.pid, "SIGTERM");
	} catch {
		try {
			child.kill("SIGTERM");
		} catch {
			/* zaten kapalı */
		}
	}
	setTimeout(() => {
		try {
			process.kill(-child.pid, "SIGKILL");
		} catch {
			/* zaten kapalı */
		}
	}, 3000).unref();
}

function sleep(ms) {
	return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function waitForEnter(prompt) {
	return new Promise((resolvePromise) => {
		const rl = createInterface({ input: process.stdin, output: process.stdout });
		rl.question(prompt, () => {
			rl.close();
			resolvePromise();
		});
	});
}

function resolveMirror(args) {
	const positional = args.filter((arg) => !arg.startsWith("--"));
	const raw = (positional[0] || process.env.ANNAS_ARCHIVE_MIRROR?.trim() || DEFAULT_MIRROR).trim();
	let url;
	try {
		url = new URL(raw);
	} catch {
		return undefined;
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
	return url.href;
}

async function main() {
	const args = process.argv.slice(2);
	const checkMode = args.includes("--check");
	const mirror = resolveMirror(args);
	if (!mirror) {
		console.error("Hata: geçersiz ayna adresi. Örnek: npm run scidb:clearance -- https://annas-archive.gl");
		return 1;
	}

	const browser = resolveBrowser();
	if (!browser) {
		console.error(
			"Hata: Chrome veya Edge bulunamadı. Tarayıcı yolunu KATIP_CHROME_PATH ile verebilirsiniz; ardından `npm run scidb:clearance` komutunu yeniden çalıştırın.",
		);
		return 1;
	}

	const profile = scidbProfileDir();
	console.log(`profil: ${profile}`);
	console.log(`tarayıcı: ${browser}`);
	console.log(`ayna: ${mirror}`);

	let spawnError;
	const child = launchBrowser(browser, profile, mirror);
	child.once("error", (error) => {
		spawnError = error;
		console.error(`Hata: tarayıcı başlatılamadı: ${error.message}`);
	});

	const cleanup = () => {
		closeBrowser(child);
	};
	process.once("SIGINT", () => {
		cleanup();
		process.exit(130);
	});
	process.once("SIGTERM", () => {
		cleanup();
		process.exit(143);
	});

	if (checkMode) {
		await sleep(CHECK_WAIT_MS);
		if (spawnError || child.exitCode !== null) {
			console.error(
				`tarayıcı: başlatılamadı${child.exitCode !== null ? ` (çıkış kodu ${child.exitCode})` : ""}. Profil başka bir Chrome/Edge penceresi tarafından kullanılıyor olabilir.`,
			);
			cleanup();
			return 1;
		}
		console.log("tarayıcı: başlatıldı");
		cleanup();
		return 0;
	}

	console.log("");
	console.log("Tarayıcı penceresi açıldı. DDoS-Guard manuel doğrulamasını (manual check)");
	console.log("açılan pencerede KENDİNİZ tamamlayın: onay kutusunu işaretleyin ve");
	console.log("doğrulamanın geçmesini bekleyin. Bu betik CAPTCHA çözmez, tıklamaz veya");
	console.log("belirteç enjekte etmez; yalnızca aynı profili açıp kapatır.");
	console.log("");
	console.log("Doğrulama tamamlanınca bu terminale dönüp Enter'a basın; tarayıcı kapanır");
	console.log("ve clearance çerezi profilde saklanır (sonraki SciDB çağrıları bu profili kullanır).");

	await waitForEnter("Doğrulamayı tamamlayıp Enter'a basın... ");
	cleanup();
	console.log("tarayıcı kapatıldı; clearance çerezi profilde saklandı.");
	return 0;
}

main().then(
	(code) => {
		process.exitCode = code;
	},
	(error) => {
		console.error(`Hata: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	},
);
