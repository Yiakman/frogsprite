import assert from 'node:assert/strict';
import test from 'node:test';
import { Session } from '../core/session.ts';
import { decodePNG } from '../io/png.ts';
import { createEngine } from './engine.ts';

function setup(host = {}) {
	const fs = createEngine(new Session(host));
	fs.new_package('demo');
	fs.new_set('frog', 8);
	fs.new_sprite('idle');
	fs.shapes.square(2, 2, 4, '#33cc33');
	fs.clone_sprite('idle', 'hop');
	fs.shift(0, -1);
	fs.set_animation(
		[
			{ sprite: 'idle', ms: 120 },
			{ sprite: 'hop', ms: 100 }
		],
		'jump'
	);
	return fs;
}

test('export_svg, export_animated_svg, export_png, export_apng, export_ico, contact_sheet, and export_spritesheet run headlessly', async () => {
	const fs = setup();

	const svg = fs.export_svg({ sprite: 'idle' });
	assert.match(svg, /^<svg /);

	const animSvg = fs.export_animated_svg();
	assert.match(animSvg, /@keyframes f0/);

	const pngUrl = await fs.export_png({ sprite: 'idle', scale: 2 });
	assert.ok(pngUrl.startsWith('data:image/png;base64,'));
	const pngBytes = Uint8Array.from(atob(pngUrl.slice(pngUrl.indexOf(',') + 1)), (c) => c.charCodeAt(0));
	assert.equal((await decodePNG(pngBytes)).width, 16);
	assert.equal((await fs.sha256(pngUrl)).length, 64);

	const apng = await fs.export_apng({ scale: 2, dataUrl: true });
	assert.equal(apng.frames, 2);
	assert.equal(apng.width, 16);
	assert.ok(apng.url?.startsWith('data:image/png;base64,'));

	const sheet = await fs.export_spritesheet({ scale: 2 });
	assert.equal(sheet.cols, 2);
	assert.equal(sheet.width, 32);
	assert.equal(sheet.height, 16);
	assert.ok(sheet.url.startsWith('data:image/png;base64,'));

	const contact = await fs.contact_sheet({ cols: 2, scale: 2 });
	assert.equal(contact.frames, 2);
	assert.ok(contact.url.startsWith('data:image/png;base64,'));

	const ico = await fs.export_ico({ sprite: 'idle', sizes: [16, 32] });
	assert.ok(ico.startsWith('data:image/x-icon;base64,'));
});

test('normals_from_sprite, export_normal_map, export_spritesheet normals, and export_lit work end-to-end', async () => {
	const fs = setup();
	const made = fs.normals_from_sprite('*') as any[];
	assert.equal(made.length, 2);
	assert.deepEqual(
		made.map((m) => m.sprite),
		['idle.n', 'hop.n']
	);

	const normUrl = await fs.export_normal_map({ sprite: 'idle', scale: 1 });
	assert.ok(normUrl.startsWith('data:image/png;base64,'));

	const albedoSheet = await fs.export_spritesheet({ scale: 1 });
	assert.equal(albedoSheet.normalImage, 'frog-jump-sheet_n.png');
	const normalSheet = await fs.export_spritesheet({ scale: 1, normals: true });
	assert.equal(normalSheet.image, 'frog-jump-sheet_n.png');

	const lit = await fs.export_lit({ animation: 'jump' });
	assert.equal(lit.frames, 2);
	assert.match(lit.html, /<!doctype html>/);

	// Empty set (or set with no albedo sprites) returns [] instead of crashing
	fs.new_set('empty', 8);
	assert.deepEqual(fs.normals_from_sprite('*'), []);
});

test('export_zip, export_json, export_project round-trip through import_set and import_project', async () => {
	const fs = setup();
	const zipRes = await fs.export_zip({ scale: 1, base64: true });
	assert.equal(zipRes.filename, 'frog.zip');
	assert.ok(typeof zipRes.sha256 === 'string' && zipRes.sha256.length === 64);
	assert.ok(Array.isArray(zipRes.files) && zipRes.files.includes('set.json'));

	// Re-import the exported ZIP bytes as a second set in the same package
	const zipBytes = Uint8Array.from(atob(zipRes.base64 as string), (c) => c.charCodeAt(0));
	const imported = await fs.import_set(new Blob([zipBytes], { type: 'application/zip' }));
	assert.equal(imported.set, 'frog-2');
	assert.equal(imported.sprites, 2);
	assert.deepEqual(imported.animations, ['jump']);

	// Export and re-import whole project into a fresh engine
	const proj = fs.export_project();
	const fresh = createEngine();
	const loaded = await fresh.import_project(JSON.stringify(proj), { replace: true });
	assert.deepEqual(loaded.packages, ['demo']);
	assert.equal(loaded.replaced, true);
	assert.deepEqual(fresh.read_sprite('idle', { set: 'frog' }), fs.read_sprite('idle', { set: 'frog' }));
});

test('download and show delegate to SessionHost and refuse clearly when headless host lacks them', async () => {
	const bare = setup();
	await assert.rejects(() => bare.export_png({ download: true }), /download: true requires/);
	await assert.rejects(() => bare.export_png({ show: true }), /show: true requires/);

	const downloads: { file: string; mime: string; isBytes: boolean }[] = [];
	const shown: string[] = [];
	const withHost = setup({
		writeFile: (data: Uint8Array | string, file: string, mime: string) =>
			downloads.push({ file, mime, isBytes: data instanceof Uint8Array }),
		show: (_url: string, title: string) => {
			shown.push(title);
			return title;
		}
	});
	await withHost.export_spritesheet({ download: true, show: true });
	await withHost.export_ico({ sprite: 'idle', download: true });
	await withHost.export_svg({ sprite: 'idle', download: true });
	withHost.normals_from_sprite('*');
	await withHost.export_lit({ animation: 'jump', download: true });
	assert.deepEqual(downloads, [
		{ file: 'frog-jump-sheet.png', mime: 'image/png', isBytes: true },
		{ file: 'frog-jump-sheet.json', mime: 'application/json', isBytes: false },
		{ file: 'idle.ico', mime: 'image/x-icon', isBytes: true },
		{ file: 'idle.svg', mime: 'image/svg+xml; charset=utf-8', isBytes: false },
		{ file: 'jump-lit.html', mime: 'text/html; charset=utf-8', isBytes: false }
	]);
	assert.deepEqual(shown, ['frog-jump-sheet.png']);
});

test('all exporters sanitize set, sprite, and animation names via safeFile', async () => {
	const files: string[] = [];
	const fs = createEngine(new Session({ writeFile: (_d, file) => files.push(file) }));
	fs.new_package('p');
	fs.new_set('my set/1', 8);
	fs.new_sprite('hero/idle 0');
	fs.shapes.square(1, 1, 2, '#ff0000');
	fs.set_animation([{ sprite: 'hero/idle 0', ms: 100 }], 'run/fast 1');

	fs.export_svg({ download: true });
	await fs.export_png({ download: true });
	await fs.export_ico({ sizes: [16], download: true });
	fs.export_animated_svg({ download: true });
	await fs.export_apng({ download: true });

	assert.deepEqual(files, [
		'hero_idle_0.svg',
		'hero_idle_0.png',
		'hero_idle_0.ico',
		'my_set_1-run_fast_1.svg',
		'my_set_1-run_fast_1.png'
	]);
});
