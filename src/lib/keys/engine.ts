// The key engine: one window-level keydown listener, a small state machine for
// counts (42gg), multi-key sequences (gg, gnh), the leader, symbol arguments
// (m + letter) and modes. It never depends on component focus.

import { COMMANDS } from '../commands/registry';
import type { Binding } from './config';
import { parseKeys, tokenFromEvent, type KeyToken } from './keyspec';

export type Mode = 'normal' | 'grid' | 'hint' | 'command';

export interface Invocation {
	commands: string[];
	count: number | null;
	symbol?: string;
	keys: KeyToken[];
}

interface Node {
	children: Map<KeyToken, Node>;
	binding?: Binding;
}

export interface PendingState {
	keys: KeyToken[];
	count: string;
	/** Waiting for a character argument for this command. */
	symbolFor: string | null;
	/** Next possible keys from here, for the key hint popup. */
	next: { key: KeyToken; binding?: Binding; group: boolean; size: number }[];
}

export interface EngineOptions {
	leader: KeyToken;
	sequenceTimeout: number;
	/**
	 * Keep waiting at a prefix that has no binding of its own instead of dropping it after
	 * the timeout: the key hint popup is showing what comes next, and the reader may take
	 * their time. Escape still cancels. Ambiguous sequences still fire after the timeout.
	 */
	holdPrefixes?: boolean;
}

function newNode(): Node {
	return { children: new Map() };
}

export class KeyEngine {
	private roots = new Map<Mode, Node>();
	mode: Mode = 'normal';
	private path: KeyToken[] = [];
	private node: Node | null = null;
	private count = '';
	private symbolFor: { binding: Binding; count: number | null; keys: KeyToken[] } | null = null;
	private timer: ReturnType<typeof setTimeout> | undefined;
	onInvoke: (inv: Invocation) => void = () => {};
	onPending: (p: PendingState | null) => void = () => {};
	/** Called for Escape when nothing is pending (closes panels). */
	onEscape: () => void = () => {};

	constructor(
		bindings: Binding[],
		public opts: EngineOptions,
		modeBindings: Partial<Record<Mode, Binding[]>> = {},
	) {
		this.setBindings(bindings, modeBindings);
	}

	setBindings(bindings: Binding[], modeBindings: Partial<Record<Mode, Binding[]>> = {}) {
		this.roots.clear();
		this.roots.set('normal', this.buildTrie(bindings));
		for (const [mode, bs] of Object.entries(modeBindings)) this.roots.set(mode as Mode, this.buildTrie(bs!));
		this.reset();
	}

	private buildTrie(bindings: Binding[]): Node {
		const root = newNode();
		for (const b of bindings) {
			let n = root;
			for (const k of b.keys) {
				let c = n.children.get(k);
				if (!c) n.children.set(k, (c = newNode()));
				n = c;
			}
			n.binding = b;
		}
		return root;
	}

	private root(): Node {
		return this.roots.get(this.mode) ?? this.roots.get('normal')!;
	}

	reset() {
		clearTimeout(this.timer);
		this.path = [];
		this.node = null;
		this.count = '';
		this.symbolFor = null;
		this.onPending(null);
	}

	get pending(): PendingState | null {
		if (!this.path.length && !this.count && !this.symbolFor) return null;
		const node = this.node ?? this.root();
		const next = this.symbolFor
			? []
			: [...node.children.entries()].map(([key, n]) => ({
					key,
					binding: n.binding,
					group: n.children.size > 0,
					size: countLeaves(n),
				}));
		return {
			keys: [...this.path],
			count: this.count,
			symbolFor: this.symbolFor ? this.symbolFor.binding.commands[0] : null,
			next,
		};
	}

	/** Feed a keydown. Returns true if the engine consumed it. */
	handle(e: KeyboardEvent): boolean {
		const target = e.target as HTMLElement | null;
		const typing =
			!!target &&
			(target.isContentEditable || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT');
		if (typing) return false;
		if (e.isComposing) return false;
		const tok = tokenFromEvent(e);
		if (tok === null) return false;
		return this.feed(tok);
	}

	/** Feed a token directly (used by tests and handle()). */
	feed(tok: KeyToken): boolean {
		clearTimeout(this.timer);

		// Symbol argument: the next printable character completes the command.
		if (this.symbolFor) {
			const s = this.symbolFor;
			this.symbolFor = null;
			if (tok === 'esc') {
				this.reset();
				return true;
			}
			if (tok.length === 1) {
				this.finish();
				this.onInvoke({ commands: s.binding.commands, count: s.count, symbol: tok, keys: s.keys });
				return true;
			}
			this.reset();
			return true;
		}

		if (tok === 'esc') {
			if (this.path.length || this.count) this.reset();
			else this.onEscape();
			return true;
		}

		// Backspace goes up one level while a sequence is pending.
		if (tok === 'backspace' && this.path.length) {
			this.path.pop();
			this.node = this.walk(this.path);
			this.armTimeout();
			this.onPending(this.pending);
			return true;
		}

		const atStart = this.path.length === 0;
		if (tok === this.opts.leader) tok = 'leader';

		// Count prefix: digits at the start of a sequence (0 only after another digit).
		if (atStart && /^[0-9]$/.test(tok) && (this.count || tok !== '0') && !this.root().children.get(tok)?.binding) {
			this.count += tok;
			this.armTimeout();
			this.onPending(this.pending);
			return true;
		}

		const from = this.node ?? this.root();
		const next = from.children.get(tok);
		if (!next) {
			// Not bound: drop the sequence. Unknown single keys pass through to the browser.
			const consumed = !atStart || !!this.count;
			this.reset();
			return consumed;
		}
		this.path.push(tok);
		this.node = next;

		if (next.binding && next.children.size === 0) {
			this.fire(next.binding);
			return true;
		}
		// Either a prefix, or ambiguous (a complete binding that is also a prefix):
		// wait for more keys; the timeout fires the binding if there is one.
		this.armTimeout();
		this.onPending(this.pending);
		return true;
	}

	private walk(path: KeyToken[]): Node | null {
		let n = this.root();
		for (const k of path) {
			const c = n.children.get(k);
			if (!c) return null;
			n = c;
		}
		return path.length ? n : null;
	}

	private armTimeout() {
		clearTimeout(this.timer);
		if (this.opts.sequenceTimeout <= 0) return;
		if (this.opts.holdPrefixes && !this.node?.binding) return;
		this.timer = setTimeout(() => {
			const b = this.node?.binding;
			if (b) this.fire(b);
			else this.reset();
		}, this.opts.sequenceTimeout);
	}

	private fire(b: Binding) {
		const count = this.count ? parseInt(this.count, 10) : null;
		const keys = [...this.path];
		const def = COMMANDS[b.commands[0]];
		if (b.commands.length === 1 && def?.symbol) {
			this.path = [];
			this.node = null;
			this.count = '';
			this.symbolFor = { binding: b, count, keys };
			this.onPending(this.pending);
			return;
		}
		this.finish();
		this.onInvoke({ commands: b.commands, count, keys });
	}

	private finish() {
		clearTimeout(this.timer);
		this.path = [];
		this.node = null;
		this.count = '';
		this.symbolFor = null;
		this.onPending(null);
	}
}

function countLeaves(n: Node): number {
	let c = n.binding ? 1 : 0;
	for (const ch of n.children.values()) c += countLeaves(ch);
	return c;
}

export function leaderToken(text: string): KeyToken {
	return parseKeys(text)[0] ?? 'space';
}
