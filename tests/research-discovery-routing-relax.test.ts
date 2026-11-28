import { afterEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";

import {
	STRICT_AND_RELAX_CHANNELS,
	buildSecondaryRelaxedQuery,
	relaxLongQuery,
	shouldRelaxChannel,
} from "../extensions/research-tools/engine/batch-discovery-relax.js";
import {
	DEFAULT_CHANNEL_TIMEOUT_MS,
	composeChannelSignal,
	resolveDiscoveryChannelPlan,
} from "../extensions/research-tools/engine/batch-discovery-routing.js";

const ALL_20_CHANNELS = [
	"semanticscholar",
	"openalex",
	"crossref",
	"pubmed",
	"europepmc",
	"biorxiv",
	"medrxiv",
	"doaj",
	"core",
	"trdizin",
	"yoktez",
	"dergipark",
	"harman",
	"openaire",
	"datacite",
	"osf",
	"zenodo",
	"clinicaltrials",
	"dblp",
	"eric",
] as const;

const CORE_AND_TURKISH = [
	"semanticscholar",
	"openalex",
	"crossref",
	"doaj",
	"core",
	"openaire",
	"trdizin",
	"yoktez",
	"dergipark",
	"harman",
] as const;

const signalStatics = AbortSignal as unknown as { timeout?: (ms: number) => AbortSignal };
const originalTimeout = signalStatics.timeout;

afterEach(() => {
	mock.timers.reset();
	signalStatics.timeout = originalTimeout;
});

describe("batch-discovery-relax", () => {
	it("matches STRICT_AND_RELAX_CHANNELS and shouldRelaxChannel", () => {
		for (const ch of ["semanticscholar", "pubmed", "europepmc", "biorxiv", "medrxiv", "yoktez", "dblp"]) {
			assert.equal(STRICT_AND_RELAX_CHANNELS.has(ch), true, `${ch} should be in STRICT_AND_RELAX_CHANNELS`);
			assert.equal(shouldRelaxChannel(ch), true, `${ch} should relax`);
		}
		assert.equal(shouldRelaxChannel("  PubMed "), true);
		for (const ch of ["openalex", "crossref", "doaj", "core", "trdizin", "dergipark", "harman", "eric", "clinicaltrials", "osf"]) {
			assert.equal(shouldRelaxChannel(ch), false, `${ch} should not relax`);
		}
	});

	it("disqualifies bare 4-digit years and generic fillers while prioritizing domain acronyms and specific nouns", () => {
		const migraineQuery = "migraine treatment gepant CGRP 2026";
		const migraineFirst = relaxLongQuery(migraineQuery);
		const migraineSecond = buildSecondaryRelaxedQuery(migraineQuery, migraineFirst);
		assert.notEqual(migraineSecond, "migraine 2026");
		assert.equal(migraineSecond, "migraine CGRP");

		const trMigraineQuery = "migren profilaksisi yeni ilaçlar";
		const trFirst = relaxLongQuery(trMigraineQuery);
		const trSecond = buildSecondaryRelaxedQuery(trMigraineQuery, trFirst);
		assert.notEqual(trSecond, "migren ilaçlar");
		assert.notEqual(trSecond, "migren yeni");
		assert.equal(trSecond, "migren profilaksisi");

		// Mevcut regresyon durumları ile tam uyum
		assert.equal(relaxLongQuery("salmon oil cat coat skin omega-3"), "salmon oil cat");
		assert.equal(buildSecondaryRelaxedQuery("salmon oil cat coat skin omega-3", "salmon oil cat"), "salmon omega-3");
		assert.equal(relaxLongQuery("kedi ve tüy için somon yağı sağlığı"), "kedi tüy somon");
		assert.equal(buildSecondaryRelaxedQuery("kedi ve tüy için somon yağı sağlığı", "kedi tüy somon"), "kedi yağı");

		// Reseptör / kimyasal kısaltmalar ve çoklu genel dolgu sözcükleri
		assert.equal(
			buildSecondaryRelaxedQuery("acute migraine lasmiditan 5-HT1F agonist trial", "acute migraine lasmiditan"),
			"acute 5-HT1F",
		);
		const epaDhaSecond = buildSecondaryRelaxedQuery("fish oil supplement EPA DHA effects 2025", "fish oil supplement");
		assert.ok(epaDhaSecond === "fish EPA" || epaDhaSecond === "fish DHA");
		assert.equal(buildSecondaryRelaxedQuery("migraine treatment study trial 2026", "migraine treatment study"), null);

		// Operatörlü veya kısa sorgularda null döner
		assert.equal(relaxLongQuery("short query"), null);
		assert.equal(relaxLongQuery('"exact phrase" one two three'), null);
	});
});

describe("batch-discovery-routing", () => {
	it("keeps all channels when explicitChannels is true or domainHint is general", () => {
		const explicitPlan = resolveDiscoveryChannelPlan({
			requestedChannels: [...ALL_20_CHANNELS],
			explicitChannels: true,
			domainHint: "biomed",
			topic: "Migraine CGRP gepant",
			englishQuery: "migraine treatment gepant CGRP 2026",
			turkishDirect: "migren profilaksisi yeni ilaçlar",
		});
		assert.equal(explicitPlan.activeChannels.length, ALL_20_CHANNELS.length);
		assert.deepEqual(explicitPlan.skippedChannels, []);

		const generalPlan = resolveDiscoveryChannelPlan({
			requestedChannels: [...ALL_20_CHANNELS],
			explicitChannels: false,
			domainHint: "general",
			topic: "Transformer quantization",
			englishQuery: "transformer attention mechanism quantization LLM",
			turkishDirect: "büyük dil modeli nicemleme",
		});
		assert.equal(generalPlan.activeChannels.length, ALL_20_CHANNELS.length);
		assert.deepEqual(generalPlan.skippedChannels, []);
	});

	it("routes biomed queries by keeping biomed/core/Turkish channels and skipping CS/education/pure-pharma OSF silos", () => {
		const plan = resolveDiscoveryChannelPlan({
			requestedChannels: [...ALL_20_CHANNELS],
			explicitChannels: false,
			topic: "Migrende CGRP antagonistleri",
			englishQuery: "migraine treatment gepant CGRP 2026",
			turkishDirect: "migren profilaksisi yeni ilaçlar",
		});

		const activeNames = new Set<string>(plan.activeChannels);
		for (const required of [...CORE_AND_TURKISH, "pubmed", "europepmc", "biorxiv", "medrxiv", "clinicaltrials", "datacite", "zenodo"]) {
			assert.equal(activeNames.has(required), true, `${required} must stay active`);
		}
		const skippedNames = new Set(plan.skippedChannels.map((entry) => entry.channel));
		assert.equal(skippedNames.has("dblp"), true);
		assert.equal(skippedNames.has("eric"), true);
		assert.equal(skippedNames.has("osf"), true);
		assert.match(plan.skippedChannels.find((s) => s.channel === "dblp")?.reason ?? "", /konu alanı dışı/u);

		// Küçük harfli "ml" (mililitre) makine öğrenmesi (ML) sanılmamalı
		const dosePlan = resolveDiscoveryChannelPlan({
			requestedChannels: ["semanticscholar", "pubmed", "dblp"],
			explicitChannels: false,
			englishQuery: "5 ml heparin dosage prophylaxis",
			turkishDirect: "5 ml heparin dozu profilaksi",
		});
		assert.deepEqual(dosePlan.activeChannels, ["semanticscholar", "pubmed"]);
		assert.equal(dosePlan.skippedChannels[0]?.channel, "dblp");
	});

	it("routes CS queries to keep dblp while skipping eric and clinicaltrials, and keeps osf conservative except pure hardware", () => {
		const llmPlan = resolveDiscoveryChannelPlan({
			requestedChannels: [...ALL_20_CHANNELS],
			explicitChannels: false,
			englishQuery: "transformer attention mechanism quantization LLM",
			turkishDirect: "büyük dil modeli dikkat mekanizması nicemleme",
		});
		assert.equal(llmPlan.activeChannels.includes("dblp"), true);
		assert.equal(llmPlan.activeChannels.includes("osf"), true);
		for (const required of CORE_AND_TURKISH) {
			assert.equal(llmPlan.activeChannels.includes(required), true);
		}
		const llmSkipped = new Set(llmPlan.skippedChannels.map((s) => s.channel));
		assert.equal(llmSkipped.has("eric"), true);
		assert.equal(llmSkipped.has("clinicaltrials"), true);

		const hwPlan = resolveDiscoveryChannelPlan({
			requestedChannels: [...ALL_20_CHANNELS],
			explicitChannels: false,
			domainHint: "cs",
			englishQuery: "FPGA cache coherence VLSI verification",
			turkishDirect: "FPGA önbellek tutarlılığı donanım doğrulama",
		});
		assert.equal(hwPlan.activeChannels.includes("dblp"), true);
		assert.equal(hwPlan.skippedChannels.some((s) => s.channel === "osf"), true);
		assert.equal(hwPlan.skippedChannels.some((s) => s.channel === "clinicaltrials"), true);
	});

	it("routes education and cognitive-social queries appropriately and preserves cross-domain bridges", () => {
		const eduPlan = resolveDiscoveryChannelPlan({
			requestedChannels: [...ALL_20_CHANNELS],
			explicitChannels: false,
			englishQuery: "flipped classroom student reading comprehension pedagogy",
			turkishDirect: "ters yüz sınıf öğrenci okuduğunu anlama pedagojisi",
		});
		assert.equal(eduPlan.activeChannels.includes("eric"), true);
		assert.equal(eduPlan.activeChannels.includes("osf"), true);
		assert.equal(eduPlan.skippedChannels.some((s) => s.channel === "dblp"), true);
		assert.equal(eduPlan.skippedChannels.some((s) => s.channel === "clinicaltrials"), true);

		// Hem bilişsel/psikoloji (OSF) hem uyku/klinik (ClinicalTrials) taşıyan konu her ikisini de korur
		const sleepPlan = resolveDiscoveryChannelPlan({
			requestedChannels: [...ALL_20_CHANNELS],
			explicitChannels: false,
			englishQuery: "sleep memory consolidation",
			turkishDirect: "uyku bellek pekişmesi",
		});
		assert.equal(sleepPlan.activeChannels.includes("osf"), true);
		assert.equal(sleepPlan.activeChannels.includes("clinicaltrials"), true);
		assert.equal(sleepPlan.skippedChannels.some((s) => s.channel === "dblp"), true);
		assert.equal(sleepPlan.skippedChannels.some((s) => s.channel === "eric"), true);

		// Çapraz alan (tıp + yapay zeka): hem dblp hem clinicaltrials aktif kalır
		const bridgePlan = resolveDiscoveryChannelPlan({
			requestedChannels: ["semanticscholar", "dblp", "clinicaltrials", "eric"],
			explicitChannels: false,
			englishQuery: "LLM clinical radiology triage patients",
			turkishDirect: "büyük dil modeli klinik radyoloji triyaj",
		});
		assert.deepEqual(bridgePlan.activeChannels, ["semanticscholar", "dblp", "clinicaltrials"]);
		assert.deepEqual(bridgePlan.skippedChannels, [
			{ channel: "eric", reason: "konu alanı dışı (eğitim bilimleri)" },
		]);
	});

	it("composeChannelSignal respects parent AbortSignal, pre-aborted signals, and timeoutMs", () => {
		assert.equal(DEFAULT_CHANNEL_TIMEOUT_MS, 22_000);

		const preAborted = new AbortController();
		preAborted.abort("kullanıcı iptali");
		const fastSignal = composeChannelSignal(preAborted.signal, 5_000);
		assert.equal(fastSignal.aborted, true);
		assert.equal(fastSignal.reason, "kullanıcı iptali");

		const parent = new AbortController();
		const composed = composeChannelSignal(parent.signal, 10_000);
		assert.equal(composed.aborted, false);
		parent.abort("escape");
		assert.equal(composed.aborted, true);
		assert.equal(composed.reason, "escape");

		// Fallback zaman aşımı yolunu mock.timers ile doğrula
		signalStatics.timeout = undefined;
		mock.timers.enable({ apis: ["setTimeout"] });
		const timeoutOnly = composeChannelSignal(undefined, 250);
		assert.equal(timeoutOnly.aborted, false);
		mock.timers.tick(200);
		assert.equal(timeoutOnly.aborted, false);
		mock.timers.tick(60);
		assert.equal(timeoutOnly.aborted, true);
	});
});
