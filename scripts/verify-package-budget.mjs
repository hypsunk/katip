import { statSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";

function fail(message) {
	throw new Error(`[katip paket sınırı] ${message}`);
}

function parseJsonSuffix(source) {
	for (let index = source.length - 1; index >= 0; index -= 1) {
		if (source[index] !== "[" && source[index] !== "{") continue;
		try {
			return JSON.parse(source.slice(index).trim());
		} catch {
			continue;
		}
	}
	fail("npm pack çıktısı geçerli JSON ile bitmiyor");
}

const appRoot = resolve(import.meta.dirname, "..");
const packOutputPath = resolve(process.argv[2] ?? "");
const tarballPath = process.argv[3] ? resolve(process.argv[3]) : undefined;
if (!process.argv[2]) {
	fail("kullanım: node scripts/verify-package-budget.mjs <pack-json> [tarball]");
}

const packageManifest = JSON.parse(readFileSync(resolve(appRoot, "package.json"), "utf8"));
const budget = packageManifest.katipReleaseBudget;
if (
	!Number.isSafeInteger(budget?.maxTarballBytes) ||
	!Number.isSafeInteger(budget?.maxUnpackedBytes) ||
	!Number.isSafeInteger(budget?.maxFileCount)
) {
	fail("package.json, katipReleaseBudget altında tamsayı sınırları tanımlamalıdır");
}

const parsed = parseJsonSuffix(readFileSync(packOutputPath, "utf8"));
const entries = Array.isArray(parsed)
	? parsed
	: parsed && typeof parsed === "object" && Object.hasOwn(parsed, "name")
		? [parsed]
		: parsed && typeof parsed === "object"
			? Object.entries(parsed).map(([name, entry]) => {
				if (entry?.name !== name) fail(`Paket metaverisinin anahtarı kimliğiyle eşleşmiyor: ${name}`);
				return entry;
			})
			: [];
if (entries.length !== 1 || typeof entries[0] !== "object" || entries[0] === null) {
	fail(`Tek bir yerel paket bekleniyordu; bulunan: ${entries.length}`);
}
const packed = entries[0];
if (packed.name !== packageManifest.name || packed.version !== packageManifest.version) {
	fail(`Paket kimliği yerel kaynakla eşleşmiyor: ${packed.name}@${packed.version}`);
}
for (const field of ["size", "unpackedSize"]) {
	if (!Number.isSafeInteger(packed[field]) || packed[field] <= 0) {
		fail(`Paket metaverisinde pozitif tamsayı ${field} alanı yok`);
	}
}
const fileCount =
	Number.isSafeInteger(packed.entryCount) && packed.entryCount > 0
		? packed.entryCount
		: Number.isSafeInteger(packed.totalFiles) && packed.totalFiles > 0
			? packed.totalFiles
			: Array.isArray(packed.files) && packed.files.length > 0
				? packed.files.length
				: undefined;
if (!Number.isSafeInteger(fileCount)) {
	fail("Paket metaverisinde pozitif tamsayı entryCount veya totalFiles alanı yok");
}
if (packed.size > budget.maxTarballBytes) {
	fail(`Arşiv boyutu ${packed.size}, ${budget.maxTarballBytes} bayt sınırını aşıyor`);
}
if (packed.unpackedSize > budget.maxUnpackedBytes) {
	fail(`Açılmış boyut ${packed.unpackedSize}, ${budget.maxUnpackedBytes} bayt sınırını aşıyor`);
}
if (fileCount > budget.maxFileCount) {
	fail(`Dosya sayısı ${fileCount}, ${budget.maxFileCount} sınırını aşıyor`);
}

if (tarballPath) {
	const actualSize = statSync(tarballPath).size;
	if (actualSize !== packed.size) {
		fail(`Arşiv boyutu metaveriyle eşleşmiyor: beklenen ${packed.size}, bulunan ${actualSize}`);
	}
	if (basename(tarballPath) !== packed.filename) {
		fail(`Arşiv adı metaveriyle eşleşmiyor: beklenen ${packed.filename}, bulunan ${basename(tarballPath)}`);
	}
}

console.log(JSON.stringify({
	ok: true,
	filename: packed.filename,
	size: packed.size,
	unpackedSize: packed.unpackedSize,
	fileCount,
	budget,
}));
