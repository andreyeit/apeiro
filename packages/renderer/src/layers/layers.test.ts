import {
  fontVariant,
  Scene,
  type ConnectorElement,
  type FontVariant,
  type TextBlock,
  type TextRun,
} from '@apeiro/core';
import { describe, expect, test } from 'vitest';
import { ColorTheme } from '../color-theme';
import { GlyphAtlas } from '../text/glyph-atlas';
import { byteRuns, coalesceRuns, DirtyRanges } from './buffer-upload';
import { INSTANCE_STRIDE, InstanceStore } from './instance-store';
import { LINE_STRIDE, LineLayer } from './line-layer';
import { pickTier, SDF_TIERS, TextLayer } from './text-layer';

const rectangle = (id: string, z: number, patch: Record<string, unknown> = {}) => ({
  id,
  type: 'rect' as const,
  x: 0,
  y: 0,
  width: 10,
  height: 10,
  rotation: 0,
  z,
  fill: 0xff0000ff,
  stroke: 0x00ff00ff,
  strokeWidth: 1,
  radius: 0,
  ...patch,
});

describe('dirty ranges', () => {
  test('merges close runs and caps their number', () => {
    expect(
      coalesceRuns(
        [
          [10, 12],
          [0, 2],
          [3, 4],
        ],
        2,
      ),
    ).toEqual([
      [0, 4],
      [10, 12],
    ]);
    expect(
      coalesceRuns(
        [
          [0, 1],
          [10, 11],
          [30, 31],
        ],
        0,
        2,
      ),
    ).toEqual([
      [0, 11],
      [30, 31],
    ]);
    const dirty = new DirtyRanges();
    expect(dirty.take()).toEqual({ kind: 'none' });
    dirty.mark(5, 6);
    dirty.mark(1, 2);
    expect(dirty.take()).toEqual({ kind: 'ranges', runs: [[1, 6]] });
    dirty.markAll();
    dirty.mark(1, 2);
    expect(dirty.take()).toEqual({ kind: 'all' });
    expect(byteRuns({ kind: 'ranges', runs: [[2, 10]] }, false, 5, 4)).toEqual([[8, 12]]);
    expect(byteRuns({ kind: 'ranges', runs: [[2, 3]] }, true, 5, 4)).toEqual([[0, 20]]);
  });
});

describe('InstanceStore', () => {
  test('keeps slots in paint order and writes colors as bytes', () => {
    const store = new InstanceStore(1);
    store.rebuild([rectangle('a', 0), rectangle('b', 1)]);
    expect(store.count).toBe(2);
    expect(store.slot('b')).toBe(1);
    expect(store.takeDirty()).toEqual({ kind: 'all' });
    const bytes = new Uint8Array(store.data);
    expect([...bytes.subarray(32, 36)]).toEqual([255, 0, 0, 255]);
    expect(store.tryAppend([rectangle('c', 2)])).toBe(true);
    expect(store.tryAppend([rectangle('under', -1)])).toBe(false);
    expect(store.update(rectangle('a', 0, { fill: 0x0000ffff }))).toBe(true);
    expect([...new Uint8Array(store.data).subarray(32, 36)]).toEqual([0, 0, 255, 255]);
    expect(store.remove('b')).toBe(true);
    expect(store.holeCount).toBe(1);
    expect(new Float32Array(store.data)[(INSTANCE_STRIDE / 4) * 1 + 7]).toBe(-1);
  });

  test('draws colors through the theme', () => {
    const store = new InstanceStore();
    const theme = new ColorTheme();
    theme.set([[0xff0000, 0x123456]], ['sticky']);
    store.theme = theme;
    store.rebuild([rectangle('a', 0), rectangle('s', 1, { type: 'sticky' })]);
    const bytes = new Uint8Array(store.data);
    expect([...bytes.subarray(32, 36)]).toEqual([0x12, 0x34, 0x56, 255]);
    expect([...bytes.subarray(INSTANCE_STRIDE + 32, INSTANCE_STRIDE + 36)]).toEqual([
      255, 0, 0, 255,
    ]);
    expect(theme.of('rect', 0xff000080)).toBe(0x12345680);
  });
});

describe('LineLayer', () => {
  test('writes connector segments and caps into a range of their own', () => {
    const scene = new Scene();
    scene.add(rectangle('a', 0, { width: 100, height: 100 }));
    scene.add(rectangle('b', 1, { x: 300, width: 100, height: 100 }));
    const connector: ConnectorElement = {
      id: 'c',
      type: 'connector',
      z: 2,
      start: { kind: 'element', id: 'a' },
      end: { kind: 'element', id: 'b' },
      route: 'straight',
      stroke: 0x000000ff,
      strokeWidth: 2,
      dash: 'dashed',
      startCap: 'none',
      endCap: 'arrow',
    };
    scene.add(connector);
    const layer = new LineLayer();
    layer.rebuild(scene, () => 0);
    // One segment and one cap, plus room to grow.
    expect(layer.count).toBeGreaterThanOrEqual(2);
    const floats = new Float32Array(layer.data);
    const stride = LINE_STRIDE / 4;
    expect(floats[5]).toBe(0); // a segment
    expect(floats[stride + 5]).toBe(1); // an arrow cap
    expect(floats[6]).toBeGreaterThan(0); // dashed
    expect(layer.takeUpload()).toEqual({ kind: 'all' });
    layer.remove('c');
    expect(floats.length).toBeGreaterThan(0);
    expect(layer.takeUpload().kind).toBe('ranges');
  });
});

describe('text', () => {
  test('picks the smallest tier magnified at most 1.5x', () => {
    expect(pickTier(SDF_TIERS, 10)).toBe(0);
    expect(pickTier(SDF_TIERS, 60)).toBe(1);
    expect(pickTier(SDF_TIERS, 10_000)).toBe(SDF_TIERS.length - 1);
    expect(pickTier(SDF_TIERS, 10_000, 2)).toBe(2);
  });

  test('the glyph atlas packs, grows and resets', () => {
    const atlas = new GlyphAtlas({ channels: 1, initialSize: 16, maxSize: 32 });
    const raster = (size: number) => ({
      data: new Uint8Array(size * size),
      width: size,
      height: size,
      left: 0,
      top: 0,
    });
    const first = atlas.insert('a', raster(10), 32);
    expect(first).toMatchObject({ x: 0, y: 0, width: 10 });
    expect(atlas.peek('a')).toBe(first);
    atlas.insert('b', raster(10), 32);
    expect(atlas.size).toBe(32);
    const generation = atlas.generation;
    for (let index = 0; index < 10; index++) atlas.insert(`g${index}`, raster(10), 32);
    expect(atlas.generation).toBeGreaterThan(generation);
    expect(atlas.insert('huge', raster(64), 32)).toMatchObject({ width: 0, height: 0 });
    expect(atlas.takeUploads().full).toBe(true);
  });

  test('a full atlas keeps the glyphs drawn now, copied, and drops the others', () => {
    // 32 texels: two 10 px glyphs per shelf, two shelves.
    const atlas = new GlyphAtlas({ channels: 1, initialSize: 32, maxSize: 32 });
    const raster = (fill: number) => ({
      data: new Uint8Array(100).fill(fill),
      width: 10,
      height: 10,
      left: 0,
      top: 0,
    });
    const at = (x: number, y: number) => atlas.data[y * atlas.size + x];
    for (const [index, key] of ['a', 'b', 'c', 'd'].entries())
      atlas.insert(key, raster(index + 1), 32);
    const b = atlas.peek('b')!;
    const d = atlas.peek('d')!;
    let drawn = new Set([b.y * 32 + b.x, d.y * 32 + d.x]);
    atlas.retain = () => drawn;
    const generation = atlas.generation;
    atlas.takeUploads();
    const e = atlas.insert('e', raster(5), 32);
    expect(atlas.generation).toBeGreaterThan(generation);
    expect(atlas.resets).toBe(0);
    expect([atlas.peek('a'), atlas.peek('c')]).toEqual([undefined, undefined]);
    // The kept glyphs moved with their pixels: no rasterizing again.
    expect(atlas.peek('b')).toBe(b);
    expect([at(b.x, b.y), at(b.x + 9, b.y + 9), at(d.x, d.y), at(e.x, e.y)]).toEqual([2, 2, 4, 5]);
    expect(atlas.takeUploads().full).toBe(true);
    // When the drawn glyphs fill it anyway, it starts over.
    atlas.insert('f', raster(6), 32);
    drawn = new Set(
      ['b', 'd', 'e', 'f'].map((key) => atlas.peek(key)!.y * 32 + atlas.peek(key)!.x),
    );
    atlas.insert('g', raster(7), 32);
    expect(atlas.resets).toBe(1);
    expect(atlas.peek('b')).toBeUndefined();
    expect(atlas.peek('g')).toMatchObject({ x: 0, y: 0 });
  });
});

describe('TextLayer bitmap glyphs', () => {
  test('settled text comes from exact-size bitmaps on whole pixels, moving text from distance fields', () => {
    const scene = new Scene();
    scene.add(
      rectangle('label', 0, {
        x: 3.3,
        y: 7.1,
        width: 200,
        height: 60,
        text: {
          runs: [{ text: 'ab' }],
          fontSize: 16,
          align: 'left',
          verticalAlign: 'top',
          color: 0x000000ff,
        },
      }),
    );
    const raster = (width: number) => ({
      data: new Uint8Array(width * 8),
      width,
      height: 8,
      left: -1,
      top: 7,
    });
    const bitmapCalls: Array<{ size: number; offsetX: number }> = [];
    const layer = new TextLayer(
      new GlyphAtlas({ channels: 1, initialSize: 256 }),
      new GlyphAtlas({ channels: 4, initialSize: 256 }),
      { advance: () => 0.55, ascent: 0.8, descent: 0.2 },
      {
        sdf: () => raster(6),
        color: () => raster(6),
        bitmap: (_cluster, _variant, size, offsetX) => {
          bitmapCalls.push({ size, offsetX });
          return raster(5);
        },
      },
      { budgetMs: 1000, budgetUnits: 1_000_000 },
    );
    const view = { minX: -100, minY: -100, maxX: 400, maxY: 400 };
    const modes = () => {
      const floats = new Float32Array(layer.data);
      return Array.from({ length: layer.count }, (_, quad) => floats[quad * 14 + 12]);
    };
    layer.update(scene, view, 1, 2, () => 0);
    expect(modes()).toEqual([0, 0]);
    expect(layer.needsMoreFrames).toBe(true);
    for (let frame = 0; frame < 3; frame++) layer.update(scene, view, 1, 2, () => 0);
    expect(modes()).toEqual([3, 3]);
    expect(layer.needsMoreFrames).toBe(false);
    // Rasterized at the size on screen, positions in quarter pixels.
    expect(bitmapCalls.every((call) => call.size === 32 && (call.offsetX * 4) % 1 === 0)).toBe(
      true,
    );
    // Offsets from the anchor are whole device pixels (the shader snaps the anchor).
    const floats = new Float32Array(layer.data);
    for (let quad = 0; quad < layer.count; quad++) {
      expect(Number.isInteger(Math.round(floats[quad * 14 + 2]! * 2 * 1e4) / 1e4)).toBe(true);
      expect(Number.isInteger(Math.round(floats[quad * 14 + 3]! * 2 * 1e4) / 1e4)).toBe(true);
    }
    // Zooming: distance fields again until it settles.
    layer.update(scene, view, 1.1, 2, () => 0);
    expect(modes()).toEqual([0, 0]);
  });
});

/** A text layer with fake rasterizers that records which bitmap glyphs it rasterized. */
function recordingTextLayer(
  sdfAtlas = new GlyphAtlas({ channels: 1, initialSize: 256 }),
  budgetUnits = 1_000_000,
) {
  const raster = (width: number) => ({
    data: new Uint8Array(width * 8),
    width,
    height: 8,
    left: -1,
    top: 7,
  });
  const bitmaps: Array<{ cluster: string; variant: FontVariant; size: number }> = [];
  const layer = new TextLayer(
    sdfAtlas,
    new GlyphAtlas({ channels: 4, initialSize: 256 }),
    { advance: () => 0.55, ascent: 0.8, descent: 0.2 },
    {
      sdf: () => raster(6),
      color: () => raster(6),
      bitmap: (cluster, variant, size) => {
        bitmaps.push({ cluster, variant, size });
        return raster(5);
      },
    },
    { budgetMs: 1000, budgetUnits },
  );
  const modes = () => {
    const floats = new Float32Array(layer.data);
    return Array.from({ length: layer.count }, (_, quad) => floats[quad * 14 + 12]);
  };
  return { layer, bitmaps, modes, sdfAtlas };
}

const textOf = (runs: TextRun[], fontSize = 16): TextBlock => ({
  runs,
  fontSize,
  align: 'left',
  verticalAlign: 'top',
  color: 0x000000ff,
});

const label = (id: string, y: number, runs: TextRun[]) =>
  rectangle(id, 0, { y, width: 200, height: 60, text: textOf(runs) });

describe('TextLayer bitmap glyphs over time', () => {
  const view = { minX: -100, minY: -100, maxX: 400, maxY: 400 };

  test('text changing size is drawn from distance fields: bitmaps only for the size it settles at', () => {
    const scene = new Scene();
    scene.add(label('resized', 0, [{ text: 'ab' }]));
    const { layer, bitmaps, modes } = recordingTextLayer();
    scene.subscribe((changes) => layer.applyChanges(changes));
    for (let frame = 0; frame < 4; frame++) layer.update(scene, view, 1, 2, () => 0);
    expect(modes()).toEqual([3, 3]);
    bitmaps.length = 0;
    // A resize: a new font size every frame.
    for (let size = 17; size <= 30; size++) {
      scene.update('resized', { text: textOf([{ text: 'ab' }], size) });
      layer.update(scene, view, 1, 2, () => 0);
      expect(modes()).toEqual([0, 0]);
    }
    expect(bitmaps).toEqual([]);
    layer.update(scene, view, 1, 2, () => 0);
    expect(modes()).toEqual([0, 0]);
    expect(layer.needsMoreFrames).toBe(true);
    for (let frame = 0; frame < 10; frame++) layer.update(scene, view, 1, 2, () => 0);
    expect(modes()).toEqual([3, 3]);
    expect(bitmaps.map((bitmap) => bitmap.size)).toEqual([60, 60]);
    expect(layer.needsMoreFrames).toBe(false);
  });

  test('a full atlas keeps the text on screen instead of starting over', () => {
    // Room for about fifteen glyphs, every zoom level adds its own bitmaps, and a frame may
    // rasterize just the four glyphs of a new level.
    const { layer, bitmaps, modes, sdfAtlas } = recordingTextLayer(
      new GlyphAtlas({ channels: 1, initialSize: 32, maxSize: 32 }),
      4,
    );
    const scene = new Scene();
    scene.add(label('label', 0, [{ text: 'ab' }]));
    scene.add(label('neighbour', 100, [{ text: 'cd' }]));
    // The first frames lay the text out and rasterize it over the budget of several.
    for (let frame = 0; frame < 6; frame++) layer.update(scene, view, 1, 2, () => 0);
    for (let level = 1; level <= 12; level++) {
      const zoom = 1 + level * 0.1;
      bitmaps.length = 0;
      for (let frame = 0; frame < 4; frame++) {
        layer.update(scene, view, zoom, 2, () => 0);
        // No frame loses glyphs it drew before.
        expect(layer.count).toBe(4);
      }
      expect(modes()).toEqual([3, 3, 3, 3]);
      expect(layer.needsMoreFrames).toBe(false);
      // Each level rasterizes its glyphs once: what is drawn is never rasterized again.
      expect(bitmaps).toHaveLength(4);
    }
    expect(sdfAtlas.generation).toBeGreaterThan(0);
    expect(sdfAtlas.resets).toBe(0);
  });

  test('a face that loaded drops the glyphs of the text in it, not those of other text', () => {
    const scene = new Scene();
    scene.add(label('regular', 0, [{ text: 'ab' }]));
    scene.add(label('bold', 100, [{ text: 'cd', bold: true }]));
    const { layer, bitmaps, modes, sdfAtlas } = recordingTextLayer();
    for (let frame = 0; frame < 4; frame++) layer.update(scene, view, 1, 2, () => 0);
    expect(modes()).toEqual([3, 3, 3, 3]);
    const generation = sdfAtlas.generation;
    bitmaps.length = 0;
    layer.forgetVariants(new Set([fontVariant(true)]));
    layer.update(scene, view, 1, 2, () => 0);
    expect(modes()).toEqual([3, 3, 3, 3]);
    expect(bitmaps.map((bitmap) => bitmap.cluster)).toEqual(['c', 'd']);
    expect(sdfAtlas.generation).toBe(generation);
  });
});
