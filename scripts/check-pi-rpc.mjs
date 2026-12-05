// KATIP'i gerçek başlatıcıyla, yalıtılmış bir kullanıcı dizininde RPC modunda açar.
// Kullanım: node scripts/check-pi-rpc.mjs [yol/bin/katip.js]
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

const katipBin = realpathSync(resolve(process.argv[2] ?? join(import.meta.dirname, "..", "bin", "katip.js")));
const appRoot = resolve(katipBin, "..", "..");
const home = mkdtempSync(join(tmpdir(), "katip-rpc-"));
const isolatedTmp = join(home, "tmp");
const isolatedSubagentsTmp = join(home, "pi-subagents-tmp");
mkdirSync(isolatedTmp, { recursive: true });
mkdirSync(isolatedSubagentsTmp, { recursive: true });
const env = {
	...process.env,
	KATIP_HOME: home,
	HOME: home,
	USERPROFILE: home,
	TEMP: isolatedTmp,
	TMP: isolatedTmp,
	TMPDIR: isolatedTmp,
	PI_SUBAGENTS_TEMP_ROOT: isolatedSubagentsTmp,
	PI_OFFLINE: "1",
};

// --no-themes, pi-acp gibi ACP istemcilerinin kullandığı gerçek Pi seçeneğidir.
const child = spawn(process.execPath, [katipBin, "--mode", "rpc", "--no-session", "--no-themes"], { cwd: home, env });
let stdout = "";
let stderr = "";
child.stdout.setEncoding("utf8");
child.stderr.setEncoding("utf8");
child.stderr.on("data", (chunk) => { stderr += chunk; });
const closed = new Promise((resolvePromise) => child.once("close", (code, signal) => resolvePromise({ code, signal })));
let response;
try {
	response = await new Promise((resolvePromise, reject) => {
		const timer = setTimeout(() => finish(new Error(`get_commands yanıtı 120 saniyede alınamadı\nstderr:\n${stderr}`)), 120_000);
		const onError = (error) => finish(error);
		const onExit = (code) => finish(new Error(`KATIP yanıt vermeden kapandı (${code})\nstderr:\n${stderr}`));
		let settled = false;
		function finish(error, message) {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			child.off("error", onError);
			child.off("exit", onExit);
			child.stdin.off("error", onError);
			if (error) reject(error);
			else resolvePromise(message);
		}
		child.once("error", onError);
		child.once("exit", onExit);
		child.stdin.on("error", onError);
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
			let newline;
			while ((newline = stdout.indexOf("\n")) !== -1) {
				const line = stdout.slice(0, newline).replace(/\r$/, "");
				stdout = stdout.slice(newline + 1);
				try {
					const message = JSON.parse(line);
					if (message.id === "commands" && message.type === "response" && message.command === "get_commands") {
						finish(undefined, message);
					}
				} catch (error) {
					finish(new Error(`Geçersiz Pi RPC JSON kaydı: ${line}`, { cause: error }));
				}
			}
		});
		child.stdin.write(`${JSON.stringify({ id: "commands", type: "get_commands" })}\n`);
	});
} finally {
	// Pi 1.4, stdin kapandığında kaynakları serbest bırakıp kapanır. Önce bunu
	// bekleyin; Windows'ta yalnızca başlatıcıyı öldürmek Pi dosyalarını açık bırakır.
	child.stdin.on("error", () => {});
	child.stdin.end();
	const timer = setTimeout(() => child.kill(), 10_000);
	await closed;
	clearTimeout(timer);
	try {
		rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
	} catch (error) {
		console.warn(`Geçici dizin kaldırılamadı: ${home}: ${error.message}`);
	}
}

assert.equal(response.success, true, JSON.stringify(response));
const commands = response.data.commands;
const realPath = (path) => {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
};
const fromPath = (root) => commands.filter((command) => realPath(command.sourceInfo?.path ?? "").startsWith(root + sep));
const promptNames = new Set(fromPath(join(appRoot, "prompts")).map((command) => command.name));
for (const name of ["arastir", "derinarastir", "literatur", "incele", "denetle", "tekrarla", "tarif", "karsilastir", "taslak", "deney", "ozetle", "gunluk"]) {
	assert.ok(promptNames.has(name), `KATIP Türkçe komutu eksik: /${name}`);
}
for (const file of readdirSync(join(appRoot, "prompts")).filter((name) => name.endsWith(".md"))) {
	assert.ok(promptNames.has(file.slice(0, -".md".length)), `KATIP komut şablonu yüklenmedi: /${file.slice(0, -".md".length)}`);
}
for (const name of ["deepresearch", "lit", "review", "audit", "replicate", "recipe", "compare", "draft", "autoresearch", "summarize", "log"]) {
	assert.ok(!promptNames.has(name), `Eski KATIP komut takma adı kaldırılmalı: /${name}`);
}
const skillNames = new Set(fromPath(join(appRoot, "skills")).map((command) => command.name));
for (const skill of readdirSync(join(appRoot, "skills"), { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
	assert.ok(skillNames.has(`skill:${skill.name}`), `KATIP becerisi yüklenmedi: ${skill.name}`);
}
const extensionNames = new Set([
	...fromPath(join(appRoot, "dist", "extensions")),
	...fromPath(join(appRoot, "extensions")),
].filter((command) => command.source === "extension").map((command) => command.name));
for (const name of ["yardim", "baslat", "ciktilar", "araclar", "arama", "hizmet-katmani", "docx", "docx-ayar"]) {
	assert.ok(extensionNames.has(name), `KATIP Türkçe uzantı komutu eksik: /${name}`);
}
for (const name of ["help", "init", "outputs", "tools", "search", "service-tier"]) {
	assert.ok(!extensionNames.has(name), `Eski KATIP uzantı takma adı kaldırılmalı: /${name}`);
}
for (const packageName of ["pi-subagents", "pi-web-access", "pi-docparser"]) {
	assert.ok(commands.some((command) => realPath(command.sourceInfo?.path ?? "").includes(`${sep}${packageName}${sep}`)), `${packageName} hiçbir komut kaydetmedi`);
}
assert.equal(stderr.trim(), "", `stderr boş değil:\n${stderr}`);
console.log(`Pi RPC tamam: ${commands.length} komut; Türkçe KATIP komutları kayıtlı, stderr boş`);
