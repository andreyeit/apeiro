/**
 * Font families text can use. Elements store the `id`; renderers and the DOM editor
 * resolve it to the same CSS family, so measuring, drawing and editing agree.
 * The first family is the default (and the fallback for unknown ids from the network).
 * The app loads the font files (`@font-face`, or `loadGoogleFonts`); until then the CSS
 * fallbacks are drawn.
 */
export interface FontFamily {
  /** Stored in documents. */
  id: string;
  /** Shown in the text toolbar. */
  label: string;
  /** CSS `font-family`, emoji fonts last so color glyphs resolve the same everywhere. */
  css: string;
  /** The web font, first in `css`: the family its `@font-face` rules declare. */
  webFont: string;
  /** The web font on Google Fonts with the styles text uses: a `family` of its css2 API. */
  googleFont: string;
}

const EMOJI = '"Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji"';
/** Regular, bold, italic and bold italic: every style text can have. */
const FOUR_STYLES = 'ital,wght@0,400;0,700;1,400;1,700';

export const FONT_FAMILIES: readonly FontFamily[] = [
  {
    id: 'geist',
    label: 'Geist',
    css: `Geist, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif, ${EMOJI}`,
    webFont: 'Geist',
    googleFont: `Geist:${FOUR_STYLES}`,
  },
  {
    id: 'inter',
    label: 'Inter',
    css: `Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif, ${EMOJI}`,
    webFont: 'Inter',
    googleFont: `Inter:${FOUR_STYLES}`,
  },
  {
    id: 'serif',
    label: 'PT Serif',
    css: `"PT Serif", Georgia, "Times New Roman", serif, ${EMOJI}`,
    webFont: 'PT Serif',
    googleFont: `PT Serif:${FOUR_STYLES}`,
  },
  {
    id: 'mono',
    label: 'JetBrains Mono',
    css: `"JetBrains Mono", ui-monospace, Menlo, Consolas, monospace, ${EMOJI}`,
    webFont: 'JetBrains Mono',
    googleFont: `JetBrains Mono:${FOUR_STYLES}`,
  },
  {
    id: 'hand',
    label: 'Caveat',
    css: `Caveat, "Comic Sans MS", cursive, ${EMOJI}`,
    webFont: 'Caveat',
    // No italic: the browser slants it, on the board and in the editor alike.
    googleFont: 'Caveat:wght@400;700',
  },
];

/**
 * Stylesheet of every font in `FONT_FAMILIES` on Google Fonts, Latin and Cyrillic included,
 * for a `<link rel="stylesheet">` of your own (`loadGoogleFonts` adds it for you).
 */
export function googleFontsUrl(): string {
  const families = FONT_FAMILIES.map(
    (family) => `family=${family.googleFont.replaceAll(' ', '+')}`,
  );
  return `https://fonts.googleapis.com/css2?${families.join('&')}&display=swap`;
}

/** Index of a family in `FONT_FAMILIES`; unknown or missing ids are the default (0). */
export function fontIndex(id: string | undefined): number {
  if (id === undefined) return 0;
  const index = FONT_FAMILIES.findIndex((family) => family.id === id);
  return index < 0 ? 0 : index;
}

export const fontFamily = (id: string | undefined): FontFamily => FONT_FAMILIES[fontIndex(id)]!;
