import assert from "node:assert/strict";
import test from "node:test";
import { Type } from "typebox";

import {
	formatRepairFeedback,
	normalizeEnumFields,
	parseTolerantJson,
} from "../scripts/lib/research/index.mjs";

test("parseTolerantJson BOM, kod çiti, sondaki virgül ve çevre metni ayıklar", () => {
	const direct = parseTolerantJson({ ok: true, count: 2 });
	assert.equal(direct.ok, true);
	if (direct.ok) assert.deepEqual(direct.value, { ok: true, count: 2 });

	const messy = `\uFEFFİşte istediğiniz sonuç:\n\`\`\`json\n{\n  "title": "Test",\n  "items": [1, 2,],\n}\n\`\`\`\nİyi çalışmalar!`;
	const parsed = parseTolerantJson(messy);
	assert.equal(parsed.ok, true, parsed.ok ? "" : parsed.error);
	if (parsed.ok) {
		assert.deepEqual(parsed.value, { title: "Test", items: [1, 2] });
	}

	const invalid = parseTolerantJson("bu bir json değildir");
	assert.equal(invalid.ok, false);

	const empty = parseTolerantJson("   ");
	assert.equal(empty.ok, false);
});

test("normalizeEnumFields büyük/küçük harf ve null dizelerini kanonikleştirir", () => {
	const input = {
		severity: "fatal",
		status: "  Pass With Notes ",
		note: "null",
		empty: "",
		nested: [{ severity: "Minor", comment: "ok" }],
	};
	const normalized = normalizeEnumFields(
		input,
		{
			severity: { fatal: "FATAL", major: "MAJOR", minor: "MINOR" },
			status: { "pass with notes": "PASS WITH NOTES", blocked: "BLOCKED" },
		},
		{ stripNullStrings: true, stripEmptyStrings: true },
	);
	assert.deepEqual(normalized, {
		severity: "FATAL",
		status: "PASS WITH NOTES",
		nested: [{ severity: "MINOR", comment: "ok" }],
	});
});

test("formatRepairFeedback TypeBox şema hatalarını yollarla raporlar", () => {
	const Schema = Type.Object(
		{
			count: Type.Integer({ minimum: 1 }),
			items: Type.Array(
				Type.Object({ severity: Type.Union([Type.Literal("FATAL"), Type.Literal("MINOR")]) }, { additionalProperties: false }),
			),
		},
		{ additionalProperties: false },
	);

	const ok = formatRepairFeedback(Schema, { count: 2, items: [{ severity: "FATAL" }] });
	assert.equal(ok.ok, true);
	assert.equal(ok.errors.length, 0);

	const bad = formatRepairFeedback(Schema, { count: 0, items: [{ severity: "YANLIS" }] });
	assert.equal(bad.ok, false);
	assert.ok(bad.errors.some((err) => err.path === "/count"));
	assert.ok(bad.errors.some((err) => err.path === "/items/0/severity"));
	assert.match(bad.feedback, /\/count/u);
	assert.match(bad.feedback, /\/items\/0\/severity/u);
});
