// `katip arastirma` uyumluluk cephesi: CLI `research-cli.ts` üzerinden sıfır ağır
// üst düzey import ile çalışır; senkron `validateResumeRequest` ise mevcut sözleşmeyi korur.
import { ResearchError, resumeRun } from "../../scripts/lib/research/index.mjs";

export {
	RESEARCH_USAGE,
	runEvidenceCheck,
	runResearchCommand,
	type EvidenceCheckOutcome,
	type ResearchCommandInput,
} from "./research-cli.js";

export interface ResumeRequest {
	workflow: "derinarastir" | "literatur";
	slug: string;
}

/**
 * `--devam` isteğini Pi başlatılmadan önce doğrular. Bozuk/eksik/yabancı
 * workspace state'i ya da hash değişimi burada hata verir; --devam Pi argv'sine
 * hiçbir zaman geçmez.
 */
export function validateResumeRequest(input: {
	workspace: string;
	workflow: string | undefined;
	slug: string | undefined;
	rest: string[];
	prompt?: string;
	mode?: string;
	sessionFlags: boolean;
}): ResumeRequest {
	if (input.workflow !== undefined && input.workflow !== "derinarastir" && input.workflow !== "literatur") {
		throw new Error("--devam yalnız /derinarastir ve /literatur için kullanılabilir.");
	}
	const slug = input.slug ?? "";
	if (!/^[a-z0-9][a-z0-9-]{0,79}$/u.test(slug)) {
		throw new Error(`--devam için geçerli bir çalışma adı (slug) gerekli: ${slug || "(boş)"}`);
	}
	if (input.rest.length > 0) {
		throw new Error("--devam ile yeni konu verilemez; konu kayıtlı koşudan gelir.");
	}
	if (input.prompt !== undefined) {
		throw new Error("--devam ile --prompt birlikte kullanılamaz.");
	}
	if (input.mode !== undefined) {
		throw new Error("--devam ile --mode birlikte kullanılamaz.");
	}
	if (input.sessionFlags) {
		throw new Error("--devam ile --continue/--resume/--session/--fork/--new-session birlikte kullanılamaz.");
	}
	try {
		const context = resumeRun({ workspace: input.workspace, slug });
		const stateWorkflow = context.state.workflow;
		if (stateWorkflow !== "derinarastir" && stateWorkflow !== "literatur") {
			throw new Error(`"${slug}" koşusunun iş akışı (${String(stateWorkflow)}) --devam ile sürdürülemez.`);
		}
		if (input.workflow !== undefined && stateWorkflow !== input.workflow) {
			throw new Error(
				`"${slug}" koşusu "${stateWorkflow}" iş akışına ait; devam etmek için \`katip ${stateWorkflow} --devam ${slug}\` kullanın.`,
			);
		}
		return { workflow: stateWorkflow, slug: context.state.slug };
	} catch (error) {
		if (error instanceof ResearchError) {
			throw new Error(`${error.code}: ${error.message}`);
		}
		throw error;
	}
}
