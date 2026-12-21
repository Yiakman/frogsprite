<script module lang="ts">
	/** Hue names to the palette entry a swatch should show, so the dot is the colour it applies. */
	const HUE_SWATCH: Record<string, string> = {
		red: '#ff0000',
		yellow: '#ffff00',
		green: '#00ff00',
		cyan: '#00ffff',
		blue: '#0000ff',
		magenta: '#ff00ff'
	};
</script>

<script lang="ts">
	import type { Snippet } from 'svelte';
	import type { Fx, FxPatch } from '../core/fx';
	import { HUES } from '../core/palette';

	type Props = {
		value?: Fx;
		/** When set, switches controls to per-layer override mode for this layer name. */
		layer?: string;
		onpatch: (patch: FxPatch) => void;
		/** Extra chips appended inside the chips row (e.g. hide/show/wrap/clip for layers). */
		extraChips?: Snippet;
	};

	let { value, layer, onpatch, extraChips }: Props = $props();

	const rowPrefix = $derived(layer ? 'layer ' : '');
	const scopeWord = $derived(layer ? 'layer ' : '');
	const targetSuffix = $derived(layer ? ` for ${layer}` : '');
	const tidPrefix = $derived(layer ? 'layer-chip' : 'chip');

	/** 30° steps either way, wrapped through 360, where landing on 0 means "no turn at all". */
	const turn = (cur: number, back: boolean) => (((cur + (back ? -30 : 30)) % 360) + 360) % 360;

	/** Toggle one boolean fx key. Passing `false` lets the validator drop it — see patchEffects. */
	const toggle = (key: 'invert' | 'flipX' | 'flipY') => onpatch({ [key]: !value?.[key] });

	/** Step the turn by 30°, or back with shift. Wrapping through 360 lands on 0, which clears it. */
	const spin = (back: boolean) => onpatch({ rotate: turn(value?.rotate ?? 0, back) || null });

	const nudge = (dx: number, dy: number) =>
		onpatch({ dx: (value?.dx ?? 0) + dx, dy: (value?.dy ?? 0) + dy });
</script>

<div class="chips">
	{#if layer}<span class="lbl">{layer}</span>{/if}
	<button
		class={{ on: Boolean(value?.invert) }}
		aria-pressed={!!value?.invert}
		title="Invert {scopeWord}colours"
		onclick={() => toggle('invert')}
		data-testid="{tidPrefix}-invert">inv</button
	>
	<button
		class={{ on: Boolean(value?.flipX) }}
		aria-pressed={!!value?.flipX}
		title="Mirror {scopeWord}left and right"
		onclick={() => toggle('flipX')}
		data-testid="{tidPrefix}-flipx">↔</button
	>
	<button
		class={{ on: Boolean(value?.flipY) }}
		aria-pressed={!!value?.flipY}
		title="Mirror {scopeWord}top and bottom"
		onclick={() => toggle('flipY')}
		data-testid="{tidPrefix}-flipy">↕</button
	>
	<button
		class={{ on: Boolean(value?.rotate) }}
		title={layer
			? 'Turn layer 30° clockwise — shift-click to go back'
			: 'Turn 30° clockwise about the centre — shift-click to go back'}
		onclick={(e) => spin(e.shiftKey)}
		data-testid="{tidPrefix}-rotate">↻{value?.rotate ?? 0}°</button
	>
	{@render extraChips?.()}
</div>

<div class="row">
	<span class="lbl">{rowPrefix}hue</span>
	{#each HUES as h (h)}
		<button
			class={['dot', { on: value?.hue === h }]}
			style:background={HUE_SWATCH[h]}
			aria-pressed={value?.hue === h}
			aria-label="{h} only{targetSuffix}"
			title={layer ? `Reduce ${layer} to ${h}` : `Reduce to ${h}`}
			onclick={() => onpatch({ hue: value?.hue === h ? null : h })}
		></button>
	{/each}
	<button
		class={['dot', 'none', { on: !value?.hue }]}
		aria-label="No hue reduction{targetSuffix}"
		title={layer ? `Leave ${layer} colours alone` : 'Leave the colours alone'}
		onclick={() => onpatch({ hue: null })}>⌀</button
	>
</div>

<div class="row">
	<span class="lbl">{rowPrefix}nudge</span>
	<button onclick={() => nudge(-1, 0)} aria-label="Nudge {scopeWord}left">←</button>
	<button onclick={() => nudge(0, -1)} aria-label="Nudge {scopeWord}up">↑</button>
	<button onclick={() => nudge(0, 1)} aria-label="Nudge {scopeWord}down">↓</button>
	<button onclick={() => nudge(1, 0)} aria-label="Nudge {scopeWord}right">→</button>
	{#if layer}
		<input
			type="number"
			value={value?.dx ?? ''}
			placeholder="dx"
			aria-label="{layer} dx offset"
			onchange={(e) => {
				const v = e.currentTarget.value.trim();
				onpatch({ dx: v !== '' ? Number(v) : null });
			}}
		/>
		<input
			type="number"
			value={value?.dy ?? ''}
			placeholder="dy"
			aria-label="{layer} dy offset"
			onchange={(e) => {
				const v = e.currentTarget.value.trim();
				onpatch({ dy: v !== '' ? Number(v) : null });
			}}
		/>
	{/if}
	<button
		disabled={!value?.dx && !value?.dy}
		aria-label={layer ? `Stop displacing ${layer}` : 'Stop displacing'}
		title={layer ? 'Reset layer displacement' : undefined}
		onclick={() => onpatch({ dx: null, dy: null })}>⌀</button
	>
</div>

<style>
	.row,
	.chips {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 3px;
	}
	.lbl {
		width: 3.9rem;
		flex: none;
		color: #6b8ea3;
		font-size: 0.66rem;
	}
	button {
		background: #222;
		color: #ddd;
		border: 1px solid #444;
		border-radius: 4px;
		padding: 1px 5px;
		font-size: 0.68rem;
		line-height: 1.5;
		cursor: pointer;
	}
	button.on {
		background: #24506b;
		border-color: #4c87ab;
		color: #cfe9ff;
	}
	button:disabled {
		opacity: 0.35;
		cursor: default;
	}
	.dot {
		width: 1.05rem;
		height: 1.05rem;
		padding: 0;
		border-radius: 50%;
		opacity: 0.4;
	}
	.dot.on {
		opacity: 1;
		box-shadow: 0 0 0 2px #cfe9ff;
	}
	.dot.none {
		background: #1b1b1b;
	}
	input[type='number'] {
		width: 3.5rem;
		background: #1a1a1a;
		color: #ddd;
		border: 1px solid #3a3a3a;
		border-radius: 3px;
		padding: 2px 4px;
		font-size: 0.75rem;
	}
</style>
