import { activeSwatches, ALL, PALETTE, ramp as rampOf, resolveSwatches, setSwatches, toIndex, TRANSPARENT } from '../core/palette.ts';
import { PRESET_NAMES, PRESETS } from '../core/presets.ts';
import * as browser from '../io/browser.ts';
import * as ex from '../io/export.ts';
import { compose, patchEffects, readArrangement, readFx, readTrail, readTransition, TRANSITIONS, type EffectPatch } from '../core/fx.ts';
import * as history from '../core/history.ts';
import * as storage from '../io/storage.ts';
import { imageToPixels, type ImageSource, type ImportOptions } from '../io/image.ts';
import { diffPixels, GRIDS, ISO_FACES, projectFace, put, reflect as reflectHalf, rotate as spin, shift as slide, SIDES, stamp as blit, tile as tileAcross, upscale, type GridSize, type IsoFace, type Side } from '../core/grid.ts';
import { sha256 as hashOf } from '../io/hash.ts';
import { freeName, taken } from '../core/names.ts';
import { ISO_FACE, normalsOf } from '../core/normals.ts';
import { BASE, bakedBase, closes, copyOfSprite, cycles, flatten, frameStep, isLinked, layerOf, links, loops, moves, newLayer, paintable, pathAt, period as periodOf, placeAt, poseAt, scrollStep, shownAs, type Waypoint } from '../core/layers.ts';
import * as selection from '../core/selection.ts';
import * as shape from '../core/shapes.ts';
import type { Point } from '../core/shapes.ts';
import type { Animation, Frame, Layer, Sprite, SpriteSet } from '../core/types.ts';
import { editor } from '../state/store.svelte.ts';

type Color = number | string | null;
/** Trailing options every shape shares: `fill` (ignored by `line`), and the usual sprite / layer overrides. */
type ShapeOpts = { fill?: boolean; sprite?: string; layer?: string };
/** Centre of rotation, in pixel coordinates: whole for a pixel, `.5` for the corner between two. */
type RotateOpts = { cx?: number; cy?: number; sprite?: string; layer?: string };

/** Everything a frame may carry. `set_animation` refuses anything else rather than dropping it. */
const FRAME_KEYS = new Set(['sprite', 'ms', 'fx', 'trail', 'transition', 'layers']);

// ---- undo ------------------------------------------------------------------
// The one place that turns live state into a history entry and back.

const snap = (): history.Entry => ({
	raw: storage.serialise(editor.packages),
	sel: { ...editor.sel }
});

function restore(entry: history.Entry | null) {
	if (!entry) return false;
	editor.stop(); // playback would be pointing at frames that may not exist any more
	// parse() gives fresh plain objects — assigning the proxied originals back would not track
	editor.packages = storage.parse(entry.raw);
	editor.sel = { ...entry.sel };
	editor.save();
	return true;
}

/**
 * Snapshot before a change the UI is about to make in place, rather than through a command.
 * Hands back what it recorded, so a change that turns out not to happen can drop it again.
 */
export const checkpoint = () => {
	const entry = snap();
	history.push(entry);
	return entry.raw;
};

/**
 * Persist, and take the snapshot back if the document ended up exactly where it started. Without
 * this a command that throws on its arguments — or paints entirely off the canvas — would cost a
 * ⌘Z that visibly does nothing, and would throw away the redo branch on its way.
 *
 * ponytail: one extra serialise per mutating command. A revision counter on the store would be
 * cheaper, but only by touching every mutation site, which is the bookkeeping snapshots exist to
 * avoid. Swap if painting a 128 grid from an agent ever measures slow.
 */
const settle = (before: string | undefined) => {
	if (before !== undefined && storage.serialise(editor.packages) === before) history.rollback();
	editor.save();
};

/** A drag is one undo step: begin on pointerdown, end on pointerup. */
let stroke: string | undefined;
export const beginStroke = () => {
	const entry = snap();
	history.begin(entry);
	stroke = entry.raw;
};
export const endStroke = () => {
	history.end();
	// a click that landed on a pixel already the right colour painted nothing — leave no step
	if (stroke !== undefined) settle(stroke);
	stroke = undefined;
};

// Snapshot before, persist after, rather than repeating either in every command. Async commands
// must save once they have actually finished, not when they hand back a promise. `settle` drops
// the snapshot again when a command turns out to change nothing, so `mut` on a command that only
// sometimes paints costs nothing — a verb left unwrapped is the only real error.
/**
 * True while `batch()` owns the snapshot. Every command inside one skips its own checkpoint and
 * settle, which is the whole point: those two serialise the entire document, so the cost of a
 * command grows with everything else you have open, not with what it draws.
 */
let batching = false;

const wrap = (mutating: boolean, fn: any) => {
	const w = (...args: any[]) => {
		if (batching) return fn(...args); // the batch takes the snapshot and saves, once, around the lot
		const before = mutating ? checkpoint() : undefined;
		let out: unknown;
		try {
			out = fn(...args);
		} catch (e) {
			settle(before); // a command that threw on its arguments changed nothing — no step for it
			throw e;
		}
		if (out instanceof Promise) return out.finally(() => settle(before));
		settle(before);
		return out;
	};
	w.wrapped = true;
	return w;
};

/** Changes the document, so it is worth an undo snapshot. */
const mut = <T extends (...a: any[]) => any>(fn: T): T => wrap(true, fn) as unknown as T;
/** Reads, or changes only the view: selection, playback, `background`, exports, `state`. */
const ro = <T extends (...a: any[]) => any>(fn: T): T => wrap(false, fn) as unknown as T;

/**
 * The funnel for every command that names a sprite. It hands back **both** the sprite and the one
 * layer an edit lands on, and picking the wrong one is the easiest mistake in this file:
 *
 * - painting verbs use `t.layer` — that is what a layer is for
 * - the five read/export verbs use `t.sprite` and flatten it, because a sprite is what you look at
 *
 * Get that backwards on `print_sprite` and an agent draws a body on one layer, an outline on the
 * next, reads its work back and sees only the outline. Each of the five is commented at the site.
 */
type Target = { sprite: Sprite; layer: Layer; grid: GridSize; sprites: Sprite[] };

/**
 * A ground row as the API takes it: `true` to derive it from the lowest painted row, a row to say
 * it outright, absent for scenery. Throws where storage's `readBase` quietly drops — a stored file
 * has to survive being wrong, a command should say so.
 *
 * Deliberately not capped to the grid: a row past the bottom is how you say "always in front".
 */
function readGround(v: unknown): number | true | undefined {
	if (v === undefined || v === null) return undefined;
	if (v === true) return true;
	if (!Number.isInteger(v) || (v as number) < 0)
		throw new Error(`base must be true, or a whole row from 0 — got ${JSON.stringify(v)}`);
	return v as number;
}

function target(name?: string, layer?: string): Target {
	const set = editor.requireSet();
	const sprite = name ? set.sprites.find((s) => s.name === name) : editor.requireSprite();
	if (!sprite) throw new Error(`no sprite named "${name}" in set "${set.name}"`);
	// through the same policy the canvas uses, so the API and the pointer never disagree
	const which = selection.targetLayer(
		sprite.layers.map((l) => [l.name, !!l.hidden] as [string, boolean]),
		layer,
		editor.sel.layer
	);
	// `sprites` rides along so every read below resolves linked layers without re-finding the set
	return { sprite, layer: layerOf(sprite, which), grid: set.grid, sprites: set.sprites };
}

/** The pixels a read or an export shows: the whole stack, composited, links resolved. */
const seen = (t: { sprite: Sprite; grid: GridSize; sprites: Sprite[] }) =>
	flatten(t.sprite, t.grid, undefined, t.sprites);



/** The set a copy reads from: named, in a named package, else whatever is active. */
function source(set?: string, pkg?: string): SpriteSet {
	const owner = pkg ? editor.packages.find((p) => p.name === pkg) : editor.requirePackage();
	if (!owner) throw new Error(`no package "${pkg}"`);
	if (!set) return editor.requireSet();
	const found = owner.sets.find((s) => s.name === set);
	if (!found) throw new Error(`no set "${set}" in package "${owner.name}"`);
	return found;
}

/**
 * A sprite to *read*, which unlike one to paint may live in another set entirely — reading is safe
 * across sets in a way painting is not, since nothing has to agree about grids. `layer` picks one
 * layer; without it you get the whole stack composited, which is what you are looking at.
 */
type ReadOpts = { layer?: string; set?: string; pkg?: string; rect?: [number, number, number, number] };

/**
 * Options every frame read shares: a window, an animation by name, and — the same escape
 * `read_sprite` takes — a set to read from without selecting it.
 */
type FrameOpts = { rect?: [number, number, number, number]; animation?: string; set?: string; pkg?: string };

function reading(sprite?: string, { layer, set, pkg, rect }: ReadOpts = {}) {
	let found: Sprite;
	let grid: GridSize;
	let pixels: Uint8Array;
	if (!set && !pkg) {
		const t = target(sprite, layer);
		// a named layer is read as it draws, so a link shows the sprite it points at rather than
		// nothing at all — reading is the half of this feature that must never refuse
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
	// A window, because 128 lines of 128 characters is not something anyone reads — the thing you
	// are checking is a 40x35 rider, and the rest is noise you have to scroll past to find it.
	const [x0, y0, x1, y1] = rect ?? [0, 0, grid - 1, grid - 1];
	for (const [v, n] of [[x0, 'x0'], [y0, 'y0'], [x1, 'x1'], [y1, 'y1']] as [number, string][])
		if (!Number.isInteger(v) || v < 0 || v >= grid)
			throw new Error(`rect ${n} is ${v}, outside 0..${grid - 1}`);
	if (x1 < x0 || y1 < y0) throw new Error(`rect [${x0},${y0},${x1},${y1}] has no area`);
	return { sprite: found, grid, pixels, box: [x0, y0, x1, y1] as const };
}

/** Rows of one window of a buffer, as plain arrays — what an agent reads back and JSON-prints. */
function windowRows(t: { grid: number; pixels: Uint8Array; box: readonly [number, number, number, number] }) {
	const [x0, y0, x1, y1] = t.box;
	const rows: number[][] = [];
	for (let y = y0; y <= y1; y++) rows.push(Array.from(t.pixels.subarray(y * t.grid + x0, y * t.grid + x1 + 1)));
	return rows;
}

/**
 * Rows of indices as ASCII plus a legend. Glyphs go by ascending palette index rather than by first
 * appearance, so two dumps of the same colours agree and can be diffed — which is the whole reason
 * anyone prints the same thing twice. `pin` fixes chosen ones outright, in `paint_map`'s shape.
 */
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

/**
 * A *composed frame* — every layer arranged as that frame arranges them, effects and all. Not the
 * same picture as the sprite: `print_sprite` shows the stack with every pose visible and every
 * scroll at zero, which is a frame that appears nowhere in the animation. This is what is actually
 * on screen at frame `i`.
 *
 * `from` reads a frame out of another set **without selecting it** — the same `{ set, pkg }`
 * `read_sprite` takes, so a script that builds a scratch set mid-run can still read the real one's
 * clips afterwards.
 */
function frameAt(
	i?: number,
	animation?: string,
	rect?: [number, number, number, number],
	from?: { set?: string; pkg?: string }
) {
	const away = !!(from && (from.set || from.pkg));
	const set = away ? source(from!.set, from!.pkg) : editor.requireSet();
	const anim = animOf(animation, set);
	if (!anim.frames.length) throw new Error(`animation "${anim.name}" has no frames`);
	// default to whatever is held, so `view_frame(3); print_frame()` reads what you are looking
	// at — but only when reading the set on screen; another set has no held frame, so frame 0
	const at = i ?? (away ? 0 : editor.frame >= 0 ? editor.frame : 0);
	if (!Number.isInteger(at) || at < 0 || at >= anim.frames.length)
		throw new Error(`frame ${at} is outside 0..${anim.frames.length - 1}`);
	const grid = set.grid;
	const [x0, y0, x1, y1] = rect ?? [0, 0, grid - 1, grid - 1];
	for (const [v, n] of [[x0, 'x0'], [y0, 'y0'], [x1, 'x1'], [y1, 'y1']] as [number, string][])
		if (!Number.isInteger(v) || v < 0 || v >= grid) throw new Error(`rect ${n} is ${v}, outside 0..${grid - 1}`);
	if (x1 < x0 || y1 < y0) throw new Error(`rect [${x0},${y0},${x1},${y1}] has no area`);
	// the last sub-step: a frame with a transition reads as finished, matching what a held frame shows
	return {
		animation: anim.name,
		frame: at,
		grid,
		pixels: compose(anim.frames, at, set.sprites, grid),
		box: [x0, y0, x1, y1] as const
	};
}

/**
 * An animation in the active set, by name or the selected one. Pass a `set` to look in another
 * one: unnamed there means its *first* animation, since the selection cannot point at it.
 */
function animOf(name?: string, set: SpriteSet = editor.requireSet()): Animation {
	const anim = name
		? set.animations.find((a) => a.name === name)
		: set === editor.set
			? editor.requireAnimation()
			: set.animations[0];
	if (!anim)
		throw new Error(
			name ? `no animation "${name}" in set "${set.name}"` : `set "${set.name}" has no animations`
		);
	return anim;
}

const api = {
	// ---- structure -------------------------------------------------------
	new_package: mut(function (name: string) {
		taken(editor.packages, name, 'package');
		editor.packages.push({ name, sets: [] });
		editor.sel = { pkg: name, set: '', sprite: '', anim: '', layer: '' };
		return name;
	}),

	new_set: mut(function (name: string, grid: GridSize) {
		const pkg = editor.requirePackage();
		taken(pkg.sets, name, 'set');
		if (!GRIDS.includes(grid))
			throw new Error(`grid must be one of ${GRIDS.join(', ')} (got ${grid})`);
		pkg.sets.push({ name, grid, sprites: [], animations: [] });
		editor.sel = { ...editor.sel, set: name, sprite: '', anim: '', layer: '' };
		return name;
	}),

	new_sprite: mut(function (name: string) {
		const set = editor.requireSet();
		taken(set.sprites, name, 'sprite');
		set.sprites.push({ name, layers: [newLayer(BASE, set.grid)] });
		editor.sel = { ...editor.sel, sprite: name, layer: BASE };
		return name;
	}),

	select: ro(function (pkg?: string, set?: string, sprite?: string) {
		// three names, not an options object: without this the object falls through to the package
		// lookup and fails as `no package "[object Object]"`, which reads as a missing package
		for (const [what, v] of [
			['pkg', pkg],
			['set', set],
			['sprite', sprite]
		] as const)
			if (v !== undefined && typeof v !== 'string')
				throw new Error(
					`select takes names in order — select(pkg?, set?, sprite?). ${what} was ${JSON.stringify(v)}; for a sprite alone use select(undefined, undefined, 'idle').`
				);
		if (pkg !== undefined) {
			if (!editor.packages.some((p) => p.name === pkg)) throw new Error(`no package "${pkg}"`);
			editor.sel = { pkg, set: '', sprite: '', anim: '', layer: '' };
		}
		if (set !== undefined) {
			const found = editor.requirePackage().sets.find((s) => s.name === set);
			if (!found) throw new Error(`no set "${set}"`);
			const next = selection.onSet(
				editor.sel,
				set,
				found.animations.map((a) => a.name)
			);
			if (next.moved) editor.stop(); // playback indexes the animation of the set we are leaving
			editor.sel = next.sel;
		}
		if (sprite !== undefined) {
			if (!editor.requireSet().sprites.some((s) => s.name === sprite))
				throw new Error(`no sprite "${sprite}"`);
			// a held frame wins over the selection in `shown`, so selecting a sprite also drops any
			// held frame — asking for a sprite is asking to look at it. Includes a re-click of the
			// highlighted row: that is the sidebar's way back to the pure sprite (same as Escape
			// and the tray's sprite link).
			editor.stop();
			// clear the layer too: the name almost certainly means nothing in the sprite we just
			// moved to, and targetLayer would land on the top one anyway
			editor.sel = { ...editor.sel, sprite, layer: '' };
		}
		return { ...editor.sel };
	}),

	// ---- painting --------------------------------------------------------
	paint_pixel: mut(function (x: number, y: number, color: Color, sprite?: string) {
		const t = target(sprite);
		put(paintable(t.layer), t.grid, x, y, toIndex(color));
	}),

	/** `color` is one colour for the whole row, or an array of `grid` colours (null = leave as-is). */
	paint_row: mut(function (y: number, color: Color | Color[], sprite?: string) {
		const t = target(sprite);
		const px = paintable(t.layer); // once, not once per pixel — it is a guard, not a property
		for (let x = 0; x < t.grid; x++) {
			const c = Array.isArray(color) ? color[x] : color;
			if (Array.isArray(color) && c === null) continue;
			put(px, t.grid, x, y, toIndex(c));
		}
	}),

	/** `color` is one colour for the whole column, or an array of `grid` colours (null = leave as-is). */
	paint_column: mut(function (x: number, color: Color | Color[], sprite?: string) {
		const t = target(sprite);
		const px = paintable(t.layer); // once, not once per pixel — it is a guard, not a property
		for (let y = 0; y < t.grid; y++) {
			const c = Array.isArray(color) ? color[y] : color;
			if (Array.isArray(color) && c === null) continue;
			put(px, t.grid, x, y, toIndex(c));
		}
	}),

	/**
	 * Draw a whole sprite from ASCII art. One char per pixel, `.` and ` ` leave the pixel untouched.
	 *   paint_map(['.gg.', 'gggg'], { g: '#22aa33' })
	 */
	paint_map: mut(function (rows: string[], legend: Record<string, Color>, sprite?: string) {
		const t = target(sprite);
		const px = paintable(t.layer); // resolved once: this writes per character, not per call
		if (rows.length > t.grid) throw new Error(`${rows.length} rows given, grid is ${t.grid}`);
		const resolved = Object.fromEntries(
			Object.entries(legend).map(([k, v]) => [k, toIndex(v)])
		);
		rows.forEach((row, y) => {
			if (row.length > t.grid) throw new Error(`row ${y} is ${row.length} wide, grid is ${t.grid}`);
			[...row].forEach((ch, x) => {
				if (ch === '.' || ch === ' ') return;
				if (!(ch in resolved)) throw new Error(`char "${ch}" at (${x},${y}) is not in the legend`);
				px[y * t.grid + x] = resolved[ch];
			});
		});
	}),

	clear: mut(function (color: Color = null, sprite?: string) {
		const t = target(sprite);
		paintable(t.layer).fill(toIndex(color));
	}),

	/**
	 * Pixelate an image into the grid: each cell becomes the alpha-weighted average of the source
	 * pixels under it, snapped to the palette.
	 *
	 *   await import_image(dataUrl, { fit: 'cover', newSprite: 'logo' })
	 *
	 * `source` is a File/Blob, a data: / blob: / http(s) URL, or an ImageBitmap. An agent with no
	 * file picker should pass a data URL. Options: `fit` ('contain' default, 'cover', 'stretch'),
	 * `alpha` (0-255 cutoff for a cell counting as transparent, default 128), `trim` (crop a
	 * transparent or uniform border first, default true), `crop` ({ x, y, w, h } in the source
	 * image's own pixels — import just that region, and skip `trim`; loop it to slice a sprite
	 * sheet), `transparent` ('#rrggbb' to knock out of the source, for art on a flat background)
	 * with `tolerance` (per channel, default 12), `contrast` (default 0.15),
	 * `saturation` (default 1.2), `pixel` (the source is already pixel art — turns the three photo
	 * treatments off, which is what you want re-importing an `export_png`), plus `sprite` to target
	 * one by name or `newSprite` to create one, and `layer` to land on one by name. Like every painting verb this replaces the *active layer*,
	 * not the whole sprite.
	 */
	import_image: mut(async function (source: ImageSource, opts: ImportOptions & { sprite?: string; newSprite?: string; layer?: string } = {}) {
		const set = editor.requireSet();
		const { sprite: into, newSprite, layer, ...rest } = opts;
		// Name clash first, decode second, document last. Decoding can fail long after the call —
		// CORS, a truncated data URL, a corrupt file — and a sprite created up front would outlive
		// that rejection as an empty orphan, selected, holding an undo step nobody asked for.
		if (newSprite) taken(set.sprites, newSprite, 'sprite');
		const pixels = await imageToPixels(source, set.grid, rest, { decode: browser.decodeImageBrowser });
		let name: string;
		let dest: { name: string; pixels: Uint8Array };
		if (newSprite) {
			set.sprites.push({ name: newSprite, layers: [newLayer(BASE, set.grid)] });
			// read it back: push stores the raw object, but only the $state proxy handed back on
			// read is the one the UI observes — mutating the raw object writes into a void. That
			// applies to the layer inside it too, so reach for it through the proxied sprite.
			const sprite = set.sprites[set.sprites.length - 1];
			name = sprite.name;
			// just made by newLayer, so it is painted — but say so, since `layers[0]` is a union
			dest = { name: BASE, pixels: paintable(sprite.layers[0]) };
			editor.stop(); // otherwise a running animation hides the sprite we just made
			editor.sel = { ...editor.sel, sprite: newSprite, layer: BASE };
		} else {
			const t = target(into, layer);
			name = t.sprite.name;
			dest = { name: t.layer.name, pixels: paintable(t.layer) };
		}
		dest.pixels.set(pixels);
		return { sprite: name, layer: dest.name, grid: set.grid, colours: new Set(pixels.filter((p) => p)).size };
	}),

	/**
	 * Copy an existing sprite into a new one, layers and all — the usual way to start an animation
	 * frame. Same set only; `copy_sprite` is the one that reaches across sets.
	 */
	clone_sprite: mut(function (from: string, to: string) {
		const set = editor.requireSet();
		const src = set.sprites.find((s) => s.name === from);
		if (!src) throw new Error(`no sprite "${from}"`);
		taken(set.sprites, to, 'sprite');
		// same set, so a linked layer's `from` still names the same sprite — the copy keeps the link,
		// exactly as a copied frame keeps naming the sprite it named before
		set.sprites.push(copyOfSprite(src, to, set.grid, set.grid, set.sprites, true));
		editor.sel = { ...editor.sel, sprite: to, layer: '' };
		return to;
	}),

	/**
	 * Paint another sprite into this one at an offset — *same picture, different position*, which
	 * nothing else in the API does. The source is composited first, so it arrives as you see it.
	 *
	 *   stamp('tree', { dx: 40 })                       // the tree, 40px right, on the active layer
	 *   stamp('hills', { dx: -12, wrap: true })         // scrolled, re-entering from the right
	 *   stamp('rider', { dx: 8, dy: 4, layer: 'fg' })   // into a layer by name
	 *
	 * Transparent source pixels leave what is underneath alone, so stamping builds a scene up in
	 * pieces. `wrap` re-enters what falls off an edge on the opposite side — that is what makes a
	 * tile scroll for ever; without it anything past the edge is dropped.
	 *
	 * **This bakes.** The pixels are copied once and the link is gone: repaint `from` afterwards and
	 * what you stamped does not change. That is the whole difference from `link_layer`, which puts
	 * the same picture in as a layer that stays live — reach for that one for anything you will still
	 * edit, or for the same object repeated. `stamp` is for a one-off you then paint over.
	 *
	 * Both sprites live in the active set, so they share a grid. Reach for `copy_sprite` to bring art
	 * in from a smaller set first.
	 *
	 * Stamping a sprite that is itself built from links composites them first, so what lands is what
	 * you see. It can also read a sprite that links back to the destination: that terminates and is
	 * well defined, because the source is fully composited into a detached buffer before anything is
	 * written — you get a snapshot of the loop rather than an error.
	 */
	stamp: mut(function (from: string, { dx = 0, dy = 0, wrap = false, sprite, layer }: { dx?: number; dy?: number; wrap?: boolean; sprite?: string; layer?: string } = {}) {
		const set = editor.requireSet();
		const src = set.sprites.find((s) => s.name === from);
		if (!src) throw new Error(`no sprite "${from}" in set "${set.name}"`);
		const t = target(sprite, layer);
		if (src.name === t.sprite.name)
			throw new Error(`stamp("${from}") would read and write the same sprite — clone_sprite it first`);
		const painted = blit(paintable(t.layer), flatten(src, set.grid, undefined, set.sprites), set.grid, dx, dy, wrap);
		return { sprite: t.sprite.name, layer: t.layer.name, from, painted };
	}),

	/**
	 * Stamp a flat motif onto a 2:1 iso face of the current sprite. `face` is `top` (diamond),
	 * `left` (the SW face, +1/2 slope) or `right` (the SE face, −1/2 slope) — the three `iso_box`
	 * draws. Same-set, same grid, like `stamp` — the source size *is* the face, no resample.
	 *
	 * `{ dx, dy }` is where source (0, 0) lands. For a box at `(cx, cy)` of height `h` that is
	 * `(cx - w, cy - h)` for `left`, `(cx, cy + w / 2 - h)` for `right` and `(cx, cy - w / 2 - h)`
	 * for `top` — **every one of them lifts by `h`**, the top face included: it is the ground
	 * diamond raised, so an anchor that forgets `h` lands the motif on the right face instead, at a
	 * shear that still looks plausible.
	 *
	 * `{ normals: true }` writes that face's label (`flat` / `SW` / `SE`) onto the `.n` sibling for
	 * every opaque projected pixel.
	 */
	project_face: mut(function (
		from: string,
		face: IsoFace,
		{ dx = 0, dy = 0, sprite, layer, normals }: { dx?: number; dy?: number; sprite?: string; layer?: string; normals?: boolean } = {}
	) {
		if (!ISO_FACES.includes(face))
			throw new Error(`project_face needs one of ${ISO_FACES.join(', ')} (got ${JSON.stringify(face)})`);
		const set = editor.requireSet();
		const src = set.sprites.find((s) => s.name === from);
		if (!src) throw new Error(`no sprite "${from}" in set "${set.name}"`);
		const t = target(sprite, layer);
		if (src.name === t.sprite.name)
			throw new Error(`project_face("${from}") would read and write the same sprite — clone_sprite it first`);
		assertAlbedo(t, normals);
		const px = flatten(src, set.grid, undefined, set.sprites);
		const painted = projectFace(paintable(t.layer), px, set.grid, face, dx, dy);
		if (normals) {
			const labels = new Uint8Array(set.grid * set.grid);
			const tag = ISO_FACE[face];
			for (let i = 0; i < px.length; i++) if (px[i]) labels[i] = tag;
			paintNormals(t, (n) => projectFace(n, labels, set.grid, face, dx, dy));
		}
		return { sprite: t.sprite.name, layer: t.layer.name, from, face, painted };
	}),

	/**
	 * Mirror half the sprite onto the other half. `from` names the half that is kept and copied:
	 * `reflect('left')` overwrites the right half with a mirror of the left. Draw one side, then
	 * reflect — far more reliable than hand-drawing a symmetric character twice.
	 */
	reflect: mut(function (from: Side, sprite?: string) {
		if (!SIDES.includes(from))
			throw new Error(`reflect needs one of ${SIDES.join(', ')} (got ${JSON.stringify(from)})`);
		const t = target(sprite);
		reflectHalf(paintable(t.layer), t.grid, from);
	}),

	/** Turn a sprite in steps of 30°, positive clockwise. See AGENTS.md §Painting. */
	rotate: mut(function (angle: number, { cx, cy, sprite, layer }: RotateOpts = {}) {
		const t = target(sprite, layer);
		const px = paintable(t.layer);
		const lost = spin(px, t.grid, angle, cx, cy);
		const mid = (t.grid - 1) / 2;
		return {
			sprite: t.sprite.name,
			layer: t.layer.name,
			angle,
			center: [cx ?? mid, cy ?? mid],
			solid: px.reduce((n, p) => n + (p === TRANSPARENT ? 0 : 1), 0),
			lost
		};
	}),

	/** Shift a sprite's pixels; anything pushed off the edge is dropped. */
	/**
	 * Shift a sprite's pixels. Anything pushed off the edge is dropped, unless `wrap` brings it back
	 * in on the opposite side — which is what scrolls a tile endlessly in place.
	 *
	 *   shift(4, 0)                       // 4px right, losing the right-hand column
	 *   shift(-2, 0, { wrap: true })      // scrolled, nothing lost
	 *   shift(0, 1, 'clouds')             // a named sprite, as before
	 */
	shift: mut(function (dx: number, dy: number, opts: string | { wrap?: boolean; sprite?: string; layer?: string } = {}) {
		// a bare string is the sprite, which is how every other painting verb spells it
		const o = typeof opts === 'string' ? { sprite: opts } : opts;
		const t = target(o.sprite, o.layer);
		slide(paintable(t.layer), t.grid, dx, dy, o.wrap ?? false);
	}),

	// ---- deleting --------------------------------------------------------
	// Iterative work needs a bin. Each of these reports what is left rather than nothing, so a script
	// can check its own tidying, and each moves the selection off whatever it just removed.

	/**
	 * Remove a sprite and its layers. Refuses while an animation still shows it, naming them, because
	 * a frame pointing at a sprite that is gone is dropped silently on the next load — you would lose
	 * the frame and never be told. `{ force: true }` removes those frames too, and says how many.
	 *
	 * It refuses for a linked layer showing it as well, and for the same reason: the layer would go
	 * on existing and quietly draw nothing. `{ force: true }` *bakes* those layers rather than
	 * deleting them — the picture is kept, which is what someone forcing this through wants, and
	 * dropping them could empty a stack that has to keep at least one layer.
	 */
	delete_sprite: mut(function (name: string, { force = false } = {}) {
		const set = editor.requireSet();
		const i = set.sprites.findIndex((s) => s.name === name);
		if (i < 0) throw new Error(`no sprite "${name}" in set "${set.name}"`);
		const used = set.animations.filter((a) => a.frames.some((f) => f.sprite === name));
		const shownBy = set.sprites.flatMap((sp) =>
			sp.layers.filter((l) => isLinked(l) && l.from === name).map((l) => `${sp.name}.${l.name}`)
		);
		if ((used.length || shownBy.length) && !force) {
			// each half of the message earns its place, so "drops those frames" never appears for a
			// sprite that no animation uses — a promise about something that is not there reads as a bug
			const uses = [
				used.length ? `frames in ${used.map((a) => `"${a.name}"`).join(', ')}` : '',
				shownBy.length ? `linked layers ${shownBy.join(', ')}` : ''
			].filter(Boolean);
			const fixes = [used.length ? 'drops those frames' : '', shownBy.length ? 'bakes those layers' : '']
				.filter(Boolean)
				.join(' and ');
			throw new Error(
				`"${name}" is still in use: ${uses.join(' and ')}. ` +
					`delete_sprite("${name}", { force: true }) ${fixes}.`
			);
		}
		let dropped = 0;
		for (const a of used) {
			const keep = a.frames.filter((f) => f.sprite !== name);
			dropped += a.frames.length - keep.length;
			a.frames = keep;
		}
		// baked before the sprite goes, since baking is exactly "resolve it while you still can"
		let baked = 0;
		for (const sp of set.sprites)
			sp.layers.forEach((l, li) => {
				if (!isLinked(l) || l.from !== name) return;
				sp.layers[li] = {
					name: l.name,
					pixels: shownAs(l, set.grid, set.sprites),
					...(l.hidden && { hidden: true })
				};
				baked++;
			});
		set.sprites.splice(i, 1);
		editor.stop(); // playback may have been sitting on a frame that no longer exists
		if (editor.sel.sprite === name)
			editor.sel = { ...editor.sel, sprite: set.sprites[0]?.name ?? '', layer: '' };
		return { deleted: name, framesDropped: dropped, layersBaked: baked, sprites: set.sprites.map((s) => s.name) };
	}),

	/** Remove a set, with every sprite and animation in it. */
	delete_set: mut(function (name: string) {
		const pkg = editor.requirePackage();
		const i = pkg.sets.findIndex((s) => s.name === name);
		if (i < 0) throw new Error(`no set "${name}" in package "${pkg.name}"`);
		const [gone] = pkg.sets.splice(i, 1);
		editor.stop();
		if (editor.sel.set === name) {
			const next = pkg.sets[0];
			editor.sel = {
				...editor.sel,
				set: next?.name ?? '',
				sprite: next?.sprites[0]?.name ?? '',
				layer: '',
				anim: next?.animations[0]?.name ?? ''
			};
		}
		return { deleted: name, sprites: gone.sprites.length, sets: pkg.sets.map((s) => s.name) };
	}),

	/** Remove a package and everything under it. `reset()` is still the way to empty the lot. */
	delete_package: mut(function (name: string) {
		const i = editor.packages.findIndex((p) => p.name === name);
		if (i < 0) throw new Error(`no package "${name}"`);
		const [gone] = editor.packages.splice(i, 1);
		editor.stop();
		// selectFirst lands on whatever is left, or clears the selection when nothing is
		if (editor.sel.pkg === name) {
			editor.sel = { pkg: '', set: '', sprite: '', anim: '', layer: '' };
			editor.selectFirst();
		}
		return { deleted: name, sets: gone.sets.length, packages: editor.packages.map((p) => p.name) };
	}),

	// ---- layers ----------------------------------------------------------
	// A sprite is a stack of layers composited bottom-to-top, and one layer is the ordinary case —
	// every sprite starts with a single `layer-0` and behaves exactly as it did before layers
	// existed. Painting always lands on the *active* layer; reading and exporting always show the
	// whole stack. There is no opacity and no blend mode: pixels are palette indices, so the only
	// blend there can be is paint-over, where index 0 is the hole.

	/** Add a layer above the active one and select it. Names itself `layer-1`, `layer-2`… if asked. */
	new_layer: mut(function (name?: string, { at, above, below, base }: { at?: 'top' | 'bottom'; above?: string; below?: string; base?: number | true } = {}) {
		const t = target();
		const sprite = t.sprite;
		const named = name ?? freeName(sprite.layers, `layer-${sprite.layers.length}`);
		taken(sprite.layers, named, 'layer');
		const made = newLayer(named, t.grid);
		const ground = readGround(base);
		if (ground !== undefined) made.base = ground;
		sprite.layers.splice(placeAt(t.sprite, t.layer.name, { at, above, below }), 0, made);
		editor.sel = { ...editor.sel, layer: named };
		return { sprite: sprite.name, layer: named, layers: sprite.layers.map((l) => l.name) };
	}),

	/**
	 * Show another sprite as a layer of this one, live. Repaint that sprite and every layer linked to
	 * it changes with it — which is the difference between this and `stamp`, and the reason a scene
	 * assembled out of links stays editable.
	 *
	 *   link_layer('tree')                                  // the tree, as a layer, at 0,0
	 *   link_layer('tree', { dx: 30 })                      // a second one, further along
	 *   link_layer('tree', { name: 'tree-2', dx: 60 })      // and move that one later
	 *
	 * Without a `name` every call adds another copy, named `tree`, `tree-2`… — that is how one drawing
	 * becomes a row of them. **With** an explicit `name` that already names a linked layer, this
	 * updates that one in place instead, keeping where it sits in the stack and whether it is hidden.
	 * So a script that builds a scene can be re-run and rebuilds exactly the same scene.
	 *
	 * Because it replaces rather than merges, `dx`, `dy` and `wrap` go back to `0`, `0` and `false`
	 * when you leave them out — the same defaults `stamp` takes, and unlike `set_effects`, which
	 * merges. A frame can still nudge a link on top of this: `set_animation`'s `layers` adds its `dx`
	 * to the one here, so `scroll_layer` drives a linked layer like any other. `base` is the one
	 * exception, because it is entity-ness rather than placement: updating in place keeps it — moving
	 * a link doesn't un-entity it — and `base: null` strips it, the same convention `set_layers`
	 * takes.
	 *
	 * Same set only, so both sprites share a grid. `copy_sprite` brings art in from another set first.
	 */
	link_layer: mut(function (from: string, { name, dx = 0, dy = 0, wrap = false, at, above, below, sprite, base }: { name?: string; dx?: number; dy?: number; wrap?: boolean; at?: 'top' | 'bottom'; above?: string; below?: string; sprite?: string; base?: number | true | null } = {}) {
		const ground = readGround(base);
		const t = target(sprite);
		const src = t.sprites.find((sp) => sp.name === from);
		// flatten draws a name it cannot resolve as nothing, on purpose. The *command* must not put
		// one there in the first place: a blank layer nobody can explain is the failure that costs an
		// afternoon, and this is the moment we still know it is a typo.
		if (!src)
			throw new Error(
				`no sprite "${from}" in this set (has ${t.sprites.map((sp) => sp.name).join(', ')})`
			);
		if (src.name === t.sprite.name)
			throw new Error(`"${t.sprite.name}" can't show itself — there would be nothing left to draw.`);
		if (links(src, t.sprites).has(t.sprite.name))
			throw new Error(
				`"${t.sprite.name}" can't show "${from}": "${from}" already shows "${t.sprite.name}" ` +
					`through another link, so the two would go round for ever with nothing to draw.`
			);
		// zeroes stay off the object: settle() charges no undo step when the document serialises
		// unchanged, and a `dx: 0` written here would not survive the round-trip through storage
		const geometry = {
			...(Math.round(dx) && { dx: Math.round(dx) }),
			...(Math.round(dy) && { dy: Math.round(dy) }),
			...(wrap && { wrap: true as const })
		};
		const existing = name ? t.sprite.layers.find((l) => l.name === name) : undefined;
		// `base` merges where the placement replaces: updating in place keeps it (an entity is not
		// un-entity-ed by moving), `null` strips it — set_layers' convention — and only a fresh link
		// starts without one when the call says nothing
		const finalBase =
			ground !== undefined
				? ground
				: existing && base === undefined
					? existing.base
					: undefined;
		const placed = { ...geometry, ...(finalBase !== undefined && { base: finalBase }) };
		if (existing) {
			if (!isLinked(existing))
				throw new Error(
					`"${name}" is a painted layer in "${t.sprite.name}" — link_layer would throw its ` +
						`pixels away. delete_layer("${name}") first if that is what you want.`
				);
			// in place, so the stack order and `hidden` survive a re-run. `at`/`above`/`below` are
			// ignored rather than honoured: keeping the position is the whole point of updating one.
			const i = t.sprite.layers.findIndex((l) => l.name === name);
			t.sprite.layers[i] = { name: existing.name, from, ...placed, ...(existing.hidden && { hidden: true }) };
			editor.sel = { ...editor.sel, layer: existing.name };
			return { sprite: t.sprite.name, layer: existing.name, from, ...placed, updated: true };
		}
		const named = name ?? freeName(t.sprite.layers, from);
		taken(t.sprite.layers, named, 'layer');
		t.sprite.layers.splice(placeAt(t.sprite, t.layer.name, { at, above, below }), 0, { name: named, from, ...placed });
		editor.sel = { ...editor.sel, layer: named };
		return { sprite: t.sprite.name, layer: named, from, ...placed, updated: false };
	}),

	/**
	 * Turn a linked layer into ordinary pixels — the picture it is showing, at the offset it is
	 * showing it, copied in and disconnected. The escape hatch for editing one instance of a repeated
	 * object without touching the others, and what `paint_pixel` points you at when you try to draw
	 * on a link. `flatten_sprite` is the whole-stack version.
	 */
	unlink_layer: mut(function (name?: string, { sprite }: { sprite?: string } = {}) {
		const t = target(sprite, name);
		if (!isLinked(t.layer))
			throw new Error(`"${t.layer.name}" is already a painted layer — there is no link to break`);
		const was = t.layer.from;
		const i = t.sprite.layers.findIndex((l) => l.name === t.layer.name);
		// the bake folds the link's dy into the pixels, so a ground row has to move with them
		const base = bakedBase(t.layer.base, t.layer.dy ?? 0, t.grid, t.grid);
		t.sprite.layers[i] = {
			name: t.layer.name,
			pixels: shownAs(t.layer, t.grid, t.sprites),
			...(t.layer.hidden && { hidden: true }),
			...(base !== undefined && { base })
		};
		return { sprite: t.sprite.name, layer: t.layer.name, was };
	}),

	/** Which layer painting lands on. Reading and exporting are unaffected — they show every layer. */
	select_layer: ro(function (name: string) {
		const t = target();
		layerOf(t.sprite, name); // throws with the stack when the name is wrong
		editor.sel = { ...editor.sel, layer: name };
		return name;
	}),

	/**
	 * Remove a layer and the pixels on it. Kept as its own verb rather than folded into `set_layers`
	 * because omitting a layer there destroys artwork, where omitting a frame from `set_animation`
	 * destroys nothing — that asymmetry is worth spelling out.
	 */
	delete_layer: mut(function (name: string) {
		const t = target();
		const sprite = t.sprite;
		if (sprite.layers.length === 1)
			throw new Error(`"${sprite.name}" is down to one layer — a sprite must keep at least one`);
		const i = sprite.layers.findIndex((l) => l.name === name);
		if (i < 0) throw new Error(`no layer "${name}" in sprite "${sprite.name}"`);
		sprite.layers.splice(i, 1);
		if (editor.sel.layer === name) editor.sel = { ...editor.sel, layer: '' };
		return { deleted: name, layers: sprite.layers.map((l) => l.name) };
	}),

	/**
	 * Hide a layer, or show it again with `hide_layer(name, false)`. Defaults to the active layer.
	 *
	 * A hidden layer keeps its pixels — it is skipped when the sprite is composited, not erased, and
	 * `flatten_sprite` is the only thing that discards one. Painting into a layer you hid still lands
	 * on it; you just cannot see it.
	 */
	hide_layer: mut(function (name?: string, on: boolean = true) {
		const t = target(undefined, name);
		// an ordinary property on a $state-proxied object, so this is tracked — unlike a pixel write.
		// Deleted rather than set false, so showing an already-visible layer serialises identically
		// and settle() charges no undo step for it. `hidden: false` would read as a change every time.
		if (on) t.layer.hidden = true;
		else delete t.layer.hidden;
		return { sprite: t.sprite.name, layer: t.layer.name, hidden: !!t.layer.hidden };
	}),

	/**
	 * Reorder, and show/hide several at once, in one call — the same replace-the-whole-list idiom as
	 * `set_animation`, so a reorder plus a hide is one undo step rather than three. For hiding a
	 * single layer, `hide_layer` is the short way round.
	 *
	 *   set_layers(['shadow', 'body', 'outline'])          // bottom to top
	 *   set_layers([{ name: 'sketch', hidden: true }, …])  // reorder and hide together
	 *
	 * Every existing layer must appear exactly once: this rearranges a stack, it never destroys one.
	 * Use `new_layer` / `delete_layer` to change what is in it. Entries also take `base`, which
	 * **merges** where `hidden` replaces: an entry that says nothing keeps the layer's ground row,
	 * and `base: null` is the one way back to scenery.
	 */
	set_layers: mut(function (layers: (string | { name: string; hidden?: boolean; base?: number | true | null })[]) {
		const t = target();
		const sprite = t.sprite;
		if (!Array.isArray(layers) || !layers.length) throw new Error('layers must be a non-empty array');
		const wanted = layers.map((l) => (typeof l === 'string' ? { name: l } : l));
		const names = wanted.map((l) => l.name);
		if (new Set(names).size !== names.length) throw new Error('a layer is listed twice');
		const have = sprite.layers.map((l) => l.name);
		const missing = have.filter((n) => !names.includes(n));
		if (missing.length)
			throw new Error(
				`set_layers must list every layer — "${missing.join('", "')}" left out. Use delete_layer to remove one.`
			);
		// resolve against the live layers before reassigning, so an unknown name throws with nothing
		// half-applied
		const next = wanted.map((l) => {
			const found = layerOf(sprite, l.name);
			// rebuild rather than mutate `hidden` in place: it has to land in the serialised document
			// either way, and this keeps the buffer identity (the canvas reads it) while dropping the
			// key entirely when false, so a no-op reorder serialises unchanged and costs no undo step.
			// Spread everything else — naming `pixels` here would silently unlink every linked layer
			// the moment anyone reordered the stack.
			const { hidden: _was, base: had, ...rest } = found;
			// `base` merges where `hidden` replaces: an entry that says nothing about it keeps what the
			// layer had, so a plain reorder cannot silently turn an entity back into scenery. `null` is
			// the explicit opposite — back to scenery — because absent already spends "leave it alone".
			const ground = readGround(l.base);
			return {
				...rest,
				...(l.hidden && { hidden: true as const }),
				...(ground !== undefined && { base: ground }),
				...(l.base !== null && ground === undefined && had !== undefined && { base: had })
			};
		});
		sprite.layers = next;
		return { sprite: sprite.name, layers: next.map((l) => (l.hidden ? `${l.name} (hidden)` : l.name)) };
	}),

	/**
	 * Repeat a layer's leftmost `period` columns across the whole grid, replacing what is there.
	 *
	 *   tile_layer('trees', { period: 32 })    // draw one tree, get four
	 *
	 * Draw one motif inside `[0, period)` and this makes the rest. It also makes the layer's repeat a
	 * *guarantee*, which is what `scroll_layer` needs: authoring a period by hand fails silently,
	 * because a motif overrunning its period by two pixels has no counterpart at the far edge and
	 * quietly doubles the true repeat — turning a legal speed into a refused one for reasons nothing
	 * on screen explains.
	 *
	 * `period` must divide the grid; `from` picks a different source window.
	 */
	tile_layer: mut(function (layer?: string, { period, from = 0, sprite }: { period: number; from?: number; sprite?: string } = {} as any) {
		const t = target(sprite, layer);
		const px = paintable(t.layer);
		const copies = tileAcross(px, t.grid, period, from);
		// read the repeat back rather than trusting the argument — this is the number scroll_layer
		// will measure, so returning it closes the loop between the two commands
		return { sprite: t.sprite.name, layer: t.layer.name, period, copies, repeatsEvery: periodOf(px, t.grid) };
	}),

	/**
	 * Scroll one layer across an animation — parallax without doing the modular arithmetic yourself.
	 *
	 *   scroll_layer('fuji', { speed: -2 })     // far away, drifts
	 *   scroll_layer('road', { speed: -16 })    // underfoot, races
	 *
	 * Writes `dx: speed * i` into every frame, and `dy: 0` so a leftover `move_layers` pan is put
	 * back rather than quietly kept. Other layers' arrangements are left alone. `speed` is px per
	 * frame and signed: negative scrolls left, which is what a rider moving right sees.
	 *
	 * **It refuses a scroll that would not loop.** A layer moving `s` px over `n` frames travels
	 * `n·s`, and unless that is a whole number of the art's own repeats the last frame cuts back to
	 * the first mid-tile and the scene visibly jumps. That is invisible in any one frame and glaring
	 * the moment it plays, so it is an error with the speeds that *do* work, rather than a surprise.
	 * `{ seamless: false }` allows it anyway.
	 *
	 * The repeat is measured from the pixels, so it costs nothing to be right: art that tiles every
	 * 32px is detected as 32, and art with no repeat counts as one repeat per screen.
	 */
	scroll_layer: mut(function (layer: string, { speed, animation, sprite, wrap = true, seamless = true }: { speed: number; animation?: string; sprite?: string; wrap?: boolean; seamless?: boolean }) {
		if (!Number.isFinite(speed)) throw new Error('scroll_layer needs a numeric speed in px per frame');
		const anim = animOf(animation);
		if (!anim.frames.length) throw new Error(`animation "${anim.name}" has no frames to scroll`);
		const t = target(sprite);
		const l = layerOf(t.sprite, layer);
		const n = anim.frames.length;
		// measured on the pixels as drawn, so a linked layer scrolls like any other — linking a tiled
		// motif and then parallaxing it is the point. A link's own dx is a constant horizontal shift
		// and cannot change a horizontal period, so it does not enter into this.
		const p = periodOf(shownAs(l, t.grid, t.sprites), t.grid);
		// a step that is a whole number of repeats lands on identical pixels every frame, and `loops`
		// waves it through because a layer that never moves trivially ends where it started. Caught
		// first, since the seamless check below can only ever say yes to it
		if (!moves(p, speed) && seamless)
			throw new Error(
				`"${layer}" repeats every ${p}px, so scrolling it ${Math.abs(Math.round(speed))}px per frame ` +
					`moves it exactly ${Math.abs(Math.round(speed)) / p} whole repeat(s) each frame and every frame ` +
					`lands on identical pixels — the layer would sit perfectly still. Use a speed that is not a ` +
					`multiple of ${p}, or tile the layer with a larger { period } so a step is a fraction of the ` +
					`repeat. { seamless: false } allows it.`
			);
		const ok = loops(p, speed, n);
		if (!ok && seamless) {
			const step = scrollStep(p, n);
			const atThisSpeed = frameStep(p, speed);
			throw new Error(
				`"${layer}" repeats every ${p}px and would travel ${n * Math.abs(speed)}px over ${n} frames, ` +
					`which is not a whole number of repeats — the loop would jump. Either ` +
					`change speed to a multiple of ${step} (${[1, 2, 3].map((k) => (speed < 0 ? -k * step : k * step)).join(', ')}…), ` +
					`or keep ${speed} and use a frame count that is a multiple of ${atThisSpeed} ` +
					`(${[1, 2, 3].map((k) => k * atThisSpeed).join(', ')}…). ` +
					`{ seamless: false } allows the jump.`
			);
		}
		anim.frames = anim.frames.map((f, i) =>
			patchEffects(f, { layers: { [layer]: { dx: Math.round(speed) * i, dy: 0, wrap } } })
		);
		editor.stop();
		return { animation: anim.name, layer, speed, frames: n, repeatsEvery: p, seamless: ok };
	}),

	/**
	 * Walk one layer, or a whole group of them, along a path across an animation — a camera over a
	 * scene bigger than the canvas, or a prop with corners in its route.
	 *
	 *   move_layers(cells, { path: [[0,0], [1,0], [1,1], [0,1], [0,0]], unit: 128 })   // closed 2x2: 4 frames
	 *   move_layers('skel', { path: [[8,8], [40,8], [40,48]], animation: 'patrol' })   // one prop, three legs
	 *
	 * `scroll_layer` is for a layer that repeats and must loop; this is for one that does not and has
	 * to *arrive*. It writes `dx` **and `dy`** — the axis a scroll never had — into every frame for
	 * every layer named, so a rig of section links all carrying the same offset moves as one camera.
	 *
	 * `unit` scales the whole path, so a route can be said in sections rather than pixels: at
	 * `unit: 128`, `[0.5, 0]` is half a section east. Rounding happens once, at the end, so fractions
	 * do not drift. `path` is where the **layers** go — a camera is the negative of where the camera
	 * goes, since moving the view east slides the map west.
	 *
	 * A **closed** path (last waypoint === first) stops one step short of home, so the loop closes
	 * instead of holding frame 0 twice — a 5-point tour is 4 frames, one per side. An **open** one
	 * lands on its last waypoint at the last frame and comes back `closed: false`, which is the tour
	 * that visibly snaps back on playback. Matching waypoints to frames is that open path: it hops
	 * cell by cell. Repeat a waypoint to hold there — a duplicate is a segment with nowhere to go.
	 *
	 * It refuses a path that never moves, for the reason `scroll_layer` refuses a frozen scroll: every
	 * frame identical is invisible in a still, invisible in the return value, and reads on playback as
	 * an animation nobody wired up. Usually it means `unit` was left at 1.
	 *
	 * `wrap` is off unless asked, because a rig of map sections must not wrap — each one would repeat
	 * its own copy instead of yielding to its neighbour. It is written on every frame either way, the
	 * way `cycle_layers` writes `hidden`, so a rig left wrapping by an earlier `scroll_layer` is put
	 * back rather than quietly kept.
	 */
	move_layers: mut(function (names: string | string[], { path, unit = 1, animation, sprite, wrap = false, seamless = true }: { path: [number, number][]; unit?: number; animation?: string; sprite?: string; wrap?: boolean; seamless?: boolean }) {
		const list = Array.isArray(names) ? names : [names];
		if (!list.length || list.some((n) => typeof n !== 'string' || !n))
			throw new Error('move_layers needs a layer name, or a list of them');
		if (!Array.isArray(path) || !path.length)
			throw new Error('move_layers needs a path: [[x, y], [x, y]…], in whatever unit you count in');
		const route: Waypoint[] = path.map((p, i) => {
			if (!Array.isArray(p) || p.length !== 2 || !p.every((n) => Number.isFinite(n)))
				throw new Error(`waypoint ${i} of the path is not an [x, y] pair of numbers`);
			return [Number(p[0]), Number(p[1])] as Waypoint;
		});
		if (!Number.isFinite(unit)) throw new Error('move_layers unit must be a number of pixels per path step');
		const anim = animOf(animation);
		if (!anim.frames.length) throw new Error(`animation "${anim.name}" has no frames to move over`);
		const t = target(sprite);
		for (const n of list) layerOf(t.sprite, n); // throws with the stack before anything is written
		const n = anim.frames.length;
		// every frame's offset resolved first, so the still check below reads the pixels that will
		// actually be written rather than the waypoints they came from — a path can move and still round
		// to one offset, which is the failure that looks like a layer nobody animated
		const at = anim.frames.map((_, i) => {
			const [x, y] = pathAt(route, i, n);
			return { dx: Math.round(x * unit), dy: Math.round(y * unit) };
		});
		if (n > 1 && seamless && at.every((p) => p.dx === at[0].dx && p.dy === at[0].dy))
			throw new Error(
				`this path writes the same offset (${at[0].dx}, ${at[0].dy}) into all ${n} frames, so the ` +
					`layer(s) would sit perfectly still. At unit ${unit} the whole route spans less than a pixel — ` +
					`either spread the waypoints, or raise unit (a path counted in map sections wants the grid ` +
					`size, unit: ${t.grid}). { seamless: false } allows it.`
			);
		anim.frames = anim.frames.map((f, i) =>
			patchEffects(f, {
				layers: Object.fromEntries(list.map((nm) => [nm, { ...at[i], wrap }]))
			})
		);
		editor.stop();
		return {
			animation: anim.name,
			layers: list.length,
			frames: n,
			unit,
			from: at[0],
			to: at[n - 1],
			// false is the tour that cuts back to the start on loop. Reported rather than refused: unlike a
			// parallax scroll, a one-way pan is a finished thing you may well be exporting as a sheet
			closed: closes(route)
		};
	}),

	/**
	 * Show one of a ring of layers per frame — a pedal stroke, a walk cycle, a flame. The pose
	 * counterpart to `scroll_layer`, and the other half of what an animation needs.
	 *
	 *   cycle_layers(['pose-0','pose-1','pose-2','pose-3'])          // one per frame, round and round
	 *   cycle_layers(['step-a','step-b'], { every: 4 })              // held four frames each
	 *
	 * Every listed layer is set explicitly per frame — shown when its turn comes, hidden otherwise —
	 * so running it twice with a different order does not leave a stale pose visible. Layers not
	 * listed are untouched.
	 *
	 * Refuses a ring that would not close, for the same reason `scroll_layer` does: land mid-cycle
	 * and the loop cuts back with the legs in the wrong place.
	 */
	cycle_layers: mut(function (names: string[], { animation, every = 1, sprite, seamless = true }: { animation?: string; every?: number; sprite?: string; seamless?: boolean } = {}) {
		if (!Array.isArray(names) || names.length < 2)
			throw new Error('cycle_layers needs at least two layer names to cycle between');
		const anim = animOf(animation);
		if (!anim.frames.length) throw new Error(`animation "${anim.name}" has no frames to cycle over`);
		const t = target(sprite);
		for (const n of names) layerOf(t.sprite, n); // throws with the stack before anything is written
		const n = anim.frames.length;
		const ok = cycles(n, names.length, every);
		if (!ok && seamless) {
			const per = names.length * Math.max(1, Math.trunc(every));
			throw new Error(
				`${names.length} layers held ${every} frame(s) each is a ${per}-frame cycle, which does not ` +
					`divide ${n} frames — the loop would cut back mid-cycle. Use a frame count that is a ` +
					`multiple of ${per} (${[1, 2, 3].map((k) => k * per).join(', ')}…), or { seamless: false }.`
			);
		}
		anim.frames = anim.frames.map((f, i) => {
			const shown = names[poseAt(i, names.length, every)];
			const view = Object.fromEntries(names.map((nm) => [nm, { hidden: nm !== shown }]));
			return patchEffects(f, { layers: view });
		});
		editor.stop();
		return { animation: anim.name, layers: names.length, every, frames: n, seamless: ok };
	}),

	/**
	 * Collapse a sprite's layers into one, as they look composited — the way back to simple sprite
	 * mode, and the escape hatch for anything downstream that would rather not think about layers.
	 * Hidden layers are dropped, not merged: they are hidden.
	 *
	 * Linked layers bake along with everything else — afterwards this sprite has its own pixels and
	 * stops following whatever it was showing. `unlink_layer` is the one-layer version.
	 */
	flatten_sprite: mut(function (sprite?: string) {
		const t = target(sprite);
		const was = t.sprite.layers.length;
		t.sprite.layers = [{ name: BASE, pixels: seen(t) }];
		editor.sel = { ...editor.sel, layer: BASE };
		return { sprite: t.sprite.name, was, layers: [BASE] };
	}),

	// ---- copying ---------------------------------------------------------
	// All of these read from a named source and land in whatever is selected, with an optional `to`
	// name, and select what they made.

	/**
	 * Duplicate a whole set into the active package, sprites and animations and all.
	 *
	 *   copy_set('hero')                            // hero-2, animations included
	 *   copy_set('hero', { animations: false })     // the sprites on their own
	 *   copy_set('hero', { from: { pkg: 'old' }, to: 'villain' })
	 */
	copy_set: mut(function (name: string, { from = {}, to, animations = true }: { from?: { pkg?: string }; to?: string; animations?: boolean } = {}) {
		const pkg = editor.requirePackage();
		const src = source(name, from.pkg);
		// readSet(setPayload(x)) is the deep copy: setPayload builds fresh layer objects and plain
		// pixel arrays, and readSet rebuilds every fx/trail/transition through its validators. Neither
		// half alone is enough — setPayload's frames still point at the live effect objects.
		const copy = storage.readSet(storage.setPayload(src))!;
		if (!animations) copy.animations = [];
		// renamed after readSet, which validates the name it was given
		copy.name = to ? (taken(pkg.sets, to, 'set'), to) : freeName(pkg.sets, src.name);
		editor.stop();
		pkg.sets.push(copy);
		editor.sel = { pkg: pkg.name, set: copy.name, sprite: copy.sprites[0]?.name ?? '', layer: '', anim: copy.animations[0]?.name ?? '' };
		return { set: copy.name, grid: copy.grid, sprites: copy.sprites.length, animations: copy.animations.map((a) => a.name) };
	}),

	/**
	 * Copy a sprite into the active set, layers and all.
	 *
	 *   copy_sprite('idle', { to: 'crouch' })                    // within the set
	 *   copy_sprite('hero', { from: { set: 'icons16' } })        // from a 16 set into a 32 one
	 *
	 * Across sets the grids have to be compatible, and that means **larger only**: a 16x16 goes into
	 * a 32x32 as an exact 2x2 block per pixel, with nothing resampled and no colour invented. The
	 * other direction has to pick one winner per block, which eats every one-pixel highlight, so it
	 * throws instead. `export_png` then `import_image(png, { pixel: true })` is the way down, and it
 * resamples properly.
	 */
	copy_sprite: mut(function (name: string, { from = {}, to }: { from?: { set?: string; pkg?: string }; to?: string } = {}) {
		const set = editor.requireSet();
		const src = source(from.set, from.pkg);
		const sprite = src.sprites.find((s) => s.name === name);
		if (!sprite) throw new Error(`no sprite "${name}" in set "${src.name}"`);
		if (src.grid > set.grid)
			throw new Error(
				`can't copy a ${src.grid}x${src.grid} sprite into a ${set.grid}x${set.grid} set — upscale only. ` +
					`export_png() it and import_image(png, { pixel: true }) it back to go smaller.`
			);
		const named = to ? (taken(set.sprites, to, 'sprite'), to) : freeName(set.sprites, name);
		// set identity, not grid size: a same-set copy keeps its links live, and one that crosses sets
		// bakes them, because `from` would otherwise name a stranger in the destination or nothing
		set.sprites.push(copyOfSprite(sprite, named, src.grid, set.grid, src.sprites, src === set));
		editor.stop();
		editor.sel = { ...editor.sel, sprite: named, layer: '' };
		return { sprite: named, from: src.grid, to: set.grid, layers: sprite.layers.length };
	}),

	/**
	 * Duplicate an animation inside its set. Same set only, and that restriction is load-bearing: a
	 * frame names a sprite, and `readFrames` *silently drops* a frame whose sprite it cannot find, so
	 * a cross-set version would hand back a quietly shorter animation rather than an error.
	 */
	copy_animation: mut(function (name: string, { to }: { to?: string } = {}) {
		const set = editor.requireSet();
		const src = animOf(name);
		const named = to ? (taken(set.animations, to, 'animation'), to) : freeName(set.animations, name);
		// through readFrames for a real deep copy: a spread would share the fx objects
		const frames = storage.readFrames(src.frames, new Set(set.sprites.map((s) => s.name)));
		set.animations.push({ name: named, frames });
		editor.stop();
		editor.sel = { ...editor.sel, anim: named };
		return { animation: named, frames: frames.length };
	}),

	/**
	 * Copy frames from one animation into another in the same set, effects and all.
	 *
	 *   copy_frames('walk')                              // all of them, onto the active animation
	 *   copy_frames('walk', { which: [0, 1], at: 0 })    // two frames, spliced in at the front
	 *   copy_frames('walk', { to: 'walk', which: 2 })    // same list — how you duplicate one frame
	 *
	 * `which` is an index, a list of them, or `'*'`; `at` is where they land, appending by default.
	 */
	copy_frames: mut(function (name: string, { which = '*', to, at }: { which?: number | number[] | '*'; to?: string; at?: number } = {}) {
		const src = animOf(name);
		const dest = animOf(to);
		if (!src.frames.length) throw new Error(`animation "${src.name}" has no frames`);
		const picked = selection.targetFrames(src.frames.length, which).map((i) => src.frames[i]);
		const known = new Set(editor.requireSet().sprites.map((s) => s.name));
		const frames = storage.readFrames(picked, known); // deep copy, same as copy_animation
		const index = at === undefined ? dest.frames.length : at;
		if (!Number.isInteger(index) || index < 0 || index > dest.frames.length)
			throw new Error(`at ${at} is outside 0..${dest.frames.length}`);
		dest.frames.splice(index, 0, ...frames);
		editor.stop();
		editor.sel = { ...editor.sel, anim: dest.name };
		return { animation: dest.name, copied: frames.length, frames: dest.frames.length };
	}),

	/**
	 * Copy a layer into the active sprite. Within the set, so the grids already match — to move
	 * artwork between sets, copy the sprite.
	 */
	copy_layer: mut(function (name: string, { from, to }: { from?: string; to?: string } = {}) {
		const dest = target().sprite;
		const src = from ? target(from).sprite : dest;
		const layer = layerOf(src, name);
		const named = to ? (taken(dest.layers, to, 'layer'), to) : freeName(dest.layers, name);
		// A link copies as a link — that is the second way to repeat an object, next to link_layer.
		// It is also the back door into a loop link_layer would refuse, so it gets the same check.
		if (isLinked(layer)) {
			const sprites = editor.requireSet().sprites;
			const shows = sprites.find((sp) => sp.name === layer.from);
			if (layer.from === dest.name || (shows && links(shows, sprites).has(dest.name)))
				throw new Error(
					`"${name}" shows "${layer.from}", so copying it into "${dest.name}" would make ` +
						`"${dest.name}" show itself — nothing would be left to draw.`
				);
		}
		dest.layers.push(
			isLinked(layer)
				? { ...layer, name: named }
				: { name: named, pixels: layer.pixels.slice(), ...(layer.hidden && { hidden: true }) }
		);
		editor.sel = { ...editor.sel, layer: named };
		return { sprite: dest.name, layer: named, layers: dest.layers.map((l) => l.name) };
	}),

	// ---- animation -------------------------------------------------------
	/**
	 * A set can hold as many animations as you like, all over the same sprites — that is how one
	 * body frame ends up in both `walk` and `hurt`.
	 */
	new_animation: mut(function (name: string) {
		const set = editor.requireSet();
		taken(set.animations, name, 'animation');
		set.animations.push({ name, frames: [] });
		editor.stop();
		editor.sel = { ...editor.sel, anim: name };
		return name;
	}),

	select_animation: ro(function (name: string) {
		const set = editor.requireSet();
		if (!set.animations.some((a) => a.name === name))
			throw new Error(`no animation "${name}" in set "${set.name}"`);
		editor.stop();
		editor.sel = { ...editor.sel, anim: name };
		return name;
	}),

	/** Removes the frame list only — the sprites it referenced are untouched. */
	delete_animation: mut(function (name: string) {
		const set = editor.requireSet();
		const i = set.animations.findIndex((a) => a.name === name);
		if (i < 0) throw new Error(`no animation "${name}" in set "${set.name}"`);
		set.animations.splice(i, 1);
		editor.stop();
		if (editor.sel.anim === name)
			editor.sel = { ...editor.sel, anim: set.animations[0]?.name ?? '' };
		return { deleted: name, animations: set.animations.map((a) => a.name) };
	}),

	/**
	 * Replace an animation's frames. Targets the active animation, or `name`; either way it is
	 * created if it isn't there yet, so a fresh set needs no ceremony.
	 *
	 *   set_animation([{ sprite: 'crouch', ms: 120 },
	 *                  { sprite: 'jump', ms: 200, fx: { flipX: true, hue: 'red' } },
	 *                  { sprite: 'spin', ms: 80, trail: { frames: 5, fade: 0.6 } },
	 *                  { sprite: 'land', ms: 300, transition: 'scan-down' }])
	 *
	 * All three are applied when the frame is drawn, never to the sprite itself:
	 *
	 * - `fx` — `invert`, `hue` (red/green/blue/cyan/yellow/magenta), `rotate` (multiple of 30, about
	 *   the grid centre), `dx`/`dy`, `flipX`, `flipY`
	 * - `trail` — the frames before this one drawn underneath it, dimmed: `{ frames, fade }`, or
	 *   just `trail: 5` for the default fade of 0.6. Each ghost keeps its own `fx`, so a trail
	 *   behind a hue-cycling frame fades back through the earlier colours
	 * - `transition` — plays over the frame's own `ms`: scan-down, scan-up, vanish, or silhouette
	 *   (the frame flattened to one colour with the next one dissolving in over it;
	 *   `{ kind: 'silhouette', color }` picks the colour)
	 *
	 * See docs/animation.md for the full rules.
	 */
	set_animation: mut(function (frames: Frame[], name?: string) {
		const set = editor.requireSet();
		if (!Array.isArray(frames) || !frames.length) throw new Error('frames must be a non-empty array');
		for (const f of frames) {
			if (!set.sprites.some((s) => s.name === f.sprite))
				throw new Error(`no sprite "${f.sprite}" in set "${set.name}"`);
			if (!(f.ms > 0)) throw new Error(`frame "${f.sprite}" needs a positive ms`);
			if (f.transition && !readTransition(f.transition))
				throw new Error(
					`frame "${f.sprite}" has an unknown transition (use ${TRANSITIONS.join(', ')})`
				);
			if (f.trail !== undefined && !readTrail(f.trail))
				throw new Error(
					`frame "${f.sprite}" has a bad trail — use a frame count, or { frames, fade } with 0 < fade < 1`
				);
			try {
				if (f.fx != null) readFx(f.fx, { strict: true });
				if (f.layers !== undefined && !readArrangement(f.layers, { strict: true }))
					throw new Error(
						`bad layers arrangement — use { layerName: { dx, dy, wrap, hidden } }, or { layerName: dx }`
					);
			} catch (e) {
				throw new Error(`frame "${f.sprite}": ${e instanceof Error ? e.message : e}`);
			}
			// A key we do not know is nearly always a near-miss for one we do — `layer` for `layers`
			// being the obvious one. Dropping it silently taught nothing at precisely the moment
			// something needed teaching, so it is an error now.
			const stray = Object.keys(f).filter((k) => !FRAME_KEYS.has(k));
			if (stray.length)
				throw new Error(
					`frame "${f.sprite}" has unknown key${stray.length > 1 ? 's' : ''} ${stray.map((k) => `"${k}"`).join(', ')} — a frame takes ${[...FRAME_KEYS].join(', ')}`
				);
		}
		const into = selection.targetAnimation(
			set.animations.map((a) => a.name),
			name,
			editor.sel.anim
		);
		if (!into.exists) set.animations.push({ name: into.name, frames: [] });
		// read it back rather than keeping the pushed object: only the $state proxy is observed
		const anim = set.animations.find((a) => a.name === into.name)!;
		// through the same validator the format uses, so an fx that survives here survives a reload
		anim.frames = storage.readFrames(frames, new Set(set.sprites.map((s) => s.name)));
		editor.stop();
		editor.sel = { ...editor.sel, anim: anim.name };
		return anim.frames.length;
	}),

	/**
	 * Change the effects on frames that already exist, without rewriting the whole list.
	 *
	 *   set_effects(3, { fx: { invert: true } })          // one frame
	 *   set_effects('*', { trail: 5 })                    // every frame of the animation
	 *   set_effects('*', { fx: null, transition: null })  // clear them everywhere
	 *   set_effects([0, 2, 4], { fx: { hue: 'red' } })    // a few
	 *
	 * `target` is a frame index, a list of them, or `'*'`. In the patch, a field left out is left
	 * alone, `null` clears it, and an object is merged into what is there — so setting `hue` keeps
	 * the `flipX` next to it, and `{ fx: { invert: false } }` turns just that one off.
	 *
	 * One call is one undo step, however many frames it touches. This is what the timeline's effect
	 * tray calls, so anything you can do there you can do from here and the other way round.
	 */
	set_effects: mut(function (
		target: number | number[] | '*',
		patch: EffectPatch,
		animation?: string
	) {
		const set = editor.requireSet();
		const anim = animation
			? set.animations.find((a) => a.name === animation)
			: editor.requireAnimation();
		if (!anim) throw new Error(`no animation "${animation}" in set "${set.name}"`);
		if (!anim.frames.length) throw new Error(`animation "${anim.name}" has no frames`);
		if (!patch || typeof patch !== 'object') throw new Error('patch must be an object');

		const at = selection.targetFrames(anim.frames.length, target);
		for (const i of at) anim.frames[i] = patchEffects(anim.frames[i], patch);
		return { animation: anim.name, frames: at.length };
	}),

	play: ro(() => editor.play()),
	/** Hold on the current frame. It stays on the canvas, and stays editable unless it has effects. */
	pause: ro(() => editor.pause()),
	stop: ro(() => editor.stop()),
	/** Advance one frame (or back with a negative delta), pausing where it lands. */
	step: ro((delta = 1) => editor.step(delta)),
	/** Jump to one frame by index and hold there — the way to inspect a single frame. */
	view_frame: ro((i: number) => editor.viewFrame(i)),

	// ---- export ----------------------------------------------------------
	/**
	 * Derive a normal map from the sprite's own silhouette: flat across the middle, turning outward
	 * at the edges. Written to a sibling sprite named `<name>.n`, which is the convention every
	 * normal-map export looks for.
	 *
	 *   normals_from_sprite();              // the selected sprite
	 *   normals_from_sprite('*');           // every sprite in the set that is not itself a map
	 *
	 * `strength` is the **bevel threshold**, not a depth — every direction the map can hold sits at
	 * the same tilt, so turning it up bevels more of the sprite rather than steepening what is
	 * already bevelled. `blur` is how far in from the edge the bevel reaches.
	 *
	 * Re-running overwrites the existing map rather than making a second one: a `.n-2` would be an
	 * orphan, since every exporter goes looking for `.n`.
	 */
	normals_from_sprite: mut(function (
		sprite?: string,
		{ strength = 1, blur = 2, to }: { strength?: number; blur?: number; to?: string } = {}
	) {
		const set = editor.requireSet();
		if (!(strength > 0)) throw new Error(`strength must be above 0, got ${strength}`);
		if (!Number.isInteger(blur) || blur < 0 || blur > 8)
			throw new Error(`blur must be a whole number from 0 to 8, got ${blur}`);
		if (sprite === '*' && to) throw new Error('`to` names one sprite, so it cannot be used with *');

		const wanted =
			sprite === '*'
				? set.sprites.filter((s) => !s.name.endsWith('.n')).map((s) => s.name)
				: [target(sprite).sprite.name];

		const made = wanted.map((name) => {
			const t = target(name);
			const { labels, painted } = normalsOf(seen(t), t.grid, { strength, blur });
			const named = to ?? `${name}.n`;
			const existing = set.sprites.find((s) => s.name === named);
			if (existing) existing.layers = [{ name: BASE, pixels: labels }];
			else set.sprites.push({ name: named, layers: [{ name: BASE, pixels: labels }] });
			return { sprite: named, from: name, painted };
		});
		editor.sel = { ...editor.sel, sprite: made[made.length - 1].sprite, layer: BASE };
		return sprite === '*' ? made : made[0];
	}),

	/**
	 * A normal map as a PNG, with its direction labels translated to true normal RGB — the one place
	 * that translation happens, and the reason the stored sprite is not itself a normal map.
	 *
	 * Defaults to the OpenGL convention (green is up), which is what Godot and Unity URP 2D expect.
	 * `flipY: true` gives the DirectX convention instead.
	 */
	export_normal_map: ro(async function ({
		sprite,
		scale = 8,
		flipY = false,
		download = false
	}: { sprite?: string; scale?: number; flipY?: boolean; download?: boolean } = {}) {
		const name = target(sprite).sprite.name;
		const base = name.endsWith('.n') ? name.slice(0, -2) : name;
		const t = target(`${base}.n`);
		const url = await ex.toNormalPNG(seen(t), t.grid, scale, flipY);
		if (download) browser.download(url, `${ex.safeFile(base)}_n.png`);
		return url;
	}),

	/**
	 * A self-contained HTML page that lights the sprite with its normal map, cursor as the light.
	 *
	 * A normal map PNG tells a human nothing — "it exported" and "it is correct" look the same. Drag
	 * the light here and the shading swings with it, or it does not and the map is wrong.
	 */
	export_lit: ro(async function ({
		animation,
		sprite,
		zoom = 12,
		download = false
	}: { animation?: string; sprite?: string; zoom?: number; download?: boolean } = {}) {
		const set = editor.requireSet();
		// a still sprite is a one-frame animation, so there is one code path rather than two
		const frames =
			sprite || !(animation || editor.anim)
				? [{ sprite: (() => { const n = target(sprite).sprite.name; return n.endsWith('.n') ? n.slice(0, -2) : n; })(), ms: 1 }]
				: animOf(animation).frames;
		if (!frames.length) throw new Error('that animation has no frames');
		const art = await ex.toSpritesheet(set.sprites, frames, set.grid, { scale: 1, image: 'a.png' });
		const map = await ex.toSpritesheet(set.sprites, ex.normalFrames(set.sprites, frames), set.grid, {
			cols: art.meta.cols,
			scale: 1,
			transitions: false,
			colors: ex.normalColorTable(),
			normals: true,
			image: 'n.png'
		});
		const name = sprite ? frames[0].sprite : (animation ?? editor.anim?.name ?? 'sprite');
		const html = ex.toLitHTML(art.url, map.url, {
			frames: art.meta.frames.map((f) => ({ x: f.x, y: f.y, ms: f.ms })),
			cell: art.meta.frameWidth,
			title: `${set.name}/${name}`,
			file: ex.safeFile(name),
			zoom
		});
		if (download)
			browser.downloadBlob(new Blob([html], { type: 'text/html' }), `${ex.safeFile(name)}-lit.html`);
		return { name, frames: frames.length, html };
	}),

	export_svg: ro(function ({ sprite, scale = 1, download = false } = {} as any) {
		const t = target(sprite);
		const svg = ex.toSVG(seen(t), t.grid, scale); // display, not edit: the whole stack
		if (download) browser.download(svg, `${t.sprite.name}.svg`);
		return svg;
	}),

	export_png: ro(async function ({ sprite, scale = 8, download = false, show = false } = {} as any) {
		const t = target(sprite);
		const url = await ex.toPNG(seen(t), t.grid, scale); // display, not edit: the whole stack
		if (download) browser.download(url, `${t.sprite.name}.png`);
		if (show) browser.show(url, t.sprite.name);
		return url;
	}),

	/**
	 * Every frame of an animation as one numbered PNG grid — the whole loop in a single look.
	 *
	 *   await contact_sheet({ download: true })        // save it
	 *   await contact_sheet({ cols: 8, scale: 1 })     // a wider, smaller sheet
	 *
	 * Playback shows one frame at a time and a screenshot catches whichever was up, so a fault in
	 * frame 9 stays invisible until it goes past. On a sheet it is obvious at a glance.
	 */
	contact_sheet: ro(async function ({ animation, cols = 4, scale = 2, gap = 4, effects = true, transitions = true, download = false, show = false }: { animation?: string; cols?: number; scale?: number; gap?: number; effects?: boolean; transitions?: boolean; download?: boolean; show?: boolean } = {}) {
		const set = editor.requireSet();
		const anim = animOf(animation);
		if (!anim.frames.length) throw new Error(`animation "${anim.name}" has no frames`);
		const url = await ex.toContactSheet(set.sprites, anim.frames, set.grid, { cols, scale, gap, effects, transitions });
		if (download) browser.download(url, `${ex.safeFile(set.name)}-${ex.safeFile(anim.name)}-sheet.png`);
		if (show) browser.show(url, `${anim.name} — ${anim.frames.length} frames`);
		return { animation: anim.name, frames: anim.frames.length, cols: Math.min(cols, anim.frames.length), url };
	}),

	/**
	 * One animation as a packed strip PNG plus its frame map — what a game engine loads.
	 *
	 *   await export_spritesheet({ download: true })      // walk-sheet.png and walk-sheet.json
	 *   await export_spritesheet({ cols: 4 })             // folded into rows instead of one long strip
	 *
	 * Cells are uniform and gapless, so an engine that only asks for a frame size (Phaser, Godot,
	 * a CSS `steps()` background) needs nothing but the PNG. The JSON carries what the strip
	 * cannot: which sprite each cell came from, and how long it is held.
	 */
	/**
	 * One animation as an **animated PNG** — the same picture as `export_animated_svg`, at a fraction
	 * of the size, and the answer to "can I have this as a gif".
	 *
	 *   await export_apng({ show: true })                 // look at it
	 *   await export_apng({ scale: 4, download: true })   // and keep it
	 *
	 * An animated SVG holds every frame at once as vector rects, so its size follows the *painted
	 * rect count*: a 16px sprite is 12 KB and a full 64px scene is over a megabyte. This writes the
	 * frames as indexed bitmaps, which is what they already are — the 256-entry palette is the PNG's
	 * `PLTE` verbatim and index 0 is its `tRNS`, so nothing is quantised and nothing is dithered.
	 *
	 * APNG rather than GIF because GIF's LZW has no platform equivalent and would be a hand-written
	 * coder, where a PNG wants the zlib deflate `CompressionStream` already emits; because a frame
	 * delay here is `ms / 1000` exactly rather than GIF's centiseconds; and because it comes out
	 * smaller. What GIF still has is universal embedding — an APNG's fallback in anything that does
	 * not know the format is its first frame, shown as an ordinary still PNG.
	 *
	 * Returns the size rather than the file: an animation is the one export big enough that handing
	 * back a data URL by default would bury a console. `dataUrl: true` asks for it, the same way
	 * `export_zip` takes `base64`.
	 */
	export_apng: ro(async function ({ animation, scale = 8, effects = true, transitions = true, download = false, show = false, dataUrl = false }: { animation?: string; scale?: number; effects?: boolean; transitions?: boolean; download?: boolean; show?: boolean; dataUrl?: boolean } = {}) {
		const set = editor.requireSet();
		const anim = animOf(animation);
		if (!anim.frames.length) throw new Error(`animation "${anim.name}" has no frames`);
		const { png, frames, size } = await ex.toAPNG(set.sprites, anim.frames, set.grid, { scale, effects, transitions });
		const file = `${ex.safeFile(set.name)}-${ex.safeFile(anim.name)}.png`;
		// built only when something asks for it — the string is four thirds of the file
		const url = download || show || dataUrl ? ex.toDataURL(png, 'image/png') : undefined;
		if (download) browser.download(url!, file);
		if (show) browser.show(url!, `${anim.name} — ${frames} frames, ${(png.length / 1024).toFixed(1)} KB`);
		return { animation: anim.name, file, frames, width: size, height: size, bytes: png.length, ...(dataUrl ? { url } : {}) };
	}),

	export_spritesheet: ro(async function ({ animation, cols, scale = 8, effects = true, transitions = true, normals = false, download = false, show = false }: { animation?: string; cols?: number; scale?: number; effects?: boolean; transitions?: boolean; normals?: boolean; download?: boolean; show?: boolean } = {}) {
		const set = editor.requireSet();
		const anim = animOf(animation);
		if (!anim.frames.length) throw new Error(`animation "${anim.name}" has no frames`);
		const stem = `${ex.safeFile(set.name)}-${ex.safeFile(anim.name)}-sheet`;
		const base = `${stem}${normals ? '_n' : ''}`;
		// the albedo sheet names its normal sibling when one can be built, so the .json an engine
		// reads is self-describing rather than leaving the `_n` suffix to be inferred
		const lightable = anim.frames.every((f) => set.sprites.some((s) => s.name === `${f.sprite}.n`));
		// same cols and scale either way, so frame i lands in the same cell in both sheets and one
		// meta describes the pair — that alignment is the whole contract with the engine
		const { url, meta } = normals
			? await ex.toSpritesheet(set.sprites, ex.normalFrames(set.sprites, anim.frames), set.grid, { cols, scale, effects, transitions: false, colors: ex.normalColorTable(), normals: true, image: `${base}.png` })
			: await ex.toSpritesheet(set.sprites, anim.frames, set.grid, { cols, scale, effects, transitions, image: `${base}.png`, ...(lightable ? { normalImage: `${stem}_n.png` } : {}) });
		if (download) {
			browser.download(url, `${base}.png`);
			browser.downloadJSON(meta, `${base}.json`);
		}
		if (show) browser.show(url, `${base}.png`);
		return { animation: anim.name, ...meta, url };
	}),

	export_ico: ro(async function ({ sprite, sizes = [16, 32, 48], download = false } = {} as any) {
		const t = target(sprite);
		const url = await ex.toICO(seen(t), t.grid, sizes); // display, not edit: the whole stack
		if (download) browser.download(url, `${t.sprite.name}.ico`);
		return url;
	}),

	/**
	 * The whole set as a .zip — sprites as PNG and SVG, one SVG per animation, and `set.json`.
	 *
	 *   await export_zip({ download: true })            // save it
	 *   await export_zip({ base64: true })              // get the bytes back (large)
	 *   await export_zip({ animations: false })         // sprites only
	 *   await export_zip({ animations: ['walk'] })      // just that one
	 *   await export_zip({ effects: false })            // sprites as drawn, frame fx ignored
	 */
	export_zip: ro(async function ({
		scale = 8,
		effects = true,
		transitions = true,
		animations = true,
		download = false,
		base64 = false
	} = {} as any) {
		const set = editor.requireSet();
		if (!set.sprites.length) throw new Error(`set "${set.name}" has no sprites to export`);
		const { blob, filename, files } = await ex.setArchive(set, {
			scale,
			effects,
			transitions,
			animations
		});
		if (download) browser.downloadBlob(blob, filename);
		const out: Record<string, unknown> = { filename, bytes: blob.size, files, sha256: await hashOf(blob) };
		if (base64) {
			let bin = '';
			for (const b of new Uint8Array(await blob.arrayBuffer())) bin += String.fromCharCode(b);
			out.base64 = btoa(bin);
		}
		return out;
	}),

	/**
	 * SHA-256 of an artifact, as hex — verify a transfer with one comparison instead of the
	 * hash-both-sides dance: hash what you exported, then `shasum -a 256` what arrived.
	 *
	 *   await sha256(await export_png({ scale: 1 }))    // a data URL hashes as its decoded bytes
	 *   await sha256('some text')                       // a plain string as its UTF-8 bytes
	 *
	 * Async. `export_zip` already returns one of itself.
	 */
	sha256: ro(async function (data: string | Uint8Array | Blob) {
		return hashOf(data);
	}),

	// ---- interchange -----------------------------------------------------
	/** The active set as plain JSON — the ZIP's `set.json`, without the pictures. */
	export_json: ro(function ({ download = false, set: which, pkg }: { download?: boolean; set?: string; pkg?: string } = {}) {
		const set = which || pkg ? source(which, pkg) : editor.requireSet();
		const data = storage.setPayload(set);
		if (download) browser.downloadJSON(data, `${ex.safeFile(set.name)}.json`);
		return data;
	}),

	/** Every package, in the exact shape the editor persists. */
	export_project: ro(function ({ download = false } = {} as any) {
		const data = JSON.parse(storage.serialise(editor.packages));
		if (download) browser.downloadJSON(data, 'frogsprite-project.json');
		return data;
	}),

	/** Add a set from an export — object, text, `.json` file or whole `.zip`. Async. */
	import_set: mut(async function (data: unknown) {
		const pkg = editor.requirePackage();
		const raw = await storage.readInterchange(data);
		if (storage.isProject(raw))
			throw new Error('that is a whole project — use import_project() instead');
		const set = storage.readSet(raw);
		if (!set)
			throw new Error('not a set: expected { name, grid, sprites: [{ name, pixels }] }');
		set.name = freeName(pkg.sets, set.name);
		editor.stop();
		pkg.sets.push(set);
		editor.sel = {
			...editor.sel,
			set: set.name,
			sprite: set.sprites[0]?.name ?? '',
			anim: set.animations[0]?.name ?? ''
		};
		return {
			set: set.name,
			grid: set.grid,
			sprites: set.sprites.length,
			animations: set.animations.map((a) => a.name)
		};
	}),

	/** Load a project. Merges by default; `replace` wipes first, so it has to be asked for. Async. */
	import_project: mut(async function (data: unknown, { replace = false } = {}) {
		const raw = await storage.readInterchange(data);
		// parse() is the same validator that reads localStorage, so imports get the same repairs
		const incoming = storage.parse(JSON.stringify(raw));
		if (!incoming.length)
			throw new Error('no readable packages in that — expected { version, packages: [...] }');
		editor.stop();
		if (replace) editor.packages = [];
		for (const p of incoming) {
			p.name = freeName(editor.packages, p.name);
			editor.packages.push(p);
		}
		editor.selectFirst(editor.packages.find((p) => p.name === incoming[0].name));
		return { packages: incoming.map((p) => p.name), replaced: replace };
	}),

	/**
	 * One animation as a self-contained looping SVG — the active one, or `animation` by name.
	 * `effects` and `transitions` default on: what plays is what you get.
	 */
	export_animated_svg: ro(function ({
		animation,
		scale = 1,
		effects = true,
		transitions = true,
		download = false
	} = {} as any) {
		const set = editor.requireSet();
		const anim = animation
			? set.animations.find((a) => a.name === animation)
			: editor.requireAnimation();
		if (!anim) throw new Error(`no animation "${animation}" in set "${set.name}"`);
		const svg = ex.toAnimatedSVG(set.sprites, anim.frames, set.grid, {
			scale,
			effects,
			transitions
		});
		if (download) browser.download(svg, `${set.name}-${anim.name}.svg`);
		return svg;
	}),

	// ---- inspection ------------------------------------------------------
	/**
	 * Orientation for an agent that just landed on the page: what this is, where the full docs
	 * live, and enough to draw something in five calls.
	 */
	help: ro(function () {
		return {
			what: 'frogsprite — a pixel-sprite editor driven entirely from JavaScript. No server, no key; work saves to localStorage for this origin.',
			docs: { full: '/AGENTS.md', summary: '/llms.txt' },
			quickstart: [
				"frogsprite.new_package('demo')",
				"frogsprite.new_set('hero', 16)        // grid: 8, 16, 32, 64 or 128",
				"frogsprite.new_sprite('idle')",
				"frogsprite.shapes.circle(8, 8, 5, '#22aa33')   // whole forms in one call",
				"frogsprite.paint_map(['.gg.', 'gggg'], { g: '#22aa33' })",
				'frogsprite.print_sprite()             // read your own work back as ASCII',
				'await frogsprite.export_zip({ download: true })'
			],
			groups: {
				structure: ['new_package', 'new_set', 'new_sprite', 'clone_sprite', 'select', 'delete_sprite', 'delete_set', 'delete_package'],
				layers: ['new_layer', 'link_layer', 'unlink_layer', 'select_layer', 'delete_layer', 'hide_layer', 'set_layers', 'tile_layer', 'scroll_layer', 'move_layers', 'cycle_layers', 'flatten_sprite'],
				copying: ['copy_set', 'copy_sprite', 'copy_animation', 'copy_frames', 'copy_layer'],
				painting: ['paint_map', 'paint_pixel', 'paint_row', 'paint_column', 'stamp', 'project_face', 'reflect', 'rotate', 'shift', 'clear', 'ramp', 'import_image'],
				shapes: Object.keys(frogsprite.shapes).map((k) => `shapes.${k}`),
				animation: ['new_animation', 'select_animation', 'delete_animation', 'set_animation', 'set_effects', 'play', 'pause', 'stop', 'step', 'view_frame'],
				exporting: ['export_zip', 'export_spritesheet', 'export_png', 'export_svg', 'export_animated_svg', 'export_apng', 'export_ico', 'sha256'],
				interchange: ['export_json', 'import_set', 'export_project', 'import_project'],
				inspecting: ['state', 'print_sprite', 'read_sprite', 'print_frame', 'read_frame', 'diff_frames', 'contact_sheet', 'palette', 'color', 'iso_to_grid', 'background', 'silhouette', 'zoom', 'raw', 'onion', 'help'],
				history: ['undo', 'redo', 'history', 'batch'],
				storage: ['flush', 'reset']
			},
			// derived, so this stays true even if the curated groups above fall behind
			all: Object.keys(frogsprite).sort(),
			tips: [
				'paint_map() is by far the fastest way to draw — one call per sprite.',
				'shapes.circle/square/triangle/… fill a whole form in one call, and one undo step. Blocking a body out with shapes then detailing with paint_map beats plotting pixels by hand.',
				'print_sprite() renders the sprite as ASCII so you can check your own work.',
			'read_frame()/print_frame() take { set, pkg } exactly like read_sprite, so a script that created a scratch set mid-run can still read the real set\'s clips without selecting anything.',
			'diff_frames(0, 1) reports which pixels differ between two composed frames — the only check that catches a frozen layer or a wrong pose, since no single frame shows either. identical: true means two frames draw exactly the same thing.',
			'await sha256(export_png()) hashes the artifact itself (a data URL as its decoded bytes), so a transfer is verified by one comparison against shasum -a 256 of what arrived. export_zip returns one of itself.',
				'rotate() only comes back exactly at 90/180/270 about the default centre — check the `lost` it returns.',
				"set_animation() frames carry `fx`, `trail` and `transition`, all applied when the frame is drawn — so one sprite can look different in every animation it appears in. A motion trail is `trail: 5`, not 5 hand-painted ghosts.",
				"set_effects('*', { trail: 5 }) puts the same effect on every frame in one undo step — effects are usually uniform across an animation, so reach for '*' before a per-frame loop.",
				'Rotating pixels resamples them, and a filled shape smears after a few turns. For a spinning object, compute the rotated points yourself and redraw it with shapes.* per frame — that stays crisp and is not limited to 30° steps.',
				'Sprites are layered, but one layer is the normal case — a fresh sprite has just `layer-0` and behaves exactly as it always did. Reach for new_layer() when you want an outline you can redraw without touching the fill under it. Painting hits the active layer; read_sprite/print_sprite and every export show the whole stack.',
				'copy_sprite() crosses sets and grids, but only upwards: a 16 goes into a 32 as an exact 2x2 block per pixel. copy_animation and copy_frames stay inside one set, because a frame names a sprite.',
				'Async commands (import_image, export_zip, export_ico) must be awaited.',
				'To import an image you have no file picker for, pass a data: URL.'
			]
		};
	}),

	/**
	 * See the sprite as it is stored, with the held frame's `fx`, `trail` and `transition` ignored —
	 * the pixels an edit would actually land on. `raw(false)` goes back to the composed view.
	 * Paints nothing and saves nothing; in the UI this is the **show sprite** button on the canvas,
	 * or holding `\`.
	 */
	raw: ro(function (on: boolean = !editor.raw) {
		editor.peekApi = !!on;
		return { raw: editor.raw };
	}),

	/**
	 * Ghost the previous and next frames under the held one — an authoring overlay, not a drawn
	 * effect. Distinct from `trail`, which bakes into the frame. A view setting: nothing is painted
	 * or saved. Off while playing or peaking `raw`. In the UI: the **onion** button under the canvas,
	 * or F3.
	 */
	onion: ro(function (on: boolean = !editor.onion) {
		editor.onion = !!on;
		return { onion: editor.onion };
	}),

	/**
	 * Scale the canvas for a closer look — `zoom()` goes back to fitting the pane. A view setting:
	 * nothing is painted, nothing is saved, and exports are unaffected.
	 *
	 * At 128 the canvas fits a whole sprite into a few hundred CSS pixels, which is fine for judging
	 * composition and useless for judging two pixels. The stage scrolls when the canvas outgrows it.
	 */
	zoom: ro(function (factor: number = 1, { x, y }: { x?: number; y?: number } = {}) {
		const z = Number(factor);
		if (!Number.isFinite(z) || z < 1 || z > 8) throw new Error('zoom takes a factor from 1 to 8');
		editor.zoom = z;
		// aim it, or a zoomed canvas is just a bigger picture you cannot steer. Centres on the sprite
		// unless told otherwise, which is where the subject usually is.
		const grid = editor.set?.grid ?? 16;
		const at = (v: number | undefined) => Math.min(grid - 1, Math.max(0, Math.round(Number(v))));
		editor.zoomAt = z > 1 ? { x: at(x ?? grid / 2), y: at(y ?? grid / 2) } : null;
		return { zoom: editor.zoom, at: editor.zoomAt };
	}),

	/** Canvas backdrop for reviewing a sprite; `background()` restores the checkerboard. Paints nothing. `'iso-grid'` is a 2:1 diamond lattice. */
	background: ro(function (color: Color | 'iso-grid' = null) {
		if (color === 'iso-grid') {
			editor.background = 'iso-grid';
			return { background: 'iso-grid' as const };
		}
		editor.background = toIndex(color);
		return { background: editor.background ? PALETTE[editor.background] : 'checkerboard' };
	}),

	/** Every painted pixel as one colour. Preview only unless `permanent`; `silhouette(null)` is off. */
	silhouette: mut(function (color: Color = '#000000', { permanent = false, sprite }: { permanent?: boolean; sprite?: string } = {}) {
		const index = toIndex(color);
		if (!permanent) {
			editor.silhouette = index;
			return { silhouette: index ? PALETTE[index] : 'off' };
		}
		if (index === TRANSPARENT)
			throw new Error('a permanent silhouette needs a colour — null would erase the sprite');
		const t = target(sprite);
		const px = paintable(t.layer);
		let painted = 0;
		for (let i = 0; i < px.length; i++) {
			if (px[i] === TRANSPARENT) continue;
			px[i] = index;
			painted++;
		}
		return { sprite: t.sprite.name, painted, color: PALETTE[index], permanent: true };
	}),

	state: ro(() => editor.snapshot()),

	/**
	 * The active sprite as rows of palette indices — read this back to verify a drawing. Shows the
	 * whole stack composited, which is what you are looking at; pass `layer` to read just one.
	 */
	read_sprite: ro(function (sprite?: string, opts: string | ReadOpts = {}) {
		// display, not edit: without `layer` this is every layer, or an agent that drew a body on one
		// and an outline on the next would read its work back and see only the outline
		return windowRows(reading(sprite, typeof opts === 'string' ? { layer: opts } : opts));
	}),

	/**
	 * A **composed frame** as rows of palette indices — every layer where that frame puts it, effects
	 * applied. This is not the same picture as `read_sprite`, which shows the stack with every pose
	 * visible and every scroll at zero: a frame that appears nowhere in the animation.
	 *
	 *   read_frame(3, { rect: [44, 54, 96, 116] })
	 *   read_frame(0, { animation: 'fly', set: 'frog', pkg: 'critters' })
	 *
	 * `i` defaults to the frame being held, so `view_frame(3); print_frame()` reads what is on screen.
	 * `{ set, pkg }` reads another set's clip without selecting it — the same escape `read_sprite`
	 * takes, and the one a script that made a scratch set mid-run needs.
	 */
	read_frame: ro(function (i?: number, { rect, animation, set, pkg }: FrameOpts = {}) {
		return windowRows(frameAt(i, animation, rect, { set, pkg }));
	}),

	/** The same frame as ASCII rows plus a legend — see `read_frame`, and `print_sprite` for glyphs. */
	print_frame: ro(function (i?: number, { rect, animation, legend, set, pkg }: FrameOpts & { legend?: Record<string, Color> } = {}) {
		const f = frameAt(i, animation, rect, { set, pkg });
		return { animation: f.animation, frame: f.frame, ...asciiOf(windowRows(f), legend) };
	}),

	/**
	 * Which pixels differ between two frames of an animation, as composed — the manual's own advice
	 * ("only diffing two frames" reveals a frozen layer or a wrong pose) as a command, instead of
	 * two ASCII dumps read side by side. `identical: true` is the red flag: an animation drawing
	 * exactly the same thing twice. `count` and `rows` are whole; `pixels` stops at 200 and says so
	 * with `truncated` — narrow `rect` to see a region in full.
	 *
	 *   diff_frames(0, 1)                          // the active animation
	 *   diff_frames(0, 3, { animation: 'fly' })    // by name
	 *
	 * Coordinates are grid coordinates, so `pixels` can go straight back into `paint_pixel`.
	 */
	diff_frames: ro(function (i: number, j: number, { rect, animation, set, pkg }: FrameOpts = {}) {
		const a = frameAt(i, animation, rect, { set, pkg });
		const b = frameAt(j, animation, rect, { set, pkg });
		return {
			animation: a.animation,
			frames: [a.frame, b.frame],
			...diffPixels(a.pixels, b.pixels, a.grid, a.box)
		};
	}),

	/** Same thing as ASCII: '.' is transparent, other chars are per-colour. Easier to eyeball. */
	print_sprite: ro(function (sprite?: string, opts: string | (ReadOpts & { legend?: Record<string, Color> }) = {}) {
		const o = typeof opts === 'string' ? { layer: opts } : opts;
		const t = reading(sprite, o); // display — see read_sprite
		return asciiOf(windowRows(t), o.legend);
	}),

	/**
	 * Writes are coalesced a few hundred ms apart; call this to persist immediately — before
	 * reloading the page, for instance.
	 */
	flush: ro(() => storage.flush()),

	/** Palette index for a colour — color('#22aa33') → nearest index. */
	color: ro((c: Color) => toIndex(c)),

	/**
	 * Screen offset of a 2:1 world point, in the units `shapes.iso_tile` / `iso_fill` / `iso_box` take.
	 *
	 *   iso_to_grid(i, j, { w: 8 })   // tile (i, j) of a floor of 16 x 8 diamonds
	 *   iso_to_grid(0, 0, 4)          // 4px straight up, on any size of tile
	 *
	 * `w` is the tile half-width `iso_tile` takes — even and at least 2 — so a lattice and the shapes
	 * on it are said in one unit. It defaults to `2`, the unit cell: `{ dx: (x - y) * 2, dy: x + y - z }`.
	 * `z` is pixels and does not scale with `w`, matching `iso_box`'s `h`. Integers only.
	 */
	iso_to_grid: ro((x: number, y: number, zOrOpts: number | { w?: number; z?: number } = 0) =>
		shape.isoToGrid(x, y, zOrOpts)
	),

	/**
	 * `steps` palette indices blending evenly between two colours, ends included — a sky gradient or
	 * a shading ramp without snapping hexes by hand against a palette whose channels only take
	 * 00/33/66/99/cc/ff.
	 *
	 *   ramp('#000033', '#ffcc99', 10).forEach((c, y) => paint_row(y, c))
	 *
	 * Neighbouring steps can repeat an index: six levels per channel means 20 steps between two close
	 * colours cannot give 20 distinct ones, and repeating is truer than inventing a colour that the
	 * palette does not have.
	 */
	ramp: ro((from: Color, to: Color, steps = 8) => rampOf(toIndex(from), toIndex(to), steps)),
	/**
	 * The working palette: which colours snapping is allowed to pick.
	 *
	 *   palette()                    // read the active list, as hexes
	 *   palette('pico8')             // a named preset
	 *   palette(['#1a1c2c', ...])    // your own
	 *   palette('cube')              // back to all 256
	 *
	 * This narrows what `'#rrggbb'` resolves to — everywhere, because every hex-to-index path in the
	 * app goes through one `nearestIndex`. So `paint_map`, `shapes.*`, `ramp` and `import_image` all
	 * land inside the set with no extra argument, and a whole sprite comes out coherent rather than
	 * spread across thirty unrelated cube entries.
	 *
	 * Indices still reach past it: `paint_pixel(x, y, 42)` paints 42 whatever is active. The set is a
	 * constraint on *choosing* a colour, not on storing one — pixels are the same indices into the
	 * same 256 they always were, so nothing here is baked into a sprite, an export or localStorage.
	 *
	 * A preset is snapped onto the cube like anything else, and two of its colours can land on the
	 * same entry: `colors` is what actually survived, which is why it is reported rather than assumed
	 * to be the length of what you passed.
	 */
	palette: ro(function (which?: string | (string | number)[] | null) {
		if (which === undefined) {
			const active = activeSwatches();
			return active ? active.map((i) => PALETTE[i]) : PALETTE.slice();
		}
		let name = '';
		let list: number[] | null;
		if (which === null || which === 'cube') {
			list = null;
		} else if (typeof which === 'string') {
			const preset = PRESETS[which];
			if (!preset)
				throw new Error(`unknown palette "${which}" — try ${PRESET_NAMES.join(', ')} or 'cube'`);
			name = which;
			list = resolveSwatches(preset);
		} else if (Array.isArray(which)) {
			if (!which.length) throw new Error('a custom palette needs at least one colour');
			name = 'custom';
			list = resolveSwatches(which);
		} else {
			throw new Error(`palette takes a name, an array of colours, or 'cube' — got ${JSON.stringify(which)}`);
		}
		const applied = setSwatches(list);
		editor.swatchSet = name;
		// the pen may be holding a colour the new set cannot reach; re-snapping it through the set
		// keeps what is selected and what is paintable the same thing
		if (applied && editor.color && !applied.includes(editor.color))
			editor.color = toIndex(PALETTE[editor.color]);
		return {
			palette: name || 'cube',
			colors: applied ? applied.length : ALL.length,
			hexes: (applied ?? ALL).map((i) => PALETTE[i])
		};
	}),

	/**
	 * Names `palette()` accepts, with the colour count of each — *after* snapping onto the cube, so
	 * a preset whose two colours collide reports the number you would actually get, not the number
	 * its author wrote.
	 */
	palettes: ro(() =>
		Object.fromEntries([
			['cube', ALL.length],
			...PRESET_NAMES.map((n) => [n, new Set(resolveSwatches(PRESETS[n])).size])
		])
	),

	reset: mut(function () {
		editor.stop();
		editor.packages = [];
		editor.sel = { pkg: '', set: '', sprite: '', anim: '', layer: '' };
	})
};

/** `{ normals: true }` writes the `.n` sibling — refuse if this sprite already is one. */
function assertAlbedo(t: Target, normals?: boolean) {
	if (normals && t.sprite.name.endsWith('.n'))
		throw new Error('normals: true writes the .n sibling — this sprite already is one');
}

/**
 * Find-or-create `<name>.n` and paint labels into its first layer. One flat sibling, same as
 * `normals_from_sprite` — per-layer maps are the export.ts upgrade. Stay on the albedo sprite.
 */
function paintNormals(t: Target, paint: (pixels: Uint8Array) => void) {
	const named = `${t.sprite.name}.n`;
	let sib = t.sprites.find((s) => s.name === named);
	if (!sib) {
		sib = { name: named, layers: [newLayer(BASE, t.grid)] };
		t.sprites.push(sib);
	}
	paint(paintable(sib.layers[0]));
}

/**
 * Geometry, one call per shape. Kept off the flat `api` map because they live a level down as
 * `frogsprite.shapes.*` — the maths is all in shapes.ts, so these are argument plumbing only.
 * Coordinates outside the grid are clipped rather than refused; nonsense arguments still throw.
 * Every shape paints, so every one is `mut`: one call, one undo step, however many cells it covers.
 */
const shapes = {
	/**
	 * Straight line between two points, endpoints included. No fill — a line has no inside. `width`
	 * thickens it, with square caps and joins.
	 */
	line: mut(function (x0: number, y0: number, x1: number, y1: number, color: Color, { width = 1, sprite, layer }: ShapeOpts & { width?: number } = {}) {
		const t = target(sprite, layer);
		const painted = shape.line(paintable(t.layer), t.grid, x0, y0, x1, y1, toIndex(color), width);
		return { sprite: t.sprite.name, layer: t.layer.name, shape: 'line', painted };
	}),

	/** Rectangle between two opposite corners, given in either order — the non-square one. */
	rect: mut(function (x0: number, y0: number, x1: number, y1: number, color: Color, { fill = true, sprite, layer }: ShapeOpts = {}) {
		const t = target(sprite, layer);
		const painted = shape.rect(paintable(t.layer), t.grid, x0, y0, x1, y1, toIndex(color), fill);
		return { sprite: t.sprite.name, layer: t.layer.name, shape: 'rect', painted };
	}),

	/** Axis-aligned square from its top-left corner. */
	square: mut(function (x: number, y: number, size: number, color: Color, { fill = true, sprite, layer }: ShapeOpts = {}) {
		const t = target(sprite, layer);
		const painted = shape.square(paintable(t.layer), t.grid, x, y, size, toIndex(color), fill);
		return { sprite: t.sprite.name, layer: t.layer.name, shape: 'square', painted };
	}),

	circle: mut(function (cx: number, cy: number, r: number, color: Color, { fill = true, sprite, layer }: ShapeOpts = {}) {
		const t = target(sprite, layer);
		const painted = shape.circle(paintable(t.layer), t.grid, cx, cy, r, toIndex(color), fill);
		return { sprite: t.sprite.name, layer: t.layer.name, shape: 'circle', painted };
	}),

	/** Circle with separate radii — the way to draw a body, a head or an eye that isn't round. */
	ellipse: mut(function (cx: number, cy: number, rx: number, ry: number, color: Color, { fill = true, sprite, layer }: ShapeOpts = {}) {
		const t = target(sprite, layer);
		const painted = shape.ellipse(paintable(t.layer), t.grid, cx, cy, rx, ry, toIndex(color), fill);
		return { sprite: t.sprite.name, layer: t.layer.name, shape: 'ellipse', painted };
	}),

	triangle: mut(function (x0: number, y0: number, x1: number, y1: number, x2: number, y2: number, color: Color, { fill = true, sprite, layer }: ShapeOpts = {}) {
		const t = target(sprite, layer);
		const painted = shape.triangle(paintable(t.layer), t.grid, x0, y0, x1, y1, x2, y2, toIndex(color), fill);
		return { sprite: t.sprite.name, layer: t.layer.name, shape: 'triangle', painted };
	}),

	/** Any closed shape: `polygon([[2, 1], [13, 6], [7, 14]], '#22aa33')`. Three points or more. */
	polygon: mut(function (points: Point[], color: Color, { fill = true, sprite, layer }: ShapeOpts = {}) {
		const t = target(sprite, layer);
		const painted = shape.polygon(paintable(t.layer), t.grid, points, toIndex(color), fill);
		return { sprite: t.sprite.name, layer: t.layer.name, shape: 'polygon', painted };
	}),

	/** 2:1 diamond floor tile, width 2w × height w, centred on (cx, cy). `w` even. */
	iso_tile: mut(function (
		cx: number,
		cy: number,
		w: number,
		color: Color,
		{ fill = true, sprite, layer, normals }: ShapeOpts & { normals?: boolean } = {}
	) {
		const t = target(sprite, layer);
		const px = paintable(t.layer);
		assertAlbedo(t, normals);
		const c = toIndex(color);
		const painted = shape.isoTile(px, t.grid, cx, cy, w, c, fill);
		if (normals) paintNormals(t, (n) => shape.isoTile(n, t.grid, cx, cy, w, c ? ISO_FACE.top : 0, fill));
		return { sprite: t.sprite.name, layer: t.layer.name, shape: 'iso_tile', painted };
	}),

	/**
	 * Tessellate `iso_tile` across the grid from origin (ox, oy). One call, one undo step —
	 * the floor loop, not 1,200 of them. `odd` is the other checkerboard colour; omit it for a
	 * solid field. `{ fill: false }` is grout, same as `iso_tile`. Recolour is `clear` then this.
	 * `tile_layer` stays 1D: a cartesian period is the wrong shape for a diamond lattice.
	 */
	iso_fill: mut(function (
		ox: number,
		oy: number,
		w: number,
		color: Color,
		{ fill = true, odd, sprite, layer, normals }: ShapeOpts & { odd?: Color; normals?: boolean } = {}
	) {
		const t = target(sprite, layer);
		const px = paintable(t.layer);
		assertAlbedo(t, normals);
		const c = toIndex(color);
		const o = odd === undefined ? undefined : toIndex(odd);
		// Two colours that snap onto one palette entry are a checkerboard that is not there: the call
		// succeeds, the floor comes out a flat field, and nothing in the return value says so. That is
		// the same shape of failure `scroll_layer` refuses in a frozen scroll, so it is refused here.
		if (o !== undefined && o === c)
			throw new Error(
				`iso_fill's odd colour ${JSON.stringify(odd)} snaps to the same palette entry as ` +
					`${JSON.stringify(color)} (index ${c}), so the checkerboard would come out a flat field. ` +
					`The cube steps 00, 33, 66, 99, cc, ff per channel — pick two colours at least one step ` +
					`apart (color("#669933") tells you where any hex lands), or drop { odd } for a solid fill.`
			);
		const painted = shape.isoFill(px, t.grid, ox, oy, w, c, o, fill);
		if (normals)
			paintNormals(t, (n) =>
				shape.isoFill(n, t.grid, ox, oy, w, c ? ISO_FACE.top : 0, o === undefined ? undefined : o ? ISO_FACE.top : 0, fill)
			);
		return { sprite: t.sprite.name, layer: t.layer.name, shape: 'iso_fill', painted };
	}),

	/**
	 * Isometric box. (cx, cy) is the ground-diamond centre; h extrudes screen-up.
	 * `colors` is `{ top, left?, right?, outline? }` — missing sides are skipped.
	 *
	 * `outline` is for a lone box. It draws all nine edges, three of which are internal, so a
	 * tessellated run of them reads as separate objects — omit it there and let the face shades
	 * carry the form. `{ normals: true }` writes the `.n` sibling as three facets (`flat` / `SW` /
	 * `SE`); a transparent face punches a hole, same as the art. `normals_from_sprite` would bevel
	 * the silhouette into a pillow. See docs/isometric.md.
	 */
	iso_box: mut(function (
		cx: number,
		cy: number,
		w: number,
		d: number,
		h: number,
		colors: { top: Color; left?: Color; right?: Color; outline?: Color },
		// no `fill`: a box is three filled faces and an optional outline, so there is nothing for it
		// to mean here — and silently accepting it is worse than refusing it
		{ sprite, layer, normals }: Omit<ShapeOpts, 'fill'> & { normals?: boolean } = {}
	) {
		if (!colors || !('top' in colors))
			throw new Error('iso_box needs { top, left?, right?, outline? }');
		const t = target(sprite, layer);
		assertAlbedo(t, normals);
		const faces = {
			top: toIndex(colors.top),
			...('left' in colors ? { left: toIndex(colors.left) } : {}),
			...('right' in colors ? { right: toIndex(colors.right) } : {}),
			...('outline' in colors ? { outline: toIndex(colors.outline) } : {})
		};
		const painted = shape.isoBox(paintable(t.layer), t.grid, cx, cy, w, d, h, faces);
		if (normals)
			paintNormals(t, (n) =>
				shape.isoBox(n, t.grid, cx, cy, w, d, h, {
					top: faces.top ? ISO_FACE.top : 0,
					...('left' in faces ? { left: faces.left ? ISO_FACE.left : 0 } : {}),
					...('right' in faces ? { right: faces.right ? ISO_FACE.right : 0 } : {})
				})
			);
		// Faces that snap onto one entry draw a box with no form. Not refused, unlike `iso_fill`'s
		// checkerboard — a one-shade box is a legitimate silhouette — but a `facets: 1` on a call that
		// passed three colours is the box quietly losing its shading. The outline is a colour, not a
		// surface, so it does not count; a flat tile (`h === 0`) has only its top to count.
		const facets = new Set(
			(h === 0 ? [faces.top] : [faces.top, faces.left, faces.right]).filter(
				(i) => i !== undefined && i !== TRANSPARENT
			)
		).size;
		return { sprite: t.sprite.name, layer: t.layer.name, shape: 'iso_box', painted, facets };
	})
};

// ponytail: load-time check, not a test — commands.ts is browser-bound. An unwrapped verb would
// skip the save, not just the snapshot, so this fails loud on first load rather than losing work.
for (const [k, fn] of [...Object.entries(api), ...Object.entries(shapes)])
	if (!(fn as any).wrapped) throw new Error(`command "${k}" is not wrapped in mut() or ro()`);

// Outside the wrapper on purpose: these replace the document, so snapshotting them first would
// push the state they are undoing straight back onto the stack.
export const frogsprite = Object.assign(api, {
	shapes,
	/**
	 * Run many commands as one change: one undo step, one save, one snapshot for the lot.
	 *
	 *   frogsprite.batch(() => { for (let i = 0; i < 200; i++) frogsprite.paint_pixel(i % 16, (i / 16) | 0, '#ff0000'); });
	 *
	 * Every mutating command serialises the whole document twice — once to snapshot for undo, once to
	 * check whether anything actually moved. That is fine for one call and ruinous for hundreds,
	 * because the cost scales with *every package you have open*, not with the sprite you are
	 * drawing. Inside a batch those two happen once, at the ends.
	 *
	 * Synchronous only: an `await` inside would let the batch close while the rest is still queued.
	 * Await async commands (`import_image`, `export_zip`) outside it. If `fn` throws the work done so
	 * far stands and is undoable in one step — the same deal as a command that throws halfway.
	 *
	 * ponytail: a flag, not a queue. Nesting is a no-op rather than an error, which is what you want
	 * when a helper that batches is called from inside another batch.
	 */
	batch: (fn: () => unknown) => {
		if (typeof fn !== 'function') throw new Error('batch needs a function');
		if (batching) return fn(); // already inside one — the outer batch owns the snapshot
		const before = checkpoint();
		batching = true;
		try {
			return fn();
		} finally {
			batching = false;
			settle(before);
		}
	},
	/** Step back one change. Selection and playback follow the document; view settings don't. */
	undo: () => ({ ok: restore(history.undo(snap())), ...history.depth() }),
	redo: () => ({ ok: restore(history.redo(snap())), ...history.depth() }),
	/** How far you can step each way. History is session-only — a reload starts empty. */
	history: () => history.depth()
});

/**
 * UI entry point for the picker, drag-and-drop and paste: a `.json` / `.zip` is our own data,
 * anything else is an image for a new sprite. Throws with a readable message.
 */
export async function importFiles(files: Iterable<File> | null | undefined) {
	const list = [...(files ?? [])];
	const data = list.find((f) => /\.(json|zip)$/i.test(f.name));
	if (data) {
		const raw = await storage.readInterchange(data);
		return storage.isProject(raw) ? frogsprite.import_project(raw) : frogsprite.import_set(raw);
	}
	const file = list.find((f) => f.type.startsWith('image/'));
	if (!file)
		throw new Error('nothing importable in that — expected an image, or a .json / .zip export');
	const set = editor.requireSet();
	const base = (file.name.replace(/\.[^.]+$/, '').trim() || 'image').slice(0, 24);
	return frogsprite.import_image(file, { newSprite: freeName(set.sprites, base) });
}
