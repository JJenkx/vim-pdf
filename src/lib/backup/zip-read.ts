// Reads a zip archive from a Blob without loading it whole: the central directory is
// parsed from the end of the file, and each entry is a slice of the original Blob
// (stored entries) or a decompressing stream (deflated ones). Zip64 is supported, so
// a backup with gigabytes of PDFs reads the same way as a small one.

export interface ZipEntry {
	name: string;
	method: number;
	compressedSize: number;
	size: number;
	/** Offset of the entry's local header. */
	headerOffset: number;
}

const EOCD = 0x06054b50;
const EOCD64_LOCATOR = 0x07064b50;
const EOCD64 = 0x06064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

export class ZipError extends Error {}

async function bytes(blob: Blob, start: number, end: number): Promise<DataView> {
	return new DataView(await blob.slice(start, end).arrayBuffer());
}

const u64 = (v: DataView, at: number) => Number(v.getBigUint64(at, true));

export async function readZip(blob: Blob): Promise<ZipEntry[]> {
	// The end record is 22 bytes plus a comment of up to 65,535.
	const tailStart = Math.max(0, blob.size - 22 - 65535);
	const tail = await bytes(blob, tailStart, blob.size);
	let eocd = -1;
	for (let i = tail.byteLength - 22; i >= 0; i--) {
		if (tail.getUint32(i, true) === EOCD) {
			eocd = i;
			break;
		}
	}
	if (eocd < 0) throw new ZipError('not a zip file');
	let count = tail.getUint16(eocd + 10, true);
	let cdSize = tail.getUint32(eocd + 12, true);
	let cdOffset = tail.getUint32(eocd + 16, true);
	if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
		const loc = eocd - 20;
		if (loc < 0 || tail.getUint32(loc, true) !== EOCD64_LOCATOR) throw new ZipError('damaged zip (Zip64 end record missing)');
		const at = u64(tail, loc + 8);
		const rec = await bytes(blob, at, at + 56);
		if (rec.getUint32(0, true) !== EOCD64) throw new ZipError('damaged zip (Zip64 end record)');
		count = u64(rec, 32);
		cdSize = u64(rec, 40);
		cdOffset = u64(rec, 48);
	}
	if (cdOffset + cdSize > blob.size) throw new ZipError('damaged or incomplete zip');
	const cd = await bytes(blob, cdOffset, cdOffset + cdSize);
	const utf8 = new TextDecoder();
	const out: ZipEntry[] = [];
	let p = 0;
	for (let n = 0; n < count; n++) {
		if (p + 46 > cd.byteLength || cd.getUint32(p, true) !== CENTRAL) throw new ZipError('damaged zip (central directory)');
		const method = cd.getUint16(p + 10, true);
		let compressedSize = cd.getUint32(p + 20, true);
		let size = cd.getUint32(p + 24, true);
		const nameLen = cd.getUint16(p + 28, true);
		const extraLen = cd.getUint16(p + 30, true);
		const commentLen = cd.getUint16(p + 32, true);
		let headerOffset = cd.getUint32(p + 42, true);
		const name = utf8.decode(new Uint8Array(cd.buffer, cd.byteOffset + p + 46, nameLen));
		// Zip64 extra field: the 64-bit values, only for those set to 0xFFFFFFFF above.
		let e = p + 46 + nameLen;
		const end = e + extraLen;
		while (e + 4 <= end) {
			const id = cd.getUint16(e, true);
			const len = cd.getUint16(e + 2, true);
			if (id === 0x0001) {
				let q = e + 4;
				if (size === 0xffffffff) {
					size = u64(cd, q);
					q += 8;
				}
				if (compressedSize === 0xffffffff) {
					compressedSize = u64(cd, q);
					q += 8;
				}
				if (headerOffset === 0xffffffff) headerOffset = u64(cd, q);
			}
			e += 4 + len;
		}
		out.push({ name, method, compressedSize, size, headerOffset });
		p = end + commentLen;
	}
	return out;
}

/** An entry's contents: a slice of the archive when stored, decompressed when deflated. */
export async function entryBlob(blob: Blob, e: ZipEntry): Promise<Blob> {
	const h = await bytes(blob, e.headerOffset, e.headerOffset + 30);
	if (h.getUint32(0, true) !== LOCAL) throw new ZipError(`damaged zip (entry ${e.name})`);
	const start = e.headerOffset + 30 + h.getUint16(26, true) + h.getUint16(28, true);
	const raw = blob.slice(start, start + e.compressedSize);
	if (e.method === 0) return raw;
	if (e.method === 8) return new Response(raw.stream().pipeThrough(new DecompressionStream('deflate-raw'))).blob();
	throw new ZipError(`unsupported compression in ${e.name}`);
}
