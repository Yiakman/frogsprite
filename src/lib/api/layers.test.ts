import assert from 'node:assert/strict';
import test from 'node:test';
import { createEngine } from './engine.ts';

function setup(grid: 8 | 16 = 16) {
	const fs = createEngine();
	fs.new_package('demo');
	fs.new_set('scene', grid);
	fs.new_sprite('canvas');
	return fs;
}

test('new_layer, select_layer, hide_layer, delete_layer, set_layers, and flatten_sprite', () => {
	const fs = setup(8);
	const red = fs.color('#ff0000');
	const blue = fs.color('#0000ff');
	fs.paint_pixel(0, 0, red);

	fs.new_layer('top', { base: 4 });
	fs.paint_pixel(0, 0, blue);
	assert.equal(fs.read_sprite()[0][0], blue, 'top layer wins over layer-0');

	fs.hide_layer('top', true);
	assert.equal(fs.read_sprite()[0][0], red, 'hidden layer is skipped');

	// set_layers merges base when omitted and clears it on null
	fs.set_layers(['top', 'layer-0']);
	const topMeta = fs.state().packages[0].sets[0].sprites[0].layers.find((l) => l.name === 'top')!;
	assert.equal(topMeta.base, 4, 'plain reorder keeps ground row');
	assert.equal(topMeta.hidden, false, 'hidden replaces cleanly');
	fs.set_layers([{ name: 'top', base: null }, 'layer-0']);
	assert.equal(
		fs.state().packages[0].sets[0].sprites[0].layers.find((l) => l.name === 'top')!.base,
		undefined
	);

	// Validation: missing layer or last-layer delete throws
	assert.throws(() => fs.set_layers(['top']), /left out/);
	fs.delete_layer('top');
	assert.throws(() => fs.delete_layer('layer-0'), /keep at least one/);

	// flatten_sprite collapses stack to one layer-0
	fs.new_layer('extra');
	fs.paint_pixel(1, 1, blue);
	const flat = fs.flatten_sprite();
	assert.equal(flat.was, 2);
	assert.deepEqual(flat.layers, ['layer-0']);
	assert.equal(fs.read_sprite()[1][1], blue);
});

test('link_layer updates in place, refuses cycles and painted-layer clashes, and unlink_layer bakes', () => {
	const fs = setup(8);
	const green = fs.color('#00ff00');
	fs.new_sprite('tree');
	fs.paint_pixel(0, 0, green);

	fs.select(undefined, undefined, 'canvas');
	const added = fs.link_layer('tree', { dx: 2, dy: 1, base: 5 });
	assert.equal(added.updated, false);
	assert.equal(fs.read_sprite('canvas')[1][2], green);

	// Updating same named link moves it in place while keeping `base`
	const moved = fs.link_layer('tree', { name: 'tree', dx: 3, dy: 2 });
	assert.equal(moved.updated, true);
	assert.equal(moved.base, 5);
	assert.equal(fs.read_sprite('canvas')[2][3], green);

	// Painted layer clash and cycle refusals
	assert.throws(() => fs.link_layer('tree', { name: 'layer-0' }), /painted layer/);
	assert.throws(() => fs.link_layer('canvas'), /can't show itself/);
	fs.select(undefined, undefined, 'tree');
	assert.throws(() => fs.link_layer('canvas'), /already shows/);

	// unlink_layer bakes pixels and adjusts explicit base row by dy
	fs.select(undefined, undefined, 'canvas');
	const unlinked = fs.unlink_layer('tree');
	assert.equal(unlinked.was, 'tree');
	assert.equal(fs.read_sprite('canvas')[2][3], green);
	const bakedLayer = fs.state().packages[0].sets[0].sprites[0].layers.find((l) => l.name === 'tree')!;
	assert.equal(bakedLayer.base, 7, 'base 5 + dy 2 = 7 after baking');
});

test('tile_layer, scroll_layer, move_layers, and cycle_layers enforce seamless loop guards', () => {
	const fs = setup(8);
	fs.paint_pixel(0, 0, '#ff0000');
	const tiled = fs.tile_layer('layer-0', { period: 4 });
	assert.equal(tiled.copies, 2);
	assert.equal(tiled.repeatsEvery, 4);

	fs.new_layer('p1');
	fs.paint_pixel(0, 1, '#00ff00');
	fs.new_layer('p2');
	fs.paint_pixel(1, 1, '#0000ff');
	fs.set_animation(
		Array.from({ length: 4 }, () => ({ sprite: 'canvas', ms: 100 })),
		'loop'
	);

	// scroll_layer refuses frozen repeat speed (multiple of period 4) and non-looping speed
	assert.throws(() => fs.scroll_layer('layer-0', { speed: 4 }), /sit perfectly still/);
	const scrolled = fs.scroll_layer('layer-0', { speed: -1 });
	assert.equal(scrolled.seamless, true);
	assert.equal(fs.read_frame(0)[0][0], fs.color('#ff0000'));
	assert.equal(fs.read_frame(1)[0][3], fs.color('#ff0000'));

	// move_layers refuses still paths and moves multi-layer groups along closed/open paths
	assert.throws(() => fs.move_layers('p1', { path: [[0, 0], [0, 0]] }), /sit perfectly still/);
	const moved = fs.move_layers(['p1', 'p2'], { path: [[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]] });
	assert.equal(moved.closed, true);
	assert.equal(moved.layers, 2);

	// cycle_layers refuses non-dividing ring and toggles visibility cleanly when valid
	assert.throws(() => fs.cycle_layers(['p1', 'p2'], { every: 3 }), /does not divide 4/);
	const cycled = fs.cycle_layers(['p1', 'p2']);
	assert.equal(cycled.seamless, true);
	assert.equal(fs.diff_frames(0, 1).identical, false);
});
