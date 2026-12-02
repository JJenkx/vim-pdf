import { describe, expect, it } from 'vitest';
import { makeZip } from 'client-zip';
import { deflateRawSync } from 'node:zlib';
import { entryBlob, readZip, ZipError } from '../../src/lib/backup/zip-read';

const zip = async (files: { name: string; input: string | Uint8Array }[]) =>
	new Response(makeZip(files.map((f) => ({ ...f, lastModified: new Date(0) })))).blob();

describe('zip reader', () => {
	it('reads what client-zip writes, entry by entry', async () => {
		const big = new Uint8Array(300_000).map((_, i) => (i * 7) & 255);
		const z = await zip([
			{ name: 'data.json', input: '{"a":1}' },
			{ name: 'pdfs/ünïcode.pdf', input: big },
		]);
		const entries = await readZip(z);
		expect(entries.map((e) => [e.name, e.size])).toEqual([
			['data.json', 7],
			['pdfs/ünïcode.pdf', 300_000],
		]);
		expect(await (await entryBlob(z, entries[0])).text()).toBe('{"a":1}');
		expect(new Uint8Array(await (await entryBlob(z, entries[1])).arrayBuffer())).toEqual(big);
	});

	it('reads deflated entries (an archive re-zipped by another tool)', async () => {
		// One deflated entry, built by hand: local header, data, central directory, end record.
		const name = new TextEncoder().encode('data.json');
		const plain = new TextEncoder().encode('{"hello":"world","n":[1,2,3]}');
		const comp = deflateRawSync(plain);
		const local = new DataView(new ArrayBuffer(30));
		local.setUint32(0, 0x04034b50, true);
		local.setUint16(8, 8, true);
		local.setUint32(18, comp.length, true);
		local.setUint32(22, plain.length, true);
		local.setUint16(26, name.length, true);
		const cd = new DataView(new ArrayBuffer(46));
		cd.setUint32(0, 0x02014b50, true);
		cd.setUint16(10, 8, true);
		cd.setUint32(20, comp.length, true);
		cd.setUint32(24, plain.length, true);
		cd.setUint16(28, name.length, true);
		cd.setUint32(42, 0, true);
		const cdOffset = 30 + name.length + comp.length;
		const end = new DataView(new ArrayBuffer(22));
		end.setUint32(0, 0x06054b50, true);
		end.setUint16(8, 1, true);
		end.setUint16(10, 1, true);
		end.setUint32(12, 46 + name.length, true);
		end.setUint32(16, cdOffset, true);
		const z = new Blob([local, name, comp, cd, name, end]);
		const [e] = await readZip(z);
		expect(e.method).toBe(8);
		expect(await (await entryBlob(z, e)).text()).toBe('{"hello":"world","n":[1,2,3]}');
	});

	it('reads Zip64 sizes and offsets (archives over 4 GB)', async () => {
		// Small data, but every size and offset is given in the Zip64 records, as they are
		// in a real archive past 4 GB.
		const name = new TextEncoder().encode('pdfs/a.pdf');
		const data = new TextEncoder().encode('%PDF-1.7 zip64 body');
		const local = new DataView(new ArrayBuffer(30));
		local.setUint32(0, 0x04034b50, true);
		local.setUint32(18, 0xffffffff, true);
		local.setUint32(22, 0xffffffff, true);
		local.setUint16(26, name.length, true);
		const extra = new DataView(new ArrayBuffer(4 + 24));
		extra.setUint16(0, 0x0001, true);
		extra.setUint16(2, 24, true);
		extra.setBigUint64(4, BigInt(data.length), true);
		extra.setBigUint64(12, BigInt(data.length), true);
		extra.setBigUint64(20, 0n, true);
		const cd = new DataView(new ArrayBuffer(46));
		cd.setUint32(0, 0x02014b50, true);
		cd.setUint32(20, 0xffffffff, true);
		cd.setUint32(24, 0xffffffff, true);
		cd.setUint16(28, name.length, true);
		cd.setUint16(30, 28, true);
		cd.setUint32(42, 0xffffffff, true);
		const cdOffset = 30 + name.length + data.length;
		const cdSize = 46 + name.length + 28;
		const eocd64 = new DataView(new ArrayBuffer(56));
		eocd64.setUint32(0, 0x06064b50, true);
		eocd64.setBigUint64(4, 44n, true);
		eocd64.setBigUint64(24, 1n, true);
		eocd64.setBigUint64(32, 1n, true);
		eocd64.setBigUint64(40, BigInt(cdSize), true);
		eocd64.setBigUint64(48, BigInt(cdOffset), true);
		const locator = new DataView(new ArrayBuffer(20));
		locator.setUint32(0, 0x07064b50, true);
		locator.setBigUint64(8, BigInt(cdOffset + cdSize), true);
		locator.setUint32(16, 1, true);
		const end = new DataView(new ArrayBuffer(22));
		end.setUint32(0, 0x06054b50, true);
		end.setUint16(8, 0xffff, true);
		end.setUint16(10, 0xffff, true);
		end.setUint32(12, 0xffffffff, true);
		end.setUint32(16, 0xffffffff, true);
		const z = new Blob([local, name, data, cd, name, extra, eocd64, locator, end]);
		const [e] = await readZip(z);
		expect([e.name, e.size, e.headerOffset]).toEqual(['pdfs/a.pdf', data.length, 0]);
		expect(await (await entryBlob(z, e)).text()).toBe('%PDF-1.7 zip64 body');
	});

	it('rejects files that are not zips', async () => {
		await expect(readZip(new Blob(['%PDF-1.7 not a zip']))).rejects.toBeInstanceOf(ZipError);
	});
});
