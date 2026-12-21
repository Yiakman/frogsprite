// Animation management, frame effect patching, and playback transport commands.
import {
	patchEffects,
	readArrangement,
	readFx,
	readTrail,
	readTransition,
	steps,
	TRANSITIONS,
	type EffectPatch
} from '../core/fx.ts';
import { taken } from '../core/names.ts';
import * as selection from '../core/selection.ts';
import type { Frame } from '../core/types.ts';
import * as storage from '../io/storage.ts';
import type { CommandContext } from './context.ts';

/** Everything a frame may carry. `set_animation` refuses anything else rather than dropping it. */
const FRAME_KEYS = new Set(['sprite', 'ms', 'fx', 'trail', 'transition', 'layers']);
/** Fields `update_frame` edits directly; effect fields stay under `set_effects`. */
const UPDATE_FRAME_KEYS = new Set(['sprite', 'ms']);

function shiftIndex(cur: number, from: number, to: number): number {
	if (cur < 0) return cur;
	if (cur === from) return to;
	if (from < to && cur > from && cur <= to) return cur - 1;
	if (from > to && cur >= to && cur < from) return cur + 1;
	return cur;
}

export function animationCommands(ctx: CommandContext) {
	const { session, mut, ro, animOf } = ctx;

	return {
		new_animation: mut(function (name: string) {
			const set = session.requireSet();
			taken(set.animations, name, 'animation');
			set.animations.push({ name, frames: [] });
			session.stop();
			session.setSelection({ ...session.sel, anim: name });
			return name;
		}),

		select_animation: ro(function (name: string) {
			const set = session.requireSet();
			if (!set.animations.some((a) => a.name === name))
				throw new Error(`no animation "${name}" in set "${set.name}"`);
			session.stop();
			session.setSelection({ ...session.sel, anim: name });
			return name;
		}),

		/** Removes the frame list only — the sprites it referenced are untouched. */
		delete_animation: mut(function (name: string) {
			const set = session.requireSet();
			const i = set.animations.findIndex((a) => a.name === name);
			if (i < 0) throw new Error(`no animation "${name}" in set "${set.name}"`);
			set.animations.splice(i, 1);
			session.stop();
			if (session.sel.anim === name)
				session.setSelection({ ...session.sel, anim: set.animations[0]?.name ?? '' });
			return { deleted: name, animations: set.animations.map((a) => a.name) };
		}),

		/** Replace an animation's frames, creating the animation if it does not exist yet. */
		set_animation: mut(function (frames: Frame[], name?: string) {
			const set = session.requireSet();
			if (!Array.isArray(frames) || !frames.length)
				throw new Error('frames must be a non-empty array');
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
				const stray = Object.keys(f).filter((k) => !FRAME_KEYS.has(k));
				if (stray.length)
					throw new Error(
						`frame "${f.sprite}" has unknown key${stray.length > 1 ? 's' : ''} ${stray.map((k) => `"${k}"`).join(', ')} — a frame takes ${[...FRAME_KEYS].join(', ')}`
					);
			}
			const into = selection.targetAnimation(
				set.animations.map((a) => a.name),
				name,
				session.sel.anim
			);
			if (!into.exists) set.animations.push({ name: into.name, frames: [] });
			const anim = set.animations.find((a) => a.name === into.name)!;
			anim.frames = storage.readFrames(frames, new Set(set.sprites.map((s) => s.name)));
			session.stop();
			session.setSelection({ ...session.sel, anim: anim.name });
			return anim.frames.length;
		}),

		/** Merge or clear effects across one frame, a list of frames, or `'*'`. */
		set_effects: mut(function (
			target: number | number[] | '*',
			patch: EffectPatch,
			animation?: string
		) {
			const anim = animOf(animation);
			if (!anim.frames.length) throw new Error(`animation "${anim.name}" has no frames`);
			if (!patch || typeof patch !== 'object') throw new Error('patch must be an object');

			const at = selection.targetFrames(anim.frames.length, target);
			for (const i of at) anim.frames[i] = patchEffects(anim.frames[i], patch);
			return { animation: anim.name, frames: at.length };
		}),

		/** Insert a single frame into an animation (appending by default). */
		add_frame: mut(function (
			sprite: string,
			{ ms = 120, at, animation }: { ms?: number; at?: number; animation?: string } = {}
		) {
			const set = session.requireSet();
			const anim = animOf(animation);
			if (!set.sprites.some((s) => s.name === sprite))
				throw new Error(`no sprite "${sprite}" in set "${set.name}"`);
			if (!Number.isFinite(ms) || !(ms > 0))
				throw new Error(`frame "${sprite}" needs a positive ms`);
			const index = at === undefined ? anim.frames.length : at;
			if (!Number.isInteger(index) || index < 0 || index > anim.frames.length)
				throw new Error(`at ${at} is outside 0..${anim.frames.length}`);
			anim.frames.splice(index, 0, { sprite, ms });
			if (anim === session.anim) {
				let changed = false;
				if (session.frame >= index) {
					session.frame++;
					changed = true;
				}
				if (session.inspectIndex >= index) {
					session.inspectIndex++;
					changed = true;
				}
				if (changed) session.emit('playback');
			}
			return { animation: anim.name, index, sprite, ms, frames: anim.frames.length };
		}),

		/** Update `sprite` and/or `ms` on one frame, a list of frames, or `'*'`. */
		update_frame: mut(function (
			target: number | number[] | '*',
			patch: { sprite?: string; ms?: number },
			animation?: string
		) {
			const set = session.requireSet();
			const anim = animOf(animation);
			if (!anim.frames.length) throw new Error(`animation "${anim.name}" has no frames`);
			if (!patch || typeof patch !== 'object' || Array.isArray(patch))
				throw new Error('patch must be an object');
			const stray = Object.keys(patch).filter((k) => !UPDATE_FRAME_KEYS.has(k));
			if (stray.length)
				throw new Error(
					`update_frame has unknown key${stray.length > 1 ? 's' : ''} ${stray.map((k) => `"${k}"`).join(', ')} — update_frame takes sprite, ms (use set_effects for fx, trail, transition, layers)`
				);
			if (patch.sprite !== undefined && !set.sprites.some((s) => s.name === patch.sprite))
				throw new Error(`no sprite "${patch.sprite}" in set "${set.name}"`);
			if (patch.ms !== undefined && (!Number.isFinite(patch.ms) || !(patch.ms > 0)))
				throw new Error('frame needs a positive ms');

			const at = selection.targetFrames(anim.frames.length, target);
			for (const i of at) {
				if (patch.sprite !== undefined) anim.frames[i].sprite = patch.sprite;
				if (patch.ms !== undefined) anim.frames[i].ms = patch.ms;
			}
			if (anim === session.anim && session.frame >= 0 && at.includes(session.frame)) {
				const f = anim.frames[session.frame];
				const maxPhase = Math.max(0, steps(f, set.grid) - 1);
				if (session.phase > maxPhase) {
					session.phase = maxPhase;
					session.emit('playback');
				}
				if (!session.running && session.sel.sprite !== f.sprite) {
					session.setSelection({ ...session.sel, sprite: f.sprite });
				}
			}
			return { animation: anim.name, frames: at.length };
		}),

		/** Remove one frame, a list of frames, or `'*'` from an animation. */
		remove_frame: mut(function (target: number | number[] | '*', animation?: string) {
			const set = session.requireSet();
			const anim = animOf(animation);
			if (!anim.frames.length) throw new Error(`animation "${anim.name}" has no frames`);
			const indices = selection.targetFrames(anim.frames.length, target);
			const drop = new Set(indices);
			anim.frames = anim.frames.filter((_, i) => !drop.has(i));
			if (anim === session.anim) {
				const countBefore = (i: number) => indices.filter((r) => r < i).length;
				let changed = false;
				if (session.inspectIndex >= 0) {
					const shifted = session.inspectIndex - countBefore(session.inspectIndex);
					const nextInspect = Math.min(shifted, anim.frames.length - 1);
					if (nextInspect !== session.inspectIndex) {
						session.inspectIndex = nextInspect;
						changed = true;
					}
				}
				if (session.frame >= 0) {
					const droppedActive = drop.has(session.frame);
					const nextFrame = session.frame - countBefore(session.frame);
					if (!anim.frames.length || nextFrame >= anim.frames.length) {
						session.stop();
						changed = false; // stop() already emitted 'playback'
					} else {
						if (nextFrame !== session.frame) {
							session.frame = nextFrame;
							changed = true;
						}
						const f = anim.frames[session.frame];
						const maxPhase = Math.max(0, steps(f, set.grid) - 1);
						if (droppedActive) {
							session.phase = session.running ? 0 : maxPhase;
							changed = true;
						} else if (session.phase > maxPhase) {
							session.phase = maxPhase;
							changed = true;
						}
						if (!session.running && session.sel.sprite !== f.sprite) {
							session.setSelection({ ...session.sel, sprite: f.sprite });
						}
					}
				}
				if (changed) session.emit('playback');
			}
			return { animation: anim.name, removed: indices.length, frames: anim.frames.length };
		}),

		/** Move a frame from index `from` to index `to`, keeping active playback/inspect tracking in sync. */
		move_frame: mut(function (from: number, to: number, animation?: string) {
			const anim = animOf(animation);
			if (!anim.frames.length) throw new Error(`animation "${anim.name}" has no frames`);
			for (const [label, i] of [
				['from', from],
				['to', to]
			] as const) {
				if (!Number.isInteger(i) || i < 0 || i >= anim.frames.length)
					throw new Error(`${label} ${i} is outside 0..${anim.frames.length - 1}`);
			}
			if (from !== to) {
				const [item] = anim.frames.splice(from, 1);
				anim.frames.splice(to, 0, item);
				if (anim === session.anim) {
					const nextFrame = shiftIndex(session.frame, from, to);
					const nextInspect = shiftIndex(session.inspectIndex, from, to);
					if (nextFrame !== session.frame || nextInspect !== session.inspectIndex) {
						session.frame = nextFrame;
						session.inspectIndex = nextInspect;
						session.emit('playback');
					}
				}
			}
			return { animation: anim.name, from, to, frames: anim.frames.length };
		}),

		play: ro(() => session.play()),
		pause: ro(() => session.pause()),
		stop: ro(() => session.stop()),
		step: ro((delta = 1) => session.step(delta)),
		view_frame: ro((i: number) => session.viewFrame(i))
	};
}
