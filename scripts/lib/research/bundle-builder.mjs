// Kompakt ajan kanıt yargısından (`{ claims, evidence }`) tam kanıt önerisi
// (`.claims.proposed.json`) üretir: alıntıları snapshot artefaktlarında
// birebir konumlandırır, hash/konum/kapsam alanlarını otomatik türetir.
import { existsSync } from "node:fs";

import { Type } from "typebox";

import { normalizeForComparison, normalizeOriginKey } from "./evidence.mjs";
import { formatRepairFeedback, normalizeEnumFields, parseTolerantJson } from "./normalize-json.mjs";
import { EVIDENCE_BUNDLE_FILE_SUFFIX, EVIDENCE_SCHEMA_VERSION } from "./schemas.mjs";
import {
	readJsonFile,
	readTextFile,
	resolveWorkspacePath,
	resolveWorkspaceRoot,
	sha256,
	stripBom,
	writeFileAtomicSync,
} from "./workspace.mjs";

const QUOTE_ITEM_SCHEMA = Type.Union([
	Type.String({ minLength: 1, maxLength: 4000 }),
	Type.Object(
		{
			quote: Type.String({ minLength: 1, maxLength: 4000 }),
			occurrence: Type.Optional(Type.Integer({ minimum: 0, maximum: 1000 })),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			text: Type.String({ minLength: 1, maxLength: 4000 }),
			occurrence: Type.Optional(Type.Integer({ minimum: 0, maximum: 1000 })),
		},
		{ additionalProperties: false },
	),
]);

export const EVIDENCE_JUDGMENT_SCHEMA = Type.Object(
	{
		schemaVersion: Type.Literal(1),
		assessorId: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
		claims: Type.Array(
			Type.Object(
				{
					id: Type.String({ minLength: 1, maxLength: 64 }),
					text: Type.String({ minLength: 1, maxLength: 4000 }),
					critical: Type.Optional(Type.Boolean()),
				},
				{ additionalProperties: false },
			),
			{ minItems: 1, maxItems: 300 },
		),
		evidence: Type.Array(
			Type.Object(
				{
					claimId: Type.String({ minLength: 1, maxLength: 64 }),
					snapshotId: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
					sourceId: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
					quotes: Type.Optional(Type.Array(QUOTE_ITEM_SCHEMA, { maxItems: 10 })),
					assessment: Type.Union([Type.Literal("assessed"), Type.Literal("unassessable")]),
					verdict: Type.Union([
						Type.Literal("supports"),
						Type.Literal("contradicts"),
						Type.Literal("does_not_address"),
						Type.Null(),
					]),
					rationale: Type.String({ minLength: 1, maxLength: 3000 }),
					assessedCoverage: Type.Optional(Type.Union([Type.Number({ minimum: 0, maximum: 1 }), Type.Null()])),
				},
				{ additionalProperties: false },
			),
			{ maxItems: 1000 },
		),
		// Kaynağın dayandığı veri kümesi/kohort/çalışma beyanı; isteğe bağlı.
		origins: Type.Optional(
			Type.Array(
				Type.Object(
					{
						sourceId: Type.String({ minLength: 1, maxLength: 200 }),
						originId: Type.String({ minLength: 1, maxLength: 200 }),
						basis: Type.String({ minLength: 1, maxLength: 500 }),
					},
					{ additionalProperties: false },
				),
				{ maxItems: 1000 },
			),
		),
	},
	{ additionalProperties: false },
);

/** `origins` beyanını kaynak kayıtlarına yazar; boş veya çelişkili kayıt hata döner. */
function applyOriginDeclarations(sources, origins) {
	const errors = [];
	const known = new Set(sources.map((source) => source?.id).filter((id) => typeof id === "string"));
	const declared = new Map();
	for (const [index, entry] of (Array.isArray(origins) ? origins : []).entries()) {
		const where = `/origins/${index}`;
		const sourceId = entry.sourceId.trim(), originId = entry.originId.trim(), basis = entry.basis.trim();
		const existing = declared.get(sourceId);
		if (sourceId.length === 0) errors.push({ path: `${where}/sourceId`, message: "Köken kaydı boş sourceId ile yazılamaz." });
		else if (!known.has(sourceId)) errors.push({ path: `${where}/sourceId`, message: `Bilinmeyen sourceId "${sourceId}": köken yalnız paketteki bir kaynağa bağlanabilir. sourceId, kaynak_hazirla tablosunun sourceId sütunundan alınır; snapshotId'den türetilmez.` });
		else if (originId.length === 0) errors.push({ path: `${where}/originId`, message: `Kaynak "${sourceId}" için originId boş olamaz; veri kümesi, kohort veya çalışmanın adı ya da DOI'si yazılmalıdır.` });
		else if (basis.length === 0) errors.push({ path: `${where}/basis`, message: `Kaynak "${sourceId}" için basis boş olamaz; kökenin kaynakta nerede yazdığı belirtilmelidir.` });
		else if (existing && existing.key !== normalizeOriginKey(originId)) errors.push({ path: `${where}/originId`, message: `Kaynak "${sourceId}" iki farklı kökene bağlanmış: "${existing.originId}" ve "${originId}"; bir kaynak tek kökene bağlıdır.` });
		else if (!existing) declared.set(sourceId, { key: normalizeOriginKey(originId), originId, basis });
	}
	if (declared.size === 0) return { errors, sources };
	return {
		errors,
		sources: sources.map((source) => {
			const hit = source && typeof source === "object" ? declared.get(source.id) : undefined;
			return hit ? { ...source, originId: hit.originId, originBasis: hit.basis } : source;
		}),
	};
}

const ASSESSMENT_ENUM_RULES = {
	assessment: {
		assessed: "assessed",
		değerlendirildi: "assessed",
		degerlendirildi: "assessed",
		unassessable: "unassessable",
		erişilemedi: "unassessable",
		erisilemedi: "unassessable",
		değerlendirilemedi: "unassessable",
		degerlendirilemedi: "unassessable",
	},
	verdict: {
		supports: "supports",
		destekliyor: "supports",
		contradicts: "contradicts",
		çelişiyor: "contradicts",
		celisiyor: "contradicts",
		does_not_address: "does_not_address",
		"ele almıyor": "does_not_address",
		"ele almiyor": "does_not_address",
	},
};

function artifactUnits(artifact) {
	if (!artifact || typeof artifact !== "object") return [];
	if (artifact.kind === "text" && typeof artifact.text === "string") {
		return [{ locatorBase: { kind: "text" }, text: artifact.text }];
	}
	if (artifact.kind === "pages" && Array.isArray(artifact.pages)) {
		return artifact.pages
			.filter((item) => item && typeof item.text === "string" && Number.isInteger(item.page))
			.map((item) => ({ locatorBase: { kind: "page_text", page: item.page }, text: item.text }));
	}
	if (artifact.kind === "sections" && Array.isArray(artifact.sections)) {
		return artifact.sections
			.filter((item) => item && typeof item.text === "string" && typeof item.section === "string")
			.map((item) => ({ locatorBase: { kind: "section_text", section: item.section }, text: item.text }));
	}
	return [];
}

const EXTRA_WS_RE = /[\s\u00A0\u200B\uFEFF]/u;
const SMART_DQUOTE_RE = /[“”„‟]/gu;
const SMART_SQUOTE_RE = /[‘’‚‛]/gu;
const SMART_DASH_RE = /[–—]/gu;
const WS_COLLAPSE_RE = /\s+/gu;
const artifactNormUnitCache = new WeakMap();
const artifactCompareCache = new WeakMap();

function isAsciiWs(code) {
	return code === 32 || (code >= 9 && code <= 13);
}

function isEscapableAscii(code) {
	return code === 37 || code === 95 || code === 38 || code === 123 || code === 125 || code === 35 || code === 36;
}

function unitCacheKey(unit) {
	const loc = unit.locatorBase;
	if (loc.kind === "page_text") return `p:${loc.page}`;
	if (loc.kind === "section_text") return `s:${loc.section}`;
	return "t";
}

function getCachedNormalizedUnit(artifact, unit) {
	if (!artifact || typeof artifact !== "object") return normalizeWithIndexMap(unit.text);
	let map = artifactNormUnitCache.get(artifact);
	if (!map) {
		map = new Map();
		artifactNormUnitCache.set(artifact, map);
	}
	const key = unitCacheKey(unit);
	const hit = map.get(key);
	if (hit && hit.text === unit.text) return hit.mapped;
	const mapped = normalizeWithIndexMap(unit.text);
	map.set(key, { text: unit.text, mapped });
	return mapped;
}

function getCachedCompareUnit(artifact, unit) {
	if (!artifact || typeof artifact !== "object") return normalizeForComparison(unit.text);
	let map = artifactCompareCache.get(artifact);
	if (!map) {
		map = new Map();
		artifactCompareCache.set(artifact, map);
	}
	const key = unitCacheKey(unit);
	const hit = map.get(key);
	if (hit && hit.text === unit.text) return hit.norm;
	const norm = normalizeForComparison(unit.text);
	map.set(key, { text: unit.text, norm });
	return norm;
}

function normalizeWithIndexMap(text) {
	const len = text.length;
	const parts = [];
	const origStart = [];
	const origEnd = [];
	let pendingSpaceStart = -1;
	let pendingSpaceEnd = -1;
	const flushSpace = () => {
		if (pendingSpaceStart >= 0 && origStart.length > 0) {
			parts.push(" ");
			origStart.push(pendingSpaceStart);
			origEnd.push(pendingSpaceEnd);
		}
		pendingSpaceStart = -1;
		pendingSpaceEnd = -1;
	};
	for (let i = 0; i < len; ) {
		const code = text.charCodeAt(i);
		if (code < 128) {
			if (isAsciiWs(code)) {
				if (pendingSpaceStart < 0) pendingSpaceStart = i;
				pendingSpaceEnd = i + 1;
				i += 1;
				continue;
			}
			if (code === 92) {
				let slashEnd = i + 1;
				while (slashEnd < len && text.charCodeAt(slashEnd) === 92) slashEnd += 1;
				if (slashEnd < len && isEscapableAscii(text.charCodeAt(slashEnd))) {
					flushSpace();
					parts.push(text[slashEnd]);
					origStart.push(i);
					origEnd.push(slashEnd + 1);
					i = slashEnd + 1;
					continue;
				}
			}
			flushSpace();
			const runStart = i;
			while (i < len) {
				const c = text.charCodeAt(i);
				if (c >= 128 || isAsciiWs(c) || c === 92) break;
				origStart.push(i);
				origEnd.push(i + 1);
				i += 1;
			}
			if (i === runStart) {
				parts.push("\\");
				origStart.push(i);
				origEnd.push(i + 1);
				i += 1;
			} else {
				parts.push(text.slice(runStart, i));
			}
			continue;
		}
		const cp = text.codePointAt(i);
		const step = cp > 0xffff ? 2 : 1;
		if (cp === 0x00ad) {
			i += step;
			continue;
		}
		const rawCh = text.slice(i, i + step);
		if (cp === 0x00a0 || cp === 0x200b || cp === 0xfeff || EXTRA_WS_RE.test(rawCh)) {
			if (pendingSpaceStart < 0) pendingSpaceStart = i;
			pendingSpaceEnd = i + step;
			i += step;
			continue;
		}
		flushSpace();
		const mapped = rawCh
			.normalize("NFC")
			.replace(SMART_DQUOTE_RE, '"')
			.replace(SMART_SQUOTE_RE, "'")
			.replace(SMART_DASH_RE, "-");
		for (const outCh of mapped) {
			parts.push(outCh);
			for (let u = 0; u < outCh.length; u += 1) {
				origStart.push(i);
				origEnd.push(i + step);
			}
		}
		i += step;
	}
	return { normalized: parts.join(""), origStart, origEnd };
}

function formatMatchSnippet(unitText, start, end, radius = 40) {
	const beforeStart = Math.max(0, start - radius);
	const afterEnd = Math.min(unitText.length, end + radius);
	const prefix = beforeStart > 0 ? "…" : "";
	const suffix = afterEnd < unitText.length ? "…" : "";
	const before = unitText.slice(beforeStart, start).replace(WS_COLLAPSE_RE, " ");
	const matched = unitText.slice(start, end).replace(WS_COLLAPSE_RE, " ");
	const after = unitText.slice(end, afterEnd).replace(WS_COLLAPSE_RE, " ");
	return `${prefix}${before}«${matched}»${after}${suffix}`;
}

function formatAmbiguousReason(matches, normalized = false) {
	const maxPreview = 3;
	const previews = matches.slice(0, maxPreview).map((m, idx) => {
		const locTag =
			m.locator.kind === "page_text"
				? `sayfa ${m.locator.page}`
				: m.locator.kind === "section_text"
					? `bölüm "${m.locator.section}"`
					: `konum ${m.locator.start}`;
		return `[#${idx} (${locTag})]: "${formatMatchSnippet(m.unitText, m.locator.start, m.locator.end, 40)}"`;
	});
	const moreNote = matches.length > maxPreview ? ` (+${matches.length - maxPreview} eşleşme daha)` : "";
	const normTag = normalized ? " (normalize)" : "";
	return `Alıntı${normTag} birden fazla yerde geçiyor (${matches.length} eşleşme); daha uzun/benzersiz bir parça seçin veya \`occurrence\` (0..${matches.length - 1}) belirtin. Eşleşmeler: ${previews.join(" | ")}${moreNote}`;
}

function buildAmbiguousResult(matches, normalized = false) {
	return {
		ok: false,
		reason: formatAmbiguousReason(matches, normalized),
		matchCount: matches.length,
		matches: matches.slice(0, 3).map((m, idx) => ({
			occurrence: idx,
			locator: m.locator,
			snippet: formatMatchSnippet(m.unitText, m.locator.start, m.locator.end, 40),
		})),
	};
}

/**
 * Verilen alıntıyı snapshot artefaktı içinde birebir arar; tek eşleşmede UTF-16
 * konumu ve sha256 özetini döndürür. Birden fazla eşleşmede isteğe bağlı
 * `occurrence` (0 tabanlı tam sayı) ile açık ayrıştırma yapar; verilmezse
 * eşleşme sayısı ve çevre bağlam parçacıklarıyla eyleme dönüştürülebilir hata döner.
 * `allowNormalizedSnap: true` iken boşluk/NFC/yumuşak-tire/akıllı-tırnak farkı olan
 * eşleşmelerde kanonik dilime oturtur.
 */
export function locateQuoteInArtifact(artifact, quote, options = {}) {
	let quoteText = "";
	let occurrence = options.occurrence;
	if (typeof quote === "string") {
		quoteText = quote;
	} else if (quote && typeof quote === "object" && !Array.isArray(quote)) {
		quoteText = typeof quote.quote === "string" ? quote.quote : (typeof quote.text === "string" ? quote.text : "");
		if (quote.occurrence !== undefined) occurrence = quote.occurrence;
	}
	if (typeof quoteText !== "string" || quoteText.length === 0) {
		return { ok: false, reason: "Alıntı metni boş olamaz." };
	}
	const hasOccurrence = occurrence !== undefined && occurrence !== null;
	if (hasOccurrence && (!Number.isInteger(occurrence) || occurrence < 0)) {
		return { ok: false, reason: `Geçersiz occurrence (${String(occurrence)}): 0 tabanlı negatif olmayan bir tam sayı olmalıdır.` };
	}
	const units = artifactUnits(artifact);
	if (units.length === 0) {
		return { ok: false, reason: "Snapshot artefaktı okunabilir metin içermiyor." };
	}
	const matches = [];
	for (const unit of units) {
		let fromIndex = 0;
		while (fromIndex <= unit.text.length - quoteText.length) {
			const idx = unit.text.indexOf(quoteText, fromIndex);
			if (idx < 0) break;
			matches.push({
				locator: { ...unit.locatorBase, start: idx, end: idx + quoteText.length },
				unitText: unit.text,
			});
			fromIndex = idx + 1;
		}
	}
	if (matches.length === 1) {
		if (hasOccurrence && occurrence >= matches.length) {
			return {
				ok: false,
				reason: `Belirtilen occurrence (${occurrence}) geçersiz; yalnızca 1 eşleşme bulundu (geçerli aralık: 0..0).`,
				matchCount: 1,
			};
		}
		return { ok: true, locator: matches[0].locator, quoteHash: sha256(quoteText) };
	}
	if (matches.length > 1) {
		if (hasOccurrence) {
			if (occurrence >= matches.length) {
				return {
					ok: false,
					reason: `Belirtilen occurrence (${occurrence}) sınır dışında; ${matches.length} eşleşme bulundu (geçerli aralık: 0..${matches.length - 1}). ${formatAmbiguousReason(matches, false)}`,
					matchCount: matches.length,
				};
			}
			const hit = matches[occurrence];
			return {
				ok: true,
				locator: hit.locator,
				quoteHash: sha256(quoteText),
				occurrence,
				matchCount: matches.length,
			};
		}
		return buildAmbiguousResult(matches, false);
	}
	if (options.allowNormalizedSnap === true) {
		const normQuote = normalizeWithIndexMap(quoteText.trim()).normalized;
		if (normQuote.length > 0) {
			const snapMatches = [];
			for (const unit of units) {
				const mapped = getCachedNormalizedUnit(artifact, unit);
				let from = 0;
				while (from <= mapped.normalized.length - normQuote.length) {
					const idx = mapped.normalized.indexOf(normQuote, from);
					if (idx < 0) break;
					const start = mapped.origStart[idx];
					const end = mapped.origEnd[idx + normQuote.length - 1];
					const canonicalQuote = unit.text.slice(start, end);
					snapMatches.push({
						locator: { ...unit.locatorBase, start, end },
						canonicalQuote,
						unitText: unit.text,
					});
					from = idx + 1;
				}
			}
			if (snapMatches.length === 1) {
				if (hasOccurrence && occurrence >= snapMatches.length) {
					return {
						ok: false,
						reason: `Belirtilen occurrence (${occurrence}) geçersiz; yalnızca 1 normalize eşleşme bulundu (geçerli aralık: 0..0).`,
						matchCount: 1,
					};
				}
				const hit = snapMatches[0];
				return {
					ok: true,
					locator: hit.locator,
					quoteHash: sha256(hit.canonicalQuote),
					canonicalQuote: hit.canonicalQuote,
					normalizedMatch: true,
				};
			}
			if (snapMatches.length > 1) {
				if (hasOccurrence) {
					if (occurrence >= snapMatches.length) {
						return {
							ok: false,
							reason: `Belirtilen occurrence (${occurrence}) sınır dışında; ${snapMatches.length} normalize eşleşme bulundu (geçerli aralık: 0..${snapMatches.length - 1}). ${formatAmbiguousReason(snapMatches, true)}`,
							matchCount: snapMatches.length,
						};
					}
					const hit = snapMatches[occurrence];
					return {
						ok: true,
						locator: hit.locator,
						quoteHash: sha256(hit.canonicalQuote),
						canonicalQuote: hit.canonicalQuote,
						normalizedMatch: true,
						occurrence,
						matchCount: snapMatches.length,
					};
				}
				return buildAmbiguousResult(snapMatches, true);
			}
		}
	}
	const normalizedQuote = normalizeForComparison(quoteText);
	if (normalizedQuote.length > 0) {
		for (const unit of units) {
			if (getCachedCompareUnit(artifact, unit).includes(normalizedQuote)) {
				return {
					ok: false,
					reason: "Alıntı birebir eşleşmedi (boşluk/NFC farkı var); snapshot metnindeki birebir yazımı kullanın.",
				};
			}
		}
	}
	return { ok: false, reason: "Alıntı snapshot artefaktı içinde bulunamadı." };
}

function preprocessJudgment(raw) {
	const parsed = parseTolerantJson(raw);
	if (!parsed.ok) return parsed;
	if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
		return { ok: false, error: "Kanıt yargısı JSON nesnesi olmalıdır." };
	}
	const copy = normalizeEnumFields(
		{ ...parsed.value },
		ASSESSMENT_ENUM_RULES,
		{ stripNullStrings: true, stripEmptyStrings: true },
	);
	if (copy.schemaVersion === undefined || copy.schemaVersion === "1") {
		copy.schemaVersion = EVIDENCE_SCHEMA_VERSION;
	}
	if (Array.isArray(copy.claims)) {
		copy.claims = copy.claims.map((claim) =>
			claim && typeof claim === "object" && !Array.isArray(claim)
				? { ...claim, critical: claim.critical === undefined ? false : claim.critical }
				: claim,
		);
	}
	if (Array.isArray(copy.evidence)) {
		copy.evidence = copy.evidence.map((entry) => {
			if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
			const next = { ...entry };
			if (next.assessment === "unassessable" && next.verdict === undefined) {
				next.verdict = null;
			}
			return next;
		});
	}
	return { ok: true, value: copy };
}

function formatErrorList(errors) {
	const lines = [
		`Kanıt yargısı doğrulamasında ${errors.length} hata bulundu; yalnızca hatalı alanları düzeltin:`,
		...errors.slice(0, 15).map((item) => `- ${item.path}: ${item.message}`),
	];
	if (errors.length > 15) lines.push(`- ... ve ${errors.length - 15} ek hata.`);
	return lines.join("\n");
}

/**
 * Ajanın kompakt kanıt yargısını tam `.claims.proposed.json` önerisine dönüştürür
 * ve çalışma alanına atomik yazar.
 */
export function buildEvidenceBundleProposal({ workspace, documentPath, judgment, materialized }) {
	const workspaceRoot = resolveWorkspaceRoot(workspace);
	const docResolved = resolveWorkspacePath({
		workspaceRoot,
		target: documentPath,
		label: "belge",
		mustExist: true,
	});
	const documentDigest = sha256(stripBom(readTextFile(docResolved.absolute, "belge")));

	const pre = preprocessJudgment(judgment);
	if (!pre.ok) {
		return {
			ok: false,
			errors: [{ path: "/", message: pre.error }],
			feedback: pre.error,
		};
	}
	const schemaCheck = formatRepairFeedback(EVIDENCE_JUDGMENT_SCHEMA, pre.value);
	if (!schemaCheck.ok) {
		return { ok: false, errors: schemaCheck.errors, feedback: schemaCheck.feedback };
	}
	const value = pre.value;

	const proposalTarget = `${docResolved.relative}${EVIDENCE_BUNDLE_FILE_SUFFIX}`;
	const proposalResolved = resolveWorkspacePath({
		workspaceRoot,
		target: proposalTarget,
		label: "kanıt önerisi",
	});

	let sources = Array.isArray(materialized?.sources) ? materialized.sources : null;
	let snapshots = Array.isArray(materialized?.snapshots) ? materialized.snapshots : null;
	if ((!sources || !snapshots) && existsSync(proposalResolved.absolute)) {
		const skeleton = readJsonFile(proposalResolved.absolute, { label: "kanıt önerisi iskeleti" });
		sources = sources ?? (Array.isArray(skeleton?.sources) ? skeleton.sources : []);
		snapshots = snapshots ?? (Array.isArray(skeleton?.snapshots) ? skeleton.snapshots : []);
	}
	sources = sources ?? [];
	snapshots = snapshots ?? [];

	// Köken alanları yalnız bu yargının `origins` beyanından gelir; önceki
	// paketten kalan değerler taşınmaz, girdi nesneleri de değiştirilmez.
	sources = sources.map((source) => {
		if (!source || typeof source !== "object" || Array.isArray(source)) return source;
		const copy = { ...source };
		delete copy.originId;
		delete copy.originBasis;
		return copy;
	});

	const domainErrors = [];
	const claimIds = new Set();
	const normalizedClaims = [];
	for (const [index, claim] of value.claims.entries()) {
		if (claimIds.has(claim.id)) {
			domainErrors.push({ path: `/claims/${index}/id`, message: `Yinelenen iddia kimliği "${claim.id}".` });
			continue;
		}
		claimIds.add(claim.id);
		normalizedClaims.push({ id: claim.id, text: claim.text.trim(), critical: Boolean(claim.critical) });
	}

	const origins = applyOriginDeclarations(sources, value.origins);
	domainErrors.push(...origins.errors);
	sources = origins.sources;

	const snapshotById = new Map(snapshots.map((item) => [item.id, item]));
	const snapshotsBySourceId = new Map();
	for (const snap of snapshots) {
		const list = snapshotsBySourceId.get(snap.sourceId) ?? [];
		list.push(snap);
		snapshotsBySourceId.set(snap.sourceId, list);
	}
	const artifactCache = new Map();
	const loadArtifact = (artifactPath) => {
		if (artifactCache.has(artifactPath)) return artifactCache.get(artifactPath);
		const resolved = resolveWorkspacePath({
			workspaceRoot,
			target: artifactPath,
			label: "snapshot artefaktı",
			mustExist: true,
		});
		const artifact = readJsonFile(resolved.absolute, { label: "snapshot artefaktı" });
		artifactCache.set(artifactPath, artifact);
		return artifact;
	};

	const passages = [];
	const passageDedup = new Map();
	const assessments = [];
	const assessorId = value.assessorId ?? "verifier";

	for (const [index, item] of value.evidence.entries()) {
		const where = `/evidence/${index}`;
		if (!claimIds.has(item.claimId)) {
			domainErrors.push({ path: `${where}/claimId`, message: `Bilinmeyen claimId "${item.claimId}".` });
			continue;
		}

		let snapshot = item.snapshotId ? snapshotById.get(item.snapshotId) : undefined;
		let resolvedViaPrefixSwap = false;
		if (!snapshot && !item.snapshotId && item.sourceId) {
			const bySource = snapshotsBySourceId.get(item.sourceId) ?? [];
			if (bySource.length === 1) {
				snapshot = bySource[0];
			} else if (bySource.length > 1) {
				snapshot = bySource[0];
			} else if (/^s-/u.test(item.sourceId)) {
				const swapped = snapshotById.get(`n-${item.sourceId.slice(2)}`);
				if (swapped) {
					snapshot = swapped;
					resolvedViaPrefixSwap = true;
				}
			} else if (snapshotById.has(item.sourceId)) {
				snapshot = snapshotById.get(item.sourceId);
				resolvedViaPrefixSwap = true;
			}
		}
		if (!snapshot) {
			const availableList = snapshots.slice(0, 15).map((s) => `${s.id} (sourceId: ${s.sourceId})`);
			const moreSuffix = snapshots.length > 15 ? ` (+${snapshots.length - 15} daha)` : "";
			const availableHint = availableList.length > 0
				? ` Geçerli snapshotId listesi: ${availableList.join(", ")}${moreSuffix}.`
				: " (önce kaynakları getirin veya kaynak_hazirla çalıştırın).";
			domainErrors.push({
				path: `${where}/snapshotId`,
				message: item.snapshotId
					? `Snapshot "${item.snapshotId}" bulunamadı.${availableHint}`
					: `Snapshot kimliği (snapshotId) veya geçerli bir sourceId gerekli.${availableHint}`,
			});
			continue;
		}
		if (!resolvedViaPrefixSwap && item.sourceId && item.sourceId !== snapshot.sourceId) {
			domainErrors.push({
				path: `${where}/sourceId`,
				message: `sourceId "${item.sourceId}" snapshot'ın kaynağıyla ("${snapshot.sourceId}") uyuşmuyor.`,
			});
			continue;
		}

		const quotes = Array.isArray(item.quotes) ? item.quotes : [];
		if (item.assessment === "assessed") {
			if (item.verdict === null) {
				domainErrors.push({ path: `${where}/verdict`, message: "`assessment: assessed` iken `verdict` null olamaz." });
				continue;
			}
			if ((item.verdict === "supports" || item.verdict === "contradicts") && quotes.length === 0) {
				domainErrors.push({
					path: `${where}/quotes`,
					message: `\`${item.verdict}\` hükmü için en az bir birebir alıntı (quotes) zorunludur.`,
				});
				continue;
			}
			if (item.verdict === "does_not_address") {
				if (snapshot.scope !== "full_text" || snapshot.complete !== true) {
					domainErrors.push({
						path: `${where}/verdict`,
						message: "`does_not_address` yalnız `scope: full_text` ve `complete: true` snapshot ile verilebilir; erişilemeyen kaynak için `unassessable` kullanın.",
					});
					continue;
				}
				if (quotes.length === 0) {
					domainErrors.push({
						path: `${where}/quotes`,
						message: "`does_not_address` için en az bir temsili pasaj alıntısı (quotes) zorunludur.",
					});
					continue;
				}
			}
		} else if (item.verdict !== null) {
			domainErrors.push({ path: `${where}/verdict`, message: "`assessment: unassessable` iken `verdict` null olmalıdır." });
			continue;
		}

		const passageRefs = [];
		let artifact;
		try {
			artifact = quotes.length > 0 ? loadArtifact(snapshot.artifactPath) : null;
		} catch (error) {
			domainErrors.push({
				path: `${where}/snapshotId`,
				message: error instanceof Error ? error.message : String(error),
			});
			continue;
		}

		let quoteFailed = false;
		for (const [qIndex, quoteItem] of quotes.entries()) {
			const rawQuote = typeof quoteItem === "string"
				? quoteItem
				: (typeof quoteItem?.quote === "string" ? quoteItem.quote : (typeof quoteItem?.text === "string" ? quoteItem.text : ""));
			const located = locateQuoteInArtifact(artifact, quoteItem, { allowNormalizedSnap: true });
			if (!located.ok) {
				domainErrors.push({ path: `${where}/quotes/${qIndex}`, message: located.reason });
				quoteFailed = true;
				continue;
			}
			const canonicalQuote = located.canonicalQuote ?? rawQuote;
			const dedupKey = `${snapshot.id}::${located.quoteHash}::${JSON.stringify(located.locator)}`;
			let passageId = passageDedup.get(dedupKey);
			if (!passageId) {
				passageId = `p${passages.length + 1}`;
				passageDedup.set(dedupKey, passageId);
				passages.push({
					id: passageId,
					snapshotId: snapshot.id,
					quote: canonicalQuote,
					quoteHash: located.quoteHash,
					locator: located.locator,
				});
			}
			if (!passageRefs.includes(passageId)) passageRefs.push(passageId);
		}
		if (quoteFailed) continue;

		const defaultCoverage = snapshot.scope === "full_text" && snapshot.complete === true ? 1 : 0.5;
		assessments.push({
			id: `a${assessments.length + 1}`,
			claimId: item.claimId,
			sourceId: snapshot.sourceId,
			snapshotId: snapshot.id,
			assessment: item.assessment,
			verdict: item.assessment === "unassessable" ? null : item.verdict,
			scope: item.assessment === "unassessable" ? null : snapshot.scope,
			rationale: item.rationale.trim(),
			passageRefs,
			assessedCoverage:
				item.assessment === "unassessable"
					? null
					: (typeof item.assessedCoverage === "number" ? item.assessedCoverage : defaultCoverage),
			assessor: { kind: "agent", id: assessorId },
		});
	}

	if (domainErrors.length > 0) {
		return { ok: false, errors: domainErrors, feedback: formatErrorList(domainErrors) };
	}

	const proposal = {
		schemaVersion: EVIDENCE_SCHEMA_VERSION,
		documentDigest,
		sources,
		snapshots,
		passages,
		claims: normalizedClaims,
		assessments,
	};
	writeFileAtomicSync(proposalResolved.absolute, `${JSON.stringify(proposal, null, 2)}\n`);

	return {
		ok: true,
		proposalPath: proposalResolved.relative,
		proposal,
		stats: {
			sources: sources.length,
			snapshots: snapshots.length,
			passages: passages.length,
			claims: normalizedClaims.length,
			assessments: assessments.length,
		},
	};
}
