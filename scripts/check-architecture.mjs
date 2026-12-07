import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize, relative, resolve } from "node:path";

const appRoot = resolve(import.meta.dirname, "..");
const warningLineLimit = 800;
const failureLineLimit = 1200;
const sourceRoots = ["src", "extensions", "scripts", "tests"];
const sourceExtensions = new Set([".ts", ".mts", ".mjs"]);
const ignoredPathParts = new Set(["node_modules", "dist", ".git", ".katip"]);

const forbiddenPackages = new Set([
	"@sinclair/typebox",
	"jest",
	"vitest",
	"mocha",
	"ava",
	"tap",
	"yargs",
	"commander",
	"minimist",
]);

const scienceDbPacingHelpers = /(?:^|\/)(?:request-pacer|ncbi-rate-limit|science-database-http|science-database-europepmc-http)\.js$/;
const scienceDbHttpExempt = new Set([
	"extensions/research-tools/databases/science-database-http.ts",
	"extensions/research-tools/databases/science-database-europepmc-http.ts",
]);

// Dondurulmuş eski >800 satır tabanı: mevcut dosyalar uyarı üretir (>1200 hata);
// bu liste dışındaki herhangi bir dosyanın 800 satırı aşması denetimi düşürür.
const LEGACY_OVER_800_FILES = new Set([
	"extensions/docx-export/commands/docx-commands.ts",
	"extensions/research-tools/commands/search-command.ts",
	"extensions/research-tools/databases/fetch-content-fallback.ts",
	"extensions/research-tools/databases/science-database-scidb.ts",
	"extensions/research-tools/databases/science-databases.ts",
	"extensions/research-tools/engine/batch-discovery.ts",
	"extensions/research-tools/engine/research-bundle-tool.ts",
	"extensions/research-tools/engine/research-engine.ts",
	"extensions/research-tools/ui/command-wizard.ts",
	"extensions/research-tools/ui/web-doc-tool-renderers.ts",
	"scripts/lib/research/doi-integrity.mjs",
	"scripts/lib/research/evidence.mjs",
	"scripts/lib/research/publication.mjs",
	"scripts/lib/research/reference-library.mjs",
	"scripts/lib/research/render.mjs",
	"scripts/lib/research/store.mjs",
	"src/cli.ts",
	"src/docx/parser.ts",
	"src/docx/plugins/yok-tez/helpers.ts",
	"tests/db-tools-audit-fixes.test.ts",
	"tests/deep-engine-audit-fixes.test.ts",
	"tests/refs-lint-prompts-audit-fixes.test.ts",
	"tests/research-batch-tools.test.ts",
	"tests/science-database-turkish.test.ts",
	"tests/tui-enhancements.test.ts",
]);

function extensionOf(name) {
	const dot = name.lastIndexOf(".");
	return dot >= 0 ? name.slice(dot) : "";
}

function walk(dir, files = []) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const name = entry.name;
		if (ignoredPathParts.has(name)) continue;
		const abs = join(dir, name);
		if (entry.isDirectory()) {
			walk(abs, files);
			continue;
		}
		if (entry.isFile()) {
			if (sourceExtensions.has(extensionOf(name))) files.push(abs);
			continue;
		}
		if (entry.isSymbolicLink()) {
			const stat = statSync(abs);
			if (stat.isDirectory()) walk(abs, files);
			else if (stat.isFile() && sourceExtensions.has(extensionOf(name))) files.push(abs);
		}
	}
	return files;
}

function toRel(abs) {
	return normalize(relative(appRoot, abs)).replaceAll("\\", "/");
}

function countLines(text) {
	const len = text.length;
	if (len === 0) return 0;
	let newlines = 0;
	let pos = text.indexOf("\n");
	while (pos !== -1) {
		newlines += 1;
		pos = text.indexOf("\n", pos + 1);
	}
	return text.charCodeAt(len - 1) === 10 ? newlines : newlines + 1;
}

const SINGLE_WS_RE = /\s/;
const LINE_COMMENT_PREV_RE = /[\s;{(,}]/;
const REGEX_PREV_CHARS = "=(,[!&|?:;{}+-~*%^<>";
const IMPORT_REGEX = /^[ \t]*(?:import|export)\s+(?:[^'";`]*?\s+from\s*)?["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)/gm;

function isWsAt(str, idx) {
	const code = str.charCodeAt(idx);
	if (code === 32 || (code >= 9 && code <= 13)) return true;
	return code > 127 && SINGLE_WS_RE.test(str[idx]);
}

function lastEmittedNonWs(chunks, text, chunkStart, cur) {
	for (let k = cur - 1; k >= chunkStart; k -= 1) {
		if (!isWsAt(text, k)) return text[k];
	}
	for (let c = chunks.length - 1; c >= 0; c -= 1) {
		const s = chunks[c];
		for (let k = s.length - 1; k >= 0; k -= 1) {
			if (!isWsAt(s, k)) return s[k];
		}
	}
	return "";
}

function stripComments(text) {
	const len = text.length;
	const chunks = [];
	let chunkStart = 0;
	let i = 0;
	let quote = "";
	while (i < len) {
		const ch = text[i];
		if (quote) {
			if (ch === "\\" && i + 1 < len) {
				i += 2;
				continue;
			}
			if (ch === quote || (ch === "\n" && quote !== "`")) quote = "";
			i += 1;
			continue;
		}
		if (ch === "/") {
			const next = text[i + 1];
			if (next === "*") {
				if (i > chunkStart) chunks.push(text.slice(chunkStart, i));
				i += 2;
				let newlines = 0;
				while (i < len && !(text[i] === "*" && text[i + 1] === "/")) {
					if (text[i] === "\n") newlines += 1;
					i += 1;
				}
				if (newlines > 0) chunks.push("\n".repeat(newlines));
				i += 2;
				chunkStart = i;
				continue;
			}
			if (next === "/" && (i === 0 || LINE_COMMENT_PREV_RE.test(text[i - 1]))) {
				if (i > chunkStart) chunks.push(text.slice(chunkStart, i));
				const nl = text.indexOf("\n", i + 2);
				i = nl === -1 ? len : nl;
				chunkStart = i;
				continue;
			}
			if (next && next !== "/" && next !== "*") {
				const prev = lastEmittedNonWs(chunks, text, chunkStart, i);
				if (prev === "" || REGEX_PREV_CHARS.includes(prev)) {
					let j = i + 1;
					let inClass = false;
					let closed = false;
					while (j < len && text[j] !== "\n") {
						const rch = text[j];
						if (rch === "\\") { j += 2; continue; }
						if (rch === "[") inClass = true;
						else if (rch === "]") inClass = false;
						else if (rch === "/" && !inClass) { closed = true; break; }
						j += 1;
					}
					if (closed) {
						i = j + 1;
						continue;
					}
				}
			}
		} else if (ch === "'" || ch === '"' || ch === "`") {
			quote = ch;
		}
		i += 1;
	}
	if (chunks.length === 0 && chunkStart === 0) return text;
	if (chunkStart < len) chunks.push(text.slice(chunkStart));
	return chunks.join("");
}

function extractImportSpecifiers(text) {
	const specs = [];
	IMPORT_REGEX.lastIndex = 0;
	let match;
	while ((match = IMPORT_REGEX.exec(text)) !== null) {
		specs.push(match[1] ?? match[2]);
	}
	return specs;
}

function resolveRelativeImport(fromAbs, specifier) {
	if (!specifier.startsWith(".")) return undefined;
	const resolved = resolve(dirname(fromAbs), specifier);
	return toRel(resolved);
}

function checkFileSize(rel, lineCount) {
	if (lineCount <= warningLineLimit) return { kind: "ok" };
	if (lineCount > failureLineLimit) {
		return { kind: "fail", reason: `${failureLineLimit} satırı aşıyor` };
	}
	if (LEGACY_OVER_800_FILES.has(rel)) {
		return { kind: "warn", reason: `${warningLineLimit} satırı aşıyor` };
	}
	return { kind: "fail", reason: `yeni dosya ${warningLineLimit} satır sınırını aşıyor (LEGACY_OVER_800_FILES dışında)` };
}

function checkPackageManifest(failures) {
	const pkg = JSON.parse(readFileSync(resolve(appRoot, "package.json"), "utf8"));
	for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
		const deps = pkg[section];
		if (!deps || typeof deps !== "object") continue;
		for (const name of Object.keys(deps)) {
			if (forbiddenPackages.has(name)) {
				failures.push(`package.json (${section}): yasak paket "${name}"`);
			}
		}
	}
}

const files = sourceRoots.flatMap((root) => walk(resolve(appRoot, root))).sort();
const failures = [];
const warnings = [];
const lineCountsByRel = new Map();

checkPackageManifest(failures);

for (const file of files) {
	const rel = toRel(file);
	const text = readFileSync(file, "utf8");
	const code = stripComments(text);
	const lineCount = countLines(text);
	lineCountsByRel.set(rel, lineCount);
	const sizeCheck = checkFileSize(rel, lineCount);
	if (sizeCheck.kind === "fail") {
		failures.push(`${rel}: ${lineCount} lines (${sizeCheck.reason})`);
	} else if (sizeCheck.kind === "warn") {
		warnings.push(`${rel}: ${lineCount} lines (${sizeCheck.reason})`);
	}

	const specifiers = extractImportSpecifiers(code);

	for (const specifier of specifiers) {
		if (specifier === "@sinclair/typebox" || specifier.startsWith("@sinclair/typebox/")) {
			failures.push(`${rel}: @sinclair/typebox yasak; "typebox" kullanın`);
		}

		const targetRel = resolveRelativeImport(file, specifier);

		if (rel.startsWith("scripts/lib/research/")) {
			if (specifier.startsWith("@earendil-works/") || /^pi-/.test(specifier)) {
				failures.push(`${rel}: deterministik araştırma motoru Pi/model paketi içe aktaramaz (${specifier})`);
			}
			if (targetRel && (targetRel === "src" || targetRel.startsWith("src/") || targetRel === "extensions" || targetRel.startsWith("extensions/"))) {
				failures.push(`${rel}: deterministik araştırma motoru ${targetRel} içe aktaramaz`);
			}
		}

		if (rel.startsWith("extensions/") && targetRel && (targetRel === "src" || targetRel.startsWith("src/"))) {
			failures.push(`${rel}: uzantılar src/ yerine derlenmiş dist/ çıktısını içe aktarmalıdır (${specifier})`);
		}

		if (rel !== "src/setup/prompts.ts" && !rel.startsWith("tests/")) {
			if (specifier === "@clack/prompts" || specifier.startsWith("@clack/prompts/")) {
				failures.push(`${rel}: @clack/prompts yalnızca src/setup/prompts.ts içinden içe aktarılabilir`);
			}
		}

		if (rel.startsWith("src/docx/plugins/yok-tez/") && (specifier === "node:child_process" || specifier === "child_process")) {
			failures.push(`${rel}: yok-tez/kaeu eklentisi saf Node.js kalmalıdır (child_process yasak)`);
		}

		if (specifier === "jszip" || specifier.startsWith("jszip/")) {
			failures.push(`${rel}: jszip yasak; src/docx/zip-fast veya fflate kullanın`);
		}

		if ((rel === "extensions/docx-export.ts" || rel.startsWith("extensions/docx-export/")) &&
			(specifier === "docx" || specifier === "fflate" || specifier.startsWith("docx/") || specifier.startsWith("fflate/"))) {
			failures.push(`${rel}: DOCX mantığı src/docx/ altındadır; uzantıda doğrudan "${specifier}" içe aktarmayın`);
		}

		if ((rel.startsWith("src/") || rel.startsWith("extensions/")) && !rel.startsWith("src/pi/")) {
			if (specifier.includes("pi-coding-agent/dist/cli")) {
				failures.push(`${rel}: Pi CLI yalnızca src/pi/ içinden başlatılabilir (${specifier})`);
			}
		}
	}

	if (rel.startsWith("src/") && /\bprocess\.exit\s*\(/.test(code)) {
		failures.push(`${rel}: src/ içinde process.exit() yasak; sayısal çıkış kodu veya process.exitCode kullanın`);
	}

	if (rel !== "src/cli-args.ts" && !rel.startsWith("tests/")) {
		if (/\bimport\s*\{[^}]*\bparseArgs\b[^}]*\}\s*from\s*["'](?:node:)?util["']/.test(code)) {
			failures.push(`${rel}: node:util parseArgs yalnızca src/cli-args.ts içinde kullanılabilir`);
		}
	}

	if ((rel.startsWith("src/") || rel.startsWith("extensions/")) && !rel.startsWith("src/pi/")) {
		if (
			/\bresolvePiCliPath\s*\(/.test(code) ||
			/\bspawn(?:Sync)?\s*\([^)]*\bpiCliPath\b/.test(code) ||
			/\bspawn(?:Sync)?\s*\(\s*["']pi["']/.test(code)
		) {
			failures.push(`${rel}: Pi alt süreci yalnızca src/pi/ içinden başlatılabilir`);
		}
	}

	if (rel.startsWith("tests/") && rel.endsWith(".test.ts") && rel.slice("tests/".length).includes("/")) {
		failures.push(`${rel}: alt dizinde *.test.ts yasak; kök glob (tests/*.test.ts) çalıştırmaz`);
	}

	if (rel.startsWith("scripts/lib/") && rel.endsWith(".mjs")) {
		const siblingDecl = `${file.slice(0, -4)}.d.mts`;
		if (!existsSync(siblingDecl)) {
			failures.push(`${rel}: eşleşen .d.mts tür bildirimi eksik (${rel.slice(0, -4)}.d.mts)`);
		}
	}

	if (
		/^extensions\/research-tools\/databases\/science-database-.*\.ts$/.test(rel) &&
		!scienceDbHttpExempt.has(rel) &&
		/\bfetch\s*\(/.test(code)
	) {
		if (!specifiers.some((specifier) => scienceDbPacingHelpers.test(specifier))) {
			failures.push(`${rel}: fetch() çağrısı yapan kaynak adaptörü ortak HTTP/pacing yardımcısını içe aktarmalıdır`);
		}
	}

	if (rel.startsWith("scripts/") && rel !== "scripts/lib/child-process-command.mjs") {
		if (/\bspawn(?:Sync)?\s*\(\s*["']cmd(?:\.exe)?["']/i.test(code)) {
			failures.push(`${rel}: doğrudan cmd/cmd.exe yerine scripts/lib/child-process-command.mjs kullanın`);
		}
	}

	if ((rel.startsWith("src/") || rel.startsWith("extensions/")) && /\bspawn(?:Sync)?\s*\(\s*["']python3?["']/i.test(code)) {
		failures.push(`${rel}: sabit "python"/"python3" spawn yasak; platforma göre çözümlenmiş yürütülebilir kullanın`);
	}
}

const prunableLegacy = [...LEGACY_OVER_800_FILES].filter((rel) => {
	const count = lineCountsByRel.get(rel);
	return count === undefined || count <= warningLineLimit;
});
if (prunableLegacy.length > 0) {
	console.log("[katip:mimari] ipucu — LEGACY_OVER_800_FILES listesinden çıkarılabilecek dosyalar:");
	for (const rel of prunableLegacy) {
		const count = lineCountsByRel.get(rel);
		console.log(`  - ${rel}: ${count === undefined ? "silinmiş" : `${count} lines (<= ${warningLineLimit})`}`);
	}
}

if (warnings.length > 0) {
	console.log("[katip:mimari] büyümeden önce bölünmesi gereken dosyalar:");
	for (const warning of warnings) console.log(`  - ${warning}`);
}

if (failures.length > 0) {
	console.error("[katip:mimari] denetim başarısız:");
	for (const failure of failures) console.error(`  - ${failure}`);
	process.exit(1);
}

console.log(`[katip:mimari] ${files.length} kaynak dosyası denetlendi`);
