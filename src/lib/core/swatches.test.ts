import assert from 'node:assert/strict';
import test from 'node:test';
import { darken, normaliseSwatches, PALETTE, ramp, resolveSwatches, toIndex } from './palette.ts';
import { PRESETS } from './presets.ts';

const gameboy = () => normaliseSwatches(resolveSwatches(PRESETS.gameboy))!;

test('a working set constrains every hex that gets snapped', () => {
	const set = gameboy();
	// red is nowhere near a Game Boy green, so it has to land on one anyway
	const red = toIndex('#ff0000', set);
	assert.ok(set.includes(red), `${PALETTE[red]} is outside the working set`);
	// ramp goes through nearestIndex too, so it is confined when passed the pool
	for (const i of ramp(toIndex('#000000'), toIndex('#ffffff'), 8, set))
		assert.ok(set.includes(i), `ramp escaped to ${PALETTE[i]}`);
});

test('an index still reaches past the working set', () => {
	const set = gameboy();
	assert.equal(toIndex(42, set), 42); // a number is a coordinate, not a request to snap
	assert.equal(toIndex(null, set), 0); // transparent is always reachable
});

test('a new palette resolves against the whole cube, not any working set', () => {
	const [r, g, b] = resolveSwatches(['#ff0000', '#00ff00', '#0000ff']);
	assert.equal(PALETTE[r], '#ff0000');
	assert.equal(PALETTE[g], '#00ff00');
	assert.equal(PALETTE[b], '#0000ff');
});

test('effects are computed on the full palette, not a working set', () => {
	const red = toIndex('#ff0000');
	const dimmed = darken(red, 0.5);
	assert.equal(PALETTE[dimmed], '#660000');
	assert.ok(!gameboy().includes(dimmed));
});

test('normaliseSwatches dedupes, drops transparent, and refuses an empty set', () => {
	assert.deepEqual(normaliseSwatches([5, 5, 0, 3]), [3, 5]);
	assert.throws(() => normaliseSwatches([0]), /at least one opaque colour/);
	assert.equal(normaliseSwatches(null), null);
});

test('presets snap onto the cube, and collisions are visible in the count', () => {
	for (const [name, hexes] of Object.entries(PRESETS)) {
		const resolved = normaliseSwatches(resolveSwatches(hexes))!;
		assert.ok(resolved.length > 0, `${name} resolved to nothing`);
		assert.ok(resolved.length <= hexes.length, `${name} grew`);
	}
});
