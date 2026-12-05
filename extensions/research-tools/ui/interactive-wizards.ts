import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { normalizeResearchSlug } from "../../../scripts/lib/research/index.mjs";
import { listWorkspaceOutputSlugs } from "./command-guide-catalog.js";
import { labelDocxModeTr } from "./labels-tr.js";
import { openCommandInputOverlay, openSearchableOverlay } from "./overlay-picker.js";

export type WizardCitationStyle = "apa" | "isnad" | "ieee" | "vancouver" | "numeric";

export interface TezBaslatWizardResult {
	slug: string;
	title?: string;
	author?: string;
	advisor?: string;
	university?: string;
	degree?: string;
	profile?: string;
	citationStyle?: WizardCitationStyle;
	locale?: "tr-TR" | "en-US";
	fromProposalSlug?: string;
	fromLiteratureSlug?: string;
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,79}$/u;

export async function runTezBaslatWizard(
	ctx: ExtensionContext,
	workspace: string,
): Promise<TezBaslatWizardResult | undefined> {
	const rawSlug = await openCommandInputOverlay(ctx, {
		title: "/tez baslat (1/5) — Tez Slug'ı",
		subtitle: "Küçük harf ve kısa çizgi kullanın (boş bırakılamaz)",
		placeholder: "klinik-yapay-zeka",
		validate: (value) => {
			const trimmed = value.trim();
			if (!trimmed) return "Slug gerekli (ör. klinik-yapay-zeka)";
			const normalized = normalizeResearchSlug(trimmed);
			if (!SLUG_RE.test(normalized)) return "Yalnız küçük harf, rakam ve tire kullanın";
			return undefined;
		},
	});
	if (!rawSlug?.trim()) return undefined;
	const slug = normalizeResearchSlug(rawSlug.trim());

	const title = await openCommandInputOverlay(ctx, {
		title: `/tez baslat (2/5) — Tez Başlığı (${slug})`,
		subtitle: "İsteğe bağlı; boş bırakmak için Enter'a basın",
		placeholder: "Sağlık Hizmetlerinde Büyük Dil Modelleri",
	});
	if (title === undefined) return undefined;

	const author = await openCommandInputOverlay(ctx, {
		title: "/tez baslat (3/5) — Yazar Adı",
		subtitle: "İsteğe bağlı; boş geçebilirsiniz",
		placeholder: "Ad Soyad",
	});
	if (author === undefined) return undefined;

	const profile = await openSearchableOverlay<string>(ctx, {
		title: "/tez baslat (4/5) — Kurum / YÖK Profili",
		placeholder: "Profil filtrele...",
		items: [
			{ value: "kaeu", label: "kaeu", description: "Kırşehir Ahi Evran Üniversitesi (varsayılan)", badge: "KAEÜ", category: "Kurum Profilleri" },
			{ value: "yok-varsayilan", label: "yok-varsayilan", description: "YÖK Genel Tez Yazım Kılavuzu", badge: "YÖK", category: "Kurum Profilleri" },
			{ value: "itu", label: "itu", description: "İstanbul Teknik Üniversitesi Fen/Sosyal Bilimler", badge: "İTÜ", category: "Kurum Profilleri" },
			{ value: "odtu", label: "odtu", description: "Orta Doğu Teknik Üniversitesi", badge: "ODTÜ", category: "Kurum Profilleri" },
			{ value: "hacettepe", label: "hacettepe", description: "Hacettepe Üniversitesi", badge: "HÜ", category: "Kurum Profilleri" },
		],
	});
	if (!profile) return undefined;

	const style = await openSearchableOverlay<WizardCitationStyle>(ctx, {
		title: "/tez baslat (5/5) — Atıf Stili",
		placeholder: "Stil filtrele...",
		items: [
			{ value: "apa", label: "APA 7", description: "Yazar-yıl (Sosyal bilimler, eğitim, psikoloji)", badge: "apa", category: "Atıf Stilleri" },
			{ value: "vancouver", label: "Vancouver", description: "Sıralı numaralı (Tıp ve sağlık bilimleri)", badge: "vancouver", category: "Atıf Stilleri" },
			{ value: "isnad", label: "İSNAD 2", description: "Dipnotlu/metin içi (İlahiyat ve sosyal bilimler)", badge: "isnad", category: "Atıf Stilleri" },
			{ value: "ieee", label: "IEEE", description: "Köşeli numaralı [1] (Mühendislik ve CS)", badge: "ieee", category: "Atıf Stilleri" },
			{ value: "numeric", label: "Numaralı", description: "Genel sıralı numaralı [1]", badge: "numeric", category: "Atıf Stilleri" },
		],
	});
	if (!style) return undefined;

	let fromProposalSlug: string | undefined;
	let fromLiteratureSlug: string | undefined;
	const outputSlugs = listWorkspaceOutputSlugs(workspace, { fresh: true });
	if (outputSlugs.length > 0) {
		const seedChoice = await openSearchableOverlay<string>(ctx, {
			title: "/tez baslat — Mevcut Çıktıdan Tohum Aktar (İsteğe Bağlı)",
			placeholder: "Öneri veya literatür slug'ı seçin...",
			items: [
				{ value: "__none__", label: "Tohum aktarma (temiz başlat)", description: "Yalnızca boş tez şablonunu oluşturur", category: "Seçenek" },
				...outputSlugs.map((s) => ({
					value: s,
					label: s,
					description: s.endsWith("-oneri") ? "Tez önerisi tohumu (--oneri)" : "Literatür taraması tohumu (--literatur)",
					badge: s.endsWith("-oneri") ? "öneri" : "literatür",
					category: "Çalışma Alanı Çıktıları",
				})),
			],
		});
		if (seedChoice && seedChoice !== "__none__") {
			if (seedChoice.endsWith("-oneri")) fromProposalSlug = seedChoice.replace(/-oneri$/u, "");
			else fromLiteratureSlug = seedChoice;
		}
	}

	return {
		slug,
		...(title.trim() ? { title: title.trim() } : {}),
		...(author.trim() ? { author: author.trim() } : {}),
		profile,
		citationStyle: style,
		locale: "tr-TR",
		...(fromProposalSlug ? { fromProposalSlug } : {}),
		...(fromLiteratureSlug ? { fromLiteratureSlug } : {}),
	};
}

export interface DocxWizardSlugOption {
	slug: string;
	kindLabel: string;
	isThesis: boolean;
}

export interface DocxExportWizardResult {
	slug: string;
	format: string;
	thesisMode: boolean;
	verify: boolean;
	preflight: boolean;
}

export async function runDocxExportWizard(
	ctx: ExtensionContext,
	options: {
		slugs: readonly DocxWizardSlugOption[];
		formats: readonly string[];
		currentFormat: string;
		thesisOnly?: boolean;
	},
): Promise<DocxExportWizardResult | undefined> {
	const pickedSlug = await openSearchableOverlay<DocxWizardSlugOption>(ctx, {
		title: options.thesisOnly ? "/docx — Tez Projesi Seçin" : "/docx — Dışa Aktarılacak Çıktıyı Seçin",
		placeholder: "Slug veya tür filtrele...",
		items: options.slugs.map((entry) => ({
			value: entry,
			label: entry.slug,
			description: entry.kindLabel,
			badge: entry.isThesis ? "tez" : "çıktı",
			category: entry.isThesis ? "Tez Projeleri" : "Araştırma Çıktıları",
		})),
	});
	if (!pickedSlug) return undefined;

	const selectableFormats = options.formats.filter((fmt) => fmt !== "off");
	const pickedFormat = await openSearchableOverlay<string>(ctx, {
		title: `/docx (${pickedSlug.slug}) — DOCX Biçimi`,
		placeholder: "Biçim filtrele...",
		items: selectableFormats.map((fmt) => ({
			value: fmt,
			label: labelDocxModeTr(fmt),
			description: fmt === options.currentFormat ? `${fmt} (etkin varsayılan)` : fmt,
			badge: fmt === options.currentFormat ? "mevcut" : fmt,
			category: "DOCX Biçimleri",
		})),
	});
	if (!pickedFormat) return undefined;

	const modeChoice = await openSearchableOverlay<{ verify: boolean; preflight: boolean }>(ctx, {
		title: `/docx (${pickedSlug.slug}) — Kalite Kontrolleri`,
		placeholder: "Denetim seçeneği...",
		items: [
			{ value: { verify: false, preflight: true }, label: "Ön kontrol ile üret (önerilen)", description: "--on-kontrol ile düzen ve başlık tutarlılığını kontrol eder", badge: "hızlı", category: "Üretim Kipi" },
			{ value: { verify: true, preflight: true }, label: "DOI doğrulama + ön kontrol", description: "--dogrula --on-kontrol ile Crossref/Retraction Watch denetimi yapar", badge: "kapsamlı", category: "Üretim Kipi" },
			{ value: { verify: false, preflight: false }, label: "Doğrudan hızlı üretim", description: "Ek kontrol olmadan DOCX üretir", category: "Üretim Kipi" },
		],
	});
	if (!modeChoice) return undefined;

	return {
		slug: pickedSlug.slug,
		format: pickedFormat,
		thesisMode: Boolean(options.thesisOnly || pickedSlug.isThesis),
		verify: modeChoice.verify,
		preflight: modeChoice.preflight,
	};
}
