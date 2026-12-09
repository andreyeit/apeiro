import {
  laidOutBlock,
  layoutText,
  textArea,
  variantFamily,
  type Camera,
  type FontMeasurer,
  type FontVariant,
  type ShapeElement,
  type Vec2,
} from '@apeiro/core';
import type { CreateRendererOptions } from '@apeiro/renderer';

// A board in happy-dom, which has neither WebGL nor a 2D canvas nor layout. Imports nothing
// that loads the renderer, so a `vi.mock('@apeiro/renderer', …)` factory can load it:
//
//   vi.mock('@apeiro/renderer', async (importOriginal) => ({
//     ...(await importOriginal<object>()),
//     createRenderer: async (options: never) =>
//       (await import('../testing/fake-renderer')).fakeRenderer(options),
//   }));

/** Size of the view a test board gets, in CSS pixels. */
export const VIEW_WIDTH = 800;
export const VIEW_HEIGHT = 600;

/** An object whose every unknown member is a function doing nothing (and not a thenable). */
function inert<T extends object>(known: T): T {
  return new Proxy(known, {
    get(target, property, receiver) {
      if (property in target) return Reflect.get(target, property, receiver) as unknown;
      if (property === 'then') return undefined;
      return () => undefined;
    },
  });
}

/** Every character is half a font size wide: text sizes are easy to work out in tests. */
export const CHARACTER_WIDTH_EM = 0.5;

/** The fonts of the boards created last (`fontsLoaded` changes them). */
const fonts = {
  characterWidth: CHARACTER_WIDTH_EM,
  /** Indexes of `FONT_FAMILIES` whose faces haven't loaded yet. */
  loading: new Set<number>(),
  listeners: new Set<() => void>(),
  /** `loadFonts` calls waiting for `fontsLoaded`. */
  downloads: [] as Array<() => void>,
};

const measurer: FontMeasurer = {
  advance: () => fonts.characterWidth,
  ascent: 0.8,
  descent: 0.2,
};

/**
 * Web fonts finished loading: from now on characters are `characterWidth` font sizes wide,
 * except in the families still loading (indexes in `FONT_FAMILIES`). Boards are told, as
 * the real renderer tells them (`onFontsChange`).
 */
export function fontsLoaded(characterWidth: number, stillLoading: readonly number[] = []): void {
  fonts.characterWidth = characterWidth;
  fonts.loading = new Set(stillLoading);
  for (const listener of [...fonts.listeners]) listener();
  for (const resolve of fonts.downloads.splice(0)) resolve();
}

/** These families (indexes in `FONT_FAMILIES`) aren't downloaded: `loadFonts` waits for `fontsLoaded`. */
export function fontsMissing(families: readonly number[]): void {
  fonts.loading = new Set(families);
}

/**
 * Stand-in for the GPU renderer: draws nothing and reports a fixed view size. Text is laid
 * out as the real one does it, with `measurer`.
 */
export function fakeRenderer(options: CreateRendererOptions) {
  const camera: Camera = options.camera;
  const afterRender = new Set<() => void>();
  fonts.characterWidth = CHARACTER_WIDTH_EM;
  fonts.loading.clear();
  fonts.downloads = [];
  return inert({
    backend: 'webgl' as const,
    measurer,
    textLayout: (element: ShapeElement) => {
      if (!element.text) return undefined;
      const area = textArea(element);
      const noWrap = element.type === 'text' && element.text.sizing === 'auto-width';
      return layoutText(
        laidOutBlock(element, element.text),
        area.maxX - area.minX,
        area.maxY - area.minY,
        measurer,
        noWrap,
      );
    },
    drawnColor: (_type: string, color: number) => color,
    resize: () => camera.setViewport(VIEW_WIDTH, VIEW_HEIGHT),
    onAfterRender: (callback: () => void) => {
      afterRender.add(callback);
      return () => afterRender.delete(callback);
    },
    onFontsChange: (callback: () => void) => {
      fonts.listeners.add(callback);
      return () => fonts.listeners.delete(callback);
    },
    fontLoaded: (variant: FontVariant) => !fonts.loading.has(variantFamily(variant)),
    loadFonts: () => new Promise<void>((resolve) => fonts.downloads.push(resolve)),
  });
}

/**
 * Gives every canvas a 2D context that draws nothing, so the overlay and the audio players
 * can run. Returns the points the drawing was moved to (`translate`), in call order.
 */
export function stubCanvas(): Vec2[] {
  const translations: Vec2[] = [];
  const context = inert({
    measureText: () => ({ width: 10 }),
    translate: (x: number, y: number) => void translations.push({ x, y }),
  });
  HTMLCanvasElement.prototype.getContext = (() =>
    context) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  if (typeof OffscreenCanvas !== 'undefined')
    OffscreenCanvas.prototype.getContext = (() =>
      context) as unknown as typeof OffscreenCanvas.prototype.getContext;
  globalThis.Path2D ??= class {} as unknown as typeof Path2D;
  return translations;
}
