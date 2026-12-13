import assert from 'node:assert/strict';
import test from 'node:test';
import { createEngine } from './engine.ts';

function setup() {
	const fs = createEngine();
	fs.new_package('demo');
	fs.new_set('hero', 8);
	fs.new_sprite('idle');
	return fs;
}

test('structure CRUD, validation, selection, and reset', () => {
	const fs = createEngine();
	assert.throws(() => fs.new_set('a', 8), /no active package/);
	fs.new_package('p1');
	assert.throws(() => fs.new_package('p1'), /already exists/);
	assert.throws(() => fs.new_set('bad', 12 as any), /grid must be one of/);

	fs.new_set('s1', 8);
	fs.new_sprite('a');
	fs.new_sprite('b');
	fs.set_animation([{ sprite: 'a', ms: 100 }], 'walk');

	// Re-selecting the active set keeps sprite and animation selection intact
	const sel = fs.select(undefined, 's1');
	assert.equal(sel.sprite, 'b');
	assert.equal(sel.anim, 'walk');

	// Non-string arguments to select throw a helpful error
	assert.throws(() => fs.select({ pkg: 'p1' } as any), /select takes names in order/);

	fs.reset();
	assert.deepEqual(fs.state().packages, []);
	assert.equal(fs.state().selection.pkg, '');
});

test('delete_sprite refuses when referenced by animation or linked layer, and force cleans up', () => {
	const fs = setup();
	fs.paint_pixel(0, 0, '#ff0000');
	fs.new_sprite('scene');
	fs.link_layer('idle', { dx: 1 });
	fs.set_animation([{ sprite: 'idle', ms: 100 }, { sprite: 'scene', ms: 100 }], 'clip');

	assert.throws(() => fs.delete_sprite('idle'), /still in use.*frames in "clip".*linked layers scene\.idle/);

	const res = fs.delete_sprite('idle', { force: true });
	assert.equal(res.deleted, 'idle');
	assert.equal(res.framesDropped, 1);
	assert.equal(res.layersBaked, 1);
	assert.deepEqual(res.sprites, ['scene']);
	// The linked layer was baked before deletion, keeping its shifted pixel at (1, 0)
	assert.equal(fs.read_sprite('scene')[0][1], fs.color('#ff0000'));
});

test('delete_set and delete_package move selection off deleted items', () => {
	const fs = setup();
	fs.new_set('other', 16);
	fs.new_sprite('x');
	assert.equal(fs.delete_set('other').deleted, 'other');
	assert.equal(fs.state().selection.set, 'hero');

	fs.new_package('p2');
	fs.new_set('s2', 8);
	assert.equal(fs.delete_package('p2').deleted, 'p2');
	assert.equal(fs.state().selection.pkg, 'demo');
});

test('clone_sprite, copy_sprite, copy_set, copy_animation, copy_frames, and copy_layer', () => {
	const fs = setup();
	const red = fs.color('#ff0000');
	fs.paint_pixel(0, 0, red);
	fs.new_sprite('scene');
	fs.link_layer('idle');
	fs.clone_sprite('scene', 'scene-clone');
	// Same-set clone keeps linked layers live
	const cloneLayers = fs.state().packages[0].sets[0].sprites.find((s) => s.name === 'scene-clone')!.layers;
	assert.equal((cloneLayers[1] as any).from, 'idle');

	// Cross-set copy_sprite upscales 8 -> 16 (2x2 block) and bakes linked layers
	fs.new_set('big', 16);
	const copied = fs.copy_sprite('scene', { from: { set: 'hero' }, to: 'big-scene' });
	assert.deepEqual(copied, { sprite: 'big-scene', from: 8, to: 16, layers: 2 });
	const rows = fs.read_sprite('big-scene');
	assert.deepEqual([rows[0][0], rows[0][1], rows[1][0], rows[1][1]], [red, red, red, red]);
	const bigLayers = fs.state().packages[0].sets[1].sprites[0].layers;
	assert.equal('from' in bigLayers[1], false, 'cross-set copy bakes links');

	// Downscale is refused loudly
	fs.select(undefined, 'hero');
	assert.throws(() => fs.copy_sprite('big-scene', { from: { set: 'big' } }), /upscale only/);

	// copy_set duplicates sprites + animations into active package
	fs.set_animation([{ sprite: 'idle', ms: 100 }, { sprite: 'scene', ms: 200 }], 'walk');
	const dupSet = fs.copy_set('hero', { to: 'villain' });
	assert.equal(dupSet.set, 'villain');
	assert.deepEqual(dupSet.animations, ['walk']);

	// copy_animation and copy_frames
	fs.copy_animation('walk', { to: 'run' });
	const cf = fs.copy_frames('walk', { which: 0, to: 'run', at: 0 });
	assert.equal(cf.copied, 1);
	assert.equal(cf.frames, 3);

	// copy_layer refuses link cycles
	fs.select(undefined, 'villain', 'idle');
	assert.throws(() => fs.copy_layer('idle', { from: 'scene' }), /show itself/);
});
