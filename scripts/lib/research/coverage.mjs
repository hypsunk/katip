// Derin araştırma kanal kapsamı: ajanın yalnız web araması veya model bilgisiyle
// yetinmediğini kayıt düzeyinde denetler. Motor gerçek çağrıyı kanıtlamaz; bu
// kontrol kanal beyanının eksiksiz ve tutarlı olduğunu doğrular.

export const RESEARCH_CHANNELS = [
	"semanticscholar",
	"openalex",
	"crossref",
	"pubmed",
	"europepmc",
	"medrxiv",
	"biorxiv",
	"trdizin",
	"yoktez",
	"dergipark",
	"merge",
	"integrity",
	"citations",
	"arxiv",
	"scidb",
	"doaj",
	"core",
	"unpaywall",
];

export const EXTENDED_RESEARCH_CHANNELS = [
	"bioc",
	"openaire",
	"datacite",
	"harman",
	"osf",
	"zenodo",
	"clinicaltrials",
	"opencitations",
	"dblp",
	"eric",
];

export const TOPIC_CHANNELS = [
	"semanticscholar",
	"openalex",
	"crossref",
	"pubmed",
	"europepmc",
	"medrxiv",
	"biorxiv",
	"trdizin",
	"yoktez",
	"dergipark",
	"doaj",
	"core",
	"openaire",
	"datacite",
	"harman",
	"osf",
	"zenodo",
	"clinicaltrials",
	"dblp",
	"eric",
];

/**
 * `year_from=` / `year_to=` sorgu bayraklarını destekleyen konu keşif kanalları.
 * (`pubmed` ve `biorxiv`/`medrxiv` kendi `date_from`/`date_to` biçimlerini kullanır.)
 */
export const YEAR_FLAG_CHANNELS = [
	"semanticscholar",
	"openalex",
	"crossref",
	"europepmc",
	"trdizin",
	"yoktez",
	"dergipark",
	"doaj",
	"harman",
	"openaire",
	"datacite",
	"osf",
	"zenodo",
	"dblp",
	"eric",
];

export const CHANNEL_STATUSES = ["ok", "empty", "error", "blocked", "n/a"];

const ALL_CHANNELS = [...RESEARCH_CHANNELS, ...EXTENDED_RESEARCH_CHANNELS, "web_search", "alpha_search"];

/**
 * Kanal kapsamı kaydını doğrular. `n/a` kanallar gerekçe taşır; en az 5 konu
 * kanalı, en az 8 kanal ve bir `web_search` denemesi gerekir.
 */
export function validateChannelCoverage(coverage) {
	const problems = [];
	if (!Array.isArray(coverage)) {
		return { ok: false, problems: ["channelCoverage dizisi yok."], summary: null };
	}
	const seen = new Set();
	let attempted = 0;
	let topicAttempted = 0;
	let webAttempted = false;
	for (const entry of coverage) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
			problems.push("channelCoverage öğesi nesne olmalı.");
			continue;
		}
		const channel = entry.channel;
		if (typeof channel !== "string" || !ALL_CHANNELS.includes(channel)) {
			problems.push(`Bilinmeyen kanal: ${String(channel)}`);
			continue;
		}
		if (seen.has(channel)) {
			problems.push(`Kanal yineleniyor: ${channel}`);
			continue;
		}
		seen.add(channel);
		const status = entry.status;
		if (!CHANNEL_STATUSES.includes(status)) {
			problems.push(`Geçersiz durum (${channel}): ${String(status)}`);
			continue;
		}
		if (status === "n/a") {
			if (typeof entry.reason !== "string" || entry.reason.trim().length === 0) {
				problems.push(`n/a kanalın gerekçesi yok: ${channel}`);
			}
			continue;
		}
		if (status === "blocked") {
			if (typeof entry.reason !== "string" || entry.reason.trim().length === 0) {
				problems.push(`blocked kanalın gerekçesi yok: ${channel}`);
			}
		}
		attempted += 1;
		if (TOPIC_CHANNELS.includes(channel)) topicAttempted += 1;
		if (channel === "web_search") webAttempted = true;
		for (const key of ["results", "used"]) {
			const value = entry[key];
			if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
				problems.push(`${channel}.${key} negatif olmayan tamsayı olmalı.`);
			}
		}
	}
	for (const channel of RESEARCH_CHANNELS) {
		if (!seen.has(channel)) problems.push(`Kanal eksik: ${channel}`);
	}
	if (!seen.has("web_search")) problems.push("web_search kanalı yok.");
	if (topicAttempted < 5) problems.push(`Denenen konu kanalı ${topicAttempted}; en az 5 gerekli.`);
	if (attempted < 8) problems.push(`Denenen kanal ${attempted}; en az 8 gerekli.`);
	if (!webAttempted) problems.push("web_search denenmedi.");
	return {
		ok: problems.length === 0,
		problems,
		summary: { attempted, topicAttempted, webAttempted, declared: seen.size },
	};
}
