// Framework-free editor session: holds document packages, selection, undo/redo history, working
// palette, view settings, and playback state with zero Svelte or DOM dependencies.
//
// `store.svelte.ts` wraps a `Session` with Svelte 5 reactivity for the web UI; headless scripts
// and `node --test` instantiate `Session` directly with an in-memory default host.
import { compose, progress, steps } from './fx.ts';
import { createHistory, DEFAULT_LIMIT, type Entry, type History } from './history.ts';
import { flatten, isLinked, layerOf } from './layers.ts';
import { normaliseSwatches, PALETTE, toIndex as paletteToIndex } from './palette.ts';
import { targetLayer, type Selection } from './selection.ts';
import type { Frame, Layer, Package, Sprite } from './types.ts';
import type { ImageDecoder } from '../io/image.ts';
import * as storage from '../io/storage.ts';

export type ChangeKind = 'doc' | 'selection' | 'playback' | 'view' | 'raw' | 'canvas';

export type SessionHost = {
	/**
	 * Optional reactive wrapper applied whenever `session.packages` is initialized or replaced
	 * (e.g. Svelte 5's `$state` in `store.svelte.ts`). Defaults to identity in headless Node.
	 */
	wrap?: <T>(value: T) => T;
	/** Persist the current packages (browser wires localStorage; headless defaults to no-op). */
	save?: (packages: Package[]) => void;
	/** Flush any queued persistence write immediately. */
	flush?: () => void;
	/** Optional observer invoked whenever session state changes. */
	onChange?: (kind: ChangeKind) => void;
	/** Invoked when `step()` or `viewFrame()` inspects a frame (used by UI to open the Frame panel). */
	onInspect?: (frameIndex: number) => void;
	/** Momentary UI peek holds (`\` key / canvas button) that OR with `peekApi` for `raw`. */
	isRawHeld?: () => boolean;
	/** Image decoder for `import_image`; omitted defaults to pure-JS PNG decoding. */
	decodeImage?: ImageDecoder;
	/** Maximum undo snapshots retained (`0` disables history and skips snapshot serialization). */
	historyLimit?: number;
	/** File delivery hooks for `{ download: true }` / `{ show: true }`. */
	writeFile?: (data: Uint8Array | string, filename: string, mime: string) => void;
	show?: (url: string, title: string) => string;
};

const EMPTY_SEL: Selection = { pkg: '', set: '', sprite: '', anim: '', layer: '' };

const find = <T extends { name: string }>(list: T[], name: string) =>
	list.find((x) => x.name === name);

export class Session {
	#packages: Package[];
	sel: Selection = { ...EMPTY_SEL };
	color = 1;
	/** Canvas backdrop: a palette index, 0 for checkerboard, or `'iso-grid'`. View setting, not persisted. */
	background: number | 'iso-grid' = 0;
	/** Show every painted pixel as this index instead of its own colour. 0 is off. View setting. */
	silhouette = 0;
	/** Ghost previous and next frames under the held frame. View setting. */
	onion = false;
	/** Active working palette indices constraining hex snapping, or `null` for all 256. */
	swatches: number[] | null = null;
	/** Name of the active working palette, or `''` for all 256 (`cube`). */
	swatchSet = '';
	/** Canvas magnification (1..8). View setting, not persisted. */
	zoom = 1;
	/** One-shot focus point for a zoomed canvas, in pixel coordinates. */
	zoomAt: { x: number; y: number } | null = null;
	/** Sticky API toggle for `raw` peek mode. */
	peekApi = false;
	/** Index into the active animation's frames, or -1 when not looking at the animation. */
	frame = -1;
	/** Index of the frame currently inspected in the right panel, or -1. */
	inspectIndex = -1;
	/** Sub-step within the current frame (transitions have >1 sub-step). */
	phase = 0;
	/** True only while the playback timer is advancing frames. */
	running = false;
	/** Bumped on every committed document mutation (`save()` / `settle()`). */
	revision = 0;

	readonly #historyEnabled: boolean;
	readonly history: History;
	readonly host: SessionHost;

	#timer: ReturnType<typeof setTimeout> | undefined;
	#listeners = new Set<(kind: ChangeKind) => void>();
	#batching = false;
	#stroke: string | undefined;
	#strokeOpen = false;
	#strokeDirty = false;
	#lastRaw: string | undefined;

	constructor(host: SessionHost = {}) {
		this.host = host;
		const limit = host.historyLimit ?? DEFAULT_LIMIT;
		this.history = createHistory(limit);
		this.#historyEnabled = limit > 0;
		this.#packages = host.wrap ? host.wrap<Package[]>([]) : [];
	}

	get packages(): Package[] {
		return this.#packages;
	}
	set packages(value: Package[]) {
		this.#packages = this.host.wrap ? this.host.wrap(value) : value;
		this.#lastRaw = undefined;
	}

	subscribe(fn: (kind: ChangeKind) => void): () => void {
		this.#listeners.add(fn);
		return () => {
			this.#listeners.delete(fn);
		};
	}

	emit(kind: ChangeKind): void {
		for (const fn of this.#listeners) fn(kind);
		this.host.onChange?.(kind);
	}

	get batching(): boolean {
		return this.#batching;
	}

	get raw(): boolean {
		return this.peekApi || (this.host.isRawHeld?.() ?? false);
	}

	get pkg() {
		return find(this.packages, this.sel.pkg);
	}
	get set() {
		return this.pkg && find(this.pkg.sets, this.sel.set);
	}
	get sprite() {
		return this.set && find(this.set.sprites, this.sel.sprite);
	}
	get anim() {
		return this.set && find(this.set.animations, this.sel.anim);
	}
	get frames(): Frame[] {
		return this.anim?.frames ?? [];
	}

	get inspect(): Frame | undefined {
		return this.inspectIndex >= 0 && this.inspectIndex < this.frames.length
			? this.frames[this.inspectIndex]
			: undefined;
	}

	/** Active sprite, or the animation frame being held/played (as stored, without effects). */
	get shown(): Sprite | undefined {
		const set = this.set;
		if (set && this.frame >= 0) {
			const f = this.frames[this.frame];
			if (f) return find(set.sprites, f.sprite);
		}
		return this.sprite;
	}

	/** The layer an edit lands on — shared policy with commands so API and pointer agree. */
	get shownLayer(): Layer | undefined {
		const sprite = this.shown;
		if (!sprite) return undefined;
		const name = targetLayer(
			sprite.layers.map((l) => [l.name, !!l.hidden] as [string, boolean]),
			undefined,
			this.sel.layer
		);
		return layerOf(sprite, name);
	}

	get linked(): boolean {
		const l = this.shownLayer;
		return !!l && isLinked(l);
	}

	get transformed(): boolean {
		const f = this.frame >= 0 ? this.frames[this.frame] : undefined;
		return !!(f?.fx || f?.trail || f?.transition);
	}

	/** Pixels currently drawn: the composed frame with effects/transitions, or the flattened sprite. */
	get shownPixels(): Uint8Array | undefined {
		const set = this.set;
		const frames = this.frames;
		const grid = set?.grid ?? 0;
		const sprites = set?.sprites ?? [];
		if (this.raw) return this.shown && flatten(this.shown, grid, undefined, sprites);
		if (set && this.frame >= 0 && frames.length) {
			const n = steps(frames[this.frame], set.grid);
			return compose(frames, this.frame, set.sprites, set.grid, progress(this.phase, n));
		}
		return this.sprite && flatten(this.sprite, grid, undefined, sprites);
	}

	requirePackage() {
		const p = this.pkg;
		if (!p) throw new Error('no active package — call new_package(name) first');
		return p;
	}
	requireSet() {
		const s = this.set;
		if (!s) throw new Error('no active set — call new_set(name, grid) first');
		return s;
	}
	requireSprite() {
		const s = this.sprite;
		if (!s) throw new Error('no active sprite — call new_sprite(name) first');
		return s;
	}
	requireAnimation() {
		const set = this.requireSet();
		const anim = this.anim;
		if (!anim) throw new Error(`set "${set.name}" has no animation — call new_animation(name) first`);
		return anim;
	}

	#requireFrames() {
		const anim = this.requireAnimation();
		if (!anim.frames.length) throw new Error(`animation "${anim.name}" has no frames`);
		return anim;
	}

	setSelection(next: Selection): void {
		this.sel = next;
		this.emit('selection');
	}

	/** Open on the first sprite of a package (defaults to the first package). */
	selectFirst(pkg = this.packages[0]): void {
		if (!pkg) return;
		const set = pkg.sets[0];
		this.setSelection({
			pkg: pkg.name,
			set: set?.name ?? '',
			sprite: set?.sprites[0]?.name ?? '',
			layer: set?.sprites[0]?.layers[0]?.name ?? '',
			anim: set?.animations[0]?.name ?? ''
		});
	}

	/** Resolve a colour argument against this session's active working palette. */
	toIndex(color: number | string | null | undefined): number {
		return paletteToIndex(color, this.swatches);
	}

	/** Update this session's working palette and re-snap the active pen colour if needed. */
	setWorkingPalette(name: string, list: readonly number[] | null): number[] | null {
		const applied = normaliseSwatches(list);
		this.swatches = applied;
		this.swatchSet = name;
		if (applied && this.color && !applied.includes(this.color)) {
			this.color = this.toIndex(PALETTE[this.color]);
		}
		this.emit('view');
		return applied ? applied.slice() : null;
	}

	// ---- playback ----------------------------------------------------------

	#syncSelection() {
		const f = this.frames[this.frame];
		if (f && this.sel.sprite !== f.sprite) {
			this.sel = { ...this.sel, sprite: f.sprite };
			this.emit('selection');
		}
	}

	#hold(frame: Frame | undefined) {
		const set = this.set;
		this.phase = set && frame ? Math.max(0, steps(frame, set.grid) - 1) : 0;
	}

	#arm() {
		const set = this.set;
		const f = this.frames[this.frame];
		if (!set || !f) return this.stop();
		this.#timer = setTimeout(() => this.#tick(), f.ms / steps(f, set.grid));
	}

	#tick() {
		const set = this.set;
		const frames = this.frames;
		if (!set || !frames.length) return this.stop();
		const f = frames[this.frame] ?? frames[0];
		if (this.phase + 1 < steps(f, set.grid)) this.phase++;
		else {
			this.phase = 0;
			this.frame = (this.frame + 1) % frames.length;
		}
		this.emit('playback');
		this.#arm();
	}

	play(): void {
		const anim = this.#requireFrames();
		clearTimeout(this.#timer);
		if (this.frame < 0 || this.frame >= anim.frames.length) {
			this.frame = 0;
			this.phase = 0;
		}
		this.running = true;
		this.emit('playback');
		this.#arm();
	}

	pause(): void {
		clearTimeout(this.#timer);
		this.#timer = undefined;
		this.running = false;
		this.#hold(this.frames[this.frame]);
		this.#syncSelection();
		this.emit('playback');
	}

	stop(): void {
		const active = this.#timer !== undefined || this.running || this.frame !== -1 || this.phase !== 0;
		clearTimeout(this.#timer);
		this.#timer = undefined;
		this.running = false;
		this.frame = -1;
		this.phase = 0;
		if (active) this.emit('playback');
	}

	step(delta = 1): void {
		const anim = this.#requireFrames();
		clearTimeout(this.#timer);
		this.#timer = undefined;
		this.running = false;
		const n = anim.frames.length;
		this.frame = this.frame < 0 ? (delta > 0 ? 0 : n - 1) : ((this.frame + delta) % n + n) % n;
		this.#hold(anim.frames[this.frame]);
		this.inspectIndex = this.frame;
		this.#syncSelection();
		this.host.onInspect?.(this.frame);
		this.emit('playback');
	}

	viewFrame(i: number): void {
		const anim = this.#requireFrames();
		if (!Number.isInteger(i) || i < 0 || i >= anim.frames.length)
			throw new Error(`frame ${i} is outside 0..${anim.frames.length - 1}`);
		clearTimeout(this.#timer);
		this.#timer = undefined;
		this.running = false;
		this.frame = i;
		this.#hold(anim.frames[i]);
		this.inspectIndex = i;
		this.#syncSelection();
		this.host.onInspect?.(i);
		this.emit('playback');
	}

	// ---- history, transactions & persistence -------------------------------

	#raw(): string {
		if (this.#lastRaw === undefined) {
			this.#lastRaw = storage.serialise(this.packages);
		}
		return this.#lastRaw;
	}

	snap(): Entry {
		return {
			raw: this.#raw(),
			sel: { ...this.sel }
		};
	}

	checkpoint(): string | undefined {
		if (!this.#historyEnabled) return undefined;
		const entry = this.snap();
		this.#lastRaw = undefined;
		this.history.push(entry);
		return entry.raw;
	}

	/** Commit a mutation or roll back its snapshot if the serialised document did not change. */
	settle(before: string | undefined, commitWithoutHistory = false): void {
		if (before === undefined) {
			if (commitWithoutHistory && !this.#historyEnabled) this.save();
			return;
		}
		const after = storage.serialise(this.packages);
		if (after === before) {
			this.#lastRaw = after;
			this.history.rollback();
			return;
		}
		this.#commit(after);
	}

	beginStroke(): void {
		if (this.#strokeOpen) this.endStroke();
		this.#strokeOpen = true;
		this.#strokeDirty = false;
		if (!this.#historyEnabled) return;
		const entry = this.snap();
		this.#lastRaw = undefined;
		this.history.begin(entry);
		this.#stroke = entry.raw;
	}

	endStroke(): void {
		const dirty = this.#strokeDirty;
		this.#strokeOpen = false;
		this.#strokeDirty = false;
		if (this.#historyEnabled) {
			this.history.end();
			if (this.#stroke !== undefined) {
				const before = this.#stroke;
				this.#stroke = undefined;
				this.settle(before);
			}
		} else if (dirty) {
			this.save();
		}
	}

	batch<T>(fn: () => T): T {
		if (typeof fn !== 'function') throw new Error('batch needs a function');
		if (this.#batching) return fn();
		const before = this.checkpoint();
		this.#batching = true;
		try {
			return fn();
		} finally {
			this.#batching = false;
			this.settle(before, true);
		}
	}

	#restore(entry: Entry | null): boolean {
		if (!entry) return false;
		this.history.end();
		this.#stroke = undefined;
		this.#strokeOpen = false;
		this.#strokeDirty = false;
		this.stop();
		this.packages = storage.parse(entry.raw);
		this.sel = { ...entry.sel };
		this.#commit(entry.raw);
		this.emit('selection');
		return true;
	}

	undo() {
		const d = this.history.depth();
		if (!d.past) return { ok: false, ...d };
		return { ok: this.#restore(this.history.undo(this.snap())), ...this.history.depth() };
	}

	redo() {
		const d = this.history.depth();
		if (!d.future) return { ok: false, ...d };
		return { ok: this.#restore(this.history.redo(this.snap())), ...this.history.depth() };
	}

	historyDepth() {
		return this.history.depth();
	}

	#commit(after?: string): void {
		this.#lastRaw = after;
		this.revision++;
		this.emit('doc');
		this.host.save?.(this.packages);
	}

	/** Notify live-canvas readers of an in-place pixel write during a drag without bumping
	 * `revision` or firing full-document UI recomputation / persistence until `endStroke()`. */
	touchCanvas(): void {
		this.#lastRaw = undefined;
		if (this.#strokeOpen) this.#strokeDirty = true;
		this.emit('canvas');
	}

	save(): void {
		this.#commit();
	}

	flush(): void {
		this.host.flush?.();
	}

	/** Plain-JSON snapshot — what agents read back to verify their work. */
	snapshot() {
		return {
			selection: { ...this.sel },
			playback: {
				animation: this.anim?.name ?? null,
				frame: this.frame,
				inspecting: this.inspectIndex,
				running: this.running,
				showing: this.shown?.name ?? null
			},
			view: {
				zoom: this.zoom,
				background:
					this.background === 'iso-grid'
						? 'iso-grid'
						: this.background
							? PALETTE[this.background]
							: 'checkerboard',
				silhouette: this.silhouette ? PALETTE[this.silhouette] : 'off',
				palette: this.swatchSet || 'cube',
				raw: this.raw,
				onion: this.onion
			},
			packages: this.packages.map((p) => ({
				name: p.name,
				sets: p.sets.map((s) => ({
					name: s.name,
					grid: s.grid,
					sprites: s.sprites.map((sp) => ({
						name: sp.name,
						layers: sp.layers.map((l) => ({
							name: l.name,
							hidden: !!l.hidden,
							...(l.base !== undefined && { base: l.base }),
							...(isLinked(l) && {
								from: l.from,
								...(l.dx && { dx: l.dx }),
								...(l.dy && { dy: l.dy }),
								...(l.wrap && { wrap: true })
							})
						}))
					})),
					animations: s.animations.map((a) => ({
						name: a.name,
						frames: a.frames.map((f) => ({ ...f }))
					}))
				}))
			}))
		};
	}
}
