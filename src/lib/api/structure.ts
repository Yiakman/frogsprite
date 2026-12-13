// Structure, selection, deletion, copying, and reset commands.
import { GRIDS, type GridSize } from '../core/grid.ts';
import { BASE, copyOfSprite, isLinked, layerOf, links, newLayer, shownAs } from '../core/layers.ts';
import { freeName, taken } from '../core/names.ts';
import * as selection from '../core/selection.ts';
import * as storage from '../io/storage.ts';
import type { CommandContext } from './context.ts';

export function structureCommands(ctx: CommandContext) {
	const { session, mut, ro, target, source, animOf } = ctx;

	return {
		new_package: mut(function (name: string) {
			taken(session.packages, name, 'package');
			session.packages.push({ name, sets: [] });
			session.setSelection({ pkg: name, set: '', sprite: '', anim: '', layer: '' });
			return name;
		}),

		new_set: mut(function (name: string, grid: GridSize) {
			const pkg = session.requirePackage();
			taken(pkg.sets, name, 'set');
			if (!GRIDS.includes(grid))
				throw new Error(`grid must be one of ${GRIDS.join(', ')} (got ${grid})`);
			pkg.sets.push({ name, grid, sprites: [], animations: [] });
			session.setSelection({ ...session.sel, set: name, sprite: '', anim: '', layer: '' });
			return name;
		}),

		new_sprite: mut(function (name: string) {
			const set = session.requireSet();
			taken(set.sprites, name, 'sprite');
			set.sprites.push({ name, layers: [newLayer(BASE, set.grid)] });
			session.setSelection({ ...session.sel, sprite: name, layer: BASE });
			return name;
		}),

		select: ro(function (pkg?: string, set?: string, sprite?: string) {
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
				if (!session.packages.some((p) => p.name === pkg)) throw new Error(`no package "${pkg}"`);
				session.setSelection({ pkg, set: '', sprite: '', anim: '', layer: '' });
			}
			if (set !== undefined) {
				const found = session.requirePackage().sets.find((s) => s.name === set);
				if (!found) throw new Error(`no set "${set}"`);
				const next = selection.onSet(
					session.sel,
					set,
					found.animations.map((a) => a.name)
				);
				if (next.moved) session.stop();
				session.setSelection(next.sel);
			}
			if (sprite !== undefined) {
				if (!session.requireSet().sprites.some((s) => s.name === sprite))
					throw new Error(`no sprite "${sprite}"`);
				session.stop();
				session.setSelection({ ...session.sel, sprite, layer: '' });
			}
			return { ...session.sel };
		}),

		/** Copy an existing sprite into a new one, layers and all (same set only). */
		clone_sprite: mut(function (from: string, to: string) {
			const set = session.requireSet();
			const src = set.sprites.find((s) => s.name === from);
			if (!src) throw new Error(`no sprite "${from}"`);
			taken(set.sprites, to, 'sprite');
			set.sprites.push(copyOfSprite(src, to, set.grid, set.grid, set.sprites, true));
			session.setSelection({ ...session.sel, sprite: to, layer: '' });
			return to;
		}),

		/** Remove a sprite and its layers; refuses while referenced unless `{ force: true }`. */
		delete_sprite: mut(function (name: string, { force = false } = {}) {
			const set = session.requireSet();
			const i = set.sprites.findIndex((s) => s.name === name);
			if (i < 0) throw new Error(`no sprite "${name}" in set "${set.name}"`);
			const used = set.animations.filter((a) => a.frames.some((f) => f.sprite === name));
			const shownBy = set.sprites.flatMap((sp) =>
				sp.layers.filter((l) => isLinked(l) && l.from === name).map((l) => `${sp.name}.${l.name}`)
			);
			if ((used.length || shownBy.length) && !force) {
				const uses = [
					used.length ? `frames in ${used.map((a) => `"${a.name}"`).join(', ')}` : '',
					shownBy.length ? `linked layers ${shownBy.join(', ')}` : ''
				].filter(Boolean);
				const fixes = [
					used.length ? 'drops those frames' : '',
					shownBy.length ? 'bakes those layers' : ''
				]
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
			session.stop();
			if (session.sel.sprite === name)
				session.setSelection({ ...session.sel, sprite: set.sprites[0]?.name ?? '', layer: '' });
			return {
				deleted: name,
				framesDropped: dropped,
				layersBaked: baked,
				sprites: set.sprites.map((s) => s.name)
			};
		}),

		/** Remove a set, with every sprite and animation in it. */
		delete_set: mut(function (name: string) {
			const pkg = session.requirePackage();
			const i = pkg.sets.findIndex((s) => s.name === name);
			if (i < 0) throw new Error(`no set "${name}" in package "${pkg.name}"`);
			const [gone] = pkg.sets.splice(i, 1);
			session.stop();
			if (session.sel.set === name) {
				const next = pkg.sets[0];
				session.setSelection({
					...session.sel,
					set: next?.name ?? '',
					sprite: next?.sprites[0]?.name ?? '',
					layer: '',
					anim: next?.animations[0]?.name ?? ''
				});
			}
			return { deleted: name, sprites: gone.sprites.length, sets: pkg.sets.map((s) => s.name) };
		}),

		/** Remove a package and everything under it. */
		delete_package: mut(function (name: string) {
			const i = session.packages.findIndex((p) => p.name === name);
			if (i < 0) throw new Error(`no package "${name}"`);
			const [gone] = session.packages.splice(i, 1);
			session.stop();
			if (session.sel.pkg === name) {
				session.setSelection({ pkg: '', set: '', sprite: '', anim: '', layer: '' });
				session.selectFirst();
			}
			return {
				deleted: name,
				sets: gone.sets.length,
				packages: session.packages.map((p) => p.name)
			};
		}),

		/** Duplicate a whole set into the active package, sprites and animations and all. */
		copy_set: mut(function (
			name: string,
			{
				from = {},
				to,
				animations = true
			}: { from?: { pkg?: string }; to?: string; animations?: boolean } = {}
		) {
			const pkg = session.requirePackage();
			const src = source(name, from.pkg);
			const copy = storage.readSet(storage.setPayload(src))!;
			if (!animations) copy.animations = [];
			copy.name = to ? (taken(pkg.sets, to, 'set'), to) : freeName(pkg.sets, src.name);
			session.stop();
			pkg.sets.push(copy);
			session.setSelection({
				pkg: pkg.name,
				set: copy.name,
				sprite: copy.sprites[0]?.name ?? '',
				layer: '',
				anim: copy.animations[0]?.name ?? ''
			});
			return {
				set: copy.name,
				grid: copy.grid,
				sprites: copy.sprites.length,
				animations: copy.animations.map((a) => a.name)
			};
		}),

		/** Copy a sprite into the active set, upscaling cleanly into larger grids. */
		copy_sprite: mut(function (
			name: string,
			{ from = {}, to }: { from?: { set?: string; pkg?: string }; to?: string } = {}
		) {
			const set = session.requireSet();
			const src = source(from.set, from.pkg);
			const sprite = src.sprites.find((s) => s.name === name);
			if (!sprite) throw new Error(`no sprite "${name}" in set "${src.name}"`);
			if (src.grid > set.grid)
				throw new Error(
					`can't copy a ${src.grid}x${src.grid} sprite into a ${set.grid}x${set.grid} set — upscale only. ` +
						`export_png() it and import_image(png, { pixel: true }) it back to go smaller.`
				);
			const named = to ? (taken(set.sprites, to, 'sprite'), to) : freeName(set.sprites, name);
			set.sprites.push(copyOfSprite(sprite, named, src.grid, set.grid, src.sprites, src === set));
			session.stop();
			session.setSelection({ ...session.sel, sprite: named, layer: '' });
			return { sprite: named, from: src.grid, to: set.grid, layers: sprite.layers.length };
		}),

		/** Duplicate an animation inside its set. */
		copy_animation: mut(function (name: string, { to }: { to?: string } = {}) {
			const set = session.requireSet();
			const src = animOf(name);
			const named = to ? (taken(set.animations, to, 'animation'), to) : freeName(set.animations, name);
			const frames = storage.readFrames(src.frames, new Set(set.sprites.map((s) => s.name)));
			set.animations.push({ name: named, frames });
			session.stop();
			session.setSelection({ ...session.sel, anim: named });
			return { animation: named, frames: frames.length };
		}),

		/** Copy frames from one animation into another in the same set, effects and all. */
		copy_frames: mut(function (
			name: string,
			{
				which = '*',
				to,
				at
			}: { which?: number | number[] | '*'; to?: string; at?: number } = {}
		) {
			const src = animOf(name);
			const dest = animOf(to);
			if (!src.frames.length) throw new Error(`animation "${src.name}" has no frames`);
			const picked = selection.targetFrames(src.frames.length, which).map((i) => src.frames[i]);
			const known = new Set(session.requireSet().sprites.map((s) => s.name));
			const frames = storage.readFrames(picked, known);
			const index = at === undefined ? dest.frames.length : at;
			if (!Number.isInteger(index) || index < 0 || index > dest.frames.length)
				throw new Error(`at ${at} is outside 0..${dest.frames.length}`);
			dest.frames.splice(index, 0, ...frames);
			session.stop();
			session.setSelection({ ...session.sel, anim: dest.name });
			return { animation: dest.name, copied: frames.length, frames: dest.frames.length };
		}),

		/** Copy a layer into the active sprite. */
		copy_layer: mut(function (name: string, { from, to }: { from?: string; to?: string } = {}) {
			const dest = target().sprite;
			const src = from ? target(from).sprite : dest;
			const layer = layerOf(src, name);
			const named = to ? (taken(dest.layers, to, 'layer'), to) : freeName(dest.layers, name);
			if (isLinked(layer)) {
				const sprites = session.requireSet().sprites;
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
			session.setSelection({ ...session.sel, layer: named });
			return { sprite: dest.name, layer: named, layers: dest.layers.map((l) => l.name) };
		}),

		reset: mut(function () {
			session.stop();
			session.packages = [];
			session.setSelection({ pkg: '', set: '', sprite: '', anim: '', layer: '' });
		})
	};
}
