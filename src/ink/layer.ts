// The ink layer for one note view: input capture, rendering, tools, history and persistence.
//
// Rendering layers (bottom to top):
//   .ink-tiles.under   committed highlighter strokes, *under* the note text (scroll with content)
//   .ink-hl-live       the highlighter stroke being drawn (sticky, under the text)
//   (note text)
//   .ink-tiles.top     committed pen/marker strokes and shapes (scroll with content)
//   .ink-texts         text boxes (DOM, same typography as the note body)
//   .ink-wet           the stable part of the stroke being drawn, appended incrementally (low latency)
//   .ink-live          input surface + per-frame overlay: stroke tail & prediction, lasso, selection
//
// Input: pointer events with every coalesced sample (plus pointerrawupdate where available) are
// buffered and rendered once per animation frame, so no sample is ever dropped.

import { api } from "../api";
import { esc, h, icon } from "../ui/icons";
import { confirmModal } from "../ui/modal";
import { state } from "../ui/state";
import { toast } from "../ui/toast";
import { setZoom } from "../ui/viewprefs";
import {
  BlockIndex,
  assignOrdinals,
  blockRef,
  coveredRange,
  findQuoteBlock,
  locateQuote,
  makeBlock,
  mergeLineRects,
  placeHighlight,
  resolveAnchor,
  shiftFor,
  underStroke,
  type How,
  type Rect,
} from "./anchor";
import { SampleBuf, UNSTABLE_TAIL, chiselOutline, computeSamples, roundOutline } from "./freehand";
import {
  PALETTE,
  SIZES,
  bbox,
  emptyDoc,
  eraseFrom,
  hits,
  inkPathFor,
  invalidate,
  isEmpty,
  needsSidecar,
  parseDoc,
  pointInPoly,
  recognize,
  serialize,
  shapePath,
  shapeSvg,
  strokePath,
  strokeSvg,
  styleFor,
  uid,
  type Anchor,
  type BBox,
  type InkDoc,
  type Rebase,
  type InkText,
  type Item,
  type Pt,
  type Shape,
  type ShapeKind,
  type Stroke,
  type Tool,
} from "./model";
import { TileSet } from "./tiles";
import {
  BG_LABEL,
  PAGE_BGS,
  PAGE_PAD,
  SPACINGS,
  SPACING_LABEL,
  backgroundCss,
  clientToPage,
  fitPage,
  pageModeOn,
  pageWidthFor,
  rescaleScroll,
  type PageBg,
  type SpacingKey,
} from "./page";

export type InkTool = Tool | "eraser" | "lasso" | "text" | "shape";

export interface InkHost {
  pane: HTMLElement; // the scrolling reading pane
  root(): HTMLElement | null; // the rendered .md-body
  path(): string;
  mode(): "read" | "edit" | "split";
  setMode(m: "read" | "edit" | "split"): void;
  active(): boolean;
}

// ---------- shared preferences ----------
interface Prefs {
  tool: InkTool;
  color: Record<string, string>;
  size: Record<string, number>; // index into SIZES
  partial: boolean;
  shape: ShapeKind;
  visible: boolean;
  custom: string;
  penOnly: boolean; // fingers scroll instead of drawing (set automatically once a stylus is seen)
  penSeen: boolean;
  collapsed: boolean;
}
const PREF_KEY = "mymind.ink.prefs";
export const prefs: Prefs = Object.assign(
  {
    tool: "pen",
    color: { pen: "auto", marker: "#FF6A3D", highlighter: "#F5B83D", text: "auto", shape: "auto" },
    size: { pen: 1, marker: 1, highlighter: 1, eraser: 1, text: 1, shape: 1 },
    partial: false,
    shape: "rect",
    visible: true,
    custom: "#5BA4F5",
    penOnly: false,
    penSeen: false,
    collapsed: false,
  } as Prefs,
  (() => {
    try {
      return JSON.parse(localStorage.getItem(PREF_KEY) || "{}");
    } catch {
      return {};
    }
  })()
);
export const savePrefs = () => localStorage.setItem(PREF_KEY, JSON.stringify(prefs));

const colorKey = (t: InkTool) => (t === "eraser" || t === "lasso" ? "pen" : t);
const sizeKey = (t: InkTool) => (t === "lasso" ? "pen" : t);

const TOOL_META: { id: InkTool; ic: string; tip: string; key: string }[] = [
  { id: "pen", ic: "inkPen", tip: "Pen", key: "P" },
  { id: "marker", ic: "inkMarker", tip: "Marker", key: "M" },
  { id: "highlighter", ic: "inkHighlighter", tip: "Highlighter", key: "H" },
  { id: "eraser", ic: "eraser", tip: "Eraser (tap again: precise)", key: "E" },
  { id: "lasso", ic: "lasso", tip: "Lasso select", key: "L" },
  { id: "text", ic: "textT", tip: "Text", key: "T" },
  { id: "shape", ic: "shapes", tip: "Shapes", key: "S" },
];

/** Tools that fold into the "more tools" popover on narrow panes. */
const SECONDARY = new Set<InkTool>(["marker", "lasso", "text", "shape"]);

const SHAPE_META: { id: ShapeKind; ic: string; tip: string }[] = [
  { id: "line", ic: "lineSeg", tip: "Line" },
  { id: "arrow", ic: "arrowUR", tip: "Arrow" },
  { id: "rect", ic: "square", tip: "Rectangle" },
  { id: "ellipse", ic: "circleShape", tip: "Ellipse" },
];

type Snapshot = { strokes: Stroke[]; texts: InkText[]; shapes: Shape[] };

interface Block {
  line: number;
  top: number;
  bottom: number;
  el: HTMLElement;
}

/** Where an item shows in the current layout (see anchor.ts). */
interface Place {
  dx: number; // offset from its stored coordinates (reference px)
  dy: number;
  how: How;
  bi: number; // index of its block in `blocks`, -1 when unresolved
  rects?: Rect[]; // a highlight whose words re-wrapped: drawn as one band per line instead
}

const FREE: Place = { dx: 0, dy: 0, how: "free", bi: -1 };
const ORPHAN_ALPHA = 0.35;

function blockType(el: HTMLElement): string {
  const tag = el.tagName.toLowerCase();
  if (tag !== "div") return tag;
  const cls = Array.from(el.classList).find((c) => c !== "mm-block");
  return cls ? `div.${cls}` : tag;
}

/** The text a block is fingerprinted by: diagrams/charts by their source (their SVG text is unstable). */
function blockText(el: HTMLElement): string {
  if (el.dataset.src && el.classList.contains("mm-block")) return el.dataset.src;
  return el.textContent ?? "";
}

/** A DOM range over character offsets [s, e) of an element's textContent. */
function rangeFor(el: HTMLElement, s: number, e: number): Range | null {
  const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const r = document.createRange();
  let off = 0;
  let started = false;
  for (let n = w.nextNode(); n; n = w.nextNode()) {
    const len = (n.nodeValue ?? "").length;
    if (!started && s <= off + len) {
      r.setStart(n, s - off);
      started = true;
    }
    if (started && e <= off + len) {
      r.setEnd(n, e - off);
      return r;
    }
    off += len;
  }
  return null;
}

interface TouchInfo {
  x: number;
  y: number;
  x0: number;
  y0: number;
  t: number;
}

function themeIsDark() {
  return document.documentElement.dataset.theme !== "light";
}

const HAS_RAW = typeof window !== "undefined" && "onpointerrawupdate" in window;

// Low-latency ("desynchronized") canvas for the wet ink, on Android / ChromeOS where Chromium
// supports front-buffer rendering for stylus apps. Guarded: if the app dies while it is being tried
// for the first time, the next start finds the "probing" mark and never uses it again.
const LOWLAT_KEY = "mymind.ink.lowLatency";
let lowLatState: string | null = null;
function lowLatencyAllowed(): boolean {
  if (lowLatState == null) {
    lowLatState = localStorage.getItem(LOWLAT_KEY) ?? "";
    if (lowLatState === "probing") {
      lowLatState = "off";
      localStorage.setItem(LOWLAT_KEY, "off");
    }
  }
  return lowLatState !== "off" && /Android|CrOS/i.test(navigator.userAgent);
}
function lowLatencyProbe(ok: boolean) {
  if (lowLatState === "ok" || lowLatState === "off") return;
  lowLatState = ok ? "ok" : "probing";
  localStorage.setItem(LOWLAT_KEY, lowLatState);
}

// Lazily loaded markdown renderer for text boxes (same pipeline as the note body).
type RenderMod = typeof import("../render");
let renderMod: RenderMod | null = null;
let renderLoad: Promise<RenderMod> | null = null;
function loadRenderer(): Promise<RenderMod> {
  if (!renderLoad) renderLoad = import("../render").then((m) => (renderMod = m));
  return renderLoad;
}
const mdCache = new Map<string, string>();

export class InkLayer {
  host: InkHost;
  doc: InkDoc = emptyDoc();
  drawing = false;
  ownWriteUntil = 0;
  loadedPath = "";
  private existed = false;
  private dirty = false;
  private saveTimer: number | null = null;
  private undoStack: Snapshot[] = [];
  private redoStack: Snapshot[] = [];

  // DOM
  private stickyEl: HTMLElement;
  private underSticky: HTMLElement;
  private wet: HTMLCanvasElement;
  private live: HTMLCanvasElement;
  private hlLive: HTMLCanvasElement;
  private wetCtxCache: CanvasRenderingContext2D | null = null;
  private wetStrokes = 0;
  private liveCtx: CanvasRenderingContext2D;
  private hlCtx: CanvasRenderingContext2D;
  private tilesTop: TileSet;
  private tilesUnder: TileSet;
  private textsEl: HTMLElement;
  private textEls = new Map<string, HTMLElement>();
  private bar: HTMLElement;
  private pops: HTMLElement;
  private selPill: HTMLElement;
  private ro: ResizeObserver;
  private observedRoot: HTMLElement | null = null;

  // layout
  private W = 0; // pane css size
  private H = 0;
  private dpr = 1;
  private s = 1; // current px per reference px
  private bodyLeft = 0; // body left in pane *content* coords (includes horizontal scroll)
  private scrollLeft = 0;
  private vk = 1; // on-screen px per layout px of the note body (the fixed page's scale; 1 otherwise)
  // fixed page layout (see page.ts)
  private pageOn = false;
  private pageK = 0;
  private pageLeft = 0;
  private pageZoom = 1; // pinch / ctrl+wheel zoom of the fixed page (per note view)
  private zoomFocus: [number, number] | null = null; // client point kept still by the next rescale
  private pageEl: HTMLElement | null = null;
  private bgEl: HTMLElement | null = null;
  private bodyTop = 0; // body top in pane *content* coords
  private paneLeft = 0;
  private paneTop = 0;
  private scrollTop = 0;
  private bodyFont = 17; // on-screen css px of the note's body text
  private liveSized = false;
  private blocks: Block[] = [];
  private ix: BlockIndex | null = null; // block fingerprints, built lazily per layout
  private places = new WeakMap<Item, Place>();
  private layoutOk = false; // the note body is rendered and visible (anchors can be resolved)
  private recapture: Stroke[] = []; // highlight pieces left by the eraser: re-read their text
  private colors = { text: "#EDECE9", text2: "#A09F9A", accent: "#FF6A3D" };

  // interaction
  private pointerId: number | null = null;
  private pointerType = "";
  private lastTs = -1;
  private lastXY: [number, number] = [NaN, NaN];
  private cur: Stroke | null = null;
  private predicted: Pt[] = [];
  private t0 = 0;
  private bufA = new SampleBuf();
  private bufB = new SampleBuf();
  private wetDrawn = 0; // samples of the current stroke already on the wet canvas
  private wetHasInk = false;
  private wetClearRaf = 0;
  private snapped: Shape | null = null;
  private holdTimer: number | null = null;
  private holdAt: [number, number] = [0, 0];
  private shapeDraft: Shape | null = null;
  private lasso: number[][] | null = null;
  private selected = new Set<string>();
  private selMode: "move" | "scale" | null = null;
  private dragFrom: [number, number] = [0, 0];
  private dragDelta: [number, number] = [0, 0];
  private scaleF = 1;
  private hidden = new Set<string>();
  private erasing = false;
  private eraseChanged = false;
  private eraseLast: [number, number] | null = null;
  private cursor: [number, number] | null = null;
  private editingText: string | null = null;
  private textTap: string | null = null;
  private raf = 0;
  private tilesRaf = 0;
  private relayoutRaf = 0;
  private touches = new Map<number, TouchInfo>();
  private ignored = new Set<number>(); // palms / touches while the pen is down
  private gesture: { start: number; moved: boolean; dist0: number; zoom0: number; pinching: boolean; x: number; y: number } | null = null;
  private velocity = 0;
  private inertiaRaf = 0;
  private lastTouchT = 0;
  private tempEraser = false;
  private lastSecondary: InkTool = "lasso";
  private lastPenTs = -1e9; // last pen activity (contact or hover): fingers are palms around it

  constructor(host: InkHost) {
    this.host = host;
    this.stickyEl = h(`<div class="ink-sticky" aria-hidden="true"><canvas class="ink-wet"></canvas><canvas class="ink-live"></canvas></div>`);
    this.underSticky = h(`<div class="ink-sticky ink-under-sticky" aria-hidden="true"><canvas class="ink-hl-live"></canvas></div>`);
    this.wet = this.stickyEl.querySelector(".ink-wet")!;
    this.live = this.stickyEl.querySelector(".ink-live")!;
    this.hlLive = this.underSticky.querySelector(".ink-hl-live")!;
    this.liveCtx = this.live.getContext("2d")!;
    this.hlCtx = this.hlLive.getContext("2d")!;
    const under = h(`<div class="ink-tiles under" aria-hidden="true"></div>`);
    const top = h(`<div class="ink-tiles top" aria-hidden="true"></div>`);
    this.tilesUnder = new TileSet(under, (ctx, y0, y1, dpr) => this.paintItems(ctx, y0, y1, dpr, true));
    this.tilesTop = new TileSet(top, (ctx, y0, y1, dpr) => this.paintItems(ctx, y0, y1, dpr, false));
    this.textsEl = h(`<div class="ink-texts"></div>`);
    this.bar = this.buildBar();
    this.pops = this.buildPops();
    this.selPill = h(`<div class="ink-sel-pill" hidden>
      <button data-sel="dup" data-tip="Duplicate">${icon("copy", 18)}</button>
      <button data-sel="del" data-tip="Delete" data-key="Del">${icon("trash", 18)}</button>
    </div>`);
    this.stickyEl.append(this.bar, this.pops, this.selPill);
    host.pane.classList.add("ink-host");
    host.pane.prepend(this.underSticky);
    host.pane.prepend(this.stickyEl);
    host.pane.append(under, top, this.textsEl);

    this.selPill.addEventListener("pointerdown", (e) => e.stopPropagation());
    this.selPill.querySelector('[data-sel="dup"]')!.addEventListener("click", () => this.duplicateSelection());
    this.selPill.querySelector('[data-sel="del"]')!.addEventListener("click", () => this.deleteSelection());

    host.pane.addEventListener("scroll", () => this.onScroll(), { passive: true });
    // Ctrl + wheel (and trackpad pinch) zooms the fixed page around the pointer.
    host.pane.addEventListener(
      "wheel",
      (e) => {
        if (!e.ctrlKey || !this.pageOn) return;
        e.preventDefault();
        e.stopPropagation();
        this.setPageZoom(this.pageZoom * Math.exp(-Math.max(-60, Math.min(60, e.deltaY)) * 0.004), [e.clientX, e.clientY]);
      },
      { passive: false }
    );
    // A stylus touching the page in reading view starts drawing right away.
    host.pane.addEventListener("pointerdown", (e) => this.onPanePointerDown(e), { capture: true });
    const lv = this.live;
    lv.addEventListener("pointerdown", (e) => this.onDown(e));
    lv.addEventListener("pointermove", (e) => this.onMove(e));
    if (HAS_RAW) lv.addEventListener("pointerrawupdate" as "pointermove", (e) => this.onRaw(e as PointerEvent));
    lv.addEventListener("pointerup", (e) => this.onUp(e));
    lv.addEventListener("pointercancel", (e) => this.onUp(e, true));
    lv.addEventListener("lostpointercapture", (e) => {
      if (e.pointerId === this.pointerId) this.onUp(e);
    });
    lv.addEventListener("pointerleave", (e) => {
      if (this.pointerId == null && e.pointerType !== "touch") {
        this.cursor = null;
        this.requestFrame();
      }
    });
    lv.addEventListener("contextmenu", (e) => e.preventDefault());
    lv.addEventListener("touchstart", (e) => e.preventDefault(), { passive: false });
    this.ro = new ResizeObserver(() => this.relayoutSoon());
    this.ro.observe(host.pane);
    // Web fonts arriving re-wrap the text: anchors must be re-resolved.
    document.fonts?.addEventListener?.("loadingdone", this.onFonts);
  }

  // ---------- lifecycle ----------
  async load(path: string) {
    this.loadedPath = path;
    this.pageZoom = 1;
    this.existed = false;
    this.doc = emptyDoc();
    this.undoStack = [];
    this.redoStack = [];
    this.selected.clear();
    try {
      const txt = await api.readNote(inkPathFor(path));
      if (this.loadedPath !== path) return;
      this.doc = parseDoc(txt);
      this.existed = true;
    } catch {
      /* no ink yet */
    }
    this.relayout();
  }

  /** Re-read the sidecar after another device or app changed it. */
  async reloadFromDisk() {
    if (this.pointerId != null || this.editingText || this.dirty || Date.now() < this.ownWriteUntil) return;
    const path = this.loadedPath;
    try {
      const txt = await api.readNote(inkPathFor(path));
      if (this.loadedPath !== path || this.pointerId != null || this.dirty) return;
      this.doc = parseDoc(txt);
      this.existed = true;
    } catch {
      this.doc = emptyDoc();
      this.existed = false;
    }
    this.selected.clear();
    this.relayout();
  }

  private onFonts = () => this.relayoutSoon();

  destroy() {
    void this.flush();
    this.ro.disconnect();
    document.fonts?.removeEventListener?.("loadingdone", this.onFonts);
    cancelAnimationFrame(this.raf);
    cancelAnimationFrame(this.tilesRaf);
    cancelAnimationFrame(this.relayoutRaf);
    cancelAnimationFrame(this.inertiaRaf);
    cancelAnimationFrame(this.wetClearRaf);
    this.tilesTop.destroy();
    this.tilesUnder.destroy();
    if (this.pageEl) this.clearPage(this.pageEl);
    if (this.bgEl) this.clearBackground(this.bgEl);
    this.stickyEl.remove();
    this.underSticky.remove();
    this.textsEl.remove();
    this.host.pane.classList.remove("ink-host", "inking");
  }

  private relayoutSoon() {
    if (this.relayoutRaf) return;
    this.relayoutRaf = requestAnimationFrame(() => {
      this.relayoutRaf = 0;
      this.relayout();
    });
  }

  /** Call after the note re-renders, resizes, changes theme or path. */
  relayout() {
    const p = this.host.path();
    if (p && p !== this.loadedPath) {
      const old = this.loadedPath;
      if (!old) {
        void this.load(p);
        return;
      }
      // The note was renamed or moved: carry its ink along.
      void this.flush().then(async () => {
        if (this.existed) await api.renamePath(inkPathFor(old), inkPathFor(p)).catch(() => {});
        this.ownWriteUntil = Date.now() + 2500;
      });
      this.loadedPath = p;
    }
    if (this.host.mode() === "edit" && this.drawing) this.setDrawing(false);
    this.readColors();
    this.applyPage();
    this.measure(true);
    this.renderTexts();
    this.tilesTop.invalidateAll();
    this.tilesUnder.invalidateAll();
    this.updateTiles();
    this.fitBar();
    this.requestFrame();
  }

  private readColors() {
    const cs = getComputedStyle(document.documentElement);
    const dark = themeIsDark();
    this.colors = {
      text: cs.getPropertyValue("--text").trim() || (dark ? "#EDECE9" : "#1B1A19"),
      text2: cs.getPropertyValue("--text-2").trim() || "#999",
      accent: cs.getPropertyValue("--accent").trim() || "#FF6A3D",
    };
  }

  // ---------- fixed page layout (page.ts) ----------
  private hasInk() {
    return !isEmpty(this.doc);
  }

  /** Is the note shown as a fixed page right now? */
  private wantPage(): boolean {
    if (this.host.mode() === "edit" || !this.loadedPath) return false;
    return pageModeOn({ hasInk: this.hasInk(), drawing: this.drawing, page: this.doc.page });
  }

  /** Pen widths: page px in the fixed layout (like paper), screen px otherwise. */
  private penScale() {
    return this.pageOn ? 1 : Math.max(0.5, this.s);
  }

  /**
   * Lay the note out at its fixed page width and scale the sheet to the pane (or undo that).
   * Runs before measuring; everything else reads the result through getBoundingClientRect.
   */
  private applyPage() {
    const pane = this.host.pane;
    const root = this.host.root();
    const page = root?.closest<HTMLElement>(".page") ?? null;
    if (this.pageEl && this.pageEl !== page) this.clearPage(this.pageEl);
    this.pageEl = page;
    const inner = root?.parentElement ?? null;
    if (this.bgEl && this.bgEl !== inner) this.clearBackground(this.bgEl);
    this.bgEl = inner && inner !== page ? inner : null;
    const on = !!page && !!root && this.wantPage() && pane.clientWidth > 0;
    if (!on) {
      if (this.pageOn && page) this.clearPage(page);
      this.pageOn = false;
      this.pageK = 0;
      this.applyBackground(1, 0);
      this.zoomFocus = null;
      return;
    }
    const pw = pageWidthFor(this.doc.page, this.doc.width, this.hasInk());
    const fit = fitPage(pane.clientWidth, pw, this.pageZoom);
    const k0 = this.pageOn ? this.pageK : 0;
    const l0 = this.pageLeft;
    const st = page!.style;
    page!.classList.add("ink-paper");
    st.setProperty("--ink-page-w", pw + "px");
    st.setProperty("--ink-pad", PAGE_PAD + "px");
    st.setProperty("--ink-k", String(fit.k));
    st.setProperty("--ink-ml", fit.left + "px");
    pane.classList.toggle("ink-hscroll", fit.hscroll);
    // The sheet's unscaled layout box would widen the pane's scroll range: clip it to what shows.
    let sheet = page!.parentElement!;
    if (!sheet.classList.contains("ink-sheet")) {
      sheet = document.createElement("div");
      sheet.className = "ink-sheet";
      page!.before(sheet);
      sheet.append(page!);
    }
    sheet.style.width = (fit.hscroll ? Math.max(pane.clientWidth, Math.ceil(fit.left + fit.outer * fit.k)) : pane.clientWidth) + "px";
    this.applyBackground(fit.k, PAGE_PAD);
    // The scaled sheet keeps its unscaled layout height: pull the scroll range in to what shows.
    st.setProperty("--ink-mb", page!.offsetHeight * (fit.k - 1) + "px");
    this.pageOn = true;
    this.pageK = fit.k;
    this.pageLeft = fit.left;
    if ((this.hasInk() || this.doc.page) && this.doc.page?.width !== pw) this.doc.page = { ...this.doc.page, width: pw };
    // Rescaled (rotation, window resize, pinch): keep the same spot of the page in view.
    if (k0 && Math.abs(k0 - fit.k) > 1e-6) {
      const pr = pane.getBoundingClientRect();
      const [fx, fy] = this.zoomFocus ? [this.zoomFocus[0] - pr.left, this.zoomFocus[1] - pr.top] : [pane.clientWidth / 2, 0];
      const top = page!.offsetTop;
      pane.scrollTop = rescaleScroll(pane.scrollTop, fy, top, top, k0, fit.k);
      if (fit.hscroll || pane.scrollLeft) pane.scrollLeft = Math.max(0, rescaleScroll(pane.scrollLeft, fx, l0, fit.left, k0, fit.k));
    }
    this.zoomFocus = null;
  }

  private clearPage(page: HTMLElement) {
    page.classList.remove("ink-paper");
    const sheet = page.parentElement;
    if (sheet?.classList.contains("ink-sheet")) sheet.replaceWith(page);
    for (const v of ["--ink-page-w", "--ink-pad", "--ink-k", "--ink-ml", "--ink-mb"]) page.style.removeProperty(v);
    this.host.pane.classList.remove("ink-hscroll");
  }

  /** Ruled / grid / dotted paper behind the text column (CSS gradients: no per-frame drawing). */
  private applyBackground(k: number, padX: number) {
    const el = this.bgEl;
    if (!el) return;
    const p = this.doc.page;
    const kind = (p?.background ?? "none") as PageBg;
    const root = this.host.root();
    // Lines follow the note's text: spacing = body line height, and blocks snap to that rhythm.
    const rhythm = kind !== "none" && !!root ? this.applyRhythm(root, kind === "lines" || kind === "margin" || p?.spacing == null) : null;
    if (!rhythm && root) this.clearRhythm(root);
    const sp = rhythm && (kind === "lines" || kind === "margin" || p?.spacing == null) ? rhythm.lh : p?.spacing ?? SPACINGS.m;
    const css = kind === "none" ? null : backgroundCss(kind, sp, Math.max(1, 1 / k), padX);
    if (css && rhythm) {
      // Shift the pattern so each rule sits at the bottom of a text line box.
      // Ruled lines sit just under the baseline (a little above the line box bottom), like paper.
      const lift = kind === "lines" || kind === "margin" ? sp * 0.2 : 0;
      const oy = (((rhythm.top - lift) % sp) + sp) % sp;
      css.position = css.position.split(",").map((pos) => {
        const [x, y] = pos.trim().split(/\s+/);
        return `${x} calc(${y ?? "0px"} + ${oy.toFixed(3)}px)`;
      }).join(", ");
    }
    el.classList.toggle("ink-bg", !!css);
    el.dataset.inkBg = css ? kind : "";
    if (!css) {
      this.clearBackground(el);
      return;
    }
    el.classList.add("ink-bg");
    el.style.backgroundImage = css.image;
    el.style.backgroundSize = css.size;
    el.style.backgroundPosition = css.position;
    el.style.backgroundRepeat = css.repeat;
  }

  /**
   * Baseline rhythm for ruled paper: measure the body line height (page px), add `ink-ruled` so
   * text blocks use whole-line margins, and pad other blocks (code, images, tables…) so the next
   * block starts on a rule again. Returns the line height and the first line's top relative to
   * the background box, in page px.
   */
  private applyRhythm(root: HTMLElement, snapBlocks: boolean): { lh: number; top: number } | null {
    const el = this.bgEl;
    if (!el) return null;
    const lh = parseFloat(getComputedStyle(root).lineHeight);
    if (!Number.isFinite(lh) || lh < 8) return null;
    root.classList.toggle("ink-ruled", snapBlocks);
    root.style.setProperty("--ink-lh", lh + "px");
    const kids = Array.from(root.children) as HTMLElement[];
    for (const c of kids) if (c.dataset.inkSnap) { c.style.marginBottom = ""; delete c.dataset.inkSnap; }
    const er = el.getBoundingClientRect();
    const scale = el.offsetWidth ? er.width / el.offsetWidth : 1;
    const first = kids.find((c) => c.getClientRects().length > 0 && c.offsetHeight > 0);
    const top0 = first ? (first.getBoundingClientRect().top - er.top) / scale : 0;
    if (snapBlocks && first) {
      for (const c of kids) {
        if (/^(P|UL|OL|H[1-6])$/.test(c.tagName) || !c.getClientRects().length) continue;
        const r = c.getBoundingClientRect();
        const bottom = (r.bottom - er.top) / scale + parseFloat(getComputedStyle(c).marginBottom || "0");
        const rem = (((bottom - top0) % lh) + lh) % lh;
        if (rem > 0.5 && lh - rem > 0.5) {
          c.style.marginBottom = `calc(${getComputedStyle(c).marginBottom} + ${(lh - rem).toFixed(3)}px)`;
          c.dataset.inkSnap = "1";
        }
      }
    }
    return { lh, top: top0 };
  }

  private clearRhythm(root: HTMLElement) {
    root.classList.remove("ink-ruled");
    root.style.removeProperty("--ink-lh");
    for (const c of Array.from(root.children) as HTMLElement[]) if (c.dataset.inkSnap) { c.style.marginBottom = ""; delete c.dataset.inkSnap; }
  }

  private clearBackground(el: HTMLElement) {
    const root = this.host.root();
    if (root) this.clearRhythm(root);
    el.classList.remove("ink-bg");
    delete el.dataset.inkBg;
    el.style.backgroundImage = el.style.backgroundSize = el.style.backgroundPosition = el.style.backgroundRepeat = "";
  }

  /** Zoom the fixed page (pinch, ctrl+wheel), keeping the page point under `focus` (client px) still. */
  setPageZoom(z: number, focus?: [number, number]) {
    const v = Math.min(4, Math.max(0.5, z));
    if (Math.abs(v - this.pageZoom) < 1e-3) return;
    this.pageZoom = v;
    this.zoomFocus = focus ?? null;
    this.relayoutSoon();
  }

  /** Change the note's page settings (background, spacing, fixed layout) and save them. */
  private setPage(patch: Partial<NonNullable<InkDoc["page"]>>) {
    const next = { ...this.doc.page, ...patch };
    for (const k of Object.keys(patch) as (keyof typeof patch)[]) if (patch[k] === undefined) delete next[k];
    this.doc.page = next;
    this.dirty = true;
    this.scheduleSave(400);
    this.relayout();
    this.updateBar();
  }

  // ---------- layout ----------
  private measure(full: boolean) {
    const pane = this.host.pane;
    const root = this.host.root();
    const w = pane.clientWidth;
    const hgt = pane.clientHeight;
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    if (w !== this.W || hgt !== this.H || dpr !== this.dpr) {
      this.W = w;
      this.H = hgt;
      this.dpr = dpr;
      this.liveSized = false;
    }
    this.sizeLiveCanvases();
    this.scrollTop = pane.scrollTop;
    if (!root || !w) return;
    const pr = pane.getBoundingClientRect();
    const br = root.getBoundingClientRect();
    this.paneLeft = pr.left + pane.clientLeft;
    this.paneTop = pr.top + pane.clientTop;
    this.scrollLeft = pane.scrollLeft;
    this.bodyLeft = br.left - this.paneLeft + pane.scrollLeft;
    this.bodyTop = br.top - this.paneTop + pane.scrollTop;
    // Layout sizes (offsetTop, clientWidth) are unscaled; rects are on screen. vk converts.
    this.vk = br.width > 0 && root.offsetWidth > 0 ? br.width / root.offsetWidth : 1;
    const width = (root.clientWidth || 1) * this.vk;
    this.s = this.doc.width ? width / this.doc.width : this.vk;
    if (!full) return;
    if (root !== this.observedRoot) {
      if (this.observedRoot) {
        this.ro.unobserve(this.observedRoot);
        if (this.observedRoot.parentElement) this.ro.unobserve(this.observedRoot.parentElement);
      }
      this.ro.observe(root);
      // Highlights are placed from text rects, which include the blocks' fade-in transform.
      root.addEventListener("animationend", (e) => {
        if ((e.target as HTMLElement).parentElement === root) this.relayoutSoon();
      });
      // Content above the body (title, properties) growing moves the body without resizing it.
      if (root.parentElement && root.parentElement !== pane) this.ro.observe(root.parentElement);
      this.observedRoot = root;
    }
    this.bodyFont = (parseFloat(getComputedStyle(root).fontSize) || 17) * this.vk;
    this.blocks = [];
    this.ix = null;
    this.places = new WeakMap();
    // Layout positions (offsetTop), not client rects: blocks fade in with a small translate
    // animation, and a transformed rect would anchor everything a few pixels off.
    const rootOff = root.offsetTop;
    for (const el of Array.from(root.children) as HTMLElement[]) {
      const sl = el.dataset.sourceLine;
      const line = Number(sl);
      if (sl == null || sl === "" || !Number.isFinite(line)) continue;
      let top: number;
      let bottom: number;
      if (el.offsetParent === root || el.offsetParent === root.offsetParent) {
        const t = el.offsetParent === root ? el.offsetTop : el.offsetTop - rootOff;
        top = (t * this.vk) / this.s;
        bottom = ((t + el.offsetHeight) * this.vk) / this.s;
      } else {
        const r = el.getBoundingClientRect();
        top = (r.top - br.top) / this.s;
        bottom = (r.bottom - br.top) / this.s;
      }
      this.blocks.push({ line, top, bottom, el });
    }
    this.layoutOk = this.blocks.length > 0 && root.offsetParent !== null && br.width > 0;
    // Content height without our own tiles (they must never extend the scroll range).
    this.tilesTop.el.style.height = this.tilesUnder.el.style.height = "0px";
    this.tilesTop.el.style.width = this.tilesUnder.el.style.width = "0px";
    const contentH = Math.max(pane.scrollHeight, hgt);
    const contentW = this.pageOn && pane.classList.contains("ink-hscroll") ? Math.max(pane.scrollWidth, w) : w; // a zoomed page scrolls sideways
    const c1 = this.tilesTop.resize(contentW, dpr, contentH);
    const c2 = this.tilesUnder.resize(contentW, dpr, contentH);
    if (c1 || c2) this.scheduleTiles();
  }

  /** The sticky live canvases only hold pixels while drawing. */
  private sizeLiveCanvases() {
    const want = this.drawing || !!this.cur;
    const pw = want ? Math.max(1, Math.round(this.W * this.dpr)) : 1;
    const ph = want ? Math.max(1, Math.round(this.H * this.dpr)) : 1;
    if (this.liveSized && this.live.width === pw && this.live.height === ph) return;
    for (const c of [this.wet, this.live, this.hlLive]) {
      c.width = pw;
      c.height = ph;
      c.style.width = this.W + "px";
      c.style.height = this.H + "px";
    }
    this.liveSized = true;
    this.wetHasInk = false;
    this.wetDrawn = 0;
  }

  /** Body origin in pane *viewport* coords (the sticky live canvases). */
  private get oy() {
    return this.bodyTop - this.scrollTop;
  }
  private get ox() {
    return this.bodyLeft - this.scrollLeft;
  }

  // ---------- anchoring (see anchor.ts) ----------
  private index(): BlockIndex {
    if (!this.ix) {
      const infos = this.blocks.map((b) => makeBlock(b.line, b.top, b.bottom, blockType(b.el), blockText(b.el)));
      this.ix = new BlockIndex(assignOrdinals(infos));
    }
    return this.ix;
  }

  /** Where an item shows now: its block found by content, a highlight by its words. Cached per layout. */
  private place(it: Item): Place {
    let p = this.places.get(it);
    if (!p) {
      p = this.computePlace(it);
      this.places.set(it, p);
    }
    return p;
  }

  private computePlace(it: Item): Place {
    if (!this.layoutOk || !it.anchor) return FREE;
    const a = it.anchor;
    const ix = this.index();
    let r = resolveAnchor(a, ix);
    // A highlight whose paragraph changed beyond recognition: find the paragraph holding its words.
    if (r.i < 0 && "points" in it && it.hl) {
      const qi = findQuoteBlock(ix.blocks, it.hl.q, a.line);
      if (qi >= 0) r = { i: qi, how: "fuzzy" };
    }
    const p: Place = { dx: 0, dy: shiftFor(a, r, ix.blocks), how: r.how, bi: r.i };
    if (r.how === "line" && !a.b) {
      // v2 → v3: remember the block by its content from now on.
      a.b = blockRef(ix.blocks[r.i]);
      if (!this.dirty && this.loadedPath) {
        this.dirty = true;
        this.scheduleSave(4000);
      }
    }
    if (r.i >= 0 && "points" in it && it.tool === "highlighter" && it.hl) {
      const el = this.blocks[r.i].el;
      const hl = it.hl;
      const loc = locateQuote(el.textContent ?? "", hl.s, hl.e, hl.q);
      const rects = loc ? this.textRects(el, loc[0], loc[1]) : [];
      if (rects.length) {
        const hp = placeHighlight(hl, rects);
        if (hp.mode === "move") {
          p.dx = hp.dx;
          p.dy = hp.dy;
        } else p.rects = hp.rects;
      }
    }
    return p;
  }

  private shift(it: Item): number {
    return this.place(it).dy;
  }

  /** Line boxes (reference px, body-relative) of characters [s, e) of a block. */
  private textRects(el: HTMLElement, s: number, e: number): Rect[] {
    const root = this.host.root();
    const range = rangeFor(el, s, e);
    if (!root || !range) return [];
    const br = root.getBoundingClientRect();
    const k = this.s;
    return mergeLineRects(Array.from(range.getClientRects()).map((r) => ({ x: (r.left - br.left) / k, y: (r.top - br.top) / k, w: r.width / k, h: r.height / k })));
  }

  /** Displayed bounding box (reference px) of an item. */
  private dispBox(it: Item): BBox {
    const p = this.place(it);
    if (p.rects?.length) {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const r of p.rects) {
        x0 = Math.min(x0, r.x); y0 = Math.min(y0, r.y); x1 = Math.max(x1, r.x + r.w); y1 = Math.max(y1, r.y + r.h);
      }
      return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    }
    const b = bbox(it);
    return { x: b.x + p.dx, y: b.y + p.dy, w: b.w, h: b.h };
  }

  /** Remember which words a highlighter stroke covers, so it follows them when the text re-wraps. */
  private captureHl(st: Stroke) {
    this.places.delete(st);
    delete st.hl;
    if (st.tool !== "highlighter" || !this.layoutOk) return;
    const p = this.place(st);
    const root = this.host.root();
    if (p.bi < 0 || !root) return;
    const el = this.blocks[p.bi].el;
    const br = root.getBoundingClientRect();
    const k = this.s;
    const b = bbox(st);
    const [l, t, r, btm] = [br.left + (b.x + p.dx) * k, br.top + (b.y + p.dy) * k, br.left + (b.x + b.w + p.dx) * k, br.top + (b.y + b.h + p.dy) * k];
    const range = document.createRange();
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const centres: { i: number; x: number; y: number }[] = [];
    let off = 0;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const len = (n.nodeValue ?? "").length;
      range.selectNodeContents(n);
      const nr = range.getBoundingClientRect();
      if (len && nr.right >= l && nr.left <= r && nr.bottom >= t && nr.top <= btm) {
        for (let i = 0; i < len; i++) {
          range.setStart(n, i);
          range.setEnd(n, i + 1);
          const cr = range.getBoundingClientRect();
          if (!cr.width || cr.right < l || cr.left > r || cr.bottom < t || cr.top > btm) continue;
          centres.push({ i: off + i, x: (cr.left + cr.width / 2 - br.left) / k - p.dx, y: (cr.top + cr.height / 2 - br.top) / k - p.dy });
        }
      }
      off += len;
    }
    const cov = coveredRange(centres, (x, y) => underStroke(st.points, x, y, st.size / 2));
    if (!cov) return;
    const raw = el.textContent ?? "";
    let [s, e] = cov;
    while (s < e && /\s/.test(raw[s])) s++;
    while (e > s && /\s/.test(raw[e - 1])) e--;
    if (e <= s) return;
    const rects = this.textRects(el, s, e);
    if (!rects.length) return;
    st.hl = { s, e, q: raw.slice(s, e), x: rects[0].x - p.dx, y: rects[0].y - p.dy, w: rects.reduce((a, x) => a + x.w, 0), n: rects.length };
    this.places.delete(st);
  }

  /** How each item is written to disk: rebased onto its block's current position and fingerprint. */
  private rebaseFor = (it: Item): Rebase | null => {
    if (!this.layoutOk || !it.anchor) return null;
    const p = this.place(it);
    if (p.how === "orphan") return { dx: 0, dy: 0, anchor: { ...it.anchor, o: 1 } };
    if (p.bi < 0) return null;
    const blk = this.index().blocks[p.bi];
    const anchor: Anchor = { ...it.anchor, line: blk.line, top: blk.top, b: blockRef(blk) };
    delete anchor.o;
    return { dx: p.dx, dy: p.dy, anchor };
  };

  private anchorAt(y: number): Anchor | undefined {
    let bi = this.blocks.findIndex((b) => y >= b.top && y < b.bottom);
    // Between blocks: attach to the nearest one above.
    if (bi < 0) for (let i = 0; i < this.blocks.length; i++) if (this.blocks[i].top <= y) bi = i;
    if (bi < 0) return undefined;
    const b = this.blocks[bi];
    return { line: b.line, top: b.top, b: blockRef(this.index().blocks[bi]) };
  }

  /** Event position → reference coords. */
  private toRef(cx: number, cy: number): [number, number] {
    return clientToPage(cx, cy, { left: this.paneLeft + this.ox, top: this.paneTop + this.oy }, this.s);
  }

  private ensureWidth() {
    if (this.doc.width) return;
    const root = this.host.root();
    // Layout px of the text column: the page width in the fixed layout.
    this.doc.width = root?.clientWidth || 760;
    if (this.pageOn) this.doc.page = { ...this.doc.page, width: this.doc.width };
    this.measure(true);
  }

  // ---------- painting ----------
  private resolveColor(c: string): string {
    return c === "auto" ? this.colors.text : c;
  }

  /** Paint committed items overlapping pane-content rows [y0, y1) into a tile. */
  private paintItems(ctx: CanvasRenderingContext2D, y0: number, y1: number, dpr: number, under: boolean): boolean {
    if (!prefs.visible || !this.host.root()) return false;
    const s = this.s;
    const top = (y0 - this.bodyTop) / s;
    const bottom = (y1 - this.bodyTop) / s;
    let drew = false;
    const vis = (it: Item) => {
      const b = this.dispBox(it);
      return b.y <= bottom && b.y + b.h >= top;
    };
    const setT = (p: Place) => {
      ctx.setTransform(dpr * s, 0, 0, dpr * s, dpr * (this.bodyLeft + p.dx * s), dpr * (this.bodyTop + p.dy * s - y0));
      ctx.globalAlpha = p.how === "orphan" ? ORPHAN_ALPHA : 1;
    };
    if (under) {
      for (const st of this.doc.strokes) {
        if (st.tool !== "highlighter" || this.hidden.has(st.id) || !vis(st)) continue;
        const p = this.place(st);
        ctx.fillStyle = this.resolveColor(st.color);
        if (p.rects) {
          setT({ ...p, dx: 0, dy: 0 });
          ctx.fill(this.bandsPath(p.rects));
        } else {
          setT(p);
          ctx.fill(strokePath(st));
        }
        drew = true;
      }
      ctx.globalAlpha = 1;
      return drew;
    }
    for (const sp of this.doc.shapes) {
      if (this.hidden.has(sp.id) || !vis(sp)) continue;
      setT(this.place(sp));
      this.strokeShape(ctx, sp);
      drew = true;
    }
    for (const st of this.doc.strokes) {
      if (st.tool === "highlighter" || this.hidden.has(st.id) || !vis(st)) continue;
      setT(this.place(st));
      ctx.fillStyle = this.resolveColor(st.color);
      ctx.fill(strokePath(st));
      drew = true;
    }
    ctx.globalAlpha = 1;
    return drew;
  }

  /** Highlighter bands over re-wrapped words (one per line box). */
  private bandsPath(rects: Rect[]): Path2D {
    const p = new Path2D();
    for (const r of rects) {
      const pad = r.h * 0.06;
      p.rect(r.x - pad, r.y + pad, r.w + 2 * pad, r.h - 2 * pad);
    }
    return p;
  }

  private strokeShape(ctx: CanvasRenderingContext2D, sp: Shape) {
    ctx.strokeStyle = this.resolveColor(sp.color);
    ctx.lineWidth = sp.size;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.stroke(shapePath(sp));
  }

  /** Content-space vertical range of an item (for tile invalidation). */
  private itemRange(it: Item): [number, number] {
    const b = this.dispBox(it);
    return [this.bodyTop + b.y * this.s - 4, this.bodyTop + (b.y + b.h) * this.s + 4];
  }

  private invalidateItems(items: Iterable<Item>) {
    for (const it of items) {
      const [a, b] = this.itemRange(it);
      if ("points" in it && it.tool === "highlighter") this.tilesUnder.invalidate(a, b);
      else this.tilesTop.invalidate(a, b);
    }
    this.scheduleTiles();
  }

  private invalidateAllTiles() {
    this.tilesTop.invalidateAll();
    this.tilesUnder.invalidateAll();
    this.scheduleTiles();
  }

  private scheduleTiles() {
    if (this.tilesRaf) return;
    this.tilesRaf = requestAnimationFrame(() => {
      this.tilesRaf = 0;
      this.updateTiles();
    });
  }

  private updateTiles() {
    this.tilesTop.update(this.scrollTop, this.H);
    this.tilesUnder.update(this.scrollTop, this.H);
  }

  /** Draw a just-finished stroke straight into the cached tiles (no full repaint). */
  private commitToTiles(st: Stroke) {
    const [a, b] = this.itemRange(st);
    const tiles = st.tool === "highlighter" ? this.tilesUnder : this.tilesTop;
    const path = strokePath(st);
    const color = this.resolveColor(st.color);
    const { s, dpr } = this;
    const p = this.place(st);
    tiles.overlay(a, b, (ctx, ty0) => {
      ctx.setTransform(dpr * s, 0, 0, dpr * s, dpr * (this.bodyLeft + p.dx * s), dpr * (this.bodyTop + p.dy * s - ty0));
      ctx.fillStyle = color;
      ctx.fill(path);
    });
  }

  requestFrame() {
    if (this.raf) return;
    this.raf = requestAnimationFrame(this.frame);
  }

  private frame = () => {
    this.raf = 0;
    this.renderStroke();
    this.renderOverlay();
  };

  private setLiveT(ctx: CanvasRenderingContext2D) {
    const { s, dpr } = this;
    ctx.setTransform(dpr * s, 0, 0, dpr * s, dpr * this.ox, dpr * this.oy);
  }

  /** Incremental rendering of the stroke being drawn. */
  private renderStroke() {
    const st = this.cur;
    if (!st || this.snapped) return;
    const style = styleFor(st);
    const n = st.points.length;
    const color = this.resolveColor(st.color);
    if (st.tool === "highlighter") {
      // Flat nib, under the text: cheap enough to redraw whole each frame.
      const ctx = this.hlCtx;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, this.hlLive.width, this.hlLive.height);
      const buf = computeSamples(st.points, n, style, false, this.s, this.bufA, this.predicted);
      this.setLiveT(ctx);
      ctx.fillStyle = color;
      ctx.beginPath();
      chiselOutline(buf, 0, buf.n - 1, ctx);
      ctx.fill();
      return;
    }
    const a = computeSamples(st.points, n, style, false, this.s, this.bufA);
    const stableKept = a.kept - UNSTABLE_TAIL;
    if (stableKept > 0) {
      const end = a.seg[stableKept];
      if (end > this.wetDrawn) {
        const ctx = this.wetCtx;
        this.setLiveT(ctx);
        ctx.fillStyle = color;
        ctx.beginPath();
        roundOutline(a, this.wetDrawn, end, ctx);
        ctx.fill();
        this.wetDrawn = end;
        this.wetHasInk = true;
      }
    }
  }

  private renderOverlay() {
    const ctx = this.liveCtx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.live.width, this.live.height);
    if (!this.W) return;
    const { s, dpr } = this;
    const ox = this.ox;
    const oy = this.oy;
    const accent = this.colors.accent;

    // Tail of the live stroke (+ predicted points): the part that may still change.
    const st = this.cur;
    if (st && !this.snapped && st.tool !== "highlighter") {
      const buf = this.predicted.length ? computeSamples(st.points, st.points.length, styleFor(st), false, s, this.bufB, this.predicted) : this.bufA;
      this.setLiveT(ctx);
      ctx.fillStyle = this.resolveColor(st.color);
      ctx.beginPath();
      roundOutline(buf, this.wetDrawn, buf.n - 1, ctx);
      ctx.fill();
    }
    const draft = this.snapped || this.shapeDraft;
    if (draft) {
      this.setLiveT(ctx);
      this.strokeShape(ctx, draft);
    }
    // Selection being moved/scaled: draw the selected items transformed.
    if (this.selected.size) {
      const box = this.selectionBox();
      const [dx, dy] = this.dragDelta;
      const f = this.scaleF;
      if (this.selMode && box) {
        const tf = (sh: number) =>
          ctx.setTransform(dpr * s * f, 0, 0, dpr * s * f, dpr * (ox + (box.x + dx - box.x * f) * s), dpr * (oy + (box.y + dy - box.y * f) * s) + dpr * s * f * sh);
        for (const it of this.doc.strokes) {
          if (!this.selected.has(it.id)) continue;
          tf(this.shift(it));
          ctx.globalAlpha = it.tool === "highlighter" ? 0.4 : 1;
          ctx.fillStyle = this.resolveColor(it.color);
          ctx.fill(strokePath(it));
        }
        ctx.globalAlpha = 1;
        for (const sp of this.doc.shapes) {
          if (!this.selected.has(sp.id)) continue;
          tf(this.shift(sp));
          this.strokeShape(ctx, sp);
        }
      }
      if (box) {
        const bx = ox + (box.x + dx) * s;
        const by = oy + (box.y + dy) * s;
        const bw = box.w * s * f;
        const bh = box.h * s * f;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.strokeStyle = accent;
        ctx.lineWidth = 1.25;
        ctx.setLineDash([5, 4]);
        ctx.strokeRect(bx - 6, by - 6, bw + 12, bh + 12);
        ctx.setLineDash([]);
        ctx.fillStyle = accent;
        ctx.beginPath();
        ctx.arc(bx + bw + 6, by + bh + 6, 7, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = "#fff";
        ctx.lineWidth = 2;
        ctx.stroke();
        this.placeSelPill(bx + bw / 2, by - 6);
      }
    } else this.selPill.hidden = true;

    if (this.lasso && this.lasso.length > 1) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.beginPath();
      this.lasso.forEach(([x, y], i) => {
        const sx = ox + x * s;
        const sy = oy + y * s;
        i ? ctx.lineTo(sx, sy) : ctx.moveTo(sx, sy);
      });
      ctx.fillStyle = accent + "14";
      ctx.fill();
      ctx.strokeStyle = accent;
      ctx.lineWidth = 1.25;
      ctx.setLineDash([4, 4]);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    if (this.cursor && this.activeTool() === "eraser") {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const r = SIZES.eraser[prefs.size.eraser ?? 1];
      ctx.beginPath();
      ctx.arc(this.cursor[0], this.cursor[1], r, 0, Math.PI * 2);
      ctx.strokeStyle = this.colors.text2;
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = "rgba(127,127,127,.08)";
      ctx.fill();
    }
  }

  private get wetCtx(): CanvasRenderingContext2D {
    if (!this.wetCtxCache) {
      let ctx: CanvasRenderingContext2D | null = null;
      if (lowLatencyAllowed()) {
        lowLatencyProbe(false);
        ctx = this.wet.getContext("2d", { desynchronized: true } as CanvasRenderingContext2DSettings);
      }
      this.wetCtxCache = ctx ?? this.wet.getContext("2d")!;
    }
    return this.wetCtxCache;
  }

  private clearWet() {
    if (!this.wetHasInk && !this.wetCtxCache) return;
    this.wetCtx.setTransform(1, 0, 0, 1, 0, 0);
    this.wetCtx.clearRect(0, 0, this.wet.width, this.wet.height);
    this.wetHasInk = false;
  }

  private clearHlLive() {
    this.hlCtx.setTransform(1, 0, 0, 1, 0, 0);
    this.hlCtx.clearRect(0, 0, this.hlLive.width, this.hlLive.height);
  }

  private placeSelPill(cx: number, top: number) {
    const pill = this.selPill;
    pill.hidden = !!this.selMode;
    if (pill.hidden) return;
    const w = pill.offsetWidth || 96;
    pill.style.left = Math.max(8, Math.min(this.W - w - 8, cx - w / 2)) + "px";
    pill.style.top = Math.max(64, top - 54) + "px";
  }

  private onScroll() {
    this.scrollTop = this.host.pane.scrollTop;
    this.scrollLeft = this.host.pane.scrollLeft;
    this.scheduleTiles();
    if (this.cur && this.wetHasInk) {
      // The wet canvas is in viewport space: redraw the live stroke at the new offset.
      this.clearWet();
      this.wetDrawn = 0;
    }
    if (this.drawing) this.requestFrame();
  }

  // ---------- text boxes ----------
  private textFontPx(t: InkText): number {
    return t.em ? t.em * this.bodyFont : t.size * this.s;
  }

  private renderTexts() {
    const keep = new Set(this.doc.texts.map((t) => t.id));
    for (const [id, el] of this.textEls) {
      if (!keep.has(id)) {
        el.remove();
        this.textEls.delete(id);
      }
    }
    this.textsEl.hidden = !prefs.visible;
    for (const t of this.doc.texts) {
      let el = this.textEls.get(t.id);
      if (!el) {
        el = h(`<div class="ink-text md-body" data-id="${esc(t.id)}" spellcheck="false"></div>`);
        this.textEls.set(t.id, el);
        this.textsEl.append(el);
      }
      if (this.editingText !== t.id) this.fillText(el, t);
      el.dataset.font = t.font;
      el.style.color = t.color === "auto" ? "" : t.color;
      el.classList.toggle("selected", this.selected.has(t.id));
      el.classList.toggle("orphan", this.place(t).how === "orphan");
    }
    this.renderTextsPosition();
  }

  /** Show a text box's content: rendered markdown like the note body, or plain text. */
  private fillText(el: HTMLElement, t: InkText) {
    if (el.dataset.src === t.text && el.dataset.rendered === "1") return;
    const md = t.md !== false && t.font === "ui";
    const key = (themeIsDark() ? "d:" : "l:") + t.text;
    const cached = md ? mdCache.get(key) : undefined;
    if (cached != null) {
      el.innerHTML = cached;
      el.dataset.rendered = "1";
    } else {
      el.textContent = t.text;
      el.dataset.rendered = md ? "0" : "1";
      if (md) void this.renderMd(t.text, key);
    }
    el.dataset.src = t.text;
    el.classList.toggle("plain", el.dataset.rendered !== "1" || !md);
  }

  private async renderMd(text: string, key: string) {
    try {
      const mod = renderMod ?? (await loadRenderer());
      const root = await mod.renderMarkdown(text, {
        notePath: this.host.path(),
        vaultRoot: "",
        theme: themeIsDark() ? "dark" : "light",
        resolveLink: () => null,
        onOpenNote: () => {},
        onOpenTag: () => {},
        onToggleTask: () => {},
      });
      root.querySelectorAll("input").forEach((i) => i.setAttribute("disabled", ""));
      if (mdCache.size > 300) mdCache.clear();
      mdCache.set(key, root.innerHTML);
    } catch {
      mdCache.set(key, esc(text).replace(/\n/g, "<br>"));
    }
    for (const t of this.doc.texts) {
      if (t.text !== text || this.editingText === t.id) continue;
      const el = this.textEls.get(t.id);
      if (el) {
        el.dataset.src = "";
        this.fillText(el, t);
      }
    }
    this.renderTextsPosition();
  }

  private renderTextsPosition() {
    const { s } = this;
    const [dx, dy] = this.dragDelta;
    const box = this.selMode ? this.selectionBox() : null;
    const docW = this.doc.width || ((this.host.root()?.clientWidth ?? 760) * this.vk) / s;
    for (const t of this.doc.texts) {
      const el = this.textEls.get(t.id);
      if (!el) continue;
      let x = t.x;
      let y = t.y + this.shift(t);
      let fs = this.textFontPx(t);
      if (box && this.selected.has(t.id)) {
        const f = this.scaleF;
        x = box.x + dx + (x - box.x) * f;
        y = box.y + dy + (y - box.y) * f;
        fs *= f;
      }
      el.style.left = this.bodyLeft + x * s + "px";
      el.style.top = this.bodyTop + y * s + "px";
      el.style.fontSize = fs + "px";
      // Wrap at the note's right edge (or give margin notes a sensible width).
      el.style.maxWidth = Math.max(Math.max(160, t.w * s), (docW - x) * s) + "px";
    }
  }

  private openText(t: InkText, caretAtEnd = true) {
    this.editingText = t.id;
    this.renderTexts();
    const el = this.textEls.get(t.id)!;
    el.textContent = t.text;
    el.dataset.rendered = "0";
    el.dataset.src = "";
    el.classList.add("plain");
    el.contentEditable = "plaintext-only";
    if (el.contentEditable !== "plaintext-only") el.contentEditable = "true";
    el.classList.add("editing");
    el.focus();
    const r = document.createRange();
    r.selectNodeContents(el);
    r.collapse(!caretAtEnd);
    getSelection()?.removeAllRanges();
    getSelection()?.addRange(r);
    const finish = () => {
      el.removeEventListener("blur", finish);
      el.removeEventListener("keydown", onKey);
      el.removeEventListener("paste", onPaste);
      el.contentEditable = "false";
      el.classList.remove("editing");
      this.editingText = null;
      const text = el.innerText.replace(/\n$/, "");
      const idx = this.doc.texts.findIndex((x) => x.id === t.id);
      if (idx < 0) return;
      const prev = this.doc.texts[idx];
      if (!text.trim()) {
        if (prev.text) this.pushHistory();
        this.doc.texts = this.doc.texts.filter((x) => x.id !== t.id);
      } else if (text !== prev.text) {
        this.pushHistory();
        const w = el.offsetWidth / this.s;
        this.doc.texts = this.doc.texts.map((x) => (x.id === t.id ? { ...x, text, w } : x));
      }
      this.changed();
    };
    const onKey = (e: KeyboardEvent) => {
      e.stopPropagation();
      if (e.key === "Escape" || (e.key === "Enter" && (e.ctrlKey || e.metaKey))) {
        e.preventDefault();
        el.blur();
      }
    };
    // Paste as plain text (contenteditable=true fallback would keep foreign HTML).
    const onPaste = (e: ClipboardEvent) => {
      const txt = e.clipboardData?.getData("text/plain");
      if (txt == null) return;
      e.preventDefault();
      document.execCommand("insertText", false, txt);
    };
    el.addEventListener("blur", finish);
    el.addEventListener("keydown", onKey);
    el.addEventListener("paste", onPaste);
  }

  private textAt(x: number, y: number): InkText | undefined {
    for (let i = this.doc.texts.length - 1; i >= 0; i--) {
      const t = this.doc.texts[i];
      const el = this.textEls.get(t.id);
      const w = el ? el.offsetWidth / this.s : t.w;
      const hh = el ? el.offsetHeight / this.s : t.size * 1.7;
      const ty = t.y + this.shift(t);
      const pad = 6 / this.s;
      if (x >= t.x - pad && x <= t.x + w + pad && y >= ty - pad && y <= ty + hh + pad) return t;
    }
    return undefined;
  }

  // ---------- history & persistence ----------
  private snapshot(): Snapshot {
    return { strokes: this.doc.strokes.slice(), texts: this.doc.texts.slice(), shapes: this.doc.shapes.slice() };
  }
  private pushHistory() {
    this.undoStack.push(this.snapshot());
    if (this.undoStack.length > 200) this.undoStack.shift();
    this.redoStack = [];
  }
  undo() {
    const s = this.undoStack.pop();
    if (!s) return;
    this.redoStack.push(this.snapshot());
    Object.assign(this.doc, s);
    this.selected.clear();
    this.changed(true);
  }
  redo() {
    const s = this.redoStack.pop();
    if (!s) return;
    this.undoStack.push(this.snapshot());
    Object.assign(this.doc, s);
    this.selected.clear();
    this.changed(true);
  }

  /** The document changed. `repaint` = cached tiles are stale (everything except a plain stroke commit). */
  private changed(repaint = true) {
    this.dirty = true;
    this.renderTexts();
    if (repaint) this.invalidateAllTiles();
    this.requestFrame();
    this.updateBar();
    this.scheduleSave();
  }

  /** Debounced save that never runs while the pen is down (serializing a big doc takes a few ms). */
  private scheduleSave(delay = 1200) {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = null;
      if (this.pointerId != null || this.editingText) {
        this.scheduleSave(600);
        return;
      }
      const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
      if (ric) ric(() => void this.flush(), { timeout: 1500 });
      else void this.flush();
    }, delay);
  }

  async flush() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (!this.dirty || !this.loadedPath) return;
    this.dirty = false;
    const path = inkPathFor(this.loadedPath);
    this.ownWriteUntil = Date.now() + 2500;
    try {
      if (!needsSidecar(this.doc)) {
        if (this.existed) await api.deletePath(path);
        this.existed = false;
      } else {
        await api.writeNote(path, serialize(this.doc, this.rebaseFor)).catch((e) => {
          // The vault writes any file but only indexes notes; a sidecar is "not indexed" by design.
          if (!/not indexed/i.test(String(e))) throw e;
        });
        this.existed = true;
      }
      this.ownWriteUntil = Date.now() + 2500;
    } catch (e) {
      this.dirty = true;
      toast("Could not save handwriting", { kind: "error", detail: String(e) });
    }
  }

  async clearAll() {
    if (isEmpty(this.doc)) return;
    const ok = await confirmModal("Clear handwriting", "Remove all handwriting, shapes and text boxes from this note? You can undo this.", {
      ok: "Clear",
      danger: true,
    });
    if (!ok) return;
    this.pushHistory();
    this.doc.strokes = [];
    this.doc.texts = [];
    this.doc.shapes = [];
    this.selected.clear();
    this.changed();
  }

  // ---------- draw mode ----------
  setDrawing(on: boolean) {
    if (on === this.drawing) return;
    if (on && this.host.mode() === "edit") this.host.setMode("read");
    this.drawing = on;
    this.host.pane.classList.toggle("inking", on);
    this.stickyEl.classList.toggle("on", on);
    if (on && !prefs.visible) {
      prefs.visible = true;
      savePrefs();
      this.renderTexts();
      this.invalidateAllTiles();
    }
    if (this.wantPage() !== this.pageOn) this.relayout(); // a blank note becomes a page while drawing
    if (on) {
      this.measure(false);
      this.fitBar();
    } else {
      if (this.editingText) this.textEls.get(this.editingText)?.blur();
      this.selected.clear();
      this.lasso = null;
      this.cursor = null;
      this.closePopovers();
      this.renderTexts();
      void this.flush();
      this.sizeLiveCanvases();
    }
    this.updateBar();
    this.requestFrame();
    document.dispatchEvent(new CustomEvent("ink-mode", { detail: on }));
  }

  setVisible(v: boolean) {
    prefs.visible = v;
    savePrefs();
    if (!v && this.drawing) this.setDrawing(false);
    this.renderTexts();
    this.invalidateAllTiles();
    this.updateBar();
  }

  activeTool(): InkTool {
    return this.tempEraser ? "eraser" : prefs.tool;
  }

  setTool(t: InkTool) {
    if (prefs.tool === t && t === "eraser") {
      prefs.partial = !prefs.partial;
      toast(prefs.partial ? "Precise eraser: erases only what you touch" : "Stroke eraser: erases whole strokes", { ms: 1800 });
    }
    if (prefs.tool === t && t === "shape") this.togglePopover("shape");
    if (prefs.collapsed && prefs.tool === t) {
      prefs.collapsed = false;
      this.bar.classList.remove("collapsed");
    }
    prefs.tool = t;
    savePrefs();
    if (t !== "lasso" && this.selected.size) {
      this.selected.clear();
      this.renderTexts();
    }
    this.updateBar();
    this.requestFrame();
  }

  // ---------- pointer input ----------
  private onPanePointerDown(e: PointerEvent) {
    if (this.drawing || e.pointerType !== "pen" || this.host.mode() === "edit" || !this.host.active()) return;
    if ((e.target as HTMLElement).closest("a, button, input, textarea, .mm-tools, .cm-editor")) return;
    e.preventDefault();
    e.stopPropagation();
    this.setDrawing(true);
    this.onDown(e);
  }

  private isPalm(e: PointerEvent) {
    // Large contact patches are palms / side of the hand.
    return e.pointerType === "touch" && (e.width > 44 || e.height > 44) && e.width * e.height > 1800;
  }

  private onDown(e: PointerEvent) {
    if (!this.drawing) return;
    if (e.pointerType === "pen") this.lastPenTs = e.timeStamp;
    if (e.pointerType === "touch") {
      e.preventDefault();
      // Palm rejection: while the pen writes or hovers (and just after), and for big contact patches.
      if (this.pointerType === "pen" || this.isPalm(e) || (prefs.penOnly && e.timeStamp - this.lastPenTs < 500)) {
        this.ignored.add(e.pointerId);
        return;
      }
      if (prefs.penOnly || this.touches.size > 0 || this.pointerId != null) {
        this.touchDown(e);
        return;
      }
    }
    if (e.pointerType === "pen") {
      if (!prefs.penSeen) {
        prefs.penSeen = true;
        prefs.penOnly = true;
        savePrefs();
        toast("Stylus detected: fingers now scroll, pinch to zoom", { ms: 2600 });
        this.updateBar();
      }
      // A finger stroke (or gesture) in progress loses to the pen.
      if (this.pointerId != null && this.pointerType === "touch") this.abortActive();
      this.touches.clear();
      this.gesture = null;
      cancelAnimationFrame(this.inertiaRaf);
    }
    if (this.pointerId != null) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.preventDefault();
    cancelAnimationFrame(this.inertiaRaf);
    if (this.editingText) {
      // First tap outside an open text box just closes it.
      this.textEls.get(this.editingText)?.blur();
      if (prefs.tool === "text") return;
    }
    this.ensureWidth();
    this.measure(false);
    try {
      this.live.setPointerCapture(e.pointerId);
    } catch {
      /* capture is best-effort */
    }
    this.pointerId = e.pointerId;
    this.pointerType = e.pointerType;
    this.lastTs = e.timeStamp;
    this.lastXY = [e.clientX, e.clientY];
    if (e.pointerType === "touch") this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY, t: e.timeStamp });
    // Pen eraser end, or the barrel button held: erase temporarily (like Samsung Notes / GoodNotes).
    this.tempEraser = e.pointerType === "pen" && ((e.buttons & 32) !== 0 || e.button === 5 || (e.buttons & 2) !== 0);
    const [x, y] = this.toRef(e.clientX, e.clientY);
    const tool = this.activeTool();
    this.closePopovers();

    if (tool === "eraser") {
      this.erasing = true;
      this.eraseChanged = false;
      this.eraseLast = null;
      this.cursor = [e.clientX - this.paneLeft, e.clientY - this.paneTop];
      this.eraseTo(x, y);
      this.requestFrame();
      return;
    }
    if (tool === "lasso") {
      const box = this.selectionBox();
      if (box && this.selected.size) {
        const hx = box.x + box.w;
        const hy = box.y + box.h;
        const grab = (e.pointerType === "mouse" ? 14 : 26) / this.s;
        if (Math.hypot(x - hx - 6 / this.s, y - hy - 6 / this.s) < grab) {
          this.selMode = "scale";
          this.dragFrom = [x, y];
          this.scaleF = 1;
          this.hideSelected(true);
          return;
        }
        const pad = 10 / this.s;
        if (x >= box.x - pad && x <= hx + pad && y >= box.y - pad && y <= hy + pad) {
          this.selMode = "move";
          this.dragFrom = [x, y];
          this.dragDelta = [0, 0];
          this.hideSelected(true);
          return;
        }
      }
      if (this.selected.size) {
        this.selected.clear();
        this.renderTexts();
      }
      this.lasso = [[x, y]];
      this.requestFrame();
      return;
    }
    if (tool === "text") {
      const hit = this.textAt(x, y);
      if (hit) {
        // Drag to move; a tap without movement edits.
        this.selected = new Set([hit.id]);
        this.selMode = "move";
        this.dragFrom = [x, y];
        this.dragDelta = [0, 0];
        this.textTap = hit.id;
        this.hideSelected(true);
        return;
      }
      this.releasePointer();
      const em = SIZES.text[prefs.size.text ?? 1] ?? 1;
      const fontRef = (em * this.bodyFont) / this.s;
      const ty = y - (fontRef * 1.72) / 2;
      const t: InkText = {
        id: uid(),
        x,
        y: ty,
        w: 0,
        text: "",
        color: prefs.color.text ?? "auto",
        size: fontRef,
        em,
        md: true,
        font: "ui",
        anchor: this.anchorAt(ty),
      };
      this.doc.texts = [...this.doc.texts, t];
      this.renderTexts();
      // Focus after the pointer sequence so the soft keyboard opens reliably.
      setTimeout(() => this.openText(t), 0);
      return;
    }
    if (tool === "shape") {
      const sizeIdx = prefs.size.shape ?? 1;
      this.shapeDraft = {
        id: uid(),
        kind: prefs.shape,
        x1: x,
        y1: y,
        x2: x,
        y2: y,
        color: prefs.color.shape ?? "auto",
        size: SIZES.shape[sizeIdx] / this.penScale(),
        anchor: this.anchorAt(y),
      };
      return;
    }
    // Pen / marker / highlighter.
    const t = tool as Tool;
    const sim = e.pointerType !== "pen" || !e.pressure;
    this.t0 = e.timeStamp;
    if (this.wetHasInk) this.clearWet();
    cancelAnimationFrame(this.wetClearRaf);
    this.wetDrawn = 0;
    this.predicted = [];
    this.cur = {
      id: uid(),
      tool: t,
      color: prefs.color[t] ?? "auto",
      size: SIZES[t][prefs.size[t] ?? 1] / this.penScale(),
      points: [this.samplePt(e, x, y, sim)],
      sim,
    };
    this.snapped = null;
    this.holdAt = [e.clientX, e.clientY];
    this.armHold();
    this.requestFrame();
  }

  private samplePt(ev: PointerEvent, x: number, y: number, sim: boolean): Pt {
    const p = sim ? 0.5 : ev.pressure || 0.02;
    const t = Math.max(0, ev.timeStamp - this.t0);
    if (ev.pointerType !== "pen") return [x, y, p, t];
    // Pen tilt (0 = upright, 1 = flat), used by the marker nib.
    let tilt = 0;
    const alt = (ev as PointerEvent & { altitudeAngle?: number }).altitudeAngle;
    if (typeof alt === "number" && alt > 0) tilt = 1 - alt / (Math.PI / 2);
    else if (ev.tiltX || ev.tiltY) tilt = Math.min(1, Math.hypot(ev.tiltX || 0, ev.tiltY || 0) / 90);
    return tilt > 0.02 ? [x, y, p, t, Math.round(tilt * 100) / 100] : [x, y, p, t];
  }

  private releasePointer() {
    if (this.pointerId != null) {
      try {
        this.live.releasePointerCapture(this.pointerId);
      } catch {
        /* ignore */
      }
    }
    this.pointerId = null;
    this.pointerType = "";
  }

  /** Drop whatever the active pointer was doing (no history entry). */
  private abortActive(keepTouch = false) {
    if (this.pointerId != null && !keepTouch) this.touches.delete(this.pointerId);
    this.releasePointer();
    if (this.holdTimer) clearTimeout(this.holdTimer);
    this.cur = null;
    this.snapped = null;
    this.shapeDraft = null;
    this.lasso = null;
    if (this.erasing) {
      this.erasing = false;
      if (this.eraseChanged) this.eraseDone();
    }
    if (this.selMode) {
      this.selMode = null;
      this.dragDelta = [0, 0];
      this.scaleF = 1;
      this.hideSelected(false);
    }
    this.clearWet();
    this.clearHlLive();
    this.requestFrame();
  }

  private armHold() {
    if (this.holdTimer) clearTimeout(this.holdTimer);
    this.holdTimer = window.setTimeout(() => {
      if (!this.cur || this.snapped || this.cur.tool === "highlighter") return;
      const r = recognize(this.cur.points);
      if (!r) return;
      this.snapped = {
        id: uid(),
        kind: r.kind,
        x1: r.x1,
        y1: r.y1,
        x2: r.x2,
        y2: r.y2,
        color: this.cur.color,
        size: Math.max(1.2, this.cur.size * 0.85),
      };
      if (navigator.vibrate) navigator.vibrate(8);
      this.clearWet();
      this.requestFrame();
    }, 520);
  }

  /** Feed every new (coalesced) sample of an event; duplicates from rawupdate/move are skipped. */
  private ingest(e: PointerEvent) {
    const list = typeof e.getCoalescedEvents === "function" ? e.getCoalescedEvents() : [];
    if (list.length) for (const ev of list) this.addSample(ev);
    else this.addSample(e);
  }

  private addSample(ev: PointerEvent) {
    const ts = ev.timeStamp;
    if (ts < this.lastTs || (ts === this.lastTs && ev.clientX === this.lastXY[0] && ev.clientY === this.lastXY[1])) return;
    this.lastTs = ts;
    this.lastXY = [ev.clientX, ev.clientY];
    const [x, y] = this.toRef(ev.clientX, ev.clientY);
    if (this.cur) {
      if (this.snapped) return;
      this.cur.points.push(this.samplePt(ev, x, y, !!this.cur.sim));
    } else if (this.erasing) this.eraseTo(x, y);
    else if (this.lasso) this.lasso.push([x, y]);
  }

  private onRaw(e: PointerEvent) {
    if (!this.drawing || e.pointerId !== this.pointerId) return;
    if (!this.cur && !this.erasing && !this.lasso) return;
    this.ingest(e);
    this.requestFrame();
  }

  private onMove(e: PointerEvent) {
    if (!this.drawing) return;
    if (e.pointerType === "pen") this.lastPenTs = e.timeStamp;
    if (this.ignored.has(e.pointerId)) return;
    if (e.pointerType === "touch" && this.touches.has(e.pointerId) && this.pointerId !== e.pointerId) {
      this.touchMove(e);
      return;
    }
    if (this.pointerId == null) {
      if (this.activeTool() === "eraser" && e.pointerType !== "touch") {
        this.cursor = [e.clientX - this.paneLeft, e.clientY - this.paneTop];
        this.requestFrame();
      }
      return;
    }
    if (e.pointerId !== this.pointerId) return;
    this.ingest(e);
    const tool = this.activeTool();
    if (tool === "eraser") {
      this.cursor = [e.clientX - this.paneLeft, e.clientY - this.paneTop];
      this.requestFrame();
      return;
    }
    const [x, y] = this.toRef(e.clientX, e.clientY);
    if (this.selMode === "move") {
      this.dragDelta = [x - this.dragFrom[0], y - this.dragFrom[1]];
      if (Math.hypot(this.dragDelta[0] * this.s, this.dragDelta[1] * this.s) > 5) this.textTap = null;
      this.renderTextsPosition();
      this.requestFrame();
      return;
    }
    if (this.selMode === "scale") {
      const box = this.selectionBox()!;
      const f = Math.max(0.15, Math.min(8, (x - box.x) / Math.max(1, box.w)));
      const g = Math.max(0.15, Math.min(8, (y - box.y) / Math.max(1, box.h)));
      this.scaleF = Math.max(f, g);
      this.renderTextsPosition();
      this.requestFrame();
      return;
    }
    if (this.lasso) {
      this.requestFrame();
      return;
    }
    if (this.shapeDraft) {
      let [x2, y2] = [x, y];
      if (e.shiftKey) {
        const d = this.shapeDraft;
        if (d.kind === "rect" || d.kind === "ellipse") {
          const m = Math.max(Math.abs(x2 - d.x1), Math.abs(y2 - d.y1));
          x2 = d.x1 + Math.sign(x2 - d.x1 || 1) * m;
          y2 = d.y1 + Math.sign(y2 - d.y1 || 1) * m;
        } else {
          const a = Math.round(Math.atan2(y2 - d.y1, x2 - d.x1) / (Math.PI / 4)) * (Math.PI / 4);
          const L = Math.hypot(x2 - d.x1, y2 - d.y1);
          x2 = d.x1 + Math.cos(a) * L;
          y2 = d.y1 + Math.sin(a) * L;
        }
      }
      this.shapeDraft = { ...this.shapeDraft, x2, y2 };
      this.requestFrame();
      return;
    }
    if (this.cur) {
      if (this.snapped) {
        if (this.snapped.kind === "line") this.snapped = { ...this.snapped, x2: x, y2: y };
        this.requestFrame();
        return;
      }
      // Predicted samples only extend the preview tail; capped so a sudden stop never overshoots.
      const pred = typeof e.getPredictedEvents === "function" ? e.getPredictedEvents() : [];
      this.predicted = [];
      const sim = !!this.cur.sim;
      const lastPt = this.cur.points[this.cur.points.length - 1];
      const cap = 14 / this.s;
      for (let i = 0; i < pred.length && i < 3; i++) {
        const ev = pred[i];
        const [px, py] = this.toRef(ev.clientX, ev.clientY);
        if (Math.hypot(px - lastPt[0], py - lastPt[1]) > cap) break;
        this.predicted.push(this.samplePt(ev, px, py, sim));
      }
      if (Math.hypot(e.clientX - this.holdAt[0], e.clientY - this.holdAt[1]) > 5) {
        this.holdAt = [e.clientX, e.clientY];
        this.armHold();
      }
      this.requestFrame();
    }
  }

  private onUp(e: PointerEvent, cancelled = false) {
    if (this.ignored.delete(e.pointerId)) return;
    if (e.pointerType === "touch" && this.touches.has(e.pointerId) && this.pointerId !== e.pointerId) {
      this.touchUp(e);
      return;
    }
    if (e.pointerId !== this.pointerId) return;
    const wasTouch = this.pointerType === "touch";
    this.releasePointer();
    this.touches.delete(e.pointerId);
    if (this.holdTimer) clearTimeout(this.holdTimer);
    this.predicted = [];
    const tool = this.activeTool();
    this.tempEraser = false;

    if (tool === "eraser" || this.erasing) {
      this.erasing = false;
      this.eraseLast = null;
      if (this.eraseChanged) this.eraseDone(false);
      if (e.pointerType !== "mouse") this.cursor = null;
      this.updateBar();
      this.requestFrame();
      return;
    }
    if (this.selMode) {
      const mode = this.selMode;
      this.selMode = null;
      if (this.textTap && mode === "move") {
        const t = this.doc.texts.find((x) => x.id === this.textTap);
        this.textTap = null;
        this.dragDelta = [0, 0];
        this.hideSelected(false);
        if (prefs.tool === "text") this.selected.clear();
        if (t) this.openText(t);
        this.requestFrame();
        return;
      }
      this.textTap = null;
      if (!cancelled) this.applySelectionTransform();
      this.dragDelta = [0, 0];
      this.scaleF = 1;
      this.hideSelected(false);
      if (prefs.tool === "text") this.selected.clear();
      this.changed();
      return;
    }
    if (this.lasso) {
      const poly = this.lasso;
      this.lasso = null;
      if (!cancelled && poly.length > 2) this.selectInPoly(poly);
      this.renderTexts();
      this.requestFrame();
      return;
    }
    if (this.shapeDraft) {
      const d = this.shapeDraft;
      this.shapeDraft = null;
      if (!cancelled && Math.hypot(d.x2 - d.x1, d.y2 - d.y1) * this.s > 4) {
        this.pushHistory();
        this.doc.shapes = [...this.doc.shapes, d];
        this.changed();
      } else this.requestFrame();
      return;
    }
    if (this.cur) {
      const st = this.cur;
      this.cur = null;
      // A cancelled finger stroke was most likely a gesture; a cancelled pen stroke is still ink.
      if (cancelled && (wasTouch || st.points.length < 3)) {
        this.clearWet();
        this.clearHlLive();
        this.requestFrame();
        return;
      }
      this.pushHistory();
      if (this.snapped) {
        const sp = { ...this.snapped, anchor: this.anchorAt(Math.min(this.snapped.y1, this.snapped.y2)) };
        this.snapped = null;
        this.doc.shapes = [...this.doc.shapes, sp];
        this.clearWet();
        this.changed();
        return;
      }
      st.anchor = this.anchorAt(st.points[0][1]);
      this.doc.strokes = [...this.doc.strokes, st];
      if (st.tool === "highlighter") setTimeout(() => this.captureHl(st), 0);
      if (this.wetCtxCache && st.points.length > 20 && ++this.wetStrokes >= 5) lowLatencyProbe(true);
      // Bake the finished stroke into the cached tiles, then drop the live copy a frame later so
      // there is never a frame without the stroke on screen.
      this.commitToTiles(st);
      this.renderOverlay();
      if (st.tool === "highlighter") this.clearHlLive();
      else {
        cancelAnimationFrame(this.wetClearRaf);
        this.wetClearRaf = requestAnimationFrame(() => {
          this.wetClearRaf = requestAnimationFrame(() => {
            this.wetClearRaf = 0;
            if (!this.cur) this.clearWet();
          });
        });
      }
      this.changed(false);
    }
  }

  // ---------- finger gestures (palm-safe): 1 finger scrolls, 2 fingers pan + pinch-zoom, 2-finger tap = undo ----------
  private touchDown(e: PointerEvent) {
    e.preventDefault();
    try {
      this.live.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    // A second finger while a finger stroke is in progress: drop that stroke, it was a gesture.
    if (this.pointerId != null && this.pointerType === "touch") {
      const first = this.touches.get(this.pointerId);
      if (first) {
        first.x = first.x0 = this.lastXY[0];
        first.y = first.y0 = this.lastXY[1];
      }
      this.abortActive(true);
    }
    cancelAnimationFrame(this.inertiaRaf);
    this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY, t: e.timeStamp });
    const { x, y } = this.avg();
    const zoom0 = this.pageOn ? this.pageZoom : state.prefs.zoom || 1;
    if (this.touches.size === 2) {
      this.gesture = { start: e.timeStamp, moved: false, dist0: this.spread(), zoom0, pinching: false, x, y };
    } else if (!this.gesture || this.touches.size === 1) {
      this.gesture = { start: e.timeStamp, moved: false, dist0: 0, zoom0, pinching: false, x, y };
    } else {
      this.gesture.x = x;
      this.gesture.y = y;
    }
    this.lastTouchT = e.timeStamp;
    this.velocity = 0;
  }

  private avg() {
    let x = 0;
    let y = 0;
    this.touches.forEach((t) => {
      x += t.x;
      y += t.y;
    });
    const n = Math.max(1, this.touches.size);
    return { x: x / n, y: y / n };
  }

  private spread() {
    const pts = Array.from(this.touches.values());
    return pts.length < 2 ? 0 : Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
  }

  private touchMove(e: PointerEvent) {
    const t = this.touches.get(e.pointerId)!;
    const g = this.gesture;
    if (!g) return;
    const evs = typeof e.getCoalescedEvents === "function" && e.getCoalescedEvents().length ? e.getCoalescedEvents() : [e];
    const last = evs[evs.length - 1];
    t.x = last.clientX;
    t.y = last.clientY;
    if (Math.hypot(t.x - t.x0, t.y - t.y0) > 10) g.moved = true;
    if (this.touches.size >= 2 && g.dist0 > 0) {
      const ratio = this.spread() / g.dist0;
      if (!g.pinching && Math.abs(ratio - 1) > 0.12) g.pinching = true;
      if (g.pinching) {
        const c = this.avg();
        if (this.pageOn) this.setPageZoom(g.zoom0 * ratio, [c.x, c.y]);
        else setZoom(g.zoom0 * ratio);
      }
    }
    const { x, y } = this.avg();
    const dy = y - g.y;
    const dx = x - g.x;
    const dt = Math.max(1, e.timeStamp - this.lastTouchT);
    if (dy) this.host.pane.scrollTop -= dy;
    if (dx && this.pageOn) this.host.pane.scrollLeft -= dx;
    g.x = x;
    this.velocity = 0.8 * (dy / dt) + 0.2 * this.velocity;
    g.y = y;
    this.lastTouchT = e.timeStamp;
  }

  private touchUp(e: PointerEvent) {
    const g = this.gesture;
    const wasTwo = this.touches.size === 2;
    this.touches.delete(e.pointerId);
    if (g && wasTwo && !g.moved && !g.pinching && e.timeStamp - g.start < 300) {
      this.undo();
      g.start = 0;
    }
    if (this.touches.size === 0) {
      this.gesture = null;
      if (Math.abs(this.velocity) > 0.05 && !g?.pinching) {
        let v = this.velocity * 16;
        const step = () => {
          this.host.pane.scrollTop -= v;
          v *= 0.95;
          if (Math.abs(v) > 0.3) this.inertiaRaf = requestAnimationFrame(step);
        };
        this.inertiaRaf = requestAnimationFrame(step);
      }
    } else if (g) {
      const c = this.avg();
      g.x = c.x;
      g.y = c.y;
      g.dist0 = 0;
    }
  }

  // ---------- eraser ----------
  /** Erase along the segment from the previous eraser position (no gaps on fast swipes). */
  private eraseTo(x: number, y: number) {
    const r = SIZES.eraser[prefs.size.eraser ?? 1] / this.s;
    const prev = this.eraseLast;
    this.eraseLast = [x, y];
    if (!prev) {
      this.eraseAt(x, y, r);
      return;
    }
    const d = Math.hypot(x - prev[0], y - prev[1]);
    const steps = Math.max(1, Math.ceil(d / (r * 0.6)));
    for (let i = 1; i <= steps; i++) this.eraseAt(prev[0] + ((x - prev[0]) * i) / steps, prev[1] + ((y - prev[1]) * i) / steps, r);
  }

  private eraseAt(x: number, y: number, r: number) {
    let changed: Item[] | null = null;
    let strokes: Stroke[] | null = null;
    for (let i = 0; i < this.doc.strokes.length; i++) {
      const st = this.doc.strokes[i];
      const p = this.place(st);
      const hit = p.rects
        ? p.rects.some((q) => x >= q.x - r && x <= q.x + q.w + r && y >= q.y - r && y <= q.y + q.h + r)
        : hits(st, x - p.dx, y - p.dy, r);
      if (!hit) {
        strokes?.push(st);
        continue;
      }
      let pieces: Stroke[] | null = null;
      if (prefs.partial && !p.rects) {
        pieces = eraseFrom(st, x - p.dx, y - p.dy, r);
        if (!pieces) {
          strokes?.push(st);
          continue;
        }
        if (st.hl)
          for (const pc of pieces) {
            delete pc.hl;
            this.recapture.push(pc);
          }
      }
      if (!strokes) strokes = this.doc.strokes.slice(0, i);
      (changed ??= []).push(st);
      if (pieces) strokes.push(...pieces);
    }
    const shapes = this.doc.shapes.filter((sp) => {
      const p = this.place(sp);
      const hit = hits(sp, x - p.dx, y - p.dy, r);
      if (hit) (changed ??= []).push(sp);
      return !hit;
    });
    const tHit = this.doc.texts.length ? this.textAt(x, y) : undefined;
    if (!changed && !tHit) return;
    if (!this.eraseChanged) {
      this.undoStack.push(this.snapshot());
      if (this.undoStack.length > 200) this.undoStack.shift();
      this.redoStack = [];
    }
    this.eraseChanged = true;
    if (strokes) this.doc.strokes = strokes;
    if (shapes.length !== this.doc.shapes.length) this.doc.shapes = shapes;
    if (tHit) {
      this.doc.texts = this.doc.texts.filter((t) => t.id !== tHit.id);
      this.renderTexts();
    }
    if (changed) this.invalidateItems(changed);
    this.dirty = true;
  }

  private eraseDone(repaint = true) {
    // Partly erased highlights: re-read which words they still cover.
    const live = new Set(this.doc.strokes);
    for (const st of this.recapture.splice(0)) if (live.has(st)) this.captureHl(st);
    this.changed(repaint);
  }

  // ---------- selection ----------
  private items(): Item[] {
    return [...this.doc.strokes, ...this.doc.shapes, ...this.doc.texts];
  }

  private selectionBox(): { x: number; y: number; w: number; h: number } | null {
    if (!this.selected.size) return null;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const it of this.items()) {
      if (!this.selected.has(it.id)) continue;
      let b = this.dispBox(it);
      if ("text" in it) {
        const el = this.textEls.get(it.id);
        if (el) b = { x: it.x, y: it.y + this.shift(it), w: el.offsetWidth / this.s, h: el.offsetHeight / this.s };
      }
      x0 = Math.min(x0, b.x);
      y0 = Math.min(y0, b.y);
      x1 = Math.max(x1, b.x + b.w);
      y1 = Math.max(y1, b.y + b.h);
    }
    return Number.isFinite(x0) ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
  }

  private selectInPoly(poly: number[][]) {
    this.selected.clear();
    for (const st of this.doc.strokes) {
      const p = this.place(st);
      if (p.rects) {
        const b = this.dispBox(st);
        if (pointInPoly(b.x + b.w / 2, b.y + b.h / 2, poly)) this.selected.add(st.id);
        continue;
      }
      const pts = st.points;
      const step = Math.max(1, Math.floor(pts.length / 24));
      let inside = 0, n = 0;
      for (let i = 0; i < pts.length; i += step, n++) if (pointInPoly(pts[i][0] + p.dx, pts[i][1] + p.dy, poly)) inside++;
      if (n && inside / n >= 0.6) this.selected.add(st.id);
    }
    for (const sp of this.doc.shapes) {
      const sh = this.shift(sp);
      if (pointInPoly((sp.x1 + sp.x2) / 2, (sp.y1 + sp.y2) / 2 + sh, poly)) this.selected.add(sp.id);
    }
    for (const t of this.doc.texts) {
      const sh = this.shift(t);
      const el = this.textEls.get(t.id);
      const w = el ? el.offsetWidth / this.s : t.w;
      const hh = el ? el.offsetHeight / this.s : t.size;
      if (pointInPoly(t.x + w / 2, t.y + sh + hh / 2, poly)) this.selected.add(t.id);
    }
  }

  private hideSelected(on: boolean) {
    const sel = this.items().filter((it) => this.selected.has(it.id));
    this.hidden = on ? new Set(this.selected) : new Set();
    this.textsEl.classList.toggle("moving", on);
    this.invalidateItems(sel);
    this.requestFrame();
  }

  private applySelectionTransform() {
    const box = this.selectionBox();
    if (!box) return;
    const [dx, dy] = this.dragDelta;
    const f = this.scaleF;
    if (!dx && !dy && f === 1) return;
    this.pushHistory();
    // Map a displayed point to where it lands; moved items are anchored afresh to the block they land on.
    const mapX = (x: number, p: Place) => box.x + dx + (x + p.dx - box.x) * f;
    const mapY = (y: number, p: Place) => box.y + dy + (y + p.dy - box.y) * f;
    const ids = new Map<string, string>();
    const moved: Stroke[] = [];
    this.doc.strokes = this.doc.strokes.map((st) => {
      if (!this.selected.has(st.id)) return st;
      const p = this.place(st);
      const pts = st.points.map((q) => [mapX(q[0], p), mapY(q[1], p), q[2], q[3], q[4]] as Pt);
      const n: Stroke = { ...st, id: uid(), size: st.size * f, points: pts, anchor: this.anchorAt(pts[0][1]) };
      delete n.hl;
      if (n.tool === "highlighter") moved.push(n);
      ids.set(st.id, n.id);
      return n;
    });
    this.doc.shapes = this.doc.shapes.map((sp) => {
      if (!this.selected.has(sp.id)) return sp;
      const p = this.place(sp);
      const [y1, y2] = [mapY(sp.y1, p), mapY(sp.y2, p)];
      const n: Shape = { ...sp, id: uid(), size: sp.size * f, x1: mapX(sp.x1, p), y1, x2: mapX(sp.x2, p), y2, anchor: this.anchorAt(Math.min(y1, y2)) };
      ids.set(sp.id, n.id);
      return n;
    });
    this.doc.texts = this.doc.texts.map((t) => {
      if (!this.selected.has(t.id)) return t;
      const p = this.place(t);
      const y = mapY(t.y, p);
      const n: InkText = { ...t, x: mapX(t.x, p), y, size: t.size * f, w: t.w * f, em: t.em ? t.em * f : t.em, anchor: this.anchorAt(y) };
      return n;
    });
    for (const st of moved) this.captureHl(st);
    this.selected = new Set(Array.from(this.selected).map((id) => ids.get(id) ?? id));
  }

  deleteSelection() {
    if (!this.selected.size) return;
    this.pushHistory();
    this.doc.strokes = this.doc.strokes.filter((x) => !this.selected.has(x.id));
    this.doc.shapes = this.doc.shapes.filter((x) => !this.selected.has(x.id));
    this.doc.texts = this.doc.texts.filter((x) => !this.selected.has(x.id));
    this.selected.clear();
    this.changed();
  }

  private duplicateSelection() {
    if (!this.selected.size) return;
    this.pushHistory();
    const off = 16 / this.s;
    const next = new Set<string>();
    const dupS = this.doc.strokes.filter((x) => this.selected.has(x.id)).map((st) => {
      const n: Stroke = { ...st, id: uid(), points: st.points.map((p) => [p[0] + off, p[1] + off, p[2], p[3], p[4]] as Pt) };
      delete n.hl; // a copy no longer covers the original words
      next.add(n.id);
      return n;
    });
    const dupSh = this.doc.shapes.filter((x) => this.selected.has(x.id)).map((sp) => {
      const n: Shape = { ...sp, id: uid(), x1: sp.x1 + off, y1: sp.y1 + off, x2: sp.x2 + off, y2: sp.y2 + off };
      next.add(n.id);
      return n;
    });
    const dupT = this.doc.texts.filter((x) => this.selected.has(x.id)).map((t) => {
      const n: InkText = { ...t, id: uid(), x: t.x + off, y: t.y + off };
      next.add(n.id);
      return n;
    });
    this.doc.strokes = [...this.doc.strokes, ...dupS];
    this.doc.shapes = [...this.doc.shapes, ...dupSh];
    this.doc.texts = [...this.doc.texts, ...dupT];
    this.selected = next;
    this.changed();
  }

  private recolorSelection(color: string) {
    this.pushHistory();
    const map = <T extends { id: string; color: string }>(arr: T[]) =>
      arr.map((x) => {
        if (!this.selected.has(x.id)) return x;
        invalidate(x as unknown as Item);
        return { ...x, color };
      });
    this.doc.strokes = map(this.doc.strokes);
    this.doc.shapes = map(this.doc.shapes);
    this.doc.texts = map(this.doc.texts);
    this.changed();
  }

  // ---------- toolbar ----------
  // One bar, three layouts picked by fitBar() from what fits the pane (never scrolls sideways):
  //   wide    every tool, inline swatches and sizes, background, undo/redo, ⋯, collapse, Done
  //   mid     colors + sizes fold into one "style" button (popover)
  //   narrow  pen / highlighter / eraser + a "more tools" popover; background moves into ⋯
  private buildBar(): HTMLElement {
    const sw = PALETTE.map(
      (c) =>
        `<button class="ink-swatch${c === "auto" ? " auto" : ""}" data-color="${c}" data-tip="${c === "auto" ? "Ink (follows theme)" : c}" aria-label="${c === "auto" ? "Theme ink" : c}" style="--c:${c === "auto" ? "var(--text)" : c}"></button>`
    ).join("");
    const sizes = [0, 1, 2].map((i) => `<button class="ink-size" data-size="${i}" data-tip="Size ${i + 1}" data-key="${i + 1}" aria-label="Size ${i + 1}"><i></i></button>`).join("");
    const bar = h(`<div class="ink-bar" role="toolbar" aria-label="Handwriting tools">
      <div class="ink-group ink-tools">${TOOL_META.map(
        (t) =>
          `<button class="ink-btn${SECONDARY.has(t.id) ? " sec" : ""}" data-tool="${t.id}" data-tip="${t.tip}" data-key="${t.key}" aria-label="${t.tip}">${icon(t.ic, 20)}</button>`
      ).join("")}<button class="ink-btn ink-tools-more" data-pop-btn="tools" data-tip="More tools" aria-label="More tools"></button></div>
      <span class="ink-div"></span>
      <div class="ink-group ink-colors">${sw}<button class="ink-swatch custom" data-pop-btn="style" data-tip="More colors" aria-label="More colors"></button></div>
      <div class="ink-group ink-sizes">${sizes}</div>
      <button class="ink-btn ink-style-btn" data-pop-btn="style" data-tip="Color and size" aria-label="Color and size"><i></i></button>
      <button class="ink-btn ink-bg-btn" data-pop-btn="bg" data-tip="Page background" aria-label="Page background">${icon("notebook", 20)}</button>
      <span class="ink-div"></span>
      <div class="ink-group ink-acts">
        <button class="ink-btn" data-act="undo" data-tip="Undo (two-finger tap)" data-key="Ctrl Z" aria-label="Undo">${icon("undo", 19)}</button>
        <button class="ink-btn" data-act="redo" data-tip="Redo" data-key="Ctrl ⇧ Z" aria-label="Redo">${icon("redo", 19)}</button>
        <button class="ink-btn" data-pop-btn="more" data-tip="More" aria-label="More">${icon("more", 20)}</button>
      </div>
      <button class="ink-btn ink-collapse" data-act="collapse" data-tip="Collapse toolbar" aria-label="Collapse toolbar">${icon("chevronDown", 18)}</button>
      <button class="ink-done" data-act="done" data-tip="Done" data-key="Esc">Done</button>
    </div>`);
    bar.addEventListener("pointerdown", (e) => e.stopPropagation());
    bar.querySelectorAll<HTMLElement>("[data-tool]").forEach((b) => (b.onclick = () => this.setTool(b.dataset.tool as InkTool)));
    bar.querySelectorAll<HTMLElement>("[data-color]").forEach((b) => (b.onclick = () => this.pickColor(b.dataset.color!)));
    bar.querySelectorAll<HTMLElement>("[data-pop-btn]").forEach((b) => (b.onclick = () => this.togglePopover(b.dataset.popBtn!, b)));
    bar.querySelectorAll<HTMLElement>("[data-size]").forEach((b) => (b.onclick = () => this.pickSize(Number(b.dataset.size))));
    const acts: Record<string, () => void> = {
      undo: () => this.undo(),
      redo: () => this.redo(),
      collapse: () => this.toggleCollapsed(),
      done: () => this.setDrawing(false),
    };
    bar.querySelectorAll<HTMLElement>("[data-act]").forEach((b) => (b.onclick = () => acts[b.dataset.act!]?.()));
    if (prefs.collapsed) bar.classList.add("collapsed");
    return bar;
  }

  private buildPops(): HTMLElement {
    const all = PALETTE.map(
      (c) =>
        `<button class="ink-swatch big${c === "auto" ? " auto" : ""}" data-color="${c}" aria-label="${c === "auto" ? "Theme ink" : c}" style="--c:${c === "auto" ? "var(--text)" : c}"></button>`
    ).join("");
    const bgs = PAGE_BGS.map((b) => {
      const css = backgroundCss(b, 9, 1, 8);
      const st = css ? `background-image:${css.image};background-size:${css.size};background-position:${css.position};background-repeat:${css.repeat}` : "";
      return `<button class="ink-bg-opt" data-bg="${b}" aria-label="${BG_LABEL[b]}"><i style="${st}"></i><span>${BG_LABEL[b]}</span></button>`;
    }).join("");
    const spacing = (Object.keys(SPACINGS) as SpacingKey[]).map((k) => `<button data-spacing="${k}">${SPACING_LABEL[k]}</button>`).join("");
    const pops = h(`<div class="ink-pops">
      <div class="ink-pop" data-pop="shape" hidden>${SHAPE_META.map(
        (s) => `<button class="ink-btn" data-shape="${s.id}" data-tip="${s.tip}" data-key="⇧ to constrain" aria-label="${s.tip}">${icon(s.ic, 20)}</button>`
      ).join("")}</div>
      <div class="ink-pop" data-pop="tools" hidden>${TOOL_META.filter((t) => SECONDARY.has(t.id))
        .map((t) => `<button class="ink-btn" data-tool="${t.id}" data-tip="${t.tip}" data-key="${t.key}" aria-label="${t.tip}">${icon(t.ic, 20)}</button>`)
        .join("")}</div>
      <div class="ink-pop ink-pop-style" data-pop="style" hidden>
        <div class="ink-pop-sizes">${[0, 1, 2].map((i) => `<button class="ink-size" data-size="${i}" aria-label="Size ${i + 1}"><i></i></button>`).join("")}</div>
        <div class="ink-pop-colors">${all}<label class="ink-swatch big custom" data-tip="Custom color"><input type="color" value="${esc(prefs.custom)}" aria-label="Custom color"></label></div>
      </div>
      <div class="ink-pop ink-pop-bg" data-pop="bg" hidden>
        <div class="ink-bg-opts">${bgs}</div>
        <div class="ink-seg" role="group" aria-label="Spacing">${spacing}</div>
      </div>
      <div class="ink-pop ink-pop-menu" data-pop="more" hidden>
        <button class="ink-row" data-more="visible">${icon("eye", 18)}<span>Hide handwriting</span></button>
        <button class="ink-row" data-more="penOnly">${icon("inkPen", 18)}<span>Only the stylus draws</span><i class="ink-check"></i></button>
        <button class="ink-row" data-more="partial">${icon("eraser", 18)}<span>Precise eraser</span><i class="ink-check"></i></button>
        <button class="ink-row" data-more="fixed">${icon("frameCorners", 18)}<span>Fixed page layout</span><i class="ink-check"></i></button>
        <button class="ink-row narrow-only" data-more="bg">${icon("notebook", 18)}<span>Page background…</span></button>
        <button class="ink-row narrow-only" data-more="collapse">${icon("chevronDown", 18)}<span>Collapse toolbar</span></button>
        <button class="ink-row danger" data-more="clear">${icon("trash", 18)}<span>Clear page</span></button>
      </div>
    </div>`);
    pops.addEventListener("pointerdown", (e) => e.stopPropagation());
    pops.querySelectorAll<HTMLElement>("[data-shape]").forEach(
      (b) =>
        (b.onclick = () => {
          prefs.shape = b.dataset.shape as ShapeKind;
          prefs.tool = "shape";
          savePrefs();
          this.closePopovers();
          this.updateBar();
        })
    );
    pops.querySelectorAll<HTMLElement>("[data-tool]").forEach(
      (b) =>
        (b.onclick = () => {
          this.closePopovers();
          this.setTool(b.dataset.tool as InkTool);
        })
    );
    pops.querySelectorAll<HTMLElement>("[data-color]").forEach(
      (b) =>
        (b.onclick = () => {
          this.pickColor(b.dataset.color!);
          this.closePopovers();
        })
    );
    pops.querySelectorAll<HTMLElement>("[data-size]").forEach((b) => (b.onclick = () => this.pickSize(Number(b.dataset.size))));
    pops.querySelectorAll<HTMLElement>("[data-bg]").forEach(
      (b) =>
        (b.onclick = () => {
          const bg = b.dataset.bg as PageBg;
          this.setPage({ background: bg === "none" ? undefined : bg });
        })
    );
    pops.querySelectorAll<HTMLElement>("[data-spacing]").forEach(
      (b) =>
        (b.onclick = () => {
          const sp = SPACINGS[b.dataset.spacing as SpacingKey];
          this.setPage({ spacing: sp === SPACINGS.m ? undefined : sp });
        })
    );
    const custom = pops.querySelector<HTMLInputElement>(".custom input")!;
    custom.addEventListener("input", () => {
      prefs.custom = custom.value;
      this.pickColor(custom.value);
    });
    const more: Record<string, () => void> = {
      visible: () => this.setVisible(!prefs.visible),
      penOnly: () => {
        prefs.penOnly = !prefs.penOnly;
        savePrefs();
        toast(prefs.penOnly ? "Fingers scroll and zoom; only the stylus draws" : "Fingers draw too", { ms: 1800 });
      },
      partial: () => {
        prefs.partial = !prefs.partial;
        savePrefs();
      },
      fixed: () => {
        const on = !this.pageOn;
        this.setPage({ fixed: on ? undefined : false });
        toast(on ? "Fixed page: the note keeps its layout on every screen" : "Page reflows to the window (ink follows its paragraphs)", { ms: 2200 });
      },
      bg: () => setTimeout(() => this.togglePopover("bg", this.bar.querySelector<HTMLElement>('[data-pop-btn="more"]')!), 0),
      collapse: () => this.toggleCollapsed(),
      clear: () => void (this.selected.size ? this.deleteSelection() : this.clearAll()),
    };
    pops.querySelectorAll<HTMLElement>("[data-more]").forEach(
      (b) =>
        (b.onclick = () => {
          this.closePopovers();
          more[b.dataset.more!]?.();
          this.updateBar();
        })
    );
    return pops;
  }

  private pickSize(i: number) {
    const k = sizeKey(prefs.tool);
    prefs.size[k] = i;
    savePrefs();
    this.updateBar();
  }

  private toggleCollapsed() {
    prefs.collapsed = !prefs.collapsed;
    savePrefs();
    this.closePopovers();
    this.updateBar();
    this.fitBar();
  }

  private pickColor(c: string) {
    if (this.selected.size) {
      this.recolorSelection(c);
      return;
    }
    let t = prefs.tool;
    if (t === "eraser" || t === "lasso") {
      t = "pen";
      prefs.tool = "pen";
    }
    prefs.color[colorKey(t)] = c;
    savePrefs();
    this.updateBar();
  }

  private togglePopover(name: string, anchor?: HTMLElement) {
    const pop = this.pops.querySelector<HTMLElement>(`[data-pop="${name}"]`);
    if (!pop) return;
    const show = pop.hidden;
    this.closePopovers();
    if (!show) return;
    const own = this.bar.querySelector<HTMLElement>(`[data-tool="${name}"]`);
    const btn = anchor ?? (own && own.offsetParent ? own : this.bar.querySelector<HTMLElement>('[data-pop-btn="tools"]'));
    pop.hidden = false;
    if (!btn) return;
    const br = btn.getBoundingClientRect();
    const sr = this.stickyEl.getBoundingClientRect();
    const bar = this.bar.getBoundingClientRect();
    const w = pop.offsetWidth;
    pop.style.left = Math.max(8, Math.min(this.W - w - 8, br.left - sr.left + br.width / 2 - w / 2)) + "px";
    pop.style.top = bar.bottom - sr.top + 8 + "px";
  }

  private closePopovers() {
    this.pops.querySelectorAll<HTMLElement>(".ink-pop").forEach((p) => (p.hidden = true));
  }

  /** Pick the toolbar layout that fits the pane: wide, mid (style popover) or narrow (tools popover too). */
  private fitBar() {
    if (!this.drawing || !this.W) return;
    const bar = this.bar;
    bar.classList.remove("mid", "narrow", "tiny");
    this.pops.classList.remove("narrow");
    if (prefs.collapsed) return;
    const avail = this.W - 12;
    if (bar.scrollWidth <= avail) return;
    bar.classList.add("mid");
    if (bar.scrollWidth <= avail) return;
    bar.classList.replace("mid", "narrow");
    this.pops.classList.add("narrow");
    if (bar.scrollWidth > avail) bar.classList.add("tiny"); // < 400px panes
  }

  updateBar() {
    const t = prefs.tool;
    const both = (sel: string) => [...this.bar.querySelectorAll<HTMLElement>(sel), ...this.pops.querySelectorAll<HTMLElement>(sel)];
    this.bar.classList.toggle("collapsed", prefs.collapsed);
    both("[data-tool]").forEach((b) => b.classList.toggle("on", b.dataset.tool === t));
    const shapeBtns = both('[data-tool="shape"]');
    const sm = SHAPE_META.find((s) => s.id === prefs.shape)!;
    shapeBtns.forEach((b) => (b.innerHTML = icon(t === "shape" ? sm.ic : "shapes", 20)));
    // "More tools" shows the secondary tool in use (or the last one used).
    if (SECONDARY.has(t)) this.lastSecondary = t;
    const more = this.bar.querySelector<HTMLElement>(".ink-tools-more")!;
    const sec = TOOL_META.find((x) => x.id === this.lastSecondary)!;
    more.innerHTML = icon(this.lastSecondary === "shape" ? sm.ic : sec.ic, 20);
    more.classList.toggle("on", SECONDARY.has(t));
    this.pops.querySelectorAll<HTMLElement>("[data-shape]").forEach((b) => b.classList.toggle("on", b.dataset.shape === prefs.shape));
    this.bar.querySelector<HTMLElement>('[data-tool="eraser"]')!.classList.toggle("precise", prefs.partial);
    const ck = colorKey(t);
    const color = prefs.color[ck] ?? "auto";
    const noColor = t === "eraser" || t === "lasso";
    let matched = false;
    both("[data-color]").forEach((b) => {
      const on = b.dataset.color === color && !noColor;
      if (on) matched = true;
      b.classList.toggle("on", on);
    });
    const custom = this.bar.querySelector<HTMLElement>(".ink-colors .custom")!;
    custom.classList.toggle("on", !matched && !noColor);
    custom.style.setProperty("--c", matched ? prefs.custom : color);
    this.bar.querySelector<HTMLElement>(".ink-colors")!.classList.toggle("dim", noColor);
    const sk = sizeKey(t);
    const sizes = SIZES[sk] ?? SIZES.pen;
    const idx = prefs.size[sk] ?? 1;
    const dotPx = (i: number) => (t === "eraser" ? 6 + i * 5 : t === "text" ? 6 + i * 4 : Math.min(16, 3 + Math.sqrt(sizes[i]) * 2.6));
    both("[data-size]").forEach((b) => {
      const i = Number(b.dataset.size);
      b.classList.toggle("on", i === idx);
      const px = dotPx(i);
      const dot = b.querySelector<HTMLElement>("i")!;
      dot.style.width = (t === "highlighter" ? px * 0.45 : px) + "px";
      dot.style.height = px + "px";
      dot.style.borderRadius = t === "highlighter" ? "2px" : "50%";
      dot.style.background = t === "eraser" ? "transparent" : "currentColor";
      dot.style.border = t === "eraser" ? "1.5px solid currentColor" : "none";
    });
    // The style button: current color at the current size.
    const sbtn = this.bar.querySelector<HTMLElement>(".ink-style-btn")!;
    const sdot = sbtn.querySelector<HTMLElement>("i")!;
    const spx = Math.max(8, Math.min(20, dotPx(idx) + 4));
    sbtn.style.setProperty("--c", noColor ? "var(--text-2)" : color === "auto" ? "var(--text)" : color);
    sdot.style.width = sdot.style.height = spx + "px";
    sdot.classList.toggle("ring", t === "eraser");
    this.bar.querySelector<HTMLElement>(".ink-sizes")!.classList.toggle("dim", t === "lasso");
    this.pops.querySelector<HTMLElement>(".ink-pop-sizes")!.classList.toggle("dim", t === "lasso");
    this.pops.querySelector<HTMLElement>(".ink-pop-colors")!.classList.toggle("dim", noColor);
    // Page background + fixed layout.
    const bg = this.doc.page?.background ?? "none";
    const sp = this.doc.page?.spacing ?? SPACINGS.m;
    this.pops.querySelectorAll<HTMLElement>("[data-bg]").forEach((b) => b.classList.toggle("on", b.dataset.bg === bg));
    this.pops.querySelectorAll<HTMLElement>("[data-spacing]").forEach((b) => b.classList.toggle("on", SPACINGS[b.dataset.spacing as SpacingKey] === sp));
    this.pops.querySelector<HTMLElement>(".ink-seg")!.classList.toggle("dim", bg === "none");
    this.bar.querySelector<HTMLElement>(".ink-bg-btn")!.classList.toggle("set", bg !== "none");
    this.pops.querySelector<HTMLElement>('[data-more="fixed"]')!.classList.toggle("checked", this.pageOn);
    const vis = this.pops.querySelector<HTMLElement>('[data-more="visible"]')!;
    vis.innerHTML = `${icon(prefs.visible ? "eyeSlash" : "eye", 18)}<span>${prefs.visible ? "Hide handwriting" : "Show handwriting"}</span>`;
    this.pops.querySelector<HTMLElement>('[data-more="penOnly"]')!.classList.toggle("checked", prefs.penOnly);
    this.pops.querySelector<HTMLElement>('[data-more="partial"]')!.classList.toggle("checked", prefs.partial);
    this.pops.querySelector<HTMLElement>('[data-more="clear"] span')!.textContent = this.selected.size ? "Delete selection" : "Clear page";
    this.pops.querySelector<HTMLElement>('[data-more="collapse"] span')!.textContent = prefs.collapsed ? "Expand toolbar" : "Collapse toolbar";
    this.bar.querySelector<HTMLElement>('[data-act="undo"]')!.toggleAttribute("disabled", !this.undoStack.length);
    this.bar.querySelector<HTMLElement>('[data-act="redo"]')!.toggleAttribute("disabled", !this.redoStack.length);
    const col = this.bar.querySelector<HTMLElement>('[data-act="collapse"]')!;
    col.dataset.tip = prefs.collapsed ? "Expand toolbar" : "Collapse toolbar";
    col.setAttribute("aria-label", col.dataset.tip);
    this.live.dataset.tool = this.activeTool();
  }

  /** Keyboard shortcuts while drawing. Returns true if handled. */
  handleKey(e: KeyboardEvent): boolean {
    if (!this.drawing || this.editingText) return false;
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    if (mod && k === "z") {
      e.shiftKey ? this.redo() : this.undo();
      return true;
    }
    if (mod && k === "y") {
      this.redo();
      return true;
    }
    if (mod || e.altKey) return false;
    if (e.key === "Escape") {
      if (this.selected.size) {
        this.selected.clear();
        this.renderTexts();
        this.requestFrame();
      } else this.setDrawing(false);
      return true;
    }
    if ((e.key === "Delete" || e.key === "Backspace") && this.selected.size) {
      this.deleteSelection();
      return true;
    }
    const tools: Record<string, InkTool> = { p: "pen", m: "marker", h: "highlighter", e: "eraser", l: "lasso", t: "text", s: "shape" };
    if (tools[k]) {
      this.setTool(tools[k]);
      return true;
    }
    if (k === "1" || k === "2" || k === "3") {
      const sk = sizeKey(prefs.tool);
      prefs.size[sk] = Number(k) - 1;
      savePrefs();
      this.updateBar();
      return true;
    }
    return false;
  }

  // ---------- export ----------
  /** The ink as an SVG overlay sized to the current content box (for HTML export). */
  toSvg(): string {
    if (isEmpty(this.doc) || !this.host.root()) return "";
    const root = this.host.root()!;
    const W = root.clientWidth;
    const H = root.scrollHeight;
    const s = this.s;
    const parts: string[] = [];
    const dark = themeIsDark();
    const tr = (it: Item) => {
      const p = this.place(it);
      return `transform="translate(${p.dx} ${p.dy})"${p.how === "orphan" ? ` opacity="${ORPHAN_ALPHA}"` : ""}`;
    };
    for (const st of this.doc.strokes) {
      if (st.tool !== "highlighter") continue;
      const rects = this.place(st).rects;
      const fill = `fill="${esc(this.resolveColor(st.color))}" opacity="${dark ? 0.4 : 0.42}"`;
      if (rects) parts.push(...rects.map((r) => `<rect ${fill} x="${r.x}" y="${r.y + r.h * 0.06}" width="${r.w}" height="${r.h * 0.88}"/>`));
      else parts.push(`<g ${tr(st)}><path ${fill} d="${strokeSvg(st)}"/></g>`);
    }
    for (const st of this.doc.strokes) {
      if (st.tool === "highlighter") continue;
      parts.push(`<g ${tr(st)}><path fill="${esc(this.resolveColor(st.color))}" d="${strokeSvg(st)}"/></g>`);
    }
    for (const sp of this.doc.shapes) {
      parts.push(
        `<g ${tr(sp)} fill="none" stroke="${esc(this.resolveColor(sp.color))}" stroke-width="${sp.size}" stroke-linecap="round" stroke-linejoin="round">${shapeSvg(sp)}</g>`
      );
    }
    for (const t of this.doc.texts) {
      const lines = t.text.split("\n");
      const fs = this.textFontPx(t) / s;
      const lh = fs * 1.72;
      parts.push(
        `<text x="${t.x}" y="${t.y + this.shift(t) + lh * 0.7}" font-size="${fs}" fill="${esc(this.resolveColor(t.color))}" font-family="Geist Variable, system-ui, sans-serif">${lines
          .map((l, i) => `<tspan x="${t.x}" dy="${i ? lh : 0}">${esc(l)}</tspan>`)
          .join("")}</text>`
      );
    }
    return `<svg class="ink-export" xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${(W * this.vk) / s} ${(H * this.vk) / s}" style="position:absolute;left:0;top:0;pointer-events:none;overflow:visible">${parts.join("")}</svg>`;
  }
}
