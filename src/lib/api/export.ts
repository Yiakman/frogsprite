// Export, normal-map generation, hashing, and JSON/ZIP interchange commands.
import { BASE } from '../core/layers.ts';
import { freeName } from '../core/names.ts';
import { normalsOf } from '../core/normals.ts';
import * as ex from '../io/export.ts';
import { sha256 as hashOf } from '../io/hash.ts';
import * as storage from '../io/storage.ts';
import type { CommandContext } from './context.ts';

export function exportCommands(ctx: CommandContext) {
	const {
		session,
		mut,
		ro,
		target,
		seen,
		source,
		animOf,
		deliverFile,
		deliverJSON,
		deliverShow
	} = ctx;

	return {
		/** Derive a silhouette-bevelled normal map into `<name>.n` (or every albedo sprite with `'*'`). */
		normals_from_sprite: mut(function (
			sprite?: string,
			{ strength = 1, blur = 2, to }: { strength?: number; blur?: number; to?: string } = {}
		) {
			const set = session.requireSet();
			if (!(strength > 0)) throw new Error(`strength must be above 0, got ${strength}`);
			if (!Number.isInteger(blur) || blur < 0 || blur > 8)
				throw new Error(`blur must be a whole number from 0 to 8, got ${blur}`);
			if (sprite === '*' && to)
				throw new Error('`to` names one sprite, so it cannot be used with *');

			const wanted =
				sprite === '*'
					? set.sprites.filter((s) => !s.name.endsWith('.n')).map((s) => s.name)
					: [target(sprite).sprite.name];

			const made = wanted.map((name) => {
				const t = target(name);
				const { labels, painted } = normalsOf(seen(t), t.grid, { strength, blur });
				const named = to ?? `${name}.n`;
				const existing = set.sprites.find((s) => s.name === named);
				if (existing) existing.layers = [{ name: BASE, pixels: labels }];
				else set.sprites.push({ name: named, layers: [{ name: BASE, pixels: labels }] });
				return { sprite: named, from: name, painted };
			});
			if (made.length) {
				session.setSelection({
					...session.sel,
					sprite: made[made.length - 1].sprite,
					layer: BASE
				});
			}
			return sprite === '*' ? made : made[0];
		}),

		export_normal_map: ro(async function ({
			sprite,
			scale = 8,
			flipY = false,
			download = false
		}: { sprite?: string; scale?: number; flipY?: boolean; download?: boolean } = {}) {
			const name = target(sprite).sprite.name;
			const base = name.endsWith('.n') ? name.slice(0, -2) : name;
			const t = target(`${base}.n`);
			const bytes = await ex.toNormalPNGBytes(seen(t), t.grid, scale, flipY);
			if (download) deliverFile(bytes, `${ex.safeFile(base)}_n.png`, 'image/png');
			return ex.toDataURL(bytes, 'image/png');
		}),

		export_lit: ro(async function ({
			animation,
			sprite,
			zoom = 12,
			download = false
		}: { animation?: string; sprite?: string; zoom?: number; download?: boolean } = {}) {
			const set = session.requireSet();
			const frames =
				sprite || !(animation || session.anim)
					? [
							{
								sprite: (() => {
									const n = target(sprite).sprite.name;
									return n.endsWith('.n') ? n.slice(0, -2) : n;
								})(),
								ms: 1
							}
						]
					: animOf(animation).frames;
			if (!frames.length) throw new Error('that animation has no frames');
			const art = await ex.toSpritesheet(set.sprites, frames, set.grid, {
				scale: 1,
				image: 'a.png'
			});
			const map = await ex.toSpritesheet(
				set.sprites,
				ex.normalFrames(set.sprites, frames),
				set.grid,
				{
					cols: art.meta.cols,
					scale: 1,
					transitions: false,
					colors: ex.normalColorTable(),
					normals: true,
					image: 'n.png'
				}
			);
			const name = sprite ? frames[0].sprite : (animation ?? session.anim?.name ?? 'sprite');
			const html = ex.toLitHTML(art.url, map.url, {
				frames: art.meta.frames.map((f) => ({ x: f.x, y: f.y, ms: f.ms })),
				cell: art.meta.frameWidth,
				title: `${set.name}/${name}`,
				file: ex.safeFile(name),
				zoom
			});
			if (download) deliverFile(html, `${ex.safeFile(name)}-lit.html`, 'text/html; charset=utf-8');
			return { name, frames: frames.length, html };
		}),

		export_svg: ro(function ({
			sprite,
			scale = 1,
			download = false
		}: { sprite?: string; scale?: number; download?: boolean } = {}) {
			const t = target(sprite);
			const svg = ex.toSVG(seen(t), t.grid, scale);
			if (download) deliverFile(svg, `${ex.safeFile(t.sprite.name)}.svg`, 'image/svg+xml; charset=utf-8');
			return svg;
		}),

		export_png: ro(async function ({
			sprite,
			scale = 8,
			download = false,
			show = false
		}: { sprite?: string; scale?: number; download?: boolean; show?: boolean } = {}) {
			const t = target(sprite);
			const bytes = await ex.toPNGBytes(seen(t), t.grid, scale);
			if (download) deliverFile(bytes, `${ex.safeFile(t.sprite.name)}.png`, 'image/png');
			const url = ex.toDataURL(bytes, 'image/png');
			if (show) deliverShow(url, t.sprite.name);
			return url;
		}),

		contact_sheet: ro(async function ({
			animation,
			cols = 4,
			scale = 2,
			gap = 4,
			effects = true,
			transitions = true,
			download = false,
			show = false
		}: {
			animation?: string;
			cols?: number;
			scale?: number;
			gap?: number;
			effects?: boolean;
			transitions?: boolean;
			download?: boolean;
			show?: boolean;
		} = {}) {
			const set = session.requireSet();
			const anim = animOf(animation);
			if (!anim.frames.length) throw new Error(`animation "${anim.name}" has no frames`);
			const bytes = await ex.toContactSheetBytes(set.sprites, anim.frames, set.grid, {
				cols,
				scale,
				gap,
				effects,
				transitions
			});
			if (download)
				deliverFile(bytes, `${ex.safeFile(set.name)}-${ex.safeFile(anim.name)}-sheet.png`, 'image/png');
			const url = ex.toDataURL(bytes, 'image/png');
			if (show) deliverShow(url, `${anim.name} — ${anim.frames.length} frames`);
			return {
				animation: anim.name,
				frames: anim.frames.length,
				cols: Math.min(cols, anim.frames.length),
				url
			};
		}),

		export_apng: ro(async function ({
			animation,
			scale = 8,
			effects = true,
			transitions = true,
			download = false,
			show = false,
			dataUrl = false
		}: {
			animation?: string;
			scale?: number;
			effects?: boolean;
			transitions?: boolean;
			download?: boolean;
			show?: boolean;
			dataUrl?: boolean;
		} = {}) {
			const set = session.requireSet();
			const anim = animOf(animation);
			if (!anim.frames.length) throw new Error(`animation "${anim.name}" has no frames`);
			const { png, frames, size } = await ex.toAPNG(set.sprites, anim.frames, set.grid, {
				scale,
				effects,
				transitions
			});
			const file = `${ex.safeFile(set.name)}-${ex.safeFile(anim.name)}.png`;
			if (download) deliverFile(png, file, 'image/png');
			const url = show || dataUrl ? ex.toDataURL(png, 'image/png') : undefined;
			if (show)
				deliverShow(url!, `${anim.name} — ${frames} frames, ${(png.length / 1024).toFixed(1)} KB`);
			return {
				animation: anim.name,
				file,
				frames,
				width: size,
				height: size,
				bytes: png.length,
				...(dataUrl ? { url } : {})
			};
		}),

		export_spritesheet: ro(async function ({
			animation,
			cols,
			scale = 8,
			effects = true,
			transitions = true,
			normals = false,
			download = false,
			show = false
		}: {
			animation?: string;
			cols?: number;
			scale?: number;
			effects?: boolean;
			transitions?: boolean;
			normals?: boolean;
			download?: boolean;
			show?: boolean;
		} = {}) {
			const set = session.requireSet();
			const anim = animOf(animation);
			if (!anim.frames.length) throw new Error(`animation "${anim.name}" has no frames`);
			const stem = `${ex.safeFile(set.name)}-${ex.safeFile(anim.name)}-sheet`;
			const base = `${stem}${normals ? '_n' : ''}`;
			const lightable = anim.frames.every((f) =>
				set.sprites.some((s) => s.name === `${f.sprite}.n`)
			);
			const { png, meta } = normals
				? await ex.toSpritesheetBytes(
						set.sprites,
						ex.normalFrames(set.sprites, anim.frames),
						set.grid,
						{
							cols,
							scale,
							effects,
							transitions: false,
							colors: ex.normalColorTable(),
							normals: true,
							image: `${base}.png`
						}
					)
				: await ex.toSpritesheetBytes(set.sprites, anim.frames, set.grid, {
						cols,
						scale,
						effects,
						transitions,
						image: `${base}.png`,
						...(lightable ? { normalImage: `${stem}_n.png` } : {})
					});
			if (download) {
				deliverFile(png, `${base}.png`, 'image/png');
				deliverJSON(meta, `${base}.json`);
			}
			const url = ex.toDataURL(png, 'image/png');
			if (show) deliverShow(url, `${base}.png`);
			return { animation: anim.name, ...meta, url };
		}),

		export_ico: ro(async function ({
			sprite,
			sizes = [16, 32, 48],
			download = false
		}: { sprite?: string; sizes?: number[]; download?: boolean } = {}) {
			const t = target(sprite);
			const bytes = await ex.toICOBytes(seen(t), t.grid, sizes);
			if (download) deliverFile(bytes, `${ex.safeFile(t.sprite.name)}.ico`, 'image/x-icon');
			return ex.toDataURL(bytes, 'image/x-icon');
		}),

		export_zip: ro(async function ({
			scale = 8,
			effects = true,
			transitions = true,
			animations = true,
			download = false,
			base64 = false
		}: {
			scale?: number;
			effects?: boolean;
			transitions?: boolean;
			animations?: boolean | string[];
			download?: boolean;
			base64?: boolean;
		} = {}) {
			const set = session.requireSet();
			if (!set.sprites.length) throw new Error(`set "${set.name}" has no sprites to export`);
			const { blob, filename, files } = await ex.setArchive(set, {
				scale,
				effects,
				transitions,
				animations
			});
			const bytes = download || base64 ? new Uint8Array(await blob.arrayBuffer()) : undefined;
			if (download) deliverFile(bytes!, filename, 'application/zip');
			const out: Record<string, unknown> = {
				filename,
				bytes: blob.size,
				files,
				sha256: await hashOf(bytes ?? blob)
			};
			if (base64) out.base64 = ex.toBase64(bytes!);
			return out;
		}),

		sha256: ro(async function (data: string | Uint8Array | Blob) {
			return hashOf(data);
		}),

		export_json: ro(function ({
			download = false,
			set: which,
			pkg
		}: { download?: boolean; set?: string; pkg?: string } = {}) {
			const set = which || pkg ? source(which, pkg) : session.requireSet();
			const data = storage.setPayload(set);
			if (download) deliverJSON(data, `${ex.safeFile(set.name)}.json`);
			return data;
		}),

		export_project: ro(function ({ download = false }: { download?: boolean } = {}) {
			const data = JSON.parse(storage.serialise(session.packages));
			if (download) deliverJSON(data, 'frogsprite-project.json');
			return data;
		}),

		import_set: mut(async function (data: unknown) {
			const pkg = session.requirePackage();
			const raw = await storage.readInterchange(data);
			if (storage.isProject(raw))
				throw new Error('that is a whole project — use import_project() instead');
			const set = storage.readSet(raw);
			if (!set)
				throw new Error('not a set: expected { name, grid, sprites: [{ name, pixels }] }');
			set.name = freeName(pkg.sets, set.name);
			session.stop();
			pkg.sets.push(set);
			session.setSelection({
				...session.sel,
				set: set.name,
				sprite: set.sprites[0]?.name ?? '',
				anim: set.animations[0]?.name ?? ''
			});
			return {
				set: set.name,
				grid: set.grid,
				sprites: set.sprites.length,
				animations: set.animations.map((a) => a.name)
			};
		}),

		import_project: mut(async function (data: unknown, { replace = false } = {}) {
			const raw = await storage.readInterchange(data);
			const incoming = storage.parse(JSON.stringify(raw));
			if (!incoming.length)
				throw new Error('no readable packages in that — expected { version, packages: [...] }');
			session.stop();
			if (replace) session.packages = [];
			for (const p of incoming) {
				p.name = freeName(session.packages, p.name);
				session.packages.push(p);
			}
			session.selectFirst(session.packages.find((p) => p.name === incoming[0].name));
			return { packages: incoming.map((p) => p.name), replaced: replace };
		}),

		export_animated_svg: ro(function ({
			animation,
			scale = 1,
			effects = true,
			transitions = true,
			download = false
		}: {
			animation?: string;
			scale?: number;
			effects?: boolean;
			transitions?: boolean;
			download?: boolean;
		} = {}) {
			const set = session.requireSet();
			const anim = animOf(animation);
			const svg = ex.toAnimatedSVG(set.sprites, anim.frames, set.grid, {
				scale,
				effects,
				transitions
			});
			if (download)
				deliverFile(
					svg,
					`${ex.safeFile(set.name)}-${ex.safeFile(anim.name)}.svg`,
					'image/svg+xml; charset=utf-8'
				);
			return svg;
		})
	};
}
