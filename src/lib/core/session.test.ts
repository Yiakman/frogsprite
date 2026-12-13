import assert from 'node:assert/strict';
import test from 'node:test';
import { newLayer } from './layers.ts';
import { PALETTE, resolveSwatches } from './palette.ts';
import { PRESETS } from './presets.ts';
import { Session, type ChangeKind, type SessionHost } from './session.ts';

function seeded(host: SessionHost = {}) {
	const s = new Session(host);
	const l0 = newLayer('layer-0', 8);
	l0.pixels[0] = s.toIndex('#ff0000');
	const l1 = newLayer('layer-0', 8);
	l1.pixels[1] = s.toIndex('#00ff00');
	s.packages.push({
		name: 'demo',
		sets: [
			{
				name: 'frog',
				grid: 8,
				sprites: [
					{ name: 'a', layers: [l0] },
					{ name: 'b', layers: [l1] }
				],
				animations: [
					{
						name: 'hop',
						frames: [
							{ sprite: 'a', ms: 100 },
							{ sprite: 'b', ms: 120, fx: { invert: true } }
						]
					}
				]
			}
		]
	});
	s.selectFirst();
	return s;
}

test('two sessions are completely isolated in document, history, and working palette', () => {
	const a = seeded();
	const b = seeded();

	a.setWorkingPalette('gameboy', resolveSwatches(PRESETS.gameboy));
	assert.equal(a.swatchSet, 'gameboy');
	assert.equal(b.swatchSet, '');
	assert.notEqual(a.toIndex('#ff0000'), b.toIndex('#ff0000'), 'working palette on A never leaks to B');

	const before = a.checkpoint();
	a.packages[0].name = 'renamed';
	a.settle(before);
	assert.deepEqual(a.historyDepth(), { past: 1, future: 0 });
	assert.deepEqual(b.historyDepth(), { past: 0, future: 0 }, 'history stacks do not share globals');
});

test('checkpoint, settle, undo, redo, batch, and strokes track document mutations cleanly', () => {
	const saved: number[] = [];
	const events: ChangeKind[] = [];
	const s = seeded({
		save: (pkgs) => saved.push(pkgs.length),
		onChange: (k) => events.push(k)
	});

	// No-op settle rolls back without saving
	const noop = s.checkpoint();
	s.settle(noop);
	assert.deepEqual(s.historyDepth(), { past: 0, future: 0 });
	assert.equal(saved.length, 0);

	// Real mutation commits one step and saves once
	const before = s.checkpoint();
	s.sprite!.layers[0] = newLayer('layer-0', 8);
	s.settle(before);
	assert.deepEqual(s.historyDepth(), { past: 1, future: 0 });
	assert.equal(saved.length, 1);

	// Undo restores prior pixels & selection, redo steps forward
	const u = s.undo();
	assert.deepEqual(u, { ok: true, past: 0, future: 1 });
	assert.equal(s.shownPixels![0], s.toIndex('#ff0000'));
	const r = s.redo();
	assert.deepEqual(r, { ok: true, past: 1, future: 0 });
	assert.equal(s.shownPixels![0], 0);

	// Batch collapses many writes into one undo step and one save; nesting is safe
	const savesBefore = saved.length;
	s.batch(() => {
		s.batch(() => {
			(s.sprite!.layers[0] as any).pixels[2] = 5;
		});
		(s.sprite!.layers[0] as any).pixels[3] = 6;
	});
	assert.equal(saved.length, savesBefore + 1);
	assert.deepEqual(s.historyDepth(), { past: 2, future: 0 });

	// Stroke with no change rolls back cleanly
	s.beginStroke();
	s.endStroke();
	assert.deepEqual(s.historyDepth(), { past: 2, future: 0 });
	assert.ok(events.includes('doc'));
});

test('playback step, viewFrame, pause, stop, and isRawHeld work without a browser', () => {
	const inspected: number[] = [];
	let held = false;
	const s = seeded({
		onInspect: (i) => inspected.push(i),
		isRawHeld: () => held
	});

	assert.equal(s.frame, -1);
	s.step(1);
	assert.equal(s.frame, 0);
	assert.equal(s.inspectIndex, 0);
	assert.equal(s.sel.sprite, 'a');
	assert.equal(s.transformed, false);

	s.viewFrame(1);
	assert.equal(s.frame, 1);
	assert.equal(s.sel.sprite, 'b');
	assert.equal(s.transformed, true);
	assert.deepEqual(inspected, [0, 1]);

	// Composed frame 1 is inverted; holding raw peeks at un-inverted pixels
	const composedPx = s.shownPixels![1];
	held = true;
	assert.equal(s.raw, true);
	const rawPx = s.shownPixels![1];
	assert.notEqual(composedPx, rawPx);
	assert.equal(rawPx, s.toIndex('#00ff00'));

	held = false;
	s.stop();
	assert.equal(s.frame, -1);
	assert.equal(s.running, false);
	assert.throws(() => s.viewFrame(99), /outside 0\.\.1/);
});

test('working palette re-snaps the active pen colour and snapshot reflects view state', () => {
	const s = seeded();
	s.color = s.toIndex('#ff0000');
	const applied = s.setWorkingPalette('gameboy', resolveSwatches(PRESETS.gameboy))!;
	assert.ok(applied.includes(s.color), 'pen colour snapped into the new working palette');

	const snap = s.snapshot();
	assert.equal(snap.view.palette, 'gameboy');
	assert.equal(snap.view.background, 'checkerboard');
	assert.equal(snap.packages[0].name, 'demo');
	assert.equal(snap.packages[0].sets[0].sprites[0].layers[0].name, 'layer-0');
	assert.equal(PALETTE[s.color].startsWith('#'), true);
});

test('SessionHost.wrap wraps packages on init, reassignment, and undo/redo', () => {
	const wrapped = new WeakSet<object>();
	const s = new Session({
		wrap<T>(v: T): T {
			if (v && typeof v === 'object') wrapped.add(v);
			return v;
		}
	});
	assert.ok(wrapped.has(s.packages), 'initial packages array is wrapped');

	const before = s.checkpoint();
	s.packages = [{ name: 'p', sets: [] }];
	assert.ok(wrapped.has(s.packages), 'reassigned packages array is wrapped');
	s.settle(before);

	s.undo();
	assert.ok(wrapped.has(s.packages), 'restored packages array after undo is wrapped');
	s.redo();
	assert.ok(wrapped.has(s.packages), 'restored packages array after redo is wrapped');
});
