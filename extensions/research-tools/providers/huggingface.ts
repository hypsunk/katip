import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

type RepoType = "model" | "dataset" | "space";

const HF_API_BASE = "https://huggingface.co/api";
const HF_BASE = "https://huggingface.co";
const DEFAULT_FILE_LIMIT = 200;
const DEFAULT_READ_CHARS = 20_000;
const MAX_READ_CHARS = 60_000;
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
	return repo
		.split("/")
		.map((part) => encodeURIComponent(part))
		.join("/");
}

function repoTypeApiSegment(repoType: RepoType): string {
	return repoType === "model" ? "models" : repoType === "dataset" ? "datasets" : "spaces";
}

function repoTypeResolvePrefix(repoType: RepoType): string {
	return repoType === "model" ? "" : repoType === "dataset" ? "datasets/" : "spaces/";
}

function authHeaders(): Record<string, string> {
	const token = process.env.HF_TOKEN ?? process.env.HUGGINGFACE_HUB_TOKEN;
	return token ? { Authorization: `Bearer ${token}` } : {};
}

async function fetchJson(url: string): Promise<unknown> {
	const response = await fetch(url, { headers: authHeaders() });
	if (!response.ok) {
		throw new Error(`Hugging Face isteği başarısız: ${response.status} ${response.statusText}`);
	}
	return response.json();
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

async function datasetInfo(dataset: string): Promise<unknown> {
	const encoded = encodeRepoId(dataset.trim());
	const data = await fetchJson(`${HF_API_BASE}/datasets/${encoded}`);
	const record = data as Record<string, unknown>;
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
		datasetInfo: extractDatasetInfo(record.cardData),
		siblings: record.siblings,
		url: `${HF_BASE}/datasets/${encoded}`,
	};
}

async function repoFiles(params: {
	repo: string;
	repoType: RepoType;
	revision?: string;
	path?: string;
	recursive?: boolean;
	limit?: number;
}): Promise<unknown> {
	const encoded = encodeRepoId(params.repo.trim());
	const revision = encodeURIComponent(params.revision?.trim() || "main");
	const cleanPath = params.path?.trim().replace(/^\/+/, "");
	const pathSuffix = cleanPath ? `/${cleanPath.split("/").map(encodeURIComponent).join("/")}` : "";
	const query = new URLSearchParams({ recursive: params.recursive ? "true" : "false" });
	const url = `${HF_API_BASE}/${repoTypeApiSegment(params.repoType)}/${encoded}/tree/${revision}${pathSuffix}?${query}`;
	const data = await fetchJson(url);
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
}): Promise<unknown> {
	const encoded = encodeRepoId(params.repo.trim());
	const revision = encodeURIComponent(params.revision?.trim() || "main");
	const cleanPath = params.path.trim().replace(/^\/+/, "");
	assertReadableHubFile(cleanPath);
	const filePath = cleanPath.split("/").map(encodeURIComponent).join("/");
	const url = `${HF_BASE}/${repoTypeResolvePrefix(params.repoType)}${encoded}/resolve/${revision}/${filePath}`;
	const response = await fetch(url, { headers: authHeaders() });
	if (!response.ok) {
		throw new Error(`Hugging Face dosyası okunamadı: ${response.status} ${response.statusText}`);
	}
	const contentType = response.headers.get("content-type") ?? "";
	const text = await response.text();
	const maxChars = safeNumber(params.maxChars, DEFAULT_READ_CHARS, MAX_READ_CHARS);
	return {
		repo: params.repo,
		repoType: params.repoType,
		revision: params.revision || "main",
		path: cleanPath,
		contentType,
		sizeChars: text.length,
		truncated: text.length > maxChars,
		content: trimText(text, maxChars),
		url,
	};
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
		async execute(_toolCallId, params) {
			const result = await datasetInfo(params.dataset);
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
		async execute(_toolCallId, params) {
			const result = await repoFiles({
				repo: params.repo,
				repoType: (params.repoType ?? "dataset") as RepoType,
				revision: params.revision,
				path: params.path,
				recursive: params.recursive,
				limit: params.limit,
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
		async execute(_toolCallId, params) {
			const result = await readRepoFile({
				repo: params.repo,
				repoType: (params.repoType ?? "dataset") as RepoType,
				path: params.path,
				revision: params.revision,
				maxChars: params.maxChars,
			});
			return { content: [{ type: "text", text: formatText(result) }], details: result };
		},
	});
}
