// Ink document model: strokes, text boxes and shapes stored next to a note as "<note>.ink.json".
// Coordinates are in reference pixels of the note's content box (.md-body) at `width`.
// Each item may be anchored to a rendered block so it follows edits and reflow (see anchor.ts).
//
// Format history (all versions stay readable; every version only *adds* optional fields, so older
// apps still read newer files and keep the fields they do not know about):
//   v1  points [x, y, pressure, t]
//   v2  points may carry a 5th value (pen tilt 0..1); texts may carry `em` (size relative to the
//       note's body font) and `md` (render as markdown).
//   v3  anchors carry a content fingerprint `b` of their block ({t, h, s, n}) and `o: 1` when the
//       block was not found at the last save (orphaned). Highlighter strokes carry `hl`: the text
//       they cover ({s, e, q, x, y, w, n}). On save, coordinates are rebased to the current layout,
//       so `line`/`top` stay right for v2 readers. Spec: src-tauri/seed/CONVENTIONS.md.
//       Optional `page: {width, background, spacing, fixed}`: the fixed page layout (see page.ts).
//       Older readers ignore it; with it, coordinates are page px of a text column `page.width` wide.

import type { BlockRef, HlRange } from "./anchor.ts";
import { pageMatters, parsePage, type PageSettings } from "./page.ts";
import { SampleBuf, SvgSink, chiselOutline, computeSamples, roundOutline, type InkStyle, type PathSink } from "./freehand.ts";

export const INK_VERSION = 3;

export type Tool = "pen" | "highlighter" | "marker";
export type Pt = [number, number, number, number, number?]; // x, y, pressure, t (ms since stroke start), tilt

export interface Anchor {
  line: number; // data-source-line of the block the item was drawn on
  top: number; // that block's top (reference px) when drawn / last saved
  b?: BlockRef; // v3: content fingerprint of that block
  o?: 1; // v3: the block was not found at the last save (orphaned ink)
}

export interface Stroke {
  id: string;
  tool: Tool;
  color: string; // "auto" follows the theme's text color
  size: number;
  points: Pt[];
  sim?: boolean; // pressure was simulated (mouse / finger)
  anchor?: Anchor;
  hl?: HlRange; // v3, highlighter only: the text it covers
}

export interface InkText {
  id: string;
  x: number;
  y: number;
  w: number;
  text: string;
  color: string;
  size: number; // font size in reference px (fallback for v1 readers)
  em?: number; // font size relative to the note's body text (v2; wins over size)
  md?: boolean; // render the text as markdown like the note body (v2)
  font: "ui" | "serif" | "mono" | "hand";
  anchor?: Anchor;
}

export type ShapeKind = "line" | "arrow" | "rect" | "ellipse";
export interface Shape {
  id: string;
  kind: ShapeKind;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color: string;
  size: number;
  anchor?: Anchor;
}

export interface InkDoc {
  [extra: string]: unknown; // fields from newer versions are carried through untouched
  v: number;
  width: number;
  strokes: Stroke[];
  texts: InkText[];
  shapes: Shape[];
  page?: PageSettings; // fixed page layout + background (optional)
}

export type Item = Stroke | InkText | Shape;

export const emptyDoc = (): InkDoc => ({ v: INK_VERSION, width: 0, strokes: [], texts: [], shapes: [] });

export function inkPathFor(notePath: string): string {
  return notePath.replace(/\.md$/i, "") + ".ink.json";
}

const num = (v: unknown, d = 0) => (typeof v === "number" && Number.isFinite(v) ? v : d);

function migratePoint(p: unknown): Pt | null {
  if (!Array.isArray(p) || p.length < 2) return null;
  const x = num(p[0], NaN);
  const y = num(p[1], NaN);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const out: Pt = [x, y, num(p[2], 0.5), num(p[3], 0)];
  if (p.length > 4 && typeof p[4] === "number") out[4] = p[4];
  return out;
}

function migrateAnchor(a: unknown): Anchor | undefined {
  if (!a || typeof a !== "object") return undefined;
  const o = a as Record<string, unknown>;
  const out: Anchor = { ...(o as object), line: num(o.line, -1), top: num(o.top) } as Anchor;
  const b = o.b as Record<string, unknown> | undefined;
  if (b && typeof b === "object" && typeof b.h === "string") out.b = { ...(b as object), t: String(b.t ?? ""), h: b.h, s: String(b.s ?? ""), n: num(b.n) } as BlockRef;
  else delete out.b;
  return out;
}

function migrateHl(h: unknown): HlRange | undefined {
  if (!h || typeof h !== "object") return undefined;
  const o = h as Record<string, unknown>;
  if (typeof o.q !== "string" || !o.q) return undefined;
  return { ...(o as object), s: num(o.s), e: num(o.e), q: o.q, x: num(o.x), y: num(o.y), w: num(o.w), n: Math.max(1, num(o.n, 1)) } as HlRange;
}

/** Parse any version of the sidecar (v1..v3); unknown or broken entries are dropped, unknown fields kept. */
export function parseDoc(json: string): InkDoc {
  try {
    const d = JSON.parse(json);
    if (!d || typeof d !== "object") return emptyDoc();
    const strokes: Stroke[] = [];
    if (Array.isArray(d.strokes))
      for (const s of d.strokes) {
        if (!s || !Array.isArray(s.points)) continue;
        const points = (s.points as unknown[]).map(migratePoint).filter((p): p is Pt => !!p);
        if (!points.length) continue;
        const tool: Tool = s.tool === "highlighter" || s.tool === "marker" ? s.tool : "pen";
        const st: Stroke = { ...s, id: String(s.id ?? uid()), tool, color: String(s.color ?? "auto"), size: num(s.size, 2.8), points, anchor: migrateAnchor(s.anchor) };
        if (!st.anchor) delete st.anchor;
        const hl = tool === "highlighter" ? migrateHl(s.hl) : undefined;
        if (hl) st.hl = hl;
        else delete st.hl;
        strokes.push(st);
      }
    const texts: InkText[] = Array.isArray(d.texts)
      ? d.texts
          .filter((t: InkText) => t && typeof t.text === "string")
          .map((t: InkText) => withAnchor({ ...t, id: String(t.id ?? uid()), x: num(t.x), y: num(t.y), w: num(t.w, 160), size: num(t.size, 17), font: t.font ?? "ui", color: t.color ?? "auto" }))
      : [];
    const shapes: Shape[] = Array.isArray(d.shapes)
      ? d.shapes
          .filter((s: Shape) => s && typeof s.kind === "string")
          .map((s: Shape) => withAnchor({ ...s, id: String(s.id ?? uid()), x1: num(s.x1), y1: num(s.y1), x2: num(s.x2), y2: num(s.y2), size: num(s.size, 2.8), color: s.color ?? "auto" }))
      : [];
    // Unknown top-level fields from newer versions are kept.
    const { v: _v, width: _w, strokes: _s, texts: _t, shapes: _sh, page: _p, ...extra } = d;
    const out: InkDoc = { ...extra, v: INK_VERSION, width: num(d.width), strokes, texts, shapes };
    const page = parsePage(d.page);
    if (page) out.page = page;
    return out;
  } catch {
    return emptyDoc();
  }
}

function withAnchor<T extends { anchor?: Anchor }>(it: T): T {
  const a = migrateAnchor(it.anchor);
  if (a) it.anchor = a;
  else delete it.anchor;
  return it;
}

export function isEmpty(d: InkDoc) {
  return !d.strokes.length && !d.texts.length && !d.shapes.length;
}

/** Does the note need its sidecar? (ink, or page settings such as a background on a blank page) */
export function needsSidecar(d: InkDoc) {
  return !isEmpty(d) || pageMatters(d.page);
}

/**
 * Where an item sits in the current layout, for saving: the offset from its stored coordinates
 * and its block's current anchor. `null` = keep the item as stored (layout unknown).
 */
export interface Rebase {
  dx: number;
  dy: number;
  anchor?: Anchor; // the new anchor (omitted: keep the stored one)
  hl?: HlRange | null; // the new highlight range (null: drop it)
}

export function serialize(d: InkDoc, rebase?: (it: Item) => Rebase | null): string {
  const r = (n: number) => Math.round(n * 100) / 100;
  const rb = (it: Item) => rebase?.(it) ?? null;
  const anchorOf = (it: Item, b: Rebase | null) => (b && b.anchor !== undefined ? b.anchor : it.anchor);
  return JSON.stringify({
    ...d,
    v: INK_VERSION,
    width: r(d.width),
    strokes: d.strokes.map((s) => {
      const b = rb(s);
      const dx = b?.dx ?? 0;
      const dy = b?.dy ?? 0;
      const out: Stroke = {
        ...s,
        anchor: anchorOf(s, b),
        points: s.points.map((p) => {
          const x = r(p[0] + dx);
          const y = r(p[1] + dy);
          return (p.length > 4 && p[4] ? [x, y, r(p[2]), Math.round(p[3]), r(p[4]!)] : [x, y, r(p[2]), Math.round(p[3])]) as Pt;
        }),
      };
      const hl = b && b.hl !== undefined ? b.hl : s.hl;
      if (hl) out.hl = { ...hl, x: r(hl.x + (b && b.hl === undefined ? dx : 0)), y: r(hl.y + (b && b.hl === undefined ? dy : 0)), w: r(hl.w) };
      else delete out.hl;
      if (!out.anchor) delete out.anchor;
      return out;
    }),
    texts: d.texts.map((t) => {
      const b = rb(t);
      const out = b ? { ...t, x: r(t.x + b.dx), y: r(t.y + b.dy), anchor: anchorOf(t, b) } : t;
      if (!out.anchor) delete out.anchor;
      return out;
    }),
    shapes: d.shapes.map((sp) => {
      const b = rb(sp);
      const out = b ? { ...sp, x1: r(sp.x1 + b.dx), y1: r(sp.y1 + b.dy), x2: r(sp.x2 + b.dx), y2: r(sp.y2 + b.dy), anchor: anchorOf(sp, b) } : sp;
      if (!out.anchor) delete out.anchor;
      return out;
    }),
  });
}

let seq = 0;
export const uid = () => Date.now().toString(36) + (seq++).toString(36) + Math.random().toString(36).slice(2, 6);

// ---------- tool presets (screen px at the time of drawing) ----------
export const SIZES: Record<string, number[]> = {
  pen: [1.5, 2.4, 3.8],
  marker: [4, 7, 11],
  highlighter: [14, 20, 28],
  eraser: [8, 16, 30],
  text: [0.85, 1, 1.4], // multiples of the note's body font size
  shape: [1.6, 2.8, 4.6],
};

export const PALETTE = ["auto", "#FF6A3D", "#E5484D", "#F5B83D", "#4CC38A", "#5BA4F5", "#E879A6", "#7DD3C0"];

/** Nib model per tool. Light smoothing only: the stroke must sit under the pen tip. */
export function styleFor(s: Stroke): InkStyle {
  switch (s.tool) {
    case "highlighter":
      return { size: s.size, thinning: 0, smoothing: 2, taperStart: 0, taperEnd: 0, simulatePressure: false, tip: "chisel" };
    case "marker":
      return { size: s.size, thinning: 0.14, smoothing: 1, taperStart: 0, taperEnd: 0, simulatePressure: !!s.sim, tip: "round", tiltWiden: 0.5 };
    default:
      return {
        size: s.size,
        thinning: s.sim ? 0.55 : 0.5,
        smoothing: 1,
        taperStart: s.sim ? s.size * 2.5 : s.size * 0.7,
        taperEnd: s.sim ? s.size * 4 : s.size * 0.7,
        simulatePressure: !!s.sim,
        tip: "round",
      };
  }
}

/** Write a stroke's outline into any path sink (Path2D, canvas context, SVG). */
export function outlineStroke(s: Stroke, sink: PathSink, scale = 1, last = true) {
  const buf = computeSamples(s.points, s.points.length, styleFor(s), last, scale, SHARED);
  if (s.tool === "highlighter") chiselOutline(buf, 0, buf.n - 1, sink);
  else roundOutline(buf, 0, buf.n - 1, sink);
}
const SHARED = new SampleBuf();

// ---------- geometry caches ----------
export interface BBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

const pathCache = new WeakMap<object, Path2D>();
const boxCache = new WeakMap<object, BBox>();

export function strokePath(s: Stroke): Path2D {
  let p = pathCache.get(s);
  if (!p) {
    p = new Path2D();
    outlineStroke(s, p, 1.5);
    pathCache.set(s, p);
  }
  return p;
}

export function strokeSvg(s: Stroke): string {
  const sink = new SvgSink();
  outlineStroke(s, sink, 1);
  return sink.d;
}

export function shapePath(sh: Shape): Path2D {
  let p = pathCache.get(sh);
  if (p) return p;
  p = new Path2D();
  const { x1, y1, x2, y2 } = sh;
  if (sh.kind === "rect") {
    p.rect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
  } else if (sh.kind === "ellipse") {
    p.ellipse((x1 + x2) / 2, (y1 + y2) / 2, Math.abs(x2 - x1) / 2 || 0.5, Math.abs(y2 - y1) / 2 || 0.5, 0, 0, Math.PI * 2);
  } else {
    p.moveTo(x1, y1);
    p.lineTo(x2, y2);
    if (sh.kind === "arrow") {
      const a = Math.atan2(y2 - y1, x2 - x1);
      const L = Math.max(10, sh.size * 4.5);
      p.moveTo(x2 - L * Math.cos(a - 0.45), y2 - L * Math.sin(a - 0.45));
      p.lineTo(x2, y2);
      p.lineTo(x2 - L * Math.cos(a + 0.45), y2 - L * Math.sin(a + 0.45));
    }
  }
  pathCache.set(sh, p);
  return p;
}

export function shapeSvg(sh: Shape): string {
  const { x1, y1, x2, y2 } = sh;
  if (sh.kind === "rect") return `<rect x="${Math.min(x1, x2)}" y="${Math.min(y1, y2)}" width="${Math.abs(x2 - x1)}" height="${Math.abs(y2 - y1)}"/>`;
  if (sh.kind === "ellipse") return `<ellipse cx="${(x1 + x2) / 2}" cy="${(y1 + y2) / 2}" rx="${Math.abs(x2 - x1) / 2}" ry="${Math.abs(y2 - y1) / 2}"/>`;
  let d = `M${x1} ${y1}L${x2} ${y2}`;
  if (sh.kind === "arrow") {
    const a = Math.atan2(y2 - y1, x2 - x1);
    const L = Math.max(10, sh.size * 4.5);
    d += `M${x2 - L * Math.cos(a - 0.45)} ${y2 - L * Math.sin(a - 0.45)}L${x2} ${y2}L${x2 - L * Math.cos(a + 0.45)} ${y2 - L * Math.sin(a + 0.45)}`;
  }
  return `<path d="${d}"/>`;
}

/** Bounding box in reference coords (without anchor shift). */
export function bbox(it: Item): BBox {
  let b = boxCache.get(it);
  if (b) return b;
  if ("points" in it) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of it.points) {
      if (p[0] < x0) x0 = p[0];
      if (p[1] < y0) y0 = p[1];
      if (p[0] > x1) x1 = p[0];
      if (p[1] > y1) y1 = p[1];
    }
    const r = it.size;
    b = { x: x0 - r, y: y0 - r, w: x1 - x0 + 2 * r, h: y1 - y0 + 2 * r };
  } else if ("kind" in it) {
    const r = it.size * 5;
    b = { x: Math.min(it.x1, it.x2) - r, y: Math.min(it.y1, it.y2) - r, w: Math.abs(it.x2 - it.x1) + 2 * r, h: Math.abs(it.y2 - it.y1) + 2 * r };
  } else {
    const lines = Math.max(1, it.text.split("\n").length);
    b = { x: it.x, y: it.y, w: it.w, h: lines * it.size * 1.4 + 8 };
  }
  boxCache.set(it, b);
  return b;
}

export function invalidate(it: Item) {
  pathCache.delete(it);
  boxCache.delete(it);
}

function distSeg(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/** Does a circle (x, y, r) in reference coords touch the item (already shifted into the same space)? */
export function hits(it: Item, x: number, y: number, r: number): boolean {
  const b = bbox(it);
  if (x < b.x - r || x > b.x + b.w + r || y < b.y - r || y > b.y + b.h + r) return false;
  if ("points" in it) {
    const pts = it.points;
    const tol = r + it.size / 2;
    if (pts.length === 1) return Math.hypot(pts[0][0] - x, pts[0][1] - y) <= tol;
    for (let i = 1; i < pts.length; i++) if (distSeg(x, y, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]) <= tol) return true;
    return false;
  }
  if ("kind" in it) {
    const tol = r + it.size;
    const { x1, y1, x2, y2 } = it;
    if (it.kind === "line" || it.kind === "arrow") return distSeg(x, y, x1, y1, x2, y2) <= tol;
    if (it.kind === "rect") {
      const [l, t, rr, bb] = [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)];
      return (
        distSeg(x, y, l, t, rr, t) <= tol || distSeg(x, y, rr, t, rr, bb) <= tol || distSeg(x, y, rr, bb, l, bb) <= tol || distSeg(x, y, l, bb, l, t) <= tol
      );
    }
    const cx = (x1 + x2) / 2, cy = (y1 + y2) / 2, rx = Math.abs(x2 - x1) / 2 || 1, ry = Math.abs(y2 - y1) / 2 || 1;
    const v = Math.hypot((x - cx) / rx, (y - cy) / ry);
    return Math.abs(v - 1) * Math.min(rx, ry) <= tol;
  }
  return true; // text: bbox hit is enough
}

/**
 * Precise ("pixel") erase: cut the part of a stroke's centre line that lies inside the eraser circle
 * (padded by the stroke's half width). Segments are clipped exactly against the circle, so a fast
 * stroke with sparse samples still gets a clean cut. Returns the surviving pieces, or null if untouched.
 */
export function eraseFrom(s: Stroke, x: number, y: number, r: number): Stroke[] | null {
  const tol = r + s.size / 2;
  const tol2 = tol * tol;
  const pts = s.points;
  const inside = (p: Pt) => (p[0] - x) * (p[0] - x) + (p[1] - y) * (p[1] - y) <= tol2;
  const lerp = (a: Pt, b: Pt, t: number): Pt => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t, a[3] + (b[3] - a[3]) * t, a[4]];
  let touched = false;
  const pieces: Pt[][] = [];
  let cur: Pt[] = [];
  if (!inside(pts[0])) cur.push(pts[0]);
  else touched = true;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    // Solve |a + t(b-a) - c|^2 = tol^2 for t in [0, 1].
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const fx = a[0] - x;
    const fy = a[1] - y;
    const A = dx * dx + dy * dy;
    const B = 2 * (fx * dx + fy * dy);
    const C = fx * fx + fy * fy - tol2;
    let t0 = 2;
    let t1 = -1;
    if (A > 1e-12) {
      const disc = B * B - 4 * A * C;
      if (disc > 0) {
        const sq = Math.sqrt(disc);
        t0 = (-B - sq) / (2 * A);
        t1 = (-B + sq) / (2 * A);
      }
    }
    const crosses = t1 >= 0 && t0 <= 1;
    if (!crosses) {
      if (!inside(b)) cur.push(b);
      continue;
    }
    touched = true;
    if (t0 > 0) cur.push(lerp(a, b, t0));
    if (cur.length) pieces.push(cur);
    cur = [];
    if (t1 < 1) {
      cur.push(lerp(a, b, t1));
      cur.push(b);
    }
  }
  if (cur.length) pieces.push(cur);
  if (!touched) return null;
  return pieces
    .filter((pp) => pp.length > 1 && Math.hypot(pp[pp.length - 1][0] - pp[0][0], pp[pp.length - 1][1] - pp[0][1]) > s.size * 0.25)
    .map((pp) => ({ ...s, id: uid(), points: pp }));
}

export function pointInPoly(x: number, y: number, poly: number[][]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// ---------- shape recognition (hold at the end of a stroke) ----------
export function recognize(points: Pt[]): { kind: ShapeKind; x1: number; y1: number; x2: number; y2: number } | null {
  if (points.length < 4) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, len = 0;
  for (let i = 0; i < points.length; i++) {
    const [x, y] = points[i];
    x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
    if (i) len += Math.hypot(x - points[i - 1][0], y - points[i - 1][1]);
  }
  const diag = Math.hypot(x1 - x0, y1 - y0);
  if (diag < 12) return null;
  const a = points[0];
  const b = points[points.length - 1];
  const chord = Math.hypot(b[0] - a[0], b[1] - a[1]);
  // Nearly straight: a line.
  if (chord > 0.9 * len) return { kind: "line", x1: a[0], y1: a[1], x2: b[0], y2: b[1] };
  const closed = chord < 0.22 * diag;
  if (!closed) return null;
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, rx = (x1 - x0) / 2 || 1, ry = (y1 - y0) / 2 || 1;
  let ellErr = 0, rectErr = 0;
  for (const [x, y] of points) {
    ellErr += Math.abs(Math.hypot((x - cx) / rx, (y - cy) / ry) - 1);
    const d = Math.min(Math.abs(x - x0), Math.abs(x - x1), Math.abs(y - y0), Math.abs(y - y1));
    rectErr += d / Math.min(rx, ry);
  }
  ellErr /= points.length;
  rectErr /= points.length;
  return { kind: rectErr < ellErr * 0.9 ? "rect" : "ellipse", x1: x0, y1: y0, x2: x1, y2: y1 };
}
