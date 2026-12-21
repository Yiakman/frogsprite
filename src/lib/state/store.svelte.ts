// Thin Svelte 5 reactive adapter over the framework-free `Session`.
//
// `Session` stays 100% Svelte-free and accepts an optional `host.wrap` hook; here we pass `$state`
// so in-place mutations to `packages` metadata (adding/reordering layers, frames, or frame effects)
// remain fine-grained reactive across `$derived` and `{#each}` blocks while Svelte leaves the
// `Uint8Array` pixel buffers unproxied. Coarse channels (`doc`, `selection`, `playback`, `view`,
// `raw`, `canvas`) bridge scalar/top-level updates via `createSubscriber`, keeping `raw` off
// `view` (so palette clicks and zoom never re-flatten) and `canvas` off `doc` (so live drags
// redraw only the canvas without rescanning palettes or re-encoding thumbnails per pixel).
import { createSubscriber } from 'svelte/reactivity';
import { Session } from '../core/session.ts';
import type { Frame, Layer, Package, Painted, Sprite } from '../core/types.ts';
import * as browser from '../io/browser.ts';
import * as storage from '../io/storage.ts';

class Editor {
	readonly session: Session;

	/** Momentary keyboard peek (`\`) — UI-only, ORed with `session.peekApi` in `raw`. */
	peekKey = $state(false);
	/** Momentary canvas peek button — UI-only, kept separate from `peekKey` so holds never fight. */
	peekPointer = $state(false);
	/** Which right-panel accordion section is open — UI-only, not persisted. */
	panelSection = $state<'palette' | 'frame' | 'layers'>('palette');

	#subDoc: () => void;
	#subSel: () => void;
	#subPlay: () => void;
	#subView: () => void;
	#subRaw: () => void;
	#subCanvas: () => void;

	constructor() {
		this.session = new Session({
			wrap: <T>(value: T): T => {
				const reactive = $state(value);
				return reactive;
			},
			save: (packages) => storage.save(packages),
			flush: () => storage.flush(),
			onInspect: () => {
				this.panelSection = 'frame';
			},
			isRawHeld: () => this.peekKey || this.peekPointer,
			decodeImage: browser.decodeImageBrowser,
			writeFile: browser.downloadFile,
			show: browser.show
		});

		this.#subDoc = createSubscriber((update) =>
			this.session.subscribe((k) => {
				if (k === 'doc') update();
			})
		);
		this.#subSel = createSubscriber((update) =>
			this.session.subscribe((k) => {
				if (k === 'selection' || k === 'doc') update();
			})
		);
		this.#subPlay = createSubscriber((update) =>
			this.session.subscribe((k) => {
				if (k === 'playback' || k === 'doc') update();
			})
		);
		this.#subView = createSubscriber((update) =>
			this.session.subscribe((k) => {
				if (k === 'view') update();
			})
		);
		this.#subRaw = createSubscriber((update) =>
			this.session.subscribe((k) => {
				if (k === 'raw') update();
			})
		);
		this.#subCanvas = createSubscriber((update) =>
			this.session.subscribe((k) => {
				if (k === 'canvas') update();
			})
		);
	}

	get packages(): Package[] {
		this.#subDoc();
		return this.session.packages;
	}
	get sel() {
		this.#subSel();
		return this.session.sel;
	}
	get revision(): number {
		this.#subDoc();
		return this.session.revision;
	}

	get color(): number {
		this.#subView();
		return this.session.color;
	}
	set color(v: number) {
		if (this.session.color === v) return;
		this.session.color = v;
		this.session.emit('view');
	}

	get background(): number | 'iso-grid' {
		this.#subView();
		return this.session.background;
	}
	get silhouette(): number {
		this.#subView();
		return this.session.silhouette;
	}
	get onion(): boolean {
		this.#subView();
		return this.session.onion;
	}
	get swatchSet(): string {
		this.#subView();
		return this.session.swatchSet;
	}
	get swatches(): number[] | null {
		this.#subView();
		return this.session.swatches ? this.session.swatches.slice() : null;
	}
	get zoom(): number {
		this.#subView();
		return this.session.zoom;
	}
	get zoomAt(): { x: number; y: number } | null {
		this.#subView();
		return this.session.zoomAt;
	}
	set zoomAt(v: { x: number; y: number } | null) {
		if (this.session.zoomAt === v) return;
		this.session.zoomAt = v;
		this.session.emit('view');
	}

	get peekApi(): boolean {
		this.#subRaw();
		return this.session.peekApi;
	}
	get raw(): boolean {
		this.#subRaw();
		return this.session.peekApi || this.peekKey || this.peekPointer;
	}
	/** Drop the momentary holds only — a window blur can leave a held key or button stuck. */
	releaseHolds() {
		this.peekKey = false;
		this.peekPointer = false;
	}

	get frame(): number {
		this.#subPlay();
		return this.session.frame;
	}
	get inspectIndex(): number {
		this.#subPlay();
		return this.session.inspectIndex;
	}
	set inspectIndex(v: number) {
		if (this.session.inspectIndex === v) return;
		this.session.inspectIndex = v;
		this.session.emit('playback');
	}
	get inspect(): Frame | undefined {
		this.#subDoc();
		this.#subSel();
		this.#subPlay();
		return this.session.inspect;
	}
	get phase(): number {
		this.#subPlay();
		return this.session.phase;
	}
	set phase(v: number) {
		if (this.session.phase === v) return;
		this.session.phase = v;
		this.session.emit('playback');
	}
	get running(): boolean {
		this.#subPlay();
		return this.session.running;
	}

	get pkg() {
		this.#subDoc();
		this.#subSel();
		return this.session.pkg;
	}
	get set() {
		this.#subDoc();
		this.#subSel();
		return this.session.set;
	}
	get sprite() {
		this.#subDoc();
		this.#subSel();
		return this.session.sprite;
	}
	get anim() {
		this.#subDoc();
		this.#subSel();
		return this.session.anim;
	}
	get frames(): Frame[] {
		this.#subDoc();
		this.#subSel();
		return this.session.frames;
	}
	get shown(): Sprite | undefined {
		this.#subDoc();
		this.#subSel();
		this.#subPlay();
		return this.session.shown;
	}
	get shownLayer(): Layer | undefined {
		this.#subDoc();
		this.#subSel();
		this.#subPlay();
		return this.session.shownLayer;
	}
	get linked(): boolean {
		this.#subDoc();
		this.#subSel();
		this.#subPlay();
		return this.session.linked;
	}
	get transformed(): boolean {
		this.#subDoc();
		this.#subSel();
		this.#subPlay();
		return this.session.transformed;
	}
	get shownPixels(): Uint8Array | undefined {
		this.#subDoc();
		this.#subSel();
		this.#subPlay();
		this.#subRaw();
		this.#subCanvas();
		void this.peekKey;
		void this.peekPointer;
		return this.session.shownPixels;
	}

	requirePackage() {
		return this.session.requirePackage();
	}
	requireSet() {
		return this.session.requireSet();
	}
	requireSprite() {
		return this.session.requireSprite();
	}
	requireAnimation() {
		return this.session.requireAnimation();
	}

	play() {
		this.session.play();
	}
	pause() {
		this.session.pause();
	}
	stop() {
		this.session.stop();
	}
	step(delta = 1) {
		this.session.step(delta);
	}
	viewFrame(i: number) {
		this.session.viewFrame(i);
	}
	snapshot() {
		return this.session.snapshot();
	}
	touchCanvas() {
		this.session.touchCanvas();
	}
	save() {
		this.session.save();
	}

	load() {
		this.session.packages = storage.load();
		this.session.selectFirst();
		this.session.emit('doc');
	}

	/** First visit only: drop the shipped examples in, so the editor opens on a sprite. */
	async seed() {
		const packages = await storage.examples();
		if (!packages.length || this.session.packages.length) return;
		this.session.packages = packages;
		this.session.selectFirst();
		this.save();
	}

	selectFirst(pkg = this.session.packages[0]) {
		this.session.selectFirst(pkg);
	}
}

export const editor = new Editor();

/**
 * Read a layer's pixels from anywhere reactive — a component, a `$derived`, an `$effect`. Writes
 * to the buffer are invisible to Svelte, so anything that reaches for `layer.pixels` directly
 * renders once and never updates again. Going through here subscribes to `revision`, which every
 * `save()` bumps. Writers can mutate `layer.pixels` directly and call `editor.save()`.
 */
export function pixelsOf(layer: Painted): Uint8Array {
	void editor.revision;
	return layer.pixels;
}
