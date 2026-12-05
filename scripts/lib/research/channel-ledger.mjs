// Kanal makbuz defteri: gerçek `katip_science_database_search` ve `web_search`
// çağrılarını çalışma alanına bağlı olarak diske yazar. Ajanın beyanı tek başına
// kanıt sayılmaz; yayın kapısı bu makbuzlarla eşleştirir.
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { TOPIC_CHANNELS, validateChannelCoverage } from "./coverage.mjs";
import { ResearchError } from "./workspace.mjs";

export const CHANNEL_LEDGER_RELATIVE = "outputs/.drafts/channel-ledger.jsonl";
const BLOCKED_ERROR_RE = /anubis|http\s*202|anti-?bot|bot\s+korumas|cloudflare|captcha|challenge/iu;

function effectiveReceiptStatus(status, error) {
	const base = ["ok", "empty", "error", "blocked"].includes(status) ? status : "error";
	if (base === "error" && typeof error === "string" && BLOCKED_ERROR_RE.test(error)) {
		return "blocked";
	}
	return base;
}

function canonical(value) {
	const absolute = resolve(value);
	return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

/** Aynı çalışma alanında tek etkin koşu varsa kimliğini döndürür. */
export function activeResearchRun(workspace) {
	const directory = join(resolve(workspace), "outputs", ".plans");
	if (!existsSync(directory)) return null;
	const candidates = [];
	for (const file of readdirSync(directory)) {
		if (!file.endsWith(".state.json")) continue;
		try {
			const state = JSON.parse(readFileSync(join(directory, file), "utf8"));
			if (typeof state?.workspace !== "string" || canonical(state.workspace) !== canonical(workspace)) continue;
			if (state.status !== "active" || state.next === "done") continue;
			if (typeof state.slug === "string" && typeof state.runId === "string") candidates.push({ slug: state.slug, runId: state.runId });
		} catch {
			// Bozuk durum dosyası defteri kilitlemez; motor kendi hatasını bildirir.
		}
	}
	return candidates.length === 1 ? candidates[0] : null;
}

/** Geriye dönük yardımcı: yalnız slug gerekir. */
export function activeResearchSlug(workspace) {
	return activeResearchRun(workspace)?.slug ?? null;
}

/**
 * Tek bir araç çağrısını deftere ekler. Defter yazımı başarısız olursa araç
 * çağrısını bozmaz; yayın kapısı defter yoksa kapalı davranır.
 */
export function recordChannelReceipt(input) {
	if (!input || typeof input !== "object" || typeof input.source !== "string" || input.source.trim().length === 0) {
		throw new ResearchError("E_CHANNEL_SOURCE_REQUIRED", "Kanal makbuzu için boş olmayan bir `source` alanı zorunludur.");
	}
	const source = input.source.trim();
	try {
		const workspace = resolve(input.workspace);
		const channels = Array.isArray(input.channels) ? input.channels.filter((item) => typeof item === "string") : [];
		const runSlug = typeof input.run === "string" && input.run ? input.run : null;
		let identity;
		if (typeof input.runId === "string" && input.runId) {
			identity = { slug: runSlug, runId: input.runId };
		} else if (runSlug) {
			const active = activeResearchRun(workspace);
			identity = active && active.slug === runSlug ? active : { slug: runSlug, runId: null };
		} else {
			identity = activeResearchRun(workspace);
		}
		const errorText = typeof input.error === "string" ? input.error.slice(0, 500) : undefined;
		const entry = {
			schemaVersion: 1,
			ts: new Date().toISOString(),
			run: identity?.slug ?? null,
			runId: identity?.runId ?? null,
			tool: String(input.tool),
			source,
			query: typeof input.query === "string" ? input.query : "",
			results: Number.isInteger(input.results) ? input.results : null,
			status: effectiveReceiptStatus(input.status, errorText),
			channels,
			...(Array.isArray(input.effectiveSources) ? { effectiveSources: input.effectiveSources.filter((item) => typeof item === "string") } : {}),
			...(typeof input.toolCallId === "string" ? { toolCallId: input.toolCallId } : {}),
			...(errorText !== undefined ? { error: errorText } : {}),
		};
		const path = join(workspace, CHANNEL_LEDGER_RELATIVE);
		mkdirSync(dirname(path), { recursive: true });
		appendFileSync(path, `${JSON.stringify(entry)}\n`, "utf8");
	} catch {
		// Sessiz: defter yazılamazsa yayın kapısı E_CHANNEL_RECEIPTS ile durur.
	}
}

/** Koşuya bağlı makbuzları okur; eski kayıtlarda zaman penceresine düşer. */
export function readChannelReceipts({ workspace, slug, runId, since }) {
	const path = join(resolve(workspace), CHANNEL_LEDGER_RELATIVE);
	if (!existsSync(path)) return [];
	const sinceMs = typeof since === "string" ? Date.parse(since) : Number.NaN;
	const canPrefilterRunId = typeof runId === "string" && runId.length > 0 && /^[\x20-\x21\x23-\x5b\x5d-\x7e]+$/.test(runId);
	const entries = [];
	for (const line of readFileSync(path, "utf8").split("\n")) {
		if (!line.trim()) continue;
		if (canPrefilterRunId && !line.includes(runId) && !line.includes("\\u") && !line.includes("\\/")) continue;
		let entry;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (!entry || typeof entry !== "object") continue;
		// Yeni koşularda kimlik runId'dir; slug eşleşmesi tek başına yetmez.
		if (typeof runId === "string") {
			if (entry.runId === runId) entries.push(entry);
			continue;
		}
		if (entry.run === slug) {
			entries.push(entry);
			continue;
		}
		if (entry.run == null && Number.isFinite(sinceMs)) {
			const tsMs = Date.parse(entry.ts);
			if (Number.isFinite(tsMs) && tsMs >= sinceMs) entries.push(entry);
		}
	}
	return entries;
}

/** Makbuzlardan gözlenen kanal özetini çıkarır; beyanı yorumlamaz. */
export function summarizeChannelReceipts(receipts) {
	const actual = new Set();
	const errored = new Set();
	const blocked = new Set();
	for (const entry of receipts) {
		if (!entry || typeof entry !== "object") continue;
		const channels = Array.isArray(entry.channels) && entry.channels.length > 0
			? entry.channels.filter((item) => typeof item === "string")
			: typeof entry.source === "string" ? [entry.source] : [];
		const status = effectiveReceiptStatus(entry.status, entry.error);
		if (status === "ok" || status === "empty") {
			for (const channel of channels) actual.add(channel);
			if (entry.tool === "web_search") actual.add("web_search");
		} else if (status === "blocked") {
			for (const channel of channels) blocked.add(channel);
			if (entry.tool === "web_search") blocked.add("web_search");
		} else if (status === "error") {
			for (const channel of channels) errored.add(channel);
		}
	}
	return {
		channels: [...actual].sort(),
		topicChannels: [...actual].filter((channel) => TOPIC_CHANNELS.includes(channel)).sort(),
		web: actual.has("web_search"),
		erroredChannels: [...errored].sort(),
		blockedChannels: [...blocked].sort(),
		receipts: receipts.length,
	};
}

/**
 * Beyan edilen `channelCoverage` ile gerçek makbuzları eşleştirir. Yalnız
 * `ok`/`empty` makbuzlar kanal sayılır; `error` denemeleri kapsamı büyütmez.
 */
export function validateChannelReceipts({ receipts, coverage }) {
	const declared = validateChannelCoverage(coverage);
	const problems = [...declared.problems];
	const summary = summarizeChannelReceipts(receipts);
	const actual = new Set(summary.channels);
	if (summary.topicChannels.length < 5) problems.push(`Makbuzlu konu kanalı ${summary.topicChannels.length}; en az 5 gerekli.`);
	if (actual.size < 8) problems.push(`Makbuzlu kanal ${actual.size}; en az 8 gerekli.`);
	if (!summary.web) problems.push("web_search makbuzu yok.");
	if (Array.isArray(coverage)) {
		for (const item of coverage) {
			if (!item || typeof item !== "object" || typeof item.channel !== "string") continue;
			if (item.status === "ok" || item.status === "empty") {
				if (!actual.has(item.channel)) problems.push(`Beyan edilen "${item.channel}" için makbuz yok.`);
			}
			// `error` beyanı kapsama sayılmaz; ayrıca hata makbuzu aranmaz. Böylece
			// alt-ajan oturumunda oluşan ama deftere düşmemiş eski hatalar yayını
			// kilitlemez; başarılı kanal sayısı yine gerçek makbuzlardan gelir.
		}
	}
	return {
		ok: problems.length === 0,
		problems,
		summary: {
			actualChannels: summary.channels,
			topicActual: summary.topicChannels.length,
			webActual: summary.web,
			erroredChannels: summary.erroredChannels,
		},
	};
}
