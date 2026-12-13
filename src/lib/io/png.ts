// Pure-JS PNG codec shared by still PNGs, spritesheets, contact sheets, ICOs, APNGs, and headless
// image import. Built on Web Streams (`CompressionStream`/`DecompressionStream('deflate')`) and
// zip.ts's CRC-32 so it runs identically in browsers and Node with zero dependencies and no <canvas>.
import { PALETTE, parseHex, RGB } from '../core/palette.ts';
import { crc32 } from './zip.ts';

export const PNG_SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

const encoder = new TextEncoder();

/** One PNG chunk: length, 4-byte ASCII type, payload, and CRC-32 over type + payload. */
export function chunk(type: string, data: Uint8Array): Uint8Array {
	const out = new Uint8Array(12 + data.length);
	const view = new DataView(out.buffer);
	view.setUint32(0, data.length);
	out.set(encoder.encode(type), 4);
	out.set(data, 8);
	view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
	return out;
}

export const bytes = (...values: number[]) => Uint8Array.from(values);

export const u32 = (n: number) => {
	const out = new Uint8Array(4);
	new DataView(out.buffer).setUint32(0, n);
	return out;
};

export const join = (parts: Uint8Array[]) => {
	const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
	let at = 0;
	for (const p of parts) (out.set(p, at), (at += p.length));
	return out;
};

/** zlib-wrapped deflate, which is exactly what an `IDAT` payload is. */
export async function deflate(data: Uint8Array): Promise<Uint8Array> {
	const stream = new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream('deflate'));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Inverse of `deflate`: zlib-wrapped inflate for decoding PNG `IDAT` payloads. */
export async function inflate(data: Uint8Array): Promise<Uint8Array> {
	const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate'));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Palette indices as PNG scanlines: every row gets a leading filter byte (0 = None).
 *
 * ponytail: filter 0 (None) on every row. Filter 2 (Up) would emit literal zeros for the duplicate
 * rows an upscale produces, but deflate already back-references them from well inside its window —
 * measure before writing the five-filter search a real encoder does.
 */
export function scanlines(indices: Uint8Array, width: number, height: number): Uint8Array {
	const out = new Uint8Array(height * (width + 1));
	for (let y = 0; y < height; y++) {
		out[y * (width + 1)] = 0;
		out.set(indices.subarray(y * width, (y + 1) * width), y * (width + 1) + 1);
	}
	return out;
}

/** RGBA pixels (4 bytes/pixel) as PNG scanlines with filter byte 0. */
function rgbaScanlines(rgba: Uint8Array | Uint8ClampedArray, width: number, height: number): Uint8Array {
	const stride = width * 4;
	const out = new Uint8Array(height * (stride + 1));
	for (let y = 0; y < height; y++) {
		out[y * (stride + 1)] = 0;
		out.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
	}
	return out;
}

/** Each index repeated `scale` times across and down — nearest-neighbour, the only honest upscale. */
export function upscaleIndices(indices: Uint8Array, width: number, height: number, scale: number): Uint8Array {
	if (scale === 1) return indices;
	const w = width * scale;
	const out = new Uint8Array(w * height * scale);
	for (let y = 0; y < height; y++) {
		const row = new Uint8Array(w);
		for (let x = 0; x < width; x++) row.fill(indices[y * width + x], x * scale, x * scale + scale);
		for (let k = 0; k < scale; k++) out.set(row, (y * scale + k) * w);
	}
	return out;
}

/** Nearest-neighbour resize to arbitrary target dimensions — handles ICO sizes and non-integer scales. */
export function scaleIndices(
	indices: Uint8Array,
	srcW: number,
	srcH: number,
	destW: number,
	destH: number
): Uint8Array {
	if (srcW === destW && srcH === destH) return indices;
	if (destW % srcW === 0 && destH % srcH === 0 && destW / srcW === destH / srcH)
		return upscaleIndices(indices, srcW, srcH, destW / srcW);
	const out = new Uint8Array(destW * destH);
	for (let y = 0; y < destH; y++) {
		const sy = Math.floor((y * srcH) / destH);
		for (let x = 0; x < destW; x++) {
			const sx = Math.floor((x * srcW) / destW);
			out[y * destW + x] = indices[sy * srcW + sx];
		}
	}
	return out;
}

/** Cached 768-byte PLTE table for the default 256-colour palette. */
const DEFAULT_PLTE = /* @__PURE__ */ (() => {
	const table = new Uint8Array(768);
	RGB.forEach(([r, g, b], i) => table.set([r, g, b], i * 3));
	return table;
})();

/** Build a 768-byte PNG `PLTE` buffer from a 256-entry colour table (defaults to `PALETTE`). */
export function rgbTable(colors?: readonly string[]): Uint8Array {
	if (!colors || colors === PALETTE) return DEFAULT_PLTE;
	const table = new Uint8Array(768);
	for (let i = 0; i < Math.min(256, colors.length); i++) {
		const rgb = parseHex(colors[i] ?? '');
		if (rgb) table.set(rgb, i * 3);
	}
	return table;
}

/**
 * Encode a palette-indexed 8-bit still PNG (`IHDR` color type 3 + `PLTE` + `tRNS` + `IDAT` + `IEND`).
 * `palette` is 768 bytes (256 × RGB); `transparent` is the single index that is a hole.
 */
export async function encodePNG(
	indices: Uint8Array,
	width: number,
	height: number,
	palette: Uint8Array = DEFAULT_PLTE,
	transparent = 0
): Promise<Uint8Array> {
	if (width < 1 || height < 1) throw new Error(`PNG dimensions must be positive, got ${width}x${height}`);
	if (palette.length !== 768) throw new Error(`palette must be 768 bytes (256 x RGB), got ${palette.length}`);
	if (indices.length !== width * height)
		throw new Error(`expected ${width * height} pixels for ${width}x${height} PNG, got ${indices.length}`);

	// tRNS carries one alpha byte per palette index up through `transparent`; index `transparent`
	// is 0 (fully transparent) and any earlier indices stay 255 (opaque).
	const trns = new Uint8Array(transparent + 1).fill(255);
	trns[transparent] = 0;

	return join([
		PNG_SIGNATURE,
		// bit depth 8, colour type 3 (palette), no interlace
		chunk('IHDR', join([u32(width), u32(height), bytes(8, 3, 0, 0, 0)])),
		chunk('PLTE', palette),
		chunk('tRNS', trns),
		chunk('IDAT', await deflate(scanlines(indices, width, height))),
		chunk('IEND', new Uint8Array(0))
	]);
}

/** Encode an 8-bit RGBA still PNG (`IHDR` color type 6 + `IDAT` + `IEND`). */
export async function encodeRGBAPNG(
	rgba: Uint8Array | Uint8ClampedArray,
	width: number,
	height: number
): Promise<Uint8Array> {
	if (width < 1 || height < 1) throw new Error(`PNG dimensions must be positive, got ${width}x${height}`);
	if (rgba.length !== width * height * 4)
		throw new Error(`expected ${width * height * 4} RGBA bytes for ${width}x${height} PNG, got ${rgba.length}`);

	return join([
		PNG_SIGNATURE,
		// bit depth 8, colour type 6 (RGBA), no interlace
		chunk('IHDR', join([u32(width), u32(height), bytes(8, 6, 0, 0, 0)])),
		chunk('IDAT', await deflate(rgbaScanlines(rgba, width, height))),
		chunk('IEND', new Uint8Array(0))
	]);
}

function paeth(a: number, b: number, c: number): number {
	const p = a + b - c;
	const pa = Math.abs(p - a);
	const pb = Math.abs(p - b);
	const pc = Math.abs(p - c);
	return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/**
 * Decode an 8-bit non-interlaced PNG (grayscale, RGB, palette-indexed, grayscale+alpha, or RGBA)
 * into raw RGBA bytes. Pure JS on Web Streams — runs identically in Node and browsers.
 */
export async function decodePNG(
	buf: Uint8Array
): Promise<{ width: number; height: number; data: Uint8ClampedArray }> {
	if (buf.length < 33) throw new Error('not a PNG (file too short)');
	for (let i = 0; i < 8; i++)
		if (buf[i] !== PNG_SIGNATURE[i]) throw new Error('not a PNG (bad signature)');

	const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
	let off = 8;
	let width = 0;
	let height = 0;
	let depth = 0;
	let color = -1;
	let interlace = 0;
	let plte: Uint8Array | null = null;
	let trns: Uint8Array | null = null;
	const idat: Uint8Array[] = [];

	while (off + 12 <= buf.length) {
		const len = view.getUint32(off);
		if (off + 12 + len > buf.length) throw new Error('truncated PNG chunk');
		const type = String.fromCharCode(buf[off + 4], buf[off + 5], buf[off + 6], buf[off + 7]);
		const data = buf.subarray(off + 8, off + 8 + len);
		if (type === 'IHDR') {
			if (len < 13) throw new Error('damaged PNG IHDR chunk');
			const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
			width = dv.getUint32(0);
			height = dv.getUint32(4);
			depth = data[8];
			color = data[9];
			interlace = data[12];
		} else if (type === 'PLTE') {
			plte = data;
		} else if (type === 'tRNS') {
			trns = data;
		} else if (type === 'IDAT') {
			idat.push(data);
		} else if (type === 'IEND') {
			break;
		}
		off += 12 + len;
	}

	if (!width || !height || !idat.length) throw new Error('damaged PNG (missing IHDR or IDAT)');
	if (depth !== 8 || interlace !== 0)
		throw new Error(`unsupported PNG: bit depth ${depth}, interlace ${interlace} (expected 8-bit non-interlaced)`);

	const bpp = color === 6 ? 4 : color === 2 ? 3 : color === 4 ? 2 : color === 3 || color === 0 ? 1 : 0;
	if (!bpp) throw new Error(`unsupported PNG colour type ${color}`);
	if (color === 3 && !plte) throw new Error('indexed PNG is missing its PLTE chunk');

	let raw: Uint8Array;
	try {
		raw = await inflate(join(idat));
	} catch {
		throw new Error('corrupt PNG image data (deflate stream failed to decompress)');
	}

	const stride = width * bpp;
	if (raw.length < height * (stride + 1)) throw new Error('truncated PNG scanlines');

	const out = new Uint8ClampedArray(width * height * 4);
	const prev = new Uint8Array(stride);
	const cur = new Uint8Array(stride);
	let at = 0;

	// Optional single-colour transparency key for grayscale (type 0) or RGB (type 2)
	const grayKey = color === 0 && trns && trns.length >= 2 ? trns[1] : -1;
	const rgbKey =
		color === 2 && trns && trns.length >= 6 ? [trns[1], trns[3], trns[5]] : null;

	for (let y = 0; y < height; y++) {
		const filter = raw[at++];
		for (let x = 0; x < stride; x++) {
			const a = x >= bpp ? cur[x - bpp] : 0;
			const b = prev[x];
			const c = x >= bpp ? prev[x - bpp] : 0;
			let v = raw[at++];
			if (filter === 1) v += a;
			else if (filter === 2) v += b;
			else if (filter === 3) v += (a + b) >> 1;
			else if (filter === 4) v += paeth(a, b, c);
			else if (filter !== 0) throw new Error(`unknown PNG scanline filter ${filter}`);
			cur[x] = v & 0xff;
		}
		for (let x = 0; x < width; x++) {
			const o = (y * width + x) * 4;
			const s = x * bpp;
			if (color === 3) {
				const p = cur[s];
				const pi = p * 3;
				out[o] = pi + 2 < plte!.length ? plte![pi] : 0;
				out[o + 1] = pi + 2 < plte!.length ? plte![pi + 1] : 0;
				out[o + 2] = pi + 2 < plte!.length ? plte![pi + 2] : 0;
				out[o + 3] = trns && p < trns.length ? trns[p] : 255;
			} else if (color === 0) {
				const v = cur[s];
				out[o] = v;
				out[o + 1] = v;
				out[o + 2] = v;
				out[o + 3] = v === grayKey ? 0 : 255;
			} else if (color === 4) {
				const v = cur[s];
				out[o] = v;
				out[o + 1] = v;
				out[o + 2] = v;
				out[o + 3] = cur[s + 1];
			} else {
				const r = cur[s];
				const g = cur[s + 1];
				const b = cur[s + 2];
				out[o] = r;
				out[o + 1] = g;
				out[o + 2] = b;
				out[o + 3] =
					bpp === 4
						? cur[s + 3]
						: rgbKey && r === rgbKey[0] && g === rgbKey[1] && b === rgbKey[2]
							? 0
							: 255;
			}
		}
		prev.set(cur);
	}
	return { width, height, data: out };
}
