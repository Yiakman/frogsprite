import assert from 'node:assert/strict';
import test from 'node:test';
import { Session } from '../core/session.ts';
import { createEngine } from './engine.ts';

function setup() {
	const fs = createEngine();
	fs.new_package('critters');
	fs.new_set('frog', 8);
	fs.new_sprite('a');
	fs.paint_map(['rr..', 'rr..'], { r: '#ff0000' });
	fs.new_sprite('b');
	fs.paint_map(['..bb', '..bb'], { b: '#0000ff' });
	fs.set_animation(
		[
			{ sprite: 'a', ms: 100 },
			{ sprite: 'b', ms: 100 }
		],
		'hop'
	);
	return fs;
}

test('read_sprite, print_sprite, read_frame, print_frame, and diff_frames honour rect, legend, and cross-set reads', () => {
	const fs = setup();
	const red = fs.color('#ff0000');

	// Create a scratch set so selection moves away from 'frog'
	fs.new_set('scratch', 16);
	fs.new_sprite('tmp');

	// Cross-set sprite and frame reads leave selection untouched
	const sRows = fs.read_sprite('a', { set: 'frog', rect: [0, 0, 1, 1] });
	assert.deepEqual(sRows, [
		[red, red],
		[red, red]
	]);
	const printed = fs.print_sprite('a', { set: 'frog', rect: [0, 0, 3, 1], legend: { R: '#ff0000' } });
	assert.deepEqual(printed.rows, ['RR..', 'RR..']);
	assert.match(printed.legend.R, /#ff0000/);

	const fPrinted = fs.print_frame(0, { animation: 'hop', set: 'frog', rect: [0, 0, 3, 1] });
	assert.equal(fPrinted.animation, 'hop');
	assert.equal(fPrinted.frame, 0);
	assert.equal(fPrinted.rows[0].slice(0, 2), 'aa');

	const diff = fs.diff_frames(0, 1, { animation: 'hop', set: 'frog' });
	assert.equal(diff.identical, false);
	assert.equal(diff.count, 8);
	assert.equal(fs.state().selection.set, 'scratch', 'cross-set reads never change selection');

	// Invalid rect throws
	assert.throws(() => fs.read_sprite('a', { set: 'frog', rect: [5, 0, 2, 2] }), /no area/);
});

test('working palette, ramp, color, and iso_to_grid stay isolated per engine instance', () => {
	const a = createEngine();
	const b = createEngine();

	assert.ok(a.palettes().pico8 > 0);
	const res = a.palette('gameboy');
	assert.equal(res.palette, 'gameboy');
	assert.equal(res.colors, 4);
	assert.equal(a.palette().length, 4);
	assert.equal(b.palette().length, 256, 'working palette on A does not leak to B');
	assert.notEqual(a.color('#ff0000'), b.color('#ff0000'));

	const r = a.ramp('#000000', '#ffffff', 4);
	assert.equal(r.length, 4);
	assert.deepEqual(a.iso_to_grid(2, 1, { w: 4, z: 3 }), { dx: 4, dy: 3 });

	a.palette('cube');
	assert.equal(a.palette().length, 256);
});

test('view commands (background, silhouette, zoom, raw, onion) and flush', () => {
	let flushed = 0;
	const kinds: string[] = [];
	const fs = createEngine(
		new Session({
			flush: () => flushed++,
			onChange: (k) => kinds.push(k)
		})
	);
	fs.new_package('demo');
	fs.new_set('s', 8);
	fs.new_sprite('a');
	fs.paint_pixel(0, 0, '#ff0000');
	kinds.length = 0;

	assert.deepEqual(fs.background('iso-grid'), { background: 'iso-grid' });
	assert.deepEqual(fs.background(), { background: 'checkerboard' });
	assert.deepEqual(fs.zoom(4, { x: 2, y: 3 }), { zoom: 4, at: { x: 2, y: 3 } });
	assert.throws(() => fs.zoom(99), /1 to 8/);
	assert.deepEqual(fs.onion(true), { onion: true });
	assert.ok(!kinds.includes('raw'), 'view changes never fire the raw channel');
	kinds.length = 0;
	assert.deepEqual(fs.raw(true), { raw: true });
	assert.deepEqual(kinds, ['raw'], 'raw() notifies only the raw channel');

	// Preview silhouette changes view only (no undo step)
	const pastBefore = fs.history().past;
	assert.deepEqual(fs.silhouette('#ffffff'), { silhouette: '#ffffff' });
	assert.equal(fs.history().past, pastBefore);
	assert.equal(fs.read_sprite()[0][0], fs.color('#ff0000'));

	// Permanent silhouette paints pixels and pushes one undo step
	assert.throws(() => fs.silhouette(null, { permanent: true }), /needs a colour/);
	const perm = fs.silhouette('#0000ff', { permanent: true }) as any;
	assert.equal(perm.painted, 1);
	assert.equal(perm.permanent, true);
	assert.equal(fs.read_sprite()[0][0], fs.color('#0000ff'));
	assert.equal(fs.history().past, pastBefore + 1);

	fs.flush();
	assert.equal(flushed, 1);
});
