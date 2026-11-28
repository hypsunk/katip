export type ChannelCoverageFixture = {
	channel: string;
	status: "ok" | "empty" | "error" | "n/a";
	query?: string;
	results?: number;
	used?: number;
	reason?: string;
};

export const CHANNEL_COVERAGE: ChannelCoverageFixture[] = [
	{ channel: "semanticscholar", status: "ok", query: "test", results: 5, used: 2 },
	{ channel: "openalex", status: "ok", query: "test", results: 4, used: 2 },
	{ channel: "crossref", status: "ok", query: "test", results: 3, used: 1 },
	{ channel: "pubmed", status: "ok", query: "test", results: 6, used: 3 },
	{ channel: "europepmc", status: "ok", query: "test", results: 2, used: 1 },
	{ channel: "medrxiv", status: "n/a", reason: "Bu konuda ön baskı yok." },
	{ channel: "biorxiv", status: "n/a", reason: "Bu konu biyomedikal ön baskı kapsamında değil." },
	{ channel: "trdizin", status: "ok", query: "test", results: 2, used: 1 },
	{ channel: "yoktez", status: "n/a", reason: "Türkçe tez bulunamadı." },
	{ channel: "dergipark", status: "n/a", reason: "DergiPark kaydı bulunamadı." },
	{ channel: "merge", status: "ok", query: "test", results: 9, used: 5 },
	{ channel: "integrity", status: "ok", query: "10.1000/test", results: 1, used: 1 },
	{ channel: "citations", status: "ok", query: "DOI:10.1000/test", results: 3, used: 2 },
	{ channel: "arxiv", status: "n/a", reason: "arXiv kimliği yok." },
	{ channel: "scidb", status: "n/a", reason: "DOI erişimi gerekmiyor." },
	{ channel: "doaj", status: "n/a", reason: "Bu konu DOAJ'ın açık erişim dergi kapsamı dışında." },
	{ channel: "core", status: "n/a", reason: "CORE kurumsal depo kaydı bulunamadı." },
	{ channel: "unpaywall", status: "n/a", reason: "Konu araması yok; çözülmüş DOI olmadığı için çağrılmadı." },
	{ channel: "web_search", status: "ok", query: "test", results: 4, used: 2 },
];
