// Araştırma koşusu için tek-yazar kilidi (generation claim).
//
// Claim dosyası bir kilit arbitraj kaydıdır; ikinci bir workflow scheduler veya
// olay günlüğü değildir. Hakemlik yalnız yerel dosya sistemindedir: aynı dizinde
// `fs.link` ile atomik exclusive oluşturma, sahiplik PID/nonce ile doğrulanır.
import { linkSync, readdirSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { join } from "node:path";

import { ResearchError, ensureDir, readJsonFile, writeFileAtomicSync, writeTempFileSync } from "./workspace.mjs";

const CLAIM_SUFFIX = ".claim.json";
const CLOSED_SUFFIX = ".closed.json";

function isPositiveInteger(value) {
	return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function parseToken(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	if (!isPositiveInteger(value.generation)) return undefined;
	if (typeof value.baseRevision !== "number" || !Number.isInteger(value.baseRevision) || value.baseRevision < 0) return undefined;
	if (typeof value.baseStateDigest !== "string" || !value.baseStateDigest.startsWith("sha256:")) return undefined;
	if (typeof value.host !== "string" || value.host.length === 0) return undefined;
	if (!isPositiveInteger(value.pid)) return undefined;
	if (typeof value.nonce !== "string" || value.nonce.length < 8) return undefined;
	return {
		generation: value.generation,
		baseRevision: value.baseRevision,
		baseStateDigest: value.baseStateDigest,
		host: value.host,
		pid: value.pid,
		nonce: value.nonce,
	};
}

/** Yalnız aynı host'ta ESRCH kesin ölüm sayılır; EPERM/belirsiz canlı kabul edilir. */
function pidIsDefinitelyDead(host, pid) {
	if (host !== hostname()) return false;
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return typeof error === "object" && error !== null && error.code === "ESRCH";
	}
}

function claimFileName(slug, generation) {
	return `${slug}-g${generation}${CLAIM_SUFFIX}`;
}

function closedFileName(slug, generation) {
	return `${slug}-g${generation}${CLOSED_SUFFIX}`;
}

export function claimDirectoryFor(plansDirectory, slug) {
	return join(plansDirectory, `${slug}-claims`);
}

/** Claim dizinini tarar: kullanılmış generation'lar, kapanmış işaretler ve canlı sahipler. */
function scanClaims(claimDirectory, slug, currentRevision) {
	let entries;
	try {
		entries = readdirSync(claimDirectory);
	} catch {
		return { maxGeneration: 0, busyGenerations: [], unresolved: [] };
	}
	const claimPattern = new RegExp(`^${escapeRegExp(slug)}-g(\\d+)${escapeRegExp(CLAIM_SUFFIX)}$`, "u");
	const closedPattern = new RegExp(`^${escapeRegExp(slug)}-g(\\d+)${escapeRegExp(CLOSED_SUFFIX)}$`, "u");
	const closedGenerations = new Set();
	for (const entry of entries) {
		const closedMatch = closedPattern.exec(entry);
		if (closedMatch) closedGenerations.add(closedMatch[1]);
	}
	const busyGenerations = [];
	const unresolved = [];
	let maxGeneration = 0;
	for (const entry of entries) {
		const match = claimPattern.exec(entry);
		if (!match) continue;
		const generation = Number.parseInt(match[1], 10);
		maxGeneration = Math.max(maxGeneration, generation);
		if (closedGenerations.has(match[1])) continue;
		let token;
		try {
			token = parseToken(readJsonFile(join(claimDirectory, entry), { label: "claim" }));
		} catch {
			token = undefined;
		}
		if (!token) {
			busyGenerations.push(generation);
			unresolved.push(`g${generation}: bozuk claim metadata`);
			continue;
		}
		if (pidIsDefinitelyDead(token.host, token.pid)) continue;
		// Yabancı host veya belirsiz canlılık konservatif olarak busy sayılır.
		if (token.baseRevision !== currentRevision) continue;
		busyGenerations.push(generation);
	}
	return { maxGeneration, busyGenerations, unresolved };
}

function escapeRegExp(value) {
	return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * Tek state commit'i için claim alır. Hardlink desteklenmiyorsa fail-closed:
 * lease/lock fallback'i yoktur, timeout ile devralma yapılmaz.
 */
export function acquireClaim(input) {
	const claimDirectory = input.claimDirectory;
	ensureDir(claimDirectory);
	for (let attempt = 0; attempt < 8; attempt += 1) {
		const scan = scanClaims(claimDirectory, input.slug, input.state.revision);
		if (scan.busyGenerations.length > 0) {
			const detail = scan.unresolved.length > 0 ? ` (${scan.unresolved.join("; ")})` : "";
			throw new ResearchError(
				"E_RESEARCH_BUSY",
				`Başka bir süreç bu koşuda çalışıyor: ${scan.busyGenerations.map((item) => `g${item}`).join(", ")}${detail}`,
			);
		}
		// Revision monoton artar: generation her zaman mevcut revision'dan büyüktür.
		const generation = Math.max(scan.maxGeneration, input.state.revision) + 1;
		const token = {
			generation,
			baseRevision: input.state.revision,
			baseStateDigest: input.stateDigest,
			host: hostname(),
			pid: process.pid,
			nonce: randomUUID(),
		};
		const target = join(claimDirectory, claimFileName(input.slug, generation));
		const temp = writeTempFileSync(claimDirectory, `claim-${generation}`, JSON.stringify(token, null, 2));
		try {
			linkSync(temp, target);
		} catch (error) {
			try {
				unlinkSync(temp);
			} catch {
				// geçici dosya zaten kaldırılmış olabilir
			}
			const code = typeof error === "object" && error !== null ? error.code : undefined;
			if (code === "EEXIST") continue;
			if (["EPERM", "EXDEV", "ENOTSUP", "EOPNOTSUPP", "EMLINK", "ENOSYS"].includes(code)) {
				throw new ResearchError("E_RESEARCH_LOCK_FILESYSTEM", "Kilit oluşturulamadı: bu dosya sistemi atomik hardlink desteklemiyor.");
			}
			throw error;
		}
		try {
			unlinkSync(temp);
		} catch {
			// geçici dosya taşınmış olabilir
		}
		return buildHandle({ claimDirectory, slug: input.slug, token });
	}
	throw new ResearchError("E_RESEARCH_BUSY", "Kilit için boş generation bulunamadı; başka bir süreç sürekli claim alıyor.");
}

function buildHandle(input) {
	const closePath = join(input.claimDirectory, closedFileName(input.slug, input.token.generation));
	let closed = false;
	const writeClose = (status, detail) => {
		writeFileAtomicSync(closePath, `${JSON.stringify({ generation: input.token.generation, nonce: input.token.nonce, status, ...(detail ? { detail } : {}) }, null, 2)}\n`);
	};
	return {
		generation: input.token.generation,
		token: input.token,
		commitState(state, statePath) {
			if (closed) {
				throw new ResearchError("E_CLAIM_CLOSED", "Bu claim kapandı; ikinci canonical mutasyon yapılamaz.");
			}
			if (state.revision !== input.token.generation) {
				throw new ResearchError("E_CLAIM_REVISION", `Claim generation ${input.token.generation} ile state revision ${String(state.revision)} uyuşmuyor.`);
			}
			writeFileAtomicSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
			closed = true;
			writeClose("committed");
		},
		close(status = "error", detail) {
			if (closed) return;
			closed = true;
			writeClose(status, detail);
		},
	};
}
