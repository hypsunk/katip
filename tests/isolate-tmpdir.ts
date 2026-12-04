// Give each test process its own temp root and remove it on exit, so homes
// created with mkdtempSync(tmpdir()) do not pile up in the system temp dir.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "katip-test-"));
process.env.TMPDIR = process.env.TEMP = process.env.TMP = root;
if (!process.env.KATIP_HOME) {
	process.env.KATIP_HOME = join(root, "katip-home");
}
process.env.PI_OFFLINE ??= "1";
process.env.PI_TELEMETRY ??= "0";
process.on("exit", () => {
	try {
		rmSync(root, { recursive: true, force: true });
	} catch {}
});
