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

test('serialization cache stays coherent across save(), set packages, no-op settle, undo/redo, and doc listeners', () => {
	// 1. Direct checkpoint() -> mutate -> save() (no settle(), as Animator/FramePanel do) must invalidate cache
	const s = seeded();
	const b0 = s.checkpoint();
	s.packages[0].name = 'after-settle';
	s.settle(b0);

	s.checkpoint();
	s.packages[0].name = 'after-direct-save';
	s.save();

	const b2 = s.checkpoint();
	s.packages[0].name = 'third';
	s.settle(b2);

	assert.equal(s.undo().ok, true);
	assert.equal(s.packages[0].name, 'after-direct-save', 'undo after direct save restores saved state, not stale cache');
	assert.equal(s.undo().ok, true);
	assert.equal(s.packages[0].name, 'after-settle');

	// 2. No-op settle keeps cache valid and rolls back cleanly on repeat
	const noop1 = s.checkpoint();
	s.settle(noop1);
	const noop2 = s.checkpoint();
	s.settle(noop2);
	assert.equal(s.historyDepth().past, 1);

	// 3. Reassigning packages clears cached snapshot before next checkpoint
	s.packages = [{ name: 'replaced', sets: [] }];
	s.selectFirst();
	const bReplace = s.checkpoint();
	s.packages[0].name = 'replaced-edited';
	s.settle(bReplace);
	assert.equal(s.undo().ok, true);
	assert.equal(s.packages[0].name, 'replaced');

	// 4. Redo followed immediately by a mutation caches and captures the restored document
	assert.equal(s.redo().ok, true);
	assert.equal(s.packages[0].name, 'replaced-edited');
	const bAfterRedo = s.checkpoint();
	s.packages[0].name = 'post-redo';
	s.settle(bAfterRedo);
	assert.equal(s.undo().ok, true);
	assert.equal(s.packages[0].name, 'replaced-edited');

	// 5. A doc listener mutating and calling save() during settle() must invalidate #lastRaw
	let injected = false;
	const s2 = seeded({
		onChange(kind) {
			if (kind === 'doc' && !injected) {
				injected = true;
				s2.packages[0].name = 'from-listener';
				s2.save();
			}
		}
	});
	const bl = s2.checkpoint();
	s2.packages[0].name = 'initial-edit';
	s2.settle(bl);
	assert.equal(s2.packages[0].name, 'from-listener');
	const bl2 = s2.checkpoint();
	s2.packages[0].name = 'after-listener';
	s2.settle(bl2);
	assert.equal(s2.undo().ok, true);
	assert.equal(s2.packages[0].name, 'from-listener', 'listener save() invalidated cached snapshot');
});

test('historyLimit: 0 skips undo snapshots while still committing saves and batching', () => {
	let saves = 0;
	const events: ChangeKind[] = [];
	const s = seeded({
		historyLimit: 0,
		save: () => saves++,
		onChange: (k) => events.push(k)
	});

	assert.equal(s.checkpoint(), undefined);
	s.settle(undefined);
	assert.equal(saves, 0, 'plain settle(undefined) stays a no-op');
	s.settle(undefined, true);
	assert.equal(saves, 1, 'commitWithoutHistory saves when history is disabled');
	assert.equal(s.revision, 1);
	assert.deepEqual(s.historyDepth(), { past: 0, future: 0 });

	s.batch(() => {
		s.packages[0].name = 'batched-1';
		s.packages[0].name = 'batched-2';
	});
	assert.equal(saves, 2, 'batch commits once without history');
	assert.deepEqual(s.undo(), { ok: false, past: 0, future: 0 });
	assert.deepEqual(s.redo(), { ok: false, past: 0, future: 0 });
	assert.ok(events.includes('doc'));
});

test('touchCanvas emits canvas only during a stroke and commits doc/save once on endStroke', () => {
	let saves = 0;
	const events: ChangeKind[] = [];
	const s = seeded({
		save: () => saves++,
		onChange: (k) => events.push(k)
	});
	events.length = 0; // ignore initial selectFirst() from seeded()

	s.beginStroke();
	(s.sprite!.layers[0] as any).pixels[2] = 7;
	s.touchCanvas();
	(s.sprite!.layers[0] as any).pixels[3] = 8;
	s.touchCanvas();

	assert.equal(s.revision, 0, 'touchCanvas does not bump committed document revision');
	assert.equal(saves, 0, 'touchCanvas does not schedule persistence');
	assert.deepEqual(events, ['canvas', 'canvas'], 'touchCanvas emits canvas without doc/selection/playback');
	assert.equal(s.shownPixels![2], 7);
	assert.equal(s.shownPixels![3], 8);

	s.endStroke();
	assert.equal(s.revision, 1);
	assert.equal(saves, 1);
	assert.deepEqual(events, ['canvas', 'canvas', 'doc']);
	assert.deepEqual(s.historyDepth(), { past: 1, future: 0 });

	// touchCanvas also invalidates #lastRaw so a mid-stroke checkpoint/undo sees live pixels
	const prime = s.checkpoint();
	s.settle(prime);
	(s.sprite!.layers[0] as any).pixels[4] = 9;
	s.touchCanvas();
	const mid = s.checkpoint();
	(s.sprite!.layers[0] as any).pixels[4] = 10;
	s.settle(mid);
	assert.equal(s.undo().ok, true);
	assert.equal(s.shownPixels![4], 9, 'mid-stroke checkpoint observed live pixel write');

	// With historyLimit: 0, dirty strokes save once and empty strokes do not save
	let disabledSaves = 0;
	const d = seeded({ historyLimit: 0, save: () => disabledSaves++ });
	d.beginStroke();
	d.endStroke();
	assert.equal(disabledSaves, 0, 'empty stroke does not save when history is disabled');
	d.beginStroke();
	(d.sprite!.layers[0] as any).pixels[2] = 5;
	d.touchCanvas();
	d.touchCanvas();
	assert.equal(disabledSaves, 0);
	d.endStroke();
	assert.equal(disabledSaves, 1, 'dirty stroke commits once on endStroke when history is disabled');
	assert.equal(d.revision, 1);
});

test('double beginStroke and mid-stroke undo close active strokes cleanly', () => {
	const s = seeded();
	s.beginStroke();
	(s.sprite!.layers[0] as any).pixels[2] = 4;
	s.touchCanvas();
	// Second beginStroke commits the prior stroke before starting the next one
	s.beginStroke();
	(s.sprite!.layers[0] as any).pixels[3] = 5;
	s.touchCanvas();
	s.endStroke();
	assert.deepEqual(s.historyDepth(), { past: 2, future: 0 });
	assert.equal(s.undo().ok, true);
	assert.equal(s.shownPixels![2], 4);
	assert.equal(s.shownPixels![3], 0);
	assert.equal(s.undo().ok, true);
	assert.equal(s.shownPixels![2], 0);

	// Mid-stroke undo closes the open stroke so subsequent edits record normally
	s.beginStroke();
	(s.sprite!.layers[0] as any).pixels[4] = 6;
	s.touchCanvas();
	const prime = s.checkpoint();
	s.settle(prime);
	assert.equal(s.historyDepth().past, 1, 'open stroke blocked inner checkpoint');
	assert.equal(s.undo().ok, true);
	assert.equal(s.shownPixels![4], 0);
	const after = s.checkpoint();
	(s.sprite!.layers[0] as any).pixels[5] = 7;
	s.settle(after);
	assert.equal(s.historyDepth().past, 1, 'mid-stroke undo closed active stroke');
});

test('serialization cache achieves N+1 serializations and historyLimit: 0 performs zero', (t) => {
	const spy = t.mock.method(JSON, 'stringify');
	const s = seeded();

	// Empty-stack undo/redo perform zero serializations
	spy.mock.resetCalls();
	assert.deepEqual(s.undo(), { ok: false, past: 0, future: 0 });
	assert.deepEqual(s.redo(), { ok: false, past: 0, future: 0 });
	assert.equal(spy.mock.callCount(), 0);

	// 4 back-to-back mutations serialize 4 + 1 = 5 times (not 8)
	spy.mock.resetCalls();
	for (let i = 1; i <= 4; i++) {
		const before = s.checkpoint();
		(s.sprite!.layers[0] as any).pixels[i] = i + 1;
		s.settle(before);
	}
	const mutCalls = spy.mock.callCount();
	assert.equal(mutCalls, 5);

	// Undo -> redo -> mutation adds only the 1 settle() serialization
	spy.mock.resetCalls();
	assert.equal(s.undo().ok, true);
	assert.equal(s.redo().ok, true);
	const beforePost = s.checkpoint();
	(s.sprite!.layers[0] as any).pixels[6] = 9;
	s.settle(beforePost);
	const postCalls = spy.mock.callCount();
	assert.equal(postCalls, 1);

	// historyLimit: 0 performs zero serializations across all session operations
	const d = seeded({ historyLimit: 0 });
	spy.mock.resetCalls();
	const b = d.checkpoint();
	(d.sprite!.layers[0] as any).pixels[2] = 3;
	d.settle(b, true);
	d.batch(() => {
		(d.sprite!.layers[0] as any).pixels[3] = 4;
	});
	d.beginStroke();
	(d.sprite!.layers[0] as any).pixels[4] = 5;
	d.touchCanvas();
	d.endStroke();
	d.undo();
	d.redo();
	const disabledCalls = spy.mock.callCount();
	assert.equal(disabledCalls, 0);
});
