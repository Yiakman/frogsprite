import assert from 'node:assert/strict';
import test from 'node:test';
import { LABEL_INDEX } from '../core/normals.ts';
import { PALETTE, toIndex } from '../core/palette.ts';
import {
	normalColorTable,
	normalFrames,
	setArchive,
	sheetLayout,
	toAnimatedSVG,
	toAPNG,
	toBase64,
	toContactSheetBytes,
	toICO,
	toICOBytes,
	toLitHTML,
	toNormalPNG,
	toNormalPNGBytes,
	toPNG,
	toPNGBytes,
	toSpritesheet,
	toSpritesheetBytes,
	toSVG
} from './export.ts';
import { decodePNG } from './png.ts';
import { unzip } from './zip.ts';

/** A one-layer sprite — the simple case, and what these fixtures were before layers. */
const sp = (name: string, pixels: Uint8Array) => ({ name, layers: [{ name: 'layer-0', pixels }] });

const dataUrlBytes = (url: string) =>
	Uint8Array.from(atob(url.slice(url.indexOf(',') + 1)), (c) => c.charCodeAt(0));

test('toSVG merges horizontal runs and skips transparent pixels', () => {
	const svg = toSVG(Uint8Array.of(1, 1, 0, 2), 2);
	assert.equal((svg.match(/<rect/g) ?? []).length, 2); // [1,1] merges; the 0 is skipped
	assert.match(svg, /<rect x="0" y="0" width="2" height="1"/);
	assert.match(svg, /<rect x="1" y="1" width="1" height="1"/);
	assert.match(svg, /viewBox="0 0 2 2"/);
});

test('toAnimatedSVG emits one keyframed group per frame over the total duration', () => {
	const sprites = [
		sp('a', Uint8Array.of(1, 0, 0, 0)),
		sp('b', Uint8Array.of(0, 0, 0, 2))
	];
	const svg = toAnimatedSVG(sprites, [
		{ sprite: 'a', ms: 100 },
		{ sprite: 'b', ms: 300 }
	], 2);
	assert.equal((svg.match(/<g class="f\d"/g) ?? []).length, 2);
	assert.match(svg, /animation:f0 400ms steps\(1,end\) infinite/);
	assert.match(svg, /25\.000%/); // frame 0 hands over a quarter of the way through
	assert.throws(() => toAnimatedSVG(sprites, [{ sprite: 'ghost', ms: 10 }], 2), /missing sprite/);
	assert.throws(() => toAnimatedSVG(sprites, [], 2), /no frames/);
});

test('toAnimatedSVG bakes effects, and splits a transition into sub-step groups', () => {
	const sprites = [sp('a', Uint8Array.of(1, 1, 1, 1))];
	// 2 grid, 100ms → min(grid, 100/16) = 2 sub-steps, each holding half the cycle
	const frames = [{ sprite: 'a', ms: 100, transition: { kind: 'scan-down' as const } }];
	const svg = toAnimatedSVG(sprites, frames, 2);
	assert.equal((svg.match(/<g class="f\d"/g) ?? []).length, 2);
	assert.match(svg, /50\.000%/);

	const cut = toAnimatedSVG(sprites, frames, 2, { transitions: false });
	assert.equal((cut.match(/<g class="f\d"/g) ?? []).length, 1, 'opting out is one group again');

	// index 1 is #000000; inverted it is white, so the fill has to change and only because of fx
	const fx = toAnimatedSVG(sprites, [{ sprite: 'a', ms: 100, fx: { invert: true } }], 2);
	const plain = toAnimatedSVG(sprites, [{ sprite: 'a', ms: 100 }], 2);
	assert.notEqual(fx, plain);
	assert.equal(
		toAnimatedSVG(sprites, [{ sprite: 'a', ms: 100, fx: { invert: true } }], 2, { effects: false }),
		plain
	);
});

test('sheetLayout packs uniform gapless cells in reading order', () => {
	const one = sheetLayout(4, 16, { scale: 2 });
	assert.deepEqual(
		[one.cols, one.rows, one.width, one.height],
		[4, 1, 128, 32],
		'no cols means one strip'
	);
	assert.deepEqual(one.at(3), { x: 96, y: 0 }); // gapless: cell 3 starts at 3 cells

	const folded = sheetLayout(5, 16, { cols: 2, scale: 1 });
	assert.deepEqual([folded.cols, folded.rows, folded.width, folded.height], [2, 3, 32, 48]);
	assert.deepEqual(folded.at(4), { x: 0, y: 32 }, 'wraps down at the end of a row');

	// cols past the frame count would leave empty cells an engine would still step through
	assert.equal(sheetLayout(3, 8, { cols: 99 }).cols, 3);

	// a single row of these would be 128 * 128 * 8 = 131072px, past what a canvas draws
	const big = sheetLayout(128, 128, { scale: 8 });
	assert.ok(big.width <= 16384 && big.height <= 16384, 'folds itself rather than exporting blank');
	assert.throws(() => sheetLayout(128, 128, { cols: 128, scale: 8 }), /past the 16384px/);
	assert.throws(() => sheetLayout(0, 16), /no frames/);
});

test('toPNG and toPNGBytes emit valid scaled indexed PNGs without a canvas', async () => {
	const red = toIndex('#ff0000');
	const bytes = await toPNGBytes(Uint8Array.of(red, 0, 0, red), 2, 2);
	const img = await decodePNG(bytes);
	assert.equal(img.width, 4);
	assert.equal(img.height, 4);
	// top-left 2x2 is opaque red; top-right 2x2 is transparent
	assert.deepEqual(Array.from(img.data.subarray(0, 4)), [255, 0, 0, 255]);
	assert.deepEqual(Array.from(img.data.subarray(2 * 4, 3 * 4)), [0, 0, 0, 0]);

	const url = await toPNG(Uint8Array.of(red, 0, 0, 0), 2, 1);
	assert.ok(url.startsWith('data:image/png;base64,'));
	const decoded = await decodePNG(dataUrlBytes(url));
	assert.equal(decoded.width, 2);
	assert.deepEqual(Array.from(decoded.data.subarray(0, 4)), [255, 0, 0, 255]);
});

test('toNormalPNG translates stored direction labels to true normal RGB and rejects fractional scale', async () => {
	const flat = LABEL_INDEX[0];
	const north = LABEL_INDEX[3]; // (0, +S, +S) -> green high in OpenGL, green low with flipY
	const ogl = await decodePNG(dataUrlBytes(await toNormalPNG(Uint8Array.of(flat, north, 0, 0), 2, 1, false)));
	const dx = await decodePNG(dataUrlBytes(await toNormalPNG(Uint8Array.of(flat, north, 0, 0), 2, 1, true)));

	assert.deepEqual(Array.from(ogl.data.subarray(0, 4)), [128, 128, 255, 255], 'flat normal is #8080ff');
	assert.ok(ogl.data[5] > 180, 'OpenGL north has high green channel');
	assert.ok(dx.data[5] < 80, 'DirectX flipY inverts green channel');
	assert.equal(ogl.data[11], 0, 'transparent holes stay transparent');

	await assert.rejects(() => toNormalPNG(Uint8Array.of(flat, 0, 0, 0), 2, 1.5), /whole number/);
});

test('toSpritesheet packs frames, bakes normal flips, and returns exact metadata', async () => {
	const red = toIndex('#ff0000');
	const green = toIndex('#00ff00');
	const sprites = [
		sp('a', Uint8Array.of(red, 0, 0, 0)),
		sp('b', Uint8Array.of(0, 0, 0, green))
	];
	const frames = [
		{ sprite: 'a', ms: 100 },
		{ sprite: 'b', ms: 200 }
	];
	const { png, meta } = await toSpritesheetBytes(sprites, frames, 2, { scale: 2, image: 'walk.png' });
	assert.equal(meta.width, 8);
	assert.equal(meta.height, 4);
	assert.equal(meta.duration, 300);
	assert.deepEqual(meta.frames.map((f) => [f.x, f.y, f.w, f.h]), [[0, 0, 4, 4], [4, 0, 4, 4]]);

	const img = await decodePNG(png);
	assert.equal(img.width, 8);
	assert.equal(img.height, 4);
	// frame 0 top-left is red; frame 1 bottom-right (x=6,y=2) is green
	assert.deepEqual(Array.from(img.data.subarray(0, 4)), [255, 0, 0, 255]);
	const p1 = (2 * 8 + 6) * 4;
	assert.deepEqual(Array.from(img.data.subarray(p1, p1 + 4)), [0, 255, 0, 255]);

	const { url } = await toSpritesheet(sprites, frames, 2, { scale: 1 });
	assert.ok(url.startsWith('data:image/png;base64,'));

	// Normal spritesheet re-aims East -> West on flipX (and moves pixel from x=0 to x=1)
	const east = LABEL_INDEX[1];
	const litSprites = [
		sp('a', Uint8Array.of(red, 0, 0, 0)),
		sp('a.n', Uint8Array.of(east, 0, 0, 0))
	];
	const nf = normalFrames(litSprites, [{ sprite: 'a', ms: 100, fx: { flipX: true } }]);
	const nSheet = await toSpritesheetBytes(litSprites, nf, 2, {
		scale: 1,
		normals: true,
		colors: normalColorTable()
	});
	const nImg = await decodePNG(nSheet.png);
	assert.equal(nImg.data[3], 0, 'x=0 is now transparent after flipX');
	assert.ok(nImg.data[4] < 80, 'flipped east normal now points west (low red channel)');
	assert.equal(nImg.data[7], 255);
});

test('toSpritesheetBytes handles fractional scales without out-of-bounds crash or cell overlap', async () => {
	const red = toIndex('#ff0000');
	const green = toIndex('#00ff00');
	const blue = toIndex('#0000ff');
	const yellow = toIndex('#ffff00');
	const solid = (c: number) => new Uint8Array(16 * 16).fill(c);
	const sprites = [
		sp('f0', solid(red)),
		sp('f1', solid(green)),
		sp('f2', solid(blue)),
		sp('f3', solid(yellow))
	];
	const frames = sprites.map((s) => ({ sprite: s.name, ms: 100 }));

	// 16 * 1.03 = 16.48 -> rounds down to 16 (previously threw RangeError at frame 3)
	const down = await toSpritesheetBytes(sprites, frames, 16, { cols: 4, scale: 1.03 });
	assert.equal(down.meta.frameWidth, 16);
	assert.equal(down.meta.width, 64);
	assert.deepEqual(down.meta.frames.map((f) => f.x), [0, 16, 32, 48]);
	const downImg = await decodePNG(down.png);
	assert.equal(downImg.width, 64);
	assert.equal(downImg.height, 16);

	// 16 * 1.1 = 17.6 -> rounds up to 18 (previously overlapped by 1px between adjacent cells)
	const up = await toSpritesheetBytes(sprites, frames, 16, { cols: 4, scale: 1.1 });
	assert.equal(up.meta.frameWidth, 18);
	assert.equal(up.meta.width, 72);
	assert.deepEqual(up.meta.frames.map((f) => f.x), [0, 18, 36, 54]);
	const upImg = await decodePNG(up.png);
	// Last column of cell 0 (x=17) must stay red, not overwritten by green from cell 1 (x=18)
	assert.deepEqual(Array.from(upImg.data.subarray(17 * 4, 18 * 4)), [255, 0, 0, 255]);
	assert.deepEqual(Array.from(upImg.data.subarray(18 * 4, 19 * 4)), [0, 255, 0, 255]);
});

test('toContactSheetBytes renders numbered frames on a dark backdrop without a canvas', async () => {
	const red = toIndex('#ff0000');
	const sprites = [sp('a', Uint8Array.of(red, 0, 0, 0))];
	const bytes = await toContactSheetBytes(
		sprites,
		[{ sprite: 'a', ms: 100 }, { sprite: 'a', ms: 100 }],
		2,
		{ cols: 2, scale: 2, gap: 4 }
	);
	const img = await decodePNG(bytes);
	// 2 cols * 4px cell + 3 * 4px gap = 20; 1 row * (4 + 10) + 2 * 4 = 22
	assert.equal(img.width, 20);
	assert.equal(img.height, 22);
	// corner (0,0) is dark #1a1a1a backdrop
	assert.deepEqual(Array.from(img.data.subarray(0, 4)), [0x1a, 0x1a, 0x1a, 255]);
	// cell 0 top-left at (4,4) is painted red
	const cell0 = (4 * img.width + 4) * 4;
	assert.deepEqual(Array.from(img.data.subarray(cell0, cell0 + 4)), [255, 0, 0, 255]);
});

test('toICO packs multiple PNG-encoded sizes into a valid ICO container', async () => {
	const red = toIndex('#ff0000');
	const url = await toICO(Uint8Array.of(red, 0, 0, red), 2, [16, 32]);
	assert.ok(url.startsWith('data:image/x-icon;base64,'));
	const buf = dataUrlBytes(url);
	const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
	assert.equal(view.getUint16(2, true), 1, 'ICO type');
	assert.equal(view.getUint16(4, true), 2, 'two icon sizes');
	assert.equal(buf[6], 16);
	assert.equal(buf[22], 32);
	// embedded first image is a decodable 16x16 PNG
	const size0 = view.getUint32(14, true);
	const off0 = view.getUint32(18, true);
	const png0 = await decodePNG(buf.subarray(off0, off0 + size0));
	assert.equal(png0.width, 16);
	assert.equal(png0.height, 16);
});

test('setArchive builds a full ZIP with PNGs, SVGs, spritesheets, normal maps, and set.json', async () => {
	const red = toIndex('#ff0000');
	const flat = LABEL_INDEX[0];
	const set = {
		name: 'frog',
		grid: 8 as const,
		sprites: [
			sp('idle', new Uint8Array(64).fill(red)),
			sp('idle.n', new Uint8Array(64).fill(flat))
		],
		animations: [{ name: 'hop', frames: [{ sprite: 'idle', ms: 120 }] }]
	};
	const { blob, filename, files } = await setArchive(set, { scale: 2 });
	assert.equal(filename, 'frog.zip');
	assert.ok(files.includes('set.json'));
	assert.ok(files.includes('png/idle.png'));
	assert.ok(files.includes('png/idle_n.png'));
	assert.ok(files.includes('svg/idle.svg'));
	assert.ok(!files.includes('svg/idle.n.svg'), 'normal maps emit no SVG');
	assert.ok(files.includes('frog-hop.svg'));
	assert.ok(files.includes('sheet/hop.png'));
	assert.ok(files.includes('sheet/hop.json'));
	assert.ok(files.includes('sheet/hop_n.png'));

	// Verify actual archive payloads decode cleanly
	const pngEntry = await unzip(blob, 'png/idle.png');
	assert.ok(pngEntry);
	const decoded = await decodePNG(pngEntry);
	assert.equal(decoded.width, 16);
	assert.equal(decoded.height, 16);

	const sheetMeta = JSON.parse(new TextDecoder().decode((await unzip(blob, 'sheet/hop.json'))!));
	assert.equal(sheetMeta.normalImage, 'hop_n.png');
});

test('toAPNG and toLitHTML work headlessly', async () => {
	const red = toIndex('#ff0000');
	const sprites = [sp('a', Uint8Array.of(red, 0, 0, 0))];
	const apng = await toAPNG(sprites, [{ sprite: 'a', ms: 80 }], 2, { scale: 2 });
	assert.equal(apng.frames, 1);
	assert.equal(apng.size, 4);
	assert.equal((await decodePNG(apng.png)).width, 4);

	const html = toLitHTML('data:image/png;base64,AA==', 'data:image/png;base64,AA==', {
		frames: [{ x: 0, y: 0, ms: 100 }],
		cell: 8,
		title: 'frog/idle',
		file: 'idle'
	});
	assert.match(html, /frog\/idle — lit/);
	assert.ok(PALETTE[red] === '#ff0000');
});

test('toNormalPNGBytes, toICOBytes, and toBase64 produce raw bytes and chunked base64', async () => {
	const flat = LABEL_INDEX[0];
	const normBytes = await toNormalPNGBytes(Uint8Array.of(flat, 0, 0, 0), 2, 1, false);
	const normImg = await decodePNG(normBytes);
	assert.deepEqual(Array.from(normImg.data.subarray(0, 4)), [128, 128, 255, 255]);

	const red = toIndex('#ff0000');
	const icoBytes = await toICOBytes(Uint8Array.of(red, 0, 0, red), 2, [16]);
	const icoView = new DataView(icoBytes.buffer, icoBytes.byteOffset, icoBytes.byteLength);
	assert.equal(icoView.getUint16(2, true), 1);
	assert.equal(icoView.getUint16(4, true), 1);

	// >64 KB payload exercises multi-chunk encoding in toBase64
	const big = new Uint8Array(70_000);
	for (let i = 0; i < big.length; i++) big[i] = i & 0xff;
	const b64 = toBase64(big);
	const roundTripped = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
	assert.deepEqual(roundTripped, big);
});
