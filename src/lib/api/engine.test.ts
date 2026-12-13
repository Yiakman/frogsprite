import assert from 'node:assert/strict';
import test from 'node:test';
import { Session } from '../core/session.ts';
import { createEngine } from './engine.ts';

const UNWRAPPED_KEYS = new Set(['shapes', 'batch', 'undo', 'redo', 'history']);

test('every command and shape verb is wrapped in mut() or ro()', () => {
	const fs = createEngine();
	for (const [k, fn] of Object.entries(fs)) {
		if (UNWRAPPED_KEYS.has(k)) continue;
		assert.equal((fn as any).wrapped, true, `command "${k}" must be wrapped in mut() or ro()`);
	}
	for (const [k, fn] of Object.entries(fs.shapes)) {
		assert.equal((fn as any).wrapped, true, `shape "${k}" must be wrapped in mut() or ro()`);
		assert.equal((fn as any).mutating, true, `shape "${k}" must be mut()`);
	}
});

test('help().groups lists every command on the engine without drift', () => {
	const fs = createEngine();
	const h = fs.help();
	const grouped = new Set<string>();
	for (const list of Object.values(h.groups)) for (const name of list) grouped.add(name);

	for (const k of h.all) {
		if (k === 'shapes') continue;
		assert.ok(grouped.has(k), `command "${k}" is missing from help().groups`);
	}
	for (const k of Object.keys(fs.shapes)) {
		assert.ok(grouped.has(`shapes.${k}`), `shape "shapes.${k}" is missing from help().groups`);
	}
});

test('mutating commands push undo steps and rollback on throw or no-op; read-only commands never save', () => {
	let saves = 0;
	const session = new Session({ save: () => saves++ });
	const fs = createEngine(session);

	fs.new_package('demo');
	fs.new_set('hero', 8);
	fs.new_sprite('idle');
	assert.equal(saves, 3);
	assert.deepEqual(fs.history(), { past: 3, future: 0 });

	// Read-only commands never push history or trigger persistence saves
	fs.state();
	fs.print_sprite();
	fs.zoom(4);
	fs.background('#ff00ff');
	fs.raw(true);
	fs.onion(true);
	assert.equal(saves, 3, 'ro commands never save');
	assert.deepEqual(fs.history(), { past: 3, future: 0 }, 'ro commands never push undo steps');

	// Failed mutating command rolls back cleanly without losing redo branch
	fs.paint_pixel(0, 0, '#ff0000');
	fs.undo();
	assert.deepEqual(fs.history(), { past: 3, future: 1 });
	assert.throws(() => fs.paint_pixel(99, 99, '#ff0000'), /outside/);
	assert.deepEqual(fs.history(), { past: 3, future: 1 }, 'throwing command preserves redo branch');

	// No-op mutating command (clear on blank sprite) leaves no phantom undo step
	fs.clear();
	assert.deepEqual(fs.history(), { past: 3, future: 1 });
});

test('batch collapses many mutations into one undo step and one save, even if a later call throws', () => {
	let saves = 0;
	const fs = createEngine(new Session({ save: () => saves++ }));
	fs.new_package('demo');
	fs.new_set('hero', 8);
	fs.new_sprite('idle');
	const beforeSaves = saves;
	const beforePast = fs.history().past;

	fs.batch(() => {
		for (let x = 0; x < 8; x++) fs.paint_pixel(x, 0, '#ff0000');
	});
	assert.equal(saves, beforeSaves + 1);
	assert.equal(fs.history().past, beforePast + 1);

	// Throwing halfway still preserves prior work as one undo step
	assert.throws(() => {
		fs.batch(() => {
			fs.paint_pixel(0, 1, '#00ff00');
			fs.paint_pixel(99, 99, '#00ff00');
		});
	});
	assert.equal(fs.read_sprite()[1][0], fs.color('#00ff00'));
	assert.equal(fs.history().past, beforePast + 2);
	fs.undo();
	assert.equal(fs.read_sprite()[1][0], 0);
});
