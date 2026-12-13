// Animation management, frame effect patching, and playback transport commands.
import {
	patchEffects,
	readArrangement,
	readFx,
	readTrail,
	readTransition,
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

export function animationCommands(ctx: CommandContext) {
	const { session, mut, ro } = ctx;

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
			const set = session.requireSet();
			const anim = animation
				? set.animations.find((a) => a.name === animation)
				: session.requireAnimation();
			if (!anim) throw new Error(`no animation "${animation}" in set "${set.name}"`);
			if (!anim.frames.length) throw new Error(`animation "${anim.name}" has no frames`);
			if (!patch || typeof patch !== 'object') throw new Error('patch must be an object');

			const at = selection.targetFrames(anim.frames.length, target);
			for (const i of at) anim.frames[i] = patchEffects(anim.frames[i], patch);
			return { animation: anim.name, frames: at.length };
		}),

		play: ro(() => session.play()),
		pause: ro(() => session.pause()),
		stop: ro(() => session.stop()),
		step: ro((delta = 1) => session.step(delta)),
		view_frame: ro((i: number) => session.viewFrame(i))
	};
}
