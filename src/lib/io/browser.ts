// Browser-only DOM/canvas helpers kept apart from the pure io/ encoders so Node can import
// export.ts, image.ts, png.ts, apng.ts, zip.ts and storage.ts without touching `document`.
import type { Pixels } from '../core/grid.ts';
import { PALETTE, TRANSPARENT } from '../core/palette.ts';
import { MAX_SIDE, type DecodedImage, type ImageSource } from './image.ts';

/**
 * Draw a sprite onto a `size`×`size` 2D canvas context, transparent where the sprite is. `flat`
 * overrides every colour, which is the silhouette view. `colors` swaps the index→colour table
 * (used by onion-skin ghost overlays and normal maps).
 */
export function paint(
	ctx: CanvasRenderingContext2D,
	pixels: Pixels,
	grid: number,
	size: number,
	flat?: string,
	colors: readonly string[] = PALETTE
): void {
	ctx.clearRect(0, 0, size, size);
	ctx.imageSmoothingEnabled = false;
	const s = size / grid;
	for (let y = 0; y < grid; y++) {
		for (let x = 0; x < grid; x++) {
			const p = pixels[y * grid + x];
			if (p === TRANSPARENT) continue;
			ctx.fillStyle = flat ?? colors[p];
			ctx.fillRect(x * s, y * s, s, s);
		}
	}
}

/** One overlay at a time: a second `show` replaces the first rather than stacking on it. */
const PEEK = 'frogsprite-peek';
let activeClose: (() => void) | undefined;

/**
 * Put a rendered image on screen, over the app, until it is dismissed — the counterpart to
 * `download` for when you only wanted to *look*.
 */
export function show(url: string, title: string) {
	activeClose?.();
	const box = document.createElement('div');
	box.id = PEEK;
	box.style.cssText =
		'position:fixed;inset:0;z-index:9999;display:flex;flex-direction:column;gap:10px;' +
		'align-items:center;justify-content:center;background:#0b0b0edd;cursor:zoom-out';
	const img = new Image();
	img.src = url;
	img.style.cssText = 'max-width:94vw;max-height:88vh;image-rendering:pixelated';
	const caption = document.createElement('p');
	caption.textContent = `${title} — click, or press Esc, to close`;
	caption.style.cssText = 'margin:0;font:12px ui-monospace,SFMono-Regular,monospace;color:#c9c9d2';
	box.append(img, caption);
	const close = () => {
		box.remove();
		window.removeEventListener('keydown', onKey, true);
		if (activeClose === close) activeClose = undefined;
	};
	const onKey = (e: KeyboardEvent) => {
		// Esc closes the peek — stop it reaching the app's "leave held frame" handler underneath
		if (e.key === 'Escape') {
			e.preventDefault();
			e.stopPropagation();
			close();
		}
	};
	activeClose = close;
	box.addEventListener('click', close);
	window.addEventListener('keydown', onKey, true);
	document.body.append(box);
	return title;
}

export function downloadBlob(blob: Blob, filename: string) {
	const href = URL.createObjectURL(blob);
	const a = document.createElement('a');
	a.href = href;
	a.download = filename;
	a.click();
	// give the click a tick to start before the URL is invalidated
	setTimeout(() => URL.revokeObjectURL(href), 10_000);
}

export const downloadJSON = (data: unknown, filename: string) =>
	downloadBlob(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), filename);

export function download(data: string, filename: string) {
	const href = data.startsWith('data:')
		? data
		: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(data);
	const a = document.createElement('a');
	a.href = href;
	a.download = filename;
	a.click();
}

// ---- browser image decoding (PNG, JPEG, WebP, GIF, SVG, Blob, URL, ImageBitmap) ----

async function svgToBitmap(blob: Blob): Promise<ImageBitmap> {
	const url = URL.createObjectURL(blob);
	const img = new Image();
	try {
		img.src = url;
		await img.decode();
	} catch {
		throw new Error('that SVG could not be rendered — it may be malformed');
	} finally {
		URL.revokeObjectURL(url);
	}
	try {
		return await createImageBitmap(img);
	} catch {
		throw new Error(
			'that SVG has no width and height on its <svg> tag, so there is nothing to size the import from — add them, or export it as a PNG first'
		);
	}
}

async function toBitmap(
	source: Exclude<ImageSource, string | Uint8Array>,
	fromDataUrl: boolean
): Promise<ImageBitmap> {
	if (source instanceof Blob && source.type.includes('svg')) return svgToBitmap(source);
	try {
		return await createImageBitmap(source);
	} catch {
		throw new Error(
			fromDataUrl
				? 'that data URL could not be decoded — the base64 is most likely truncated or corrupted in transit'
				: 'that image could not be decoded — the file may be corrupt or in an unsupported format'
		);
	}
}

async function decodeToBitmap(source: ImageSource): Promise<ImageBitmap> {
	if (source instanceof Uint8Array) {
		return toBitmap(new Blob([source as BlobPart]), false);
	}
	if (typeof source === 'string') {
		if (source.trimStart().startsWith('<svg'))
			return svgToBitmap(new Blob([source], { type: 'image/svg+xml' }));
		let res: Response;
		try {
			res = await fetch(source);
		} catch {
			throw new Error(
				source.startsWith('data:')
					? 'that data URL could not be read — the base64 is most likely truncated or corrupted in transit'
					: 'could not load that image URL (cross-origin images need CORS headers — a file or data: URL always works)'
			);
		}
		if (!res.ok) throw new Error(`could not load image: HTTP ${res.status}`);
		const blob = await res.blob();
		if (!blob.type.startsWith('image/'))
			throw new Error(
				`that URL returned ${blob.type || 'no content type'}, not an image — check the path is one the server actually serves`
			);
		return toBitmap(blob, source.startsWith('data:'));
	}
	return toBitmap(source, false);
}

/** Browser image decoder: decodes any browser-supported format and caps at `MAX_SIDE` on canvas. */
export async function decodeImageBrowser(source: ImageSource): Promise<DecodedImage> {
	const bitmap = await decodeToBitmap(source);
	try {
		const sourceScale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
		const width = Math.max(1, Math.round(bitmap.width * sourceScale));
		const height = Math.max(1, Math.round(bitmap.height * sourceScale));

		const canvas = document.createElement('canvas');
		canvas.width = width;
		canvas.height = height;
		const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
		ctx.imageSmoothingEnabled = true;
		ctx.imageSmoothingQuality = 'high';
		ctx.drawImage(bitmap, 0, 0, width, height);

		const { data } = ctx.getImageData(0, 0, width, height);
		return { data, width, height, sourceScale };
	} finally {
		bitmap.close?.();
	}
}
