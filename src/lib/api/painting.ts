// Painting, pixel transforms, image import, and geometric/isometric shapes.
import {
	ISO_FACES,
	projectFace,
	put,
	reflect as reflectHalf,
	rotate as spin,
	shift as slide,
	SIDES,
	stamp as blit,
	type IsoFace,
	type Side
} from '../core/grid.ts';
import { BASE, flatten, newLayer, paintable } from '../core/layers.ts';
import { taken } from '../core/names.ts';
import { ISO_FACE } from '../core/normals.ts';
import { TRANSPARENT } from '../core/palette.ts';
import * as shape from '../core/shapes.ts';
import type { Point } from '../core/shapes.ts';
import type { Sprite } from '../core/types.ts';
import { imageToPixels, type ImageSource, type ImportOptions } from '../io/image.ts';
import type { Color, CommandContext, RotateOpts, ShapeOpts } from './context.ts';

export function paintingCommands(ctx: CommandContext) {
	const { session, mut, toIndex, target, assertAlbedo, paintNormals } = ctx;

	return {
		paint_pixel: mut(function (x: number, y: number, color: Color, sprite?: string) {
			const t = target(sprite);
			put(paintable(t.layer), t.grid, x, y, toIndex(color));
		}),

		/** `color` is one colour for the whole row, or an array of `grid` colours (null = leave as-is). */
		paint_row: mut(function (y: number, color: Color | Color[], sprite?: string) {
			const t = target(sprite);
			const px = paintable(t.layer);
			for (let x = 0; x < t.grid; x++) {
				const c = Array.isArray(color) ? color[x] : color;
				if (Array.isArray(color) && c === null) continue;
				put(px, t.grid, x, y, toIndex(c));
			}
		}),

		/** `color` is one colour for the whole column, or an array of `grid` colours (null = leave as-is). */
		paint_column: mut(function (x: number, color: Color | Color[], sprite?: string) {
			const t = target(sprite);
			const px = paintable(t.layer);
			for (let y = 0; y < t.grid; y++) {
				const c = Array.isArray(color) ? color[y] : color;
				if (Array.isArray(color) && c === null) continue;
				put(px, t.grid, x, y, toIndex(c));
			}
		}),

		/** Draw a whole sprite from ASCII art. One char per pixel, `.` and ` ` leave the pixel untouched. */
		paint_map: mut(function (rows: string[], legend: Record<string, Color>, sprite?: string) {
			const t = target(sprite);
			const px = paintable(t.layer);
			if (rows.length > t.grid) throw new Error(`${rows.length} rows given, grid is ${t.grid}`);
			const resolved = Object.fromEntries(
				Object.entries(legend).map(([k, v]) => [k, toIndex(v)])
			);
			rows.forEach((row, y) => {
				if (row.length > t.grid) throw new Error(`row ${y} is ${row.length} wide, grid is ${t.grid}`);
				[...row].forEach((ch, x) => {
					if (ch === '.' || ch === ' ') return;
					if (!(ch in resolved))
						throw new Error(`char "${ch}" at (${x},${y}) is not in the legend`);
					px[y * t.grid + x] = resolved[ch];
				});
			});
		}),

		clear: mut(function (color: Color = null, sprite?: string) {
			const t = target(sprite);
			paintable(t.layer).fill(toIndex(color));
		}),

		/** Pixelate an image into the grid (async). Uses the host decoder or pure-JS PNG decoding. */
		import_image: mut(async function (
			source: ImageSource,
			opts: ImportOptions & { sprite?: string; newSprite?: string; layer?: string } = {}
		) {
			const set = session.requireSet();
			const { sprite: into, newSprite, layer, ...rest } = opts;
			if (newSprite) taken(set.sprites, newSprite, 'sprite');
			const pixels = await imageToPixels(source, set.grid, rest, {
				decode: session.host.decodeImage,
				swatches: session.swatches
			});
			let name: string;
			let dest: { name: string; pixels: Uint8Array };
			if (newSprite) {
				const sprite: Sprite = { name: newSprite, layers: [newLayer(BASE, set.grid)] };
				set.sprites.push(sprite);
				name = sprite.name;
				dest = { name: BASE, pixels: paintable(sprite.layers[0]) };
				session.stop();
				session.setSelection({ ...session.sel, sprite: newSprite, layer: BASE });
			} else {
				const t = target(into, layer);
				name = t.sprite.name;
				dest = { name: t.layer.name, pixels: paintable(t.layer) };
			}
			dest.pixels.set(pixels);
			return {
				sprite: name,
				layer: dest.name,
				grid: set.grid,
				colours: new Set(pixels.filter((p) => p)).size
			};
		}),

		/** Paint another sprite into this one at an offset, baking the composited source. */
		stamp: mut(function (
			from: string,
			{
				dx = 0,
				dy = 0,
				wrap = false,
				sprite,
				layer
			}: { dx?: number; dy?: number; wrap?: boolean; sprite?: string; layer?: string } = {}
		) {
			const set = session.requireSet();
			const src = set.sprites.find((s) => s.name === from);
			if (!src) throw new Error(`no sprite "${from}" in set "${set.name}"`);
			const t = target(sprite, layer);
			if (src.name === t.sprite.name)
				throw new Error(
					`stamp("${from}") would read and write the same sprite — clone_sprite it first`
				);
			const painted = blit(
				paintable(t.layer),
				flatten(src, set.grid, undefined, set.sprites),
				set.grid,
				dx,
				dy,
				wrap
			);
			return { sprite: t.sprite.name, layer: t.layer.name, from, painted };
		}),

		/** Stamp a flat motif onto a 2:1 iso face (`top` / `left` / `right`) of the current sprite. */
		project_face: mut(function (
			from: string,
			face: IsoFace,
			{
				dx = 0,
				dy = 0,
				sprite,
				layer,
				normals
			}: { dx?: number; dy?: number; sprite?: string; layer?: string; normals?: boolean } = {}
		) {
			if (!ISO_FACES.includes(face))
				throw new Error(
					`project_face needs one of ${ISO_FACES.join(', ')} (got ${JSON.stringify(face)})`
				);
			const set = session.requireSet();
			const src = set.sprites.find((s) => s.name === from);
			if (!src) throw new Error(`no sprite "${from}" in set "${set.name}"`);
			const t = target(sprite, layer);
			if (src.name === t.sprite.name)
				throw new Error(
					`project_face("${from}") would read and write the same sprite — clone_sprite it first`
				);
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

		/** Mirror half the sprite onto the other half (`'left' | 'right' | 'up' | 'down'`). */
		reflect: mut(function (from: Side, sprite?: string) {
			if (!SIDES.includes(from))
				throw new Error(`reflect needs one of ${SIDES.join(', ')} (got ${JSON.stringify(from)})`);
			const t = target(sprite);
			reflectHalf(paintable(t.layer), t.grid, from);
		}),

		/** Turn a sprite in steps of 30°, positive clockwise. */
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

		/** Shift a sprite's pixels, optionally wrapping at the grid edges. */
		shift: mut(function (
			dx: number,
			dy: number,
			opts: string | { wrap?: boolean; sprite?: string; layer?: string } = {}
		) {
			const o = typeof opts === 'string' ? { sprite: opts } : opts;
			const t = target(o.sprite, o.layer);
			slide(paintable(t.layer), t.grid, dx, dy, o.wrap ?? false);
		})
	};
}

export function shapeCommands(ctx: CommandContext) {
	const { mut, toIndex, target, assertAlbedo, paintNormals } = ctx;

	return {
		line: mut(function (
			x0: number,
			y0: number,
			x1: number,
			y1: number,
			color: Color,
			{ width = 1, sprite, layer }: ShapeOpts & { width?: number } = {}
		) {
			const t = target(sprite, layer);
			const painted = shape.line(paintable(t.layer), t.grid, x0, y0, x1, y1, toIndex(color), width);
			return { sprite: t.sprite.name, layer: t.layer.name, shape: 'line', painted };
		}),

		rect: mut(function (
			x0: number,
			y0: number,
			x1: number,
			y1: number,
			color: Color,
			{ fill = true, sprite, layer }: ShapeOpts = {}
		) {
			const t = target(sprite, layer);
			const painted = shape.rect(paintable(t.layer), t.grid, x0, y0, x1, y1, toIndex(color), fill);
			return { sprite: t.sprite.name, layer: t.layer.name, shape: 'rect', painted };
		}),

		square: mut(function (
			x: number,
			y: number,
			size: number,
			color: Color,
			{ fill = true, sprite, layer }: ShapeOpts = {}
		) {
			const t = target(sprite, layer);
			const painted = shape.square(paintable(t.layer), t.grid, x, y, size, toIndex(color), fill);
			return { sprite: t.sprite.name, layer: t.layer.name, shape: 'square', painted };
		}),

		circle: mut(function (
			cx: number,
			cy: number,
			r: number,
			color: Color,
			{ fill = true, sprite, layer }: ShapeOpts = {}
		) {
			const t = target(sprite, layer);
			const painted = shape.circle(paintable(t.layer), t.grid, cx, cy, r, toIndex(color), fill);
			return { sprite: t.sprite.name, layer: t.layer.name, shape: 'circle', painted };
		}),

		ellipse: mut(function (
			cx: number,
			cy: number,
			rx: number,
			ry: number,
			color: Color,
			{ fill = true, sprite, layer }: ShapeOpts = {}
		) {
			const t = target(sprite, layer);
			const painted = shape.ellipse(
				paintable(t.layer),
				t.grid,
				cx,
				cy,
				rx,
				ry,
				toIndex(color),
				fill
			);
			return { sprite: t.sprite.name, layer: t.layer.name, shape: 'ellipse', painted };
		}),

		triangle: mut(function (
			x0: number,
			y0: number,
			x1: number,
			y1: number,
			x2: number,
			y2: number,
			color: Color,
			{ fill = true, sprite, layer }: ShapeOpts = {}
		) {
			const t = target(sprite, layer);
			const painted = shape.triangle(
				paintable(t.layer),
				t.grid,
				x0,
				y0,
				x1,
				y1,
				x2,
				y2,
				toIndex(color),
				fill
			);
			return { sprite: t.sprite.name, layer: t.layer.name, shape: 'triangle', painted };
		}),

		polygon: mut(function (
			points: Point[],
			color: Color,
			{ fill = true, sprite, layer }: ShapeOpts = {}
		) {
			const t = target(sprite, layer);
			const painted = shape.polygon(paintable(t.layer), t.grid, points, toIndex(color), fill);
			return { sprite: t.sprite.name, layer: t.layer.name, shape: 'polygon', painted };
		}),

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
			if (normals)
				paintNormals(t, (n) => shape.isoTile(n, t.grid, cx, cy, w, c ? ISO_FACE.top : 0, fill));
			return { sprite: t.sprite.name, layer: t.layer.name, shape: 'iso_tile', painted };
		}),

		iso_fill: mut(function (
			ox: number,
			oy: number,
			w: number,
			color: Color,
			{
				fill = true,
				odd,
				sprite,
				layer,
				normals
			}: ShapeOpts & { odd?: Color; normals?: boolean } = {}
		) {
			const t = target(sprite, layer);
			const px = paintable(t.layer);
			assertAlbedo(t, normals);
			const c = toIndex(color);
			const o = odd === undefined ? undefined : toIndex(odd);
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
					shape.isoFill(
						n,
						t.grid,
						ox,
						oy,
						w,
						c ? ISO_FACE.top : 0,
						o === undefined ? undefined : o ? ISO_FACE.top : 0,
						fill
					)
				);
			return { sprite: t.sprite.name, layer: t.layer.name, shape: 'iso_fill', painted };
		}),

		iso_box: mut(function (
			cx: number,
			cy: number,
			w: number,
			d: number,
			h: number,
			colors: { top: Color; left?: Color; right?: Color; outline?: Color },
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
			const facets = new Set(
				(h === 0 ? [faces.top] : [faces.top, faces.left, faces.right]).filter(
					(i) => i !== undefined && i !== TRANSPARENT
				)
			).size;
			return { sprite: t.sprite.name, layer: t.layer.name, shape: 'iso_box', painted, facets };
		})
	};
}
