// The macro sandbox's script, run in a Node VM standing in for the worker.
import { describe, expect, it } from 'vitest';
import { createContext, runInContext } from 'node:vm';
import { sandboxSource } from '../../src/lib/macros/macros';

/** Load macros.js the way the worker does; returns what it posted and a way to message it. */
function load(source: string) {
	const posted: any[] = [];
	const self: any = {
		postMessage: (m: unknown) => posted.push(m),
		fetch: () => 'network!',
		indexedDB: {},
		navigator: {},
		Error,
		Promise,
	};
	self.self = self;
	const ctx = createContext(self);
	let error: unknown = null;
	try {
		runInContext(sandboxSource(source), ctx, { filename: 'blob:macros' });
	} catch (e) {
		error = e;
	}
	return { posted, self, error };
}

const PRELUDE_LINES = (() => {
	// The line a mistake on user line 1 is reported at, minus one.
	const { posted } = load("macro('a', () => {});\nmacro('a', () => {});");
	return posted.find((m) => m.t === 'bad').line - 2;
})();

describe('macro sandbox', () => {
	it('parses, defines macros and removes network and storage from the scope', () => {
		const { posted, self, error } = load("macro('one', 'First', () => {});\nmacro('two', () => {});");
		expect(error).toBeNull();
		expect(posted.at(-1)).toEqual({
			t: 'defined',
			macros: [
				{ name: 'one', desc: 'First' },
				{ name: 'two', desc: '' },
			],
		});
		expect([self.fetch, self.indexedDB, self.navigator]).toEqual([undefined, undefined, undefined]);
	});

	it('reports a mistake in a macro() call at the line of that call', () => {
		const { posted, error } = load("// a comment\nmacro('ok', () => {});\nmacro('Bad Name', () => {});\n");
		expect(error).toBeInstanceOf(Error);
		const bad = posted.find((m) => m.t === 'bad');
		expect(bad.message).toBe('macro name "Bad Name": use lowercase letters, digits and _');
		expect(bad.line - PRELUDE_LINES).toBe(3);
	});

	it('runs a macro, passing its calls to the app and its errors back', async () => {
		const { posted, self } = load(
			"macro('go', async (vp) => { const t = await vp.pageText(vp.page); await vp.flash(t + '!'); });\nmacro('boom', () => { throw new Error('nope'); });",
		);
		const send = (m: unknown) => self.onmessage({ data: m });
		// Not awaited: the macro waits for the app's answers below.
		const running = send({ t: 'run', id: 1, name: 'go', ctx: { page: 4, doc: null, selection: '', zoom: 1, marks: [] } });
		await new Promise((r) => setTimeout(r, 0));
		const call = posted.find((m) => m.t === 'call');
		expect(call).toMatchObject({ method: 'pageText', args: [4] });
		send({ t: 'result', id: call.id, value: 'text of page 5' });
		await new Promise((r) => setTimeout(r, 0));
		const flash = posted.filter((m) => m.t === 'call').at(-1);
		expect(flash).toMatchObject({ method: 'flash', args: ['text of page 5!'] });
		send({ t: 'result', id: flash.id, value: null });
		await running;
		expect(posted.find((m) => m.t === 'done' && m.id === 1)).toEqual({ t: 'done', id: 1 });

		await send({ t: 'run', id: 2, name: 'boom', ctx: {} });
		expect(posted.find((m) => m.t === 'done' && m.id === 2)).toEqual({ t: 'done', id: 2, error: 'nope' });
	});
});
