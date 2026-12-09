// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Camera, Scene, textBlock, type ShapeElement } from '@apeiro/core';
import { BoardRenderer } from '@apeiro/renderer';
import { stubCanvas, VIEW_HEIGHT, VIEW_WIDTH } from './fake-renderer';
import { mountedBoard } from './mounted-board';

vi.mock('@apeiro/renderer', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createRenderer: async (options: never) => (await import('./fake-renderer')).fakeRenderer(options),
}));

const cleanups: Array<() => void> = [];
beforeEach(() => {
  stubCanvas();
  vi.useFakeTimers({
    toFake: [
      'setTimeout',
      'clearTimeout',
      'requestAnimationFrame',
      'cancelAnimationFrame',
      'performance',
    ],
  });
});
afterEach(() => {
  for (const dispose of cleanups.splice(0).reverse()) dispose();
  vi.useRealTimers();
});

async function board() {
  const mounted = await mountedBoard();
  cleanups.push(() => mounted.destroy());
  return mounted;
}

describe('a mounted board', () => {
  test('the pointer moves over the board when the camera moves under a still mouse', async () => {
    const { board: editor, pointerMove, pointerLeave, wheel } = await board();
    pointerMove(100, 50);
    expect(editor.pointer).toEqual({ x: 100, y: 50 });
    const pointers: unknown[] = [];
    editor.on('pointer', () => pointers.push(editor.pointer));
    wheel(0, 30);
    editor.camera.set({ zoom: 2 });
    expect(pointers).toEqual([
      { x: 100, y: 80 },
      { x: 50, y: 55 },
    ]);
    pointerLeave();
    editor.camera.set({ x: 500 });
    expect(pointers.at(-1)).toBeNull();
    expect(pointers).toHaveLength(3);
  });

  test('the camera says who moved it, inside the event', async () => {
    const { board: editor, wheel } = await board();
    const sources: string[] = [];
    editor.on('camera', () => sources.push(editor.camera.source));
    wheel(0, 30);
    editor.camera.set({ x: 5 });
    editor.camera.zoomTo('in');
    expect(sources).toEqual(['user', 'api', 'api']);
    expect([editor.camera.width, editor.camera.height]).toEqual([VIEW_WIDTH, VIEW_HEIGHT]);
  });

  test('animateTo moves in the given time, also without the smooth camera', async () => {
    const { board: editor } = await board();
    const sources = new Set<string>();
    editor.on('camera', () => sources.add(editor.camera.source));
    editor.camera.animateTo({ x: 1000, y: 0, zoom: 4 }, { duration: 200 });
    vi.advanceTimersByTime(100);
    expect(editor.camera.zoom).toBeGreaterThan(1);
    expect(editor.camera.zoom).toBeLessThan(4);
    vi.advanceTimersByTime(150);
    expect([editor.camera.x, editor.camera.y, editor.camera.zoom]).toEqual([1000, 0, 4]);
    expect(editor.camera.bounds()).toEqual({
      minX: 1000,
      minY: 0,
      maxX: 1000 + VIEW_WIDTH / 4,
      maxY: VIEW_HEIGHT / 4,
    });
    expect(sources).toEqual(new Set(['api']));
    // Another move takes over.
    editor.camera.animateTo({ x: 0 }, { duration: 200 });
    vi.advanceTimersByTime(50);
    editor.camera.set({ x: -50 });
    vi.advanceTimersByTime(300);
    expect(editor.camera.x).toBe(-50);
  });
});

describe('selection', () => {
  test('after Ctrl+Z it lists no element that is gone, right away', async () => {
    const { board, pointerMove, destroy } = await mountedBoard();
    cleanups.push(destroy);
    const id = board.elements.create('rect', { at: { x: 100, y: 100 } })!;
    expect(board.selection.ids).toEqual([id]);
    pointerMove(100, 100); // keys go to the board under the pointer
    const changes: string[][] = [];
    board.on('selection', () => changes.push([...board.selection.ids]));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', ctrlKey: true }));
    expect(board.scene.has(id)).toBe(false);
    expect(board.selection.ids).toEqual([]);
    expect(changes).toEqual([[]]);
  });
});

describe('renderer', () => {
  test('draws images and audio that were on the board before it started', () => {
    const audio: ShapeElement = {
      id: 'audio',
      type: 'audio',
      x: 10,
      y: 10,
      width: 320,
      height: 40,
      rotation: 0,
      z: 0,
      fill: 0,
      stroke: 0,
      strokeWidth: 0,
      radius: 0,
      media: { source: 'data:audio/mpeg;base64,', duration: 3 },
    };
    const scene = new Scene();
    scene.add(audio);
    const camera = new Camera();
    const frames: Array<{ media: unknown[] }> = [];
    const renderer = new BoardRenderer(
      { canvas: document.createElement('canvas'), scene, camera },
      () => ({
        kind: 'webgl',
        ready: true,
        textures: { upload: () => ({}), release: () => undefined },
        takeUploadedBytes: () => 0,
        render: (frame) => void frames.push(frame),
        destroy: () => undefined,
      }),
    );
    cleanups.push(() => renderer.destroy());
    camera.setViewport(VIEW_WIDTH, VIEW_HEIGHT);
    renderer.render();
    expect(frames.at(-1)?.media).toHaveLength(1);
  });

  test('downloads only the fonts and styles the text on the board uses, when it uses them', () => {
    const requested: string[] = [];
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      value: {
        // "normal 700 16px Geist, system-ui, …": the face, without the fallbacks.
        load: (font: string) => (requested.push(font.split(',')[0]!), Promise.resolve([])),
        check: () => true,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      },
    });
    cleanups.push(() => delete (document as { fonts?: unknown }).fonts);
    const block = { ...textBlock('ab'), runs: [{ text: 'a' }, { text: 'b', bold: true }] };
    const label = (id: string, text = block): ShapeElement => ({
      id,
      type: 'text',
      x: 0,
      y: 0,
      width: 100,
      height: 20,
      rotation: 0,
      z: 0,
      fill: 0,
      stroke: 0,
      strokeWidth: 0,
      radius: 0,
      text,
    });
    const scene = new Scene();
    scene.add(label('a'));
    const renderer = new BoardRenderer(
      { canvas: document.createElement('canvas'), scene, camera: new Camera() },
      () => ({
        kind: 'webgl',
        ready: true,
        textures: { upload: () => ({}), release: () => undefined },
        takeUploadedBytes: () => 0,
        render: () => undefined,
        destroy: () => undefined,
      }),
    );
    cleanups.push(() => renderer.destroy());
    expect(requested).toEqual(['normal 400 16px Geist', 'normal 700 16px Geist']);
    scene.update('a', { x: 10 });
    scene.add(label('b'));
    expect(requested).toHaveLength(2); // nothing new
    scene.update('a', { text: { ...block, font: 'hand' } });
    expect(requested.slice(2)).toEqual(['normal 400 16px Caveat', 'normal 700 16px Caveat']);
  });
});
