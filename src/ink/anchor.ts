// Content anchoring for ink: which rendered block an item belongs to, found again after the note
// is edited (here or by an AI over MCP), re-wrapped by a zoom/width change, or synced.
//
// A block is identified by a fingerprint: its type (tag), a hash of its whitespace-normalized
// text, a short snippet of that text and its ordinal among blocks with the same type + hash.
// Resolution order:
//   exact   type + hash + ordinal
//   moved   type + hash, any ordinal (nearest to the old source line)
//   fuzzy   snippet similarity (the block's text was edited)
//   line    v2 items without a fingerprint: the block at (or nearest to) the old source line
//   orphan  fingerprint found nowhere: the block was deleted. Shown dimmed at its last position.
//   free    no anchor at all: absolute position in the note.
//
// Pure functions only (no DOM), so they run under node's test runner.

export interface BlockRef {
  t: string; // block type: tag name, plus the first class for <div>s ("div.mm-mermaid")
  h: string; // FNV-1a hash (8 hex) of the normalized text
  s: string; // first SNIPPET chars of the normalized text
  n: number; // ordinal among blocks with the same t + h (0 = first)
  e?: string; // last TAIL chars of the normalized text (when longer than the snippet)
}

export interface BlockInfo {
  line: number; // data-source-line (0-based markdown line)
  top: number; // reference px, relative to the note body
  bottom: number;
  type: string;
  text: string; // normalized text
  hash: string;
  ord: number;
}

export type How = "exact" | "moved" | "fuzzy" | "line" | "orphan" | "free";
export interface Resolution {
  i: number; // index into blocks, -1 when unresolved
  how: How;
}

export const SNIPPET = 64;
export const TAIL = 32;
const FUZZY_MIN = 0.6;
const LINE_SLACK = 5;

export function normText(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

/** 32-bit FNV-1a over UTF-16 code units, as 8 hex digits (same in the Rust MCP server). */
export function hashText(norm: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < norm.length; i++) {
    h ^= norm.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

export const snippetOf = (norm: string) => norm.slice(0, SNIPPET);

/** Fill in `ord` for a list of blocks (in document order). */
export function assignOrdinals(blocks: BlockInfo[]): BlockInfo[] {
  const seen = new Map<string, number>();
  for (const b of blocks) {
    const k = b.type + "\u0000" + b.hash;
    const n = seen.get(k) ?? 0;
    b.ord = n;
    seen.set(k, n + 1);
  }
  return blocks;
}

export function makeBlock(line: number, top: number, bottom: number, type: string, rawText: string): BlockInfo {
  const text = normText(rawText);
  return { line, top, bottom, type, text, hash: hashText(text), ord: 0 };
}

export function blockRef(b: BlockInfo): BlockRef {
  const r: BlockRef = { t: b.type, h: b.hash, s: snippetOf(b.text), n: b.ord };
  if (b.text.length > SNIPPET) r.e = b.text.slice(-TAIL);
  return r;
}

function bigrams(s: string): Map<string, number> {
  const m = new Map<string, number>();
  const t = s.toLowerCase();
  for (let i = 0; i < t.length - 1; i++) {
    const g = t.slice(i, i + 2);
    m.set(g, (m.get(g) ?? 0) + 1);
  }
  return m;
}

/** Sørensen–Dice similarity over character bigrams, 0..1. */
export function similarity(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const A = bigrams(a);
  const B = bigrams(b);
  let inter = 0;
  for (const [g, n] of A) inter += Math.min(n, B.get(g) ?? 0);
  return (2 * inter) / (a.length - 1 + b.length - 1);
}

const words = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** Share of the snippet's words found in `text` (the snippet's last word may be cut off). */
export function wordOverlap(snip: string, text: string, cut: boolean): number {
  const w = words(snip);
  if (cut && w.length > 1) w.pop();
  if (w.length < 4) return 0;
  const have = new Set(words(text));
  return w.filter((x) => have.has(x)).length / w.length;
}

/** How well a block matches a fingerprint whose hash no longer matches (0..1). */
export function matchScore(f: BlockRef, b: BlockInfo): number {
  const snip = f.s ?? "";
  if (snip.length >= 8 && b.text.includes(snip)) return 1;
  let sc = Math.max(similarity(snip, snippetOf(b.text)), wordOverlap(snip, b.text.slice(0, SNIPPET * 3), snip.length >= SNIPPET) * 0.95);
  if (f.e) {
    if (f.e.length >= 8 && b.text.endsWith(f.e)) sc = Math.max(sc, 0.9);
    else sc = Math.max(sc, similarity(f.e, b.text.slice(-TAIL)) * 0.9);
  }
  return sc;
}

/** Lookup tables for one layout pass (build once, resolve many items). */
export class BlockIndex {
  readonly byKey = new Map<string, number>();
  readonly byHash = new Map<string, number[]>();
  readonly byLine = new Map<number, number>();
  readonly blocks: BlockInfo[];
  constructor(blocks: BlockInfo[]) {
    this.blocks = blocks;
    blocks.forEach((b, i) => {
      const th = b.type + "\u0000" + b.hash;
      this.byKey.set(th + "\u0000" + b.ord, i);
      const l = this.byHash.get(th);
      if (l) l.push(i);
      else this.byHash.set(th, [i]);
      if (!this.byLine.has(b.line)) this.byLine.set(b.line, i);
    });
  }
}

const nearestTo = (blocks: BlockInfo[], cands: number[], line: number) =>
  cands.reduce((best, i) => (Math.abs(blocks[i].line - line) < Math.abs(blocks[best].line - line) ? i : best), cands[0]);

export interface AnchorLike {
  line: number;
  top: number;
  b?: BlockRef;
}

export function resolveAnchor(a: AnchorLike | undefined, ix: BlockIndex): Resolution {
  if (!a) return { i: -1, how: "free" };
  const blocks = ix.blocks;
  if (!blocks.length) return { i: -1, how: "free" };
  const f = a.b;
  if (f && typeof f.h === "string") {
    const th = f.t + "\u0000" + f.h;
    const exact = ix.byKey.get(th + "\u0000" + (f.n ?? 0));
    if (exact != null) return { i: exact, how: "exact" };
    const same = ix.byHash.get(th);
    if (same?.length) return { i: nearestTo(blocks, same, a.line), how: "moved" };
    // The text changed: best snippet match (same type preferred, then nearest line).
    let best = -1;
    let bestScore = 0;
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      let sc = matchScore(f, b);
      if (b.type !== f.t) sc -= 0.15;
      if (sc < FUZZY_MIN) continue;
      if (sc > bestScore + 1e-9 || (Math.abs(sc - bestScore) <= 1e-9 && best >= 0 && Math.abs(b.line - a.line) < Math.abs(blocks[best].line - a.line))) {
        best = i;
        bestScore = sc;
      }
    }
    if (best >= 0) return { i: best, how: "fuzzy" };
    return { i: -1, how: "orphan" };
  }
  // v2 anchor: source line only.
  const at = ix.byLine.get(a.line);
  if (at != null) return { i: at, how: "line" };
  let best = -1;
  for (let i = 0; i < blocks.length; i++) {
    const d = Math.abs(blocks[i].line - a.line);
    if (d <= LINE_SLACK && (best < 0 || d < Math.abs(blocks[best].line - a.line))) best = i;
  }
  return best >= 0 ? { i: best, how: "line" } : { i: -1, how: "free" };
}

/** Vertical shift (reference px) that puts an item drawn on `a` onto its resolved block. */
export function shiftFor(a: AnchorLike | undefined, r: Resolution, blocks: BlockInfo[]): number {
  if (!a || r.i < 0) return 0;
  return blocks[r.i].top - a.top;
}

// ---------- highlighted text ----------

/** Text covered by a highlighter stroke, stored on the stroke (v3). Coordinates are reference px. */
export interface HlRange {
  s: number; // start offset in the block's raw textContent
  e: number; // end offset (exclusive)
  q: string; // the quoted text
  x: number; // left of the first line box of the quote when it was last placed
  y: number; // top of that line box
  w: number; // summed width of the quote's line boxes
  n: number; // number of lines the quote spanned
}

/** Find a quote in the (possibly edited) block text, preferring the stored offsets. */
export function locateQuote(text: string, s: number, e: number, q: string): [number, number] | null {
  if (!q) return null;
  if (text.slice(s, e) === q) return [s, e];
  let best = -1;
  for (let i = text.indexOf(q); i >= 0; i = text.indexOf(q, i + 1)) if (best < 0 || Math.abs(i - s) < Math.abs(best - s)) best = i;
  if (best >= 0) return [best, best + q.length];
  // Whitespace may have changed (re-indented list, soft breaks): match on normalized text.
  const nq = normText(q);
  if (!nq) return null;
  const map: number[] = [];
  let nt = "";
  let prevSpace = true;
  for (let i = 0; i < text.length; i++) {
    const sp = /\s/.test(text[i]);
    if (sp && prevSpace) continue;
    nt += sp ? " " : text[i];
    map.push(i);
    prevSpace = sp;
  }
  const j = nt.indexOf(nq);
  if (j < 0) return null;
  return [map[j], map[j + nq.length - 1] + 1];
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Merge per-inline-box client rects into one rect per visual line. */
export function mergeLineRects(rects: Rect[]): Rect[] {
  const out: Rect[] = [];
  for (const r of rects.filter((r) => r.w > 0.5 && r.h > 0.5).sort((a, b) => a.y - b.y || a.x - b.x)) {
    const last = out[out.length - 1];
    const cy = r.y + r.h / 2;
    if (last && cy > last.y && cy < last.y + last.h) {
      const x0 = Math.min(last.x, r.x);
      const x1 = Math.max(last.x + last.w, r.x + r.w);
      const y0 = Math.min(last.y, r.y);
      const y1 = Math.max(last.y + last.h, r.y + r.h);
      Object.assign(last, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
    } else out.push({ ...r });
  }
  return out;
}

export type HlPlacement = { mode: "move"; dx: number; dy: number } | { mode: "rects"; rects: Rect[] };

/**
 * How to show a highlight whose quote now covers `rects` (reference px): moved as drawn when the
 * words kept their shape (same number of lines and about the same width), else redrawn as one
 * highlighter band per line so it still covers exactly those words.
 */
export function placeHighlight(hl: HlRange, rects: Rect[]): HlPlacement {
  if (!rects.length) return { mode: "move", dx: 0, dy: 0 };
  const w = rects.reduce((a, r) => a + r.w, 0);
  if (rects.length === hl.n && Math.abs(w - hl.w) <= hl.w * 0.12 + 2) return { mode: "move", dx: rects[0].x - hl.x, dy: rects[0].y - hl.y };
  return { mode: "rects", rects };
}

/** The block holding a quote (nearest to `line`), for highlights whose block fingerprint failed. */
export function findQuoteBlock(blocks: BlockInfo[], q: string, line: number): number {
  const nq = normText(q);
  if (nq.length < 4) return -1;
  let best = -1;
  for (let i = 0; i < blocks.length; i++)
    if (blocks[i].text.includes(nq) && (best < 0 || Math.abs(blocks[i].line - line) < Math.abs(blocks[best].line - line))) best = i;
  return best;
}

/**
 * Is (x, y) under a stroke's centre line, within `tol`, and not past its two ends? (A highlighter's
 * round/square end caps should not pull in the next letter.)
 */
export function underStroke(pts: ReadonlyArray<{ 0: number; 1: number }>, x: number, y: number, tol: number): boolean {
  const n = pts.length;
  if (n < 2) return false;
  for (let i = 1; i < n; i++) {
    const ax = pts[i - 1][0], ay = pts[i - 1][1], bx = pts[i][0], by = pts[i][1];
    const dx = bx - ax, dy = by - ay;
    const l2 = dx * dx + dy * dy;
    let t = l2 ? ((x - ax) * dx + (y - ay) * dy) / l2 : 0;
    if ((i === 1 && t < 0) || (i === n - 1 && t > 1)) continue;
    t = Math.max(0, Math.min(1, t));
    if (Math.hypot(x - (ax + t * dx), y - (ay + t * dy)) <= tol) return true;
  }
  return false;
}

/** Offsets of the characters whose centres a test accepts (e.g. "under the highlighter"). */
export function coveredRange(centres: { i: number; x: number; y: number }[], inside: (x: number, y: number) => boolean): [number, number] | null {
  let s = Infinity;
  let e = -Infinity;
  for (const c of centres) {
    if (!inside(c.x, c.y)) continue;
    if (c.i < s) s = c.i;
    if (c.i + 1 > e) e = c.i + 1;
  }
  return Number.isFinite(s) ? [s, e] : null;
}
