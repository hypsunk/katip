import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mock, test } from "node:test";

import {
	formatSearchEntry,
	formatSearchResult,
	readTarget,
	registerSearchCommand,
	resolveSite,
	rowLinks,
	SEARCH_SITES,
	siteListLines,
	splitSearchInvocation,
	type SiteSearchRunner,
} from "../extensions/research-tools/commands/search-command.js";

type Captured = {
	items?: string[];
	title?: string;
	editor?: string;
	notes: Array<{ message: string; type?: string }>;
	messages: Array<{ customType: string; content: string; display: boolean; details?: unknown }>;
	calls: Array<{ source: string; query: string; limit?: number; offset?: number; abstractChars?: number }>;
	userMessages: string[];
	confirmTitles: string[];
	widgets: Array<{ key: string; content: string[] | undefined }>;
};

type Handler = (args: string, ctx: unknown) => Promise<void>;

function harness(options: { runner?: SiteSearchRunner; selectResult?: string; selectResults?: string[]; limit?: number | null; hasUI?: boolean; confirmResult?: boolean; mode?: string } = {}) {
	const captured: Captured = { notes: [], messages: [], calls: [], userMessages: [], confirmTitles: [], widgets: [] };
	let handler: Handler | undefined;
	let completions: ((prefix: string) => unknown) | undefined;

	const pi = {
		registerCommand: (name: string, spec: { handler: Handler; getArgumentCompletions?: (prefix: string) => unknown }) => {
			if (name !== "arama") return;
			handler = spec.handler;
			completions = spec.getArgumentCompletions;
		},
		sendMessage: (message: { customType: string; content: string; display: boolean; details?: unknown }) => {
			captured.messages.push(message);
		},
		sendUserMessage: (content: string) => {
			captured.userMessages.push(content);
		},
	};

	// Every call is recorded here, so a slice can assert the page window even when
	// it supplies its own answers.
	const runner: SiteSearchRunner = async (params) => {
		captured.calls.push(params);
		if (options.runner) return options.runner(params);
		return {
			schema: "katip.scienceDatabaseSearch.v1",
			source: params.source,
			mode: "search",
			query: params.query,
			totalCount: 42,
			returned: 1,
			results: [{ title: "Deep learning for Turkish morphology", year: 2025, doi: "10.17780/ksujes.1661941", journal: { name: "KSÜ Mühendislik" } }],
		};
	};

	registerSearchCommand(pi as never, { search: runner, ...(options.limit === null ? {} : { limit: options.limit ?? 3 }) });

	const ctx = {
		hasUI: options.hasUI ?? true,
		mode: options.mode ?? "tui",
		ui: {
			select: async (title: string, items: string[]) => {
				captured.title = title;
				captured.items = items;
				if (title === "Tam metin okunsun mu?") {
					captured.confirmTitles.push(title);
					// The dialog must stay Turkish: Pi's own confirm renders Yes/No.
					assert.ok(items[0]!.startsWith("Evet"), `onay etiketi Türkçe değil: ${items[0]}`);
					assert.ok(items[1]!.startsWith("Hayır"), `onay etiketi Türkçe değil: ${items[1]}`);
					return options.confirmResult ? items[0] : items[1];
				}
				if (options.selectResults?.length) return options.selectResults.length > 1 ? options.selectResults.shift() : options.selectResults[0];
				return options.selectResult;
			},
			// The full-text question is a select so the labels stay Turkish.
			confirmAnswer: options.confirmResult ?? false,
			setEditorText: (text: string) => { captured.editor = text; },
			// The progress line lives above the editor so the wait is visible while
			// the handler is awaiting a slow index.
			setWidget: (key: string, content: string[] | undefined) => { captured.widgets.push({ key, content }); },
			notify: (message: string, type?: "info" | "warning" | "error") => { captured.notes.push({ message, type }); },
		},
	};

	return {
		captured,
		completions,
		run: async (args: string) => {
			assert.ok(handler, "/arama kaydedilmedi");
			await handler(args, ctx);
		},
	};
}

test("every listed site id is unique and carries a Turkish description", () => {
	const ids = SEARCH_SITES.map((site) => site.id);
	assert.equal(new Set(ids).size, ids.length);
	for (const site of SEARCH_SITES) {
		assert.match(site.description, /[çğıöşüÇĞİÖŞÜ]/, `${site.id} Türkçe açıklama taşımıyor`);
		assert.ok(site.modes.length > 0, `${site.id} bir kip bildirmeli`);
		assert.ok(site.example.length > 0, `${site.id} örnek taşımalı`);
		assert.equal(typeof site.pageable, "boolean", `${site.id} sayfalanabilirlik bildirmeli`);
	}
});

test("the venue renders whether the source sends a string or a nested journal", () => {
	// Crossref, OpenAlex and DergiPark send `journal: "…"`; TR Dizin sends
	// `journal: { name }`. Handling only the nested form dropped the venue from
	// every DergiPark row, so both shapes are pinned here.
	const flat = {
		source: "dergipark",
		mode: "search",
		query: "makine öğrenmesi",
		results: [{ title: "Siber Güvenlikte Çok Modlu Makine Öğrenmesi", year: 2025, journal: "Innovative Artificial Intelligence" }],
	};
	assert.match(formatSearchResult(flat, 1), /Innovative Artificial Intelligence/);
	assert.match(formatSearchEntry(flat.results[0]!, 1, "dergipark"), /\*\*Yayın yeri:\*\* Innovative Artificial Intelligence/);
	const nested = { ...flat, results: [{ title: "Bir makale", journal: { name: "KSÜ Mühendislik" } }] };
	assert.match(formatSearchEntry(nested.results[0]!, 1, "trdizin"), /\*\*Yayın yeri:\*\* KSÜ Mühendislik/);
	assert.match(formatSearchResult(nested, 1), /KSÜ Mühendislik/);
});

test("site names resolve through Turkish aliases", () => {
	assert.equal(resolveSite("dergipark")?.id, "dergipark");
	assert.equal(resolveSite("YÖK Tez")?.id, "yoktez");
	assert.equal(resolveSite("yoktez")?.id, "yoktez");
	assert.equal(resolveSite("TR Dizin")?.id, "trdizin");
	assert.equal(resolveSite("s2")?.id, "semanticscholar");
	assert.equal(resolveSite("bütünlük")?.id, "integrity");
	assert.equal(resolveSite("hepsi")?.id, "merge");
	assert.equal(resolveSite("bilinmeyen-site"), undefined);
});

test("a site-specific invocation splits site and query, and a bare phrase stays a query", () => {
	assert.deepEqual(splitSearchInvocation("dergipark context"), { site: "dergipark", query: "context" });
	assert.deepEqual(splitSearchInvocation("  yoktez  makine öğrenmesi "), { site: "yoktez", query: "makine öğrenmesi" });
	assert.deepEqual(splitSearchInvocation("makine öğrenmesi"), { query: "makine öğrenmesi" });
	assert.deepEqual(splitSearchInvocation(""), { query: "" });
});

test("/arama without a site opens the picker and pre-fills the chosen source", async () => {
	const h = harness({ selectResult: "trdizin — TR Dizin: ULAKBİM'in Türkçe dergi dizini." });
	await h.run("");
	assert.equal(h.captured.title, "KATIP Kaynak Araması");
	assert.equal(h.captured.items?.length, SEARCH_SITES.length);
	assert.equal(h.captured.editor, "/arama trdizin ");
	assert.match(h.captured.notes.at(-1)!.message, /sorguyu yazıp Enter/);
});

test("/arama without UI prints the list instead of a picker", async () => {
	const h = harness({ hasUI: false });
	await h.run("");
	assert.equal(h.captured.items, undefined);
	const message = h.captured.notes.at(-1)!.message;
	assert.match(message, /Kullanım: \/arama <kaynak> <sorgu>/);
	for (const site of SEARCH_SITES) assert.match(message, new RegExp(site.id));
});

test("/arama <site> alone offers that site's example in the editor", async () => {
	const h = harness();
	await h.run("yoktez");
	assert.equal(h.captured.editor, "/arama yoktez makine öğrenmesi");
	assert.match(h.captured.notes.at(-1)!.message, /YÖK Tez/);
});

test("/arama <site> <sorgu> runs the site search and posts the result to the transcript", async () => {
	const h = harness();
	await h.run("trdizin makine öğrenmesi");
	assert.deepEqual(h.captured.calls, [{ source: "trdizin", query: "makine öğrenmesi", limit: 3, offset: 0 }]);
	const message = h.captured.messages.at(-1)!;
	assert.equal(message.customType, "katip-arama");
	assert.equal(message.display, true);
	assert.match(message.content, /trdizin/);
	assert.match(message.content, /Deep learning for Turkish morphology/);
	assert.match(message.content, /10\.17780\/ksujes\.1661941/);
	assert.deepEqual(message.details, { source: "trdizin", query: "makine öğrenmesi", returned: 1 });
});

test("a text query to DergiPark searches it directly, since topic mode is now open", async () => {
	const h = harness();
	await h.run("dergipark makine öğrenmesi");
	assert.equal(h.captured.calls.length, 1);
	assert.equal(h.captured.calls[0]!.source, "dergipark");
	assert.equal(h.captured.calls[0]!.query, "makine öğrenmesi");
	assert.match(h.captured.notes.at(-1)!.message, /dergipark makine öğrenmesi/);
});

test("a DOI query still takes the DOI route", async () => {
	const h = harness();
	await h.run("dergipark 10.17780/ksujes.1661941");
	assert.equal(h.captured.calls[0]!.source, "dergipark");
	assert.equal(h.captured.calls[0]!.query, "10.17780/ksujes.1661941");
});

test("a DOI-only site without a fallback explains how to use it", async () => {
	const h = harness();
	// scidb resolves DOIs only and has no text index to borrow.
	await h.run("scidb attention is all you need");
	assert.equal(h.captured.calls.length, 0);
	assert.equal(h.captured.messages.length, 0);
	const note = h.captured.notes.at(-1)!;
	assert.equal(note.type, "error");
	assert.match(note.message, /yalnızca DOI/);
	assert.match(note.message, /\/arama scidb 10\.1038\/nature14539/);
});

test("an unknown site is reported with the list instead of searching", async () => {
	const h = harness();
	await h.run("bilinmeyen-site context");
	// The first token is not a site, so the whole phrase is treated as a query and
	// the picker opens rather than guessing.
	assert.equal(h.captured.calls.length, 0);
	assert.equal(h.captured.title, "KATIP Kaynak Araması");
});

test("a failing search becomes an error notification, not a thrown command", async () => {
	const h = harness({ runner: async () => { throw new Error("YÖK Tez araması reddedildi: HTTP 418."); } });
	await h.run("yoktez makine");
	assert.equal(h.captured.messages.length, 0);
	const note = h.captured.notes.at(-1)!;
	assert.equal(note.type, "error");
	assert.match(note.message, /HTTP 418/);
});

test("a slow search shows a live progress line above the editor and clears it afterwards", async () => {
	// The runner parks on an event instead of a clock, so the assertion is about
	// the state while the call is still awaited, not about elapsed time.
	const gate = new EventEmitter();
	const h = harness({
		hasUI: false,
		runner: async (params) => {
			await once(gate, "go");
			return { source: params.source, mode: "search", totalCount: 0, results: [] };
		},
	});
	const pending = h.run("dergipark makine öğrenmesi");
	// The line is painted before the network call is awaited, so the terminal shows
	// it for the whole wait rather than only after the answer has arrived.
	const during = h.captured.widgets.at(-1)!;
	assert.equal(during.key, "katip-arama");
	const shown = during.content!.join("\n");
	assert.match(shown, /DergiPark aranıyor/);
	assert.match(shown, /"makine öğrenmesi"/);
	assert.match(shown, /uygulama donmadı/);
	assert.match(shown, /\d+ sn/);
	gate.emit("go");
	await pending;
	assert.equal(h.captured.widgets.at(-1)!.content, undefined, "progress line kalıcı kaldı");
});

test("a search that fails clears the progress line instead of leaving it spinning", async () => {
	const h = harness({ runner: async () => { throw new Error("SciDB oturumu yok."); } });
	await h.run("scidb 10.1038/nature14539");
	assert.equal(h.captured.widgets.at(-1)!.content, undefined);
	assert.equal(h.captured.notes.at(-1)!.type, "error");
});

test("the progress line animates in the TUI and stays one static paint over RPC", async () => {
	// RPC clients get a JSON event per setWidget, so an animation there would flood
	// the stream; the terminal gets the spinner instead. The clock is faked so the
	// assertion is about the scheduled interval, not about real elapsed time.
	const paints = async (mode: string, ticks: number): Promise<number> => {
		const gate = new EventEmitter();
		const h = harness({
			hasUI: false,
			mode,
			runner: async (params) => {
				await once(gate, "go");
				return { source: params.source, results: [] };
			},
		});
		const pending = h.run("trdizin konu");
		mock.timers.tick(ticks);
		const during = h.captured.widgets.length;
		gate.emit("go");
		await pending;
		return during;
	};
	mock.timers.enable({ apis: ["setInterval"] });
	try {
		assert.ok(await paints("tui", 350) >= 3, "TUI kipinde ilerleme satırı animasyonlu değil");
		assert.equal(await paints("rpc", 350), 1);
	} finally {
		mock.timers.reset();
	}
});

test("argument completion offers site ids for the first token only", () => {
	const h = harness();
	const complete = h.completions!;
	const all = complete("") as Array<{ value: string; description?: string }>;
	assert.equal(all.length, SEARCH_SITES.length);
	const filtered = complete("der") as Array<{ value: string }>;
	assert.deepEqual(filtered.map((item) => item.value), ["dergipark"]);
	// Turkish folding: "yök" must reach yoktez even though the id is ASCII.
	const turkish = complete("yök") as Array<{ value: string }>;
	assert.deepEqual(turkish.map((item) => item.value), ["yoktez"]);
	// Once a query has started the command stops suggesting.
	assert.equal(complete("dergipark context"), null);
});

test("the list shows authors, venue, identifier and an abstract snippet per hit", () => {
	const rendered = formatSearchResult({
		source: "trdizin",
		mode: "search",
		query: "makine öğrenmesi",
		totalCount: 4266,
		results: [
			{
				title: "A NOVEL APPROACH TO MACHINE LEARNING",
				titleTr: "MAKİNE ÖĞRENMESİNE YENİ BİR YAKLAŞIM",
				year: 2020,
				authors: ["Nurbanu Güzey", "Sibel Tuna"],
				journal: { name: "Namık Kemal Tıp Dergisi" },
				doi: "10.37696/nkmj.660762",
				abstract: "Bu çalışmada federated learning ile gizlilik korunmuştur.",
				pdfViewerUrl: "https://search.trdizin.gov.tr/yayin/pdf/abc",
			},
			{ title: "İkinci", year: 2023, venue: "Dergi", citationCount: 12 },
		],
	});
	assert.match(rendered, /\*\*trdizin\/search\*\* — 2 sonuç \(toplam 4266\) · "makine öğrenmesi"/);
	assert.match(rendered, /1\. \*\*A NOVEL APPROACH TO MACHINE LEARNING\*\* \(2020\)/);
	assert.match(rendered, /Namık Kemal Tıp Dergisi · Nurbanu Güzey, Sibel Tuna · 10\.37696\/nkmj\.660762 · okunabilir: PDF görüntüleyici/);
	assert.match(rendered, /Bu çalışmada federated learning ile gizlilik korunmuştur\./);
	assert.match(rendered, /2\. \*\*İkinci\*\* \(2023\)/);
	assert.match(rendered, /12 atıf/);
	// The next step is spelled out with the real source id and query.
	assert.match(rendered, /\/arama trdizin --oku <no> makine öğrenmesi/);
});

test("a retracted hit is marked in the list", () => {
	const rendered = formatSearchResult({
		source: "trdizin",
		query: "x",
		totalCount: 1,
		results: [{ title: "Şüpheli makale", isRetracted: true }],
	});
	assert.match(rendered, /GERİ ÇEKİLMİŞ/);
});

test("the reading view carries every field, the whole abstract and the links", () => {
	const entry = formatSearchEntry({
		title: "A NOVEL APPROACH TO MACHINE LEARNING",
		titleTr: "MAKİNE ÖĞRENMESİNE YENİ BİR YAKLAŞIM",
		year: 2020,
		authors: ["Nurbanu Güzey", "Sibel Tuna"],
		journal: { name: "Namık Kemal Tıp Dergisi" },
		pages: "1703-1711",
		volume: "28",
		issue: "4",
		language: "İngilizce",
		doi: "10.37696/nkmj.660762",
		trDizinId: "1377886",
		keywords: ["federated learning", "privacy"],
		subjects: ["Fen > Mühendislik"],
		citationCount: 3,
		isOpenAccess: true,
		abstract: "Uzun özet metni burada.",
		pdfViewerUrl: "https://search.trdizin.gov.tr/yayin/pdf/abc",
		doiUrl: "https://doi.org/10.37696/nkmj.660762",
	}, 2, "trdizin");
	assert.match(entry, /^### 2\. A NOVEL APPROACH TO MACHINE LEARNING/);
	assert.match(entry, /_MAKİNE ÖĞRENMESİNE YENİ BİR YAKLAŞIM_/);
	assert.match(entry, /\*\*Yazarlar:\*\* Nurbanu Güzey, Sibel Tuna/);
	assert.match(entry, /\*\*Yayın yeri:\*\* Namık Kemal Tıp Dergisi/);
	assert.match(entry, /\*\*Sayfa:\*\* 1703-1711/);
	assert.match(entry, /\*\*Cilt\/sayı:\*\* 28 \/ 4/);
	assert.match(entry, /DOI: 10\.37696\/nkmj\.660762 · TR Dizin: 1377886/);
	assert.match(entry, /\*\*Anahtar sözcükler:\*\* federated learning, privacy/);
	assert.match(entry, /\*\*Özet\*\*\n\nUzun özet metni burada\./);
	assert.match(entry, /\[PDF görüntüleyici\]\(https:\/\/search\.trdizin\.gov\.tr\/yayin\/pdf\/abc\)/);
	assert.doesNotMatch(entry, /tam metin bağlantısı vermedi/);
});

test("a nested issue object renders as volume / number, not [object Object]", () => {
	const entry = formatSearchEntry({
		title: "Kayıt",
		issue: { volume: "28", number: "4", year: "2025" },
		abstract: "Özet.",
	}, 1, "trdizin");
	assert.match(entry, /\*\*Cilt\/sayı:\*\* 28 \/ 4/);
	assert.doesNotMatch(entry, /object Object/);
	// A flat `volume`/`issue` pair from another index still works.
	const flat = formatSearchEntry({ title: "Kayıt", volume: "12", issue: "3", abstract: "Özet." }, 1, "crossref");
	assert.match(flat, /\*\*Cilt\/sayı:\*\* 12 \/ 3/);
});

test("a record with no abstract or link says so instead of showing empty headings", () => {
	const entry = formatSearchEntry({ title: "Yalnızca künye", year: 2020, trDizinId: "9" }, 1, "trdizin");
	assert.match(entry, /Bu kayıtta özet yok/);
	assert.match(entry, /trdizin bu kayıt için tam metin bağlantısı vermedi/);
});

test("rowLinks and readTarget prefer a PDF over a landing page", () => {
	const row = {
		pdfUrl: "https://example.org/paper.pdf",
		pdfViewerUrl: "https://example.org/viewer",
		doiUrl: "https://doi.org/10.1/x",
		url: "https://example.org/record",
	};
	assert.deepEqual(rowLinks(row).map((link) => link.label), ["PDF", "PDF görüntüleyici", "Kayıt", "DOI"]);
	assert.equal(readTarget(row), "https://example.org/paper.pdf");
	assert.equal(readTarget({ url: "https://example.org/record" }), undefined);
	// An arXiv id becomes a link even when the source only returned the id.
	assert.equal(readTarget({ arxivId: "2309.08600" }), "https://arxiv.org/abs/2309.08600");
});

test("--oku is parsed out of the invocation and defaults to the first hit", () => {
	assert.deepEqual(splitSearchInvocation("trdizin --oku 2 makine öğrenmesi"), { site: "trdizin", query: "makine öğrenmesi", read: 2 });
	assert.deepEqual(splitSearchInvocation("trdizin makine öğrenmesi --oku 3"), { site: "trdizin", query: "makine öğrenmesi", read: 3 });
	assert.deepEqual(splitSearchInvocation("trdizin --oku makine öğrenmesi"), { site: "trdizin", query: "makine öğrenmesi", read: 1 });
	assert.deepEqual(splitSearchInvocation("trdizin makine"), { site: "trdizin", query: "makine" });
});

test("--oku reads the chosen hit with a larger abstract cap and offers the full text", async () => {
	const calls: Array<{ source: string; query: string; limit?: number; abstractChars?: number }> = [];
	const h = harness({
		runner: async (params) => {
			calls.push(params);
			if (params.source === "trdizin" && params.query.startsWith("trdizin_doi:")) {
				return {
					source: "trdizin",
					mode: "doi",
					totalCount: 1,
					results: [{ title: "A NOVEL APPROACH", year: 2020, doi: "10.1/x", abstract: "Tam özet.", pdfUrl: "https://example.org/a.pdf" }],
				};
			}
			return {
				source: params.source,
				mode: "search",
				totalCount: 30,
				results: [
					{ title: "Birinci", year: 2021 },
					{ title: "İkinci", year: 2022, doi: "10.1/x" },
				],
			};
		},
		confirmResult: true,
	});
	await h.run("trdizin --oku 2 makine öğrenmesi");

	// The list request asks for a read window, then the DOI route fetches the full record.
	assert.equal(calls[0]!.source, "trdizin");
	assert.equal(calls[0]!.abstractChars, 4000);
	assert.ok((calls[0]!.limit ?? 0) >= 2);
	assert.match(calls[1]!.query, /^trdizin_doi:10\.1\/x$/);

	const message = h.captured.messages.at(-1)!;
	assert.match(message.content, /### 2\. A NOVEL APPROACH/);
	assert.match(message.content, /Tam özet\./);
	assert.deepEqual((message.details as Record<string, unknown>).fullText, "https://example.org/a.pdf");
	// The confirm was accepted, so a turn asks the model to read the paper itself.
	assert.equal(h.captured.userMessages.length, 1);
	assert.match(h.captured.userMessages[0]!, /https:\/\/example\.org\/a\.pdf/);
});

test("declining the confirm keeps the abstract and starts no turn", async () => {
	const h = harness({
		runner: async (params) => ({
			source: params.source,
			mode: "search",
			totalCount: 5,
			results: [{ title: "Kayıt", abstract: "Özet.", pdfUrl: "https://example.org/p.pdf" }],
		}),
		confirmResult: false,
	});
	await h.run("trdizin --oku 1 konu");
	assert.equal(h.captured.userMessages.length, 0);
	assert.match(h.captured.notes.at(-1)!.message, /Tam metin okunmadı/);
});

test("--oku past the end of the list explains how to see the list", async () => {
	const h = harness({
		runner: async (params) => ({ source: params.source, mode: "search", totalCount: 1, results: [{ title: "Tek" }] }),
	});
	await h.run("trdizin --oku 7 konu");
	assert.equal(h.captured.messages.length, 0);
	const note = h.captured.notes.at(-1)!;
	assert.equal(note.type, "warning");
	assert.match(note.message, /7\. sonuç yok/);
	assert.match(note.message, /\/arama trdizin konu/);
});

test("after a search the picker opens the chosen hit", async () => {
	const h = harness({
		selectResult: "2 — İkinci kayıt",
		runner: async (params) => ({
			source: params.source,
			mode: "search",
			totalCount: 2,
			results: [
				{ title: "Birinci kayıt", abstract: "Birinci özet." },
				{ title: "İkinci kayıt", abstract: "İkinci özet.", pdfUrl: "https://example.org/2.pdf" },
			],
		}),
	});
	await h.run("trdizin konu");
	// First message is the list, second is the opened record.
	assert.equal(h.captured.messages.length, 2);
	assert.match(h.captured.messages[0]!.content, /sonuç/);
	assert.match(h.captured.messages[1]!.content, /### 2\./);
	assert.equal(h.captured.confirmTitles.at(-1), "Tam metin okunsun mu?");
});

test("closing the picker ends the command without opening anything", async () => {
	const h = harness({ selectResult: "— Kapat" });
	await h.run("trdizin konu");
	assert.equal(h.captured.messages.length, 1);
	assert.equal(h.captured.userMessages.length, 0);
});

test("an empty result explains itself with the source note", () => {
	const rendered = formatSearchResult({ source: "yoktez", mode: "search", totalCount: 0, results: [], note: "Tek sözcüklü bir sorgu deneyin." });
	assert.match(rendered, /0 sonuç/);
	assert.match(rendered, /Tek sözcüklü bir sorgu deneyin/);
});

test("--sayfa picks the page out of the invocation", () => {
	assert.deepEqual(splitSearchInvocation("trdizin --sayfa 3 makine öğrenmesi"), { site: "trdizin", query: "makine öğrenmesi", page: 3 });
	assert.deepEqual(splitSearchInvocation("trdizin makine --page=2"), { site: "trdizin", query: "makine", page: 2 });
	assert.deepEqual(splitSearchInvocation("trdizin makine"), { site: "trdizin", query: "makine" });
});

test("the default page is ten rows starting at offset 0", async () => {
	const h = harness({ limit: null });
	await h.run("trdizin makine öğrenmesi");
	assert.equal(h.captured.calls[0]!.limit, 10);
	assert.equal(h.captured.calls[0]!.offset, 0);
});

test("--sayfa asks for that page's window and numbers its rows absolutely", async () => {
	const h = harness({
		limit: null,
		runner: async (params) => ({
			source: params.source,
			mode: "search",
			query: params.query,
			totalCount: 1372,
			returned: 10,
			results: Array.from({ length: 10 }, (_, i) => ({ title: `Makale ${i + 1}` })),
		}),
	});
	await h.run("trdizin --sayfa 3 makine öğrenmesi");
	assert.equal(h.captured.calls[0]!.limit, 10);
	assert.equal(h.captured.calls[0]!.offset, 20);
	const content = h.captured.messages.at(-1)!.content;
	assert.match(content, /21\. \*\*Makale 1\*\*/);
	assert.match(content, /21\.–30\. sonuç \(toplam 1372\) · sayfa 3 · "makine öğrenmesi"/);
});

test("the next-page hint appears only while the total holds more rows", async () => {
	const h = harness({ limit: null });
	await h.run("trdizin makine");
	const content = h.captured.messages.at(-1)!.content;
	assert.match(content, /Sonraki sayfa: \/arama trdizin --sayfa 2 makine/);
	assert.doesNotMatch(content, /Önceki sayfa/);
	// A page that already holds every hit offers no next step.
	const whole = formatSearchResult({
		source: "trdizin",
		mode: "search",
		query: "makine",
		totalCount: 10,
		returned: 10,
		results: Array.from({ length: 10 }, (_, i) => ({ title: `Makale ${i + 1}` })),
	}, 10);
	assert.doesNotMatch(whole, /Sonraki sayfa/);
});

test("a later page on a non-pageable source asks for nothing and says why", async () => {
	const h = harness();
	await h.run("arxiv --sayfa 2 2309.08600");
	assert.equal(h.captured.calls.length, 0);
	assert.equal(h.captured.messages.length, 0);
	const note = h.captured.notes.at(-1)!;
	assert.equal(note.type, "error");
	assert.match(note.message, /arXiv sayfalama desteklemiyor/);
	assert.match(note.message, /dergipark/);
});

test("picking the next page re-runs the search for that page", async () => {
	const h = harness({
		limit: null,
		selectResults: ["Sonraki sayfa →", "— Kapat"],
		runner: async (params) => ({
			source: params.source,
			mode: "search",
			query: params.query,
			totalCount: 25,
			returned: 10,
			results: Array.from({ length: 10 }, (_, i) => ({ title: `Makale ${i + 1}` })),
		}),
	});
	await h.run("trdizin makine");
	assert.equal(h.captured.calls.length, 2);
	assert.equal(h.captured.calls[0]!.offset, 0);
	assert.equal(h.captured.calls[1]!.offset, 10);
	const items = h.captured.items!;
	assert.ok(items.includes("Sonraki sayfa →"));
	assert.ok(items.includes("← Önceki sayfa"));
	assert.ok(items.some((item) => item.startsWith("11 — ")), "sayfa 2 satırları mutlak numaralanmadı");
});

test("--oku keeps reading the absolute row number across pages", async () => {
	const h = harness({
		limit: null,
		runner: async (params) => ({
			source: params.source,
			mode: "search",
			query: params.query,
			totalCount: 40,
			returned: 12,
			results: Array.from({ length: 12 }, (_, i) => ({ title: `Kayıt ${i + 1}`, abstract: "Özet." })),
		}),
	});
	await h.run("trdizin --oku 12 makine");
	assert.equal(h.captured.calls[0]!.abstractChars, 4000);
	assert.match(h.captured.messages.at(-1)!.content, /### 12\. Kayıt 12/);
});

test("the site list is one aligned line per source", () => {
	const lines = siteListLines();
	assert.equal(lines.length, SEARCH_SITES.length);
	for (const line of lines) assert.match(line, /^\S+\s{2,}.+ — .+$/);
});

test("the open access sources are listed with their own modes", () => {
	const doaj = resolveSite("doaj");
	const core = resolveSite("core");
	const unpaywall = resolveSite("unpaywall");
	assert.deepEqual(doaj?.modes, ["topic", "doi"]);
	assert.equal(doaj?.pageable, true);
	assert.deepEqual(core?.modes, ["topic", "doi"]);
	assert.equal(core?.pageable, true);
	// Unpaywall has no topic index and no paging: one DOI, one record.
	assert.deepEqual(unpaywall?.modes, ["doi"]);
	assert.equal(unpaywall?.pageable, false);
	// arXiv takes IDs and DOIs; the DOI is resolved to an ID by the tool.
	assert.deepEqual(resolveSite("arxiv")?.modes, ["id", "doi"]);
});

test("an arXiv id is still accepted now that the source also takes DOIs", async () => {
	const h = harness();
	await h.run("arxiv 1810.04805");
	assert.deepEqual(h.captured.calls, [{ source: "arxiv", query: "1810.04805", limit: 3, offset: 0 }]);
	assert.equal(h.captured.notes.some((note) => note.type === "error"), false);
});

test("an arXiv DOI passes the gate and reaches the source", async () => {
	const h = harness();
	await h.run("arxiv 10.18653/v1/N19-1423");
	assert.deepEqual(h.captured.calls, [{ source: "arxiv", query: "10.18653/v1/N19-1423", limit: 3, offset: 0 }]);
	assert.equal(h.captured.notes.some((note) => note.type === "error"), false);
});

test("a DOI URL is accepted by Unpaywall and a topic query is refused", async () => {
	const accepted = harness();
	await accepted.run("unpaywall https://doi.org/10.1186/s12937-016-0130-8");
	assert.deepEqual(accepted.captured.calls, [{ source: "unpaywall", query: "https://doi.org/10.1186/s12937-016-0130-8", limit: 3, offset: 0 }]);

	const refused = harness();
	await refused.run("unpaywall undenatured collagen");
	assert.equal(refused.captured.calls.length, 0);
	const note = refused.captured.notes.at(-1)!;
	assert.equal(note.type, "error");
	assert.match(note.message, /yalnızca DOI/);
	assert.match(note.message, /10\.1186\/s12937-016-0130-8/);
});
