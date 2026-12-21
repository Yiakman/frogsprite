# <img src="frog-jump.svg" alt="" width="28" height="28" align="top"> frogsprite

A pixel-sprite editor whose entire feature set is reachable from JavaScript, so an LLM agent can
draw, animate and export sprites without ever touching the UI.

It is a normal editor if you want to click things. The difference is that every button is a thin
wrapper around a command on `window.frogsprite`, and that API is the documented surface rather than
an afterthought — an agent reads [AGENTS.md](AGENTS.md), opens the page, and starts drawing.

```js
frogsprite.new_package('critters');
frogsprite.new_set('frog', 16);          // grid: 8, 16, 32, 64 or 128
frogsprite.new_sprite('idle');
frogsprite.paint_map(['.gg.', 'gggg'], { g: '#22aa33' });
frogsprite.print_sprite();               // read your own work back as ASCII
await frogsprite.export_zip({ download: true });
```

<img width="512" height="512" alt="world-animation" src="https://github.com/user-attachments/assets/bf6a55e4-ec8b-4c1a-8c70-edba0a6b444c" />

## Quick start

Run directly without installing:

```bash
npx -y frogsprite                         # launch the browser editor
npx -y frogsprite run build.mjs --out out # run a script headlessly in Node, writing exports to disk
```

Or import the headless engine directly in Node:

```js
import { createFrogsprite } from 'frogsprite';
const fs = createFrogsprite({ outDir: './out' });
fs.new_package('critters');
fs.new_set('frog', 16);
fs.new_sprite('idle');
fs.shapes.circle(8, 8, 5, '#22aa33');
await fs.export_png({ scale: 4, download: true });   // writes ./out/idle.png
```

Or run from source:

```bash
npm install
npm run dev
```

Requires Node 23.6+ (the test runner uses native TypeScript type stripping).

A first visit seeds itself from `public/examples.json` — the `frog16` and `frog32` jumping frogs, so
the editor opens on real sprites instead of an empty grid. They are ordinary editable data, and the
file is fetched rather than bundled, so it costs nothing on later visits.

| script | |
| --- | --- |
| `npm run dev` | dev server |
| `npm run build` | static build into `dist/` |
| `npm run preview` | serve the build |
| `npm run check` | `svelte-check` + `tsc` |
| `npm test` | pure-logic self-checks (`node --test`) |

## Concepts

```
package  →  set (fixed grid size)  →  sprites  →  layers
                                 →  animations  →  frames
```

A **set** is one character or object: every sprite in it shares the same grid, and they are that
character's different actions or poses. A set owns any number of named **animations**, each an
ordered list of `{ sprite, ms }` frames — all over the same sprites, so one pose can appear in
`walk`, `idle` and `hurt` at once.

A frame can also carry an **effect** (invert, reduce to one hue, rotate, flip, displace), a **motion
trail** (the frames before it, drawn underneath and dimmed), and a **transition** (scan in from the
top or bottom, dissolve away, flatten to a silhouette with the next frame arriving over it). All
three are applied when the frame is *drawn*, so the sprite underneath stays exactly as painted and
the other animations sharing it are untouched. See [docs/animation.md](docs/animation.md).

The timeline is a horizontal strip under the canvas. Click a thumbnail to hold that frame; the
inspector below it is the effect tray (with per-layer overrides for `dx`/`dy`, `hidden`, `wrap`,
`hue`, `flip`, `rotate` and `base`), with a `this frame | all frames` switch — effects are usually
uniform across an animation, so one click can set the lot. A frame with a transition also gets a
slider that scrubs through it. Clone pose, duplicate, drag-to-reorder, and a contact-sheet overlay
(**sheet**) sit on the strip; onion skin (F3 / canvas **onion**) ghosts neighbouring frames under
the held one. One-click recipes (Comet, Ghost, Flash, Fade in, Hue cycle, Clear effects) live in the
inspector.

A sprite is a stack of **layers** composited bottom to top, and one layer is the ordinary case — a
fresh sprite has a single `layer-0` and behaves exactly as it did before layers existed. Painting
lands on the active layer; reading and exporting always show the whole stack. Higher layers win
where they overlap, and transparent is the hole that lets the layer below show through. There is no
opacity or blend mode, because pixels are palette *indices* — there is nothing to average between
index 3 and index 9. Reach for a layer when you want an outline you can redraw without disturbing
the fill under it. See [docs/layers.md](docs/layers.md).

A layer can also hold a **sprite name** instead of pixels, and draw whatever that sprite currently
looks like — `link_layer('tree', { dx: 8 })`. Repaint the tree and every layer linked to it follows,
so a scene built out of repeated objects stays editable instead of being forty copies to redraw by
hand. Links nest, a loop is refused when you make it, and `unlink_layer` bakes one instance back to
ordinary pixels when you want to tweak just that one.

A frame can also slide, hide or transform its sprite's **layers** for that frame alone, which is how a
parallax scroll is one sprite instead of one per frame: give each depth a layer, then let each frame
say where each one sits. A layer no frame mentions never moves, and a per-layer `rotate` turns a
wheel without drawing a pose per frame. `tile_layer` makes a layer's repeat exact and `scroll_layer`
writes the offsets, refusing any speed that would make the loop jump. See
[docs/layers.md](docs/layers.md#moving-layers-per-frame--parallax).

Sets, sprites, animations, frames and layers can all be **copied**. A copy lands in whatever is
selected and takes an optional new name. `copy_sprite` is the only one that crosses sets, and only
into a *larger* grid: 16x16 into 32x32 is an exact 2x2 block per pixel, while the other direction
would have to drop detail, so it refuses. Animations and frames stay inside one set, because a frame
names a sprite. See [AGENTS.md](AGENTS.md#copying).

Colours come from a fixed 256-entry palette: index `0` is transparent, `1`–`216` are a 6×6×6 RGB
cube, and `217`–`255` are a 39-step grey ramp. Anywhere a colour is accepted you can pass an index,
a hex string (snapped to the nearest entry), or `null` for transparent.

## Two ways to drive it

**The UI** — sidebar for packages/sets/sprites, click or drag to paint, a colour row showing the
shades actually used in the current set, a horizontal frame timeline under the canvas (play / pause
/ step / stop, clone pose, duplicate), and export buttons. **⌘Z / Ctrl+Z** undoes, **⇧⌘Z** redoes —
a whole drag is one step. Left/Right step a held clip; Enter plays.

Under **Tools** in the sidebar: **Shapes** draws a line, square, circle, ellipse, triangle or
polygon from one dialog, filled in the current colour; **View** holds the review controls — square
swatches set what shows through transparent pixels
(`background('#ff00ff')` finds holes and stray pixels), round ones flatten the sprite to a
silhouette (`silhouette()` finds a lumpy edge or a pose that doesn't read). Both are view settings —
nothing is painted and nothing is saved, unless you ask for `silhouette(color, { permanent: true })`.

**JavaScript** — everything above, plus batch drawing. `paint_map()` takes ASCII art and is by far
the fastest way to draw a sprite; `shapes.circle()` and friends fill a whole form in one call (and
one undo step), with `{ fill: false }` for outlines; `reflect()` mirrors half the grid onto the
other half; `print_sprite()` renders a sprite back as ASCII so an agent can check its own work.

**[AGENTS.md](AGENTS.md) is the command reference**, with the deep material split by topic into
[docs/](docs). Both are also served at `/AGENTS.md` and `/docs/…` (with a short `/llms.txt` index)
so an agent that lands on a deployed instance can find them.

## Exporting

| | Scope | What it exports |
| --- | --- | --- |
| `export_spritesheet` | active animation | one animation as a packed strip PNG plus a frame map — uniform gapless cells, which is what a game engine loads (**not** the set's sprites) |
| `export_apng` | active animation | one animation as an animated PNG — ~30x smaller than the animated SVG, and the thing to send someone |
| `export_animated_svg` | active animation | one animation as a self-contained looping SVG |
| `contact_sheet` | active animation | every frame as one numbered PNG grid — a fault in frame 9 is invisible in playback and obvious here |
| `export_png` | active sprite | one sprite still at any scale |
| `export_svg` | active sprite | one sprite still, horizontal runs merged into single rects |
| `export_ico` | active sprite | multi-size icon |
| `export_zip` | whole set | the whole set: every sprite as PNG and SVG, one SVG per animation, a `sheet/` strip and frame map per animation, plus `set.json` with raw pixel data — the closest thing to a project file |
| `export_json` | whole set | the set's raw pixel data on its own — no pictures, no archive |
| `export_project` | whole project | every package and set, in the shape the editor persists |

`import_set()` takes back an `export_json` payload **or a whole export ZIP** (it reads `set.json`
out of it), and `import_project()` takes back a project. Both accept an object, JSON text or a
dropped file, and both run the same validator that guards `localStorage`. That is the answer to
work being stuck in one browser: save the JSON, open it somewhere else.

## Importing an image

`import_image()` pixelates a picture into the grid: each cell becomes the alpha-weighted average of
the source pixels under it, snapped to the palette. It can auto-trim a transparent or uniform
border, fit with `contain` / `cover` / `stretch`, and apply a small contrast and saturation boost
(small grids plus a coarse palette look flat without one). In the UI: the Import button, or drop or
paste an image onto the canvas.

Pass `crop: { x, y, w, h }` — in the source image's own pixels — to import one region instead of the
whole picture. It stands in for the auto-trim, and `fit` then applies to the region you named; the
same option slices a sprite sheet, one call per cell.

Art on a flat background — a JPEG sheet, a logo on white — imports as a slab unless you say what the
background is: `transparent: '#ffffff'` drops those source pixels before the averaging, so the sprite
comes in cut out and without a pale fringe around its edge.

Expect a starting point rather than a finished sprite — it works best on high-contrast, simple,
centred subjects, and smooth gradients will band visibly.

## Deploying

**Static files only.** No backend, no API keys, no database, no server-side rendering. The build is
seven files totalling ~160 KB (30 KB gzipped JS), there is no router so no SPA-fallback rewrites are
needed, and after the first visit fetches `examples.json` the app makes no network requests at all.

Verified end to end against `python3 -m http.server`: drawing, animation, image import and all five
export formats work with nothing but a static file server.

Work is saved to `localStorage`, which means it is per-origin and per-browser — no sync and no
sharing between devices. That is the one feature that would genuinely require a backend.

## Project layout

| path | |
| --- | --- |
| `src/lib/api/` | modular, framework-free command engine (`engine`, `context`, `structure`, `painting`, `layers`, `animation`, `export`, `inspection`) plus the thin browser binding `commands.ts` |
| `src/lib/headless.ts` | Node.js entry point (`createFrogsprite({ outDir, historyLimit })`) writing `{ download: true }` exports directly to disk (defaults to `historyLimit: 0`) |
| `bin/frogsprite.js` | CLI: serves the web UI by default, or executes scripts headlessly via `frogsprite run <script> [--out <dir>]` |
| `src/lib/state/store.svelte.ts` | thin Svelte 5 reactive adapter (`createSubscriber`) over `Session` |
| `src/lib/core/` | the framework-free engine (no Svelte, no DOM): `session`, `palette`, `grid`, `shapes`, `fx`, `layers`, `selection`, `history`, `names`, `normals`, `types` |
| `src/lib/io/` | pixels in and out: `png` (pure-JS codec), `apng`, `export`, `image`, `zip`, `hash`, `storage`, and DOM-only `browser.ts` |
| `src/lib/ui/*.svelte` | UI: sidebar, canvas, palette, animation timeline |
| `src/lib/**/*.test.ts` | `npm test` — `node --test` coverage across core, io, headless, and every command domain |
| `public/examples.json` | the `frog16` / `frog32` sets seeded on a first visit |
| `public/icon.svg` | the project icon — favicon, sidebar, README |

## Implementation notes

**Zero runtime dependencies.** Svelte and Vite are build-time only; `package.json` has an empty
`dependencies`. Things that would normally pull in a library use platform APIs instead:

- **ZIP** — `CompressionStream('deflate-raw')` emits exactly the raw deflate stream that ZIP method
  8 expects, so the writer is ~100 lines (CRC-32, headers, central directory) with no JSZip.
  Entries that don't shrink fall back to stored. Validated against the real `unzip` binary. Reading
  is the same trick in reverse — walk the central directory, `DecompressionStream` the one entry
  asked for, check its CRC.
- **APNG** — a PNG chunk wants zlib-wrapped deflate, which is exactly what
  `CompressionStream('deflate')` emits, and its CRC-32 is the one the ZIP writer already carries. So
  the animated-PNG encoder is ~150 lines with no compression code of its own, and the 256-entry
  palette is its `PLTE` verbatim. GIF would have meant hand-writing LZW for worse compression and
  centisecond timing.
- **ICO** — a container around canvas-produced PNGs, which Windows has accepted since Vista.
- **Image downscaling** — the browser handles the coarse reduction, then an explicit box average
  does the final step. Browser downscaling is not a defined box average and aliases badly at the
  ratios involved here (1024 px into a 16 px grid is 64×).
- **Persistence** — writes are coalesced, so a burst of painting becomes one `localStorage` write,
  and a pending write is flushed on `pagehide`. Loading validates what it reads, so damaged or
  outdated data degrades gracefully instead of breaking the editor.
- **Undo** — whole-document snapshots (the same JSON that gets saved) rather than per-command
  inverses. The document is small, and every command plus the canvas itself mutates it in place, so
  reversible-command bookkeeping would only be a way to miss one. Restoring is a `parse()` away, and
  a drag coalesces into one step the same way writes coalesce into one save.
- **The canvas is a `<canvas>`, and pixels are a `Uint8Array`** — the two halves of one decision.
  Svelte's deep proxy leaves anything that isn't a plain object or array alone, so a typed array
  keeps 16384 cells out of the reactive graph: an undo snapshot of a 128 grid serialised in ~29ms
  through the proxy and ~1ms as plain data, twice per command. What that costs is per-pixel
  reactivity, so the editor draws through the same renderer the PNG exporter uses and redraws on
  one signal — `editor.revision`, bumped by every `save()`. Reading pixel *contents* anywhere
  reactive goes through `pixelsOf(sprite)`, which subscribes to that signal on the way past;
  reaching for `sprite.pixels` directly in a component renders once and then never updates again.

## Known limitations

- **Undo is session-only** — 50 steps, and a reload starts from an empty stack with your saved work.
- **No layer UI yet** — layers are driven from the API. The canvas shows the composited stack and
  paints into the active layer, but there is no layer panel in the sidebar.
- **`rotate` still resamples** — layers do not make free rotation lossless on their own; that needs
  an unrotated source kept alongside the rotated one, which is a separate idea.
- **Large grids cost snapshot time, not render time** — the canvas redraws in about a millisecond
  at any size. Back-to-back commands cache the last serialised snapshot so each mutation serialises
  the document once instead of twice, and headless `createFrogsprite()` defaults to
  `historyLimit: 0` to skip snapshot serialisation altogether (pass `{ historyLimit: 50 }` to opt
  in). Snapshotting only the set that changed is the next move if browser history ever bites on
  multi-set 128 projects.
- **No per-layer `trail`** — a trail reaches into other frames, so a per-layer one would have to
  resolve every ghost frame's arrangement of that layer. The other `fx` keys do work per layer.
- **`stamp` bakes, it does not link** — stamping a sprite copies its pixels once, so editing the
  source afterwards changes nothing already stamped. That is deliberate, and `link_layer` is the live
  alternative when you want one. Links are same-set only: `from` names a sprite that shares the grid,
  so bringing art in from another set means `copy_sprite` first, which bakes.
