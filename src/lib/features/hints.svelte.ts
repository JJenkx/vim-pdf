// Keyboard hints, Vimium style: labels over links, words or references on the visible
// pages; typing a label picks its target. Drawn on the page overlay.
import type { Rect } from '../viewer/layout';
import type { PageMark, Viewer } from '../viewer/viewer';
import { unique } from '../util';

export interface HintTarget<T = unknown> {
	page: number;
	r: Rect;
	data: T;
}

interface Labelled<T> extends HintTarget<T> {
	label: string;
}

/** Home-row first, like Vimium. */
const ALPHABET = 'asdfghjklqwertyuiopzxcvbnm';

/** Prefix-free labels of one length: n targets need ceil(log_k n) letters. */
export function makeLabels(n: number, alphabet = ALPHABET): string[] {
	if (n <= 0) return [];
	const k = alphabet.length;
	let len = 1;
	while (k ** len < n) len++;
	const out: string[] = [];
	for (let i = 0; i < n; i++) {
		let s = '';
		let x = i;
		for (let j = 0; j < len; j++) {
			s = alphabet[x % k] + s;
			x = Math.floor(x / k);
		}
		out.push(s);
	}
	return out;
}

export class Hints {
	active = $state(false);
	/** What the hints are for, shown in the status bar. */
	title = $state('');
	typed = $state('');
	private targets: Labelled<unknown>[] = [];
	private onPick: ((t: HintTarget<unknown>) => void) | null = null;
	private pages: number[] = [];

	constructor(private viewer: () => Viewer | null) {}

	start<T>(title: string, targets: HintTarget<T>[], onPick: (t: HintTarget<T>) => void): boolean {
		if (!targets.length) return false;
		const labels = makeLabels(targets.length);
		this.targets = targets.map((t, i) => ({ ...t, label: labels[i] }));
		this.onPick = onPick as (t: HintTarget<unknown>) => void;
		this.title = title;
		this.typed = '';
		this.active = true;
		this.pages = unique(targets.map((t) => t.page));
		this.viewer()?.refreshMarks(this.pages);
		return true;
	}

	cancel() {
		if (!this.active) return;
		this.active = false;
		this.targets = [];
		this.onPick = null;
		this.viewer()?.refreshMarks(this.pages);
	}

	/** Handles a key while hints are shown. Returns true when the key was used. */
	key(e: KeyboardEvent): boolean {
		if (!this.active) return false;
		if (e.key === 'Escape') {
			this.cancel();
			return true;
		}
		if (e.key === 'Backspace') {
			this.typed = this.typed.slice(0, -1);
			this.viewer()?.refreshMarks(this.pages);
			return true;
		}
		const ch = e.key.length === 1 ? e.key.toLowerCase() : '';
		if (!ch || e.ctrlKey || e.metaKey || e.altKey) return true;
		const typed = this.typed + ch;
		const matching = this.targets.filter((t) => t.label.startsWith(typed));
		if (!matching.length) return true; // a wrong letter is ignored
		this.typed = typed;
		const exact = matching.find((t) => t.label === typed);
		if (exact) {
			const pick = this.onPick;
			this.cancel();
			pick?.(exact);
		} else this.viewer()?.refreshMarks(this.pages);
		return true;
	}

	marks(page: number): PageMark[] {
		if (!this.active) return [];
		const out: PageMark[] = [];
		for (const t of this.targets) {
			if (t.page !== page || !t.label.startsWith(this.typed)) continue;
			out.push({ r: t.r, cls: 'm-hint', label: t.label.slice(this.typed.length) || t.label });
		}
		return out;
	}
}
