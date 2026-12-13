#!/usr/bin/env node
// Rebuild public/templates/anthro8.json + review contact sheets from the source sheets in
// public/templates/src/ using the headless frogsprite engine directly — zero browser, zero
// hand-rolled PNG codecs, and zero hardcoded palette indices.
//
//   node templates/rebuild-anthro8.mjs
//
// Source of truth for the mapping: the standing sheet's cell order was established by eye
// signature + torso correlation against the direction-named walk sheets (see
// examples/iso-anthro8-template.md).
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFrogsprite, decodePNG, encodePNG } from '../src/lib/headless.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'public/templates/src');
const OUT_JSON = join(ROOT, 'public/templates/anthro8.json');
const OUT_ART = join(ROOT, 'anthro8/dist/contact');

const GRID = 64;
const DX = 16;
const DY = 16;
const MS_WALK = 120;
const MS_STAND = 150;
const SHEETS = ['east', 'west', 'north', 'south', 'north-east', 'north-west', 'south-east', 'south-west'];
// standing sheet cells: a clockwise rotation SE S SW W NW N NE E (evidence in the doc)
const STAND_ORDER = ['south-east', 'south', 'south-west', 'west', 'north-west', 'north', 'north-east', 'east'];

const fs = createFrogsprite();
const PURPLE_HEX = '#ab47bc';
const YELLOW_HEX = '#ffde69';
const PURPLE = fs.color(PURPLE_HEX);
const YELLOW = fs.color(YELLOW_HEX);

// ---- cells: source RGBA -> 32x48 palette-index grids (0 transparent) ----
function cellIndex(img, cell) {
	const idx = new Uint8Array(32 * 48);
	for (let y = 0; y < 48; y++) {
		for (let x = 0; x < 32; x++) {
			const i = (y * 256 + cell * 32 + x) * 4;
			if (img.data[i + 3] < 128) continue;
			const r = img.data[i];
			const g = img.data[i + 1];
			const b = img.data[i + 2];
			if (r === 0xab && g === 0x47 && b === 0xbc) idx[y * 32 + x] = PURPLE;
			else if (r === 0xff && g === 0xde && b === 0x69) idx[y * 32 + x] = YELLOW;
			else throw new Error(`unexpected colour ${r},${g},${b} at cell ${cell} (${x},${y})`);
		}
	}
	return idx;
}

/** Paint a 32x48 cell 1:1 at (DX, DY) onto the active 64x64 sprite via `paint_map`. */
function paintCell(cell) {
	const blankRow = '.'.repeat(GRID);
	const rows = Array.from({ length: DY }, () => blankRow);
	const pad = '.'.repeat(DX);
	for (let y = 0; y < 48; y++) {
		let line = pad;
		for (let x = 0; x < 32; x++) {
			const v = cell[y * 32 + x];
			line += v === PURPLE ? 'p' : v === YELLOW ? 'y' : '.';
		}
		rows.push(line);
	}
	fs.paint_map(rows, { p: PURPLE_HEX, y: YELLOW_HEX });
}

// ---- decode source sheets ----
const walkCells = {};
for (const d of SHEETS) {
	const img = await decodePNG(readFileSync(join(SRC, `walk-${d}.png`)));
	if (img.width !== 256 || img.height !== 48)
		throw new Error(`walk-${d}: ${img.width}x${img.height}, expected 256x48`);
	walkCells[d] = Array.from({ length: 8 }, (_, f) => cellIndex(img, f));
}
const standCells = [];
{
	const img = await decodePNG(readFileSync(join(SRC, 'standing.png')));
	if (img.width !== 256 || img.height !== 48)
		throw new Error(`standing: ${img.width}x${img.height}, expected 256x48`);
	for (let c = 0; c < 8; c++) standCells.push(cellIndex(img, c));
}

// ---- build set through the frogsprite command engine ----
fs.batch(() => {
	fs.new_package('templates');
	fs.new_set('anthro8', GRID);

	for (const d of SHEETS) {
		for (let f = 0; f < 8; f++) {
			fs.new_sprite(`walk-${d}-f${f}`);
			paintCell(walkCells[d][f]);
		}
	}
	STAND_ORDER.forEach((d, c) => {
		fs.new_sprite(`stand-${d}`);
		paintCell(standCells[c]);
	});
	// same interleaved order the in-page build produces: walk-d then stand-d per direction
	for (const d of SHEETS) {
		fs.set_animation(
			Array.from({ length: 8 }, (_, f) => ({ sprite: `walk-${d}-f${f}`, ms: MS_WALK })),
			`walk-${d}`
		);
		fs.set_animation([{ sprite: `stand-${d}`, ms: MS_STAND }], `stand-${d}`);
	}
});

const payload = fs.export_json();
const json = JSON.stringify(payload);
writeFileSync(OUT_JSON, json);
console.log(
	`wrote ${OUT_JSON} (${(json.length / 1024).toFixed(0)} KB, ${payload.sprites.length} sprites, ${payload.animations.length} animations)`
);

// ---- review artifacts: one contact sheet + one strip per family (indexed PNG via png.ts) ----
mkdirSync(OUT_ART, { recursive: true });
const blit = (buf, W, idx, ox, oy, scale) => {
	for (let y = 0; y < 48; y++) {
		for (let x = 0; x < 32; x++) {
			const v = idx[y * 32 + x];
			if (!v) continue;
			for (let sy = 0; sy < scale; sy++) {
				const rowOff = (oy + y * scale + sy) * W + ox + x * scale;
				buf.fill(v, rowOff, rowOff + scale);
			}
		}
	}
};
const CELL = 32 * 4;
const GAP = 8; // scale 4
const strip = async (cells, name) => {
	const W = cells.length * CELL + (cells.length + 1) * GAP;
	const H = CELL + 2 * GAP;
	const buf = new Uint8Array(W * H);
	cells.forEach((c, i) => blit(buf, W, c, GAP + i * CELL, GAP, 4));
	const p = join(OUT_ART, name);
	writeFileSync(p, await encodePNG(buf, W, H));
	console.log('wrote ' + p);
};
await strip(standCells, 'anthro8-standing.png');
for (const d of SHEETS) await strip(walkCells[d], `anthro8-walk-${d}.png`);
{
	const rows = [standCells, ...SHEETS.map((d) => walkCells[d])];
	const W = 8 * CELL + 9 * GAP;
	const H = rows.length * (CELL + GAP) + GAP;
	const buf = new Uint8Array(W * H);
	rows.forEach((cells, r) =>
		cells.forEach((c, i) => blit(buf, W, c, GAP + i * CELL, GAP + r * (CELL + GAP), 4))
	);
	const p = join(OUT_ART, 'anthro8-contact.png');
	writeFileSync(p, await encodePNG(buf, W, H));
	console.log('wrote ' + p);
}
