// `/derinarastir` ve `/literatur` için kalıcı koşu bağlama ve motor yönergesi.
//
// Ham slash metni burada temiz bir slash'a dönüştürülür; koşu bağlamı
// oturuma yazılır ve `before_agent_start` sistem istemine motor yönergesini ekler.
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { foldTurkish } from "../../../scripts/lib/research/identity.mjs";
import {
	LITERATUR_MODES,
	createRun,
	normalizeLiteraturMode as normalizeCanonicalLiteraturMode,
	readRun,
	resumeRun,
} from "../../../scripts/lib/research/store.mjs";
import { ResearchError } from "../../../scripts/lib/research/workspace.mjs";
import { detectSeedInventory, type SeedInventoryInfo } from "./discovery-seed.js";
import { clearSessionResearchBinding, getSessionResearchBinding, setSessionResearchBinding } from "./research-session-state.js";

export { detectSeedInventory, type SeedInventoryInfo } from "./discovery-seed.js";

const RUN_COMMANDS = new Set(["derinarastir", "literatur"]);
const ARASTIR_PROMPT_PREFIX = "Şu konu için hızlı kaynak taraması";
const COMMAND_TOOL_CAPABILITIES: Readonly<Record<string, { web?: boolean; subagent?: boolean }>> = {
	arastir: { web: true },
	scrape: { web: true },
	derinarastir: { web: true, subagent: true },
	literatur: { web: true, subagent: true },
	oneri: { web: true, subagent: true },
	tekrarla: { web: true, subagent: true },
	tez: { web: true, subagent: true },
	ozetle: { web: true, subagent: true },
	karsilastir: { web: true, subagent: true },
	denetle: { web: true, subagent: true },
	incele: { web: true, subagent: true },
	tarif: { web: true, subagent: true },
	taslak: { web: true, subagent: true },
};
const CUSTOM_ENTRY = "katip:research-run";

export interface ResearchRunBinding {
	slug: string;
	parentSlug?: string;
	seedSlug?: string;
	runId?: string;
	workflow: "derinarastir" | "literatur";
	mode: string | null;
	topic?: string;
	attempt: number;
	stage: string;
	next: string;
	statePath: string;
	seedInventory?: SeedInventoryInfo | null;
}

export interface ParsedResearchCommand {
	command: "derinarastir" | "literatur";
	resumeSlug: string | null;
	seedSlug?: string | null;
	mode: string | null;
	invalidMode?: string | null;
	topic: string;
}

function normalizeLiteraturMode(raw: string): string | null {
	return normalizeCanonicalLiteraturMode(raw);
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
	let seedSlug: string | null = null;
	let mode: string | null = null;
	const rest: string[] = [];
	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index]!;
		if (token === "--devam") {
			resumeSlug = tokens[index + 1] ?? "";
			index += 1;
			continue;
		}
		if (token === "--tohum") {
			seedSlug = tokens[index + 1] ?? "";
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
		return {
			command: workflow,
			resumeSlug,
			...(seedSlug !== null ? { seedSlug } : {}),
			mode,
			topic: remaining.join(" ").trim(),
		};
	}
	return { command: workflow, resumeSlug, ...(seedSlug !== null ? { seedSlug } : {}), mode, topic: rest.join(" ").trim() };
}

export function buildCleanPrompt(parsed: ParsedResearchCommand, binding?: Pick<ResearchRunBinding, "mode" | "topic">): string {
	const parts = [`/${parsed.command}`];
	const effectiveMode = parsed.mode ?? binding?.mode ?? null;
	const effectiveTopic = parsed.topic || binding?.topic || "";
	if (effectiveMode) parts.push(effectiveMode);
	if (effectiveTopic) parts.push(effectiveTopic);
	return parts.join(" ");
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
		"Aşama sırası: plan → evidence → draft → verify → review → publish. Her aşama, commit edilmeden sonrakine geçilmez; ara aşamalar atlanamaz.",
		"",
		"Tüm motor işlemleri için **bash CLI yerine doğrudan `katip_arastirma` aracını** kullan: `asama_once`, `asama_kaydet`, `kaynak_hazirla`, `kanit_paketi_kur`, `rapor_uret`, `inceleme_kaydet`, `revize`, `teslim`.",
		`Aşama önerisi yolu: \`outputs/.drafts/${binding.slug}-<asama>-a${binding.attempt}.proposed.json\` (schemaVersion: 1, stage, attempt zorunlu). Aşamaya başlamadan önce \`katip_arastirma(islem: "asama_once", slug: "${binding.slug}", stage: "<asama>")\` çağır (\`action: "skip"\` ise sonraki aşamaya geç, \`"blocked"\` ise dur); çıktıyı \`katip_arastirma(islem: "asama_kaydet", slug: "${binding.slug}", stage: "<asama>")\` ile commit et.`,
		"",
		"Deterministik araç zinciri: ilk geniş keşif için ana ajanın tek `katip_kesif_yurut` çağrısı (aynı koşunun bitmiş keşfini tekrar çalışma, envanter ve queryLog kaydını hedefli alt görevlere devret), kimlik/erişim/bütünlük uzlaştırması için `katip_kimlik_uzlastir`, rapor/taslak üretimi için `katip_arastirma(islem: \"rapor_uret\")`, kanıt doğrulaması için `kaynak_hazirla` → `kanit_paketi_kur` → `rapor_uret(autoRevalidate: true)`, inceleme için `inceleme_kaydet`, revizyon için `revize`, yayın için `teslim` kullanılır. Motor hükmü yalnız kayıt/pasaj/kapsam denetimidir; bilimsel doğruluk sertifikası değildir.",
		"Canonical state dosyasını ve yayın hedeflerini doğrudan düzenlemeyin; tüm canonical yazımlar `katip_arastirma` motor aracından geçer.",
	];
	if (binding.workflow === "literatur") {
		lines.push(
			"",
			"### Literatür sentez ve rapor sözleşmesi",
			"",
			`- **Zorunlu yapılandırılmış sentez (\`rapor_uret\`):** \`/literatur\` koşusunda serbest Markdown yayınlanmaz; \`draft\` ve \`verify\` aşamaları yapılandırılmış \`{ synthesis }\` gerektirir. Taslağı \`katip_arastirma(islem: "rapor_uret", slug: "${binding.slug}", synthesis: {...})\` ile üret — bu çağrı \`outputs/.drafts/${binding.slug}-draft-a${binding.attempt}.proposed.json\` önerisini \`{ synthesis }\` ile otomatik yazar. \`kanit_paketi_kur\` sonrasında \`katip_arastirma(islem: "rapor_uret", slug: "${binding.slug}", synthesis: {...}, validatedBundlePath: "<.claims.validated.json>", autoRevalidate: true)\` çağrısı atıflı belgeyi üretir, kanıt paketini yeniden doğrular ve \`outputs/.drafts/${binding.slug}-verify-a${binding.attempt}.proposed.json\` önerisini \`{ synthesis }\` ile otomatik yazar.`,
			"- **İddia ve bağlam blokları:** `block.kind: \"claim\"` yalnız `kanit_paketi_kur` ile kayıtlı `claimIds` taşırken kullanılabilir (boş veya kayıtsız `claimIds` reddedilir); bağlamsal anlatım, yöntem özeti ve kapsam/veri tabloları için `kind: \"context\"`, sınırlamalar için `kind: \"limitation\"` kullan.",
			"- **Atıf belirteçleri ve kaynakça kapsamı:** Metin içi atıflarda envanter kayıt kimliklerini `[@R30]` veya `[@R30; @R12]` biçiminde yaz ve `synthesis` içine `includedRecordIds` (ve/veya `citedRecordIds`) dizisini ekle. Motor `[@R30]` belirteçlerini `## Kaynakça` ile birebir hizalı `[1]`, `[2]` numaralarına çevirir ve kaynakçayı yalnız dahil edilen/atıf yapılan çalışmalarla sınırlar.",
			"- **Motorun otomatik ürettiği başlıklar (sections içinde YİNELEME):** `## Yönetici Özeti`, `## Görüş Birliği ve Çelişkiler`, `## Kanıt Boşlukları`, `## Hangi Yeni Kanıt Yanıtı Değiştirir?`, `## Açık Sorular`, `## Kanıt durumu`, `## Çelişkili kanıt`, `## Kapsam ve erişim sınırlamaları`, `## PRISMA akışı`, `## Kapsam Tablosu`, `## Kimlik ve Erişim Günlüğü`, `## Kaynakça`, `## Program kontrolü`. Bu bölümler için `sections[].title` açma; ilgili üst düzey `synthesis` alanlarını (`executiveSummary`, `consensusAndConflicts`, `evidenceGaps`, `whatWouldChangeAnswer`, `openQuestions`) doldur.",
			`- **İnceleme, revizyon ve teslim:** İncelemeyi \`katip_arastirma(islem: "inceleme_kaydet", slug: "${binding.slug}", review: {...})\` ile kaydet (\`strengths\`/\`questions\`/\`revisionPlan\` isteğe bağlıdır, varsayılan \`[]\`) ve \`asama_kaydet(stage: "review")\` ile commit et. FATAL varken yayın yapılmaz; düzeltme için \`katip_arastirma(islem: "revize", slug: "${binding.slug}", reason: "...")\` ile yeni attempt aç, son yayını \`katip_arastirma(islem: "teslim", slug: "${binding.slug}")\` ile tamamla.`,
		);
	} else if (binding.workflow === "derinarastir") {
		lines.push(
			"",
			"### Derin araştırma eşikleri",
			"",
			`- Aşama kapısı ve commit (birincil yol \`katip_arastirma(islem: "asama_once"|"asama_kaydet")\`; kabuk eşdeğeri \`katip arastirma asama ${binding.slug} <asama> ${binding.attempt} once\` / \`kaydet\`).`,
			"- En az 3 arama turu (keşif, hedefli alt soru, çelişki/doğrulama); sorgular ve sonuç sayıları plana yazılır.",
			"- En az 4 `researcher` alt-ajanı; konu gerçekten darsa 2 alt-ajan ve gerekçesi planda kabul edilir.",
			"- Her alt soru için en az 4 bağımsız kaynak, toplamda en az 15 doğrulanmış kaynak ve en az 5 açık erişimli tam metin.",
			"- Kanıt matrisi zorunlu: alt soru | kaynak | pasaj/konum | iddia | güven | çelişki.",
			`- Doğrulama commit'i \`{ candidateDigest: <draft commit hash>, markdown: "outputs/.drafts/${binding.slug}-cited.md" }\` (veya tam atıflı belge metni) taşır; kısa kanıt doğrulama notu \`outputs/.drafts/${binding.slug}-evidence-verification.md\`, inceleme raporu \`outputs/.drafts/${binding.slug}-verification.md\` dosyasına ayrı yazılır. Motor, aday dosyası yoksa ve markdown draft'ın en az %60'ı değilse yayını \`E_PUBLISH_INPUT\` ile reddeder.`,
			"- Review commit'i `{ candidateDigest, findings: [{ id, severity: FATAL|MAJOR|MINOR, reason }] }` taşır (`inceleme_kaydet` ile üretilir); FATAL varken yayın yapılmaz. FATAL sonrası `katip_arastirma(islem: \"revize\")` ile yeni attempt açılır.",
			"- Kaynak kanalı taraması zorunlu: koşu genelinde en az 5 konu kanalı ve toplamda en az 8 farklı kanal (+ `web_search`) denenir; DOAJ, CORE, TR Dizin, YÖK Tez, DergiPark ve ULAKBİM Harman (`harman`) taranır (EN + 2 Türkçe sorgu varyantı). Kanal kapsamı tablosu (`kanal | sorgu | durum | dönen | kullanılan`) olmayan çıktı kabul edilmez.",
			"- **Tek kimlik/erişim sahibi:** paralel keşiften sonra tek bir `researcher` görevini `gorev=kimlik-erisim-uzlastir` etiketiyle çalıştırıp `katip_kimlik_uzlastir({ slug, extraRecords })` ile tüm DOI/arXiv/SciDB/Unpaywall/Integrity çözümünü tek deterministik çağrıda tamamla. Evidence commit'i yalnız bu görev `status:\"ready\"` döndürdükten sonra çalışır.",
			"- **Downstream devir:** draft, verify ve review görevleri `outputs/.plans/<slug>.state.json` içindeki `artifacts.evidence` yolundaki commit edilmiş evidence dosyasını okuyup `markdown` alanını kaynak malzeme olarak kullanır.",
			"- Evidence commit'i `channelCoverage` dizisi taşır; commit'ten önce `katip_arastirma({\"islem\":\"kanal_durum\",\"slug\":\"<slug>\"})` ile gerçek makbuzları denetle.",
			"- Kaynaklar listesindeki her URL `kanit_paketi_kur` çağrısından önce `fetch_content` ile yeniden getirilir; erişilemeyen kaynak `unverified` işaretlenir.",
			`- Teslim \`katip_arastirma(islem: "teslim", slug: "${binding.slug}")\` ile yapılır; final dosyalar elle kopyalanmaz.`,
		);
	}
	return lines.join("\n");
}

const STATE_PATH_PATTERN = /^outputs\/\.plans\/[a-z0-9][a-z0-9-]*\.state\.json$/u;
const ENGINE_PATH_PATTERN = /^outputs\/\.drafts\/[a-z0-9][a-z0-9-]*-engine(?:\/|$)/u;
const CHANNEL_LEDGER_PATTERN = /^outputs\/\.drafts\/channel-ledger\.jsonl$/u;

function toWorkspaceRelative(cwd: string, target: string): string | undefined {
	const absolute = isAbsolute(target) ? target : resolve(cwd, target);
	const rel = relative(cwd, absolute);
	if (rel.startsWith("..") || isAbsolute(rel)) return undefined;
	return rel.split("\\").join("/");
}

function canonicalWorkspaceRelative(cwd: string, target: string): string | undefined {
	if (!existsSync(cwd)) return undefined;
	try {
		const realRoot = realpathSync.native(cwd);
		let probe = isAbsolute(target) ? resolve(target) : resolve(cwd, target);
		for (let hops = 0; hops < 8; hops += 1) {
			if (existsSync(probe)) {
				return toWorkspaceRelative(realRoot, realpathSync.native(probe));
			}
			let stat: ReturnType<typeof lstatSync> | null = null;
			try {
				stat = lstatSync(probe);
			} catch {
				stat = null;
			}
			if (stat?.isSymbolicLink()) {
				const linkTarget = readlinkSync(probe);
				probe = isAbsolute(linkTarget) ? resolve(linkTarget) : resolve(dirname(probe), linkTarget);
				continue;
			}
			let current = dirname(probe);
			while (!existsSync(current)) {
				const parent = dirname(current);
				if (parent === current) return undefined;
				current = parent;
			}
			const canonical = resolve(realpathSync.native(current), relative(current, probe));
			return toWorkspaceRelative(realRoot, canonical);
		}
		return undefined;
	} catch {
		return undefined;
	}
}

function publishedTargetSlug(cwd: string, relativePath: string): string | undefined {
	const verification = /^outputs\/([a-z0-9][a-z0-9-]*)-verification\.md$/u.exec(relativePath);
	if (verification) return verification[1];
	const provenance = /^outputs\/([a-z0-9][a-z0-9-]*)\.provenance\.md$/u.exec(relativePath);
	if (provenance) return provenance[1];
	const final = /^outputs\/([a-z0-9][a-z0-9-]*)\.md$/u.exec(relativePath);
	return final ? final[1] : undefined;
}

function checkCanonicalRelativePath(cwd: string, relativePath: string): { blocked: true; reason: string } | { blocked: false } {
	// Windows ve macOS varsayılan dosya sistemleri büyük/küçük harf duyarsızdır.
	const normalized = process.platform === "win32" || process.platform === "darwin" ? relativePath.toLowerCase() : relativePath;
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

/**
 * Motorun canonical dosyalarına doğrudan write/edit yapılmasını engeller.
 * Bu bir işletim sistemi sandbox'ı değildir; kabuk komutlarına karşı güvenlik
 * iddiası taşımaz.
 */
export function isBlockedCanonicalWrite(cwd: string, target: string): { blocked: true; reason: string } | { blocked: false } {
	const direct = toWorkspaceRelative(cwd, target);
	const canonical = canonicalWorkspaceRelative(cwd, target);
	const candidates = direct && canonical && canonical !== direct
		? [direct, canonical]
		: [direct ?? canonical].filter((value): value is string => Boolean(value));
	for (const relativePath of candidates) {
		const check = checkCanonicalRelativePath(cwd, relativePath);
		if (check.blocked) return check;
	}
	return { blocked: false };
}

interface ToolActivationRuntime {
	getAllTools?: () => { name: string }[];
	getActiveTools?: () => string[];
	setActiveTools?: (names: string[]) => void;
}

/** Dinamik web (ve araştırma koşusunda alt-ajan) araçlarını ilk istekten etkinleştirir. */
function enableResearchTools(pi: ExtensionAPI, options: { includeSubagent?: boolean } = {}): void {
	const runtime = pi as unknown as ToolActivationRuntime;
	if (!runtime.getAllTools || !runtime.getActiveTools || !runtime.setActiveTools) return;
	const available = new Set(runtime.getAllTools().map((tool) => tool.name));
	const active = new Set(runtime.getActiveTools());
	const toolNames = [
		"web_search",
		"fetch_content",
		"source_check",
		"get_search_content",
		...(options.includeSubagent ? ["subagent", "subagent_status"] : []),
	];
	for (const name of toolNames) {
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
			if (parsed.invalidMode) {
				return { ok: false, error: `E_MODE_INVALID: literatur kipi geçersiz: ${parsed.invalidMode}. Geçerli: ${LITERATUR_MODES.join(", ")}.` };
			}
			if (parsed.resumeSlug !== null) {
				if (!/^[a-z0-9][a-z0-9-]{0,79}$/u.test(parsed.resumeSlug)) {
					return { ok: false, error: `Geçersiz çalışma adı: ${parsed.resumeSlug || "(boş)"}` };
				}
				if (parsed.topic.length > 0) {
					return { ok: false, error: "--devam ile yeni konu verilemez; konu kayıtlı koşudan gelir." };
				}
				const context = resumeRun({ workspace: cwd, slug: parsed.resumeSlug });
				return { ok: true, binding: toBinding(context.state, parsed.seedSlug ?? undefined) };
			}
			if (parsed.topic.length === 0) {
				return { ok: false, error: "Araştırma konusu boş olamaz." };
			}
			const state = createRun({ workspace: cwd, workflow: parsed.command, mode: parsed.mode, topic: parsed.topic });
			return { ok: true, binding: toBinding(state, parsed.seedSlug ?? undefined) };
		} catch (error) {
			if (error instanceof ResearchError) return { ok: false, error: `${error.code}: ${error.message}` };
			return { ok: false, error: error instanceof Error ? error.message : String(error) };
		}
	};

	const activateCommandTools = (cmd: string) => {
		const caps = COMMAND_TOOL_CAPABILITIES[cmd];
		if (!caps) return;
		enableResearchTools(pi, { includeSubagent: Boolean(caps.subagent) });
	};

	pi.on("input", (event, ctx) => {
		const parsed = parseResearchCommand(event.text);
		if (!parsed) {
			const trimmed = event.text.trim();
			if (trimmed.startsWith("/")) {
				const cmd = (trimmed.slice(1).split(/\s+/u)[0] ?? "").toLowerCase();
				activateCommandTools(cmd);
				// /derinarastir ve /literatur dışındaki her slash komutu eski koşu bağını temizler.
				bindings.delete(sessionKey(ctx));
				if (cmd === "arastir") {
					setSessionResearchBinding(ctx.cwd, {
						slug: "__arastir__",
						runId: randomUUID(),
						workflow: "arastir",
					});
				} else {
					clearSessionResearchBinding(ctx.cwd);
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
		return { action: "transform", text: buildCleanPrompt(parsed, resolved.binding) };
	});

	const restoreFromSession = (ctx: { cwd: string; sessionManager?: { getSessionId?: () => string; getEntries?: () => unknown[]; getBranch?: () => unknown[] } }) => {
		const key = sessionKey(ctx);
		const entries = ctx.sessionManager?.getBranch?.() ?? ctx.sessionManager?.getEntries?.() ?? [];
		for (let i = entries.length - 1; i >= 0; i -= 1) {
			const entry = entries[i] as { type?: string; customType?: string; data?: ResearchRunBinding } | undefined;
			if (entry?.type !== "custom" || entry.customType !== CUSTOM_ENTRY || !entry.data?.slug) continue;
			try {
				const fresh = readRun(ctx.cwd, entry.data.slug);
				if (fresh.published || fresh.status === "completed" || fresh.stage === "done") {
					bindings.delete(key);
					clearSessionResearchBinding(ctx.cwd);
					break;
				}
				const binding = toBinding(fresh, entry.data.seedSlug);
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
		if (binding) {
			try {
				const live = readRun(ctx.cwd, binding.slug);
				if (live.published || live.status === "completed" || live.stage === "done") {
					bindings.delete(key);
					clearSessionResearchBinding(ctx.cwd);
					binding = undefined;
				} else {
					binding = toBinding(live, binding.seedSlug);
					bindings.set(key, binding);
				}
			} catch {
				// Koşu silindiyse bağı bırak.
				bindings.delete(key);
				clearSessionResearchBinding(ctx.cwd);
				binding = undefined;
			}
		}
		if (!binding) {
			const candidate = event.messageType === "user" ? event.prompt : "";
			const parsed = candidate ? parseResearchCommand(candidate) : null;
			if (!parsed) {
				const trimmed = candidate.trim();
				if (trimmed.startsWith("/")) {
					const cmd = (trimmed.slice(1).split(/\s+/u)[0] ?? "").toLowerCase();
					activateCommandTools(cmd);
					if (cmd === "arastir" && getSessionResearchBinding(ctx.cwd)?.workflow !== "arastir") {
						setSessionResearchBinding(ctx.cwd, { slug: "__arastir__", runId: randomUUID(), workflow: "arastir" });
					}
				} else if (trimmed.startsWith(ARASTIR_PROMPT_PREFIX)) {
					enableResearchTools(pi);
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
		enableResearchTools(pi, { includeSubagent: true });
		const sections = event.systemPromptOptions.sections;
		if (sections && typeof sections === "object") {
			const seedInventory = detectSeedInventory(ctx.cwd, binding.slug, {
				explicitSeedSlug: binding.seedSlug,
				parentSlug: binding.parentSlug,
			});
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

function toBinding(
	state: { slug: string; parentSlug?: string; runId?: string; workflow: string; mode: string | null; topic?: string; activeAttempt: number; stage: string; next: string },
	seedSlug?: string,
): ResearchRunBinding {
	return {
		slug: state.slug,
		...(typeof state.parentSlug === "string" && state.parentSlug ? { parentSlug: state.parentSlug } : {}),
		...(seedSlug ? { seedSlug } : {}),
		...(typeof state.runId === "string" && state.runId ? { runId: state.runId } : {}),
		workflow: state.workflow === "literatur" ? "literatur" : "derinarastir",
		mode: state.mode,
		...(typeof state.topic === "string" && state.topic ? { topic: state.topic } : {}),
		attempt: state.activeAttempt,
		stage: state.stage,
		next: state.next,
		statePath: `outputs/.plans/${state.slug}.state.json`,
	};
}
