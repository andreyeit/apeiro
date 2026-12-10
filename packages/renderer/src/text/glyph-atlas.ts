/** A rasterized glyph bitmap (SDF or color), ready to be packed. */
export interface RasterGlyph {
  /** `width * height * channels` bytes; empty for whitespace. */
  data: Uint8ClampedArray | Uint8Array;
  width: number;
  height: number;
  /** Bitmap top-left relative to the pen position at the baseline, in raster px (x right, y up for top). */
  left: number;
  top: number;
}

export interface AtlasGlyph {
  /** Atlas position in texels. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Bitmap top-left relative to the pen position, raster px. */
  left: number;
  top: number;
  /** Font size the glyph was rasterized at; display scale = fontSize / rasterSize. */
  rasterSize: number;
}

export interface AtlasUpload {
  x: number;
  y: number;
  width: number;
  height: number;
  data: Uint8Array;
}

export interface AtlasOptions {
  /** 1 for SDF (R8), 4 for color glyphs (RGBA8, premultiplied). */
  channels: 1 | 4;
  initialSize?: number;
  maxSize?: number;
}

const PADDING = 1; // texels between glyphs to avoid bleeding under linear filtering
/**
 * Share of the atlas a repack must leave free. With less, the next glyphs would fill it and
 * repack it again soon: starting over is cheaper then.
 */
const REPACK_MIN_FREE = 1 / 8;

/**
 * Glyph atlas filled on demand with shelf packing. Grows by doubling up to `maxSize`. When
 * full at that size it keeps the glyphs drawn right now (`retain`), packed anew, and drops
 * the rest (sizes and zoom levels no longer on screen); it is cleared only if those leave
 * no room. Either way `generation` changes, so consumers know previously returned positions
 * are stale.
 *
 * Rasterization is done by the caller: the atlas only stores bitmaps. That lets
 * the caller spread expensive rasterization over frames.
 */
export class GlyphAtlas {
  readonly channels: 1 | 4;
  /**
   * Positions (`y * size + x`) of the glyphs drawn right now, asked for when the atlas is
   * full: they are kept, copied rather than rasterized again, so text on screen doesn't
   * vanish while it is rasterized anew. Without it a full atlas is cleared.
   */
  retain: (() => ReadonlySet<number>) | null = null;
  private readonly maxSize: number;
  private glyphs = new Map<string, AtlasGlyph>();
  private _size: number;
  private _data: Uint8Array;
  private _generation = 0;
  private _resets = 0;
  private shelfX = 0;
  private shelfY = 0;
  private shelfHeight = 0;
  private uploads: AtlasUpload[] = [];
  private fullUpload = true;

  constructor(options: AtlasOptions) {
    this.channels = options.channels;
    this._size = options.initialSize ?? 1024;
    this.maxSize = options.maxSize ?? 4096;
    this._data = new Uint8Array(this._size * this._size * this.channels);
  }

  get size(): number {
    return this._size;
  }
  get data(): Uint8Array {
    return this._data;
  }
  /** Changes whenever previously returned glyph positions become invalid. */
  get generation(): number {
    return this._generation;
  }
  /** How many times the atlas was cleared (a repack changes `generation` but keeps glyphs). */
  get resets(): number {
    return this._resets;
  }
  get glyphCount(): number {
    return this.glyphs.size;
  }

  peek(key: string): AtlasGlyph | undefined {
    return this.glyphs.get(key);
  }

  /**
   * Whether a `width` x `height` bitmap fits in the space left, without growing or resetting
   * the atlas (both make every glyph position written so far stale).
   */
  hasRoom(width: number, height: number): boolean {
    if (width + PADDING > this._size) return false;
    const newShelf = this.shelfX + width + PADDING > this._size;
    const top = newShelf ? this.shelfY + this.shelfHeight + PADDING : this.shelfY;
    return top + height + PADDING <= this._size;
  }

  /**
   * Stores a bitmap under `key`. May grow the atlas, or reset it when full
   * (check `generation`). Returns the stored position.
   */
  insert(key: string, raster: RasterGlyph, rasterSize: number): AtlasGlyph {
    const glyph: AtlasGlyph = {
      x: 0,
      y: 0,
      width: raster.width,
      height: raster.height,
      left: raster.left,
      top: raster.top,
      rasterSize,
    };
    const fits = raster.width + PADDING <= this.maxSize && raster.height + PADDING <= this.maxSize;
    // A cluster that can't fit even an empty atlas (e.g. hundreds of stacked combining marks)
    // is stored as empty: text comes from users, it must never break rendering.
    if (fits && raster.width > 0 && raster.height > 0 && raster.data.length > 0) {
      const position = this.allocate(raster.width, raster.height);
      glyph.x = position.x;
      glyph.y = position.y;
      this.blit(glyph.x, glyph.y, raster.width, raster.height, raster.data);
    } else {
      glyph.width = 0; // whitespace, unsupported or oversized: nothing to draw
      glyph.height = 0;
    }
    this.glyphs.set(key, glyph);
    return glyph;
  }

  /** Drops all glyphs, e.g. after a web font finished loading. */
  reset(): void {
    this.glyphs.clear();
    this._data.fill(0);
    this.shelfX = this.shelfY = this.shelfHeight = 0;
    this._generation++;
    this._resets++;
    this.uploads = [];
    this.fullUpload = true;
  }

  /**
   * Forgets the glyphs whose key matches, e.g. those of a face that just loaded (they were
   * rasterized in the fallback). The others keep their positions; the space is reclaimed by
   * the next repack.
   */
  drop(matches: (key: string) => boolean): void {
    for (const key of this.glyphs.keys()) if (matches(key)) this.glyphs.delete(key);
  }

  /** Forces a full texture upload, e.g. after a lost WebGL context. */
  markFullUpload(): void {
    this.fullUpload = true;
    this.uploads = [];
  }

  /** Pending texture updates since the last call. `full` means re-upload the whole texture. */
  takeUploads(): { full: boolean; rectangles: AtlasUpload[] } {
    const result = { full: this.fullUpload, rectangles: this.fullUpload ? [] : this.uploads };
    this.uploads = [];
    this.fullUpload = false;
    return result;
  }

  private allocate(width: number, height: number): { x: number; y: number } {
    if (width + PADDING > this.maxSize || height + PADDING > this.maxSize) {
      throw new Error(`Glyph ${width}x${height} does not fit an atlas of ${this.maxSize}`);
    }
    if (this.shelfX + width + PADDING > this._size) {
      this.shelfY += this.shelfHeight + PADDING;
      this.shelfX = 0;
      this.shelfHeight = 0;
    }
    if (this.shelfY + height + PADDING > this._size) {
      if (this._size < this.maxSize) this.grow();
      // Full at max size: keep what is drawn, else start over. Consumers rebuild via `generation`.
      else if (!this.repack(height)) this.reset();
      return this.allocate(width, height);
    }
    const position = { x: this.shelfX, y: this.shelfY };
    this.shelfX += width + PADDING;
    this.shelfHeight = Math.max(this.shelfHeight, height);
    return position;
  }

  /**
   * Packs the glyphs `retain` names into a fresh texture, copying their bitmaps, and drops the
   * others. False (nothing changed) when there is no `retain`, or when the kept glyphs would
   * not leave room for a glyph `height` high and `REPACK_MIN_FREE` of the atlas.
   */
  private repack(height: number): boolean {
    const drawn = this.retain?.();
    if (!drawn) return false;
    const size = this._size;
    const kept: Array<[string, AtlasGlyph]> = [];
    const glyphs = new Map<string, AtlasGlyph>();
    for (const entry of this.glyphs) {
      const glyph = entry[1];
      if (glyph.width === 0) glyphs.set(entry[0], glyph); // whitespace: takes no space
      else if (drawn.has(glyph.y * size + glyph.x)) kept.push(entry);
    }
    // Tallest first: shelves waste less height.
    kept.sort((first, second) => second[1].height - first[1].height);
    const positions: Array<{ x: number; y: number }> = [];
    let shelfX = 0;
    let shelfY = 0;
    let shelfHeight = 0;
    for (const [, glyph] of kept) {
      if (shelfX + glyph.width + PADDING > size) {
        shelfY += shelfHeight + PADDING;
        shelfX = 0;
        shelfHeight = 0;
      }
      if (shelfY + glyph.height + PADDING > size) return false;
      positions.push({ x: shelfX, y: shelfY });
      shelfX += glyph.width + PADDING;
      shelfHeight = Math.max(shelfHeight, glyph.height);
    }
    const free = size - (shelfY + shelfHeight + PADDING);
    if (free < Math.max(height + PADDING, size * REPACK_MIN_FREE)) return false;
    const channels = this.channels;
    const source = this._data;
    const data = new Uint8Array(source.length);
    kept.forEach(([key, glyph], index) => {
      const { x, y } = positions[index]!;
      const rowBytes = glyph.width * channels;
      for (let row = 0; row < glyph.height; row++) {
        const from = ((glyph.y + row) * size + glyph.x) * channels;
        data.set(source.subarray(from, from + rowBytes), ((y + row) * size + x) * channels);
      }
      // Moved in place: whoever holds the glyph reads where it is now.
      glyph.x = x;
      glyph.y = y;
      glyphs.set(key, glyph);
    });
    this.glyphs = glyphs;
    this._data = data;
    this.shelfX = shelfX;
    this.shelfY = shelfY;
    this.shelfHeight = shelfHeight;
    this._generation++;
    this.uploads = [];
    this.fullUpload = true;
    return true;
  }

  /** Doubles width and height; existing glyph positions stay valid. */
  private grow(): void {
    const channels = this.channels;
    const next = this._size * 2;
    const data = new Uint8Array(next * next * channels);
    const rowBytes = this._size * channels;
    for (let row = 0; row < this._size; row++) {
      data.set(this._data.subarray(row * rowBytes, (row + 1) * rowBytes), row * next * channels);
    }
    this._size = next;
    this._data = data;
    this.fullUpload = true;
    this.uploads = [];
  }

  private blit(
    x: number,
    y: number,
    width: number,
    height: number,
    source: Uint8ClampedArray | Uint8Array,
  ): void {
    const channels = this.channels;
    const rowBytes = width * channels;
    for (let row = 0; row < height; row++) {
      this._data.set(
        source.subarray(row * rowBytes, (row + 1) * rowBytes),
        ((y + row) * this._size + x) * channels,
      );
    }
    if (!this.fullUpload) {
      this.uploads.push({
        x,
        y,
        width: width,
        height: height,
        data: new Uint8Array(source.buffer, source.byteOffset, width * height * channels),
      });
    }
  }
}
