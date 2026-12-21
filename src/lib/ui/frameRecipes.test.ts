import assert from 'node:assert/strict';
import test from 'node:test';
import { createEngine } from '../api/engine.ts';
import { Session } from '../core/session.ts';
import {
	cycleRecipe,
	EFFECT_PRESETS,
	moveRecipe,
	parseLayerNames,
	parseWaypoints,
	scrollRecipe
} from './frameRecipes.ts';

function setup(frameCount = 6) {
	let saves = 0;
	const fs = createEngine(new Session({ save: () => saves++ }));
	fs.new_package('demo');
	fs.new_set('scene', 8);
	fs.new_sprite('bg');
	fs.paint_pixel(0, 0, '#ff0000');
	fs.new_layer('fg');
	fs.paint_pixel(1, 0, '#00ff00');
	fs.set_animation(
		Array.from({ length: frameCount }, () => ({ sprite: 'bg', ms: 100 })),
		'loop'
	);
	const frames = () => fs.state().packages[0].sets[0].animations[0].frames;
	const sprite = () =>
		({
			name: 'bg',
			layers: [
				{ name: 'layer-0', pixels: new Uint8Array(64) },
				{ name: 'fg', pixels: new Uint8Array(64) }
			]
		});
	return { fs, frames, sprite, getSaves: () => saves };
}

const preset = (name: string) => {
	const found = EFFECT_PRESETS.find((p) => p.name === name);
	assert.ok(found, `missing preset "${name}"`);
	return found;
};

test('all 7 EFFECT_PRESETS apply cleanly via fs.batch and Clear effects preserves layers', () => {
	const { fs, frames, getSaves } = setup(6);
	fs.set_effects(0, { layers: { fg: { dx: 2 } } });

	// Comet
	fs.batch(() => preset('Comet').run(6, fs));
	assert.deepEqual(frames().map((f) => f.trail?.frames), [5, 5, 5, 5, 5, 5]);

	// Ghost
	fs.batch(() => preset('Ghost').run(6, fs));
	assert.deepEqual(frames().map((f) => [f.trail?.frames, f.trail?.fade]), Array(6).fill([3, 0.4]));

	// Flash
	fs.batch(() => preset('Flash').run(6, fs));
	assert.deepEqual(frames().map((f) => !!f.fx?.invert), [false, true, false, true, false, true]);

	// Fade in
	fs.batch(() => preset('Fade in').run(6, fs));
	assert.equal(frames()[0].transition?.kind, 'scan-down');

	// Impact clears trail on last frame and sets silhouette
	fs.batch(() => preset('Impact').run(6, fs));
	assert.equal(frames()[5].transition?.kind, 'silhouette');
	assert.equal(frames()[5].trail, undefined);

	// Hue cycle applies all 6 hues in spectrum order as ONE undo step and ONE save
	const savesBefore = getSaves();
	const pastBefore = fs.history().past;
	fs.batch(() => preset('Hue cycle').run(6, fs));
	assert.equal(getSaves(), savesBefore + 1);
	assert.equal(fs.history().past, pastBefore + 1);
	assert.deepEqual(
		frames().map((f) => f.fx?.hue),
		['red', 'yellow', 'green', 'cyan', 'blue', 'magenta']
	);

	// Clear effects removes fx/trail/transition while keeping layer arrangements
	fs.batch(() => preset('Clear effects').run(6, fs));
	assert.ok(frames().every((f) => !f.fx && !f.trail && !f.transition));
	assert.deepEqual(frames()[0].layers, { fg: { dx: 2 } });
});

test('Hue cycle skips empty spectrum buckets on animations shorter than 6 frames and Flash rejects 1-frame clip', () => {
	const one = setup(1);
	one.fs.batch(() => preset('Hue cycle').run(1, one.fs));
	assert.deepEqual(
		one.frames().map((f) => f.fx?.hue),
		['red']
	);
	assert.throws(() => one.fs.batch(() => preset('Flash').run(1, one.fs)), /no frames given/);

	const two = setup(2);
	two.fs.batch(() => preset('Hue cycle').run(2, two.fs));
	assert.deepEqual(
		two.frames().map((f) => f.fx?.hue),
		['red', 'cyan']
	);

	const { fs, frames } = setup(3);
	fs.batch(() => preset('Hue cycle').run(3, fs));
	assert.deepEqual(
		frames().map((f) => f.fx?.hue),
		['red', 'green', 'blue']
	);
});

test('parseLayerNames and parseWaypoints validate inputs with clear messages', () => {
	assert.deepEqual(parseLayerNames(' layer-0, , fg ', 2, 'cycle_layers'), ['layer-0', 'fg']);
	assert.throws(() => parseLayerNames('only-one', 2, 'cycle_layers'), /at least two layer names/);
	assert.throws(() => parseLayerNames('  ,  ', 1, 'move_layers'), /at least one layer name/);

	assert.deepEqual(parseWaypoints('0,0; 2,1 4,0'), [
		[0, 0],
		[2, 1],
		[4, 0]
	]);
	assert.throws(() => parseWaypoints('0,0; bad'), /Waypoint 2 "bad"/);
	assert.throws(() => parseWaypoints('1,'), /Waypoint 1 "1,"/);
	assert.throws(() => parseWaypoints(','), /Waypoint 1 ","/);
	assert.throws(() => parseWaypoints(',2'), /Waypoint 1 ",2"/);
	assert.throws(() => parseWaypoints(' ;  '), /at least one waypoint/);
});

test('scrollRecipe, cycleRecipe, and moveRecipe build working dialog specs', () => {
	const { fs, frames, sprite } = setup(4);

	assert.equal(scrollRecipe(sprite(), undefined, fs).fields[0].value, 'layer-0');
	assert.equal(moveRecipe(sprite(), undefined, fs).fields[0].value, 'layer-0');

	const scroll = scrollRecipe(sprite(), 'layer-0', fs);
	assert.equal(scroll.fields[0].value, 'layer-0');
	scroll.submit({ layer: 'layer-0', speed: '-2', wrap: 'yes', seamless: 'yes' });
	assert.deepEqual(
		frames().map((f) => f.layers?.['layer-0']?.dx ?? 0),
		[0, -2, -4, -6]
	);

	const cycle = cycleRecipe(sprite(), fs);
	assert.equal(cycle.fields[0].value, 'layer-0, fg');
	assert.throws(
		() => cycle.submit({ layers: 'layer-0', every: '1', seamless: 'yes' }),
		/at least two layer names/
	);
	cycle.submit({ layers: 'layer-0, fg', every: '1', seamless: 'yes' });
	assert.deepEqual(
		frames().map((f) => f.layers?.fg?.hidden),
		[true, false, true, false]
	);

	const move = moveRecipe(sprite(), 'fg', fs);
	assert.equal(move.fields[0].value, 'fg');
	assert.throws(
		() => move.submit({ layers: 'fg', path: '1,x', unit: '1', wrap: 'no', seamless: 'yes' }),
		/Waypoint 1 "1,x"/
	);
	move.submit({
		layers: 'fg',
		path: '0,0; 1,0; 1,1; 0,1; 0,0',
		unit: '2',
		wrap: 'no',
		seamless: 'yes'
	});
	assert.deepEqual(
		frames().map((f) => [f.layers?.fg?.dx ?? 0, f.layers?.fg?.dy ?? 0]),
		[
			[0, 0],
			[2, 0],
			[2, 2],
			[0, 2]
		]
	);
});
