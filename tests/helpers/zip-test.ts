import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from "fflate";

const DETERMINISTIC_MTIME = new Date(1980, 0, 1, 0, 0, 0);
type ZipLevel = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;

export interface TestZipEntry {
	readonly name: string;
	readonly dir: boolean;
	async(type: "string"): Promise<string>;
	async(type: "nodebuffer"): Promise<Buffer>;
	async(type: "uint8array"): Promise<Uint8Array>;
	text(): string;
	buffer(): Buffer;
}

function makeEntry(name: string, bytes: Uint8Array): TestZipEntry {
	function asyncRead(type: "string"): Promise<string>;
	function asyncRead(type: "nodebuffer"): Promise<Buffer>;
	function asyncRead(type: "uint8array"): Promise<Uint8Array>;
	async function asyncRead(type: "string" | "nodebuffer" | "uint8array"): Promise<string | Buffer | Uint8Array> {
		if (type === "string") return strFromU8(bytes);
		return type === "nodebuffer" ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) : bytes;
	}
	return {
		name,
		dir: name.endsWith("/"),
		async: asyncRead,
		text: () => strFromU8(bytes),
		buffer: () => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
	};
}

export class TestZip {
	readonly files: Record<string, TestZipEntry> = Object.create(null);
	private readonly raw = new Map<string, Uint8Array>();

	static load(data: Buffer | Uint8Array): TestZip {
		const zip = new TestZip();
		for (const [name, bytes] of Object.entries(unzipSync(data))) {
			zip.raw.set(name, bytes);
			zip.files[name] = makeEntry(name, bytes);
		}
		return zip;
	}

	static async loadAsync(data: Buffer | Uint8Array): Promise<TestZip> {
		return TestZip.load(data);
	}

	file(name: string): TestZipEntry | null;
	file(name: string, content: string | Buffer | Uint8Array): this;
	file(name: string, content?: string | Buffer | Uint8Array): TestZipEntry | null | this {
		if (content === undefined) return Object.hasOwn(this.files, name) ? this.files[name] : null;
		const bytes = typeof content === "string" ? strToU8(content) : new Uint8Array(content.buffer, content.byteOffset, content.byteLength);
		this.raw.set(name, bytes);
		this.files[name] = makeEntry(name, bytes);
		return this;
	}

	generateBuffer(opts?: { compression?: "STORE" | "DEFLATE"; level?: ZipLevel }): Buffer {
		const level: ZipLevel = opts?.compression === "STORE" ? 0 : (opts?.level ?? 6);
		const archive: Zippable = Object.create(null);
		for (const [name, bytes] of this.raw) archive[name] = bytes;
		const out = zipSync(archive, { level, mtime: DETERMINISTIC_MTIME });
		return Buffer.from(out.buffer, out.byteOffset, out.byteLength);
	}

	async generateAsync(opts?: {
		type?: "nodebuffer" | "uint8array";
		compression?: "STORE" | "DEFLATE";
		compressionOptions?: { level?: ZipLevel };
	}): Promise<Buffer> {
		return this.generateBuffer({ compression: opts?.compression, level: opts?.compressionOptions?.level });
	}
}

export function loadZip(data: Buffer | Uint8Array): TestZip {
	return TestZip.load(data);
}
