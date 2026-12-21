<script lang="ts">
	import { frogsprite as fs } from '../api/commands';
	import { form, notify } from './Dialog.svelte';
	import FxControls from './FxControls.svelte';
	import {
		cycleRecipe,
		EFFECT_PRESETS,
		moveRecipe,
		scrollRecipe,
		type EffectPreset
	} from './frameRecipes';
	import { steps, TRANSITIONS, type EffectPatch, type LayerViewPatch } from '../core/fx';
	import { isLinked } from '../core/layers';
	import { editor } from '../state/store.svelte';

	const set = $derived(editor.set);
	const frames = $derived(editor.frames);
	/** The frame this panel shows — whatever was last clicked in the timeline, not the playhead.
	 * While playback runs the playhead moves; this stays put, so the panel never flickers. */
	const at = $derived(editor.inspectIndex);
	const picked = $derived(at >= 0 && at < frames.length ? frames[at] : undefined);
	const subSteps = $derived(picked && set ? steps(picked, set.grid) : 1);

	// Inspected sprite's layers & active layer inspection
	const pickedSprite = $derived(
		picked && set ? set.sprites.find((s) => s.name === picked.sprite) : undefined
	);
	const pickedLayers = $derived(pickedSprite?.layers ?? []);
	let selectedLayerName = $state<string | undefined>(undefined);
	const activeLayerName = $derived(
		pickedLayers.some((l) => l.name === selectedLayerName)
			? selectedLayerName
			: pickedLayers[0]?.name
	);
	const activeLayer = $derived(pickedLayers.find((l) => l.name === activeLayerName));
	const activeView = $derived(
		activeLayerName && picked?.layers ? picked.layers[activeLayerName] : undefined
	);

	const layerHasOverrides = (layerName: string) => {
		const v = picked?.layers?.[layerName];
		return !!v && Object.keys(v).length > 0;
	};

	const TRAIL_DOTS = [1, 2, 3, 4, 5];

	// Sticky, because effects are usually uniform: set it once and keep clicking.
	let scope = $state<'frame' | 'all'>('frame');

	function run(fn: () => unknown) {
		try {
			fn();
		} catch (e) {
			notify((e as Error).message);
		}
	}

	/**
	 * Every control writes through the one command, so the presets and the console share undo,
	 * validation and persistence. `all` sends '*', which is one undo step for the batch.
	 */
	function apply(patch: EffectPatch) {
		const target = at;
		if (target < 0) return;
		run(() => {
			fs.set_effects(scope === 'all' ? '*' : target, patch);
			// When playback is off, hold the edited frame on the canvas so every change previews
			// there. While playing, leave the loop alone — the panel edits the frame without
			// hijacking the run; the change shows when the loop reaches that frame.
			if (!editor.running && editor.frame !== target) editor.viewFrame(target);
			// A held frame shows its transition finished, so a transition you just set is judged at
			// the one moment it looks like none at all — land in the middle once; the scrubber (and
			// the loop) take over from there. Gaining a transition also changes the sub-step count,
			// which can leave `phase` stranded past the new end.
			if (editor.frame === target) {
				const f = editor.frames[target];
				if (patch.transition && f && set) editor.phase = Math.floor((steps(f, set.grid) - 1) / 2);
			}
		});
	}

	/** Every layer control writes through this one guarded writer — no target layer, no write. */
	function layerPatch(patch: LayerViewPatch | null) {
		if (activeLayerName) apply({ layers: { [activeLayerName]: patch } });
	}

	// A preset is one gesture: batch folds the set_effects() calls inside it into a single
	// checkpoint/settle/save, so Hue cycle costs one ⌘Z and one serialisation pair.
	const preset = (p: EffectPreset) => run(() => fs.batch(() => p.run(editor.frames.length, fs)));

	/** Change `sprite` or `ms` on the inspected frame via the command engine. */
	const updateFrame = (patch: { sprite?: string; ms?: number }) =>
		at >= 0 && run(() => fs.update_frame(at, patch));

	const removeFrame = (i: number) => run(() => fs.remove_frame(i));
</script>

{#if set}
	{#if picked}
		<!-- Details and config for the *inspected* frame — picked in the timeline, independent of
		     playback. Editing holds the frame on the canvas, so every change previews there. -->
		<div class="wrap" data-testid="frame-panel">
			<h2>
				Frame
				<span class="now">
					{at + 1} / {frames.length}{editor.frame === at ? ' · on canvas' : ''}
				</span>
			</h2>

			<div class="row">
				<select
					value={picked.sprite}
					onchange={(e) => updateFrame({ sprite: e.currentTarget.value })}
				>
					{#each set.sprites as s (s.name)}
						<option value={s.name}>{s.name}</option>
					{/each}
				</select>
				<button
					onclick={() => editor.viewFrame(at)}
					title="Hold this frame on the canvas"
					data-testid="frame-hold">hold</button
				>
				<input
					type="number"
					min="10"
					step="10"
					value={picked.ms}
					aria-label="Frame duration in milliseconds"
					onchange={(e) => {
						const ms = Number(e.currentTarget.value);
						if (!Number.isFinite(ms) || !(ms > 0)) {
							e.currentTarget.value = String(picked.ms);
							return;
						}
						updateFrame({ ms });
					}}
				/>
				<span class="unit">ms</span>
				<button
					class="del"
					aria-label="Remove frame {at + 1}"
					onclick={() => removeFrame(at)}>×</button
				>
			</div>

			<div class="scope" role="group" aria-label="What a change applies to">
				<button
					class:on={scope === 'frame'}
					aria-pressed={scope === 'frame'}
					onclick={() => (scope = 'frame')}>this frame</button
				>
				<button
					class:on={scope === 'all'}
					aria-pressed={scope === 'all'}
					title="Apply every change to all {frames.length} frames, in one undo step"
					onclick={() => (scope = 'all')}
					data-testid="scope-all">all frames ({frames.length})</button
				>
			</div>

			{#if scope === 'all'}
				<!-- the scope is sticky on purpose, so it has to say so where you are clicking:
				     otherwise a switch flipped several actions ago silently hits every frame -->
				<p class="warn" data-testid="scope-warning">
					Every change below lands on all {frames.length} frames. ⌘Z takes the batch back.
				</p>
			{/if}

			<FxControls value={picked.fx} onpatch={(fx) => apply({ fx })} />

			<div class="row">
				<span class="lbl">trail</span>
				{#each TRAIL_DOTS as n (n)}
					<button
						class="dot ghost"
						class:on={(picked.trail?.frames ?? 0) >= n}
						aria-pressed={(picked.trail?.frames ?? 0) >= n}
						aria-label="Trail of {n} frame{n === 1 ? '' : 's'}"
						title="{n} frame{n === 1 ? '' : 's'} of trail — click again to clear"
						onclick={() => apply({ trail: picked?.trail?.frames === n ? null : n })}
					></button>
				{/each}
				{#if picked.trail}
					<input
						class="fade"
						type="range"
						min="0.2"
						max="0.9"
						step="0.05"
						value={picked.trail.fade ?? 0.6}
						aria-label="Trail fade"
						title="How much brightness each step back keeps"
						onchange={(e) =>
							apply({
								trail: { frames: picked!.trail!.frames, fade: Number(e.currentTarget.value) }
							})}
					/>
				{/if}
			</div>

			<div class="row">
				<span class="lbl">transition</span>
				<select
					value={picked.transition?.kind ?? ''}
					data-testid="transition"
					onchange={(e) => apply({ transition: e.currentTarget.value || null })}
				>
					<option value="">none</option>
					{#each TRANSITIONS as t (t)}
						<option value={t}>{t}</option>
					{/each}
				</select>
			</div>

			{#if picked.trail && picked.transition?.kind === 'silhouette'}
				<!-- documented in docs/animation.md, which is no use at the moment you click it -->
				<p class="warn" data-testid="trail-silhouette-warning">
					Silhouette flattens the trail too — these {picked.trail.frames} ghosts go flat, not
					dim. Put the trail on the frames either side to keep a visible tail.
				</p>
			{/if}

			{#if picked.transition && !editor.running}
				<!-- A held frame shows its transition finished, so without this you could never
				     see the middle of one while authoring it. `phase` already drives the canvas. -->
				<div class="row">
					<span class="lbl">reveal</span>
					<input
						class="grow"
						type="range"
						min="0"
						max={subSteps - 1}
						step="1"
						bind:value={editor.phase}
						aria-label="Scrub the transition"
						title="Drag to move through the transition"
						data-testid="scrub"
					/>
					<span class="pct">{Math.round(((editor.phase + 1) / subSteps) * 100)}%</span>
				</div>
			{/if}

			{#if pickedLayers.length > 0}
				<div class="layer-section" data-testid="layer-section">
					<div class="row layer-tabs" role="tablist" aria-label="Sprite layers">
						<span class="lbl">layers</span>
						<div class="layer-pills">
							{#each pickedLayers as l (l.name)}
								<button
									class="layer-pill"
									class:sel={activeLayerName === l.name}
									class:has-fx={layerHasOverrides(l.name)}
									role="tab"
									aria-selected={activeLayerName === l.name}
									data-testid="layer-tab-{l.name}"
									title="{l.name}{isLinked(l) ? ` (linked to ${l.from})` : ''}{layerHasOverrides(l.name) ? ' · has overrides' : ''}"
									onclick={() => (selectedLayerName = l.name)}
								>
									{l.name}
									{#if isLinked(l)}<span class="link-tag">link</span>{/if}
									{#if layerHasOverrides(l.name)}<span class="fx-dot">●</span>{/if}
								</button>
							{/each}
						</div>
					</div>

					{#if activeLayer && activeLayerName}
						<FxControls value={activeView} layer={activeLayerName} onpatch={layerPatch}>
							{#snippet extraChips()}
								<button
									class:on={activeView?.hidden === true}
									aria-pressed={activeView?.hidden === true}
									title="Hide this layer on this frame"
									onclick={() =>
										layerPatch({ hidden: activeView?.hidden === true ? null : true })}
									data-testid="layer-chip-hide">hide</button
								>
								<button
									class:on={activeView?.hidden === false}
									aria-pressed={activeView?.hidden === false}
									title="Show this layer on this frame (overriding layer default hidden)"
									onclick={() =>
										layerPatch({ hidden: activeView?.hidden === false ? null : false })}
									data-testid="layer-chip-show">show</button
								>
								<button
									class:on={activeView?.wrap === true}
									aria-pressed={activeView?.wrap === true}
									title="Wrap layer when scrolled past edges"
									onclick={() => layerPatch({ wrap: activeView?.wrap === true ? null : true })}
									data-testid="layer-chip-wrap">wrap</button
								>
								<button
									class:on={activeView?.wrap === false}
									aria-pressed={activeView?.wrap === false}
									title="Clip layer at edges (overriding link default wrap)"
									onclick={() => layerPatch({ wrap: activeView?.wrap === false ? null : false })}
									data-testid="layer-chip-clip">clip</button
								>
							{/snippet}
						</FxControls>

						<div class="row">
							<span class="lbl">layer base</span>
							<input
								type="number"
								min="0"
								value={activeView?.base ?? ''}
								placeholder={activeLayer.base === true
									? 'auto'
									: activeLayer.base !== undefined
										? String(activeLayer.base)
										: 'none'}
								aria-label="{activeLayerName} ground row depth override"
								title="Ground row override for depth sorting"
								onchange={(e) => {
									const v = e.currentTarget.value.trim();
									layerPatch({ base: v !== '' ? Number(v) : null });
								}}
							/>
							<button
								disabled={activeView?.base === undefined}
								aria-label="Reset ground row override for {activeLayerName}"
								title="Reset ground row override to layer default"
								onclick={() => layerPatch({ base: null })}>⌀</button
							>
							<button
								disabled={!layerHasOverrides(activeLayerName)}
								class="reset-layer"
								title="Clear all overrides for {activeLayerName} on this frame"
								onclick={() => layerPatch(null)}
								data-testid="reset-layer-btn">reset {activeLayerName}</button
							>
						</div>
					{/if}
				</div>
			{/if}

			<div class="presets">
				{#each EFFECT_PRESETS as p (p.name)}
					<button
						class="preset"
						title={p.what}
						disabled={!editor.frames.length}
						onclick={() => preset(p)}>{p.name}</button
					>
				{/each}
			</div>

			<div class="presets motion-presets" data-testid="motion-presets">
				<span class="lbl">motion</span>
				<button
					class="preset"
					title="Scroll a repeating layer seamlessly across this animation (scroll_layer)"
					disabled={!editor.frames.length || !pickedLayers.length}
					onclick={() => pickedSprite && form(scrollRecipe(pickedSprite, activeLayerName, fs))}
					data-testid="motion-scroll">Scroll layer…</button
				>
				<button
					class="preset"
					title="Cycle through a ring of layers/poses across this animation (cycle_layers)"
					disabled={!editor.frames.length || pickedLayers.length < 2}
					onclick={() => pickedSprite && form(cycleRecipe(pickedSprite, fs))}
					data-testid="motion-cycle">Cycle poses…</button
				>
				<button
					class="preset"
					title="Move layer(s) along a waypoint path across this animation (move_layers)"
					disabled={!editor.frames.length || !pickedLayers.length}
					onclick={() => pickedSprite && form(moveRecipe(pickedSprite, activeLayerName, fs))}
					data-testid="motion-move">Move path…</button
				>
			</div>
		</div>
	{:else if frames.length}
		<div class="wrap" data-testid="frame-panel">
			<h2>Frame</h2>
			<p class="none">Click a frame in the timeline to inspect and configure it here.</p>
		</div>
	{:else}
		<div class="wrap" data-testid="frame-panel">
			<h2>Frame</h2>
			<p class="none">No frames in this animation. Add a frame to inspect and configure effects.</p>
		</div>
	{/if}
{/if}

<style>
	.wrap {
		display: flex;
		flex-direction: column;
		gap: 4px;
		padding: 0.75rem;
	}
	h2 {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.5rem;
		margin: 0 0 0.15rem;
		font-size: 0.7rem;
		text-transform: uppercase;
		letter-spacing: 0.08em;
		color: #888;
	}
	.now {
		display: flex;
		text-transform: none;
		letter-spacing: 0;
		color: #666;
		font-variant-numeric: tabular-nums;
	}
	.row,
	.scope,
	.presets {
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
	.scope {
		margin-bottom: 2px;
	}
	.scope button {
		flex: 1;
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
	.dot.ghost {
		background: #1b1b1b;
	}
	.dot.ghost.on {
		background: #cfe9ff;
	}
	.fade,
	.grow {
		flex: 1;
		min-width: 4rem;
		accent-color: #7cf;
	}
	.pct {
		width: 2.4rem;
		text-align: right;
		font-size: 0.66rem;
		color: #6b8ea3;
		font-variant-numeric: tabular-nums;
	}
	select,
	input {
		background: #1a1a1a;
		color: #ddd;
		border: 1px solid #3a3a3a;
		border-radius: 3px;
		padding: 2px 4px;
		font-size: 0.75rem;
	}
	.row select {
		flex: 1;
		min-width: 0;
	}
	input[type='number'] {
		width: 3.5rem;
	}
	.warn {
		margin: 0;
		font-size: 0.66rem;
		line-height: 1.35;
		color: #d8b46a;
	}
	.unit {
		color: #6b8ea3;
		font-size: 0.66rem;
	}
	.preset {
		background: #1b1b1b;
		color: #bbb;
		border: 1px solid #3a3a3a;
		border-radius: 4px;
		padding: 0.15rem 0.45rem;
		font-size: 0.68rem;
		cursor: pointer;
	}
	.preset:hover:not(:disabled) {
		border-color: #4c87ab;
		color: #cfe9ff;
	}
	.presets {
		margin-top: 2px;
		padding-top: 4px;
		border-top: 1px solid #2a4a5a;
	}
	.layer-section {
		display: flex;
		flex-direction: column;
		gap: 3px;
		margin-top: 2px;
		padding-top: 4px;
		border-top: 1px solid #2a4a5a;
	}
	.layer-pills {
		display: flex;
		flex-wrap: wrap;
		gap: 3px;
		flex: 1;
	}
	.layer-pill {
		display: flex;
		align-items: center;
		gap: 3px;
		padding: 1px 6px;
		border-radius: 3px;
	}
	.layer-pill.sel {
		background: #24506b;
		border-color: #4c87ab;
		color: #cfe9ff;
	}
	.link-tag {
		font-size: 0.58rem;
		color: #7cf;
		background: #1b2f3d;
		padding: 0 2px;
		border-radius: 2px;
		line-height: 1.2;
	}
	.fx-dot {
		font-size: 0.5rem;
		color: #8a7;
		line-height: 1;
	}
	.reset-layer {
		margin-left: auto;
	}
	.del {
		border: none;
		background: none;
		color: #a55;
		padding: 0 0.3rem;
	}
	.none {
		margin: 0.15rem 0 0;
		font-size: 0.78rem;
		color: #555;
		line-height: 1.5;
	}
</style>
