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

/**
 * Create a Node `SessionHost` that writes `{ download: true }` artifacts directly into `outDir`.
 * Binary exports (`Uint8Array`) are written as raw bytes; SVG/HTML/JSON strings as UTF-8.
 */
export function createNodeHost(
	outDir = process.cwd(),
	{ onWrite }: { onWrite?: (path: string) => void } = {}
): SessionHost {
	const dir = resolve(outDir);

	return {
		writeFile(data: Uint8Array | string, filename: string) {
			const dest = targetPath(dir, filename);
			writeFileSync(dest, data);
			onWrite?.(dest);
		}
	};
}

/**
 * Create a ready-to-use headless `frogsprite` engine in Node.js.
 * Exports called with `{ download: true }` write directly to `outDir` (default `process.cwd()`).
 * Undo history defaults to `historyLimit: 0` (disabled) so scripts skip snapshot serialization;
 * pass `{ historyLimit: 50 }` to enable undo/redo.
 */
export function createFrogsprite({
	outDir = process.cwd(),
	onWrite,
	historyLimit = 0
}: { outDir?: string; onWrite?: (path: string) => void; historyLimit?: number } = {}): FrogspriteEngine {
	return createEngine(new Session({ ...createNodeHost(outDir, { onWrite }), historyLimit }));
}
