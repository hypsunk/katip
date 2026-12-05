// Lightweight ORCID ID validation/normalization helper so adapters needing
// only `normalizeOrcidId` do not statically import the full ORCID API client.

const ORCID_URL_PREFIX_RE = /^https?:\/\/(?:www\.|sandbox\.)?orcid\.org\//i;
const ORCID_SCHEME_PREFIX_RE = /^orcid\s*:\s*/i;
const ORCID_SHAPE_RE = /^(\d{4})-?(\d{4})-?(\d{4})-?(\d{3}[\dXx])$/;

/** ISO/IEC 7064 MOD 11-2 sağlama toplamı doğrulaması. */
export function isValidOrcidChecksum(orcid: string): boolean {
	const compact = orcid.replace(/-/g, "").toUpperCase();
	if (!/^\d{15}[\dX]$/.test(compact)) return false;
	let total = 0;
	for (let i = 0; i < 15; i += 1) {
		total = (total + Number.parseInt(compact[i]!, 10)) * 2;
	}
	const remainder = total % 11;
	const result = (12 - remainder) % 11;
	const expected = result === 10 ? "X" : String(result);
	return compact[15] === expected;
}

/** ORCID kimliğini `0000-0002-1825-0097` biçimine çevirir ve sağlama toplamını doğrular. */
export function normalizeOrcidId(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const cleaned = value
		.trim()
		.replace(ORCID_URL_PREFIX_RE, "")
		.replace(ORCID_SCHEME_PREFIX_RE, "")
		.replace(/\/+$/, "")
		.trim();
	const match = cleaned.match(ORCID_SHAPE_RE);
	if (!match) return undefined;
	const formatted = `${match[1]}-${match[2]}-${match[3]}-${match[4]!.toUpperCase()}`;
	return isValidOrcidChecksum(formatted) ? formatted : undefined;
}
