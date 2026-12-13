// Headless Node.js entry point for frogsprite: runs the full command engine without a browser,
// writing `{ download: true }` exports directly to disk instead of bouncing through base64.
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { createEngine, type FrogspriteEngine } from './api/engine.ts';
import { nearestIndex, PALETTE, RGB, toIndex } from './core/palette.ts';
import { Session, type SessionHost } from './core/session.ts';
import { toContactSheetBytes, toPNGBytes, toSpritesheetBytes } from './io/export.ts';
import { decodePNG, encodePNG, encodeRGBAPNG } from './io/png.ts';

export {
	createEngine,
	decodePNG,
	encodePNG,
	encodeRGBAPNG,
	nearestIndex,
	PALETTE,
	RGB,
	Session,
	toContactSheetBytes,
	toIndex,
	toPNGBytes,
	toSpritesheetBytes
};
export type { FrogspriteEngine, SessionHost };

function targetPath(outDir: string, filename: string): string {
	// Guard against path traversal: downloads always land as plain files inside `outDir`.
	const safe = basename(filename);
	if (!safe || safe === '.' || safe === '..')
		throw new Error(`refusing unsafe output filename ${JSON.stringify(filename)}`);
	mkdirSync(outDir, { recursive: true });
	return resolve(outDir, safe);
}

function decodeDataString(data: string): Uint8Array | string {
	if (!data.startsWith('data:')) return data;
	const comma = data.indexOf(',');
	if (comma < 0) return data;
	const header = data.slice(0, comma);
	const payload = data.slice(comma + 1);
	if (header.includes(';base64')) {
		return Uint8Array.from(atob(payload), (c) => c.charCodeAt(0));
	}
	return decodeURIComponent(payload);
}

/**
 * Create a Node `SessionHost` that writes `{ download: true }` artifacts directly into `outDir`.
 * PNG/ICO/ZIP/APNG data URLs and Blobs are written as raw binary files; SVG/HTML/JSON as UTF-8.
 */
export function createNodeHost(
	outDir = process.cwd(),
	{ onWrite }: { onWrite?: (path: string) => void } = {}
): SessionHost {
	const dir = resolve(outDir);
	const record = (path: string) => onWrite?.(path);

	return {
		download(data: string, filename: string) {
			const dest = targetPath(dir, filename);
			const content = decodeDataString(data);
			if (typeof content === 'string') writeFileSync(dest, content, 'utf8');
			else writeFileSync(dest, content);
			record(dest);
		},
		async downloadBlob(blob: Blob, filename: string) {
			const dest = targetPath(dir, filename);
			writeFileSync(dest, new Uint8Array(await blob.arrayBuffer()));
			record(dest);
		},
		downloadJSON(data: unknown, filename: string) {
			const dest = targetPath(dir, filename);
			writeFileSync(dest, JSON.stringify(data, null, 2), 'utf8');
			record(dest);
		}
	};
}

/**
 * Create a ready-to-use headless `frogsprite` engine in Node.js.
 * Exports called with `{ download: true }` write directly to `outDir` (default `process.cwd()`).
 */
export function createFrogsprite({
	outDir = process.cwd(),
	onWrite
}: { outDir?: string; onWrite?: (path: string) => void } = {}): FrogspriteEngine {
	return createEngine(new Session(createNodeHost(outDir, { onWrite })));
}
