// Layer stack, linked layers, tiling, parallax scrolling, waypoint paths, pose cycling, and flatten.
import { patchEffects } from '../core/fx.ts';
import { tile as tileAcross } from '../core/grid.ts';
import {
	BASE,
	bakedBase,
	closes,
	cycles,
	frameStep,
	isLinked,
	layerOf,
	links,
	loops,
	moves,
	newLayer,
	paintable,
	pathAt,
	period as periodOf,
	placeAt,
	poseAt,
	scrollStep,
	shownAs,
	type Waypoint
} from '../core/layers.ts';
import { freeName, taken } from '../core/names.ts';
import type { CommandContext } from './context.ts';

export function layerCommands(ctx: CommandContext) {
	const { session, mut, ro, target, seen, animOf, readGround } = ctx;

	return {
		new_layer: mut(function (
			name?: string,
			{
				at,
				above,
				below,
				base
			}: { at?: 'top' | 'bottom'; above?: string; below?: string; base?: number | true } = {}
		) {
			const t = target();
			const sprite = t.sprite;
			const named = name ?? freeName(sprite.layers, `layer-${sprite.layers.length}`);
			taken(sprite.layers, named, 'layer');
			const made = newLayer(named, t.grid);
			const ground = readGround(base);
			if (ground !== undefined) made.base = ground;
			sprite.layers.splice(placeAt(t.sprite, t.layer.name, { at, above, below }), 0, made);
			session.setSelection({ ...session.sel, layer: named });
			return { sprite: sprite.name, layer: named, layers: sprite.layers.map((l) => l.name) };
		}),

		link_layer: mut(function (
			from: string,
			{
				name,
				dx = 0,
				dy = 0,
				wrap = false,
				at,
				above,
				below,
				sprite,
				base
			}: {
				name?: string;
				dx?: number;
				dy?: number;
				wrap?: boolean;
				at?: 'top' | 'bottom';
				above?: string;
				below?: string;
				sprite?: string;
				base?: number | true | null;
			} = {}
		) {
			const ground = readGround(base);
			const t = target(sprite);
			const src = t.sprites.find((sp) => sp.name === from);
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
			const geometry = {
				...(Math.round(dx) && { dx: Math.round(dx) }),
				...(Math.round(dy) && { dy: Math.round(dy) }),
				...(wrap && { wrap: true as const })
			};
			const existing = name ? t.sprite.layers.find((l) => l.name === name) : undefined;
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
				const i = t.sprite.layers.findIndex((l) => l.name === name);
				t.sprite.layers[i] = {
					name: existing.name,
					from,
					...placed,
					...(existing.hidden && { hidden: true })
				};
				session.setSelection({ ...session.sel, layer: existing.name });
				return { sprite: t.sprite.name, layer: existing.name, from, ...placed, updated: true };
			}
			const named = name ?? freeName(t.sprite.layers, from);
			taken(t.sprite.layers, named, 'layer');
			t.sprite.layers.splice(placeAt(t.sprite, t.layer.name, { at, above, below }), 0, {
				name: named,
				from,
				...placed
			});
			session.setSelection({ ...session.sel, layer: named });
			return { sprite: t.sprite.name, layer: named, from, ...placed, updated: false };
		}),

		unlink_layer: mut(function (name?: string, { sprite }: { sprite?: string } = {}) {
			const t = target(sprite, name);
			if (!isLinked(t.layer))
				throw new Error(`"${t.layer.name}" is already a painted layer — there is no link to break`);
			const was = t.layer.from;
			const i = t.sprite.layers.findIndex((l) => l.name === t.layer.name);
			const base = bakedBase(t.layer.base, t.layer.dy ?? 0, t.grid, t.grid);
			t.sprite.layers[i] = {
				name: t.layer.name,
				pixels: shownAs(t.layer, t.grid, t.sprites),
				...(t.layer.hidden && { hidden: true }),
				...(base !== undefined && { base })
			};
			return { sprite: t.sprite.name, layer: t.layer.name, was };
		}),

		select_layer: ro(function (name: string) {
			const t = target();
			layerOf(t.sprite, name);
			session.setSelection({ ...session.sel, layer: name });
			return name;
		}),

		delete_layer: mut(function (name: string) {
			const t = target();
			const sprite = t.sprite;
			if (sprite.layers.length === 1)
				throw new Error(`"${sprite.name}" is down to one layer — a sprite must keep at least one`);
			const i = sprite.layers.findIndex((l) => l.name === name);
			if (i < 0) throw new Error(`no layer "${name}" in sprite "${sprite.name}"`);
			sprite.layers.splice(i, 1);
			if (session.sel.layer === name) session.setSelection({ ...session.sel, layer: '' });
			return { deleted: name, layers: sprite.layers.map((l) => l.name) };
		}),

		hide_layer: mut(function (name?: string, on = true) {
			const t = target(undefined, name);
			if (on) t.layer.hidden = true;
			else delete t.layer.hidden;
			return { sprite: t.sprite.name, layer: t.layer.name, hidden: !!t.layer.hidden };
		}),

		set_layers: mut(function (
			layers: (string | { name: string; hidden?: boolean; base?: number | true | null })[]
		) {
			const t = target();
			const sprite = t.sprite;
			if (!Array.isArray(layers) || !layers.length)
				throw new Error('layers must be a non-empty array');
			const wanted = layers.map((l) => (typeof l === 'string' ? { name: l } : l));
			const names = wanted.map((l) => l.name);
			if (new Set(names).size !== names.length) throw new Error('a layer is listed twice');
			const have = sprite.layers.map((l) => l.name);
			const missing = have.filter((n) => !names.includes(n));
			if (missing.length)
				throw new Error(
					`set_layers must list every layer — "${missing.join('", "')}" left out. Use delete_layer to remove one.`
				);
			const next = wanted.map((l) => {
				const found = layerOf(sprite, l.name);
				const { hidden: _was, base: had, ...rest } = found;
				const ground = readGround(l.base);
				return {
					...rest,
					...(l.hidden && { hidden: true as const }),
					...(ground !== undefined && { base: ground }),
					...(l.base !== null && ground === undefined && had !== undefined && { base: had })
				};
			});
			sprite.layers = next;
			return {
				sprite: sprite.name,
				layers: next.map((l) => (l.hidden ? `${l.name} (hidden)` : l.name))
			};
		}),

		tile_layer: mut(function (
			layer?: string,
			{ period, from = 0, sprite }: { period: number; from?: number; sprite?: string } = {} as any
		) {
			const t = target(sprite, layer);
			const px = paintable(t.layer);
			const copies = tileAcross(px, t.grid, period, from);
			return {
				sprite: t.sprite.name,
				layer: t.layer.name,
				period,
				copies,
				repeatsEvery: periodOf(px, t.grid)
			};
		}),

		scroll_layer: mut(function (
			layer: string,
			{
				speed,
				animation,
				sprite,
				wrap = true,
				seamless = true
			}: { speed: number; animation?: string; sprite?: string; wrap?: boolean; seamless?: boolean }
		) {
			if (!Number.isFinite(speed))
				throw new Error('scroll_layer needs a numeric speed in px per frame');
			const anim = animOf(animation);
			if (!anim.frames.length) throw new Error(`animation "${anim.name}" has no frames to scroll`);
			const t = target(sprite);
			const l = layerOf(t.sprite, layer);
			const n = anim.frames.length;
			const p = periodOf(shownAs(l, t.grid, t.sprites), t.grid);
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
			session.stop();
			return { animation: anim.name, layer, speed, frames: n, repeatsEvery: p, seamless: ok };
		}),

		move_layers: mut(function (
			names: string | string[],
			{
				path,
				unit = 1,
				animation,
				sprite,
				wrap = false,
				seamless = true
			}: {
				path: [number, number][];
				unit?: number;
				animation?: string;
				sprite?: string;
				wrap?: boolean;
				seamless?: boolean;
			}
		) {
			const list = Array.isArray(names) ? names : [names];
			if (!list.length || list.some((n) => typeof n !== 'string' || !n))
				throw new Error('move_layers needs a layer name, or a list of them');
			if (!Array.isArray(path) || !path.length)
				throw new Error(
					'move_layers needs a path: [[x, y], [x, y]…], in whatever unit you count in'
				);
			const route: Waypoint[] = path.map((p, i) => {
				if (!Array.isArray(p) || p.length !== 2 || !p.every((n) => Number.isFinite(n)))
					throw new Error(`waypoint ${i} of the path is not an [x, y] pair of numbers`);
				return [Number(p[0]), Number(p[1])] as Waypoint;
			});
			if (!Number.isFinite(unit))
				throw new Error('move_layers unit must be a number of pixels per path step');
			const anim = animOf(animation);
			if (!anim.frames.length)
				throw new Error(`animation "${anim.name}" has no frames to move over`);
			const t = target(sprite);
			for (const n of list) layerOf(t.sprite, n);
			const n = anim.frames.length;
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
			session.stop();
			return {
				animation: anim.name,
				layers: list.length,
				frames: n,
				unit,
				from: at[0],
				to: at[n - 1],
				closed: closes(route)
			};
		}),

		cycle_layers: mut(function (
			names: string[],
			{
				animation,
				every = 1,
				sprite,
				seamless = true
			}: { animation?: string; every?: number; sprite?: string; seamless?: boolean } = {}
		) {
			if (!Array.isArray(names) || names.length < 2)
				throw new Error('cycle_layers needs at least two layer names to cycle between');
			const anim = animOf(animation);
			if (!anim.frames.length)
				throw new Error(`animation "${anim.name}" has no frames to cycle over`);
			const t = target(sprite);
			for (const n of names) layerOf(t.sprite, n);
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
			session.stop();
			return { animation: anim.name, layers: names.length, every, frames: n, seamless: ok };
		}),

		flatten_sprite: mut(function (sprite?: string) {
			const t = target(sprite);
			const was = t.sprite.layers.length;
			t.sprite.layers = [{ name: BASE, pixels: seen(t) }];
			session.setSelection({ ...session.sel, layer: BASE });
			return { sprite: t.sprite.name, was, layers: [BASE] };
		})
	};
}
