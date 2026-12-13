// Turning a photo or PNG into a sprite: decode, optionally trim dead borders, then alpha-weighted
// box-average each grid cell and snap it to the palette.
//
// DOM-free: decoding is injectable (browser.ts provides `decodeImageBrowser` for JPEG/WebP/GIF/SVG,
// and headless callers default to png.ts's pure-JS `decodePNG` for PNG bytes, Blobs, and data URLs).
import { nearestIndex, parseHex, TRANSPARENT } from '../core/palette.ts';
import { decodePNG } from './png.ts';

export type Fit = 'contain' | 'cover' | 'stretch';
export type Rect = { x: number; y: number; w: number; h: number };

export type ImportOptions = {
	/** 'contain' keeps the whole image (transparent padding), 'cover' centre-crops, 'stretch' distorts. */
	fit?: Fit;
	/** Cells averaging below this alpha (0-255) become transparent. */
	alpha?: number;
	/** Crop away a transparent or uniform-colour border before fitting. */
	trim?: boolean;
	/**
	 * Import only this region of the source, in the source image's own pixels. Takes the place of
	 * `trim`: a region you chose by hand is not one an auto-trim should shrink further.
	 */
	crop?: Rect;
	/**
	 * Knock this colour out of the source: '#rrggbb' (or '#rgb'). Source pixels within `tolerance`
	 * of it are dropped before the averaging, so a photo or a JPEG sheet on a flat background comes
	 * in cut out rather than sitting on an opaque slab.
	 */
	transparent?: string;
	/** How far off `transparent` a channel may be and still count as background. */
	tolerance?: number;
	/** Pre-quantize punch-up; 0 is untouched. Small grids plus a coarse palette look flat without it. */
	contrast?: number;
	/** 1 is untouched, 0 is greyscale. */
	saturation?: number;
	/**
	 * The source is already pixel art at this palette — a sprite on its way back from `export_png`.
	 * Turns off the photo treatment (trim, contrast, saturation) so the art comes back as drawn.
	 */
	pixel?: boolean;
};

/** Options with every default filled in. `pixel` is spent during that, so it does not survive. */
export type Settings = Required<Omit<ImportOptions, 'pixel' | 'crop' | 'transparent'>> & {
	crop: Rect | null;
	/** Resolved to raw RGB by `normalise`, so the sampling loop compares numbers. */
	transparent: [number, number, number] | null;
};

export type ImageSource =
	| Uint8Array
	| Blob
	| string
	| ImageBitmap
	| HTMLImageElement
	| HTMLCanvasElement;

export type DecodedImage = {
	data: Uint8ClampedArray;
	width: number;
	height: number;
	/** Ratio between decoded dimensions and the original source (e.g. when capped to MAX_SIDE). */
	sourceScale?: number;
};

export type ImageDecoder = (source: ImageSource) => Promise<DecodedImage>;

const DEFAULTS = {
	fit: 'contain' as Fit,
	alpha: 128,
	trim: true,
	contrast: 0.15,
	saturation: 1.2,
	crop: null as Rect | null,
	transparent: null as [number, number, number] | null,
	// enough for the ringing JPEG puts around an edge, tight enough to leave real highlights alone
	tolerance: 12
};

const FITS: Fit[] = ['contain', 'cover', 'stretch'];

/**
 * What `pixel: true` means. The three have to move together: contrast and saturation shift 125 of
 * the 255 palette entries onto a neighbour, and trim crops and re-centres art whose transparent
 * margin was the composition. Any one of them left on quietly damages a sprite that was already
 * exactly right, which is why this is one flag and not three things to remember.
 */
const PIXEL = { trim: false, contrast: 0, saturation: 1 };

const range = (name: string, v: unknown, lo: number, hi: number) => {
	if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi)
		throw new Error(`${name} must be a number between ${lo} and ${hi}, got ${JSON.stringify(v)}`);
};

/**
 * Merge over the defaults, then refuse anything that would quantise to garbage. A plain spread is
 * not enough: an explicit `undefined` overwrites a default rather than falling back to it, and a
 * non-number reaches `adjust` as NaN, which snaps to black for every cell — a silent black sprite
 * is the worst possible answer. An unknown `fit` is the same failure quieter, falling through
 * `layout` to 'contain'.
 */
export function normalise({ pixel, ...options }: ImportOptions): Settings {
	const opts = { ...DEFAULTS, ...(pixel ? PIXEL : null) };
	for (const [k, v] of Object.entries(options))
		if (v !== undefined) (opts as Record<string, unknown>)[k] = v;
	if (!FITS.includes(opts.fit)) throw new Error(`bad fit ${JSON.stringify(opts.fit)} — use ${FITS.join(', ')}`);
	range('alpha', opts.alpha, 0, 255);
	range('contrast', opts.contrast, -1, 1);
	range('saturation', opts.saturation, 0, 4);
	if (opts.crop && !(opts.crop.w > 0 && opts.crop.h > 0))
		throw new Error(`crop needs a positive w and h, got ${JSON.stringify(opts.crop)}`);
	range('tolerance', opts.tolerance, 0, 255);
	if (opts.transparent !== null) {
		const rgb = parseHex(String(opts.transparent));
		if (!rgb)
			throw new Error(`bad transparent colour ${JSON.stringify(opts.transparent)} — use '#rrggbb'`);
		opts.transparent = rgb;
	}
	opts.trim = !!opts.trim;
	return opts;
}

/** Cap the intermediate buffer: a 6000x4000 photo would otherwise be a 96MB ImageData. */
export const MAX_SIDE = 1024;
/** How far a pixel must differ from the corner colour to count as content when trimming. */
const BORDER_TOLERANCE = 24;

const clamp8 = (v: number) => (v < 0 ? 0 : v > 255 ? 255 : v);

/**
 * A source pixel's alpha, or 0 when it is the knocked-out colour. Per channel rather than summed:
 * JPEG moves the three independently, so a cube around the colour catches the ringing that an
 * equivalent sum would either miss or over-reach on.
 */
export function knockout(
	data: Uint8ClampedArray,
	o: number,
	rgb: [number, number, number] | null,
	tolerance: number
): number {
	if (!rgb) return data[o + 3];
	return Math.abs(data[o] - rgb[0]) <= tolerance &&
		Math.abs(data[o + 1] - rgb[1]) <= tolerance &&
		Math.abs(data[o + 2] - rgb[2]) <= tolerance
		? 0
		: data[o + 3];
}

/** Saturation then contrast, both around the midpoint. */
export function adjust(
	r: number,
	g: number,
	b: number,
	contrast: number,
	saturation: number
): [number, number, number] {
	if (saturation !== 1) {
		const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
		r = l + (r - l) * saturation;
		g = l + (g - l) * saturation;
		b = l + (b - l) * saturation;
	}
	if (contrast !== 0) {
		const k = 1 + contrast;
		r = (r - 128) * k + 128;
		g = (g - 128) * k + 128;
		b = (b - 128) * k + 128;
	}
	return [clamp8(r), clamp8(g), clamp8(b)];
}

/**
 * Bounding box of the actual content. Images with transparency are trimmed on alpha; fully opaque
 * ones (a JPEG logo on white, say) are trimmed against the top-left pixel's colour.
 * Falls back to the full frame when everything looks like border.
 */
export function contentBounds(
	data: Uint8ClampedArray,
	w: number,
	h: number,
	alphaMin: number
): Rect {
	const full = { x: 0, y: 0, w, h };
	if (w <= 0 || h <= 0) return full;

	let translucent = false;
	for (let i = 3; i < data.length; i += 4) {
		if (data[i] < 250) {
			translucent = true;
			break;
		}
	}
	const [br, bg, bb] = [data[0], data[1], data[2]];
	const isContent = (o: number) =>
		translucent
			? data[o + 3] >= alphaMin
			: Math.abs(data[o] - br) + Math.abs(data[o + 1] - bg) + Math.abs(data[o + 2] - bb) >
				BORDER_TOLERANCE;

	let x0 = w;
	let y0 = h;
	let x1 = -1;
	let y1 = -1;
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			if (!isContent((y * w + x) * 4)) continue;
			if (x < x0) x0 = x;
			if (x > x1) x1 = x;
			if (y < y0) y0 = y;
			if (y > y1) y1 = y;
		}
	}
	return x1 < x0 ? full : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

/** Which part of the source maps onto which part of the grid, for a given fit. */
export function layout(fit: Fit, src: Rect, grid: number): { src: Rect; dest: Rect } {
	const whole = { x: 0, y: 0, w: grid, h: grid };
	if (fit === 'stretch') return { src, dest: whole };
	if (fit === 'cover') {
		const side = Math.min(src.w, src.h);
		return {
			src: {
				x: src.x + Math.floor((src.w - side) / 2),
				y: src.y + Math.floor((src.h - side) / 2),
				w: side,
				h: side
			},
			dest: whole
		};
	}
	const scale = grid / Math.max(src.w, src.h);
	const w = Math.max(1, Math.min(grid, Math.round(src.w * scale)));
	const h = Math.max(1, Math.min(grid, Math.round(src.h * scale)));
	return { src, dest: { x: Math.floor((grid - w) / 2), y: Math.floor((grid - h) / 2), w, h } };
}

/**
 * Alpha-weighted box average of `src` into the `dest` region of a grid-sized index array.
 */
export function sampleInto(
	data: Uint8ClampedArray,
	srcW: number,
	srcH: number,
	src: Rect,
	out: number[],
	grid: number,
	dest: Rect,
	opts: Omit<Settings, 'fit' | 'trim' | 'crop'>,
	swatches?: readonly number[] | null
) {
	for (let cy = 0; cy < dest.h; cy++) {
		const fy0 = src.y + (cy * src.h) / dest.h;
		const fy1 = src.y + ((cy + 1) * src.h) / dest.h;
		const py0 = Math.max(0, Math.min(srcH - 1, Math.floor(fy0)));
		const py1 = Math.min(srcH, Math.max(py0 + 1, Math.ceil(fy1)));

		for (let cx = 0; cx < dest.w; cx++) {
			const fx0 = src.x + (cx * src.w) / dest.w;
			const fx1 = src.x + ((cx + 1) * src.w) / dest.w;
			const px0 = Math.max(0, Math.min(srcW - 1, Math.floor(fx0)));
			const px1 = Math.min(srcW, Math.max(px0 + 1, Math.ceil(fx1)));

			let r = 0;
			let g = 0;
			let b = 0;
			let weight = 0;
			let alpha = 0;
			let n = 0;
			for (let py = py0; py < py1; py++) {
				for (let px = px0; px < px1; px++) {
					const o = (py * srcW + px) * 4;
					const a = knockout(data, o, opts.transparent, opts.tolerance);
					r += data[o] * a;
					g += data[o + 1] * a;
					b += data[o + 2] * a;
					weight += a;
					alpha += a;
					n++;
				}
			}
			const i = (dest.y + cy) * grid + (dest.x + cx);
			if (!n || alpha / n < opts.alpha || weight === 0) {
				out[i] = TRANSPARENT;
				continue;
			}
			const [ar, ag, ab] = adjust(
				r / weight,
				g / weight,
				b / weight,
				opts.contrast,
				opts.saturation
			);
			out[i] = nearestIndex(ar, ag, ab, swatches);
		}
	}
}

/**
 * A caller's crop is in the source image's own pixels; the buffer it will be read from may have
 * been reduced to MAX_SIDE, so it has to travel by the same scale. Clamped to the image rather
 * than refused, so a rectangle drawn slightly over an edge still imports.
 */
export function cropRect({ x, y, w, h }: Rect, scale: number, maxW: number, maxH: number): Rect {
	const px = (v: number, max: number) => Math.max(0, Math.min(max, Math.round(v * scale)));
	const x0 = px(x, maxW);
	const y0 = px(y, maxH);
	const x1 = Math.max(x0, px(x + w, maxW));
	const y1 = Math.max(y0, px(y + h, maxH));
	if (x1 === x0 || y1 === y0)
		throw new Error(`crop ${JSON.stringify({ x, y, w, h })} lies outside the ${maxW}x${maxH} image`);
	return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** Pure RGBA-to-palette-grid pipeline shared by browser and headless decoders. */
export function pixelsFromRGBA(
	data: Uint8ClampedArray,
	width: number,
	height: number,
	grid: number,
	options: ImportOptions = {},
	{ swatches, sourceScale = 1 }: { swatches?: readonly number[] | null; sourceScale?: number } = {}
): number[] {
	const opts = normalise(options);
	const bounds = opts.crop
		? cropRect(opts.crop, sourceScale, width, height)
		: opts.trim
			? contentBounds(data, width, height, opts.alpha)
			: { x: 0, y: 0, w: width, h: height };
	const { src, dest } = layout(opts.fit, bounds, grid);
	const out = new Array<number>(grid * grid).fill(TRANSPARENT);
	sampleInto(data, width, height, src, out, grid, dest, opts, swatches);
	return out;
}

/**
 * Default headless decoder: decodes PNG `Uint8Array`, `Blob`, or `data:image/png;base64,...` URLs
 * purely in JS via `decodePNG` — no `<canvas>` or `createImageBitmap` required.
 */
export async function decodePNGSource(source: ImageSource): Promise<DecodedImage> {
	if (source instanceof Uint8Array) return decodePNG(source);
	if (source instanceof Blob) return decodePNG(new Uint8Array(await source.arrayBuffer()));
	if (typeof source === 'string' && source.startsWith('data:')) {
		const comma = source.indexOf(',');
		if (comma < 0)
			throw new Error(
				'that data URL could not be read — the base64 is most likely truncated or corrupted in transit'
			);
		let raw: Uint8Array;
		try {
			const bin = atob(source.slice(comma + 1));
			raw = Uint8Array.from(bin, (c) => c.charCodeAt(0));
		} catch {
			throw new Error(
				'that data URL could not be decoded — the base64 is most likely truncated or corrupted in transit'
			);
		}
		return decodePNG(raw);
	}
	throw new Error(
		'headless image import supports PNG Uint8Array, Blob, or data:image/png URL — pass a browser decoder for other formats'
	);
}

/** Decode an image and reduce it to one palette index per grid cell. */
export async function imageToPixels(
	source: ImageSource,
	grid: number,
	options: ImportOptions = {},
	{ decode, swatches }: { decode?: ImageDecoder; swatches?: readonly number[] | null } = {}
): Promise<number[]> {
	// validate before decoding, so a bad option fails instantly instead of after a fetch/decode
	normalise(options);
	const decoded = await (decode ?? decodePNGSource)(source);
	return pixelsFromRGBA(decoded.data, decoded.width, decoded.height, grid, options, {
		swatches,
		sourceScale: decoded.sourceScale ?? 1
	});
}
