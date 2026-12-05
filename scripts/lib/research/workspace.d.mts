// Workspace içi yol çözümü, hash ve güvenli dosya yazma yardımcıları.
export interface ResearchErrorDetail {
	readonly [key: string]: unknown;
}

export declare class ResearchError extends Error {
	readonly code: string;
	readonly detail: ResearchErrorDetail;
	constructor(code: string, message: string, detail?: ResearchErrorDetail);
}

export interface ResolvedWorkspacePath {
	absolute: string;
	relative: string;
}

export declare function sha256(value: string | Uint8Array): string;
export declare function readTextFile(path: string): string;
export declare function stripBom(text: string): string;
export declare function isInside(parent: string, child: string): boolean;
export declare function resolveWorkspaceRoot(workspace: string): string;
export declare function resolveWorkspacePath(input: {
	workspaceRoot: string;
	target: string;
	label?: string;
	mustExist?: boolean;
	rootAlreadyResolved?: boolean;
}): ResolvedWorkspacePath;
export declare function toWorkspaceRelative(workspaceRoot: string, absolute: string): string;
export declare function ensureDir(path: string): string;
export declare function writeTempFileSync(directory: string, prefix: string, content: string): string;
export declare function writeFileAtomicSync(path: string, content: string): void;
export declare function readJsonFile(path: string, options?: { code?: string; label?: string }): unknown;
