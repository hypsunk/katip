import { formatReferenceEntry } from "../../../scripts/lib/research/reference-library.mjs";

export type CitationPreviewStyle = "apa" | "isnad" | "ieee" | "vancouver" | "numeric";
export type CitationPreviewLocale = "tr-TR" | "en-US";

const SAMPLE_ENTRY = {
	citekey: "yilmaz2024klinik",
	title: "Klinik Karar Destek Sistemlerinde Büyük Dil Modellerinin Doğruluğu",
	authors: ["Ahmet Yılmaz", "Ayşe Demir"],
	year: 2024,
	venue: "Tıp Bilişimi Dergisi",
	volume: "18",
	issue: "2",
	pages: "45-62",
	doi: "10.1000/jmi.2024.018",
	type: "article",
};

const IN_TEXT_EXAMPLES: Readonly<Record<CitationPreviewStyle, { tr: string; en: string; desc: string }>> = {
	apa: { tr: "(Yılmaz ve Demir, 2024)", en: "(Yılmaz & Demir, 2024)", desc: "Yazar-yıl · Sosyal bilimler ve psikoloji" },
	isnad: { tr: "(Yılmaz & Demir, 2024, s. 48)", en: "(Yılmaz & Demir, 2024, p. 48)", desc: "İSNAD 2 · İlahiyat ve sosyal bilimler" },
	ieee: { tr: "[1]", en: "[1]", desc: "Köşeli numaralı · Mühendislik ve bilgisayar bilimleri" },
	vancouver: { tr: "(1)", en: "(1)", desc: "Sıralı numaralı · Tıp ve sağlık bilimleri" },
	numeric: { tr: "[1]", en: "[1]", desc: "Genel sıralı numaralı biçim" },
};

const CITATION_PREVIEW_CACHE = new Map<string, readonly string[]>();

export function renderCitationPreview(
	style: string,
	locale: CitationPreviewLocale = "tr-TR",
): string[] {
	const lowered = style.trim().toLowerCase();
	const key = (Object.hasOwn(IN_TEXT_EXAMPLES, lowered) ? lowered : "apa") as CitationPreviewStyle;
	const cacheKey = `${key}:${locale}`;
	const cached = CITATION_PREVIEW_CACHE.get(cacheKey);
	if (cached) return [...cached];
	const info = IN_TEXT_EXAMPLES[key];
	const inText = locale === "en-US" ? info.en : info.tr;
	let bibLine: string;
	try {
		bibLine = formatReferenceEntry(SAMPLE_ENTRY as never, { style: key, locale });
	} catch {
		bibLine = "Yılmaz, A., & Demir, A. (2024). Klinik Karar Destek Sistemlerinde Büyük Dil Modellerinin Doğruluğu.";
	}
	const lines = [
		`Stil: ${key.toUpperCase()} — ${info.desc}`,
		`Metin içi örnek: Bulgular bunu desteklemektedir ${inText}.`,
		`Kaynakça: ${bibLine}`,
	];
	CITATION_PREVIEW_CACHE.set(cacheKey, lines);
	return [...lines];
}
