// Framework-free frogsprite command engine: composes every domain module onto a `Session`.
// Zero Svelte, zero DOM — runs identically in the browser store and under Node / `node --test`.
import { Session, type SessionHost } from '../core/session.ts';
import { animationCommands } from './animation.ts';
import { createContext } from './context.ts';
import { exportCommands } from './export.ts';
import { inspectionCommands } from './inspection.ts';
import { layerCommands } from './layers.ts';
import { paintingCommands, shapeCommands } from './painting.ts';
import { structureCommands } from './structure.ts';

export function createEngine(sessionOrHost: Session | SessionHost = new Session()) {
	const session = sessionOrHost instanceof Session ? sessionOrHost : new Session(sessionOrHost);
	const ctx = createContext(session);
	const shapes = shapeCommands(ctx);

	// Populated once `engine` is assembled below so TypeScript infers the full engine type cleanly.
	let allKeys: string[] = [];

	const api = {
		...structureCommands(ctx),
		...paintingCommands(ctx),
		...layerCommands(ctx),
		...animationCommands(ctx),
		...exportCommands(ctx),
		...inspectionCommands(
			ctx,
			() => allKeys,
			() => Object.keys(shapes)
		)
	};

	// Outside the mut/ro wrapper on purpose: batch/undo/redo manage history transactions directly.
	const engine = Object.assign(api, {
		shapes,
		batch: <T>(fn: () => T): T => session.batch(fn),
		undo: () => session.undo(),
		redo: () => session.redo(),
		history: () => session.historyDepth()
	});

	allKeys = Object.keys(engine);
	return engine;
}

export type FrogspriteEngine = ReturnType<typeof createEngine>;
