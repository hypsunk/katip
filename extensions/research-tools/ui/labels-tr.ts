// KATIP TUI ve CLI yüzeyleri için tek kaynaklı Türkçe durum, aşama, hüküm ve araç sözlüğü.

export const STATUS_LABELS_TR: Readonly<Record<string, string>> = Object.freeze({
	active: "etkin",
	running: "çalışıyor",
	completed: "tamamlandı",
	done: "tamamlandı",
	published: "yayınlandı",
	blocked: "engellendi",
	failed: "başarısız",
	error: "hatalı",
	pending: "beklemede",
	skipped: "atlandı",
	taslak: "taslak",
	bos: "boş",
	verified: "doğrulandı",
	unverified: "doğrulanmadı",
	retracted: "geri çekilmiş",
	concern: "endişe bildirimi",
	corrected: "düzeltilmiş",
	not_found: "bulunamadı",
	metadata_mismatch: "üstveri uyuşmazlığı",
});

export const VERDICT_LABELS_TR: Readonly<Record<string, string>> = Object.freeze({
	PASS: "GEÇTİ",
	FAIL: "BAŞARISIZ",
	BLOCKED: "ENGELLENDİ",
	WARN: "UYARI",
});

export const STAGE_LABELS_TR: Readonly<Record<string, string>> = Object.freeze({
	plan: "Plan",
	discovery: "Keşif",
	evidence: "Kanıt",
	reconcile: "Uzlaştırma",
	draft: "Taslak",
	verify: "Doğrulama",
	review: "İnceleme",
	publish: "Teslim",
	done: "Tamamlandı",
});

export const BUILTIN_TOOL_LABELS_TR: Readonly<Record<string, string>> = Object.freeze({
	read: "Oku",
	edit: "Düzenle",
	write: "Yaz",
	grep: "Ara",
	find: "Dosya Bul",
	ls: "Listele",
	bash: "Komut",
	powershell: "PowerShell",
});

export const DOCX_MODE_LABELS_TR: Readonly<Record<string, string>> = Object.freeze({
	off: "Kapalı",
	kaeu: "KAEÜ Tez",
	"yok-tez": "YÖK Tez",
	dergipark: "DergiPark",
	both: "Tez + DergiPark (İkisi)",
	all: "Tümü (KAEÜ + YÖK + DergiPark)",
});

export function labelStatusTr(status: string | null | undefined): string {
	const key = (status ?? "").trim().toLowerCase();
	return STATUS_LABELS_TR[key] ?? (status?.trim() || "bilinmiyor");
}

export function labelVerdictTr(verdict: string | null | undefined): string {
	const key = (verdict ?? "").trim().toUpperCase();
	return VERDICT_LABELS_TR[key] ?? (verdict?.trim() || "BİLİNMİYOR");
}

export function labelStageTr(stage: string | null | undefined): string {
	const key = (stage ?? "").trim().toLowerCase();
	return STAGE_LABELS_TR[key] ?? (stage?.trim() || "bilinmiyor");
}

export function labelBuiltinToolTr(toolName: string | null | undefined): string {
	const key = (toolName ?? "").trim().toLowerCase();
	return BUILTIN_TOOL_LABELS_TR[key] ?? (toolName?.trim() || "Araç");
}

export function labelDocxModeTr(mode: string | null | undefined): string {
	const key = (mode ?? "").trim().toLowerCase();
	return DOCX_MODE_LABELS_TR[key] ?? (mode?.trim() || "bilinmiyor");
}

export function formatAttemptLabel(attempt: number): string {
	return `Deneme: ${attempt}`;
}

export function formatWebSearchLabel(hasWebSearch: boolean): string {
	return `web araması: ${hasWebSearch ? "var" : "yok"}`;
}
