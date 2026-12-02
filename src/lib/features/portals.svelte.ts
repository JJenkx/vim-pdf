// Portals (Sioyek): a link you make from one place to another, possibly in another
// document. The helper shows the destination of the portal nearest the current
// position, so a figure or a definition stays in view while you read.
import { addPortal, deletePortal, listPortals, putPortal, type PortalRecord } from '../storage/db';
import type { Position } from '../viewer/layout';
import type { PageMark, Viewer } from '../viewer/viewer';

/** A position as one number along the document, for "nearest". */
const along = (p: Position) => p.page * 10000 + p.y;

export class Portals {
	list: PortalRecord[] = $state.raw([]);
	private hash = '';

	constructor(private viewer: () => Viewer | null) {}

	async load(hash: string) {
		this.hash = hash;
		const list = await listPortals(hash);
		if (this.hash === hash) this.list = list;
		this.viewer()?.refreshMarks();
	}

	reset() {
		this.hash = '';
		this.list = [];
	}

	nearest(pos: Position): PortalRecord | null {
		let best: PortalRecord | null = null;
		for (const p of this.list) if (!best || Math.abs(along(p.srcPos) - along(pos)) < Math.abs(along(best.srcPos) - along(pos))) best = p;
		return best;
	}

	async add(rec: Omit<PortalRecord, 'id' | 'created'>): Promise<PortalRecord> {
		const full: PortalRecord = { ...rec, created: Date.now() };
		full.id = await addPortal(full);
		if (rec.src === this.hash) this.list = [...this.list, full];
		this.viewer()?.refreshMarks([rec.srcPos.page]);
		return full;
	}

	async update(rec: PortalRecord) {
		await putPortal(rec);
		this.list = this.list.map((p) => (p.id === rec.id ? rec : p));
	}

	async remove(rec: PortalRecord) {
		await deletePortal(rec.id!);
		this.list = this.list.filter((p) => p.id !== rec.id);
		this.viewer()?.refreshMarks([rec.srcPos.page]);
	}

	marks(page: number): PageMark[] {
		const out: PageMark[] = [];
		for (const p of this.list) {
			if (p.srcPos.page !== page) continue;
			const y = Math.max(0, p.srcPos.y);
			out.push({ r: [0, y, 6, y + 24], cls: 'm-portal' });
		}
		return out;
	}
}
