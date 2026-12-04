import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

type RepoType = "model" | "dataset" | "space";

const HF_API_BASE = "https://huggingface.co/api";
const HF_DATASETS_SERVER_BASE = "https://datasets-server.huggingface.co";
const HF_BASE = "https://huggingface.co";
const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
const DEFAULT_DATASETS_SERVER_TIMEOUT_MS = 8_000;
const DEFAULT_FILE_LIMIT = 200;
const DEFAULT_READ_CHARS = 20_000;
const MAX_READ_CHARS = 60_000;

let hfRequestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS;

/** Test seam: override HF request timeout so timeout/abort tests finish quickly. */
export function setHfRequestTimeoutForTests(ms?: number): void {
	hfRequestTimeoutMs = typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_REQUEST_TIMEOUT_MS;
}
const BLOCKED_FILE_EXTENSIONS = new Set([
	".7z",
	".bin",
	".ckpt",
	".gguf",
	".h5",
	".joblib",
	".onnx",
	".ot",
	".parquet",
	".pt",
	".pth",
	".safetensors",
	".tar",
	".tgz",
	".zip",
]);

function encodeRepoId(repo: string): string {
	const trimmed = repo.trim();
	if (!trimmed) throw new Error("Hugging Face depo kimliği boş olamaz.");
	const parts = trimmed.split("/");
	if (parts.some((part) => !part || part === "." || part === "..")) {
		throw new Error(`Geçersiz Hugging Face depo kimliği: ${repo}`);
	}
	return parts.map((part) => encodeURIComponent(part)).join("/");
}

function encodeHubPath(rawPath: string, allowEmpty: boolean): { cleanPath: string; encodedPath: string } {
	const cleanPath = rawPath.trim().replace(/^\/+|\/+$/g, "");
	if (!cleanPath) {
		if (allowEmpty) return { cleanPath: "", encodedPath: "" };
		throw new Error("Hugging Face dosya yolu boş olamaz.");
	}
	const parts = cleanPath.split("/");
	if (parts.some((part) => !part || part === "." || part === "..")) {
		throw new Error(`Geçersiz Hugging Face dosya yolu: ${rawPath}`);
	}
	return { cleanPath, encodedPath: parts.map((part) => encodeURIComponent(part)).join("/") };
}

function repoTypeApiSegment(repoType: RepoType): string {
	return repoType === "model" ? "models" : repoType === "dataset" ? "datasets" : "spaces";
}

function repoTypeResolvePrefix(repoType: RepoType): string {
	return repoType === "model" ? "" : repoType === "dataset" ? "datasets/" : "spaces/";
}

function authToken(): string | undefined {
	const token = process.env.HF_TOKEN?.trim() || process.env.HUGGINGFACE_HUB_TOKEN?.trim();
	return token || undefined;
}

function authHeaders(): Record<string, string> {
	const token = authToken();
	return token ? { Authorization: `Bearer ${token}` } : {};
}

function formatHfHttpError(prefix: string, status: number, statusText: string, repoLabel?: string): Error {
	const base = `${prefix}: ${status} ${statusText}`.trim();
	if (status === 401 || status === 403) {
		const target = repoLabel ? ` (${repoLabel})` : "";
		const hint = authToken()
			? `Depo kısıtlı (gated) veya özel olabilir${target}; huggingface.co üzerinden erişim/lisans koşullarını onayladığınızdan ve HF_TOKEN yetkilerinin geçerli olduğundan emin olun.`
			: `Depo kısıtlı (gated) veya özel olabilir${target}; erişim için HF_TOKEN (veya HUGGINGFACE_HUB_TOKEN) ortam değişkenini ayarlayın ve gerekirse huggingface.co üzerinde lisans koşullarını onaylayın.`;
		return new Error(`${base}. ${hint}`);
	}
	return new Error(base);
}

async function withHfTimeout<T>(
	url: string,
	options: { signal?: AbortSignal; timeoutMs?: number; headers?: Record<string, string> },
	consume: (response: Response, signal: AbortSignal) => Promise<T>,
): Promise<T> {
	const timeoutMs = options.timeoutMs ?? hfRequestTimeoutMs;
	const controller = new AbortController();
	let timedOut = false;
	const onAbort = () => controller.abort(options.signal?.reason);
	if (options.signal?.aborted) {
		controller.abort(options.signal.reason);
	} else {
		options.signal?.addEventListener("abort", onAbort, { once: true });
	}
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort(new Error(`Hugging Face isteği ${timeoutMs} ms zaman aşımına uğradı.`));
	}, timeoutMs);
	(timer as { unref?: () => void }).unref?.();
	const abortPromise = new Promise<never>((_resolve, reject) => {
		const fail = () => reject(controller.signal.reason ?? new Error("Aborted"));
		if (controller.signal.aborted) fail();
		else controller.signal.addEventListener("abort", fail, { once: true });
	});
	abortPromise.catch(() => {});
	let response: Response | undefined;
	try {
		response = await Promise.race([
			fetch(url, { headers: options.headers ?? authHeaders(), signal: controller.signal }),
			abortPromise,
		]);
		return await Promise.race([consume(response, controller.signal), abortPromise]);
	} catch (error) {
		await response?.body?.cancel().catch(() => {});
		if (timedOut) throw new Error(`Hugging Face isteği zaman aşımına uğradı (${timeoutMs} ms).`);
		if (options.signal?.aborted) throw new Error("Hugging Face isteği iptal edildi.");
		throw error;
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", onAbort);
	}
}

async function fetchJson(url: string, signal?: AbortSignal, repoLabel?: string, timeoutMs?: number): Promise<unknown> {
	return withHfTimeout(url, { signal, timeoutMs }, async (response) => {
		if (!response.ok) {
			await response.body?.cancel().catch(() => {});
			throw formatHfHttpError("Hugging Face isteği başarısız", response.status, response.statusText, repoLabel);
		}
		const text = await response.text();
		const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
		if (contentType.includes("html") || text.trimStart().startsWith("<")) {
			throw new Error(`Hugging Face JSON yerine HTML yanıtı döndürdü (HTTP ${response.status}).`);
		}
		try {
			return JSON.parse(text);
		} catch {
			throw new Error("Hugging Face geçerli JSON döndürmedi.");
		}
	});
}

async function readBoundedText(
	response: Response,
	maxChars: number,
	signal: AbortSignal,
): Promise<{ text: string; truncated: boolean; streamCut: boolean }> {
	if (!response.body) {
		const text = await response.text();
		return { text, truncated: text.length > maxChars, streamCut: false };
	}
	const reader = response.body.getReader();
	const onAbort = () => {
		void reader.cancel().catch(() => {});
	};
	signal.addEventListener("abort", onAbort, { once: true });
	const decoder = new TextDecoder("utf-8");
	const maxBytes = maxChars * 4 + 4096;
	let text = "";
	let totalBytes = 0;
	let streamCut = false;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			totalBytes += value.byteLength;
			text += decoder.decode(value, { stream: true });
			if (text.length > maxChars || totalBytes > maxBytes) {
				streamCut = true;
				await reader.cancel().catch(() => {});
				break;
			}
		}
		if (!streamCut) text += decoder.decode();
	} finally {
		signal.removeEventListener("abort", onAbort);
		reader.releaseLock();
	}
	return { text, truncated: streamCut || text.length > maxChars, streamCut };
}

function trimText(value: string, maxChars: number): string {
	if (value.length <= maxChars) return value;
	return `${value.slice(0, maxChars)}\n\n[kısaltıldı: ${value.length - maxChars} karakter çıkarıldı]`;
}

function safeNumber(value: number | undefined, fallback: number, max: number): number {
	if (!Number.isFinite(value) || value === undefined) return fallback;
	return Math.max(1, Math.min(Math.floor(value), max));
}

function formatText(value: unknown): string {
	return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

function fileExtension(path: string): string {
	const fileName = path.split("/").pop() ?? "";
	const dotIndex = fileName.lastIndexOf(".");
	return dotIndex >= 0 ? fileName.slice(dotIndex).toLowerCase() : "";
}

function assertReadableHubFile(path: string): void {
	const extension = fileExtension(path);
	if (BLOCKED_FILE_EXTENSIONS.has(extension)) {
		throw new Error(`Büyük veya ikili olabilecek Hugging Face dosyası okunmadı: ${path}`);
	}
}

function extractDatasetInfo(cardData: unknown): unknown {
	if (!cardData || typeof cardData !== "object") return undefined;
	const record = cardData as Record<string, unknown>;
	return record.dataset_info ?? record.dataset_infos;
}

function summarizeDatasetsServerInfo(payload: unknown): Record<string, unknown> | undefined {
	if (!payload || typeof payload !== "object") return undefined;
	const root = payload as Record<string, unknown>;
	const raw = (root.dataset_info && typeof root.dataset_info === "object" ? root.dataset_info : undefined) as Record<string, unknown> | undefined;
	if (!raw) return undefined;
	const entries = "splits" in raw || "features" in raw ? { default: raw } : raw;
	const configs: Record<string, unknown> = {};
	for (const [cfgName, cfgVal] of Object.entries(entries).slice(0, 6)) {
		if (!cfgVal || typeof cfgVal !== "object") continue;
		const cfg = cfgVal as Record<string, unknown>;
		const splitsObj = cfg.splits && typeof cfg.splits === "object" ? (cfg.splits as Record<string, unknown>) : undefined;
		const splits = splitsObj
			? Object.entries(splitsObj).map(([name, val]) => {
					const s = val && typeof val === "object" ? (val as Record<string, unknown>) : {};
					return {
						name: typeof s.name === "string" ? s.name : name,
						...(typeof s.num_examples === "number" ? { num_examples: s.num_examples } : {}),
						...(typeof s.num_bytes === "number" ? { num_bytes: s.num_bytes } : {}),
					};
				})
			: undefined;
		const featuresObj = cfg.features && typeof cfg.features === "object" ? (cfg.features as Record<string, unknown>) : undefined;
		const columns = featuresObj ? Object.keys(featuresObj).slice(0, 50) : undefined;
		configs[cfgName] = {
			...(columns?.length ? { columns, features: featuresObj } : {}),
			...(splits?.length ? { splits } : {}),
			...(typeof cfg.dataset_size === "number" ? { dataset_size: cfg.dataset_size } : {}),
			...(typeof cfg.download_size === "number" ? { download_size: cfg.download_size } : {}),
		};
	}
	const keys = Object.keys(configs);
	if (keys.length === 0) return undefined;
	return { source: "datasets-server/info", configs };
}

function summarizeDatasetsServerSize(payload: unknown): Record<string, unknown> | undefined {
	if (!payload || typeof payload !== "object") return undefined;
	const size = (payload as Record<string, unknown>).size;
	if (!size || typeof size !== "object") return undefined;
	const rec = size as Record<string, unknown>;
	const dataset = rec.dataset && typeof rec.dataset === "object" ? (rec.dataset as Record<string, unknown>) : undefined;
	const rawSplits = Array.isArray(rec.splits) ? rec.splits : [];
	const splits = rawSplits.slice(0, 20).map((item) => {
		const s = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
		return {
			...(typeof s.config === "string" ? { config: s.config } : {}),
			...(typeof s.split === "string" ? { name: s.split } : {}),
			...(typeof s.num_rows === "number" ? { num_rows: s.num_rows } : {}),
			...(typeof s.num_bytes_memory === "number" ? { num_bytes: s.num_bytes_memory } : {}),
		};
	});
	if (!dataset && splits.length === 0) return undefined;
	return {
		source: "datasets-server/size",
		...(typeof dataset?.num_rows === "number" ? { total_rows: dataset.num_rows } : {}),
		...(typeof dataset?.num_bytes_memory === "number" ? { total_bytes: dataset.num_bytes_memory } : {}),
		...(splits.length > 0 ? { splits } : {}),
	};
}

async function fetchDatasetsServerFallback(cleanDataset: string, signal?: AbortSignal): Promise<Record<string, unknown> | undefined> {
	if (signal?.aborted) return undefined;
	const serverTimeout = Math.min(hfRequestTimeoutMs, DEFAULT_DATASETS_SERVER_TIMEOUT_MS);
	const qs = new URLSearchParams({ dataset: cleanDataset }).toString();
	try {
		const infoPayload = await fetchJson(`${HF_DATASETS_SERVER_BASE}/info?${qs}`, signal, cleanDataset, serverTimeout);
		const summary = summarizeDatasetsServerInfo(infoPayload);
		if (summary) return summary;
	} catch {
		if (signal?.aborted) return undefined;
	}
	try {
		const sizePayload = await fetchJson(`${HF_DATASETS_SERVER_BASE}/size?${qs}`, signal, cleanDataset, serverTimeout);
		return summarizeDatasetsServerSize(sizePayload);
	} catch {
		return undefined;
	}
}

async function datasetInfo(dataset: string, signal?: AbortSignal): Promise<unknown> {
	const cleanId = dataset.trim();
	const encoded = encodeRepoId(cleanId);
	const data = await fetchJson(`${HF_API_BASE}/datasets/${encoded}`, signal, cleanId);
	if (!data || typeof data !== "object" || Array.isArray(data)) {
		throw new Error("Hugging Face veri kümesi yanıtı geçerli bir JSON nesnesi değil.");
	}
	const record = data as Record<string, unknown>;
	const cardDatasetInfo = extractDatasetInfo(record.cardData);
	const serverDatasetInfo = cardDatasetInfo === undefined ? await fetchDatasetsServerFallback(cleanId, signal) : undefined;
	return {
		id: record.id,
		author: record.author,
		sha: record.sha,
		lastModified: record.lastModified,
		private: record.private,
		gated: record.gated,
		disabled: record.disabled,
		downloads: record.downloads,
		likes: record.likes,
		tags: record.tags,
		cardData: record.cardData,
		datasetInfo: cardDatasetInfo ?? serverDatasetInfo,
		...(serverDatasetInfo ? { datasetInfoSource: "datasets-server" } : {}),
		siblings: record.siblings,
		url: `${HF_BASE}/datasets/${encoded}`,
	};
}

function encodeRevision(revision?: string): string {
	const rawRev = revision?.trim() || "main";
	if (rawRev === "." || rawRev === "..") {
		throw new Error(`Geçersiz Hugging Face sürümü (revision): ${revision}`);
	}
	return encodeURIComponent(rawRev);
}

async function repoFiles(params: {
	repo: string;
	repoType: RepoType;
	revision?: string;
	path?: string;
	recursive?: boolean;
	limit?: number;
	signal?: AbortSignal;
}): Promise<unknown> {
	const encoded = encodeRepoId(params.repo);
	const revision = encodeRevision(params.revision);
	const { cleanPath, encodedPath } = encodeHubPath(params.path ?? "", true);
	const pathSuffix = encodedPath ? `/${encodedPath}` : "";
	const query = new URLSearchParams({ recursive: params.recursive ? "true" : "false" });
	const url = `${HF_API_BASE}/${repoTypeApiSegment(params.repoType)}/${encoded}/tree/${revision}${pathSuffix}?${query}`;
	const data = await fetchJson(url, params.signal, params.repo.trim());
	const files = Array.isArray(data) ? data : [];
	const limit = safeNumber(params.limit, DEFAULT_FILE_LIMIT, 1000);
	return {
		repo: params.repo,
		repoType: params.repoType,
		revision: params.revision || "main",
		path: cleanPath || "",
		count: files.length,
		truncated: files.length > limit,
		files: files.slice(0, limit),
		url: `${HF_BASE}/${repoTypeResolvePrefix(params.repoType)}${encoded}/tree/${revision}${pathSuffix}`,
	};
}

async function readRepoFile(params: {
	repo: string;
	repoType: RepoType;
	path: string;
	revision?: string;
	maxChars?: number;
	signal?: AbortSignal;
}): Promise<unknown> {
	const encoded = encodeRepoId(params.repo);
	const revision = encodeRevision(params.revision);
	const { cleanPath, encodedPath: filePath } = encodeHubPath(params.path, false);
	assertReadableHubFile(cleanPath);
	const url = `${HF_BASE}/${repoTypeResolvePrefix(params.repoType)}${encoded}/resolve/${revision}/${filePath}`;
	const maxChars = safeNumber(params.maxChars, DEFAULT_READ_CHARS, MAX_READ_CHARS);
	return withHfTimeout(url, { signal: params.signal }, async (response, signal) => {
		if (!response.ok) {
			await response.body?.cancel().catch(() => {});
			throw formatHfHttpError("Hugging Face dosyası okunamadı", response.status, response.statusText, `${params.repo.trim()}/${cleanPath}`);
		}
		const contentType = response.headers.get("content-type") ?? "";
		const { text, truncated, streamCut } = await readBoundedText(response, maxChars, signal);
		const content = !truncated
			? text
			: streamCut
				? `${text.slice(0, maxChars)}\n\n[kısaltıldı: akış ${maxChars} karakter sınırında durduruldu]`
				: trimText(text, maxChars);
		return {
			repo: params.repo,
			repoType: params.repoType,
			revision: params.revision || "main",
			path: cleanPath,
			contentType,
			sizeChars: text.length,
			truncated,
			content,
			url,
		};
	});
}

export function registerHuggingFaceTools(pi: ExtensionAPI): void {
	const repoTypeSchema = Type.Optional(
		Type.Union([Type.Literal("model"), Type.Literal("dataset"), Type.Literal("space")], {
			description: "Hub depo türü. Varsayılan: dataset.",
		}),
	);

	pi.registerTool({
		name: "hf_dataset_info",
		label: "HF Veri Kümesi Bilgisi",
		description:
			"Hugging Face veri kümesinin üstverisini, etiketlerini, kart verilerini, dataset_info özelliklerini, bölümlerini ve kardeş dosyalarını inceler. Ayarlandığında HF_TOKEN veya HUGGINGFACE_HUB_TOKEN kullanır.",
		promptSnippet: "Hugging Face veri kümesinin üstverisini, özelliklerini, bölümlerini, etiketlerini, erişim durumunu ve kardeş dosyalarını inceleyin.",
		promptGuidelines: [
			"Bir Hugging Face veri kümesinin makine öğrenmesi tarifinde veya tekrarlama planında kullanılabilir olduğunu söylemeden önce hf_dataset_info kullanın.",
			"hf_dataset_info özellik ve bölüm bilgilerini kanıt olarak değerlendirin; eksiklerse şemayı veya kullanılabilirliği doğrulanmamış olarak işaretleyin.",
		],
		parameters: Type.Object({
			dataset: Type.String({ description: "Veri kümesi depo kimliği; örneğin HuggingFaceH4/ultrachat_200k." }),
		}),
		async execute(_toolCallId, params, signal) {
			const result = await datasetInfo(params.dataset, signal);
			return { content: [{ type: "text", text: formatText(result) }], details: result };
		},
	});

	pi.registerTool({
		name: "hf_repo_files",
		label: "HF Depo Dosyaları",
		description:
			"Bir Hugging Face model, veri kümesi veya Space deposundaki dosyaları listeler. Büyük dosyalardan kaçınmak için dosyaları okumadan önce bunu kullanın.",
		promptSnippet: "Belirli küçük dosyaları okumadan önce Hugging Face model, veri kümesi veya Space deposundaki dosyaları listeleyin.",
		promptGuidelines: [
			"Büyük model ağırlıklarından, arşivlerden ve veri kümesi parçalarından kaçınmak için hf_repo_read_file öncesinde hf_repo_files kullanın.",
		],
		parameters: Type.Object({
			repo: Type.String({ description: "Hub depo kimliği; örneğin HuggingFaceH4/ultrachat_200k veya openai-community/gpt2." }),
			repoType: repoTypeSchema,
			revision: Type.Optional(Type.String({ description: "Git sürümü, dalı, etiketi veya commit kimliği. Varsayılan: main." })),
			path: Type.Optional(Type.String({ description: "İsteğe bağlı alt dizin yolu." })),
			recursive: Type.Optional(Type.Boolean({ description: "Alt dizinlerin de listelenip listelenmeyeceği. Varsayılan: false." })),
			limit: Type.Optional(Type.Number({ description: "Döndürülecek en fazla dosya sayısı. Varsayılan: 200; üst sınır: 1000." })),
		}),
		async execute(_toolCallId, params, signal) {
			const result = await repoFiles({
				repo: params.repo,
				repoType: (params.repoType ?? "dataset") as RepoType,
				revision: params.revision,
				path: params.path,
				recursive: params.recursive,
				limit: params.limit,
				signal,
			});
			return { content: [{ type: "text", text: formatText(result) }], details: result };
		},
	});

	pi.registerTool({
		name: "hf_repo_read_file",
		label: "HF Dosya Okuma",
		description:
			"Bir Hugging Face model, veri kümesi veya Space deposundan küçük bir metin dosyası okur. README, yapılandırmalar, veri kümesi kartları, örnekler ve betikler için kullanın; büyük veri veya ağırlık dosyalarından kaçının.",
		promptSnippet: "Hugging Face depolarındaki README.md, yapılandırma, örnek ve betik gibi küçük metin dosyalarını okuyun.",
		promptGuidelines: [
			"hf_repo_read_file aracını yalnızca Hugging Face depolarındaki küçük metin dosyaları için kullanın; ağırlık, arşiv veya veri kümesi parçaları için kullanmayın.",
		],
		parameters: Type.Object({
			repo: Type.String({ description: "Hub depo kimliği; örneğin HuggingFaceH4/ultrachat_200k veya openai-community/gpt2." }),
			repoType: repoTypeSchema,
			path: Type.String({ description: "Depo içindeki dosya yolu; örneğin README.md veya config.json." }),
			revision: Type.Optional(Type.String({ description: "Git sürümü, dalı, etiketi veya commit kimliği. Varsayılan: main." })),
			maxChars: Type.Optional(Type.Number({ description: "Döndürülecek en fazla karakter sayısı. Varsayılan: 20000; üst sınır: 60000." })),
		}),
		async execute(_toolCallId, params, signal) {
			const result = await readRepoFile({
				repo: params.repo,
				repoType: (params.repoType ?? "dataset") as RepoType,
				path: params.path,
				revision: params.revision,
				maxChars: params.maxChars,
				signal,
			});
			return { content: [{ type: "text", text: formatText(result) }], details: result };
		},
	});
}
