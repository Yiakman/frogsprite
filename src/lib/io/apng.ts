// An APNG writer, in the shape zip.ts already established: bytes in, bytes out, no DOM, so
// `node --test` runs all of it.
//
// APNG rather than GIF, and the reason is not taste. A PNG chunk wants zlib-wrapped deflate, which
// `CompressionStream('deflate')` emits directly (`78 9c` — GIF's LZW has no platform equivalent and
// would be a hand-written coder); its CRC-32 is the one zip.ts already carries; and our 256-entry
// palette with index 0 transparent *is* a `PLTE` plus a one-byte `tRNS`, so nothing is quantised.
// Frame delays are a fraction, `delay_num / delay_den`, so a denominator of 1000 states the
// animation's own milliseconds exactly rather than rounding to GIF's centiseconds.
import { bytes, chunk, deflate, join, PNG_SIGNATURE, scanlines, u32, upscaleIndices } from './png.ts';

export { upscaleIndices };

/** Milliseconds, said exactly: every frame delay is `ms / 1000`. */
const DELAY_DEN = 1000;
/** Each frame replaces what is under it rather than compositing over it — see `fcTL` below. */
const DISPOSE_NONE = 0;
const BLEND_SOURCE = 0;

export type APNGFrame = { indices: Uint8Array; ms: number };

/**
 * An animated PNG of `frames`, every one a full picture of the whole canvas.
 *
 * `palette` is 768 bytes, RGB per entry; `transparent` is the single index that is a hole. Full
 * frames rather than the differenced sub-rectangles APNG also allows: for a scene where the camera
 * moves, almost every pixel changes anyway, and a diff would be a bounding box and a dispose policy
 * for a saving deflate mostly finds by itself.
 *
 * `BLEND_SOURCE` is load-bearing. Under `OVER`, a transparent pixel leaves the previous frame
 * showing through, so a sprite that moves would smear a trail of its old self across the animation —
 * every frame here replaces the canvas outright.
 */
export async function encodeAPNG(
	frames: APNGFrame[],
	width: number,
	height: number,
	palette: Uint8Array,
	transparent = 0
): Promise<Uint8Array> {
	if (!frames.length) throw new Error('an APNG needs at least one frame');
	if (palette.length !== 768) throw new Error(`palette must be 768 bytes (256 x RGB), got ${palette.length}`);
	for (const [i, f] of frames.entries())
		if (f.indices.length !== width * height)
			throw new Error(
				`frame ${i} has ${f.indices.length} pixels, but the canvas is ${width}x${height} (${width * height})`
			);

	const trns = new Uint8Array(transparent + 1).fill(255);
	trns[transparent] = 0;

	const head = join([
		PNG_SIGNATURE,
		// bit depth 8, colour type 3 (palette), no interlace
		chunk('IHDR', join([u32(width), u32(height), bytes(8, 3, 0, 0, 0)])),
		chunk('PLTE', palette),
		// one alpha byte, for the one index that is a hole: every other entry stays opaque
		chunk('tRNS', trns),
		// num_frames, then num_plays: 0 plays forever
		chunk('acTL', join([u32(frames.length), u32(0)]))
	]);

	// The sequence number counts fcTL *and* fdAT chunks, in the order they are written, and a decoder
	// rejects a gap — which is why it is one counter here rather than a per-kind index.
	let sequence = 0;
	const control = (ms: number) =>
		chunk(
			'fcTL',
			join([
				u32(sequence++),
				u32(width),
				u32(height),
				u32(0), // x_offset
				u32(0), // y_offset
				bytes(Math.max(1, Math.round(ms)) >> 8, Math.max(1, Math.round(ms)) & 0xff),
				bytes(DELAY_DEN >> 8, DELAY_DEN & 0xff),
				bytes(DISPOSE_NONE, BLEND_SOURCE)
			])
		);

	const parts: Uint8Array[] = [head];
	for (const [i, frame] of frames.entries()) {
		const data = await deflate(scanlines(frame.indices, width, height));
		parts.push(control(frame.ms));
		// the first frame is the still image as well as frame 0, so it is an ordinary IDAT and
		// anything that does not know APNG shows it and stops. The rest carry a sequence number.
		parts.push(i === 0 ? chunk('IDAT', data) : chunk('fdAT', join([u32(sequence++), data])));
	}
	parts.push(chunk('IEND', new Uint8Array(0)));
	return join(parts);
}
