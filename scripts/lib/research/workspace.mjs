// Workspace içi yol çözümü, hash ve güvenli JSON okuma/yazma yardımcıları.
//
// Motorun tüm dosya erişimi buradan geçer: workspace dışına çıkan, symlink/junction
// ile kaçan veya düzenli dosya olmayan hedefler reddedilir.
import { createHash } from "node:crypto";
import {
	closeSync,
	existsSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export class ResearchError extends Error {
	constructor(code, message, detail = {}) {
		super(message);
		this.name = "ResearchError";
		this.code = code;
		this.detail = detail;
	}
}

export function sha256(value) {
	const buffer = Buffer.isBuffer(value) ? value : Buffer.from(value, "utf8");
	return `sha256:${createHash("sha256").update(buffer).digest("hex")}`;
}

/** Decimal-free, karşılaştırılabilir "BOM'suz" metin okuması. */
export function readTextFile(path) {
	return stripBom(readFileSync(path, "utf8"));
}

export function stripBom(text) {
	return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function isInside(parent, child) {
	const rel = relative(parent, child);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel) && !rel.includes(`..${sep}`));
}

function realpathExistingAncestor(target) {
	let current = target;
	while (!existsSync(current)) {
		const parent = dirname(current);
		if (parent === current) {
			throw new ResearchError("E_WORKSPACE_ESCAPE", `Yol için var olan bir üst dizin bulunamadı: ${target}`);
		}
		current = parent;
	}
	return realpathSync.native(current);
}

export function resolveWorkspaceRoot(workspace) {
	const absolute = resolve(workspace);
	if (!existsSync(absolute)) {
		throw new ResearchError("E_WORKSPACE_MISSING", `Çalışma alanı bulunamadı: ${absolute}`);
	}
	const stat = lstatSync(absolute);
	if (!stat.isDirectory()) {
		throw new ResearchError("E_WORKSPACE_INVALID", `Çalışma alanı bir dizin değil: ${absolute}`);
	}
	return realpathSync.native(absolute);
}

/**
 * `target`ı workspace köküne göre çözer ve gerçek yolun içinde kaldığını doğrular.
 * `mustExist` doğruysa hedef var olan düzenli (symlink olmayan) bir dosya olmalıdır.
 */
export function resolveWorkspacePath({ workspaceRoot, target, label = "path", mustExist = false, rootAlreadyResolved = false }) {
	if (typeof target !== "string" || target.length === 0) {
		throw new ResearchError("E_PATH_INVALID", `${label} boş olamaz.`);
	}
	if (target.includes("\0")) {
		throw new ResearchError("E_PATH_INVALID", `${label} geçersiz karakter içeriyor.`);
	}
	const realRoot = rootAlreadyResolved
		? workspaceRoot
		: existsSync(workspaceRoot) ? realpathSync.native(workspaceRoot) : resolve(workspaceRoot);
	const absolute = isAbsolute(target) ? resolve(target) : resolve(realRoot, target);
	const ancestorReal = realpathExistingAncestor(dirname(absolute));
	if (!isInside(realRoot, ancestorReal) && ancestorReal !== realRoot) {
		throw new ResearchError("E_WORKSPACE_ESCAPE", `${label} çalışma alanının dışına çıkıyor: ${target}`);
	}
	if (!existsSync(absolute)) {
		if (mustExist) {
			throw new ResearchError("E_PATH_MISSING", `${label} bulunamadı: ${target}`);
		}
		return { absolute, relative: toWorkspaceRelative(realRoot, absolute) };
	}
	const real = realpathSync.native(absolute);
	if (!isInside(realRoot, real)) {
		throw new ResearchError("E_WORKSPACE_ESCAPE", `${label} sembolik bağlantıyla çalışma alanının dışına çıkıyor: ${target}`);
	}
	if (mustExist) {
		const stat = lstatSync(absolute);
		if (stat.isSymbolicLink()) {
			throw new ResearchError("E_PATH_NOT_REGULAR", `${label} sembolik bağlantı olamaz: ${target}`);
		}
		if (!stat.isFile()) {
			throw new ResearchError("E_PATH_NOT_REGULAR", `${label} düzenli bir dosya değil: ${target}`);
		}
	}
	return { absolute, relative: toWorkspaceRelative(realRoot, real) };
}

export function toWorkspaceRelative(workspaceRoot, absolute) {
	const rel = relative(workspaceRoot, absolute);
	return rel === "" ? "." : rel.split(sep).join("/");
}

export function ensureDir(path) {
	mkdirSync(path, { recursive: true });
	return path;
}

/** Aynı dizinde benzersiz geçici dosyaya yaz, fsync et; çağıran rename ile taşır. */
export function writeTempFileSync(directory, prefix, content) {
	const temp = join(directory, `.${prefix}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 10)}.tmp`);
	const handle = openSync(temp, "wx");
	try {
		writeSync(handle, content);
		fsyncSync(handle);
	} finally {
		closeSync(handle);
	}
	return temp;
}

/** Atomik yazma: geçici dosya + fsync + rename. Yarım dosya hedefte görünmez. */
export function writeFileAtomicSync(path, content) {
	const directory = dirname(path);
	ensureDir(directory);
	const temp = writeTempFileSync(directory, `${process.pid}`, content);
	try {
		renameSync(temp, path);
	} catch (error) {
		try {
			unlinkSync(temp);
		} catch {
			// geçici dosya zaten taşınmış olabilir
		}
		throw error;
	}
}

export function readJsonFile(path, { code = "E_JSON_INVALID", label = "dosya" } = {}) {
	let text;
	try {
		text = readTextFile(path);
	} catch (error) {
		throw new ResearchError("E_PATH_MISSING", `${label} okunamadı: ${path}`, { cause: error });
	}
	try {
		return JSON.parse(text);
	} catch (error) {
		throw new ResearchError(code, `${label} geçerli JSON değil: ${path}`, { cause: error });
	}
}
