#!/usr/bin/env node
// SciDB çerez doğrulayıcı: kullanıcının kendi oturumundan verdiği
// ANNAS_ARCHIVE_COOKIE değerinin çalışıp çalışmadığını tek komutla sınar.
// Not: SciDB isteğe bağlı bir kapalı erişim PDF yedeğidir (ön baskı kanalı
// değildir). KATIP anti-bot/CAPTCHA/DDoS-Guard doğrulamalarını otomatik
// atlamaz. Tarayıcı yedeği varsayılan olarak AÇIKTIR; KATIP_SCIDB_BROWSER=0
// ile kapatılır. DDoS-Guard manuel doğrulaması için bir kez
// `npm run scidb:clearance` çalıştırın (görünür Chrome, aynı profil).
// Bağımlılık yok, Node 22 (global fetch) yeterli.
//
// Gizlilik: çerez DEĞERİ hiçbir koşulda yazdırılmaz; yalnızca çerez adları ve
// toplam uzunluk basılır.

import { BlockList, isIP } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const DEFAULT_BASE = "https://annas-archive.gl";
const OFFICIAL_MIRRORS = [
	"https://annas-archive.gl",
	"https://annas-archive.pk",
	"https://annas-archive.gd",
];
const DEFAULT_USER_AGENT =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const PROBE_PATH = "/scidb/10.1038/nature14539";
const MAX_REDIRECTS = 6;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const TIMEOUT_MS = 15_000;
const CHALLENGE_MARKERS = [/DDoS-Guard/i, /Checking your browser/i, /\.well-known\/ddos-guard/i];

const BLOCKED_IPS = new BlockList();
for (const [netAddr, prefix] of [
	["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
	["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
	["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
	["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
]) BLOCKED_IPS.addSubnet(netAddr, prefix, "ipv4");
for (const [netAddr, prefix] of [
	["::", 96], ["::ffff:0:0:0", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48],
	["100::", 64], ["2001::", 32], ["2001:2::", 48], ["2001:db8::", 32],
	["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
]) BLOCKED_IPS.addSubnet(netAddr, prefix, "ipv6");

function isSafeHttpsUrl(raw) {
	try {
		const url = new URL(raw);
		if (url.protocol !== "https:") return null;
		const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
		if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return null;
		const ipVer = isIP(host);
		if (ipVer === 4 && BLOCKED_IPS.check(host, "ipv4")) return null;
		if (ipVer === 6 && BLOCKED_IPS.check(host, "ipv6")) return null;
		return url;
	} catch {
		return null;
	}
}

// Node'un loadEnvFile() çağrısı var olan ortam değişkenini geçersiz kılmaz:
// kabukta tanımlı boş/eski bir değer .env dosyasındakini yok saydırır. Bu yüzden
// çerezin hangi kaynaktan geldiği ayrıca raporlanır.
let cookieSource = "yok";

function resolveGlobalEnvPath() {
	const rawHome = process.env.KATIP_HOME?.trim();
	const expanded = !rawHome ? homedir() : rawHome === "~" ? homedir() : /^~[\\/]/u.test(rawHome) ? join(homedir(), rawHome.slice(2)) : rawHome;
	return join(resolve(expanded, ".katip"), ".env");
}

function errorCodesOf(error) {
	const codes = [];
	const seen = new Set();
	const walk = (value, depth) => {
		if (!value || typeof value !== "object" || seen.has(value) || depth > 5) return;
		seen.add(value);
		if ("code" in value && typeof value.code === "string" && value.code && !codes.includes(value.code)) codes.push(value.code);
		if (value instanceof AggregateError) for (const nested of value.errors) walk(nested, depth + 1);
		if ("cause" in value) walk(value.cause, depth + 1);
	};
	walk(error, 0);
	return codes;
}

function loadEnv() {
	const flagIndex = process.argv.indexOf("--env");
	const explicit = flagIndex >= 0 ? process.argv[flagIndex + 1] : undefined;
	const fromShell = process.env.ANNAS_ARCHIVE_COOKIE !== undefined;
	let loadedLocal = false;
	try {
		if (explicit) process.loadEnvFile(explicit);
		else process.loadEnvFile();
		loadedLocal = !fromShell && process.env.ANNAS_ARCHIVE_COOKIE !== undefined;
	} catch (error) {
		if (explicit) {
			console.log(`HATA: belirtilen --env dosyası yüklenemedi (${explicit}): ${error instanceof Error ? error.message : String(error)}`);
			process.exit(2);
		}
		// .env yoksa veya okunamıyorsa ~/.katip/.env ve ortam değişkenleriyle devam edilir.
	}
	if (!explicit) {
		try {
			process.loadEnvFile(resolveGlobalEnvPath());
		} catch {
			// ~/.katip/.env yoksa sessizce devam edilir.
		}
	}
	if (fromShell) cookieSource = "kabuk";
	else if (loadedLocal) cookieSource = "dosya";
	else if (process.env.ANNAS_ARCHIVE_COOKIE !== undefined) cookieSource = "global";
}

function scidbBase() {
	const raw = process.env.ANNAS_ARCHIVE_MIRROR?.trim() || DEFAULT_BASE;
	const base = raw.replace(/\/+$/, "");
	const url = isSafeHttpsUrl(base);
	if (!url) {
		console.log(`ANNAS_ARCHIVE_MIRROR geçerli ve herkese açık bir https adresi olmalı (örneğin ${DEFAULT_BASE}).`);
		process.exit(2);
	}
	return url.toString().replace(/\/+$/, "");
}

// Modüldeki scidbCookie() ile aynı temizlik + kopyala-yapıştır artıkları
// (çift tırnak, satır sonu, "Cookie:" öneki).
function scidbCookie() {
	const raw = process.env.ANNAS_ARCHIVE_COOKIE?.replace(/[\r\n]+/g, " ").replace(/[\x00-\x1f\x7f]+/g, "").trim();
	if (!raw) return undefined;
	const withoutPrefix = raw.replace(/^cookie:\s*/i, "").trim();
	const unquoted = withoutPrefix.replace(/^"(.*)"$/s, "$1").replace(/^'(.*)'$/s, "$1").trim().replace(/^cookie:\s*/i, "");
	return unquoted.trim() || undefined;
}

function userAgent() {
	return process.env.ANNAS_ARCHIVE_USER_AGENT?.trim() || DEFAULT_USER_AGENT;
}

function cookieNames(cookie) {
	const names = [];
	for (const entry of cookie.split(";")) {
		const index = entry.indexOf("=");
		if (index <= 0) continue;
		const name = entry.slice(0, index).trim();
		if (name) names.push(name);
	}
	return names;
}

function recipe(base) {
	console.log("ANNAS_ARCHIVE_COOKIE ayarlayın. Adım adım anlatım: REHBER-TR.md → \"SciDB çerezi nasıl alınır?\".");
	console.log(`1. Chrome/Edge: ${base}${PROBE_PATH} adresini açın, "Checking your browser" ekranı geçip kayıt sayfası görünene kadar bekleyin.`);
	console.log("2. F12 → Network → Doc (veya Fetch/XHR) → sayfayı yenileyin → durumu 200 olan belge isteğine tıklayın.");
	console.log("3. Headers → Request Headers → Cookie satırının TAMAMINI kopyalayın (__ddg1_/__ddg5_/__ddg8_ dahil, yalnızca sonuncusu değil).");
	console.log("4. Proje kökündeki .env veya genel ~/.katip/.env dosyasına tek satır: ANNAS_ARCHIVE_COOKIE=\"<kopyalanan değer>\"");
	console.log("5. Doğrulayın: node scripts/scidb-cookie.mjs (200 = hazır).");
	console.log(`Resmî aynalar: ${OFFICIAL_MIRRORS.join(", ")} (sabitleme: ANNAS_ARCHIVE_MIRROR; özel liste: ANNAS_ARCHIVE_MIRRORS).`);
	console.log("SciDB adımını toplu uzlaştırmada kapatmak için: KATIP_SKIP_SCIDB=1.");
	console.log("Çerez IP'ye ve tarayıcı parmak izine bağlıdır: ağ değişirse yenileyin; çerezi Firefox/Safari'den aldıysanız ANNAS_ARCHIVE_USER_AGENT değişkenine o tarayıcının User-Agent değerini yazın.");
}

function diagnosis() {
	console.log("Olası nedenler, sırayla deneyin:");
	console.log("  a) Çerez süresi dolmuş → tarayıcıdan çerezi yeniden kopyalayın.");
	console.log("  b) IP/ağ değişmiş (VPN/proxy/mobil) → çerezi tarayıcının çalıştığı ağda alın.");
	console.log("  c) Çerez başka tarayıcıdan alınmış → ANNAS_ARCHIVE_USER_AGENT değişkenini o tarayıcının User-Agent değeriyle ayarlayın.");
	console.log("  d) Yalnızca __ddg8_ kopyalanmış → __ddg1_, __ddg5_, __ddg8_ çerezlerinin hepsi gerekir.");
}

function safeCodePoint(code, fallback) {
	if (!Number.isInteger(code) || code < 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return fallback;
	return String.fromCodePoint(code);
}

const NAMED_ENTITIES = { nbsp: " ", quot: "\"", apos: "'", lt: "<", gt: ">", amp: "&" };

function decodeEntities(text) {
	return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
		const lower = entity.toLowerCase();
		if (Object.hasOwn(NAMED_ENTITIES, lower)) return NAMED_ENTITIES[lower];
		if (lower.startsWith("#x")) return safeCodePoint(Number.parseInt(lower.slice(2), 16), match);
		if (lower.startsWith("#")) return safeCodePoint(Number.parseInt(lower.slice(1), 10), match);
		return match;
	});
}

function titleOf(html) {
	const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
	if (!match) return undefined;
	const text = decodeEntities(match[1].replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
	if (!text) return undefined;
	return text.length > 120 ? `${text.slice(0, 117).trimEnd()}…` : text;
}

function absorbSetCookies(headers, jar, origin) {
	const values = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [headers.get("set-cookie") ?? ""].filter(Boolean);
	if (!values.length) return;
	let cookies = jar.get(origin);
	if (!cookies) {
		cookies = new Map();
		jar.set(origin, cookies);
	}
	for (const value of values) {
		const pair = value.split(";")[0] ?? "";
		const index = pair.indexOf("=");
		if (index <= 0) continue;
		const name = pair.slice(0, index).trim();
		const cookieValue = pair.slice(index + 1).trim();
		if (name && cookieValue) cookies.set(name, cookieValue);
		else if (name) cookies.delete(name);
	}
}

function jarHeader(jar, origin) {
	const cookies = jar.get(origin);
	if (!cookies?.size) return undefined;
	return [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
}

async function readBoundedText(response, maxBytes) {
	if (response.body && typeof response.body.getReader === "function") {
		const reader = response.body.getReader();
		const chunks = [];
		let total = 0;
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if (!value || value.byteLength === 0) continue;
				const take = Math.min(value.byteLength, maxBytes - total);
				if (take > 0) {
					chunks.push(take === value.byteLength ? value : value.subarray(0, take));
					total += take;
				}
				if (total >= maxBytes) {
					await reader.cancel().catch(() => {});
					break;
				}
			}
		} finally {
			reader.releaseLock();
		}
		const merged = new Uint8Array(total);
		let pos = 0;
		for (const c of chunks) {
			merged.set(c, pos);
			pos += c.byteLength;
		}
		return new TextDecoder("utf-8", { fatal: false }).decode(merged);
	}
	return (await response.text()).slice(0, maxBytes);
}

async function main() {
	loadEnv();
	const base = scidbBase();
	const cookie = scidbCookie();
	const target = `${base}${PROBE_PATH}/`;

	if (!cookie) {
		if (cookieSource === "kabuk") {
			console.log("UYARI: kabukta ANNAS_ARCHIVE_COOKIE tanımlı ama boş; Node var olan ortam değişkenini geçersiz kılmadığı için .env dosyasındaki değer yok sayıldı.");
			console.log("Çözüm: kabuk değişkenini temizleyip (CMD: set ANNAS_ARCHIVE_COOKIE=, PowerShell: $env:ANNAS_ARCHIVE_COOKIE=$null, bash: unset ANNAS_ARCHIVE_COOKIE) aynı kabukta yeniden çalıştırın.");
		}
		recipe(base);
		process.exitCode = 1;
		return;
	}

	const baseOrigin = new URL(base).origin;
	const jar = new Map();
	const seedCookies = new Map();
	for (const entry of cookie.split(";")) {
		const index = entry.indexOf("=");
		if (index <= 0) continue;
		const name = entry.slice(0, index).trim();
		const value = entry.slice(index + 1).trim();
		if (name) seedCookies.set(name, value);
	}
	if (seedCookies.size) jar.set(baseOrigin, seedCookies);

	const sourceLabel =
		cookieSource === "kabuk"
			? "kabuk ortamı (ANNAS_ARCHIVE_COOKIE)"
			: cookieSource === "dosya"
				? ".env dosyası"
				: cookieSource === "global"
					? "~/.katip/.env dosyası"
					: "bilinmiyor";
	console.log(`Çerez okundu: ${cookieNames(cookie).join(", ") || "(ad bulunamadı)"} (${cookie.length} karakter).`);
	console.log(`Kaynak: ${sourceLabel}`);
	if (cookieSource === "kabuk") {
		console.log("UYARI: kabukta tanımlı değer .env dosyasındakini geçersiz kılar; başka bir kabukta farklı bir değer olabilir.");
	}
	console.log(`Kontrol ediliyor: ${target}`);

	const signal = AbortSignal.timeout(TIMEOUT_MS);
	let current = target;
	let status = 0;
	let body = "";
	let completed = false;

	try {
		for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
			const origin = new URL(current).origin;
			const cookieHeader = jarHeader(jar, origin);
			const response = await fetch(current, {
				headers: {
					accept: "text/html,application/xhtml+xml",
					"accept-language": "tr-TR,tr;q=0.9,en;q=0.8",
					...(cookieHeader ? { cookie: cookieHeader } : {}),
					referer: base + "/",
					"user-agent": userAgent(),
				},
				redirect: "manual",
				signal,
			});
			absorbSetCookies(response.headers, jar, origin);
			status = response.status;
			const location = response.headers.get("location")?.trim();
			if (REDIRECT_STATUSES.has(status) && location) {
				await response.body?.cancel().catch(() => {});
				const nextUrl = new URL(location, current).toString();
				const safeNext = isSafeHttpsUrl(nextUrl);
				if (!safeNext || safeNext.origin !== baseOrigin) {
					console.log(`GÜVENLİK ENGELİ: farklı kökene veya güvensiz adrese yönlendirme reddedildi (${nextUrl}). Çerez gönderilmedi.`);
					process.exitCode = 2;
					return;
				}
				current = safeNext.toString();
				continue;
			}
			body = await readBoundedText(response, MAX_BODY_BYTES);
			completed = true;
			break;
		}
	} catch (error) {
		const codes = errorCodesOf(error);
		const codeSuffix = codes.length > 0 ? ` [kod: ${codes.join(", ")}]` : "";
		console.log(`AĞ HATASI: ${error instanceof Error ? error.message : String(error)}${codeSuffix}`);
		console.log(`İstek: ${current}`);
		if (codes.some((c) => c === "ECONNRESET" || c === "ECONNABORTED" || c === "UND_ERR_SOCKET")) {
			console.log("Teşhis: TLS/ağ bağlantısı sıfırlandı (ECONNRESET) — bölgesel ağ/ISS kısıtı veya uç sıfırlaması olabilir; çerez bu ağ hatasını gidermez.");
		} else if (codes.some((c) => c === "ENOTFOUND" || c === "EAI_AGAIN")) {
			console.log("Teşhis: Alan adı çözümlenemedi (DNS engeli veya geçici DNS hatası).");
		} else if (codes.some((c) => c === "ETIMEDOUT" || c === "UND_ERR_CONNECT_TIMEOUT")) {
			console.log("Teşhis: Bağlantı zaman aşımına uğradı.");
		}
		console.log(`Resmî aynalar: ${OFFICIAL_MIRRORS.join(", ")} — erişilebilen bir ayna varsa ANNAS_ARCHIVE_MIRROR (veya ANNAS_ARCHIVE_MIRRORS) ayarlayın; aksi hâlde açık erişim kanallarını kullanın veya KATIP_SKIP_SCIDB=1 verin.`);
		process.exitCode = 2;
		return;
	}

	if (!completed) {
		console.log(`YÖNLENDİRME DÖNGÜSÜ: ${MAX_REDIRECTS} yönlendirmeden sonra sayfa açılmadı (son adres: ${current}).`);
		diagnosis();
		process.exitCode = 1;
		return;
	}

	if (status === 200) {
		console.log("TAMAM (HTTP 200) — çerez geçerli, SciDB sayfası açıldı.");
		const title = titleOf(body);
		console.log(`Sayfa başlığı: ${title ?? "(başlık bulunamadı)"}`);
		console.log(`Kontrol edilen: ${current}`);
		if (!process.env.ANNAS_ARCHIVE_USER_AGENT?.trim()) {
			console.log("Not: çerez başka bir tarayıcıdan (Firefox/Safari) alındıysa ANNAS_ARCHIVE_USER_AGENT değişkenini de ayarlayın.");
		}
		process.exitCode = 0;
		return;
	}

	if (status === 403 && CHALLENGE_MARKERS.some((marker) => marker.test(body))) {
		console.log(`ENGELLENDİ (HTTP 403) — DDoS-Guard bu çerezi kabul etmedi (${current}).`);
		diagnosis();
		process.exitCode = 1;
		return;
	}

	console.log(`HTTP ${status} — istek başarısız (${current}).`);
	process.exitCode = 2;
}

await main();
