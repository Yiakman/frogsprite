// Pure, DOM-free sprite and animation exporters: SVG, animated SVG, PNG, APNG, spritesheets,
// contact sheets, ICO, normal maps, lit preview HTML, and ZIP archives.
// Browser-only helpers (canvas `paint`, `show`, `download*`) live in browser.ts.
import { compose, progress, steps } from '../core/fx.ts';
import type { Pixels } from '../core/grid.ts';
import { flatten } from '../core/layers.ts';
import { normalColors, remapLabels } from '../core/normals.ts';
import { PALETTE, RGB, TRANSPARENT } from '../core/palette.ts';
import { encodeAPNG, type APNGFrame } from './apng.ts';
import { encodePNG, encodeRGBAPNG, rgbTable, scaleIndices, upscaleIndices } from './png.ts';
import { setPayload } from './storage.ts';
import { zip, type ZipEntry } from './zip.ts';
import type { Frame, Sprite, SpriteSet } from '../core/types.ts';

/**
 * What an export bakes in. Both default on: what you see playing is what you get. Turning
 * `transitions` off is also the escape hatch when the sub-step groups make an SVG too big.
 */
export type BakeOptions = { effects?: boolean; transitions?: boolean };

const asUint8 = (pixels: Pixels): Uint8Array =>
	pixels instanceof Uint8Array ? pixels : Uint8Array.from(pixels);

/** SVG with horizontal runs merged into single rects. */
export function toSVG(pixels: Pixels, grid: number, scale = 1): string {
	const rects: string[] = [];
	for (let y = 0; y < grid; y++) {
		let x = 0;
		while (x < grid) {
			const c = pixels[y * grid + x];
			if (c === TRANSPARENT) {
				x++;
				continue;
			}
			let end = x + 1;
			while (end < grid && pixels[y * grid + end] === c) end++;
			rects.push(
				`<rect x="${x}" y="${y}" width="${end - x}" height="1" fill="${PALETTE[c]}"/>`
			);
			x = end;
		}
	}
	const px = grid * scale;
	return `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="0 0 ${grid} ${grid}" shape-rendering="crispEdges">\n${rects.join('\n')}\n</svg>`;
}

/**
 * Animated SVG: every frame stacked, cycled with CSS keyframes.
 *
 * ponytail: a frame with a transition becomes one group per sub-step, so a 32-grid scan is ~7
 * groups where a plain frame is 1. Pass `transitions: false` if that matters more than the effect
 * does; a real fix means SVG animation of the mask instead of stacked stills.
 */
export function toAnimatedSVG(
	sprites: Sprite[],
	frames: Frame[],
	grid: number,
	{ scale = 1, effects = true, transitions = true }: BakeOptions & { scale?: number } = {}
): string {
	if (!frames.length) throw new Error('animation has no frames');
	const known = new Set(sprites.map((s) => s.name));
	frames.forEach((f, i) => {
		if (!known.has(f.sprite)) throw new Error(`frame ${i} references missing sprite "${f.sprite}"`);
	});
	const total = frames.reduce((a, f) => a + f.ms, 0);
	const groups: string[] = [];
	const keyframes: string[] = [];
	let t = 0;
	let g = 0; // groups outnumber frames as soon as one of them has a transition
	frames.forEach((f, i) => {
		const n = transitions ? steps(f, grid) : 1;
		const slice = f.ms / n;
		for (let p = 0; p < n; p++, g++) {
			const pixels = compose(frames, i, sprites, grid, progress(p, n), { effects, transitions });
			const inner = toSVG(pixels, grid).replace(/^<svg[^>]*>\n?|\n?<\/svg>$/g, '');
			groups.push(`<g class="f${g}">${inner}</g>`);
			const start = (t / total) * 100;
			const end = ((t + slice) / total) * 100;
			// visible for its slice only; the -0.001 avoids two frames overlapping
			keyframes.push(
				`@keyframes f${g}{0%,${Math.max(0, start - 0.001).toFixed(3)}%{opacity:0}` +
					`${start.toFixed(3)}%,${Math.max(0, end - 0.001).toFixed(3)}%{opacity:1}` +
					`${end.toFixed(3)}%,100%{opacity:0}}` +
					`.f${g}{animation:f${g} ${total}ms steps(1,end) infinite}`
			);
			t += slice;
		}
	});
	const px = grid * scale;
	return `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="0 0 ${grid} ${grid}" shape-rendering="crispEdges">
<style>${keyframes.join('')}</style>
${groups.join('\n')}
</svg>`;
}

/** 3×5 bitmap font for digits 0–9, packed as five 3-bit rows — keeps contact-sheet labels DOM-free. */
const DIGITS = [
	[0b111, 0b101, 0b101, 0b101, 0b111], // 0
	[0b010, 0b110, 0b010, 0b010, 0b111], // 1
	[0b111, 0b001, 0b111, 0b100, 0b111], // 2
	[0b111, 0b001, 0b111, 0b001, 0b111], // 3
	[0b101, 0b101, 0b111, 0b001, 0b001], // 4
	[0b111, 0b100, 0b111, 0b001, 0b111], // 5
	[0b111, 0b100, 0b111, 0b101, 0b111], // 6
	[0b111, 0b001, 0b010, 0b010, 0b010], // 7
	[0b111, 0b101, 0b111, 0b101, 0b111], // 8
	[0b111, 0b101, 0b111, 0b001, 0b111]  // 9
];

function drawDigits(
	rgba: Uint8Array,
	width: number,
	height: number,
	text: string,
	ox: number,
	oy: number,
	r: number,
	g: number,
	b: number
) {
	let cursor = ox;
	for (const ch of text) {
		const glyph = DIGITS[ch.charCodeAt(0) - 48];
		if (glyph) {
			for (let row = 0; row < 5; row++) {
				const py = oy + row;
				if (py < 0 || py >= height) continue;
				const bits = glyph[row];
				for (let col = 0; col < 3; col++) {
					if (!(bits & (1 << (2 - col)))) continue;
					const px = cursor + col;
					if (px < 0 || px >= width) continue;
					const o = (py * width + px) * 4;
					rgba[o] = r;
					rgba[o + 1] = g;
					rgba[o + 2] = b;
					rgba[o + 3] = 255;
				}
			}
		}
		cursor += 4;
	}
}

/**
 * Raw PNG bytes of every frame of an animation, laid out in a numbered grid — the whole loop in a
 * single look, built purely in memory with no `<canvas>`.
 */
export async function toContactSheetBytes(
	sprites: Sprite[],
	frames: Frame[],
	grid: number,
	{
		cols = 4,
		scale = 2,
		gap = 4,
		effects = true,
		transitions = true
	}: BakeOptions & { cols?: number; scale?: number; gap?: number } = {}
): Promise<Uint8Array> {
	const n = frames.length;
	if (!n) throw new Error('no frames');
	const c = Math.max(1, Math.min(Math.trunc(cols), n));
	const rows = Math.ceil(n / c);
	const cell = Math.max(1, Math.round(grid * scale));
	const label = 10; // a strip under each frame, so a fault can be named by number
	const width = c * cell + (c + 1) * gap;
	const height = rows * (cell + label) + (rows + 1) * gap;
	const rgba = new Uint8Array(width * height * 4);
	// fill backdrop #1a1a1a
	for (let i = 0; i < rgba.length; i += 4) {
		rgba[i] = 0x1a;
		rgba[i + 1] = 0x1a;
		rgba[i + 2] = 0x1a;
		rgba[i + 3] = 255;
	}
	for (let i = 0; i < n; i++) {
		const ox = gap + (i % c) * (cell + gap);
		const oy = gap + Math.floor(i / c) * (cell + label + gap);
		// the last sub-step, so a frame with a transition shows finished rather than caught halfway
		const composed = compose(frames, i, sprites, grid, 1, { effects, transitions });
		const scaled = scaleIndices(composed, grid, grid, cell, cell);
		for (let y = 0; y < cell; y++) {
			for (let x = 0; x < cell; x++) {
				const p = scaled[y * cell + x];
				if (p === TRANSPARENT) continue;
				const [r, g, b] = RGB[p];
				const o = ((oy + y) * width + (ox + x)) * 4;
				rgba[o] = r;
				rgba[o + 1] = g;
				rgba[o + 2] = b;
				rgba[o + 3] = 255;
			}
		}
		drawDigits(rgba, width, height, `${i + 1}`, ox, oy + cell + 3, 0x88, 0x88, 0x88);
	}
	return encodeRGBAPNG(rgba, width, height);
}

/**
 * Every frame of an animation as one PNG data URL, laid out in a grid and numbered — the whole
 * loop in a single look.
 */
export async function toContactSheet(
	sprites: Sprite[],
	frames: Frame[],
	grid: number,
	opts: BakeOptions & { cols?: number; scale?: number; gap?: number } = {}
): Promise<string> {
	return toDataURL(await toContactSheetBytes(sprites, frames, grid, opts), 'image/png');
}

/**
 * The widest or tallest a canvas will actually draw. Past this Safari hands back a blank bitmap
 * rather than an error, so a sheet that crosses it is caught here instead of exported empty.
 */
const MAX_CANVAS = 16384;

/**
 * Where each frame lands on a spritesheet: uniform cells, in reading order, no gaps and no labels.
 * That is the layout every engine assumes, so a strip loads from nothing but a frame size.
 *
 * Pure, so the arithmetic an engine depends on is checkable without a canvas. Without `cols` the
 * frames go in one row, folded into more only when a single row would cross what a canvas draws.
 */
export function sheetLayout(
	n: number,
	grid: number,
	{ cols, scale = 1 }: { cols?: number; scale?: number } = {}
) {
	if (n < 1) throw new Error('no frames');
	// Round cell size once here so cell, width, height, and at(i) all agree on fractional scales.
	const cell = Math.max(1, Math.round(grid * scale));
	const fits = Math.max(1, Math.floor(MAX_CANVAS / cell));
	const c = Math.max(1, Math.min(Math.trunc(cols ?? Math.min(n, fits)), n));
	const rows = Math.ceil(n / c);
	const width = c * cell;
	const height = rows * cell;
	if (Math.max(width, height) > MAX_CANVAS)
		throw new Error(
			`a ${width}x${height} sheet is past the ${MAX_CANVAS}px a canvas will draw — lower scale, or pass cols to fold it into more rows`
		);
	return {
		cols: c,
		rows,
		cell,
		width,
		height,
		at: (i: number) => ({ x: (i % c) * cell, y: Math.floor(i / c) * cell })
	};
}

export type SpritesheetOptions = BakeOptions & {
	cols?: number;
	scale?: number;
	image?: string;
	normalImage?: string;
	colors?: readonly string[];
	normals?: boolean;
};

/**
 * Raw PNG bytes + frame map for one animation packed as a uniform, gapless strip on a transparent
 * background — encoded directly as an indexed PNG with no `<canvas>`.
 */
export async function toSpritesheetBytes(
	sprites: Sprite[],
	frames: Frame[],
	grid: number,
	{
		cols,
		scale = 8,
		effects = true,
		transitions = true,
		image = 'spritesheet.png',
		normalImage,
		colors = PALETTE,
		normals = false
	}: SpritesheetOptions = {}
) {
	const l = sheetLayout(frames.length, grid, { cols, scale });
	const sheet = new Uint8Array(l.width * l.height);
	const map = frames.map((f, i) => {
		const { x, y } = l.at(i);
		// the last sub-step, so a frame with a transition lands finished rather than caught halfway;
		// the remap has to happen per frame, between composing and packing: a flip moved the pixels,
		// and only now can the directions they hold be turned to match
		const composed = compose(frames, i, sprites, grid, 1, { effects, transitions });
		const src = normals ? bakeNormals(composed, f.fx) : composed;
		const scaled = scaleIndices(src, grid, grid, l.cell, l.cell);
		for (let row = 0; row < l.cell; row++)
			sheet.set(scaled.subarray(row * l.cell, (row + 1) * l.cell), (y + row) * l.width + x);
		return { index: i, sprite: f.sprite, x, y, w: l.cell, h: l.cell, ms: f.ms };
	});
	const png = await encodePNG(sheet, l.width, l.height, rgbTable(colors), TRANSPARENT);
	return {
		png,
		meta: {
			image,
			// named only when a normal sheet is actually written beside this one, so its absence is
			// the honest signal that there is nothing to light rather than a name to go guessing at.
			// Every frame rect below applies to both files unchanged — same cols, same scale.
			...(normalImage ? { normalImage } : {}),
			grid,
			scale,
			frameWidth: l.cell,
			frameHeight: l.cell,
			cols: l.cols,
			rows: l.rows,
			width: l.width,
			height: l.height,
			duration: map.reduce((a, f) => a + f.ms, 0),
			frames: map
		}
	};
}

/**
 * One animation as a packed strip data URL + frame map — the hand-off to a game engine.
 */
export async function toSpritesheet(
	sprites: Sprite[],
	frames: Frame[],
	grid: number,
	opts: SpritesheetOptions = {}
) {
	const { png, meta } = await toSpritesheetBytes(sprites, frames, grid, opts);
	return { url: toDataURL(png, 'image/png'), meta };
}

/** The `.n` sibling convention: a sprite's normal map is a sprite of the same name plus `.n`. */
export const normalColorTable = normalColors;
export const NORMAL_SUFFIX = '.n';
export const normalNameOf = (name: string) => `${name}${NORMAL_SUFFIX}`;
export const isNormalName = (name: string) => name.endsWith(NORMAL_SUFFIX);

/**
 * The frame list rewritten to drive a sprite's normal maps instead of its art.
 *
 * Three things have to happen at once, and all three are silent failures if missed:
 *
 * - **Point every frame at the `.n` sibling.** A missing one is checked here rather than left to
 *   `compose`, which returns a *blank* buffer for a frame naming a sprite that does not exist — so
 *   the cell would export transparent with nothing to say why.
 * - **Drop the colour effects.** `hue`, `invert` and a `trail`'s dimming all map a label onto some
 *   other palette entry that is not a label, which the export table cannot read back. Geometry
 *   (`flipX`, `flipY`, `rotate`, `dx`, `dy`) is kept, because it must still match the art frame.
 * - **Refuse a per-layer arrangement.** `normals_from_sprite` writes one flat layer, so a frame's
 *   `layers` — keyed by the *art* sprite's layer names — would silently apply to nothing, and even a
 *   plain `dx` parallax would put the map somewhere the art is not.
 *
 * ponytail: one normal map per sprite, so `layers` throws. Per-layer normals (one map per art layer,
 * names preserved) is the upgrade if a layered sprite ever needs lighting.
 */
export function normalFrames(sprites: Sprite[], frames: Frame[]): Frame[] {
	const have = new Set(sprites.map((s) => s.name));
	const missing = [...new Set(frames.map((f) => f.sprite))].filter(
		(n) => !have.has(normalNameOf(n))
	);
	if (missing.length)
		throw new Error(
			`no normal map for ${missing.map((n) => `"${n}"`).join(', ')} — ` +
				`run normals_from_sprite(${JSON.stringify(missing[0])}) first`
		);
	return frames.map((f, i) => {
		if (f.layers)
			throw new Error(
				`frame ${i} arranges layers, which a normal map cannot follow — ` +
					'flatten_sprite() the art, or drop the arrangement for this export'
			);
		const { hue, invert, ...geometry } = f.fx ?? {};
		// trail and transition are dropped, not carried: both blend pixels, and a blend of two
		// direction labels is not a direction
		return { sprite: normalNameOf(f.sprite), ms: f.ms, fx: geometry };
	});
}

/**
 * Bake one composed normal frame: the labels are stored values, so any flip or turn the frame
 * applied has to be re-applied to the *directions* as well as to the positions.
 */
export function bakeNormals(pixels: Uint8Array, fx: Frame['fx']): Uint8Array {
	const map = remapLabels(fx);
	const out = new Uint8Array(pixels.length);
	for (let i = 0; i < pixels.length; i++) out[i] = map[pixels[i]];
	return out;
}

/** Raw normal map PNG bytes: labels translated to true normal RGB, which is the only place that happens. */
export async function toNormalPNGBytes(
	pixels: Pixels,
	grid: number,
	scale = 1,
	flipY = false
): Promise<Uint8Array> {
	if (!Number.isInteger(scale) || scale < 1)
		throw new Error(
			`normal map scale must be a whole number, got ${scale} — ` +
				'a fractional one antialiases, inventing colours between two directions'
		);
	return toPNGBytes(pixels, grid, scale, normalColors(flipY));
}

/** A normal map as a PNG data URL: labels translated to true normal RGB, which is the only place that happens. */
export async function toNormalPNG(
	pixels: Pixels,
	grid: number,
	scale = 1,
	flipY = false
): Promise<string> {
	return toDataURL(await toNormalPNGBytes(pixels, grid, scale, flipY), 'image/png');
}

/** Raw indexed PNG bytes, canvas-free. */
export async function toPNGBytes(
	pixels: Pixels,
	grid: number,
	scale = 1,
	colors: readonly string[] = PALETTE
): Promise<Uint8Array> {
	const size = Math.max(1, Math.round(grid * scale));
	const scaled = scaleIndices(asUint8(pixels), grid, grid, size, size);
	return encodePNG(scaled, size, size, rgbTable(colors), TRANSPARENT);
}

/** Indexed PNG data URL, canvas-free. */
export async function toPNG(
	pixels: Pixels,
	grid: number,
	scale = 1,
	colors: readonly string[] = PALETTE
): Promise<string> {
	return toDataURL(await toPNGBytes(pixels, grid, scale, colors), 'image/png');
}

/** Raw ICO bytes containing PNG-compressed images (supported since Vista), canvas-free. */
export async function toICOBytes(
	pixels: Pixels,
	grid: number,
	sizes = [16, 32, 48]
): Promise<Uint8Array> {
	const src = asUint8(pixels);
	const table = rgbTable();
	const images = await Promise.all(
		sizes.map((s) => encodePNG(scaleIndices(src, grid, grid, s, s), s, s, table, TRANSPARENT))
	);
	const headerSize = 6 + 16 * images.length;
	const total = headerSize + images.reduce((a, i) => a + i.length, 0);
	const buf = new Uint8Array(total);
	const view = new DataView(buf.buffer);
	view.setUint16(0, 0, true); // reserved
	view.setUint16(2, 1, true); // type: icon
	view.setUint16(4, images.length, true);
	let offset = headerSize;
	images.forEach((img, i) => {
		const e = 6 + 16 * i;
		const dim = sizes[i] >= 256 ? 0 : sizes[i];
		buf[e] = dim; // width
		buf[e + 1] = dim; // height
		buf[e + 2] = 0; // palette count
		buf[e + 3] = 0; // reserved
		view.setUint16(e + 4, 1, true); // colour planes
		view.setUint16(e + 6, 32, true); // bits per pixel
		view.setUint32(e + 8, img.length, true);
		view.setUint32(e + 12, offset, true);
		buf.set(img, offset);
		offset += img.length;
	});
	return buf;
}

/** ICO containing PNG-compressed images (supported since Vista), canvas-free. */
export async function toICO(pixels: Pixels, grid: number, sizes = [16, 32, 48]): Promise<string> {
	return toDataURL(await toICOBytes(pixels, grid, sizes), 'image/x-icon');
}

export const safeFile = (s: string) => s.replace(/[^\w.-]+/g, '_') || 'unnamed';

/**
 * The whole set as a .zip: every sprite as PNG and SVG, each animation as one looping SVG, and
 * `set.json` carrying the raw pixel data so the set can be reconstructed exactly.
 *
 * `animations` picks which ones get a file — `false` for none, a list of names to narrow it.
 * `set.json` always carries everything: it is the reconstruct-exactly payload, not a render.
 */
export async function setArchive(
	set: SpriteSet,
	{
		scale = 8,
		effects = true,
		transitions = true,
		animations = true
	}: BakeOptions & { scale?: number; animations?: boolean | string[] } = {}
) {
	const text = new TextEncoder();
	const entries: ZipEntry[] = [
		{ name: 'set.json', data: text.encode(JSON.stringify(setPayload(set), null, 2)) }
	];
	const normalRGB = normalColors();
	for (const sprite of set.sprites) {
		// the whole layer stack composited — a picture file has no layers to carry, and no links either
		const pixels = flatten(sprite, set.grid, undefined, set.sprites);
		if (isNormalName(sprite.name)) {
			// a normal map holds direction labels, so shipping it through the ordinary path would
			// write the *label* colours — a file that opens fine and lights wrongly. It also gets no
			// .svg: nothing consumes a vector normal map.
			entries.push({
				name: `png/${safeFile(sprite.name.slice(0, -NORMAL_SUFFIX.length))}_n.png`,
				data: await toPNGBytes(pixels, set.grid, scale, normalRGB)
			});
			continue;
		}
		entries.push({
			name: `png/${safeFile(sprite.name)}.png`,
			data: await toPNGBytes(pixels, set.grid, scale)
		});
		entries.push({
			name: `svg/${safeFile(sprite.name)}.svg`,
			data: text.encode(toSVG(pixels, set.grid))
		});
	}
	const wanted = Array.isArray(animations)
		? set.animations.filter((a) => animations.includes(a.name))
		: animations
			? set.animations
			: [];
	for (const anim of wanted) {
		if (!anim.frames.length) continue;
		const file = safeFile(anim.name);
		entries.push({
			name: `${safeFile(set.name)}-${file}.svg`,
			data: text.encode(
				toAnimatedSVG(set.sprites, anim.frames, set.grid, { effects, transitions })
			)
		});
		// a set may light only some of its animations, so this is a silent skip rather than a throw —
		// but it has to be settled *before* the albedo meta is built, because that meta names its
		// sibling and an importer should not have to guess the `_n` convention
		const lightable = anim.frames.every((f) =>
			set.sprites.some((s) => s.name === normalNameOf(f.sprite))
		);
		// the packed strip an engine loads, and the map that carries the names and timing with it
		const sheet = await toSpritesheetBytes(set.sprites, anim.frames, set.grid, {
			scale,
			effects,
			transitions,
			image: `${file}.png`,
			...(lightable ? { normalImage: `${file}_n.png` } : {})
		});
		entries.push({ name: `sheet/${file}.png`, data: sheet.png });
		entries.push({
			name: `sheet/${file}.json`,
			data: text.encode(JSON.stringify(sheet.meta, null, 2))
		});
		// same cols and scale, so `sheetLayout` puts frame i in the same cell in both — which is why
		// one meta can describe the pair and every frame rect serves both files
		if (lightable) {
			const lit = await toSpritesheetBytes(
				set.sprites,
				normalFrames(set.sprites, anim.frames),
				set.grid,
				{
					cols: sheet.meta.cols,
					scale,
					effects,
					transitions: false,
					colors: normalRGB,
					normals: true,
					image: `${file}_n.png`
				}
			);
			entries.push({ name: `sheet/${file}_n.png`, data: lit.png });
		}
	}

	return {
		blob: await zip(entries),
		filename: `${safeFile(set.name)}.zip`,
		files: entries.map((e) => e.name)
	};
}

/**
 * A self-contained page that lights a sprite — or a whole animation — with its normal map, cursor as
 * the light.
 */
export function toLitHTML(
	albedo: string,
	normal: string,
	{
		frames,
		cell,
		title = 'sprite',
		file = 'sprite',
		zoom = 12
	}: {
		frames: { x: number; y: number; ms: number }[];
		cell: number;
		title?: string;
		file?: string;
		zoom?: number;
	}
): string {
	if (!frames.length) throw new Error('a lit preview needs at least one frame');
	const sheet = frames.length > 1;
	const stem = sheet ? `${file}-sheet` : file;
	const dims = sheet ? `${cell * frames.length}x${cell}, ${frames.length} frames` : `${cell}x${cell}`;
	return `<!doctype html>
<meta charset="utf-8"><title>${title} — lit</title>
<style>
 :root { color-scheme: dark }
 body { margin:0; min-height:100vh; display:grid; place-items:center; gap:1.25rem; padding:2rem;
        background:#141414; color:#777; font:13px/1.6 ui-sans-serif,system-ui,sans-serif }
 canvas { image-rendering:pixelated; width:min(${cell * zoom}px, 80vw); aspect-ratio:1;
          background:#0e0e0e; border-radius:8px; cursor:crosshair; touch-action:none }
 .bar { display:flex; gap:1rem; align-items:center; flex-wrap:wrap; justify-content:center }
 button, a.dl { font:inherit; color:#7cf; background:#1e1e1e; border:1px solid #333;
          border-radius:5px; padding:.3rem .8rem; cursor:pointer; text-decoration:none }
 a.dl:hover { background:#262626 }
 .size { color:#555 }
 b { color:#7cf; font-weight:600; font-variant-numeric:tabular-nums }
</style>
<canvas id=c width=${cell} height=${cell}></canvas>
<div class=bar>
  <span>move the pointer to move the light</span>
  <b id=r>&nbsp;</b>
  ${sheet ? '<button id=p>pause</button>' : ''}
</div>
<div class=bar>
  <a class=dl id=da download="${stem}.png">save sprite</a>
  <a class=dl id=dn download="${stem}_n.png">save normal map</a>
  <span class=size>${dims}, as authored</span>
</div>
<script>
const F=${JSON.stringify(frames)}, C=${cell};
const A=new Image(), N=new Image(); let ready=0;
const c=document.getElementById('c'), x=c.getContext('2d'), r=document.getElementById('r');
let lx=-0.6, ly=0.5, lz=0.6, k=0, playing=true;
function go(){
  const g=(img)=>{ const t=document.createElement('canvas'); t.width=img.width; t.height=img.height;
                   t.getContext('2d').drawImage(img,0,0);
                   return t.getContext('2d').getImageData(0,0,img.width,img.height); };
  const a=g(A), n=g(N), out=x.createImageData(C,C);
  function draw(){
    const f=F[k], m=Math.hypot(lx,ly,lz)||1, dx=lx/m, dy=ly/m, dz=lz/m;
    for(let y=0;y<C;y++) for(let px=0;px<C;px++){
      const si=((f.y+y)*a.width+(f.x+px))*4, di=(y*C+px)*4;
      const al=a.data[si+3];
      if(!al){ out.data[di+3]=0; continue }
      // n = 2*rgb - 1, green is +Y up (OpenGL) — the same convention the PNG was written in
      const nx=n.data[si]/127.5-1, ny=n.data[si+1]/127.5-1, nz=n.data[si+2]/127.5-1;
      const d=Math.max(0, nx*dx+ny*dy+nz*dz);
      const l=0.28+0.95*d;                        // a little ambient so unlit faces are not black
      out.data[di]=Math.min(255,a.data[si]*l);
      out.data[di+1]=Math.min(255,a.data[si+1]*l);
      out.data[di+2]=Math.min(255,a.data[si+2]*l);
      out.data[di+3]=al;
    }
    x.putImageData(out,0,0);
    r.textContent='light '+dx.toFixed(2)+', '+dy.toFixed(2)+', '+dz.toFixed(2);
  }
  addEventListener('pointermove',e=>{
    const b=c.getBoundingClientRect();
    lx=((e.clientX-b.left)/b.width)*2-1;
    ly=1-((e.clientY-b.top)/b.height)*2;         // page y is down, the normals are y up
    draw();
  });
  const btn=document.getElementById('p');
  if(btn) btn.onclick=()=>{ playing=!playing; btn.textContent=playing?'pause':'play'; if(playing)tick(); };
  function tick(){ if(F.length<2||!playing) return;
    setTimeout(()=>{ k=(k+1)%F.length; draw(); tick(); }, F[k].ms); }
  document.getElementById('da').href=A.src;
  document.getElementById('dn').href=N.src;
  draw(); tick();
}
A.onload=N.onload=()=>{ if(++ready===2) go() };
A.src=${JSON.stringify(albedo)}; N.src=${JSON.stringify(normal)};
</script>`;
}

/**
 * One animation as an **animated PNG** — the compact counterpart to `toAnimatedSVG`.
 */
export async function toAPNG(
	sprites: Sprite[],
	frames: Frame[],
	grid: number,
	{ scale = 8, effects = true, transitions = true }: BakeOptions & { scale?: number } = {}
): Promise<{ png: Uint8Array; frames: number; size: number }> {
	if (!frames.length) throw new Error('animation has no frames');
	const known = new Set(sprites.map((s) => s.name));
	frames.forEach((f, i) => {
		if (!known.has(f.sprite)) throw new Error(`frame ${i} references missing sprite "${f.sprite}"`);
	});
	const step = Math.max(1, Math.trunc(scale));
	const out: APNGFrame[] = [];
	frames.forEach((f, i) => {
		const n = transitions ? steps(f, grid) : 1;
		for (let p = 0; p < n; p++)
			out.push({
				indices: upscaleIndices(
					compose(frames, i, sprites, grid, progress(p, n), { effects, transitions }),
					grid,
					grid,
					step
				),
				ms: f.ms / n
			});
	});
	const size = grid * step;
	return { png: await encodeAPNG(out, size, size, rgbTable(), TRANSPARENT), frames: out.length, size };
}

/** Encode raw bytes as base64 in 32 KB chunks — avoids O(N) string concat and call-stack limits. */
export function toBase64(data: Uint8Array): string {
	const CHUNK = 0x8000;
	const parts: string[] = [];
	for (let i = 0; i < data.length; i += CHUNK) {
		parts.push(String.fromCharCode(...data.subarray(i, i + CHUNK)));
	}
	return btoa(parts.join(''));
}

/** Bytes as a `data:` URL — works identically in browsers and Node. */
export function toDataURL(data: Uint8Array, mime: string) {
	return `data:${mime};base64,${toBase64(data)}`;
}
