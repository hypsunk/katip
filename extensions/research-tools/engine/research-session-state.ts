// Etkin oturumun araştırma koşusu kimliğini (`runId`, `slug`) çalışma dizini
// bazında paylaşır; böylece birden fazla yarım kalmış koşu olsa bile `web_search`
// ve doğrudan veri tabanı makbuzları doğru koşuya bağlanır.
import { resolve } from "node:path";

export interface SessionResearchBinding {
	slug: string;
	runId: string;
	workflow: "derinarastir" | "literatur" | "arastir";
}

function normalizeCwd(cwd: string): string {
	const abs = resolve(cwd);
	return process.platform === "win32" ? abs.toLowerCase() : abs;
}

const activeBindings = new Map<string, SessionResearchBinding>();

export function setSessionResearchBinding(cwd: string, binding: SessionResearchBinding): void {
	if (!cwd || !binding.slug || !binding.runId) return;
	activeBindings.set(normalizeCwd(cwd), binding);
}

export function getSessionResearchBinding(cwd: string): SessionResearchBinding | undefined {
	if (!cwd) return undefined;
	return activeBindings.get(normalizeCwd(cwd));
}

export function clearSessionResearchBinding(cwd?: string): void {
	if (!cwd) {
		activeBindings.clear();
		return;
	}
	activeBindings.delete(normalizeCwd(cwd));
}
