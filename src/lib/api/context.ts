// Shared command context: wraps commands with undo/save transactions, resolves targets across
// packages/sets/sprites/layers/animations, and routes delivery hooks through `session.host`.
import { compose } from '../core/fx.ts';
import type { GridSize } from '../core/grid.ts';
import { BASE, flatten, layerOf, newLayer, paintable, shownAs } from '../core/layers.ts';
import { PALETTE, TRANSPARENT } from '../core/palette.ts';
import * as selection from '../core/selection.ts';
import type { Session } from '../core/session.ts';
import type { Animation, Layer, Sprite, SpriteSet } from '../core/types.ts';

export type Color = number | string | null;
/** Trailing options every shape shares: `fill` (ignored by `line`), and the usual sprite / layer overrides. */
export type ShapeOpts = { fill?: boolean; sprite?: string; layer?: string };
/** Centre of rotation, in pixel coordinates: whole for a pixel, `.5` for the corner between two. */
export type RotateOpts = { cx?: number; cy?: number; sprite?: string; layer?: string };

/** Target returned by `target()`: sprite + active layer + set context. */
export type Target = { sprite: Sprite; layer: Layer; grid: GridSize; sprites: Sprite[] };

/** Options every sprite read shares. */
export type ReadOpts = {
	layer?: string;
	set?: string;
	pkg?: string;
	rect?: [number, number, number, number];
};

/** Options every frame read shares. */
export type FrameOpts = {
	rect?: [number, number, number, number];
	animation?: string;
	set?: string;
	pkg?: string;
};

export type WrappedCommand<T extends (...a: any[]) => any> = T & {
	wrapped: true;
	mutating: boolean;
};

export function createContext(session: Session) {
	const toIndex = (color: Color | undefined) => session.toIndex(color);

	const wrap = <T extends (...a: any[]) => any>(mutating: boolean, fn: T): WrappedCommand<T> => {
		const w = ((...args: any[]) => {
			if (session.batching) return fn(...args);
			const before = mutating ? session.checkpoint() : undefined;
			let out: unknown;
			try {
				out = fn(...args);
			} catch (e) {
				session.settle(before);
				throw e;
			}
			if (out instanceof Promise) return out.finally(() => session.settle(before));
			session.settle(before);
			return out;
		}) as WrappedCommand<T>;
		w.wrapped = true;
		w.mutating = mutating;
		return w;
	};

	/** Changes the document, so it is worth an undo snapshot and persistence save. */
	const mut = <T extends (...a: any[]) => any>(fn: T): T => wrap(true, fn);
	/** Reads, or changes only view/selection/playback: never snapshots or saves the document. */
	const ro = <T extends (...a: any[]) => any>(fn: T): T => wrap(false, fn);

	const deliverDownload = (data: string, filename: string) => {
		if (!session.host.download)
			throw new Error('download: true requires a browser or headless output host');
		session.host.download(data, filename);
	};
	const deliverBlob = async (blob: Blob, filename: string) => {
		if (!session.host.downloadBlob)
			throw new Error('download: true requires a browser or headless output host');
		await session.host.downloadBlob(blob, filename);
	};
	const deliverJSON = (data: unknown, filename: string) => {
		if (!session.host.downloadJSON)
			throw new Error('download: true requires a browser or headless output host');
		session.host.downloadJSON(data, filename);
	};
	const deliverShow = (url: string, title: string) => {
		if (!session.host.show) throw new Error('show: true requires a browser UI');
		return session.host.show(url, title);
	};

	/**
	 * A ground row as the API takes it: `true` to derive it from the lowest painted row, a row to
	 * say it outright, absent for scenery. Deliberately uncapped so a row past the bottom means
	 * "always in front".
	 */
	function readGround(v: unknown): number | true | undefined {
		if (v === undefined || v === null) return undefined;
		if (v === true) return true;
		if (!Number.isInteger(v) || (v as number) < 0)
			throw new Error(`base must be true, or a whole row from 0 — got ${JSON.stringify(v)}`);
		return v as number;
	}

	function target(name?: string, layer?: string): Target {
		const set = session.requireSet();
		const sprite = name ? set.sprites.find((s) => s.name === name) : session.requireSprite();
		if (!sprite) throw new Error(`no sprite named "${name}" in set "${set.name}"`);
		const which = selection.targetLayer(
			sprite.layers.map((l) => [l.name, !!l.hidden] as [string, boolean]),
			layer,
			session.sel.layer
		);
		return { sprite, layer: layerOf(sprite, which), grid: set.grid, sprites: set.sprites };
	}

	/** The pixels a read or an export shows: the whole stack, composited, links resolved. */
	const seen = (t: { sprite: Sprite; grid: GridSize; sprites: Sprite[] }) =>
		flatten(t.sprite, t.grid, undefined, t.sprites);

	/** The set a copy or read targets: named, in a named package, else whatever is active. */
	function source(set?: string, pkg?: string): SpriteSet {
		const owner = pkg ? session.packages.find((p) => p.name === pkg) : session.requirePackage();
		if (!owner) throw new Error(`no package "${pkg}"`);
		if (!set) return session.requireSet();
		const found = owner.sets.find((s) => s.name === set);
		if (!found) throw new Error(`no set "${set}" in package "${owner.name}"`);
		return found;
	}

	function reading(sprite?: string, { layer, set, pkg, rect }: ReadOpts = {}) {
		let found: Sprite;
		let grid: GridSize;
		let pixels: Uint8Array;
		if (!set && !pkg) {
			const t = target(sprite, layer);
			[found, grid, pixels] = [
				t.sprite,
				t.grid,
				layer ? shownAs(t.layer, t.grid, t.sprites) : seen(t)
			];
		} else {
			const from = source(set, pkg);
			const hit = sprite ? from.sprites.find((s) => s.name === sprite) : from.sprites[0];
			if (!hit) throw new Error(`no sprite "${sprite}" in set "${from.name}"`);
			[found, grid, pixels] = [
				hit,
				from.grid,
				layer
					? shownAs(layerOf(hit, layer), from.grid, from.sprites)
					: flatten(hit, from.grid, undefined, from.sprites)
			];
		}
		const [x0, y0, x1, y1] = rect ?? [0, 0, grid - 1, grid - 1];
		for (const [v, n] of [
			[x0, 'x0'],
			[y0, 'y0'],
			[x1, 'x1'],
			[y1, 'y1']
		] as [number, string][])
			if (!Number.isInteger(v) || v < 0 || v >= grid)
				throw new Error(`rect ${n} is ${v}, outside 0..${grid - 1}`);
		if (x1 < x0 || y1 < y0) throw new Error(`rect [${x0},${y0},${x1},${y1}] has no area`);
		return { sprite: found, grid, pixels, box: [x0, y0, x1, y1] as const };
	}

	function windowRows(t: {
		grid: number;
		pixels: Uint8Array;
		box: readonly [number, number, number, number];
	}) {
		const [x0, y0, x1, y1] = t.box;
		const rows: number[][] = [];
		for (let y = y0; y <= y1; y++)
			rows.push(Array.from(t.pixels.subarray(y * t.grid + x0, y * t.grid + x1 + 1)));
		return rows;
	}

	function asciiOf(cells: number[][], pin?: Record<string, Color>) {
		const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
		const pinned = new Map<number, string>();
		for (const [ch, c] of Object.entries(pin ?? {})) pinned.set(toIndex(c), ch);
		const used = [...new Set(cells.flat())].filter((p) => p !== TRANSPARENT).sort((a, b) => a - b);
		const glyph = new Map<number, string>();
		let next = 0;
		for (const i of used) {
			if (pinned.has(i)) glyph.set(i, pinned.get(i)!);
			else {
				while ([...pinned.values()].includes(chars[next % chars.length])) next++;
				glyph.set(i, chars[next++ % chars.length]);
			}
		}
		return {
			rows: cells.map((row) => row.map((p) => (p === TRANSPARENT ? '.' : glyph.get(p)!)).join('')),
			legend: Object.fromEntries([...glyph].map(([i, c]) => [c, `${PALETTE[i]} (${i})`]))
		};
	}

	function animOf(name?: string, set: SpriteSet = session.requireSet()): Animation {
		const anim = name
			? set.animations.find((a) => a.name === name)
			: set === session.set
				? session.requireAnimation()
				: set.animations[0];
		if (!anim)
			throw new Error(
				name ? `no animation "${name}" in set "${set.name}"` : `set "${set.name}" has no animations`
			);
		return anim;
	}

	function frameAt(
		i?: number,
		animation?: string,
		rect?: [number, number, number, number],
		from?: { set?: string; pkg?: string }
	) {
		const away = !!(from && (from.set || from.pkg));
		const set = away ? source(from!.set, from!.pkg) : session.requireSet();
		const anim = animOf(animation, set);
		if (!anim.frames.length) throw new Error(`animation "${anim.name}" has no frames`);
		const at = i ?? (away ? 0 : session.frame >= 0 ? session.frame : 0);
		if (!Number.isInteger(at) || at < 0 || at >= anim.frames.length)
			throw new Error(`frame ${at} is outside 0..${anim.frames.length - 1}`);
		const grid = set.grid;
		const [x0, y0, x1, y1] = rect ?? [0, 0, grid - 1, grid - 1];
		for (const [v, n] of [
			[x0, 'x0'],
			[y0, 'y0'],
			[x1, 'x1'],
			[y1, 'y1']
		] as [number, string][])
			if (!Number.isInteger(v) || v < 0 || v >= grid)
				throw new Error(`rect ${n} is ${v}, outside 0..${grid - 1}`);
		if (x1 < x0 || y1 < y0) throw new Error(`rect [${x0},${y0},${x1},${y1}] has no area`);
		return {
			animation: anim.name,
			frame: at,
			grid,
			pixels: compose(anim.frames, at, set.sprites, grid),
			box: [x0, y0, x1, y1] as const
		};
	}

	/** `{ normals: true }` writes the `.n` sibling — refuse if this sprite already is one. */
	function assertAlbedo(t: Target, normals?: boolean) {
		if (normals && t.sprite.name.endsWith('.n'))
			throw new Error('normals: true writes the .n sibling — this sprite already is one');
	}

	/** Find-or-create `<name>.n` and paint labels into its first layer. */
	function paintNormals(t: Target, paint: (pixels: Uint8Array) => void) {
		const named = `${t.sprite.name}.n`;
		let sib = t.sprites.find((s) => s.name === named);
		if (!sib) {
			sib = { name: named, layers: [newLayer(BASE, t.grid)] };
			t.sprites.push(sib);
		}
		paint(paintable(sib.layers[0]));
	}

	return {
		session,
		toIndex,
		mut,
		ro,
		deliverDownload,
		deliverBlob,
		deliverJSON,
		deliverShow,
		readGround,
		target,
		seen,
		source,
		reading,
		windowRows,
		asciiOf,
		animOf,
		frameAt,
		assertAlbedo,
		paintNormals
	};
}

export type CommandContext = ReturnType<typeof createContext>;
