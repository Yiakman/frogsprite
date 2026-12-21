import assert from 'node:assert/strict';
import test from 'node:test';
import { Session } from '../core/session.ts';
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

test('add_frame appends or inserts, validates inputs, shifts active indices, and supports undo/redo', () => {
	const fs = setup();
	fs.new_animation('idle');

	assert.deepEqual(fs.add_frame('a'), {
		animation: 'idle',
		index: 0,
		sprite: 'a',
		ms: 120,
		frames: 1
	});
	assert.deepEqual(fs.add_frame('b', { ms: 200 }), {
		animation: 'idle',
		index: 1,
		sprite: 'b',
		ms: 200,
		frames: 2
	});

	// Hold frame 1 ('b') and insert before it at index 0 -> frame & inspect shift to 2
	fs.view_frame(1);
	fs.add_frame('a', { ms: 80, at: 0 });
	assert.equal(fs.state().playback.frame, 2);
	assert.equal(fs.state().playback.inspecting, 2);
	assert.equal(fs.state().packages[0].sets[0].animations[0].frames[2].sprite, 'b');

	// Non-active animation target does not shift active indices
	fs.new_animation('other');
	fs.add_frame('a', { ms: 100 });
	fs.select_animation('idle');
	fs.view_frame(1);
	fs.add_frame('b', { ms: 90, at: 0, animation: 'other' });
	assert.equal(fs.state().playback.frame, 1);
	assert.equal(fs.state().playback.inspecting, 1);

	// Validation errors leave history untouched
	const depth = fs.history();
	assert.throws(() => fs.add_frame('missing'), /no sprite "missing"/);
	assert.throws(() => fs.add_frame('a', { ms: 0 }), /positive ms/);
	assert.throws(() => fs.add_frame('a', { ms: Number.NaN }), /positive ms/);
	assert.throws(() => fs.add_frame('a', { at: -1 }), /outside 0\.\./);
	assert.throws(() => fs.add_frame('a', { at: 99 }), /outside 0\.\./);
	assert.deepEqual(fs.history(), depth);

	// Undo / redo restores added frame cleanly
	const before = fs.state().packages[0].sets[0].animations[1].frames.length;
	fs.undo();
	assert.equal(fs.state().packages[0].sets[0].animations[1].frames.length, before - 1);
	fs.redo();
	assert.equal(fs.state().packages[0].sets[0].animations[1].frames.length, before);
});

test('update_frame validates, supports single/list/*, rolls back no-ops, keeps held frame, and clamps phase', () => {
	const session = new Session();
	const fs = createEngine(session);
	fs.new_package('demo');
	fs.new_set('hero', 8);
	fs.new_sprite('a');
	fs.new_sprite('b');
	fs.set_animation(
		[
			{ sprite: 'a', ms: 160, transition: { kind: 'scan-down' } },
			{ sprite: 'b', ms: 100 }
		],
		'walk'
	);

	fs.view_frame(0);
	assert.ok(session.phase > 0);
	const beforePast = fs.history().past;

	// No-op rolls back without pushing an undo step
	fs.update_frame(0, { sprite: 'a', ms: 160 });
	assert.equal(fs.history().past, beforePast);

	// Updating ms keeps frame held and clamps transition phase
	assert.deepEqual(fs.update_frame(0, { ms: 16 }), { animation: 'walk', frames: 1 });
	assert.equal(session.frame, 0);
	assert.equal(session.phase, 0);
	assert.equal(fs.history().past, beforePast + 1);

	// Multi-frame update with array target
	assert.deepEqual(fs.update_frame([0, 1], { ms: 180 }), { animation: 'walk', frames: 2 });
	assert.deepEqual(
		fs.state().packages[0].sets[0].animations[0].frames.map((f) => f.ms),
		[180, 180]
	);

	// Empty patch rolls back as a no-op
	const pastBeforeEmpty = fs.history().past;
	fs.update_frame(0, {});
	assert.equal(fs.history().past, pastBeforeEmpty);

	// Held frame sprite edit keeps sel.sprite synced with shown sprite
	fs.view_frame(0);
	assert.equal(session.sel.sprite, 'a');
	fs.update_frame(0, { sprite: 'b' });
	assert.equal(session.sel.sprite, 'b');

	// Non-active animation target leaves active playback/selection alone
	fs.new_animation('other');
	fs.add_frame('a', { ms: 100 });
	fs.select_animation('walk');
	fs.view_frame(0);
	fs.update_frame(0, { sprite: 'a', ms: 90 }, 'other');
	assert.equal(session.sel.sprite, 'b');
	assert.equal(fs.state().packages[0].sets[0].animations[1].frames[0].ms, 90);

	// While running, update_frame does not hijack sel.sprite
	fs.play();
	session.sel = { ...session.sel, sprite: 'a' };
	fs.update_frame(0, { sprite: 'b' });
	assert.equal(session.sel.sprite, 'a');
	fs.stop();

	// Multi-frame update with '*'
	assert.deepEqual(fs.update_frame('*', { sprite: 'b', ms: 200 }), {
		animation: 'walk',
		frames: 2
	});
	const frames = fs.state().packages[0].sets[0].animations[0].frames;
	assert.deepEqual(
		frames.map((f) => [f.sprite, f.ms]),
		[
			['b', 200],
			['b', 200]
		]
	);

	// Validation errors
	const depth = fs.history();
	assert.throws(() => fs.update_frame([], { ms: 100 }), /no frames given/);
	assert.throws(() => fs.update_frame(0, { sprite: 'nope' }), /no sprite "nope"/);
	assert.throws(() => fs.update_frame(0, { ms: 0 }), /positive ms/);
	assert.throws(() => fs.update_frame(0, { ms: -5 }), /positive ms/);
	assert.throws(() => fs.update_frame(0, { ms: Number.POSITIVE_INFINITY }), /positive ms/);
	assert.throws(() => fs.update_frame(0, { fx: { invert: true } } as any), /use set_effects/);
	assert.throws(() => fs.update_frame(0, null as any), /patch must be an object/);
	assert.deepEqual(fs.history(), depth);
});

test('remove_frame shifts and clamps playback/inspect indices, stops when out of range, and undoes cleanly', () => {
	const session = new Session();
	const fs = createEngine(session);
	fs.new_package('demo');
	fs.new_set('hero', 8);
	fs.new_sprite('a');
	fs.new_sprite('b');
	fs.set_animation(
		[
			{ sprite: 'a', ms: 200, transition: { kind: 'scan-down' } },
			{ sprite: 'b', ms: 100 },
			{ sprite: 'a', ms: 150 }
		],
		'clip'
	);

	// Removing an earlier frame shifts active frame and inspectIndex down
	fs.view_frame(2);
	assert.deepEqual(fs.remove_frame(0), { animation: 'clip', removed: 1, frames: 2 });
	assert.equal(session.frame, 1);
	assert.equal(session.inspectIndex, 1);
	assert.equal(fs.state().packages[0].sets[0].animations[0].frames[1].sprite, 'a');

	// Non-active animation target leaves active playback/inspect untouched
	fs.new_animation('other');
	fs.add_frame('a', { ms: 100 });
	fs.select_animation('clip');
	fs.view_frame(1);
	fs.remove_frame(0, 'other');
	assert.equal(session.frame, 1);
	assert.equal(session.inspectIndex, 1);

	// Removing the last frame stops playback and clamps inspectIndex to the new last frame
	assert.deepEqual(fs.remove_frame(1), { animation: 'clip', removed: 1, frames: 1 });
	assert.equal(session.frame, -1);
	assert.equal(session.inspectIndex, 0);

	// Removing the remaining frame with '*' leaves empty animation and inspectIndex -1
	assert.deepEqual(fs.remove_frame('*'), { animation: 'clip', removed: 1, frames: 0 });
	assert.equal(session.inspectIndex, -1);
	assert.throws(() => fs.remove_frame(0), /no frames/);

	// Undo restores the removed frame
	fs.undo();
	assert.equal(fs.state().packages[0].sets[0].animations[0].frames.length, 1);
});

test('remove_frame handles multi-index shift, active replacement phase/playback emit, running mode, and sel sync', () => {
	const events: string[] = [];
	const session = new Session({ onChange: (k) => events.push(k) });
	const fs = createEngine(session);
	fs.new_package('demo');
	fs.new_set('hero', 8);
	fs.new_sprite('a');
	fs.new_sprite('b');

	// Multi-index removal shifts frame/inspectIndex past both removed slots
	fs.set_animation(
		[
			{ sprite: 'a', ms: 100 },
			{ sprite: 'b', ms: 100 },
			{ sprite: 'a', ms: 100 },
			{ sprite: 'b', ms: 120 }
		],
		'multi'
	);
	fs.view_frame(3);
	assert.deepEqual(fs.remove_frame([0, 2]), { animation: 'multi', removed: 2, frames: 2 });
	assert.equal(session.frame, 1);
	assert.equal(session.inspectIndex, 1);
	assert.equal(session.sel.sprite, 'b');

	// Deleting a held plain frame before a transition frame holds at maxPhase, emits 'playback', and syncs sel.sprite
	fs.set_animation(
		[
			{ sprite: 'a', ms: 100 },
			{ sprite: 'b', ms: 200, transition: { kind: 'scan-down' } }
		],
		'swap'
	);
	fs.view_frame(0);
	assert.equal(session.phase, 0);
	assert.equal(session.sel.sprite, 'a');
	events.length = 0;
	fs.remove_frame(0);
	assert.equal(session.frame, 0);
	assert.equal(session.phase, 7); // 8-grid scan-down at 200ms -> 8 steps, maxPhase = 7
	assert.equal(session.sel.sprite, 'b');
	assert.ok(events.includes('playback'));

	// Deleting the active playing frame resets phase to 0 without overwriting sel.sprite
	fs.set_animation(
		[
			{ sprite: 'a', ms: 200, transition: { kind: 'scan-down' } },
			{ sprite: 'b', ms: 200, transition: { kind: 'scan-down' } }
		],
		'run'
	);
	fs.play();
	session.phase = 5;
	session.sel = { ...session.sel, sprite: 'a' };
	fs.remove_frame(0);
	assert.equal(session.frame, 0);
	assert.equal(session.phase, 0);
	assert.equal(session.sel.sprite, 'a');
	fs.stop();
});

test('move_frame reorders frames, remaps playback/inspect indices, and rolls back no-ops', () => {
	const session = new Session();
	const fs = createEngine(session);
	fs.new_package('demo');
	fs.new_set('hero', 8);
	fs.new_sprite('a');
	fs.new_sprite('b');
	fs.set_animation(
		[
			{ sprite: 'a', ms: 100 },
			{ sprite: 'b', ms: 120 },
			{ sprite: 'a', ms: 140 }
		],
		'seq'
	);

	fs.view_frame(0);
	const beforePast = fs.history().past;

	// No-op move rolls back without pushing undo step
	fs.move_frame(1, 1);
	assert.equal(fs.history().past, beforePast);

	// Move frame 0 -> 2: held/inspected frame follows to index 2; leftward shift verified below
	assert.deepEqual(fs.move_frame(0, 2), { animation: 'seq', from: 0, to: 2, frames: 3 });
	assert.equal(session.frame, 2);
	assert.equal(session.inspectIndex, 2);
	assert.deepEqual(
		fs.state().packages[0].sets[0].animations[0].frames.map((f) => f.ms),
		[120, 140, 100]
	);

	// Move frame 0 -> 2 while holding 1: 1 shifts left to 0
	fs.view_frame(1);
	fs.move_frame(0, 2);
	assert.equal(session.frame, 0);
	assert.equal(session.inspectIndex, 0);

	// Move frame 2 -> 0 while holding 0 and inspecting 1: both shift right by 1
	fs.view_frame(0);
	session.inspectIndex = 1;
	fs.move_frame(2, 0);
	assert.equal(session.frame, 1);
	assert.equal(session.inspectIndex, 2);
	assert.deepEqual(
		fs.state().packages[0].sets[0].animations[0].frames.map((f) => f.ms),
		[120, 140, 100]
	);

	// Non-active animation target leaves active playback/inspect alone
	fs.new_animation('other');
	fs.add_frame('a', { ms: 100 });
	fs.add_frame('b', { ms: 200 });
	fs.select_animation('seq');
	fs.view_frame(0);
	fs.move_frame(0, 1, 'other');
	assert.equal(session.frame, 0);
	assert.equal(session.inspectIndex, 0);

	// Bounds, non-integer, and empty-animation checks
	assert.throws(() => fs.move_frame(-1, 0), /from -1 is outside 0\.\.2/);
	assert.throws(() => fs.move_frame(0, 3), /to 3 is outside 0\.\.2/);
	assert.throws(() => fs.move_frame(0.5, 1), /from 0\.5 is outside 0\.\.2/);
	fs.new_animation('empty');
	assert.throws(() => fs.move_frame(0, 0), /no frames/);
	fs.select_animation('seq');

	// Undo restores order from before the last move_frame on 'other'
	const prevOther = fs.state().packages[0].sets[0].animations[1].frames.map((f) => f.ms);
	assert.deepEqual(prevOther, [200, 100]);
	fs.undo(); // undo empty new_animation
	fs.undo(); // undo move_frame on other
	assert.deepEqual(
		fs.state().packages[0].sets[0].animations[1].frames.map((f) => f.ms),
		[100, 200]
	);
});
