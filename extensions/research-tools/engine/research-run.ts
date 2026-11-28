// `/derinarastir` ve `/literatur` için kalıcı koşu bağlama ve motor yönergesi.
//
// Ham slash metni burada temiz bir slash'a dönüştürülür; koşu bağlamı
// oturuma yazılır ve `before_agent_start` sistem istemine motor yönergesini ekler.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
	LITERATUR_MODES,
	ResearchError,
	createRun,
	foldTurkish,
	readRun,
	resumeRun,
} from "../../../scripts/lib/research/index.mjs";
import { clearSessionResearchBinding, getSessionResearchBinding, setSessionResearchBinding } from "./research-session-state.js";

const RUN_COMMANDS = new Set(["derinarastir", "literatur"]);
const WEB_ENABLED_COMMANDS = new Set(["arastir", "scrape", "derinarastir", "literatur", "ozetle", "karsilastir", "denetle", "incele", "tarif", "taslak"]);
const CUSTOM_ENTRY = "katip:research-run";

export interface SeedInventoryInfo {
	path: string;
	kind: "inventory" | "scrape";
	recordCount: number;
}

export interface ResearchRunBinding {
	slug: string;
	runId?: string;
	workflow: "derinarastir" | "literatur";
	mode: string | null;
	attempt: number;
	stage: string;
	next: string;
	statePath: string;
	seedInventory?: SeedInventoryInfo | null;
}

export interface ParsedResearchCommand {
	command: "derinarastir" | "literatur";
	resumeSlug: string | null;
	mode: string | null;
	topic: string;
}

function normalizeLiteraturMode(raw: string): string | null {
	const folded = foldTurkish(raw.normalize("NFC").trim());
	return LITERATUR_MODES.includes(folded) ? folded : null;
}

function parseKipToken(token: string): string | null {
	const colonIdx = token.indexOf(":");
	if (colonIdx <= 0) return null;
	if (foldTurkish(token.slice(0, colonIdx).normalize("NFC")) !== "kip") return null;
	return normalizeLiteraturMode(token.slice(colonIdx + 1));
}

/** Ham slash metnini ayrıştırır; araştırma komutu değilse null. */
export function parseResearchCommand(text: string): ParsedResearchCommand | null {
	const trimmed = text.trim();
	if (!trimmed.startsWith("/")) return null;
	const tokens = trimmed.slice(1).split(/\s+/u).filter(Boolean);
	const command = tokens.shift();
	if (!command || !RUN_COMMANDS.has(command)) return null;
	const workflow = command === "literatur" ? "literatur" : "derinarastir";
	let resumeSlug: string | null = null;
	let mode: string | null = null;
	const rest: string[] = [];
	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index]!;
		if (token === "--devam") {
			resumeSlug = tokens[index + 1] ?? "";
			index += 1;
			continue;
		}
		rest.push(token);
	}
	if (workflow === "literatur" && rest.length > 0) {
		const remaining: string[] = [];
		for (const token of rest) {
			const kipMode: string | null = mode === null ? parseKipToken(token) : null;
			if (kipMode !== null) {
				mode = kipMode;
				continue;
			}
			remaining.push(token);
		}
		if (mode === null && remaining.length > 0) {
			const bareMode = normalizeLiteraturMode(remaining[0]!);
			if (bareMode !== null) {
				mode = bareMode;
				remaining.shift();
			}
		}
		return { command: workflow, resumeSlug, mode, topic: remaining.join(" ").trim() };
	}
	return { command: workflow, resumeSlug, mode, topic: rest.join(" ").trim() };
}

export function buildCleanPrompt(parsed: ParsedResearchCommand): string {
	const parts = [`/${parsed.command}`];
	if (parsed.mode) parts.push(parsed.mode);
	if (parsed.topic) parts.push(parsed.topic);
	return parts.join(" ");
}

/** Aynı slug için önceki `/arastir` envanteri veya `/scrape` CSL-JSON çıktısı varsa saptar. */
export function detectSeedInventory(cwd: string, slug: string): SeedInventoryInfo | null {
	const candidates: Array<{ rel: string; kind: "inventory" | "scrape" }> = [
		{ rel: `outputs/.drafts/${slug}-inventory.json`, kind: "inventory" },
		{ rel: `outputs/${slug}-scrape.json`, kind: "scrape" },
	];
	for (const candidate of candidates) {
		const abs = resolve(cwd, candidate.rel);
		if (!existsSync(abs)) continue;
		try {
			const parsed = JSON.parse(readFileSync(abs, "utf8")) as unknown;
			const records =
				candidate.kind === "inventory"
					? (parsed && typeof parsed === "object" && !Array.isArray(parsed) && Array.isArray((parsed as { records?: unknown[] }).records)
						? (parsed as { records: unknown[] }).records
						: null)
					: (Array.isArray(parsed) ? parsed : null);
			if (records && records.length > 0) {
				return { path: candidate.rel, kind: candidate.kind, recordCount: records.length };
			}
		} catch {
			// Bozuk veya yarım tohum dosyası yoksayılır.
		}
	}
	return null;
}

/** Motorun koşu yönergesi: aşama kapıları, artefakt yolları ve commit sözleşmesi. */
export function buildResearchDirective(
	binding: ResearchRunBinding,
	options?: { cwd?: string; seedInventory?: SeedInventoryInfo | null },
): string {
	const seed =
		options?.seedInventory !== undefined
			? options.seedInventory
			: (binding.seedInventory ?? (options?.cwd ? detectSeedInventory(options.cwd, binding.slug) : null));
	const lines = [
		"## KATIP araştırma motoru bağlamı",
		"",
		`- Koşu (slug): ${binding.slug}`,
		`- İş akışı: ${binding.workflow}${binding.mode ? ` (${binding.mode})` : ""}`,
		`- Aşama: ${binding.next} · attempt: ${binding.attempt}`,
		`- Durum dosyası: ${binding.statePath}`,
		...(seed
			? [
				`- Tohum envanter tespit edildi: \`${seed.path}\` (${seed.recordCount} kayıt) — \`katip_kimlik_uzlastir\` / keşif adımında mevcut kayıtları devralabilirsin.`,
			]
			: []),
		"",
		"İlk araç çağrıların `web_enable({})` ve `subagents_enable({})` olsun (araç listende zaten varsa atla). Bu araçlar açılmadan plan/araştırma adımına geçme; açılamıyorsa engeli yaz.",
		"Aşama sırası: plan → evidence → draft → verify → review → publish. Her aşama, commit edilmeden sonrakine geçilmez.",
		"",
		`Aşamaya başlamadan önce gate'i \`katip_arastirma\` (\`islem: "asama_once"\`) ile veya **bash** üzerinden \`katip arastirma asama ${binding.slug} <asama> ${binding.attempt} once\` ile çağır. Dönen JSON \`action: "skip"\` ise model çağrısı yapmadan sonraki aşamaya geç; \`action: "blocked"\` ise dur ve gerekçeyi bildir.`,
		`Aşama çıktısını \`outputs/.drafts/${binding.slug}-<asama>-a${binding.attempt}.proposed.json\` dosyasına yaz (schemaVersion: 1, stage, attempt zorunlu) ve \`katip_arastirma\` (\`islem: "asama_kaydet"\`) veya \`katip arastirma asama ... kaydet\` ile commit et.`,
		"",
		"Deterministik araç zinciri: keşif için `katip_kesif_yurut` (veya paralel alt-ajanlar), kimlik/erişim/bütünlük uzlaştırması için `katip_kimlik_uzlastir`, taslak üretimi için `katip_arastirma(islem: \"rapor_uret\")`, doğrulama için `kanit_paketi_kur` → `rapor_uret(autoRevalidate: true)` → `inceleme_kaydet` kullanılır. Motor hükmü yalnız kayıt/pasaj/kapsam denetimidir; bilimsel doğruluk sertifikası değildir.",
		"Doğrulama commit'i `{ candidateDigest: <draft commit hash>, markdown: \"<atıflı tam belge>\" }` veya `markdown: \"outputs/.drafts/<slug>-cited.md\"` alanlarını taşımalıdır. Review commit'i `{ candidateDigest, findings: [{ id, severity: FATAL|MAJOR|MINOR, reason }] }` taşır; FATAL varken yayın yapılmaz. FATAL sonrası `katip_arastirma(islem: \"revize\")` veya `katip arastirma revize <slug> <review-digest> \"<gerekçe>\"` ile yeni attempt açılır.",
		"Canonical state dosyasını ve yayın hedeflerini doğrudan düzenlemeyin; tüm canonical yazımlar motor komutlarından geçer.",
	];
	if (binding.workflow === "derinarastir") {
		lines.push(
			"",
			"### Derin araştırma eşikleri",
			"",
			"- En az 3 arama turu (keşif, hedefli alt soru, çelişki/doğrulama); sorgular ve sonuç sayıları plana yazılır.",
			"- En az 4 `researcher` alt-ajanı; konu gerçekten darsa 2 alt-ajan ve gerekçesi planda kabul edilir.",
			"- Her alt soru için en az 4 bağımsız kaynak, toplamda en az 15 doğrulanmış kaynak ve en az 5 açık erişimli tam metin.",
			"- Kanıt matrisi zorunlu: alt soru | kaynak | pasaj/konum | iddia | güven | çelişki.",
			`- Verify commit'inin \`markdown\` alanı TAM atıflı belgedir; kısa kanıt doğrulama notu \`outputs/.drafts/${binding.slug}-evidence-verification.md\`, inceleme raporu \`outputs/.drafts/${binding.slug}-verification.md\` dosyasına ayrı yazılır. Motor, aday dosyası yoksa ve markdown draft'ın en az %60'ı değilse yayını \`E_PUBLISH_INPUT\` ile reddeder.`,
			"- Kaynak kanalı taraması zorunlu: koşu genelinde en az 5 konu kanalı ve toplamda en az 8 farklı kanal (+ `web_search`) denenir; DOAJ, CORE, TR Dizin, YÖK Tez, DergiPark ve ULAKBİM Harman (`harman`) taranır (EN + 2 Türkçe sorgu varyantı). Kanal kapsamı tablosu (`kanal | sorgu | durum | dönen | kullanılan`) olmayan çıktı kabul edilmez.",
			"- **Tek kimlik/erişim sahibi:** paralel keşiften sonra tek bir `researcher` görevini `gorev=kimlik-erisim-uzlastir` etiketiyle çalıştırıp `katip_kimlik_uzlastir({ slug, extraRecords })` ile tüm DOI/arXiv/SciDB/Unpaywall/Integrity çözümünü tek deterministik çağrıda tamamla. Evidence commit'i yalnız bu görev `status:\"ready\"` döndürdükten sonra çalışır.",
			"- **Downstream devir:** draft, verify ve review görevleri `outputs/.plans/<slug>.state.json` içindeki `artifacts.evidence` yolundaki commit edilmiş evidence dosyasını okuyup `markdown` alanını kaynak malzeme olarak kullanır.",
			"- Evidence commit'i `channelCoverage` dizisi taşır; commit'ten önce `katip_arastirma({\"islem\":\"kanal_durum\",\"slug\":\"<slug>\"})` ile gerçek makbuzları denetle.",
			"- Kaynaklar listesindeki her URL `kanit_paketi_kur` çağrısından önce `fetch_content` ile yeniden getirilir; erişilemeyen kaynak `unverified` işaretlenir.",
			`- Teslim \`katip_arastirma(islem: "teslim")\` veya \`katip arastirma teslim ${binding.slug}\` ile yapılır; final dosyalar elle kopyalanmaz.`,
		);
	}
	return lines.join("\n");
}

const STATE_PATH_PATTERN = /^outputs\/\.plans\/[a-z0-9][a-z0-9-]*\.state\.json$/u;
const ENGINE_PATH_PATTERN = /^outputs\/\.drafts\/[a-z0-9][a-z0-9-]*-engine\//u;
const CHANNEL_LEDGER_PATTERN = /^outputs\/\.drafts\/channel-ledger\.jsonl$/u;

function toWorkspaceRelative(cwd: string, target: string): string | undefined {
	const absolute = isAbsolute(target) ? target : resolve(cwd, target);
	const rel = relative(cwd, absolute);
	if (rel.startsWith("..") || isAbsolute(rel)) return undefined;
	return rel.split("\\").join("/");
}

function publishedTargetSlug(cwd: string, relativePath: string): string | undefined {
	const verification = /^outputs\/([a-z0-9][a-z0-9-]*)-verification\.md$/u.exec(relativePath);
	if (verification) return verification[1];
	const provenance = /^outputs\/([a-z0-9][a-z0-9-]*)\.provenance\.md$/u.exec(relativePath);
	if (provenance) return provenance[1];
	const final = /^outputs\/([a-z0-9][a-z0-9-]*)\.md$/u.exec(relativePath);
	return final ? final[1] : undefined;
}

/**
 * Motorun canonical dosyalarına doğrudan write/edit yapılmasını engeller.
 * Bu bir işletim sistemi sandbox'ı değildir; kabuk komutlarına karşı güvenlik
 * iddiası taşımaz.
 */
export function isBlockedCanonicalWrite(cwd: string, target: string): { blocked: true; reason: string } | { blocked: false } {
	const relativePath = toWorkspaceRelative(cwd, target);
	if (!relativePath) return { blocked: false };
	// Windows yolları büyük/küçük harf duyarsızdır; koruma desenleri de öyle olmalı.
	const normalized = process.platform === "win32" ? relativePath.toLowerCase() : relativePath;
	if (STATE_PATH_PATTERN.test(normalized)) {
		return { blocked: true, reason: "Canonical koşu durumu doğrudan düzenlenemez; motor komutlarını kullanın." };
	}
	if (ENGINE_PATH_PATTERN.test(normalized)) {
		return { blocked: true, reason: "Motor commit/artefakt dizini doğrudan düzenlenemez; aşama önerisini .drafts altında yazıp `katip arastirma asama ... kaydet` kullanın." };
	}
	if (CHANNEL_LEDGER_PATTERN.test(normalized)) {
		return { blocked: true, reason: "Kanal makbuz defteri doğrudan düzenlenemez; makbuzlar yalnız gerçek araç çağrılarıyla yazılır." };
	}
	const slug = publishedTargetSlug(cwd, normalized);
	if (slug) {
		const statePath = resolve(cwd, "outputs", ".plans", `${slug}.state.json`);
		if (existsSync(statePath)) {
			try {
				const state = JSON.parse(readFileSync(statePath, "utf8"));
				if (state?.pendingPublication || state?.published) {
					return { blocked: true, reason: `"${slug}" için yayın protokolü etkin; final dosyalar yalnız \`katip arastirma teslim ${slug}\` ile yazılır.` };
				}
			} catch {
				// Bozuk state yazmayı engellemez; motor kendi hatasını bildirir.
			}
		}
	}
	return { blocked: false };
}

interface ToolActivationRuntime {
	getAllTools?: () => { name: string }[];
	getActiveTools?: () => string[];
	setActiveTools?: (names: string[]) => void;
}

/** Dinamik web araçlarını derin araştırma oturumunda ilk istekten etkinleştirir. */
function enableWebTools(pi: ExtensionAPI): void {
	const runtime = pi as unknown as ToolActivationRuntime;
	if (!runtime.getAllTools || !runtime.getActiveTools || !runtime.setActiveTools) return;
	const available = new Set(runtime.getAllTools().map((tool) => tool.name));
	const active = new Set(runtime.getActiveTools());
	for (const name of ["web_search", "fetch_content", "source_check", "get_search_content"]) {
		if (available.has(name)) active.add(name);
	}
	runtime.setActiveTools([...active]);
}

function sessionKey(ctx: { sessionManager?: { getSessionId?: () => string } }): string {
	try {
		const id = ctx.sessionManager?.getSessionId?.();
		return typeof id === "string" && id.length > 0 ? id : "default";
	} catch {
		return "default";
	}
}

export function registerResearchRun(pi: ExtensionAPI): void {
	const bindings = new Map<string, ResearchRunBinding>();

	const resolveBinding = (
		parsed: ParsedResearchCommand,
		cwd: string,
	): { ok: true; binding: ResearchRunBinding } | { ok: false; error: string } => {
		try {
			if (parsed.resumeSlug !== null) {
				if (!/^[a-z0-9][a-z0-9-]{0,79}$/u.test(parsed.resumeSlug)) {
					return { ok: false, error: `Geçersiz çalışma adı: ${parsed.resumeSlug || "(boş)"}` };
				}
				if (parsed.topic.length > 0) {
					return { ok: false, error: "--devam ile yeni konu verilemez; konu kayıtlı koşudan gelir." };
				}
				const context = resumeRun({ workspace: cwd, slug: parsed.resumeSlug });
				return { ok: true, binding: toBinding(context.state) };
			}
			if (parsed.topic.length === 0) {
				return { ok: false, error: "Araştırma konusu boş olamaz." };
			}
			const state = createRun({ workspace: cwd, workflow: parsed.command, mode: parsed.mode, topic: parsed.topic });
			return { ok: true, binding: toBinding(state) };
		} catch (error) {
			if (error instanceof ResearchError) return { ok: false, error: `${error.code}: ${error.message}` };
			return { ok: false, error: error instanceof Error ? error.message : String(error) };
		}
	};

	pi.on("input", (event, ctx) => {
		const parsed = parseResearchCommand(event.text);
		if (!parsed) {
			const trimmed = event.text.trim();
			if (trimmed.startsWith("/")) {
				const cmd = trimmed.slice(1).split(/\s+/u)[0] ?? "";
				if (WEB_ENABLED_COMMANDS.has(cmd)) enableWebTools(pi);
				if (cmd === "arastir") {
					setSessionResearchBinding(ctx.cwd, {
						slug: "__arastir__",
						runId: randomUUID(),
						workflow: "arastir",
					});
				}
			}
			return { action: "continue" };
		}
		const resolved = resolveBinding(parsed, ctx.cwd);
		if (!resolved.ok) {
			ctx.ui.notify(resolved.error, "error");
			return { action: "handled" };
		}
		bindings.set(sessionKey(ctx), resolved.binding);
		if (resolved.binding.runId) {
			setSessionResearchBinding(ctx.cwd, {
				slug: resolved.binding.slug,
				runId: resolved.binding.runId,
				workflow: resolved.binding.workflow,
			});
		}
		try {
			pi.appendEntry(CUSTOM_ENTRY, resolved.binding);
		} catch {
			// Oturuma yazılamazsa bellek içi bağ kalır.
		}
		return { action: "transform", text: buildCleanPrompt(parsed) };
	});

	const restoreFromSession = (ctx: { cwd: string; sessionManager?: { getSessionId?: () => string; getEntries?: () => unknown[]; getBranch?: () => unknown[] } }) => {
		const key = sessionKey(ctx);
		const entries = ctx.sessionManager?.getBranch?.() ?? ctx.sessionManager?.getEntries?.() ?? [];
		for (let i = entries.length - 1; i >= 0; i -= 1) {
			const entry = entries[i] as { type?: string; customType?: string; data?: ResearchRunBinding } | undefined;
			if (entry?.type !== "custom" || entry.customType !== CUSTOM_ENTRY || !entry.data?.slug) continue;
			try {
				const fresh = readRun(ctx.cwd, entry.data.slug);
				const binding = toBinding(fresh);
				bindings.set(key, binding);
				if (binding.runId) {
					setSessionResearchBinding(ctx.cwd, {
						slug: binding.slug,
						runId: binding.runId,
						workflow: binding.workflow,
					});
				}
			} catch {
				// Eski/silinmiş koşuysa yoksay.
			}
			break;
		}
	};

	pi.on("session_start", (_event, ctx) => {
		restoreFromSession(ctx as never);
	});

	pi.on("session_tree", (_event, ctx) => {
		restoreFromSession(ctx as never);
	});

	pi.on("before_agent_start", (event, ctx) => {
		const key = sessionKey(ctx);
		let binding = bindings.get(key);
		if (!binding) {
			const candidate = event.messageType === "user" ? event.prompt : "";
			const parsed = candidate ? parseResearchCommand(candidate) : null;
			if (!parsed) {
				const trimmed = candidate.trim();
				if (trimmed.startsWith("/")) {
					const cmd = trimmed.slice(1).split(/\s+/u)[0] ?? "";
					if (WEB_ENABLED_COMMANDS.has(cmd)) enableWebTools(pi);
					if (cmd === "arastir" && getSessionResearchBinding(ctx.cwd)?.workflow !== "arastir") {
						setSessionResearchBinding(ctx.cwd, { slug: "__arastir__", runId: randomUUID(), workflow: "arastir" });
					}
				} else if (trimmed.startsWith("Şu konu için hızlı kaynak taraması yap:")) {
					enableWebTools(pi);
					if (getSessionResearchBinding(ctx.cwd)?.workflow !== "arastir") {
						setSessionResearchBinding(ctx.cwd, { slug: "__arastir__", runId: randomUUID(), workflow: "arastir" });
					}
				}
				return;
			}
			const resolved = resolveBinding(parsed, ctx.cwd);
			if (!resolved.ok) return;
			binding = resolved.binding;
			bindings.set(key, binding);
			try {
				pi.appendEntry(CUSTOM_ENTRY, binding);
			} catch {
				// Oturuma yazılamazsa bellek içi bağ kalır.
			}
		}
		if (binding.runId) {
			setSessionResearchBinding(ctx.cwd, {
				slug: binding.slug,
				runId: binding.runId,
				workflow: binding.workflow,
			});
		}
		enableWebTools(pi);
		const sections = event.systemPromptOptions.sections;
		if (sections && typeof sections === "object") {
			const seedInventory = detectSeedInventory(ctx.cwd, binding.slug);
			sections.katip_research = buildResearchDirective(binding, { seedInventory });
		}
	});

	pi.on("tool_call", (event, ctx) => {
		if (event.toolName !== "write" && event.toolName !== "edit") return undefined;
		const input = event.input;
		const target = typeof input === "object" && input !== null && "path" in input && typeof input.path === "string" ? input.path : undefined;
		if (!target) return undefined;
		const check = isBlockedCanonicalWrite(ctx.cwd, target);
		return check.blocked ? { block: true, reason: check.reason } : undefined;
	});

	pi.on("session_shutdown", (_event, ctx) => {
		bindings.clear();
		clearSessionResearchBinding((ctx as { cwd?: string } | undefined)?.cwd);
	});
}

function toBinding(state: { slug: string; runId?: string; workflow: string; mode: string | null; activeAttempt: number; stage: string; next: string }): ResearchRunBinding {
	return {
		slug: state.slug,
		...(typeof state.runId === "string" && state.runId ? { runId: state.runId } : {}),
		workflow: state.workflow === "literatur" ? "literatur" : "derinarastir",
		mode: state.mode,
		attempt: state.activeAttempt,
		stage: state.stage,
		next: state.next,
		statePath: `outputs/.plans/${state.slug}.state.json`,
	};
}
