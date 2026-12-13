// Browser singleton binding for the web UI (`window.frogsprite`) and file drop/picker imports.
// The framework-free command engine lives in `engine.ts` and the domain modules beside it.
import { freeName } from '../core/names.ts';
import * as storage from '../io/storage.ts';
import { editor } from '../state/store.svelte.ts';
import { createEngine } from './engine.ts';

export const frogsprite = createEngine(editor.session);
export const checkpoint = () => editor.session.checkpoint();
export const beginStroke = () => editor.session.beginStroke();
export const endStroke = () => editor.session.endStroke();

/**
 * UI entry point for the picker, drag-and-drop and paste: a `.json` / `.zip` is our own data,
 * anything else is an image for a new sprite. Throws with a readable message.
 */
export async function importFiles(files: Iterable<File> | null | undefined) {
	const list = [...(files ?? [])];
	const data = list.find((f) => /\.(json|zip)$/i.test(f.name));
	if (data) {
		const raw = await storage.readInterchange(data);
		return storage.isProject(raw) ? frogsprite.import_project(raw) : frogsprite.import_set(raw);
	}
	const file = list.find((f) => f.type.startsWith('image/'));
	if (!file)
		throw new Error('nothing importable in that — expected an image, or a .json / .zip export');
	const set = editor.requireSet();
	const base = (file.name.replace(/\.[^.]+$/, '').trim() || 'image').slice(0, 24);
	return frogsprite.import_image(file, { newSprite: freeName(set.sprites, base) });
}
