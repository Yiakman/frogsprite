// Whole-animation effect presets and motion recipe modal form builders used by FramePanel.
// Pure TypeScript with zero `.svelte` runtime imports so `node --test` can exercise every preset,
// parser, and recipe submission directly against `createEngine()`.
import type { FrogspriteEngine } from '../api/engine.ts';
import type { HUES } from '../core/palette.ts';
import type { Sprite } from '../core/types.ts';
import type { Request } from './Dialog.svelte';

// ---- whole-animation effect presets ----------------------------------------
// Recipes over every frame at once, for anyone who has no idea what `fx` or `trail` mean. Each
// one calls set_effects() inside fs.batch() — the same writer the controls use — so each is a
// single undo step.

// Spectrum order, not palette order: a *cycle* has to walk the rainbow, and palette.ts lists the
// six as RGB-then-CMY, which lands red→green→blue on consecutive frames and reads as flashing.
const SPECTRUM: typeof HUES = ['red', 'yellow', 'green', 'cyan', 'blue', 'magenta'];

const odd = (n: number) => [...Array(n).keys()].filter((i) => i % 2);
/** The `i`th of six even blocks of frames — the ones a hue lands on. */
const block = (n: number, i: number) =>
	[...Array(n).keys()].filter((f) => Math.min(5, Math.floor((f / n) * 6)) === i);

export type EffectPreset = {
	name: string;
	what: string;
	run: (frames: number, fs: FrogspriteEngine) => void;
};

export const EFFECT_PRESETS: EffectPreset[] = [
	{
		name: 'Comet',
		what: 'a 5-frame motion trail on every frame',
		run: (_, fs) => fs.set_effects('*', { trail: 5 })
	},
	{
		name: 'Ghost',
		what: 'a shorter, fainter trail',
		run: (_, fs) => fs.set_effects('*', { trail: { frames: 3, fade: 0.4 } })
	},
	{
		name: 'Flash',
		what: 'every other frame inverted',
		run: (n, fs) => fs.set_effects(odd(n), { fx: { invert: true } })
	},
	{
		name: 'Fade in',
		what: 'the first frame scans in from the top',
		run: (_, fs) => fs.set_effects(0, { transition: 'scan-down' })
	},
	// shaped, not uniform: a silhouette is an accent on one beat. Spread over every frame it
	// never lets the sprite draw normally, which is how it turns into static.
	{
		name: 'Impact',
		what: 'a silhouette flash on the last frame only',
		run: (n, fs) => fs.set_effects(n - 1, { transition: 'silhouette', trail: null })
	},
	{
		name: 'Hue cycle',
		what: 'the six hues spread across the run',
		run: (n, fs) => {
			for (let i = 0; i < SPECTRUM.length; i++) {
				const indices = block(n, i);
				if (indices.length) fs.set_effects(indices, { fx: { hue: SPECTRUM[i] } });
			}
		}
	},
	{
		name: 'Clear effects',
		what: 'strip every effect from every frame',
		run: (_, fs) => fs.set_effects('*', { fx: null, trail: null, transition: null })
	}
];

// ---- motion recipe parsers & dialog specs ----------------------------------

export function parseLayerNames(raw: string, min: number, command: string): string[] {
	const list = raw
		.split(',')
		.map((s) => s.trim())
		.filter(Boolean);
	if (list.length < min) {
		const need = min === 2 ? 'at least two layer names' : 'at least one layer name';
		throw new Error(`${command} needs ${need}`);
	}
	return list;
}

export function parseWaypoints(raw: string): [number, number][] {
	const pts = raw
		.split(/[\s;]+/)
		.filter(Boolean)
		.map((pair, idx) => {
			const rawParts = pair.split(',');
			const parts = rawParts.map(Number);
			if (
				rawParts.length !== 2 ||
				rawParts.some((s) => !s.trim()) ||
				parts.some((n) => !Number.isFinite(n))
			)
				throw new Error(`Waypoint ${idx + 1} "${pair}" is not an x,y pair of numbers`);
			return parts as [number, number];
		});
	if (!pts.length) throw new Error('move_layers needs at least one waypoint');
	return pts;
}

export function scrollRecipe(
	sprite: Sprite,
	activeLayerName: string | undefined,
	fs: FrogspriteEngine
): Request {
	const layerOptions = sprite.layers.map((l) => l.name);
	return {
		title: 'Scroll layer across animation',
		fields: [
			{
				name: 'layer',
				options: layerOptions,
				value: activeLayerName ?? layerOptions[0],
				required: true
			},
			{
				name: 'speed',
				type: 'number',
				value: -2,
				step: 1,
				required: true,
				placeholder: 'px / frame (-2)'
			},
			{ name: 'wrap', options: ['yes', 'no'], value: 'yes' },
			{ name: 'seamless', options: ['yes', 'no'], value: 'yes' }
		],
		submit: (v) => {
			fs.scroll_layer(v.layer, {
				speed: Number(v.speed),
				wrap: v.wrap !== 'no',
				seamless: v.seamless !== 'no'
			});
		}
	};
}

export function cycleRecipe(sprite: Sprite, fs: FrogspriteEngine): Request {
	const layerNames = sprite.layers.map((l) => l.name).join(', ');
	return {
		title: 'Cycle layer poses across animation',
		fields: [
			{
				name: 'layers',
				value: layerNames,
				required: true,
				placeholder: 'layer-0, layer-1, ...'
			},
			{
				name: 'every',
				type: 'number',
				value: 1,
				step: 1,
				required: true,
				placeholder: 'frames per pose (1)'
			},
			{ name: 'seamless', options: ['yes', 'no'], value: 'yes' }
		],
		submit: (v) => {
			const list = parseLayerNames(v.layers, 2, 'cycle_layers');
			fs.cycle_layers(list, {
				every: Number(v.every) || 1,
				seamless: v.seamless !== 'no'
			});
		}
	};
}

export function moveRecipe(
	sprite: Sprite,
	activeLayerName: string | undefined,
	fs: FrogspriteEngine
): Request {
	return {
		title: 'Move layers along path across animation',
		fields: [
			{
				name: 'layers',
				value: activeLayerName ?? sprite.layers[0]?.name,
				required: true,
				placeholder: 'layer names (comma-separated)'
			},
			{
				name: 'path',
				value: '0,0; 1,0; 1,1; 0,1; 0,0',
				required: true,
				placeholder: 'x1,y1; x2,y2; ...'
			},
			{
				name: 'unit',
				type: 'number',
				value: 1,
				step: 1,
				required: true,
				placeholder: 'pixels per unit (1)'
			},
			{ name: 'wrap', options: ['no', 'yes'], value: 'no' },
			{ name: 'seamless', options: ['yes', 'no'], value: 'yes' }
		],
		submit: (v) => {
			const list = parseLayerNames(v.layers, 1, 'move_layers');
			const pts = parseWaypoints(v.path);
			fs.move_layers(list, {
				path: pts,
				unit: Number(v.unit) || 1,
				wrap: v.wrap === 'yes',
				seamless: v.seamless !== 'no'
			});
		}
	};
}
