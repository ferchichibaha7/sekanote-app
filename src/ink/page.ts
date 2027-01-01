// Fixed page geometry ("paper mode") for notes with ink, plus page backgrounds.
//
// A note with handwriting is laid out at a fixed reference width (`page.width` CSS px of text
// column, PAGE_W for new notes) and the whole page — text, ink and background — is scaled
// uniformly to fit the pane, like a PDF page in GoodNotes. Text then wraps identically on a phone,
// a tablet in either orientation and a desktop window, and ink coordinates (page px, relative to
// the text column) map 1:1 to the same words everywhere. Rotating the tablet only rescales.
//
// Pure functions only (no DOM), so they run under node's test runner.

/** Reference width of the text column for new pages (CSS px at scale 1). */
export const PAGE_W = 820;
/** Side margin of the sheet (page px); part of the scaled page. */
export const PAGE_PAD = 32;
/** Legacy ink widths outside this range are clamped when used as the page width. */
export const PAGE_W_MIN = 320;
export const PAGE_W_MAX = 1400;
/** Panes narrower than this (phones) fit the text column with a thinner visible margin. */
export const NARROW_PANE = 600;
const PAD_FIT_NARROW = 12;

export type PageBg = "none" | "lines" | "grid" | "dots" | "margin";
export const PAGE_BGS: PageBg[] = ["none", "lines", "grid", "dots", "margin"];
export const BG_LABEL: Record<PageBg, string> = { none: "Blank", lines: "Ruled", grid: "Grid", dots: "Dots", margin: "Ruled + margin" };
/** Line / grid / dot spacing choices (page px). */
export const SPACINGS = { s: 24, m: 32, l: 44 } as const;
export type SpacingKey = keyof typeof SPACINGS;
export const SPACING_LABEL: Record<SpacingKey, string> = { s: "Small", m: "Medium", l: "Large" };

/** `page` in the .ink.json (all fields optional; unknown fields are kept). */
export interface PageSettings {
  [extra: string]: unknown;
  width?: number; // reference width of the text column (page px)
  background?: PageBg;
  spacing?: number; // page px between lines / grid cells / dots
  fixed?: boolean; // false: this note opted out of the fixed page layout
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));

/** Normalize a parsed `page` object (anything else → undefined). */
export function parsePage(p: unknown): PageSettings | undefined {
  if (!p || typeof p !== "object" || Array.isArray(p)) return undefined;
  const o = { ...(p as Record<string, unknown>) } as PageSettings;
  if (!isNum(o.width) || o.width <= 0) delete o.width;
  if (!PAGE_BGS.includes(o.background as PageBg)) delete o.background;
  if (!isNum(o.spacing) || o.spacing < 8 || o.spacing > 200) delete o.spacing;
  if (typeof o.fixed !== "boolean") delete o.fixed;
  return o;
}

/** True when the page settings are worth a sidecar of their own (a note without ink). */
export function pageMatters(p: PageSettings | undefined): boolean {
  return !!p && ((!!p.background && p.background !== "none") || p.fixed === false);
}

/** Is the fixed page layout on? Default: on for notes with ink (or a background), and while drawing. */
export function pageModeOn(o: { hasInk: boolean; drawing: boolean; page?: PageSettings }): boolean {
  if (o.page?.fixed === false) return false;
  return o.hasInk || o.drawing || o.page?.fixed === true || (!!o.page?.background && o.page.background !== "none");
}

/**
 * Width of the text column for a note: its stored page width, else (older ink drawn in a
 * reflowing layout) the width the ink was drawn at, so the text wraps as it did then; else PAGE_W.
 */
export function pageWidthFor(page: PageSettings | undefined, inkWidth: number, hasInk: boolean): number {
  if (page && isNum(page.width) && page.width > 0) return Math.round(clamp(page.width, PAGE_W_MIN, PAGE_W_MAX));
  if (hasInk && inkWidth > 0) return Math.round(clamp(inkWidth, PAGE_W_MIN, PAGE_W_MAX));
  return PAGE_W;
}

export interface PageFit {
  k: number; // CSS px on screen per page px
  outer: number; // sheet width in page px (text column + both margins)
  left: number; // sheet's left edge in the pane (screen px; negative clips part of the margins)
  hscroll: boolean; // zoomed past the pane: scroll sideways
}

/**
 * Scale for a page of text width `pageW` in a pane `paneW` px wide at user zoom `zoom`.
 * At zoom 1 the text column fits the pane (never shown wider than max(pageW, PAGE_W) screen px),
 * keeping the sheet's margins when there is room.
 */
export function fitPage(paneW: number, pageW: number, zoom = 1): PageFit {
  const outer = pageW + 2 * PAGE_PAD;
  const padFit = paneW < NARROW_PANE ? PAD_FIT_NARROW : PAGE_PAD;
  const want = pageW + 2 * padFit; // page px that must be visible at zoom 1
  const cap = Math.max(pageW, PAGE_W) + 2 * padFit; // don't blow a narrow legacy page up past PAGE_W
  const k0 = Math.min(Math.max(1, paneW), cap) / want;
  const k = k0 * (zoom > 0 ? zoom : 1);
  const w = outer * k;
  if (want * k <= paneW + 0.5) return { k, outer, left: (paneW - w) / 2, hscroll: false };
  return { k, outer, left: 0, hscroll: true };
}

/** Screen (client) point → page px relative to the text column, given its on-screen rect. */
export function clientToPage(cx: number, cy: number, body: { left: number; top: number }, k: number): [number, number] {
  return [(cx - body.left) / k, (cy - body.top) / k];
}

/** Page px relative to the text column → screen (client) point. */
export function pageToClient(x: number, y: number, body: { left: number; top: number }, k: number): [number, number] {
  return [body.left + x * k, body.top + y * k];
}

/**
 * Scroll offset that keeps the page point under a screen position fixed when the scale changes
 * from k0 to k1 (pinch-zoom focus, rotation). `at` = that position in the pane's viewport,
 * `origin0/1` = where the scaled page starts in the pane's content before / after.
 */
export function rescaleScroll(scroll: number, at: number, origin0: number, origin1: number, k0: number, k1: number): number {
  const pagePt = (scroll + at - origin0) / k0;
  return pagePt * k1 + origin1 - at;
}

export interface BgCss {
  image: string;
  size: string;
  position: string;
  repeat: string;
}

/**
 * CSS background layers for a page background (drawn once by the compositor, scaled with the
 * page). `sp` spacing and `lw` line width in page px; `padX` = x of the text column's left edge
 * inside the painted box, so grid columns and dots line up with the text edge. Colours come from
 * theme variables (--ink-rule, --ink-dot, --ink-margin in ink.css), so a theme switch needs no
 * recompute.
 */
export function backgroundCss(kind: PageBg, sp: number, lw = 1, padX = 0): BgCss | null {
  const L = `var(--ink-rule)`;
  const px = (n: number) => `${Math.round(n * 1000) / 1000}px`;
  const hLine = `linear-gradient(to bottom, transparent ${px(sp - lw)}, ${L} ${px(sp - lw)}, ${L} ${px(sp)})`;
  const vLine = `linear-gradient(to right, transparent ${px(sp - lw)}, ${L} ${px(sp - lw)}, ${L} ${px(sp)})`;
  const ox = ((padX % sp) + sp) % sp;
  switch (kind) {
    case "lines":
      return { image: hLine, size: `100% ${px(sp)}`, position: `0 0`, repeat: "repeat-y" };
    case "grid":
      return { image: `${hLine}, ${vLine}`, size: `${px(sp)} ${px(sp)}, ${px(sp)} ${px(sp)}`, position: `0 0, ${px(ox + lw)} 0`, repeat: "repeat, repeat" };
    case "dots": {
      const r = Math.max(1.1, lw * 1.25);
      const dot = `radial-gradient(circle at ${px(sp / 2)} ${px(sp / 2)}, var(--ink-dot) ${px(r)}, transparent ${px(r + 0.6)})`;
      // Dots sit on the grid intersections: offset so one lands on the text column's left edge.
      return { image: dot, size: `${px(sp)} ${px(sp)}`, position: `${px(ox - sp / 2)} ${px(-sp / 2)}`, repeat: "repeat" };
    }
    case "margin": {
      const mx = Math.max(2, padX - 10);
      const m = `linear-gradient(to right, transparent ${px(mx)}, var(--ink-margin) ${px(mx)}, var(--ink-margin) ${px(mx + Math.max(1, lw * 1.2))}, transparent ${px(mx + Math.max(1, lw * 1.2))})`;
      return { image: `${m}, ${hLine}`, size: `100% 100%, 100% ${px(sp)}`, position: `0 0, 0 0`, repeat: "no-repeat, repeat-y" };
    }
    default:
      return null;
  }
}
