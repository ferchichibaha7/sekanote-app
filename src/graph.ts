// Interactive force-directed graph of the vault, rendered on a canvas.
import {
  forceSimulation, forceLink, forceManyBody, forceCollide, forceX, forceY,
  Simulation, SimulationNodeDatum, SimulationLinkDatum,
} from "d3-force";
import type { Graph } from "./api";
import "./graph.css";
import { icon } from "./ui/icons";

export interface GraphOpts {
  getGraph(): Promise<Graph>;
  theme: "dark" | "light";
  currentPath?: string | null;
  onOpen(path: string): void;
}
export interface GraphHandle {
  refresh(): Promise<void>;
  setTheme(t: "dark" | "light"): void;
  setCurrent(p: string | null): void;
  destroy(): void;
}

type Kind = "note" | "ghost" | "tag";
interface GNode extends SimulationNodeDatum {
  id: string; title: string; folder: string; kind: Kind; degree: number; tags: string[];
  r: number; color: string; fade: number; hl: number; phase: number;
}
interface GLink extends SimulationLinkDatum<GNode> { source: GNode | string; target: GNode | string }

interface Settings { local: boolean; showTags: boolean; orphans: boolean; linkDist: number; repulsion: number }
const LS_KEY = "mymind.graph.settings";
const DEFAULTS: Settings = { local: false, showTags: false, orphans: true, linkDist: 60, repulsion: 180 };
// Chart/diagram palette from DESIGN.md: orange, blue, green, amber, pink, teal, sand, gray. Never purple.
const PALETTE = ["#FF6A3D", "#5BA4F5", "#4CC38A", "#F5B83D", "#E879A6", "#7DD3C0", "#B8A58A", "#A09F9A"];

function loadSettings(): Settings {
  try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(LS_KEY) || "{}") }; } catch { return { ...DEFAULTS }; }
}
function hash(s: string): number { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return Math.abs(h); }
const DRIFT_MAX_NODES = 400;
function topFolder(f: string): string { return f.split("/")[0] || ""; }

export function mountGraph(el: HTMLElement, opts: GraphOpts): GraphHandle {
  const settings = loadSettings();
  let current = opts.currentPath ?? null;
  let raw: Graph = { nodes: [], edges: [] };
  let nodes: GNode[] = [];
  let links: GLink[] = [];
  let neighbors = new Map<string, Set<string>>();
  let colors = { text: "#EDECE9", text2: "#A09F9A", text3: "#686763", bg: "#0F0F0E", accent: "#FF6A3D", border: "#252523" };
  let font = "\"Geist Variable\", Inter, system-ui, sans-serif";
  let filter = "";
  let hover: GNode | null = null;
  let destroyed = false;

  // ---------- DOM ----------
  el.classList.add("graph-host");
  const wrap = document.createElement("div");
  wrap.className = "graph-wrap";
  const canvas = document.createElement("canvas");
  canvas.className = "graph-canvas";
  const ctx = canvas.getContext("2d")!;
  const bar = document.createElement("div");
  bar.className = "graph-toolbar";
  bar.innerHTML = `
    <div class="graph-filter">${icon("search", 13)}<input class="graph-search" type="search" placeholder="Filter" spellcheck="false" /></div>
    <button class="graph-chip" data-k="local" title="Only the current note and its neighbours">Local</button>
    <button class="graph-chip" data-k="showTags" title="Show tags as nodes">Tags</button>
    <button class="graph-chip" data-k="orphans" title="Show notes without links">Orphans</button>
    <span class="graph-sep"></span>
    <button class="graph-ib" data-act="more" title="Layout settings">${icon("more", 16)}</button>
    <div class="graph-pop" hidden>
      <label class="graph-slider"><span>Link distance</span><input type="range" data-s="linkDist" min="20" max="200" step="5"></label>
      <label class="graph-slider"><span>Repulsion</span><input type="range" data-s="repulsion" min="30" max="600" step="10"></label>
    </div>`;
  const zoomBar = document.createElement("div");
  zoomBar.className = "graph-zoom";
  zoomBar.innerHTML = `
    <button class="graph-ib" data-z="out" title="Zoom out">${icon("zoomOut", 16)}</button>
    <button class="graph-ib" data-z="in" title="Zoom in">${icon("zoomIn", 16)}</button>
    <span class="graph-sep"></span>
    <button class="graph-ib" data-z="fit" title="Fit to view (double-click background)">${icon("width", 16)}</button>`;
  const empty = document.createElement("div");
  empty.className = "graph-empty";
  empty.textContent = "No notes to show";
  wrap.append(canvas, bar, zoomBar, empty);
  el.appendChild(wrap);

  const search = bar.querySelector<HTMLInputElement>(".graph-search")!;
  const syncToolbar = () => {
    bar.querySelectorAll<HTMLButtonElement>("button[data-k]").forEach((b) => {
      b.classList.toggle("on", !!settings[b.dataset.k as keyof Settings]);
    });
    bar.querySelectorAll<HTMLInputElement>("input[data-s]").forEach((i) => {
      i.value = String(settings[i.dataset.s as "linkDist" | "repulsion"]);
    });
  };
  const save = () => localStorage.setItem(LS_KEY, JSON.stringify(settings));
  syncToolbar();

  // ---------- view transform ----------
  let W = 0, H = 0, dpr = 1;
  const view = { x: 0, y: 0, k: 1 };
  let tween: { from: typeof view; to: typeof view; t0: number } | null = null;
  const toWorld = (sx: number, sy: number) => ({ x: (sx - view.x) / view.k, y: (sy - view.y) / view.k });

  const resize = () => {
    const r = el.getBoundingClientRect();
    const firstSize = W === 0;
    W = Math.max(1, r.width); H = Math.max(1, r.height); dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    canvas.style.width = W + "px"; canvas.style.height = H + "px";
    if (firstSize) { view.x = W / 2; view.y = H / 2; }
    schedule();
  };
  const ro = new ResizeObserver(resize);
  ro.observe(el);

  // ---------- theme ----------
  const readTheme = () => {
    const cs = getComputedStyle(el);
    const v = (n: string, d: string) => cs.getPropertyValue(n).trim() || d;
    colors = {
      text: v("--text", opts.theme === "dark" ? "#e6e6ef" : "#1d1d27"),
      text2: v("--text-2", "#A09F9A"),
      text3: v("--text-3", "#686763"),
      bg: v("--bg", opts.theme === "dark" ? "#0F0F0E" : "#FBFAF8"),
      accent: v("--accent", "#FF6A3D"),
      border: v("--border", "#252523"),
    };
    font = v("--font-ui", "\"Geist Variable\", Inter, system-ui, sans-serif");
  };
  readTheme();

  // ---------- simulation ----------
  const sim: Simulation<GNode, GLink> = forceSimulation<GNode, GLink>()
    .alphaDecay(0.03)
    .velocityDecay(0.35)
    .on("tick", () => schedule());

  // Gentle idle drift so the graph feels alive. Only while visible + window focused.
  let driftOn = false;
  let visible = true;
  let focused = document.hasFocus();
  const driftForce = () => {
    if (!driftOn) return;
    const t = performance.now() * 0.0005;
    for (const n of nodes) {
      if (n.fx != null) continue;
      n.vx = (n.vx ?? 0) + Math.cos(t + n.phase) * 0.012;
      n.vy = (n.vy ?? 0) + Math.sin(t * 1.3 + n.phase) * 0.012;
    }
  };
  const updateDrift = () => {
    // Drift keeps the simulation (n-body forces + a full redraw) running every frame: only for
    // small graphs, so a big vault's graph settles and costs nothing while you look at it.
    const want = visible && focused && document.visibilityState === "visible" && !destroyed && nodes.length > 0 && nodes.length <= DRIFT_MAX_NODES;
    if (want === driftOn) return;
    driftOn = want;
    if (!dragging) sim.alphaTarget(want ? 0.003 : 0);
    if (want) sim.restart();
  };
  const applyForces = () => {
    sim
      .force("link", forceLink<GNode, GLink>(links).id((d) => d.id).distance(settings.linkDist).strength(0.6))
      .force("charge", forceManyBody<GNode>().strength(-settings.repulsion).distanceMax(900))
      .force("collide", forceCollide<GNode>().radius((d) => d.r + 4))
      .force("x", forceX<GNode>(0).strength(0.04))
      .force("y", forceY<GNode>(0).strength(0.04))
      .force("drift", driftForce);
  };

  const build = () => {
    const prev = new Map(nodes.map((n) => [n.id, n]));
    const map = new Map<string, GNode>();
    const mk = (id: string, title: string, folder: string, kind: Kind, tags: string[]): GNode => {
      const p = prev.get(id);
      const tf = topFolder(folder);
      const color = kind === "tag" ? colors.text3 : tf ? PALETTE[hash(tf) % PALETTE.length] : colors.accent;
      return {
        id, title, folder, kind, tags, degree: 0, r: 4, color,
        fade: p?.fade ?? 1, hl: p?.hl ?? 0, phase: p?.phase ?? Math.random() * Math.PI * 2,
        x: p?.x ?? (Math.random() - 0.5) * 300, y: p?.y ?? (Math.random() - 0.5) * 300,
        vx: p?.vx ?? 0, vy: p?.vy ?? 0,
      };
    };
    for (const n of raw.nodes) map.set(n.id, mk(n.id, n.title, n.folder, n.exists ? "note" : "ghost", n.tags));
    let edges = raw.edges.filter((e) => map.has(e.source) && map.has(e.target)).map((e) => ({ source: e.source, target: e.target }));
    if (settings.showTags) {
      for (const n of raw.nodes) {
        for (const t of n.tags) {
          const id = "#" + t;
          if (!map.has(id)) map.set(id, mk(id, "#" + t, "", "tag", []));
          edges.push({ source: n.id, target: id });
        }
      }
    }
    // adjacency
    const adj = new Map<string, Set<string>>();
    const add = (a: string, b: string) => { if (!adj.has(a)) adj.set(a, new Set()); adj.get(a)!.add(b); };
    for (const e of edges) { add(e.source, e.target); add(e.target, e.source); }

    let keep: Set<string> | null = null;
    if (settings.local && current && map.has(current)) {
      keep = new Set([current]);
      let frontier = [current];
      for (let d = 0; d < 2; d++) {
        const next: string[] = [];
        for (const id of frontier) for (const nb of adj.get(id) ?? []) if (!keep.has(nb)) { keep.add(nb); next.push(nb); }
        frontier = next;
      }
    }
    if (!settings.orphans) {
      for (const id of [...map.keys()]) if (!(adj.get(id)?.size) && id !== current) map.delete(id);
    }
    if (keep) for (const id of [...map.keys()]) if (!keep.has(id)) map.delete(id);
    edges = edges.filter((e) => map.has(e.source) && map.has(e.target));

    neighbors = new Map();
    for (const e of edges) {
      if (!neighbors.has(e.source)) neighbors.set(e.source, new Set());
      if (!neighbors.has(e.target)) neighbors.set(e.target, new Set());
      neighbors.get(e.source)!.add(e.target); neighbors.get(e.target)!.add(e.source);
    }
    nodes = [...map.values()];
    for (const n of nodes) {
      n.degree = neighbors.get(n.id)?.size ?? 0;
      n.r = (n.kind === "tag" ? 2.5 : 3) + Math.sqrt(n.degree) * 1.8;
    }
    links = edges;
    empty.style.display = nodes.length ? "none" : "flex";
    sim.nodes(nodes);
    applyForces();
    const isNew = prev.size === 0;
    sim.alpha(isNew ? 1 : 0.35).restart();
    if (isNew) setTimeout(() => fit(false), 450);
    updateDrift();
  };

  // ---------- render ----------
  let raf = 0;
  let dragging = false;
  function schedule() { if (!raf && !destroyed) raf = requestAnimationFrame(frame); }

  const matches = (n: GNode) => {
    if (!filter) return true;
    const f = filter.toLowerCase();
    return n.title.toLowerCase().includes(f) || n.id.toLowerCase().includes(f) || n.tags.some((t) => ("#" + t).includes(f));
  };

  function frame(now: number) {
    raf = 0;
    let animating = false;
    if (tween) {
      const t = Math.min(1, (now - tween.t0) / 350);
      const e = 1 - Math.pow(1 - t, 3);
      view.x = tween.from.x + (tween.to.x - tween.from.x) * e;
      view.y = tween.from.y + (tween.to.y - tween.from.y) * e;
      view.k = tween.from.k + (tween.to.k - tween.from.k) * e;
      if (t >= 1) tween = null; else animating = true;
    }
    const hoverSet = hover ? new Set([hover.id, ...(neighbors.get(hover.id) ?? [])]) : null;
    for (const n of nodes) {
      let target = 1;
      if (hoverSet && !hoverSet.has(n.id)) target = 0.12;
      if (filter && !matches(n)) target = Math.min(target, 0.1);
      const hlT = hover && (n === hover) ? 1 : hoverSet?.has(n.id) ? 0.6 : 0;
      n.fade += (target - n.fade) * 0.2;
      n.hl += (hlT - n.hl) * 0.2;
      if (Math.abs(target - n.fade) > 0.005 || Math.abs(hlT - n.hl) > 0.005) animating = true;
    }
    draw();
    if (animating || dragging || sim.alpha() > sim.alphaMin()) schedule();
  }

  function draw() {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const { k } = view;
    const sx = (x: number) => x * k + view.x;
    const sy = (y: number) => y * k + view.y;

    // faint dot grid that pans/zooms with the view
    let step = 28 * k;
    while (step < 14) step *= 2;
    while (step > 56) step /= 2;
    const ox = ((view.x % step) + step) % step, oy = ((view.y % step) + step) % step;
    ctx.globalAlpha = 0.07;
    ctx.fillStyle = colors.text2;
    const dot = Math.max(0.6, Math.min(1.2, 0.9 * Math.sqrt(k)));
    for (let x = ox; x < W; x += step) for (let y = oy; y < H; y += step) ctx.fillRect(x - dot / 2, y - dot / 2, dot, dot);

    // edges: hairlines, batched into one path per style (alpha quantized to 1/20) instead of a
    // stroke() per edge: thousands of edges in a big vault would otherwise dominate each frame.
    ctx.lineCap = "round";
    const edgeBuckets = new Map<number, number[]>();
    for (const l of links) {
      const s = l.source as GNode, t = l.target as GNode;
      if (s.x == null || t.x == null) continue;
      const lit = !!hover && (s === hover || t === hover);
      const aq = Math.round(Math.min(s.fade, t.fade) * 20);
      if (aq === 0) continue;
      const key = aq * 4 + (lit ? 2 : 0) + (t.kind === "tag" || s.kind === "tag" ? 1 : 0);
      let b = edgeBuckets.get(key);
      if (!b) edgeBuckets.set(key, (b = []));
      b.push(sx(s.x), sy(s.y!), sx(t.x), sy(t.y!));
    }
    for (const [key, segs] of edgeBuckets) {
      const lit = (key & 2) !== 0;
      ctx.globalAlpha = (lit ? 0.7 : 0.25) * ((key >> 2) / 20);
      ctx.strokeStyle = lit ? colors.text2 : colors.text3;
      ctx.lineWidth = lit ? 1.2 : 0.8;
      ctx.setLineDash(key & 1 ? [2, 3] : []);
      ctx.beginPath();
      for (let i = 0; i < segs.length; i += 4) { ctx.moveTo(segs[i], segs[i + 1]); ctx.lineTo(segs[i + 2], segs[i + 3]); }
      ctx.stroke();
    }
    ctx.setLineDash([]);

    // nodes: crisp, no glow. Plain (un-highlighted) notes are batched per colour + alpha.
    const dotBuckets = new Map<string, number[]>();
    for (const n of nodes) {
      if (n.x == null) continue;
      const x = sx(n.x), y = sy(n.y!);
      const r = Math.max(1.5, n.r * Math.sqrt(k)) * (1 + n.hl * 0.18);
      if (x < -50 || y < -50 || x > W + 50 || y > H + 50) continue;
      if (n.kind === "note" && n.id !== current && n.hl <= 0.02) {
        const key = `${n.color}|${Math.round(n.fade * 20)}`;
        let b = dotBuckets.get(key);
        if (!b) dotBuckets.set(key, (b = []));
        b.push(x, y, r);
        continue;
      }
      ctx.globalAlpha = n.fade;
      ctx.beginPath();
      if (n.kind === "tag") {
        ctx.fillStyle = colors.bg; ctx.strokeStyle = colors.text3; ctx.lineWidth = 1.2;
        const s = r * 0.85; ctx.rect(x - s, y - s, s * 2, s * 2); ctx.fill(); ctx.stroke();
      } else if (n.kind === "ghost") {
        ctx.globalAlpha = n.fade * 0.6;
        ctx.setLineDash([2, 2]); ctx.strokeStyle = colors.text3; ctx.lineWidth = 1;
        ctx.arc(x, y, r, 0, Math.PI * 2); ctx.stroke(); ctx.setLineDash([]);
      } else if (n.id === current) {
        ctx.fillStyle = colors.accent; ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
        // 2px ring offset in --bg, then accent
        ctx.beginPath(); ctx.strokeStyle = colors.bg; ctx.lineWidth = 2; ctx.arc(x, y, r + 1, 0, Math.PI * 2); ctx.stroke();
        ctx.beginPath(); ctx.strokeStyle = colors.accent; ctx.lineWidth = 1.5; ctx.arc(x, y, r + 2.75, 0, Math.PI * 2); ctx.stroke();
      } else {
        ctx.fillStyle = n.color; ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
        if (n.hl > 0.02) {
          ctx.globalAlpha = n.fade * n.hl;
          ctx.beginPath(); ctx.strokeStyle = n.color; ctx.lineWidth = 1;
          ctx.arc(x, y, r + 2.5, 0, Math.PI * 2); ctx.stroke();
        }
      }
    }

    for (const [key, pts] of dotBuckets) {
      const bar = key.lastIndexOf("|");
      ctx.globalAlpha = Number(key.slice(bar + 1)) / 20;
      ctx.fillStyle = key.slice(0, bar);
      ctx.beginPath();
      for (let i = 0; i < pts.length; i += 3) { ctx.moveTo(pts[i] + pts[i + 2], pts[i + 1]); ctx.arc(pts[i], pts[i + 1], pts[i + 2], 0, Math.PI * 2); }
      ctx.fill();
    }

    // labels
    ctx.textAlign = "center"; ctx.textBaseline = "top";
    const hoverSet = hover ? neighbors.get(hover.id) : null;
    for (const n of nodes) {
      if (n.x == null) continue;
      const important = n === hover || n.id === current || !!hoverSet?.has(n.id);
      const r = Math.max(1.5, n.r * Math.sqrt(k));
      if (!(important || k > 1.15 || r > 8)) continue;
      if (filter && !matches(n) && !important) continue;
      const x = sx(n.x), y = sy(n.y!);
      if (x < -100 || y < -50 || x > W + 100 || y > H + 50) continue;
      const strong = n === hover || n.id === current;
      ctx.font = `${strong ? 550 : 450} 11px ${font}`;
      const label = n.title.length > 40 ? n.title.slice(0, 38) + "…" : n.title;
      ctx.globalAlpha = n.fade * (important ? 1 : Math.min(1, (k - 0.8) * 1.6 + (r > 8 ? 0.6 : 0)));
      ctx.lineWidth = 3; ctx.strokeStyle = colors.bg; ctx.lineJoin = "round";
      ctx.strokeText(label, x, y + r + 5);
      ctx.fillStyle = strong ? colors.text : n.kind === "ghost" ? colors.text3 : colors.text2;
      ctx.fillText(label, x, y + r + 5);
    }
    ctx.globalAlpha = 1;
  }

  // ---------- fit ----------
  function fit(animate = true) {
    if (!nodes.length) return;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const n of nodes) { if (n.x == null) continue; x0 = Math.min(x0, n.x); x1 = Math.max(x1, n.x); y0 = Math.min(y0, n.y!); y1 = Math.max(y1, n.y!); }
    const pad = 60;
    const k = Math.max(0.1, Math.min(2.5, Math.min((W - pad * 2) / Math.max(1, x1 - x0), (H - pad * 2) / Math.max(1, y1 - y0))));
    const to = { k, x: W / 2 - ((x0 + x1) / 2) * k, y: H / 2 - ((y0 + y1) / 2) * k };
    if (animate) tween = { from: { ...view }, to, t0: performance.now() }; else Object.assign(view, to);
    schedule();
  }

  // ---------- interaction ----------
  const hit = (sx: number, sy: number): GNode | null => {
    const p = toWorld(sx, sy);
    let best: GNode | null = null, bd = Infinity;
    for (const n of nodes) {
      if (n.x == null) continue;
      const r = Math.max(1.5, n.r * Math.sqrt(view.k)) / view.k + 4 / view.k;
      const d = (n.x - p.x) ** 2 + (n.y! - p.y) ** 2;
      if (d < r * r && d < bd) { bd = d; best = n; }
    }
    return best;
  };
  const local = (e: PointerEvent | WheelEvent | MouseEvent) => {
    const r = canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  let down: { x: number; y: number; node: GNode | null; vx: number; vy: number; moved: boolean } | null = null;
  const onDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    const p = local(e);
    const node = hit(p.x, p.y);
    down = { x: p.x, y: p.y, node, vx: view.x, vy: view.y, moved: false };
    canvas.setPointerCapture(e.pointerId);
    tween = null;
    if (node) { node.fx = node.x; node.fy = node.y; }
  };
  const onMove = (e: PointerEvent) => {
    const p = local(e);
    if (down) {
      if (!down.moved && Math.hypot(p.x - down.x, p.y - down.y) > 4) {
        down.moved = true;
        if (down.node) { dragging = true; sim.alphaTarget(0.3).restart(); }
        canvas.classList.add("grabbing");
      }
      if (down.moved) {
        if (down.node) { const w = toWorld(p.x, p.y); down.node.fx = w.x; down.node.fy = w.y; }
        else { view.x = down.vx + (p.x - down.x); view.y = down.vy + (p.y - down.y); }
        schedule();
      }
      return;
    }
    const h = hit(p.x, p.y);
    if (h !== hover) {
      hover = h;
      canvas.style.cursor = h ? (h.kind === "ghost" ? "default" : "pointer") : "grab";
      canvas.title = h ? (h.kind === "note" ? h.id : h.kind === "ghost" ? `${h.title} (not created yet)` : `${h.title}: click to filter`) : "";
      schedule();
    }
  };
  const onUp = (e: PointerEvent) => {
    if (!down) return;
    const d = down; down = null;
    canvas.classList.remove("grabbing");
    if (d.node) {
      d.node.fx = null; d.node.fy = null;
      if (dragging) { dragging = false; sim.alphaTarget(driftOn ? 0.003 : 0); }
      if (!d.moved) {
        if (d.node.kind === "note") opts.onOpen(d.node.id);
        else if (d.node.kind === "tag") { filter = d.node.id; search.value = filter; schedule(); }
      }
    }
    try { canvas.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
  };
  const onLeave = () => { if (!down && hover) { hover = null; schedule(); } };
  const onWheel = (e: WheelEvent) => {
    e.preventDefault();
    tween = null;
    const p = local(e);
    const factor = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015));
    const k = Math.max(0.05, Math.min(8, view.k * factor));
    const w = toWorld(p.x, p.y);
    view.k = k; view.x = p.x - w.x * k; view.y = p.y - w.y * k;
    schedule();
  };
  const zoomBy = (f: number) => {
    const k = Math.max(0.05, Math.min(8, (tween ? tween.to.k : view.k) * f));
    const base = tween ? tween.to : view;
    const cx = W / 2, cy = H / 2;
    const wx = (cx - base.x) / base.k, wy = (cy - base.y) / base.k;
    tween = { from: { ...view }, to: { k, x: cx - wx * k, y: cy - wy * k }, t0: performance.now() };
    schedule();
  };
  const onDbl = (e: MouseEvent) => { const p = local(e); if (!hit(p.x, p.y)) fit(true); };

  canvas.addEventListener("pointerdown", onDown);
  canvas.addEventListener("pointermove", onMove);
  canvas.addEventListener("pointerup", onUp);
  canvas.addEventListener("pointercancel", onUp);
  canvas.addEventListener("pointerleave", onLeave);
  canvas.addEventListener("wheel", onWheel, { passive: false });
  canvas.addEventListener("dblclick", onDbl);
  canvas.style.cursor = "grab";

  // toolbar
  search.addEventListener("input", () => { filter = search.value.trim(); schedule(); });
  search.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      const m = nodes.find((n) => n.kind === "note" && matches(n));
      if (m) opts.onOpen(m.id);
    } else if (e.key === "Escape") { search.value = ""; filter = ""; schedule(); }
  });
  bar.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest("button");
    if (!b) return;
    if (b.dataset.act === "more") { pop.hidden = !pop.hidden; b.classList.toggle("on", !pop.hidden); return; }
    const key = b.dataset.k as "local" | "showTags" | "orphans" | undefined;
    if (!key) return;
    settings[key] = !settings[key];
    save(); syncToolbar(); build();
  });
  bar.addEventListener("input", (e) => {
    const i = e.target as HTMLInputElement;
    const key = i.dataset.s as "linkDist" | "repulsion" | undefined;
    if (!key) return;
    settings[key] = Number(i.value);
    save(); applyForces(); sim.alpha(0.5).restart();
  });
  const pop = bar.querySelector<HTMLDivElement>(".graph-pop")!;
  const closePop = (e: PointerEvent) => {
    if (!pop.hidden && !(e.target as HTMLElement).closest(".graph-pop, [data-act=more]")) {
      pop.hidden = true; bar.querySelector("[data-act=more]")?.classList.remove("on");
    }
  };
  document.addEventListener("pointerdown", closePop, true);
  zoomBar.addEventListener("click", (e) => {
    const z = (e.target as HTMLElement).closest<HTMLButtonElement>("button")?.dataset.z;
    if (z === "in") zoomBy(1.3); else if (z === "out") zoomBy(1 / 1.3); else if (z === "fit") fit(true);
  });
  // keep toolbar events from panning the canvas
  bar.addEventListener("pointerdown", (e) => e.stopPropagation());
  zoomBar.addEventListener("pointerdown", (e) => e.stopPropagation());
  zoomBar.addEventListener("dblclick", (e) => e.stopPropagation());

  // drift only while visible and focused
  const io = new IntersectionObserver((ents) => { visible = ents.some((x) => x.isIntersecting); updateDrift(); });
  io.observe(el);
  const onFocus = () => { focused = true; updateDrift(); };
  const onBlur = () => { focused = false; updateDrift(); };
  const onVis = () => updateDrift();
  window.addEventListener("focus", onFocus);
  window.addEventListener("blur", onBlur);
  document.addEventListener("visibilitychange", onVis);

  // ---------- handle ----------
  const refresh = async () => {
    try { raw = await opts.getGraph(); } catch (err) { console.error("graph load failed", err); raw = { nodes: [], edges: [] }; }
    if (destroyed) return;
    readTheme();
    build();
  };
  void refresh();

  return {
    refresh,
    setTheme(t) {
      opts.theme = t; readTheme();
      for (const n of nodes) {
        if (n.kind === "tag") n.color = colors.text3;
        else if (!topFolder(n.folder) && n.kind === "note") n.color = colors.accent;
      }
      schedule();
    },
    setCurrent(p) {
      const changed = p !== current;
      current = p;
      if (changed && settings.local) build(); else schedule();
    },
    destroy() {
      destroyed = true;
      driftOn = false;
      sim.stop();
      io.disconnect();
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVis);
      document.removeEventListener("pointerdown", closePop, true);
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect();
      wrap.remove();
      el.classList.remove("graph-host");
    },
  };
}
