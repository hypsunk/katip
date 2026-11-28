import assert from "node:assert/strict";
import test from "node:test";

import { verificationCoversDraft } from "../scripts/lib/research/index.mjs";

test("tam belge doğrulamayı kapsar", () => {
	const draft = "# Rapor\n\n" + "Kanıt paragrafı [1].\n".repeat(200);
	assert.equal(verificationCoversDraft(draft, `${draft}\n## Kaynaklar\n`), true);
});

test("kısa doğrulama notu taslağı kapsamaz", () => {
	const draft = "# Rapor\n\n" + "Kanıt paragrafı [1].\n".repeat(200);
	const note = "Doğrulama notu: 3 PubMed snapshot'ı bulundu.";
	assert.equal(verificationCoversDraft(draft, note), false);
});

test("boş draft kapsam denetiminde geçmez", () => {
	assert.equal(verificationCoversDraft("", "# Belge\n"), false);
	assert.equal(verificationCoversDraft("   ", "# Belge\n"), false);
});

test("boş doğrulama kapsamaz", () => {
	assert.equal(verificationCoversDraft("# Rapor\n", ""), false);
	assert.equal(verificationCoversDraft("# Rapor\n", "   "), false);
});

test("tam %60 sınırı kapsar", () => {
	const draft = "a".repeat(1000);
	const verification = "b".repeat(600);
	assert.equal(verificationCoversDraft(draft, verification), true);
	assert.equal(verificationCoversDraft(draft, "b".repeat(599)), false);
});
