/** LRU cache of ImageBitmaps with a byte budget. Evicted bitmaps are closed at once. */
export class BitmapCache {
	private map = new Map<string, ImageBitmap>();
	bytes = 0;

	constructor(public budget: number) {}

	static cost(b: { width: number; height: number }) {
		return b.width * b.height * 4;
	}

	get(key: string): ImageBitmap | undefined {
		const b = this.map.get(key);
		if (b) {
			// Refresh recency.
			this.map.delete(key);
			this.map.set(key, b);
		}
		return b;
	}

	has(key: string) {
		return this.map.has(key);
	}

	set(key: string, b: ImageBitmap, pinned?: (key: string) => boolean) {
		const old = this.map.get(key);
		if (old) {
			this.bytes -= BitmapCache.cost(old);
			if (old !== b) old.close();
			this.map.delete(key);
		}
		this.map.set(key, b);
		this.bytes += BitmapCache.cost(b);
		this.evict(pinned);
	}

	evict(pinned?: (key: string) => boolean) {
		if (this.bytes <= this.budget) return;
		for (const [k, b] of this.map) {
			if (this.bytes <= this.budget) break;
			if (pinned?.(k)) continue;
			this.map.delete(k);
			this.bytes -= BitmapCache.cost(b);
			b.close();
		}
	}

	/** Remove every entry whose key starts with prefix. */
	dropPrefix(prefix: string) {
		for (const [k, b] of this.map) {
			if (k.startsWith(prefix)) {
				this.map.delete(k);
				this.bytes -= BitmapCache.cost(b);
				b.close();
			}
		}
	}

	clear() {
		for (const b of this.map.values()) b.close();
		this.map.clear();
		this.bytes = 0;
	}

	get size() {
		return this.map.size;
	}
}
