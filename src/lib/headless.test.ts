import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createFrogsprite, decodePNG } from './headless.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const BIN = join(ROOT, 'bin/frogsprite.js');

const sha = (buf: Uint8Array) => createHash('sha256').update(buf).digest('hex');

test('createFrogsprite writes PNG, SVG, spritesheet, APNG, ZIP, lit HTML, and JSON directly to disk', async () => {
	const outDir = mkdtempSync(join(tmpdir(), 'frogsprite-headless-'));
	try {
		const written: string[] = [];
		const fs = createFrogsprite({ outDir, onWrite: (p) => written.push(p) });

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
		fs.normals_from_sprite('*');

		const pngUrl = await fs.export_png({ sprite: 'idle', scale: 2, download: true });
		fs.export_svg({ sprite: 'idle', download: true });
		fs.export_animated_svg({ animation: 'jump', download: true });
		await fs.export_ico({ sprite: 'idle', sizes: [16], download: true });
		await fs.export_normal_map({ sprite: 'idle', scale: 2, download: true });
		await fs.contact_sheet({ animation: 'jump', scale: 1, download: true });
		// Contact sheet and spritesheet share the same default filename stem; verify contact sheet before spritesheet overwrites it
		const contactDecoded = await decodePNG(readFileSync(join(outDir, 'frog-jump-sheet.png')));
		assert.equal(contactDecoded.height, 8 + 10 + 8); // 1 row of 8px cell + 10px label + 2 * 4px gap
		await fs.export_spritesheet({ scale: 2, download: true });
		await fs.export_apng({ scale: 2, download: true });
		await fs.export_lit({ animation: 'jump', download: true });
		fs.export_json({ download: true });
		const zipRes = await fs.export_zip({ scale: 1, download: true });

		// Verify written PNG bytes match engine sha256 and decode cleanly
		const pngBytes = readFileSync(join(outDir, 'idle.png'));
		assert.equal(sha(pngBytes), await fs.sha256(pngUrl));
		const decoded = await decodePNG(pngBytes);
		assert.equal(decoded.width, 16);
		assert.equal(decoded.height, 16);

		// Verify multi-file spritesheet output (.png + .json) landed together
		assert.ok(existsSync(join(outDir, 'frog-jump-sheet.png')));
		const sheetMeta = JSON.parse(readFileSync(join(outDir, 'frog-jump-sheet.json'), 'utf8'));
		assert.equal(sheetMeta.normalImage, 'frog-jump-sheet_n.png');

		// Verify ZIP bytes written to disk match the engine's reported sha256
		const zipBytes = readFileSync(join(outDir, 'frog.zip'));
		assert.equal(sha(zipBytes), zipRes.sha256);

		// Verify SVG, animated SVG, ICO, normal map, contact sheet, APNG, lit HTML, and JSON exist on disk
		assert.match(readFileSync(join(outDir, 'idle.svg'), 'utf8'), /^<svg /);
		assert.match(readFileSync(join(outDir, 'frog-jump.svg'), 'utf8'), /@keyframes f0/);
		assert.ok(existsSync(join(outDir, 'idle.ico')));
		assert.equal((await decodePNG(readFileSync(join(outDir, 'idle_n.png')))).width, 16);
		assert.ok(existsSync(join(outDir, 'frog-jump.png')));
		assert.match(readFileSync(join(outDir, 'jump-lit.html'), 'utf8'), /<!doctype html>/);
		assert.equal(JSON.parse(readFileSync(join(outDir, 'frog.json'), 'utf8')).name, 'frog');
		assert.ok(written.length >= 12);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});

test('CLI `frogsprite run <script> --out <dir>` executes headless scripts and writes artifacts', () => {
	const workDir = mkdtempSync(join(tmpdir(), 'frogsprite-cli-'));
	try {
		const outDir = join(workDir, 'out');
		const script = join(workDir, 'build.mjs');
		writeFileSync(
			script,
			`
export default async function (fs) {
  fs.new_package('cli');
  fs.new_set('gem', 8);
  fs.new_sprite('ruby');
  fs.shapes.circle(4, 4, 2, '#cc0000');
  await fs.export_png({ scale: 2, download: true });
  fs.export_json({ download: true });
}
`,
			'utf8'
		);

		const stdout = execFileSync(process.execPath, [BIN, 'run', script, '--out', outDir], {
			encoding: 'utf8'
		});
		assert.match(stdout, /wrote .*ruby\.png/);
		assert.match(stdout, /wrote .*gem\.json/);
		assert.ok(existsSync(join(outDir, 'ruby.png')));
		assert.equal(JSON.parse(readFileSync(join(outDir, 'gem.json'), 'utf8')).sprites[0].name, 'ruby');

		// Paths containing `=` survive `--out=...` intact
		const eqDir = join(workDir, 'a=b=c');
		execFileSync(process.execPath, [BIN, 'run', script, `--out=${eqDir}`], { encoding: 'utf8' });
		assert.ok(existsSync(join(eqDir, 'ruby.png')));

		// Missing value after `--out` exits non-zero rather than silently writing to cwd
		assert.throws(() =>
			execFileSync(process.execPath, [BIN, 'run', script, '--out'], {
				encoding: 'utf8',
				stdio: 'pipe'
			})
		);
	} finally {
		rmSync(workDir, { recursive: true, force: true });
	}
});

test('createFrogsprite defaults to historyLimit: 0 and supports opting into undo/redo', () => {
	const fast = createFrogsprite();
	fast.new_package('demo');
	fast.new_set('hero', 8);
	fast.new_sprite('idle');
	fast.paint_pixel(0, 0, '#ff0000');
	assert.deepEqual(fast.history(), { past: 0, future: 0 });
	assert.deepEqual(fast.undo(), { ok: false, past: 0, future: 0 });
	assert.equal(fast.read_sprite()[0][0], fast.color('#ff0000'));

	const undoable = createFrogsprite({ historyLimit: 50 });
	undoable.new_package('demo');
	undoable.new_set('hero', 8);
	undoable.new_sprite('idle');
	undoable.paint_pixel(0, 0, '#ff0000');
	assert.equal(undoable.history().past, 4);
	assert.equal(undoable.undo().ok, true);
	assert.equal(undoable.read_sprite()[0][0], 0);
	assert.equal(undoable.redo().ok, true);
	assert.equal(undoable.read_sprite()[0][0], undoable.color('#ff0000'));
});
