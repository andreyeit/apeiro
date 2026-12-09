import { googleFontsUrl } from '@apeiro/core';
import { pageFonts } from './font';

let loading: Promise<boolean> | null = null;
const readyListeners = new Set<() => void>();

/**
 * Calls `listener` once the Google Fonts stylesheet is on the page: faces renderers asked
 * for before were not declared yet, so they ask again.
 */
export function onGoogleFontsReady(listener: () => void): () => void {
  readyListeners.add(listener);
  return () => readyListeners.delete(listener);
}

/**
 * Makes the board's fonts (`FONT_FAMILIES`) available from Google Fonts: adds their
 * stylesheet to the page once. It only declares them; a board downloads the faces its text
 * uses, when it starts using them, then redraws and refits that text. Resolves with whether
 * the stylesheet loaded: false offline, when blocked or outside a browser (the fallbacks are
 * drawn), and the next call tries again. A mounted board calls it unless created with
 * `googleFonts: false`.
 */
export function loadGoogleFonts(): Promise<boolean> {
  if (!pageFonts()) return Promise.resolve(false);
  loading ??= stylesheet(googleFontsUrl()).then(
    () => {
      for (const listener of [...readyListeners]) listener();
      return true;
    },
    () => {
      loading = null;
      return false;
    },
  );
  return loading;
}

const FONT_FILES = 'https://fonts.gstatic.com';

/** The stylesheet at `href`, added unless the page has it already; resolves once loaded. */
function stylesheet(href: string): Promise<void> {
  const head = document.head;
  if (!head.querySelector(`link[rel="preconnect"][href="${FONT_FILES}"]`)) {
    const preconnect = document.createElement('link');
    preconnect.rel = 'preconnect';
    preconnect.href = FONT_FILES;
    preconnect.crossOrigin = '';
    head.append(preconnect);
  }
  const existing = [...head.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')].find(
    (link) => link.href === href,
  );
  if (existing?.sheet) return Promise.resolve();
  const link = existing ?? document.createElement('link');
  return new Promise((resolve, reject) => {
    link.addEventListener('load', () => resolve(), { once: true });
    link.addEventListener(
      'error',
      () => {
        if (!existing) link.remove(); // the next call adds it again
        reject(new Error(`Fonts stylesheet failed to load: ${href}`));
      },
      { once: true },
    );
    if (existing) return;
    link.rel = 'stylesheet';
    link.href = href;
    head.append(link);
  });
}
