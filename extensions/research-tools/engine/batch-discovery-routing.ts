import { foldTurkish } from "../../../scripts/lib/research/index.mjs";
import type { ScienceDatabaseSource } from "../databases/science-databases.js";

export type DiscoveryDomainHint = "auto" | "general" | "biomed" | "cs" | "education" | "social";

export const DEFAULT_CHANNEL_TIMEOUT_MS = 15_000;

export interface DiscoveryChannelPlanInput<T extends string = ScienceDatabaseSource> {
	requestedChannels: readonly T[];
	explicitChannels: boolean;
	domainHint?: DiscoveryDomainHint;
	topic?: string;
	englishQuery: string;
	turkishDirect?: string;
}

export interface SkippedDiscoveryChannel<T extends string = ScienceDatabaseSource> {
	channel: T;
	reason: string;
}

export interface DiscoveryChannelPlan<T extends string = ScienceDatabaseSource> {
	activeChannels: T[];
	skippedChannels: Array<SkippedDiscoveryChannel<T>>;
}

const CORE_MULTI_DOMAIN_CHANNELS = new Set<string>([
	"semanticscholar",
	"openalex",
	"crossref",
	"doaj",
	"core",
	"openaire",
]);

const TURKISH_CHANNELS = new Set<string>(["trdizin", "yoktez", "dergipark", "harman"]);

const CS_ACRONYM_RE =
	/\b(?:AI|ML|NLP|LLM|LLMs|VLM|VLMs|RAG|RLHF|LoRA|QLoRA|GPU|GPUs|CPU|CPUs|TPU|FPGA|VLSI|ASIC|CUDA|API|APIs|SDK|SQL|NoSQL|CLI|HTTP|HTTPS|TCP|UDP|REST|GraphQL|gRPC|HTML|CSS|JSON|YAML|OCR|HCI|IoT|BERT|GPT|T5|ViT|GAN|VAE|SVM|KNN|CNN|RNN|LSTM|GNN|MCTS)\b/u;

const CS_PHRASE_RE =
	/\b(?:computer science|artificial intelligence|machine learning|deep learning|neural network\w*|transformer\w*|attention mechanism\w*|quantization|large language model\w*|foundation model\w*|natural language processing|computational linguistic\w*|information retrieval|recommender system\w*|computer vision|reinforcement learning|supervised learning|unsupervised learning|self-supervised|transfer learning|federated learning|continual learning|fine-tuning|finetuning|tokenization|tokenizer\w*|word embedding\w*|text embedding\w*|sentence embedding\w*|vector embedding\w*|vector database\w*|diffusion model\w*|generative model\w*|multi-agent|autonomous agent\w*|software engineering|software architecture|source code|static analysis|program synthesis|formal verification|model checking|type system\w*|compiler\w*|programming language\w*|operating system\w*|distributed system\w*|microservice\w*|kubernetes|docker|cloud computing|serverless|database\w*|query optimization|index structure\w*|data structure\w*|algorithm\w*|graph theory|complexity theory|cryptograph\w*|cryptanalys\w*|cybersecurity|intrusion detection|malware|ransomware|blockchain|smart contract\w*|zero-knowledge|parallel computing|cache coherence|microarchitecture|instruction set|bioinformatics|computational biology|chemoinformatics|health informatics|medical imaging|python|typescript|javascript|bilgisayar bilim\w*|yapay zeka|makine ogren\w*|derin ogren\w*|sinir ag\w*|dogal dil isleme|buyuk dil model\w*|nicemleme|algoritma\w*|yazilim\w*|veritabani|veri tabani|dagitik sistem\w*|siber guvenlik|kriptografi|blokzincir|programlama|derleyici|isletim sistem\w*|bulut bilisim|goruntu isleme|bilgi erisim|veri madenciligi|hesaplamali|matematik|optimizasyon)\b/u;

const EDUCATION_ACRONYM_RE = /\b(?:STEM(?!\s*cell)|MOOC|ESL|EFL|L2)\b/u;

const EDUCATION_PHRASE_RE =
	/\b(?:education\w*|pedagog\w*|didactic\w*|teach\w*|student\w*|pupil\w*|school\w*|preschool\w*|kindergarten\w*|elementary\w*|secondary\w*|k-12|higher education|undergraduate\w*|classroom\w*|curricul\w*|syllabus\w*|instructional|tutoring|mentoring|homework|literacy|numeracy|dyslexia|academic achievement|e-learning|elearning|blended learning|distance learning|online learning|flipped classroom|problem-based learning|cooperative learning|learning outcome\w*|learning analytics|learning environment\w*|learning disabilit\w*|special education|inclusive education|vocational training|edtech|mooc\w*|egitim\w*|ogretim\w*|ogretmen\w*|ogrenci\w*|okul\w*|okuryazarlik|okudugunu anlama|mufredat\w*|ders kitabi|ders program\w*|derslik\w*|sinif ici|sinif yonetim\w*|sinif ogretmen\w*|yuksekogretim\w*|ilkogretim\w*|ilkokul\w*|ortaokul\w*|lise\w*|pedagoji\w*|akademik basari|uzaktan egitim|ozel egitim|sinav kaygi\w*)\b/u;

const CLINICAL_ACRONYM_RE = /\b(?:RCT|RCTs|CGRP|EPA|DHA|5-HT1F|HbA1c|ICU|MRI|EEG|ECG|FDA|EMA|WHO)\b/u;

const CLINICAL_PHRASE_RE =
	/\b(?:clinical\w*|trial\w*|patient\w*|disease\w*|disorder\w*|syndrome\w*|symptom\w*|therap\w*|treatment\w*|drug\w*|medication\w*|pharmaceutic\w*|pharmacolog\w*|pharmacokinet\w*|pharmacodynam\w*|dosage\w*|dose\w*|placebo\w*|randomiz\w*|randomis\w*|cohort\w*|diagnos\w*|prognos\w*|surger\w*|surgical\w*|cancer\w*|tumor\w*|tumour\w*|oncolog\w*|cardio\w*|diabet\w*|insulin\w*|migraine\w*|migren\w*|headache\w*|neurolog\w*|psychiatr\w*|depress\w*|anxiety\w*|alzheimer\w*|parkinson\w*|stroke\w*|hypertension|asthma|covid\w*|sars-cov-2|vaccin\w*|infecti\w*|antibiotic\w*|antiviral\w*|biomarker\w*|biops\w*|hospital\w*|physician\w*|nurs\w*|medic\w*|biomed\w*|health\w*|epidemiolog\w*|mortalit\w*|morbidit\w*|adverse event\w*|efficacy|drug safety|patient safety|clinical safety|prophylax\w*|profilaksi\w*|supplement\w*|vitamin\w*|omega-3|gepant\w*|receptor\w*|sleep\w*|insomnia\w*|chronic pain|acute pain|pain relief|pain management|neuropathic pain|rehabilitat\w*|pregnan\w*|pediatric\w*|geriatric\w*|obesit\w*|microbiom\w*|immun\w*|inflammat\w*|gene therapy|stem cell\w*|klinik\w*|hasta\w*|hastalik\w*|tedavi\w*|ilac\w*|doz\w*|plasebo\w*|tani\w*|teshis\w*|cerrahi\w*|kanser\w*|diyabet\w*|bas agrisi|noroloji\w*|psikiyatri\w*|depresyon\w*|anksiyete\w*|asi\w*|enfeksiyon\w*|antibiyotik\w*|biyobelirtec\w*|hastane\w*|tibbi\w*|saglik\w*|epidemiyoloji\w*|mortalite\w*|yan etki\w*|etkinlik\w*|guvenlilik\w*|takviye\w*|uyku\w*|agri\w*|rehabilitasyon\w*|gebelik\w*|obezite\w*|enflamasyon\w*|bagisiklik\w*|nct\d+)\b/u;

const NON_CLINICAL_DISCIPLINE_RE =
	/\b(?:econom\w*|macroeconom\w*|microeconom\w*|monetary policy|fiscal policy|inflation|stock market|corporate finance|accounting|sociolog\w*|anthropolog\w*|political science|geopolitic\w*|international relations|archaeolog\w*|philosoph\w*|theolog\w*|astrophysic\w*|cosmolog\w*|condensed matter|quantum computing|quantum mechanics|civil engineering|mechanical engineering|aerospace engineering|iktisat\w*|ekonomi\w*|sosyoloji\w*|felsefe\w*|tarihsel\w*|siyaset bilimi)\b/u;

const SOCIAL_BEHAVIORAL_OSF_RE =
	/\b(?:psycholog\w*|psychiatr\w*|cognit\w*|behavio\w*|mental health|sleep|memory|emotion\w*|perception|social\w*|sociolog\w*|econom\w*|polic\w*|politic\w*|media|journalis\w*|communicat\w*|linguist\w*|anthropolog\w*|educat\w*|pedagog\w*|student\w*|school\w*|teach\w*|survey\w*|questionnaire\w*|qualitative|ethnograph\w*|ethic\w*|fairness|bias|human-computer|\bhci\b|reproducib\w*|open science|replication|pre-registr\w*|preregistr\w*|meta-science|metascience|voting|electoral|polarization|psikoloji\w*|bilissel\w*|davranis\w*|hafiza|bellek|uyku|sosyal\w*|sosyoloji\w*|egitim\w*|ogrenci\w*|anket\w*|nitel\w*|etik\w*|acik bilim\w*)\b/u;

const PURE_CLINICAL_PHARMA_RE =
	/\b(?:pharmacol\w*|pharmacokinet\w*|pharmacodynam\w*|gepant\w*|monoclonal antibod\w*|dosage\w*|dose-response|placebo-controlled|randomized controlled|phase (?:i|ii|iii|iv|1|2|3|4)|chemotherapy|radiotherapy|biops\w*|histolog\w*|cytotox\w*|molecular docking|in vitro|in vivo|receptor antagonist\w*|agonist\w*|prophylax\w*|profilaksi\w*|farmakoloji\w*|ilac\w*|doz\w*|plasebo\w*)\b/u;

const PURE_CLINICAL_ACRONYM_RE = /\b(?:CGRP|5-HT1F|NCT\d+)\b/u;

const PURE_HARDWARE_CS_RE =
	/\b(?:fpga|vlsi|asic|verilog|vhdl|rtl|microarchitecture|cache coherence|instruction set|transistor\w*|semiconductor\w*|logic synthesis|dram|sram|cmos|pcb|firmware|kernel driver\w*|donanim\w*|mikromimari\w*)\b/u;

/**
 * Üst iptal sinyali ile kanal düzeyi zaman aşımını birleştirir.
 * Node sürümünde `AbortSignal.timeout`/`AbortSignal.any` yoksa temizlenen `setTimeout` yedeğine düşer.
 */
export function composeChannelSignal(parentSignal?: AbortSignal, timeoutMs = DEFAULT_CHANNEL_TIMEOUT_MS): AbortSignal {
	if (parentSignal?.aborted) return parentSignal;

	const effectiveTimeoutMs =
		typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs >= 0
			? timeoutMs
			: DEFAULT_CHANNEL_TIMEOUT_MS;

	const statics = AbortSignal as unknown as {
		any?: (signals: AbortSignal[]) => AbortSignal;
		timeout?: (ms: number) => AbortSignal;
	};

	let timeoutSignal: AbortSignal;
	if (typeof statics.timeout === "function") {
		timeoutSignal = statics.timeout(effectiveTimeoutMs);
	} else {
		const timerController = new AbortController();
		const timer = setTimeout(() => {
			timerController.abort(new DOMException("Kanal zaman aşımı", "TimeoutError"));
		}, effectiveTimeoutMs);
		(timer as { unref?: () => void }).unref?.();
		parentSignal?.addEventListener("abort", () => clearTimeout(timer), {
			once: true,
			signal: timerController.signal,
		});
		timeoutSignal = timerController.signal;
	}

	if (!parentSignal) return timeoutSignal;
	if (typeof statics.any === "function") return statics.any([parentSignal, timeoutSignal]);

	const combined = new AbortController();
	const forward = (event: Event) => {
		const source = event.target;
		combined.abort(source instanceof AbortSignal ? source.reason : undefined);
	};
	const opts = { once: true, signal: combined.signal } as const;
	if (parentSignal.aborted) combined.abort(parentSignal.reason);
	else parentSignal.addEventListener("abort", forward, opts);
	if (timeoutSignal.aborted) combined.abort(timeoutSignal.reason);
	else timeoutSignal.addEventListener("abort", forward, opts);
	return combined.signal;
}

/**
 * Konu alanına göre yalnızca dar uzmanlık silolarını (`dblp`, `eric`, `clinicaltrials`, `osf`)
 * eler; çekirdek çok-alanlı kanallar ile Türkçe kanallara asla dokunmaz.
 */
export function resolveDiscoveryChannelPlan<T extends string = ScienceDatabaseSource>(
	input: DiscoveryChannelPlanInput<T>,
): DiscoveryChannelPlan<T> {
	if (input.explicitChannels === true || input.domainHint === "general") {
		return {
			activeChannels: [...input.requestedChannels],
			skippedChannels: [],
		};
	}

	const rawText = [input.topic, input.englishQuery, input.turkishDirect].filter(Boolean).join(" ").trim();
	const foldedText = foldTurkish(rawText).toLowerCase();
	const hint = input.domainHint ?? "auto";

	const hasCs = hint === "cs" || CS_ACRONYM_RE.test(rawText) || CS_PHRASE_RE.test(foldedText);
	const hasEducation = hint === "education" || EDUCATION_ACRONYM_RE.test(rawText) || EDUCATION_PHRASE_RE.test(foldedText);
	const hasClinical = hint === "biomed" || CLINICAL_ACRONYM_RE.test(rawText) || CLINICAL_PHRASE_RE.test(foldedText);
	const hasSocialOrBehavioral =
		hint === "social" || hint === "education" || SOCIAL_BEHAVIORAL_OSF_RE.test(foldedText);
	const hasNonClinical =
		hint === "cs" ||
		hint === "education" ||
		hint === "social" ||
		hasCs ||
		hasEducation ||
		hasSocialOrBehavioral ||
		NON_CLINICAL_DISCIPLINE_RE.test(foldedText);
	const hasPureClinicalPharma =
		PURE_CLINICAL_ACRONYM_RE.test(rawText) || PURE_CLINICAL_PHARMA_RE.test(foldedText);
	const hasPureHardwareCs = PURE_HARDWARE_CS_RE.test(foldedText);

	const activeChannels: T[] = [];
	const skippedChannels: Array<SkippedDiscoveryChannel<T>> = [];

	for (const channel of input.requestedChannels) {
		const id = channel.trim().toLowerCase();
		if (CORE_MULTI_DOMAIN_CHANNELS.has(id) || TURKISH_CHANNELS.has(id)) {
			activeChannels.push(channel);
			continue;
		}
		if (id === "dblp" && !hasCs) {
			skippedChannels.push({ channel, reason: "konu alanı dışı (bilgisayar bilimleri)" });
			continue;
		}
		if (id === "eric" && !hasEducation) {
			skippedChannels.push({ channel, reason: "konu alanı dışı (eğitim bilimleri)" });
			continue;
		}
		if (id === "clinicaltrials" && !hasClinical && hasNonClinical) {
			skippedChannels.push({ channel, reason: "konu alanı dışı (klinik çalışmalar)" });
			continue;
		}
		if (id === "osf" && !hasSocialOrBehavioral && (hasPureClinicalPharma || hasPureHardwareCs)) {
			skippedChannels.push({ channel, reason: "konu alanı dışı (sosyal/davranışsal ve açık bilim ön baskıları)" });
			continue;
		}
		activeChannels.push(channel);
	}

	return { activeChannels, skippedChannels };
}
