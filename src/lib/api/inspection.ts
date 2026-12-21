// Inspection, view settings, palette controls, coordinate utilities, flush, and help.
import { diffPixels } from '../core/grid.ts';
import { paintable } from '../core/layers.ts';
import { ALL, PALETTE, ramp as rampOf, resolveSwatches, TRANSPARENT } from '../core/palette.ts';
import { PRESET_NAMES, PRESETS } from '../core/presets.ts';
import * as shape from '../core/shapes.ts';
import type { Color, CommandContext, FrameOpts, ReadOpts } from './context.ts';

export function inspectionCommands(
	ctx: CommandContext,
	getAllKeys: () => string[],
	getShapeKeys: () => string[]
) {
	const { session, mut, ro, toIndex, target, reading, windowRows, asciiOf, frameAt } = ctx;

	type PaletteSetResult = { palette: string; colors: number; hexes: string[] };
	type PaletteFn = {
		(): string[];
		(which: string | (string | number)[] | null): PaletteSetResult;
	};

	const paletteImpl = ro(function (
		which?: string | (string | number)[] | null
	): string[] | PaletteSetResult {
		if (which === undefined) {
			const active = session.swatches;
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
			throw new Error(
				`palette takes a name, an array of colours, or 'cube' — got ${JSON.stringify(which)}`
			);
		}
		const applied = session.setWorkingPalette(name, list);
		return {
			palette: name || 'cube',
			colors: applied ? applied.length : ALL.length,
			hexes: (applied ?? ALL).map((i) => PALETTE[i])
		};
	}) as PaletteFn;

	return {
		help: ro(function () {
			return {
				what: 'frogsprite — a pixel-sprite editor driven entirely from JavaScript. No server, no key; work saves to localStorage in the browser or runs headlessly in Node.',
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
					structure: [
						'new_package',
						'new_set',
						'new_sprite',
						'clone_sprite',
						'select',
						'delete_sprite',
						'delete_set',
						'delete_package'
					],
					layers: [
						'new_layer',
						'link_layer',
						'unlink_layer',
						'select_layer',
						'delete_layer',
						'hide_layer',
						'set_layers',
						'tile_layer',
						'scroll_layer',
						'move_layers',
						'cycle_layers',
						'flatten_sprite'
					],
					copying: ['copy_set', 'copy_sprite', 'copy_animation', 'copy_frames', 'copy_layer'],
					painting: [
						'paint_map',
						'paint_pixel',
						'paint_row',
						'paint_column',
						'stamp',
						'project_face',
						'reflect',
						'rotate',
						'shift',
						'clear',
						'ramp',
						'import_image'
					],
					shapes: getShapeKeys().map((k) => `shapes.${k}`),
					animation: [
						'new_animation',
						'select_animation',
						'delete_animation',
						'set_animation',
						'set_effects',
						'add_frame',
						'update_frame',
						'remove_frame',
						'move_frame',
						'play',
						'pause',
						'stop',
						'step',
						'view_frame'
					],
					exporting: [
						'export_zip',
						'export_spritesheet',
						'export_png',
						'export_svg',
						'export_animated_svg',
						'export_apng',
						'export_ico',
						'normals_from_sprite',
						'export_normal_map',
						'export_lit',
						'sha256'
					],
					interchange: ['export_json', 'import_set', 'export_project', 'import_project'],
					inspecting: [
						'state',
						'print_sprite',
						'read_sprite',
						'print_frame',
						'read_frame',
						'diff_frames',
						'contact_sheet',
						'palette',
						'palettes',
						'color',
						'iso_to_grid',
						'background',
						'silhouette',
						'zoom',
						'raw',
						'onion',
						'help'
					],
					history: ['undo', 'redo', 'history', 'batch'],
					storage: ['flush', 'reset']
				},
				all: getAllKeys().sort(),
				tips: [
					'paint_map() is by far the fastest way to draw — one call per sprite.',
					'shapes.circle/square/triangle/… fill a whole form in one call, and one undo step. Blocking a body out with shapes then detailing with paint_map beats plotting pixels by hand.',
					'print_sprite() renders the sprite as ASCII so you can check your own work.',
					"read_frame()/print_frame() take { set, pkg } exactly like read_sprite, so a script that created a scratch set mid-run can still read the real set's clips without selecting anything.",
					'diff_frames(0, 1) reports which pixels differ between two composed frames — the only check that catches a frozen layer or a wrong pose, since no single frame shows either. identical: true means two frames draw exactly the same thing.',
					'await sha256(await export_png()) hashes the artifact itself (a data URL as its decoded bytes), so a transfer is verified by one comparison against shasum -a 256 of what arrived. export_zip returns one of itself.',
					'rotate() only comes back exactly at 90/180/270 about the default centre — check the `lost` it returns.',
					"set_animation() frames carry `fx`, `trail` and `transition`, all applied when the frame is drawn — so one sprite can look different in every animation it appears in. A motion trail is `trail: 5`, not 5 hand-painted ghosts.",
					"set_effects('*', { trail: 5 }) puts the same effect on every frame in one undo step — effects are usually uniform across an animation, so reach for '*' before a per-frame loop.",
					'Rotating pixels resamples them, and a filled shape smears after a few turns. For a spinning object, compute the rotated points yourself and redraw it with shapes.* per frame — that stays crisp and is not limited to 30° steps.',
					'Sprites are layered, but one layer is the normal case — a fresh sprite has just `layer-0` and behaves exactly as it always did. Reach for new_layer() when you want an outline you can redraw without touching the fill under it. Painting hits the active layer; read_sprite/print_sprite and every export show the whole stack.',
					'copy_sprite() crosses sets and grids, but only upwards: a 16 goes into a 32 as an exact 2x2 block per pixel. copy_animation and copy_frames stay inside one set, because a frame names a sprite.',
					'Async commands (import_image, import_set, import_project, export_png, export_normal_map, export_spritesheet, contact_sheet, export_lit, export_apng, export_ico, export_zip, sha256) must be awaited.',
					'To import an image you have no file picker for, pass PNG bytes, a Blob, or a data: URL.'
				]
			};
		}),

		raw: ro(function (on: boolean = !session.raw) {
			session.peekApi = !!on;
			session.emit('raw');
			return { raw: session.raw };
		}),

		onion: ro(function (on: boolean = !session.onion) {
			session.onion = !!on;
			session.emit('view');
			return { onion: session.onion };
		}),

		zoom: ro(function (factor = 1, { x, y }: { x?: number; y?: number } = {}) {
			const z = Number(factor);
			if (!Number.isFinite(z) || z < 1 || z > 8) throw new Error('zoom takes a factor from 1 to 8');
			session.zoom = z;
			const grid = session.set?.grid ?? 16;
			const at = (v: number | undefined) => Math.min(grid - 1, Math.max(0, Math.round(Number(v))));
			session.zoomAt = z > 1 ? { x: at(x ?? grid / 2), y: at(y ?? grid / 2) } : null;
			session.emit('view');
			return { zoom: session.zoom, at: session.zoomAt };
		}),

		background: ro(function (color: Color | 'iso-grid' = null) {
			if (color === 'iso-grid') {
				session.background = 'iso-grid';
				session.emit('view');
				return { background: 'iso-grid' as const };
			}
			session.background = toIndex(color);
			session.emit('view');
			return { background: session.background ? PALETTE[session.background] : 'checkerboard' };
		}),

		/** Every painted pixel as one colour. Preview only unless `permanent`; `silhouette(null)` is off. */
		silhouette: mut(function (
			color: Color = '#000000',
			{ permanent = false, sprite }: { permanent?: boolean; sprite?: string } = {}
		) {
			const index = toIndex(color);
			if (!permanent) {
				session.silhouette = index;
				session.emit('view');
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

		state: ro(() => session.snapshot()),

		read_sprite: ro(function (sprite?: string, opts: string | ReadOpts = {}) {
			return windowRows(reading(sprite, typeof opts === 'string' ? { layer: opts } : opts));
		}),

		read_frame: ro(function (i?: number, { rect, animation, set, pkg }: FrameOpts = {}) {
			return windowRows(frameAt(i, animation, rect, { set, pkg }));
		}),

		print_frame: ro(function (
			i?: number,
			{ rect, animation, legend, set, pkg }: FrameOpts & { legend?: Record<string, Color> } = {}
		) {
			const f = frameAt(i, animation, rect, { set, pkg });
			return { animation: f.animation, frame: f.frame, ...asciiOf(windowRows(f), legend) };
		}),

		diff_frames: ro(function (i: number, j: number, { rect, animation, set, pkg }: FrameOpts = {}) {
			const a = frameAt(i, animation, rect, { set, pkg });
			const b = frameAt(j, animation, rect, { set, pkg });
			return {
				animation: a.animation,
				frames: [a.frame, b.frame],
				...diffPixels(a.pixels, b.pixels, a.grid, a.box)
			};
		}),

		print_sprite: ro(function (
			sprite?: string,
			opts: string | (ReadOpts & { legend?: Record<string, Color> }) = {}
		) {
			const o = typeof opts === 'string' ? { layer: opts } : opts;
			const t = reading(sprite, o);
			return asciiOf(windowRows(t), o.legend);
		}),

		flush: ro(() => session.flush()),

		color: ro((c: Color) => toIndex(c)),

		iso_to_grid: ro((x: number, y: number, zOrOpts: number | { w?: number; z?: number } = 0) =>
			shape.isoToGrid(x, y, zOrOpts)
		),

		ramp: ro((from: Color, to: Color, steps = 8) =>
			rampOf(toIndex(from), toIndex(to), steps, session.swatches)
		),

		palette: paletteImpl,

		palettes: ro(() =>
			Object.fromEntries([
				['cube', ALL.length],
				...PRESET_NAMES.map((n) => [n, new Set(resolveSwatches(PRESETS[n])).size])
			])
		)
	};
}
