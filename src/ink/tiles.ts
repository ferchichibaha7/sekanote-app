// Committed ink is cached in canvas tiles that live *inside* the scrolling pane, so they scroll with
// the text on the compositor (no repaint and no lag on scroll, even with async scrolling on Android).
// Only tiles near the viewport are painted; empty tiles hold no canvas at all.

export type TilePaint = (ctx: CanvasRenderingContext2D, y0: number, y1: number, dpr: number) => boolean;

interface Tile {
  k: number;
  canvas: HTMLCanvasElement | null;
  dirty: boolean;
}

export class TileSet {
  static readonly SIZE = 512; // css px per tile (height)
  private tiles = new Map<number, Tile>();
  private pool: HTMLCanvasElement[] = [];
  private W = 0;
  private dpr = 1;
  private contentH = 0;
  private visible: [number, number] = [0, -1];

  constructor(
    readonly el: HTMLElement,
    private paint: TilePaint
  ) {}

  /** Returns true if the geometry changed (everything was invalidated). */
  resize(W: number, dpr: number, contentH: number): boolean {
    this.el.style.width = W + "px";
    this.el.style.height = contentH + "px";
    const changed = W !== this.W || dpr !== this.dpr || contentH !== this.contentH;
    if (W !== this.W || dpr !== this.dpr) {
      for (const t of this.tiles.values()) this.release(t);
      this.tiles.clear();
      this.pool = [];
    }
    this.W = W;
    this.dpr = dpr;
    this.contentH = contentH;
    if (changed) this.invalidateAll();
    return changed;
  }

  invalidateAll() {
    for (const t of this.tiles.values()) t.dirty = true;
  }

  /** Mark tiles overlapping [y0, y1) (pane content px) for repaint. */
  invalidate(y0: number, y1: number) {
    const S = TileSet.SIZE;
    for (const t of this.tiles.values()) if (t.k * S < y1 && (t.k + 1) * S > y0) t.dirty = true;
  }

  /**
   * Draw extra content on top of already-painted tiles overlapping [y0, y1) without repainting them
   * (used to commit a finished stroke). Dirty tiles are skipped: they will repaint everything anyway.
   */
  overlay(y0: number, y1: number, draw: (ctx: CanvasRenderingContext2D, tileY0: number) => void) {
    const S = TileSet.SIZE;
    for (const t of this.tiles.values()) {
      if (t.dirty || t.k * S >= y1 || (t.k + 1) * S <= y0) continue;
      if (!t.canvas) {
        t.canvas = this.acquire(t.k);
        if (!t.canvas) continue;
      }
      const ctx = t.canvas.getContext("2d");
      if (!ctx) continue;
      draw(ctx, t.k * S);
    }
  }

  /** Ensure tiles for the visible range (plus a margin) exist and are painted; drop far ones. */
  update(scrollTop: number, viewH: number) {
    if (!this.W || !this.contentH) return;
    const S = TileSet.SIZE;
    const margin = Math.max(S, viewH * 0.75);
    const last = Math.max(0, Math.ceil(this.contentH / S) - 1);
    const k0 = Math.max(0, Math.floor((scrollTop - margin) / S));
    const k1 = Math.min(last, Math.floor((scrollTop + viewH + margin) / S));
    this.visible = [k0, k1];
    for (const t of this.tiles.values()) {
      if (t.k < k0 - 1 || t.k > k1 + 1) {
        this.release(t);
        this.tiles.delete(t.k);
      }
    }
    for (let k = k0; k <= k1; k++) {
      let t = this.tiles.get(k);
      if (!t) {
        t = { k, canvas: null, dirty: true };
        this.tiles.set(k, t);
      }
      if (t.dirty) this.paintTile(t);
    }
  }

  get range() {
    return this.visible;
  }

  private paintTile(t: Tile) {
    t.dirty = false;
    const S = TileSet.SIZE;
    if (!t.canvas) t.canvas = this.acquire(t.k);
    const c = t.canvas;
    if (!c) return;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, c.width, c.height);
    const drew = this.paint(ctx, t.k * S, (t.k + 1) * S, this.dpr);
    if (!drew) {
      // Nothing here: give the memory back.
      this.release(t);
    }
  }

  private acquire(k: number): HTMLCanvasElement | null {
    const S = TileSet.SIZE;
    const h = Math.min(S, this.contentH - k * S);
    if (h <= 0 || !this.W) return null;
    const c = this.pool.pop() ?? document.createElement("canvas");
    const pw = Math.max(1, Math.round(this.W * this.dpr));
    const ph = Math.max(1, Math.round(h * this.dpr));
    if (c.width !== pw) c.width = pw;
    if (c.height !== ph) c.height = ph;
    else c.getContext("2d")?.clearRect(0, 0, pw, ph);
    c.style.width = this.W + "px";
    c.style.height = h + "px";
    c.style.top = k * S + "px";
    this.el.append(c);
    return c;
  }

  private release(t: Tile) {
    const c = t.canvas;
    if (!c) return;
    t.canvas = null;
    c.remove();
    if (this.pool.length < 4) this.pool.push(c);
    else {
      c.width = c.height = 1;
    }
  }

  destroy() {
    for (const t of this.tiles.values()) this.release(t);
    this.tiles.clear();
    for (const c of this.pool) c.width = c.height = 1;
    this.pool = [];
    this.el.remove();
  }
}
