// Undo is whole-document snapshots, not per-command inverses: the document is small JSON
// (`storage.serialise`), and every command plus the canvas itself mutates it in place, so
// teaching each mutation to reverse itself would mean missing one. Session-only — reloading
// shows the saved work, not time travel.
//
// This module is the stacks and nothing else: no store, no localStorage. Each `Session` owns its
// own `History` via `createHistory()` so concurrent sessions and unit tests never share stacks.

import type { Selection } from './selection.ts';

// One definition of the selection shape, not two: this used to re-declare it inline, which meant a
// new field had to be remembered here or undo would quietly drop it on every step.
export type Entry = { raw: string; sel: Selection };

export type History = {
	push: (entry: Entry) => void;
	rollback: () => void;
	begin: (entry: Entry) => void;
	end: () => void;
	undo: (current: Entry) => Entry | null;
	redo: (current: Entry) => Entry | null;
	depth: () => { past: number; future: number };
	reset: () => void;
};

// ponytail: 50 whole documents. A 32×32 set is a few KB; raise it if 128 projects feel cramped.
const DEFAULT_LIMIT = 50;

/** Create an isolated undo/redo stack pair for one session. */
export function createHistory(limit = DEFAULT_LIMIT): History {
	const past: Entry[] = [];
	const future: Entry[] = [];
	/** true between begin()/end() — one pointer stroke is one undo step, however many cells it paints */
	let open = false;
	/** Undoes the most recent push(), or null when the last push had no effect to undo. */
	let takeBack: (() => void) | null = null;

	function push(entry: Entry) {
		takeBack = null; // a push that does nothing has nothing to take back
		if (open) return;
		if (past[past.length - 1]?.raw === entry.raw) return; // nothing actually moved
		past.push(entry);
		const trimmed = past.length > limit ? past.shift() : undefined;
		const dropped = future.splice(0); // a new edit is a new timeline
		takeBack = () => {
			takeBack = null;
			past.pop();
			if (trimmed) past.unshift(trimmed);
			future.push(...dropped);
		};
	}

	function rollback() {
		takeBack?.();
	}

	function begin(entry: Entry) {
		push(entry);
		open = true;
	}

	function end() {
		open = false;
	}

	function undo(current: Entry): Entry | null {
		const entry = past.pop();
		if (!entry) return null;
		future.push(current);
		return entry;
	}

	function redo(current: Entry): Entry | null {
		const entry = future.pop();
		if (!entry) return null;
		past.push(current); // deliberately not push(): redo must not clear the future it is walking
		return entry;
	}

	const depth = () => ({ past: past.length, future: future.length });

	function reset() {
		past.length = 0;
		future.length = 0;
		takeBack = null;
		open = false;
	}

	return { push, rollback, begin, end, undo, redo, depth, reset };
}

// Default module-level stack retained for backwards compatibility with existing callers/tests.
const shared = createHistory();
export const push = shared.push;
export const rollback = shared.rollback;
export const begin = shared.begin;
export const end = shared.end;
export const undo = shared.undo;
export const redo = shared.redo;
export const depth = shared.depth;
export const reset = shared.reset;
