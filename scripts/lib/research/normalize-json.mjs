// Model-bağımsız JSON ayrıştırma, enum normalizasyonu ve şema onarım geri bildirimi.
//
// Farklı modeller (Claude, GPT, Gemini, GLM, DeepSeek, yerel modeller) yapısal
// JSON'u zaman zaman markdown çitine sarabilir, sondaki virgül bırakabilir veya
// enum büyük/küçük harfini bozabilir. Bu modül şema doğrulaması öncesi mekanik
// temizliği yapar ve kalan hataları kısa onarım yönergesine dönüştürür.
import { Compile } from "typebox/compile";
import { Value } from "typebox/value";

import { stripBom } from "./workspace.mjs";

const compiledValidatorCache = new WeakMap();
const UNION_CONST_MSG_RE = /must be equal to constant|expected union value|must match a schema in anyOf|must match exactly one schema/iu;

function checkWithCompiledSchema(schema, value) {
	if (!schema || typeof schema !== "object") return Value.Check(schema, value);
	let compiled = compiledValidatorCache.get(schema);
	if (!compiled) {
		compiled = Compile(schema);
		compiledValidatorCache.set(schema, compiled);
	}
	return compiled.Check(value);
}

/** String içindeki karakterlere dokunmadan sondaki virgülleri temizler. */
function stripTrailingCommas(json) {
	let out = "";
	let inString = false;
	let escaped = false;
	for (let index = 0; index < json.length; index += 1) {
		const char = json[index];
		if (inString) {
			out += char;
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === '"') inString = false;
			continue;
		}
		if (char === '"') {
			inString = true;
			out += char;
			continue;
		}
		if (char === ",") {
			let next = index + 1;
			while (next < json.length && /\s/u.test(json[next])) next += 1;
			if (json[next] === "}" || json[next] === "]") continue;
		}
		out += char;
	}
	return out;
}

/** Markdown kod çitini (varsa) ayıklar. */
function unwrapCodeFence(text) {
	const match = text.match(/```(?:json|JSON)?\s*\r?\n([\s\S]*?)\r?\n```/u);
	return match?.[1] ? match[1].trim() : text;
}

/** Metin içindeki ilk dengeli `{...}` veya `[...]` JSON bloğunu çıkarır. */
function extractBalancedJson(text) {
	const startObj = text.indexOf("{");
	const startArr = text.indexOf("[");
	let start = -1;
	if (startObj >= 0 && startArr >= 0) start = Math.min(startObj, startArr);
	else start = Math.max(startObj, startArr);
	if (start < 0) return text;
	const openChar = text[start];
	const closeChar = openChar === "{" ? "}" : "]";
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let index = start; index < text.length; index += 1) {
		const char = text[index];
		if (inString) {
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === '"') inString = false;
			continue;
		}
		if (char === '"') {
			inString = true;
			continue;
		}
		if (char === openChar) depth += 1;
		else if (char === closeChar) {
			depth -= 1;
			if (depth === 0) return text.slice(start, index + 1);
		}
	}
	return text.slice(start);
}

/**
 * Ham model çıktısını (nesne veya gevşek JSON metni) güvenli biçimde ayrıştırır.
 */
export function parseTolerantJson(raw) {
	if (raw !== null && typeof raw === "object") {
		return { ok: true, value: raw };
	}
	if (typeof raw !== "string") {
		return { ok: false, error: "JSON verisi nesne, dizi veya metin olmalıdır." };
	}
	const trimmed = stripBom(raw).trim();
	if (!trimmed) {
		return { ok: false, error: "JSON metni boş." };
	}
	try {
		return { ok: true, value: JSON.parse(trimmed) };
	} catch {
		// Esnek temizleme ile yeniden dene.
	}
	const unfenced = unwrapCodeFence(trimmed);
	const extracted = extractBalancedJson(unfenced);
	const cleaned = stripTrailingCommas(extracted);
	try {
		return { ok: true, value: JSON.parse(cleaned) };
	} catch (error) {
		return {
			ok: false,
			error: `Geçersiz JSON: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

/**
 * Nesne ağacında enum alanlarını kanonik değerlere dönüştürür; opsiyonel olarak
 * JSON `null`, `"null"` veya `""` değerli alanları temizler.
 */
export function normalizeEnumFields(value, enumRules = {}, options = {}) {
	const stripNullStrings = options.stripNullStrings !== false;
	const stripEmptyStrings = options.stripEmptyStrings === true;
	const stripNullFields = options.stripNullFields === true;
	const preserveNullKeys = options.preserveNullKeys ? new Set(options.preserveNullKeys) : null;
	const walk = (node, fieldName) => {
		if (Array.isArray(node)) {
			return node.map((item) => walk(item, undefined));
		}
		if (node !== null && typeof node === "object") {
			const out = {};
			for (const [key, entry] of Object.entries(node)) {
				if (entry === undefined) continue;
				if (stripNullFields && entry === null && (!preserveNullKeys || !preserveNullKeys.has(key))) continue;
				if (stripNullStrings && entry === "null") continue;
				if (stripEmptyStrings && entry === "") continue;
				const normalized = walk(entry, key);
				if (normalized !== undefined) out[key] = normalized;
			}
			return out;
		}
		if (typeof node === "string" && fieldName && enumRules && typeof enumRules === "object" && Object.hasOwn(enumRules, fieldName)) {
			const rules = enumRules[fieldName];
			if (rules && typeof rules === "object") {
				const key = node.trim().toLowerCase().replace(/i\u0307/gu, "i");
				if (Object.hasOwn(rules, key)) {
					return rules[key];
				}
			}
		}
		return node;
	};
	return walk(value, undefined);
}

/** JSON Pointer (`/a/0/b`) yolunu izleyerek `root` içindeki gerçek değeri çözer. */
function resolveInstancePath(root, instancePath) {
	if (!instancePath || instancePath === "/") return { found: true, value: root };
	const segments = instancePath
		.replace(/^\//u, "")
		.split("/")
		.map((part) => part.replace(/~1/gu, "/").replace(/~0/gu, "~"));
	let current = root;
	for (const segment of segments) {
		if (current === null || current === undefined || typeof current !== "object") {
			return { found: false, value: undefined };
		}
		if (Array.isArray(current)) {
			const idx = Number(segment);
			if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) {
				return { found: false, value: undefined };
			}
			current = current[idx];
		} else {
			if (!Object.prototype.hasOwnProperty.call(current, segment)) {
				return { found: false, value: undefined };
			}
			current = current[segment];
		}
	}
	return { found: true, value: current };
}

function describeReceivedType(val) {
	if (val === null) return "null";
	if (Array.isArray(val)) return "array";
	return typeof val;
}

const EXPECTED_TYPE_PATTERN = /\bmust be (?:array|string|integer|number|boolean|object)\b/u;

function annotateRepairMessage(root, instancePath, message) {
	const resolved = resolveInstancePath(root, instancePath);
	if (!resolved.found) return message;
	if (/\bitems\b/u.test(message) && Array.isArray(resolved.value)) {
		return `${message} [gelen: ${resolved.value.length} öğe]`;
	}
	if (EXPECTED_TYPE_PATTERN.test(message)) {
		return `${message} [gelen tip: ${describeReceivedType(resolved.value)}]`;
	}
	return message;
}

function resolveSchemaNode(schema, instancePath) {
	if (!schema || typeof schema !== "object") return undefined;
	const segments = String(instancePath ?? "")
		.split("/")
		.filter(Boolean)
		.map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
	let node = schema;
	for (const seg of segments) {
		if (!node || typeof node !== "object") return undefined;
		if (node.properties && Object.prototype.hasOwnProperty.call(node.properties, seg)) {
			node = node.properties[seg];
			continue;
		}
		if (/^\d+$/u.test(seg) && node.items) {
			node = Array.isArray(node.items) ? node.items[Number(seg)] : node.items;
			continue;
		}
		const branches = Array.isArray(node.anyOf) ? node.anyOf : Array.isArray(node.oneOf) ? node.oneOf : undefined;
		if (branches) {
			const match = branches.find((b) => b?.properties && Object.prototype.hasOwnProperty.call(b.properties, seg));
			if (match) { node = match.properties[seg]; continue; }
		}
		return undefined;
	}
	return node;
}

function extractAllowedLiterals(schemaNode) {
	if (!schemaNode || typeof schemaNode !== "object") return [];
	if (Array.isArray(schemaNode.enum)) return schemaNode.enum.map((v) => JSON.stringify(v));
	if (Object.prototype.hasOwnProperty.call(schemaNode, "const")) return [JSON.stringify(schemaNode.const)];
	const branches = Array.isArray(schemaNode.anyOf) ? schemaNode.anyOf : Array.isArray(schemaNode.oneOf) ? schemaNode.oneOf : [];
	const values = [];
	for (const branch of branches) {
		if (branch && typeof branch === "object" && Object.prototype.hasOwnProperty.call(branch, "const")) {
			values.push(JSON.stringify(branch.const));
		} else if (branch && typeof branch === "object" && Array.isArray(branch.enum)) {
			for (const v of branch.enum) values.push(JSON.stringify(v));
		}
	}
	return [...new Set(values)];
}

/**
 * TypeBox doğrulama hatalarını onarım turu için kısa, eyleme dönük bir geri
 * bildirime dönüştürür.
 */
export function formatRepairFeedback(schema, value, maxErrors = 12) {
	if (checkWithCompiledSchema(schema, value)) {
		return { ok: true, errors: [], feedback: "" };
	}
	const allErrors = [...Value.Errors(schema, value)];
	if (allErrors.length === 0) {
		return { ok: true, errors: [], feedback: "" };
	}
	const raw = allErrors.map((error) => ({
		path: error.instancePath || error.path || "/",
		message: error.message,
	}));
	const additionalPropParents = new Set(
		raw.filter((item) => item.message.includes("additional properties")).map((item) => item.path),
	);
	const disallowedByParent = new Map();
	for (const item of raw) {
		if (item.message !== "schema is false") continue;
		const slash = item.path.lastIndexOf("/");
		const parent = slash > 0 ? item.path.slice(0, slash) : "/";
		const prop = slash >= 0 ? item.path.slice(slash + 1) : item.path;
		if (additionalPropParents.has(parent) && prop) {
			const set = disallowedByParent.get(parent) ?? new Set();
			set.add(prop);
			disallowedByParent.set(parent, set);
		}
	}

	const unionConstPaths = new Set();
	const countConstByPath = new Map();
	for (const item of raw) {
		if (UNION_CONST_MSG_RE.test(item.message)) {
			countConstByPath.set(item.path, (countConstByPath.get(item.path) ?? 0) + 1);
		}
	}
	for (const [path, count] of countConstByPath.entries()) {
		if (count >= 2) unionConstPaths.add(path);
	}

	const emittedUnionPaths = new Set();
	const filtered = [];
	for (const item of raw) {
		if (item.message === "schema is false") {
			const slash = item.path.lastIndexOf("/");
			const parent = slash > 0 ? item.path.slice(0, slash) : "/";
			const prop = slash >= 0 ? item.path.slice(slash + 1) : item.path;
			if (additionalPropParents.has(parent)) continue;
			const isIndex = /^\d+$/u.test(prop);
			filtered.push({
				path: item.path,
				message: isIndex
					? `desteklenmeyen fazla dizi öğesi (izin verilen maksimum öğe sayısı aşıldı)`
					: `desteklenmeyen alan ("${prop}")`,
			});
			continue;
		}
		if (
			unionConstPaths.has(item.path)
			&& UNION_CONST_MSG_RE.test(item.message)
		) {
			if (emittedUnionPaths.has(item.path)) continue;
			emittedUnionPaths.add(item.path);
			const allowed = extractAllowedLiterals(resolveSchemaNode(schema, item.path));
			const resolved = resolveInstancePath(value, item.path);
			const receivedHint = resolved.found ? ` [gelen: ${JSON.stringify(resolved.value)}]` : "";
			filtered.push({
				path: item.path,
				message: allowed.length > 0
					? `geçersiz değer; izin verilen değerler: ${allowed.join(" | ")}${receivedHint}`
					: `geçersiz sabit/birleşim değeri${receivedHint}`,
			});
			continue;
		}
		const extra = disallowedByParent.get(item.path);
		if (extra && extra.size > 0 && item.message.includes("additional properties")) {
			filtered.push({ path: item.path, message: `${item.message} (izin verilmeyen alan: ${[...extra].join(", ")})` });
			continue;
		}
		const annotated = annotateRepairMessage(value, item.path, item.message);
		filtered.push(annotated === item.message ? item : { path: item.path, message: annotated });
	}
	const bounded = filtered.slice(0, maxErrors);
	const lines = [
		`Şema doğrulamasında ${filtered.length} hata bulundu; yalnızca hatalı alanları düzeltip yeniden gönderin:`,
		...bounded.map((item) => `- ${item.path}: ${item.message}`),
	];
	if (filtered.length > bounded.length) {
		lines.push(`- ... ve ${filtered.length - bounded.length} ek hata.`);
	}
	return { ok: false, errors: bounded, feedback: lines.join("\n") };
}
