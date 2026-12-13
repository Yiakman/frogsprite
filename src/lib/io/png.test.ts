import assert from 'node:assert/strict';
import test from 'node:test';
import { PALETTE, RGB, toIndex } from '../core/palette.ts';
import { normalColors, LABEL_INDEX } from '../core/normals.ts';
import {
	bytes,
	chunk,
	decodePNG,
	deflate,
	encodePNG,
	encodeRGBAPNG,
	join,
	PNG_SIGNATURE,
	rgbTable,
	scaleIndices,
	u32
} from './png.ts';

test('encodePNG and decodePNG round-trip indexed pixels and transparency', async () => {
	const red = toIndex('#ff0000');
	const blue = toIndex('#0000ff');
	const indices = Uint8Array.of(0, red, blue, 0);
	const png = await encodePNG(indices, 2, 2);

	assert.deepEqual(png.subarray(0, 8), PNG_SIGNATURE);
	const decoded = await decodePNG(png);
	assert.equal(decoded.width, 2);
	assert.equal(decoded.height, 2);
	assert.deepEqual(Array.from(decoded.data), [
		0, 0, 0, 0,
		255, 0, 0, 255,
		0, 0, 255, 255,
		0, 0, 0, 0
	]);
});

test('encodeRGBAPNG and decodePNG round-trip arbitrary RGBA pixels', async () => {
	const rgba = Uint8ClampedArray.of(
		10, 20, 30, 255,
		40, 50, 60, 128,
		70, 80, 90, 0,
		255, 254, 253, 255
	);
	const png = await encodeRGBAPNG(rgba, 2, 2);
	const decoded = await decodePNG(png);
	assert.equal(decoded.width, 2);
	assert.equal(decoded.height, 2);
	assert.deepEqual(Array.from(decoded.data), Array.from(rgba));
});

test('decodePNG reconstructs all five PNG scanline filters (None, Sub, Up, Average, Paeth)', async () => {
	// 3x5 RGB image (1 row per filter type 0..4), verified against the exact source rows
	const w = 3;
	const h = 5;
	const bpp = 3;
	const stride = w * bpp;
	const rows = [
		[10, 20, 30, 40, 50, 60, 70, 80, 90],
		[15, 25, 35, 50, 60, 70, 100, 110, 120],
		[20, 30, 40, 55, 65, 75, 130, 140, 150],
		[25, 35, 45, 60, 70, 80, 160, 170, 180],
		[30, 40, 50, 65, 75, 85, 190, 200, 210]
	];
	const paeth = (a: number, b: number, c: number) => {
		const p = a + b - c;
		const pa = Math.abs(p - a);
		const pb = Math.abs(p - b);
		const pc = Math.abs(p - c);
		return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
	};
	const filtered = new Uint8Array(h * (stride + 1));
	for (let y = 0; y < h; y++) {
		const filter = y; // 0..4
		const off = y * (stride + 1);
		filtered[off] = filter;
		const cur = rows[y];
		const prev = y > 0 ? rows[y - 1] : new Array(stride).fill(0);
		for (let x = 0; x < stride; x++) {
			const a = x >= bpp ? cur[x - bpp] : 0;
			const b = prev[x];
			const c = x >= bpp ? prev[x - bpp] : 0;
			let pred = 0;
			if (filter === 1) pred = a;
			else if (filter === 2) pred = b;
			else if (filter === 3) pred = (a + b) >> 1;
			else if (filter === 4) pred = paeth(a, b, c);
			filtered[off + 1 + x] = (cur[x] - pred) & 0xff;
		}
	}
	const png = join([
		PNG_SIGNATURE,
		chunk('IHDR', join([u32(w), u32(h), bytes(8, 2, 0, 0, 0)])),
		chunk('IDAT', await deflate(filtered)),
		chunk('IEND', new Uint8Array(0))
	]);
	const decoded = await decodePNG(png);
	assert.equal(decoded.width, w);
	assert.equal(decoded.height, h);
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			const o = (y * w + x) * 4;
			assert.deepEqual(
				[decoded.data[o], decoded.data[o + 1], decoded.data[o + 2], decoded.data[o + 3]],
				[rows[y][x * 3], rows[y][x * 3 + 1], rows[y][x * 3 + 2], 255],
				`filter ${y} pixel (${x},${y})`
			);
		}
	}
});

test('decodePNG supports grayscale and grayscale+alpha images', async () => {
	const gray = join([
		PNG_SIGNATURE,
		chunk('IHDR', join([u32(2), u32(1), bytes(8, 0, 0, 0, 0)])),
		chunk('IDAT', await deflate(Uint8Array.of(0, 12, 200))),
		chunk('IEND', new Uint8Array(0))
	]);
	assert.deepEqual(Array.from((await decodePNG(gray)).data), [12, 12, 12, 255, 200, 200, 200, 255]);

	const ga = join([
		PNG_SIGNATURE,
		chunk('IHDR', join([u32(2), u32(1), bytes(8, 4, 0, 0, 0)])),
		chunk('IDAT', await deflate(Uint8Array.of(0, 50, 128, 255, 0))),
		chunk('IEND', new Uint8Array(0))
	]);
	assert.deepEqual(Array.from((await decodePNG(ga)).data), [50, 50, 50, 128, 255, 255, 255, 0]);
});

test('decodePNG refuses non-PNG, truncated, and unsupported bit-depth files', async () => {
	await assert.rejects(() => decodePNG(new Uint8Array(4)), /too short/);
	await assert.rejects(() => decodePNG(new Uint8Array(64)), /bad signature/);
	const interlaced = join([
		PNG_SIGNATURE,
		chunk('IHDR', join([u32(1), u32(1), bytes(8, 6, 0, 0, 1)])),
		chunk('IDAT', await deflate(Uint8Array.of(0, 0, 0, 0, 0))),
		chunk('IEND', new Uint8Array(0))
	]);
	await assert.rejects(() => decodePNG(interlaced), /unsupported PNG/);
});

test('scaleIndices handles identity, integer upscale, downscale, and non-integer resize', () => {
	const src = Uint8Array.of(1, 2, 3, 4);
	assert.equal(scaleIndices(src, 2, 2, 2, 2), src);
	assert.deepEqual(
		Array.from(scaleIndices(src, 2, 2, 4, 4)),
		[1, 1, 2, 2, 1, 1, 2, 2, 3, 3, 4, 4, 3, 3, 4, 4]
	);
	assert.deepEqual(Array.from(scaleIndices(src, 2, 2, 1, 1)), [1]);
	assert.deepEqual(
		Array.from(scaleIndices(src, 2, 2, 3, 3)),
		[1, 1, 2, 1, 1, 2, 3, 3, 4]
	);
});

test('rgbTable encodes PALETTE and custom normal-map tables into 768 bytes', () => {
	const def = rgbTable();
	assert.equal(def.length, 768);
	assert.equal(rgbTable(PALETTE), def, 'default PALETTE reuses cached table');
	const red = toIndex('#ff0000');
	assert.deepEqual(Array.from(def.subarray(red * 3, red * 3 + 3)), RGB[red]);

	const normals = rgbTable(normalColors());
	const flatIdx = LABEL_INDEX[0];
	// flat normal (0, 0, 1) -> #8080ff -> [128, 128, 255]
	assert.deepEqual(Array.from(normals.subarray(flatIdx * 3, flatIdx * 3 + 3)), [128, 128, 255]);
});
