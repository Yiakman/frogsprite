import assert from 'node:assert/strict';
import test from 'node:test';
import { createEngine } from './engine.ts';

function setup() {
	const fs = createEngine();
	fs.new_package('demo');
	fs.new_set('hero', 8);
	fs.new_sprite('a');
	fs.paint_pixel(0, 0, '#ff0000');
	fs.new_sprite('b');
	fs.paint_pixel(1, 0, '#00ff00');
	return fs;
}

test('new_animation, select_animation, delete_animation, and set_animation validation', () => {
	const fs = setup();
	assert.equal(fs.new_animation('idle'), 'idle');
	assert.equal(fs.set_animation([{ sprite: 'a', ms: 100 }, { sprite: 'b', ms: 150 }]), 2);

	// Stray key like `layer` instead of `layers` is refused loudly
	assert.throws(
		() => fs.set_animation([{ sprite: 'a', ms: 100, layer: {} } as any]),
		/unknown key "layer"/
	);
	assert.throws(() => fs.set_animation([{ sprite: 'missing', ms: 100 }]), /no sprite "missing"/);
	assert.throws(() => fs.set_animation([{ sprite: 'a', ms: 0 }]), /positive ms/);
	assert.throws(
		() => fs.set_animation([{ sprite: 'a', ms: 100, transition: 'fade' as any }]),
		/unknown transition/
	);

	// Creating another animation by name and switching / deleting
	fs.set_animation([{ sprite: 'a', ms: 80 }], 'walk');
	assert.equal(fs.state().selection.anim, 'walk');
	fs.select_animation('idle');
	assert.equal(fs.state().selection.anim, 'idle');
	const del = fs.delete_animation('idle');
	assert.equal(del.deleted, 'idle');
	assert.deepEqual(del.animations, ['walk']);
	assert.equal(fs.state().selection.anim, 'walk');
});

test('set_effects patches single frames, lists, and *, and playback transport steps cleanly', () => {
	const fs = setup();
	fs.set_animation([
		{ sprite: 'a', ms: 100 },
		{ sprite: 'b', ms: 100 }
	], 'run');

	const patched = fs.set_effects('*', { fx: { flipX: true }, trail: 2 });
	assert.deepEqual(patched, { animation: 'run', frames: 2 });
	// Frame 0 pixel (0,0) flipped across 8-wide grid lands at (7,0)
	assert.equal(fs.read_frame(0)[0][7], fs.color('#ff0000'));

	// Clear flipX on frame 0 only, keeping trail intact
	fs.set_effects(0, { fx: { flipX: false } });
	assert.equal(fs.read_frame(0)[0][0], fs.color('#ff0000'));
	assert.ok(fs.state().packages[0].sets[0].animations[0].frames[0].trail);

	// Transport commands
	fs.view_frame(1);
	assert.equal(fs.state().playback.frame, 1);
	fs.step(-1);
	assert.equal(fs.state().playback.frame, 0);
	fs.pause();
	assert.equal(fs.state().playback.running, false);
	fs.stop();
	assert.equal(fs.state().playback.frame, -1);
});
