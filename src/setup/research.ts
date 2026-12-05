import { existsSync, readFileSync } from "node:fs";

import type { ProjectEnvContext } from "../config/env-file.js";
import { normalizeEnvKey, saveProjectEnv } from "../config/env-file.js";
import { parseJsonText } from "../config/json-file.js";
import { getPiWebSearchConfigPath, savePiWebAccessCredentialReferences } from "../pi/web-access.js";
import { printError, printInfo, printSection, printSuccess, printWarning } from "../ui/terminal-core.js";
import {
	RESEARCH_GROUPS,
	RESEARCH_GROUP_NOTES,
	RESEARCH_LEGACY_KEYS,
	RESEARCH_SERVICE_HINTS,
	type ResearchField,
	type ResearchGroup,
	type ResearchService,
} from "./research-fields.js";
import {
	promptConfirm,
	promptMultiSelect,
	promptSecret,
	promptText,
	SetupCancelledError,
	validateApiKeyInput,
	validateEmailInput,
	validateHttpUrlInput,
} from "./prompts.js";

type WebConfigSnapshot = {
	path: string;
	// The raw text the questions were based on; the writer refuses to touch the
	// file when it no longer matches.
	source: string | undefined;
	object: Record<string, unknown> | undefined;
	broken: boolean;
};

function readWebConfigSnapshot(): WebConfigSnapshot {
	const path = getPiWebSearchConfigPath();
	if (!existsSync(path)) return { path, source: undefined, object: undefined, broken: false };
	try {
		const source = readFileSync(path, "utf8");
		const parsed = parseJsonText(source);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return { path, source, object: undefined, broken: true };
		}
		return { path, source, object: parsed as Record<string, unknown>, broken: false };
	} catch {
		return { path, source: undefined, object: undefined, broken: true };
	}
}

export type EnvKeyStatus = "shell" | "file" | "fallback" | "none";

export function envStatus(context: ProjectEnvContext, key: string): EnvKeyStatus {
	const normalized = normalizeEnvKey(key);
	if (context.inheritedKeys.has(normalized)) return "shell";
	let definedInFile = false;
	for (const [name, value] of Object.entries(context.values)) {
		if (normalizeEnvKey(name) !== normalized) continue;
		definedInFile = true;
		if (value !== "") return "file";
	}
	if (definedInFile) return "none";
	if (context.fallbackValues) {
		const inFallback = Object.entries(context.fallbackValues).some(
			([name, value]) => normalizeEnvKey(name) === normalized && value !== "",
		);
		return inFallback ? "fallback" : "none";
	}
	if (context.fallbackKeys) {
		for (const name of context.fallbackKeys) {
			if (normalizeEnvKey(name) === normalized) return "fallback";
		}
	}
	return "none";
}

export function serviceHint(service: ResearchService, context: ProjectEnvContext): string {
	const keys = [...service.fields.map((field) => field.key), ...(RESEARCH_LEGACY_KEYS[service.id] ?? [])];
	const statuses = keys.map((key) => envStatus(context, key));
	const status = statuses.every((entry) => entry === "none")
		? "tanımlı değil"
		: statuses.includes("shell")
			? "kabukta tanımlı"
			: statuses.includes("file")
				? "dosyada tanımlı"
				: "genel .env'de tanımlı";
	const extra = RESEARCH_SERVICE_HINTS[service.id];
	return extra ? `${status} · ${extra}` : status;
}

async function promptResearchField(
	field: ResearchField,
	context: ProjectEnvContext,
	pending: Record<string, string>,
): Promise<void> {
	const status = envStatus(context, field.key);
	if (status !== "none") {
		const question =
			status === "fallback"
				? `Mevcut ${field.key} (genel .env) korunsun mu?`
				: `Mevcut ${field.key} korunsun mu?`;
		const keep = await promptConfirm(question, true);
		if (keep) return;
	}

	const question = `${field.label} (${field.key})`;
	let value: string;
	if (field.kind === "secret") {
		value = await promptSecret(question, undefined, validateApiKeyInput);
	} else if (field.kind === "email") {
		value = await promptText(question, "", undefined, undefined, undefined, validateEmailInput);
	} else if (field.kind === "url") {
		value = await promptText(question, "", undefined, undefined, undefined, validateHttpUrlInput);
	} else {
		value = await promptText(question);
	}

	// An empty answer always skips the field; no key is ever deleted.
	if (!value) return;
	if (/[\r\n\0]/.test(value)) {
		printWarning(`${field.key} tek satırlık bir değer olmalı; atlandı.`);
		return;
	}
	pending[field.key] = value;
}

// pi-web-access treats `$VAR`, `${VAR}`, `!command` and the escaped `$$`/`$!`
// forms as explicit sources; a plain literal loses to the environment instead.
async function runResearchWizard(context: ProjectEnvContext): Promise<void> {
	printSection("Araştırma erişimi");
	printInfo("Araştırma ayarları proje .env dosyasına kaydedilir; model girişleri Pi kimlik deposunda kalır.");

	const selectedGroups = await promptMultiSelect<ResearchGroup["id"]>(
		"Hangi araştırma erişimlerini yapılandırmak istersiniz?",
		RESEARCH_GROUPS.map((group) => ({ value: group.id, label: group.label })),
		["science"],
	);
	if (selectedGroups.length === 0) {
		printInfo("Araştırma erişimi yapılandırılmadı.");
		return;
	}

	// Read the web config before asking anything: the answers are based on this
	// snapshot and the writer refuses a file that changed in the meantime.
	const snapshot = readWebConfigSnapshot();
	if (snapshot.broken) {
		printWarning(
			"web-search.json okunamadı; web ve belge kimliklerinin özel kaynakları korunuyor, bilimsel ayarlar yine kaydedilebilir.",
		);
	}

	const selectedServices: ResearchService[] = [];
	for (const group of RESEARCH_GROUPS) {
		if (!selectedGroups.includes(group.id)) continue;
		printInfo(RESEARCH_GROUP_NOTES[group.id]);
		const serviceIds = await promptMultiSelect(
			`${group.label} — Boşluk ile seçin`,
			group.services.map((service) => ({
				value: service.id,
				label: service.label,
				hint: serviceHint(service, context),
			})),
			[],
		);
		for (const id of serviceIds) {
			const service = group.services.find((entry) => entry.id === id);
			if (service) selectedServices.push(service);
		}
	}

	if (selectedServices.length === 0) {
		printInfo("Araştırma servisi seçilmedi.");
		return;
	}

	const pending: Record<string, string> = {};
	for (const service of selectedServices) {
		printInfo(service.label);
		for (const field of service.fields) {
			await promptResearchField(field, context, pending);
		}
	}

	// A token whose endpoint is missing cannot be used, so it is not written.
	for (const [dependent, prerequisite] of [
		["CRAWL4AI_API_TOKEN", "CRAWL4AI_BASE_URL"],
		["NINEROUTER_API_KEY", "NINEROUTER_BASE_URL"],
	] as const) {
		if (pending[dependent] === undefined) continue;
		if (pending[prerequisite] !== undefined || envStatus(context, prerequisite) !== "none") continue;
		delete pending[dependent];
		printInfo(`${dependent} yazılmadı: ${prerequisite} tanımlı değil.`);
	}

	// Only approved credential references are rewritten; URL and zone fields are
	// literal config values the package never interpolates.
	const referenceUpdates: Record<string, string> = {};
	if (!snapshot.broken && snapshot.object) {
		for (const service of selectedServices) {
			if (!service.credentialConfigFields) continue;
			const secretKeys = new Set(service.fields.filter((field) => field.kind === "secret").map((field) => field.key));
			for (const [envKey, configField] of Object.entries(service.credentialConfigFields)) {
				if (!secretKeys.has(envKey)) continue;
				const raw = snapshot.object[configField];
				if (typeof raw !== "string") continue;
				const value = raw.trim();
				if (!value) continue;
				const canonical = `$${envKey}`;
				if (value === canonical) continue;
				// Switching only makes sense when the project .env will hold a value.
				if (pending[envKey] === undefined && envStatus(context, envKey) === "none") continue;

				if (!(value.startsWith("$") || value.startsWith("!"))) {
					printInfo(`${service.label}: web-search.json içinde düz değer var; proje .env değeri öncelikli olur.`);
					continue;
				}

				const switchSource = await promptConfirm(
					`${service.label}: Bu servis özel bir kimlik kaynağı kullanıyor. Proje .env değerine geçilsin mi?`,
					false,
				);
				if (!switchSource) {
					for (const field of service.fields) delete pending[field.key];
					printInfo(`${service.label} atlandı; özel kimlik kaynağı korunuyor.`);
					continue;
				}
				referenceUpdates[configField] = canonical;
			}
		}
	}

	const referenceFields = Object.keys(referenceUpdates);
	if (Object.keys(pending).length === 0 && referenceFields.length === 0) {
		printInfo("Yeni araştırma ayarı yok; .env dosyasına dokunulmadı.");
		printInfo("Etkin web arama yolu değişmedi; yolu değiştirmek için `katip ara ayarla <saglayici>` kullanın.");
		return;
	}

	if (Object.keys(pending).length > 0) {
		printInfo(`Kaydedilecek değişkenler: ${Object.keys(pending).join(", ")}`);
		const shouldSave = await promptConfirm("Araştırma ayarları kaydedilsin mi?", true);
		if (!shouldSave) {
			printInfo("Araştırma ayarları kaydedilmedi.");
			return;
		}

		let changed: string[];
		try {
			changed = saveProjectEnv(context, pending);
		} catch (error) {
			// saveProjectEnv messages are value-free by construction.
			printError(error instanceof Error ? error.message : String(error));
			return;
		}

		if (changed.length === 0) {
			printInfo("Araştırma ayarları zaten güncel.");
		} else {
			printSuccess(`Araştırma ayarları kaydedildi: ${changed.join(", ")}`);
			printInfo("Kayıt, servisin anahtarı kabul ettiği anlamına gelmez; ilk istekte doğrulanır.");
			for (const key of changed) {
				if (context.inheritedKeys.has(normalizeEnvKey(key))) {
					printInfo(`Kabukta ${key} tanımlı; dosyaya yazılan değer bu oturumda öncelikli değil.`);
				}
			}
		}
	}

	if (referenceFields.length > 0) {
		const saved = savePiWebAccessCredentialReferences(referenceUpdates, snapshot.source, snapshot.path);
		if (!saved) {
			printWarning("Web erişim ayarları kurulum sırasında değişti; özel kaynaklar korunuyor.");
			for (const service of selectedServices) {
				const fields = service.credentialConfigFields;
				if (!fields) continue;
				if (!Object.values(fields).some((field) => referenceFields.includes(field))) continue;
				printWarning(`Dosya kaydedildi; ${service.label} özel kaynağı değiştirilemedi.`);
			}
		}
	}

	printInfo("Etkin web arama yolu değişmedi; yolu değiştirmek için `katip ara ayarla <saglayici>` kullanın.");
}

export async function configureResearchAccess(context: ProjectEnvContext, authPath: string): Promise<void> {
	// authPath keeps the setup signature uniform; research credentials live in
	// the project `.env`, not in Pi's credential store.
	void authPath;
	try {
		await runResearchWizard(context);
	} catch (error) {
		if (error instanceof SetupCancelledError) {
			printInfo("Araştırma ayarları iptal edildi; bekleyen değişiklikler yazılmadı.");
			return;
		}
		throw error;
	}
}
