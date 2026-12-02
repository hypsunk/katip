// CLI, TUI, DOCX, Tez ve /scrape arasında tek kaynaklı DOI bütünlük doğrulama kapısı.
import { formatIntegrityReportTurkish, verifyReferencesIntegrity } from "./doi-integrity.mjs";

const cleanStr = (v) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/**
 * Herhangi bir kaynak nesnesinden (`DocxSource`, `ScrapeRecord`, `ReferenceEntry` vb.)
 * üstveri alanlarını kırpmadan `verifyReferencesIntegrity` girdisi üretir.
 */
export function normalizeIntegrityInput(source) {
	if (!source || typeof source !== "object" || Array.isArray(source)) return {};
	const rec = source;
	const citekey = cleanStr(rec.citekey) ?? cleanStr(rec.id);
	const title = cleanStr(rec.title);
	const venue = cleanStr(rec.venue) ?? cleanStr(rec.journal) ?? cleanStr(rec.container);
	const issn = cleanStr(rec.issn) ?? cleanStr(rec.ISSN);
	const doi = cleanStr(rec.doi) ?? cleanStr(rec.DOI);
	const doiUrl = cleanStr(rec.doiUrl);
	const url = cleanStr(rec.url);
	const pmid = typeof rec.pmid === "number" && Number.isFinite(rec.pmid) ? String(rec.pmid) : cleanStr(rec.pmid);
	const pmcid = cleanStr(rec.pmcid);
	const authors = Array.isArray(rec.authors) && rec.authors.length > 0 ? rec.authors : undefined;
	const year = typeof rec.year === "number" && Number.isFinite(rec.year) ? rec.year : cleanStr(rec.year);
	const sources = Array.isArray(rec.sources) && rec.sources.length > 0 ? rec.sources : undefined;
	const sourceName = cleanStr(rec.source) ?? cleanStr(rec.channel);
	const provider = cleanStr(rec.provider);
	const isRetracted = rec.isRetracted === true || rec.retracted === true || rec.integrity === "retracted";

	return {
		...(citekey ? { citekey } : {}),
		...(title ? { title } : {}),
		...(authors ? { authors } : {}),
		...(year !== undefined ? { year } : {}),
		...(venue ? { venue } : {}),
		...(issn ? { issn } : {}),
		...(doi ? { doi } : {}),
		...(doiUrl ? { doiUrl } : {}),
		...(url ? { url } : {}),
		...(pmid ? { pmid } : {}),
		...(pmcid ? { pmcid } : {}),
		...(sourceName ? { source: sourceName } : {}),
		...(sources ? { sources } : {}),
		...(provider ? { provider } : {}),
		...(typeof rec.biomedical === "boolean" ? { biomedical: rec.biomedical } : {}),
		...(isRetracted ? { isRetracted: true } : {}),
	};
}

/**
 * Doğrulama raporunu tek tip `--kati` (strict) politikasına göre değerlendirir.
 * Geri çekilmiş, Crossref'te bulunamayan, üstverisi uyuşmayan veya halüsinasyon şüpheli
 * kaynakların tamamı katı kapıda başarısız sayılır.
 */
export function evaluateStrictGate(report, options = {}) {
	const summary = report?.summary ?? {
		total: 0, verified: 0, retracted: 0, concern: 0, corrected: 0,
		notFound: 0, unverified: 0, metadataMismatch: 0, journalWarnings: 0,
	};
	const results = Array.isArray(report?.results) ? report.results : [];
	const suspectedHallucination = results.filter((item) => item?.suspectedHallucination === true).length;
	const retracted = Number(summary.retracted ?? 0);
	const notFound = Number(summary.notFound ?? 0);
	const metadataMismatch = Number(summary.metadataMismatch ?? 0);

	const failureReasons = [];
	if (retracted > 0) failureReasons.push(`${retracted} geri çekilmiş (retracted) kaynak`);
	if (notFound > 0) failureReasons.push(`${notFound} bulunamayan/geçersiz DOI`);
	if (metadataMismatch > 0) failureReasons.push(`${metadataMismatch} üstveri uyuşmazlıklı (metadata_mismatch) kaynak`);
	if (suspectedHallucination > 0) failureReasons.push(`${suspectedHallucination} olası uydurma (halüsinasyon) kaynak`);

	const warnings = [...(Array.isArray(report?.notes) ? report.notes : [])];
	if (report?.retractionWatchLoaded === false && !warnings.some((w) => /retraction watch/iu.test(w))) {
		warnings.push(
			options.offlineOnly
				? "Yerel Retraction Watch önbelleği bulunamadı; çevrimdışı bütünlük taraması gerçekleştirilemedi (0 geri çekilmiş sonucu tarama yapıldığı anlamına gelmez)."
				: "Yerel Retraction Watch önbelleği yüklü değil; yalnızca Crossref/OpenAlex kayıtları denetlendi.",
		);
	}
	if (Number(summary.concern ?? 0) > 0) warnings.push(`${summary.concern} yayın içi endişe (expression of concern) bildirimi`);
	if (Number(summary.journalWarnings ?? 0) > 0) warnings.push(`${summary.journalWarnings} dergi/ISSN uyarısı`);

	const passed = failureReasons.length === 0;
	return {
		passed,
		suspectedHallucination,
		counts: { retracted, notFound, metadataMismatch, suspectedHallucination },
		failureReasons,
		warnings,
	};
}

/**
 * Tüm komutlar için ortak DOI/kaynak bütünlük doğrulama kapısı.
 * Tam üstveriyi korur, ilerleme/iptal (`onProgress`/`signal`) destekler ve
 * `--kati` değerlendirmesini tekilleştirir.
 */
export async function verifySourcesGate(sources, options = {}) {
	if (options.signal?.aborted) {
		const err = new Error("Kaynak doğrulaması iptal edildi.");
		err.name = "AbortError";
		throw err;
	}
	const list = Array.isArray(sources) ? sources : [];
	const normalized = list.map((item) => normalizeIntegrityInput(item));
	const verifyFn = options.verifyFn ?? verifyReferencesIntegrity;
	const report = await verifyFn(normalized, {
		...options,
		onProgress: options.onProgress,
		signal: options.signal,
	});
	const evaluation = evaluateStrictGate(report, { offlineOnly: Boolean(options.offlineOnly) });
	const strict = Boolean(options.strict);
	const strictBlocked = strict && !evaluation.passed;
	const formattedReport = formatIntegrityReportTurkish(report);
	const summaryLine = buildGateSummaryLine(report, evaluation, Boolean(options.offlineOnly));

	return {
		report,
		strict,
		passed: evaluation.passed,
		strictBlocked,
		suspectedHallucination: evaluation.suspectedHallucination,
		counts: evaluation.counts,
		failureReasons: evaluation.failureReasons,
		warnings: evaluation.warnings,
		summaryLine,
		formattedReport,
	};
}

function buildGateSummaryLine(report, evaluation, offlineOnly) {
	const s = report.summary;
	if (offlineOnly && !report.retractionWatchLoaded && s.retracted === 0 && s.concern === 0 && s.corrected === 0) {
		return `Çevrimdışı bütünlük taranamadı (Retraction Watch önbelleği yok; ${s.total} kaynak doğrulanmadı)`;
	}
	const parts = [
		`${s.total} kaynak`,
		...(s.verified > 0 ? [`${s.verified} doğrulandı`] : []),
		`${s.retracted} geri çekilmiş`,
		...(s.concern > 0 ? [`${s.concern} endişe`] : []),
		...(s.corrected > 0 ? [`${s.corrected} düzeltme`] : []),
		...(s.notFound > 0 ? [`${s.notFound} bulunamadı`] : []),
		...(s.metadataMismatch > 0 ? [`${s.metadataMismatch} üstveri uyuşmazlıklı`] : []),
		...(evaluation.suspectedHallucination > 0 ? [`${evaluation.suspectedHallucination} olası uydurma`] : []),
		...(s.unverified > 0 ? [`${s.unverified} doğrulanmadı`] : []),
	];
	return parts.join(", ");
}
