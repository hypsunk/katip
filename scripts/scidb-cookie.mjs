#!/usr/bin/env node
// SciDB çerez doğrulayıcı: elle verilen ANNAS_ARCHIVE_COOKIE değerinin çalışıp
// çalışmadığını tek komutla gösterir. Normal kullanımda çerez gerekmez; KATIP
// DDoS-Guard kontrolünü kullanıcının kendi tarayıcısıyla geçer. Bu araç yalnızca
// tarayıcı açılamayan ortamlardaki (KATIP_SCIDB_BROWSER=0) yedek yolu sınar.
// Bağımlılık yok, Node 22 (global fetch) yeterli.
//
// Gizlilik: çerez DEĞERİ hiçbir koşulda yazdırılmaz; yalnızca çerez adları ve
// toplam uzunluk basılır.

const DEFAULT_BASE = "https://annas-archive.gl";
const DEFAULT_USER_AGENT =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const PROBE_PATH = "/scidb/10.1038/nature14539";
const MAX_REDIRECTS = 6;
const TIMEOUT_MS = 15_000;
const CHALLENGE_MARKERS = [/DDoS-Guard/i, /Checking your browser/i, /\.well-known\/ddos-guard/i];

// Node'un loadEnvFile() çağrısı var olan ortam değişkenini geçersiz kılmaz:
// kabukta tanımlı boş/eski bir değer .env dosyasındakini yok saydırır. Bu yüzden
// çerezin hangi kaynaktan geldiği ayrıca raporlanır.
let cookieSource = "yok";

function loadEnv() {
	const flagIndex = process.argv.indexOf("--env");
	const explicit = flagIndex >= 0 ? process.argv[flagIndex + 1] : undefined;
	const fromShell = process.env.ANNAS_ARCHIVE_COOKIE !== undefined;
	try {
		if (explicit) process.loadEnvFile(explicit);
		else process.loadEnvFile();
	} catch {
		// .env yoksa veya okunamıyorsa ortam değişkenleriyle devam edilir.
	}
	if (fromShell) cookieSource = "kabuk";
	else if (process.env.ANNAS_ARCHIVE_COOKIE !== undefined) cookieSource = "dosya";
}

function scidbBase() {
	const raw = process.env.ANNAS_ARCHIVE_MIRROR?.trim() || DEFAULT_BASE;
	const base = raw.replace(/\/+$/, "");
	try {
		const url = new URL(base);
		if (url.protocol !== "https:") throw new Error("not https");
		return url.toString().replace(/\/+$/, "");
	} catch {
		console.log(`ANNAS_ARCHIVE_MIRROR geçerli bir https adresi olmalı (örneğin ${DEFAULT_BASE}).`);
		process.exit(2);
	}
}

// Modüldeki scidbCookie() ile aynı temizlik + kopyala-yapıştır artıkları
// (çift tırnak, satır sonu, "Cookie:" öneki).
function scidbCookie() {
	const raw = process.env.ANNAS_ARCHIVE_COOKIE?.replace(/[\r\n]+/g, " ").trim();
	if (!raw) return undefined;
	const withoutPrefix = raw.replace(/^cookie:\s*/i, "");
	const unquoted = withoutPrefix.replace(/^"(.*)"$/s, "$1").replace(/^'(.*)'$/s, "$1");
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
	console.log("4. Proje kökündeki .env dosyasına tek satır: ANNAS_ARCHIVE_COOKIE=\"<kopyalanan değer>\"");
	console.log("5. Doğrulayın: node scripts/scidb-cookie.mjs (200 = hazır).");
	console.log("Çerez IP'ye ve tarayıcı parmak izine bağlıdır: ağ değişirse yenileyin; çerezi Firefox/Safari'den aldıysanız ANNAS_ARCHIVE_USER_AGENT değişkenine o tarayıcının User-Agent değerini yazın.");
}

function diagnosis() {
	console.log("Olası nedenler, sırayla deneyin:");
	console.log("  a) Çerez süresi dolmuş → tarayıcıdan çerezi yeniden kopyalayın.");
	console.log("  b) IP/ağ değişmiş (VPN/proxy/mobil) → çerezi tarayıcının çalıştığı ağda alın.");
	console.log("  c) Çerez başka tarayıcıdan alınmış → ANNAS_ARCHIVE_USER_AGENT değişkenini o tarayıcının User-Agent değeriyle ayarlayın.");
	console.log("  d) Yalnızca __ddg8_ kopyalanmış → __ddg1_, __ddg5_, __ddg8_ çerezlerinin hepsi gerekir.");
}

function decodeEntities(text) {
	return text
		.replace(/&#x([0-9a-f]+);/gi, (_m, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
		.replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(Number(dec)))
		.replace(/&nbsp;/gi, " ")
		.replace(/&quot;/gi, "\"")
		.replace(/&apos;/gi, "'")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/&amp;/gi, "&");
}

function titleOf(html) {
	const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
	if (!match) return undefined;
	const text = decodeEntities(match[1].replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
	if (!text) return undefined;
	return text.length > 120 ? `${text.slice(0, 117).trimEnd()}…` : text;
}

function absorbSetCookies(headers, jar) {
	const values = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [headers.get("set-cookie") ?? ""].filter(Boolean);
	for (const value of values) {
		const pair = value.split(";")[0] ?? "";
		const index = pair.indexOf("=");
		if (index <= 0) continue;
		const name = pair.slice(0, index).trim();
		const cookieValue = pair.slice(index + 1).trim();
		if (name && cookieValue) jar.set(name, cookieValue);
	}
}

function jarHeader(jar) {
	if (!jar.size) return undefined;
	return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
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

	const jar = new Map();
	for (const entry of cookie.split(";")) {
		const index = entry.indexOf("=");
		if (index <= 0) continue;
		const name = entry.slice(0, index).trim();
		const value = entry.slice(index + 1).trim();
		if (name && value && !jar.has(name)) jar.set(name, value);
	}

	const sourceLabel = cookieSource === "kabuk" ? "kabuk ortamı (ANNAS_ARCHIVE_COOKIE)" : cookieSource === "dosya" ? ".env dosyası" : "bilinmiyor";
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

	try {
		for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
			const cookieHeader = jarHeader(jar);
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
			absorbSetCookies(response.headers, jar);
			status = response.status;
			const location = response.headers.get("location");
			if (status >= 300 && status < 400 && location) {
				current = new URL(location, current).toString();
				continue;
			}
			body = await response.text();
			break;
		}
	} catch (error) {
		console.log(`AĞ HATASI: ${error instanceof Error ? error.message : String(error)}`);
		console.log(`İstek: ${current}`);
		process.exitCode = 2;
		return;
	}

	if (status === 0) {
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
