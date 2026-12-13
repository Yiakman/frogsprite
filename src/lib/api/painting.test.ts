import assert from 'node:assert/strict';
import test from 'node:test';
import { ISO_FACE } from '../core/normals.ts';
import { toPNGBytes } from '../io/export.ts';
import { createEngine } from './engine.ts';

function setup(grid: 8 | 16 = 8) {
	const fs = createEngine();
	fs.new_package('demo');
	fs.new_set('art', grid);
	fs.new_sprite('s');
	return fs;
}

test('paint_pixel, paint_row, paint_column, paint_map, clear, reflect, rotate, shift', () => {
	const fs = setup(8);
	const red = fs.color('#ff0000');
	const blue = fs.color('#0000ff');

	fs.paint_pixel(0, 0, '#ff0000');
	assert.equal(fs.read_sprite()[0][0], red);

	fs.paint_row(1, [null, '#0000ff', null, null, null, null, null, null]);
	assert.equal(fs.read_sprite()[1][0], 0);
	assert.equal(fs.read_sprite()[1][1], blue);

	fs.paint_column(2, '#ff0000');
	assert.equal(fs.read_sprite()[7][2], red);

	fs.clear();
	fs.paint_map(['r.', '.b'], { r: '#ff0000', b: '#0000ff' });
	assert.equal(fs.read_sprite()[0][0], red);
	assert.equal(fs.read_sprite()[1][1], blue);
	assert.throws(() => fs.paint_map(['z'], { r: '#ff0000' }), /not in the legend/);

	// reflect mirrors kept half onto opposite half
	fs.reflect('left');
	assert.equal(fs.read_sprite()[0][7], red);
	assert.throws(() => fs.reflect('diagonal' as any), /reflect needs one of/);

	// shift with wrap preserves pixels; rotate 90 four times returns identically
	const before = fs.read_sprite();
	fs.shift(3, 0, { wrap: true });
	fs.shift(-3, 0, { wrap: true });
	assert.deepEqual(fs.read_sprite(), before);

	const rot = fs.rotate(90);
	assert.equal(rot.lost, 0);
	fs.rotate(90);
	fs.rotate(90);
	fs.rotate(90);
	assert.deepEqual(fs.read_sprite(), before);
});

test('stamp and project_face paint across sprites and support normals', () => {
	const fs = setup(16);
	const red = fs.color('#ff0000');
	fs.paint_map(['rr', 'rr'], { r: '#ff0000' });
	fs.new_sprite('dest');

	const st = fs.stamp('s', { dx: 4, dy: 5 });
	assert.equal(st.painted, 4);
	assert.equal(fs.read_sprite('dest')[5][4], red);
	assert.throws(() => fs.stamp('dest'), /same sprite/);

	const pf = fs.project_face('s', 'left', { dx: 2, dy: 4, normals: true });
	assert.ok(pf.painted > 0);
	// Normals sibling dest.n received SW face labels
	const nRows = fs.read_sprite('dest.n');
	assert.ok(nRows.flat().includes(ISO_FACE.left));
	assert.throws(() => fs.project_face('s', 'back' as any), /project_face needs one of/);
});

test('shapes draw geometric and isometric forms and validate collisions and normals', () => {
	const fs = setup(16);
	assert.ok(fs.shapes.line(0, 0, 5, 5, '#ff0000').painted >= 6);
	assert.ok(fs.shapes.rect(1, 1, 4, 3, '#00ff00').painted === 12);
	assert.ok(fs.shapes.square(0, 0, 2, '#0000ff').painted === 4);
	assert.ok(fs.shapes.circle(8, 8, 3, '#ffcc00').painted > 10);
	assert.ok(fs.shapes.ellipse(8, 8, 4, 2, '#ff00ff').painted > 10);
	assert.ok(fs.shapes.triangle(1, 1, 6, 1, 3, 5, '#00ffff').painted > 5);
	assert.ok(fs.shapes.polygon([[1, 1], [5, 1], [5, 5], [1, 5]], '#ffffff').painted === 25);

	fs.clear();
	// iso_fill refuses two hexes that snap to the same palette index
	assert.throws(() => fs.shapes.iso_fill(8, 8, 4, '#5a7a3a', { odd: '#4e6c33' }), /same palette entry/);
	const filled = fs.shapes.iso_fill(8, 8, 4, '#336633', { odd: '#669933', normals: true });
	assert.ok(filled.painted > 0);
	assert.ok(fs.read_sprite('s.n').flat().includes(ISO_FACE.top));

	fs.new_sprite('crate');
	const box = fs.shapes.iso_box(8, 12, 4, 4, 4, { top: '#cccccc', left: '#666666', right: '#999999' }, { normals: true });
	assert.equal(box.facets, 3);
	const crateN = fs.read_sprite('crate.n').flat();
	assert.ok(crateN.includes(ISO_FACE.top));
	assert.ok(crateN.includes(ISO_FACE.left));
	assert.ok(crateN.includes(ISO_FACE.right));
	// Refuses writing normals onto an already-.n sprite
	assert.throws(() => fs.shapes.iso_tile(8, 8, 4, '#ffffff', { sprite: 'crate.n', normals: true }), /already is one/);
});

test('painting refuses linked layers loudly and import_image works headlessly with PNG bytes', async () => {
	const fs = setup(8);
	const red = fs.color('#ff0000');
	fs.paint_pixel(1, 2, red);
	fs.new_sprite('scene');
	fs.link_layer('s');

	// Linked layer has no pixel buffer of its own — painting refuses with recovery instructions
	assert.throws(() => fs.paint_pixel(0, 0, '#00ff00'), /has no pixels of its own/);
	assert.throws(() => fs.shapes.circle(4, 4, 2, '#00ff00'), /has no pixels of its own/);

	// Headless import_image decodes PNG bytes straight into a new sprite
	const png = await toPNGBytes(Uint8Array.from(fs.read_sprite('s').flat()), 8, 1);
	const imp = await fs.import_image(png, { pixel: true, newSprite: 'reimported' });
	assert.equal(imp.sprite, 'reimported');
	assert.equal(imp.colours, 1);
	assert.equal(fs.read_sprite('reimported')[2][1], red);
});
