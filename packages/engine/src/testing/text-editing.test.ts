// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  FONT_FAMILIES,
  LAYOUT_ORIGIN,
  LINE_HEIGHT,
  stepFontSize,
  textBlock,
  type BoardElement,
  type ShapeElement,
} from '@apeiro/core';
import { CHARACTER_WIDTH_EM, fontsLoaded, fontsMissing, stubCanvas } from './fake-renderer';
import { mountedBoard } from './mounted-board';

vi.mock('@apeiro/renderer', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createRenderer: async (options: never) => (await import('./fake-renderer')).fakeRenderer(options),
}));

const cleanups: Array<() => void> = [];
beforeEach(() => {
  stubCanvas();
});
afterEach(() => {
  for (const dispose of cleanups.splice(0).reverse()) dispose();
});

async function board() {
  const mounted = await mountedBoard();
  cleanups.push(mounted.destroy);
  return mounted;
}

/** A frameless text box that grows sideways with its text, at 16px. */
const autoWidthText = (id: string, text: string): ShapeElement => ({
  id,
  type: 'text',
  x: 0,
  y: 0,
  width: 1,
  height: 1,
  rotation: 0,
  z: 1,
  fill: 0xffffff00,
  stroke: 0x000000ff,
  strokeWidth: 0,
  radius: 0,
  text: textBlock(text, {
    fontSize: 16,
    align: 'left',
    verticalAlign: 'top',
    sizing: 'auto-width',
  }),
});

const rectangle = (id: string, text: string, fontSize: number): ShapeElement => ({
  ...autoWidthText(id, text),
  type: 'rect',
  width: 100,
  height: 100,
  fill: 0xffffffff,
  text: textBlock(text, { fontSize, autoFit: true }),
});

const shape = (element: BoardElement | undefined) => element as ShapeElement;

/** Opens the text of `id` for typing: the board does it in the next frame. */
async function edit(
  editor: { text: { edit(id: string): void; editing: string | null } },
  id: string,
) {
  editor.text.edit(id);
  await new Promise((resolve) => requestAnimationFrame(resolve));
  expect(editor.text.editing).toBe(id);
}

/** Selects the whole text being edited, as Ctrl+A does there. */
function selectAllText() {
  const input = document.querySelector<HTMLElement>('.ap-text-editor-input')!;
  input.focus();
  getSelection()!.selectAllChildren(input);
}

describe('text boxes follow their text', () => {
  test('when an app changes the size or the text: added, updated', async () => {
    const { board: editor } = await board();
    editor.elements.add([autoWidthText('t', 'abcd')]);
    // Four characters of half a font size each, one line.
    expect(editor.scene.get('t')).toMatchObject({ width: 4 * CHARACTER_WIDTH_EM * 16 });
    expect(shape(editor.scene.get('t')).height).toBeCloseTo(16 * LINE_HEIGHT);
    editor.selection.set(['t']);
    editor.selection.update((element) => ({
      text: { ...shape(element).text!, fontSize: 32 },
    }));
    expect(editor.scene.get('t')).toMatchObject({ width: 4 * CHARACTER_WIDTH_EM * 32 });
    expect(shape(editor.scene.get('t')).height).toBeCloseTo(32 * LINE_HEIGHT);
    // Moving it leaves it as it is.
    editor.elements.update(['t'], { x: 50 });
    expect(editor.scene.get('t')).toMatchObject({ x: 50, width: 64 });
  });

  test('the automatic size applies to shapes, not to a box that follows its text', async () => {
    const { board: editor } = await board();
    editor.elements.add([autoWidthText('t', 'abcd'), rectangle('r', 'label', 16)]);
    await edit(editor, 't');
    expect(editor.text.format?.canAutoSize).toBe(false);
    expect(editor.text.apply({ type: 'fontSize', size: 'auto' })).toBe(false);
    expect(shape(editor.scene.get('t')).text).not.toHaveProperty('autoGrow');
    editor.text.stop();
    await edit(editor, 'r');
    expect(editor.text.format?.canAutoSize).toBe(true);
    expect(editor.text.apply({ type: 'fontSize', size: 'auto' })).toBe(true);
    expect(shape(editor.scene.get('r')).text).toMatchObject({ autoFit: true, autoGrow: true });
  });

  test('a size for the whole text selected is the size of the block', async () => {
    const { board: editor } = await board();
    editor.elements.add([autoWidthText('t', 'abcd')]);
    await edit(editor, 't');
    selectAllText();
    editor.text.apply({ type: 'fontSize', size: 40 });
    const block = shape(editor.scene.get('t')).text!;
    expect(block.fontSize).toBe(40);
    expect(block.runs.every((run) => run.size === undefined)).toBe(true);
    expect(shape(editor.scene.get('t')).height).toBeCloseTo(40 * LINE_HEIGHT);
  });

  test('a size chosen for a label shrunk to fit is the size it shows', async () => {
    const { board: editor } = await board();
    // At 40px the label needs 8 lines of 52px in a 100px box: it is shown smaller.
    editor.elements.add([rectangle('r', 'one two three four five six seven eight', 40)]);
    await edit(editor, 'r');
    const shown = editor.text.format!.fontSize!;
    expect(shown).toBeLessThan(40);
    // One step down from the size shown, not from the 40 the label had: that one is too big
    // to fit anyway, and the label kept its size whatever was chosen.
    editor.text.apply({ type: 'stepSize', direction: -1 });
    expect(editor.text.format!.fontSize).toBe(stepFontSize(shown, -1));
    editor.text.apply({ type: 'fontSize', size: 9 });
    expect(editor.text.format!.fontSize).toBe(9);
    // Part of it: that part gets the size, the rest stays as it was shown.
    const input = document.querySelector<HTMLElement>('.ap-text-editor-input')!;
    input.focus();
    const word = input.querySelector('span')!.firstChild!;
    getSelection()!.setBaseAndExtent(word, 0, word, 3);
    editor.text.apply({ type: 'fontSize', size: 7 });
    expect(editor.text.format!.fontSize).toBe(7);
  });
});

describe('focus while editing', () => {
  test('a formatting field gives the focus back to the text when it lets it go', async () => {
    const { board: editor } = await board();
    editor.elements.add([autoWidthText('t', 'abcd')]);
    const controls = document.createElement('div');
    controls.setAttribute('data-ap-text-controls', '');
    const field = document.createElement('input');
    controls.append(field);
    document.body.append(controls);
    cleanups.push(() => controls.remove());
    await edit(editor, 't');
    field.focus();
    field.blur(); // Enter in the field: the app blurs it
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(editor.text.editing).toBe('t');
    expect(document.activeElement?.className).toBe('ap-text-editor-input');
  });
});

describe('fonts that finish loading', () => {
  test('text boxes fit their text again, as a shared change and not an undo step', async () => {
    const { board: editor } = await board();
    editor.elements.add([autoWidthText('t', 'abcd')]);
    const origins: Array<string | undefined> = [];
    editor.scene.subscribe((changes) => origins.push(changes.origin));
    fontsLoaded(0.6); // the web font is wider than the fallback was
    expect(shape(editor.scene.get('t')).width).toBeCloseTo(4 * 0.6 * 16);
    expect(origins).toEqual([LAYOUT_ORIGIN]);
    editor.history.undo();
    expect(editor.scene.has('t')).toBe(false);
    expect(editor.history.canUndo).toBe(false);
  });

  test('text in a font still loading keeps its size, and a read-only board changes nothing', async () => {
    const { board: editor } = await board();
    const mono = FONT_FAMILIES.findIndex((family) => family.id === 'mono');
    const code = autoWidthText('code', 'abcd');
    code.text = { ...code.text!, runs: [{ text: 'ab' }, { text: 'cd', font: 'mono' }] };
    editor.elements.add([autoWidthText('t', 'abcd'), code]);
    fontsLoaded(0.6, [mono]);
    expect(shape(editor.scene.get('t')).width).toBeCloseTo(38.4);
    expect(shape(editor.scene.get('code')).width).toBeCloseTo(32);
    editor.setReadOnly(true);
    fontsLoaded(0.6);
    expect(shape(editor.scene.get('code')).width).toBeCloseTo(32);
    editor.setReadOnly(false);
    fontsLoaded(0.6);
    expect(shape(editor.scene.get('code')).width).toBeCloseTo(38.4);
  });
});

describe('a font or style not downloaded yet', () => {
  const hand = FONT_FAMILIES.findIndex((family) => family.id === 'hand');
  const font = (editor: { scene: { get(id: string): BoardElement | undefined } }) =>
    shape(editor.scene.get('t')).text!.font;

  test('the text switches to it once it is there, not to a fallback first', async () => {
    const { board: editor } = await board();
    editor.elements.add([autoWidthText('t', 'abcd')]);
    await edit(editor, 't');
    selectAllText();
    fontsMissing([hand]);
    expect(editor.text.apply({ type: 'font', font: 'hand' })).toBe(true);
    expect(font(editor)).toBeUndefined();
    expect(editor.text.format?.font).toBe('hand'); // the toolbar shows the choice already
    fontsLoaded(0.6);
    await vi.waitFor(() => expect(font(editor)).toBe('hand'));
    expect(shape(editor.scene.get('t')).width).toBeCloseTo(4 * 0.6 * 16);
    editor.history.undo();
    expect(font(editor)).toBeUndefined();
  });

  test('a key, or closing the text, applies it at once', async () => {
    const { board: editor } = await board();
    editor.elements.add([autoWidthText('t', 'abcd')]);
    await edit(editor, 't');
    selectAllText();
    fontsMissing([hand]);
    editor.text.apply({ type: 'font', font: 'hand' });
    const input = document.querySelector<HTMLElement>('.ap-text-editor-input')!;
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(font(editor)).toBe('hand');
    fontsMissing([FONT_FAMILIES.findIndex((family) => family.id === 'mono')]);
    editor.text.apply({ type: 'font', font: 'mono' });
    expect(font(editor)).toBe('hand');
    editor.text.stop();
    expect(font(editor)).toBe('mono');
  });

  test('it waits two seconds at most', async () => {
    const { board: editor } = await board();
    editor.elements.add([autoWidthText('t', 'abcd')]);
    await edit(editor, 't');
    selectAllText();
    fontsMissing([hand]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    cleanups.push(() => vi.useRealTimers());
    editor.text.apply({ type: 'font', font: 'hand' });
    vi.advanceTimersByTime(1900);
    expect(font(editor)).toBeUndefined();
    vi.advanceTimersByTime(100);
    expect(font(editor)).toBe('hand');
  });
});
