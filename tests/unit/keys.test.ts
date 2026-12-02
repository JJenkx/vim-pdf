import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { formatKeys, parseKeys, tokenFromEvent } from '../../src/lib/keys/keyspec';
import { mergeKeyLayers, parseKeysConfig, parsePrefsConfig } from '../../src/lib/keys/config';
import { KeyEngine, type Invocation } from '../../src/lib/keys/engine';

const sioyek = readFileSync(new URL('../../third_party/sioyek/keys.config', import.meta.url), 'utf8');
const overrides = readFileSync(new URL('../../src/lib/keys/overrides.config', import.meta.url), 'utf8');

const ev = (key: string, mods: Partial<Record<'ctrlKey' | 'altKey' | 'metaKey' | 'shiftKey', boolean>> = {}) => ({
	key,
	ctrlKey: false,
	altKey: false,
	metaKey: false,
	shiftKey: false,
	...mods,
});

describe('key notation', () => {
	it('parses Sioyek syntax', () => {
		expect(parseKeys('gg')).toEqual(['g', 'g']);
		expect(parseKeys('<C-<home>>')).toEqual(['C-home']);
		expect(parseKeys('<S-<space>>')).toEqual(['S-space']);
		expect(parseKeys('<C-S-o>')).toEqual(['C-O']);
		expect(parseKeys('c<C-f>')).toEqual(['c', 'C-f']);
		expect(parseKeys('<f9>')).toEqual(['f9']);
		expect(parseKeys('<leader><leader>')).toEqual(['leader', 'leader']);
		expect(parseKeys('+')).toEqual(['+']);
		expect(parseKeys('<')).toEqual(['<']);
	});

	it('maps events to the same tokens', () => {
		expect(tokenFromEvent(ev('g'))).toBe('g');
		expect(tokenFromEvent(ev('G', { shiftKey: true }))).toBe('G');
		expect(tokenFromEvent(ev('+', { shiftKey: true }))).toBe('+');
		expect(tokenFromEvent(ev('Home', { ctrlKey: true }))).toBe('C-home');
		expect(tokenFromEvent(ev(' ', { shiftKey: true }))).toBe('S-space');
		expect(tokenFromEvent(ev('O', { ctrlKey: true, shiftKey: true }))).toBe('C-O');
		expect(tokenFromEvent(ev('F9'))).toBe('f9');
		expect(tokenFromEvent(ev('Shift', { shiftKey: true }))).toBeNull();
		// AltGr on a German layout: Ctrl+Alt+Q types "@"
		expect(tokenFromEvent(ev('@', { ctrlKey: true, altKey: true }))).toBe('@');
	});

	it('formats for display', () => {
		expect(formatKeys(['leader', 'b'])).toBe('Space b');
		expect(formatKeys(['C-home'])).toBe('<C-Home>');
	});
});

describe('config files', () => {
	it("knows every command in Sioyek's shipped keys.config", () => {
		const parsed = parseKeysConfig(sioyek);
		expect(parsed.issues.filter((i) => i.message.startsWith('unknown'))).toEqual([]);
		expect(parsed.bindings.length).toBeGreaterThan(50);
	});

	it('app overrides parse cleanly', () => {
		expect(parseKeysConfig(overrides).issues).toEqual([]);
	});

	it('flags unknown commands and duplicates by line', () => {
		const r = parseKeysConfig('next_page J\nno_such_command x\nprevious_page J\n');
		expect(r.issues).toEqual([
			{ line: 2, message: 'unknown command: no_such_command' },
			{ line: 3, message: 'J is already bound on line 1' },
		]);
	});

	it('merges layers: later wins, unbind removes', () => {
		const merged = mergeKeyLayers([parseKeysConfig(sioyek), parseKeysConfig(overrides)]);
		const find = (k: string) => merged.find((b) => b.keys.join(' ') === k)?.commands;
		expect(find('space')).toBeUndefined();
		expect(find('C-t')).toBeUndefined();
		expect(find('C-d')).toEqual(['screen_down']);
		expect(find('leader b')).toEqual(['open_prev_doc']);
		expect(find('g g')).toEqual(['goto_beginning']);
	});

	it('parses prefs and reports bad values', () => {
		const r = parsePrefsConfig('which_key_delay 0\nwhich_key_enabled 2\nnope 1\nleader ,');
		expect(r.prefs).toEqual({ which_key_delay: 0, leader: ',' });
		expect(r.issues.map((i) => i.line)).toEqual([2, 3]);
	});
});

describe('key engine', () => {
	const bindings = mergeKeyLayers([parseKeysConfig(sioyek), parseKeysConfig(overrides)]);
	const setup = () => {
		const e = new KeyEngine(bindings, { leader: 'space', sequenceTimeout: 1000 });
		const got: Invocation[] = [];
		e.onInvoke = (i) => got.push(i);
		return { e, got };
	};

	it('handles counts and sequences', () => {
		const { e, got } = setup();
		for (const k of ['4', '2', 'g', 'g']) e.feed(k);
		expect(got).toEqual([{ commands: ['goto_beginning'], count: 42, keys: ['g', 'g'] }]);
	});

	it('maps the leader key', () => {
		const { e, got } = setup();
		e.feed('space');
		e.feed('b');
		expect(got[0].commands).toEqual(['open_prev_doc']);
		e.feed('space');
		e.feed('space');
		expect(got[1].commands).toEqual(['open_last_document']);
	});

	it('takes a symbol for marks', () => {
		const { e, got } = setup();
		e.feed('m');
		expect(e.pending?.symbolFor).toBe('set_mark');
		e.feed('A');
		expect(got[0]).toMatchObject({ commands: ['set_mark'], symbol: 'A' });
	});

	it('backspace goes up a level and escape cancels', () => {
		const { e, got } = setup();
		e.feed('g');
		e.feed('n');
		expect(e.pending?.keys).toEqual(['g', 'n']);
		e.feed('backspace');
		expect(e.pending?.keys).toEqual(['g']);
		e.feed('esc');
		expect(e.pending).toBeNull();
		expect(got).toEqual([]);
	});

	it('times out unfinished sequences', () => {
		vi.useFakeTimers();
		const { e, got } = setup();
		e.feed('g');
		vi.advanceTimersByTime(1001);
		expect(e.pending).toBeNull();
		expect(got).toEqual([]);
		vi.useRealTimers();
	});

	it('with the key popup on, waits at a prefix but still fires ambiguous bindings', () => {
		vi.useFakeTimers();
		const { e, got } = setup();
		e.opts = { ...e.opts, holdPrefixes: true };
		e.feed('g');
		vi.advanceTimersByTime(5000);
		expect(e.pending?.keys).toEqual(['g']);
		e.feed('g');
		expect(got.at(-1)?.commands).toEqual(['goto_beginning']);
		e.feed('esc');
		expect(e.pending).toBeNull();
		vi.useRealTimers();
	});

	it('lets unbound single keys through to the browser', () => {
		const { e } = setup();
		expect(e.feed('C-r')).toBe(false);
		expect(e.feed('g')).toBe(true);
		expect(e.feed('Z')).toBe(true); // ends a pending sequence
	});
});
