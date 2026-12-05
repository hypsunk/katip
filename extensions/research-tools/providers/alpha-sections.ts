const SECTION_ALIASES: Record<string, string[]> = {
	abstract: ["abstract", "summary", "overview"],
	introduction: ["introduction", "background", "motivation"],
	methodology: ["methodology", "methods", "approach", "method"],
	experiments: ["experiments", "experimental setup", "evaluation setup", "setup"],
	results: ["results", "findings", "performance"],
	discussion: ["discussion", "analysis", "interpretation"],
	limitations: ["limitations", "limit", "weaknesses"],
	conclusion: ["conclusion", "conclusions", "closing"],
};

const ALIAS_TO_SECTION = new Map<string, string>();
let MAX_ALIAS_ALPHA_COUNT = 0;
for (const [section, aliases] of Object.entries(SECTION_ALIASES)) {
	for (const alias of aliases) {
		ALIAS_TO_SECTION.set(alias, section);
		const alphaCount = alias.replace(/[^a-z]/g, "").length;
		if (alphaCount > MAX_ALIAS_ALPHA_COUNT) MAX_ALIAS_ALPHA_COUNT = alphaCount;
	}
}
const LEADING_HASH_RE = /^[#\s]+/;
const LEADING_NUM_RE = /^[0-9]+(?:\.[0-9]+)*\s+/;
const NON_ALPHA_RE = /[^a-z\s]/g;
const MULTI_SPACE_RE = /\s+/g;
const MD_HEADING_RE = /^\s*(#{1,6})\s+\S/;
const NUM_CLOSING_RE = /^\s*[0-9]{1,2}\.?\s+[A-Z][A-Za-z\s\-/]{1,60}:?\s*$/;
const CAPS_CLOSING_RE = /^[A-Z][A-Z\s\-/]{2,40}:?$/;

function hasCandidateAliasAlphaCount(text: string): boolean {
	let count = 0;
	for (let i = 0; i < text.length; i += 1) {
		const c = text.charCodeAt(i);
		if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) {
			if (++count > MAX_ALIAS_ALPHA_COUNT) return false;
		}
	}
	return count > 0;
}

function matchesNumberedClosingHeading(trimmed: string): boolean {
	let p = 1;
	if (p < trimmed.length && trimmed.charCodeAt(p) >= 48 && trimmed.charCodeAt(p) <= 57) p += 1;
	if (p < trimmed.length && trimmed.charCodeAt(p) === 46 /* '.' */) p += 1;
	const wsStart = p;
	while (p < trimmed.length) {
		const c = trimmed.charCodeAt(p);
		if (c === 32 || (c >= 9 && c <= 13) || (c > 127 && /\s/.test(trimmed[p]!))) p += 1;
		else break;
	}
	if (p === wsStart || trimmed.length - p > 62) return false;
	return NUM_CLOSING_RE.test(trimmed);
}

type SectionMap = Record<string, unknown>;

function normalizeToken(value: string): string {
	return value
		.trim()
		.toLowerCase()
		.replace(LEADING_HASH_RE, "")
		.replace(LEADING_NUM_RE, "")
		.replace(NON_ALPHA_RE, " ")
		.replace(MULTI_SPACE_RE, " ")
		.trim();
}

function toRecord(value: unknown): Record<string, unknown> | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	return value as Record<string, unknown>;
}

function canonicalizeSection(value: string): string | undefined {
	const token = normalizeToken(value);
	return token ? ALIAS_TO_SECTION.get(token) : undefined;
}

function buildSectionList(section?: string, sections?: string[]): string[] {
	const tokens = [section, ...(sections ?? [])].filter((value): value is string => typeof value === "string");
	const unique = new Set<string>();
	for (const token of tokens) {
		const normalized = canonicalizeSection(token);
		if (normalized) unique.add(normalized);
	}
	return [...unique];
}

function pickObjectSections(content: unknown, requested: string[]): SectionMap {
	const selected: SectionMap = {};
	const record = toRecord(content);
	if (!record) return selected;

	const entries = Object.entries(record);
	for (const section of requested) {
		const aliases = SECTION_ALIASES[section] ?? [section];
		for (const [key, value] of entries) {
			if (aliases.includes(normalizeToken(key))) {
				selected[section] = value;
				break;
			}
		}
	}

	const nestedSections = toRecord(record.sections);
	if (nestedSections) {
		for (const section of requested) {
			if (section in selected) continue;
			const aliases = SECTION_ALIASES[section] ?? [section];
			for (const [key, value] of Object.entries(nestedSections)) {
				if (aliases.includes(normalizeToken(key))) {
					selected[section] = value;
					break;
				}
			}
		}
	}

	return selected;
}

function markdownHeadingLevel(line: string): number {
	const match = MD_HEADING_RE.exec(line);
	return match?.[1] ? match[1].length : 0;
}

function isClosingSectionHeading(line: string, trimmed: string, activeLevel: number, activeSection: string, maybeSection: string | undefined): boolean {
	if (maybeSection && maybeSection !== activeSection) return true;
	const first = trimmed.charCodeAt(0);
	if (first === 35 /* '#' */) {
		const level = markdownHeadingLevel(line);
		if (level > 0) return activeLevel === 0 || level <= activeLevel;
	}
	if (first >= 48 && first <= 57 && matchesNumberedClosingHeading(trimmed)) return true;
	if (first >= 65 && first <= 90 && trimmed.length <= 42 && CAPS_CLOSING_RE.test(trimmed) && trimmed.split(/\s+/).length <= 5) return true;
	return false;
}

function pickTextSections(content: string, requested: string[]): SectionMap {
	const selected: SectionMap = {};
	if (!requested.length) return selected;

	const requestedSet = new Set(requested);
	const lines = content.split(/\r?\n/);
	let activeSection: string | undefined;
	let activeBuffer: string[] | undefined;
	let activeLevel = 0;
	const buffers = new Map<string, string[]>();

	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i]!;
		const trimmed = line.trim();
		const maybeSection = trimmed.length > 0 && hasCandidateAliasAlphaCount(trimmed) ? canonicalizeSection(trimmed) : undefined;
		if (maybeSection && requestedSet.has(maybeSection)) {
			activeSection = maybeSection;
			activeLevel = trimmed.charCodeAt(0) === 35 ? markdownHeadingLevel(line) : 0;
			activeBuffer = buffers.get(maybeSection);
			if (!activeBuffer) {
				activeBuffer = [];
				buffers.set(maybeSection, activeBuffer);
			}
			continue;
		}

		if (activeSection && trimmed.length > 0) {
			const c0 = trimmed.charCodeAt(0);
			if (maybeSection || c0 === 35 || (c0 >= 48 && c0 <= 57) || (c0 >= 65 && c0 <= 90 && trimmed.length <= 42)) {
				if (isClosingSectionHeading(line, trimmed, activeLevel, activeSection, maybeSection)) {
					activeSection = undefined;
					activeBuffer = undefined;
					activeLevel = 0;
				}
			}
		}

		if (activeBuffer) activeBuffer.push(line);
	}

	for (const section of requested) {
		const body = (buffers.get(section) ?? []).join("\n").trim();
		if (body) selected[section] = body;
	}

	return selected;
}

export type ExtractPaperSectionsResult = {
	requested: string[];
	selected: SectionMap;
	missing: string[];
};

export function extractPaperSections(content: unknown, section?: string, sections?: string[]): ExtractPaperSectionsResult {
	const requested = buildSectionList(section, sections);
	if (!requested.length) {
		return { requested: [], selected: {}, missing: [] };
	}

	const selected = typeof content === "string" ? pickTextSections(content, requested) : pickObjectSections(content, requested);
	const missing = requested.filter((name) => !(name in selected));
	return { requested, selected, missing };
}
