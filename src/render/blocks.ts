// Rich fenced blocks: highlighted code, mermaid diagrams, charts, CSV tables.
import type MarkdownIt from "markdown-it";
import type { HLJSApi } from "highlight.js";
import yaml from "js-yaml";
import { escapeHtml, renderTex } from "./plugins";

type Theme = "dark" | "light";

const b64 = (s: string) => btoa(unescape(encodeURIComponent(s)));
export const unb64 = (s: string) => decodeURIComponent(escape(atob(s)));

// ---------- syntax highlighting (lazy) ----------
// highlight.js (~37 common languages) stays out of the startup bundle; renderMarkdown awaits
// loadHljs() before rendering a note that has code fences.
let hljs: HLJSApi | null = null;
let hljsLoading: Promise<void> | null = null;
export function loadHljs(): Promise<void> {
  hljsLoading ??= import("highlight.js/lib/common").then(
    (m) => void (hljs = m.default),
    (e) => {
      hljsLoading = null;
      throw e;
    }
  );
  return hljsLoading;
}

const NO_HL = new Set(["mermaid", "chart", "chartjs", "csv", "tsv", "math", "latex", "katex", "tex"]);
const FENCE_OPEN = /^[ \t]{0,3}(?:`{3,}|~{3,})[ \t]*([^\s`]*)/gm;
/** Does this source have a fenced block that would be syntax-highlighted? */
export function needsHljs(src: string): boolean {
  if (!src.includes("```") && !src.includes("~~~")) return false;
  FENCE_OPEN.lastIndex = 0;
  for (let m; (m = FENCE_OPEN.exec(src)); ) if (!NO_HL.has(m[1].toLowerCase())) return true;
  return false;
}

// ---------- fence renderer ----------
// Syntax highlighting is the most expensive part of a re-render: memoize per (language, source).
const hlCache = new Map<string, [string, string]>();

export function fences(md: MarkdownIt) {
  md.renderer.rules.fence = (tokens: any[], idx: number) => {
    const t = tokens[idx];
    const info = (t.info || "").trim();
    const lang = info.split(/\s+/)[0].toLowerCase();
    const line = t.attrGet("data-source-line") ?? "";
    const src: string = t.content;
    const sl = `data-source-line="${line}"`;

    if (lang === "mermaid") {
      return `<div class="mm-block mm-mermaid" ${sl} data-src="${b64(src)}"><div class="mm-loading"></div></div>\n`;
    }
    if (lang === "chart" || lang === "chartjs") {
      return `<div class="mm-block mm-chart" ${sl} data-kind="${lang}" data-src="${b64(src)}"></div>\n`;
    }
    if (lang === "csv" || lang === "tsv") {
      return renderCsv(src, line, lang === "tsv" ? "\t" : undefined);
    }
    if (lang === "math" || lang === "latex" || lang === "katex" || lang === "tex") {
      return `<div class="math-block" ${sl}>${renderTex(src, true)}</div>\n`;
    }

    const ck = lang + "\u0000" + src;
    const cached = hlCache.get(ck);
    let body: string;
    let label = lang;
    if (cached) [body, label] = cached;
    else if (!hljs) body = escapeHtml(src); // not loaded yet (sync callers); not cached
    else try {
      if (lang && hljs.getLanguage(lang)) {
        body = hljs.highlight(src, { language: lang, ignoreIllegals: true }).value;
      } else if (!lang && src.length < 4000) {
        const r = hljs.highlightAuto(src);
        body = (r.relevance ?? 0) > 5 ? r.value : escapeHtml(src);
        if ((r.relevance ?? 0) > 5 && r.language) label = r.language;
      } else {
        body = escapeHtml(src);
      }
    } catch {
      body = escapeHtml(src);
    }
    if (!cached && hljs) {
      if (hlCache.size > 300) hlCache.clear();
      hlCache.set(ck, [body, label]);
    }
    return (
      `<div class="mm-code" ${sl}>` +
      `<div class="mm-code-head"><span class="mm-code-lang">${escapeHtml(label || "text")}</span>` +
      `<button class="mm-copy" type="button" title="Copy code">Copy</button></div>` +
      `<pre><code class="hljs${lang ? " language-" + escapeHtml(lang) : ""}">${body}</code></pre></div>\n`
    );
  };
}

// ---------- CSV ----------
function parseCsv(text: string, delim?: string): string[][] {
  const lines = text.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
  if (!delim) {
    const head = lines.split("\n")[0] || "";
    const count = (c: string) => head.split(c).length - 1;
    delim = [",", "\t", ";", "|"].sort((a, b) => count(b) - count(a))[0];
    if (count(delim) === 0) delim = ",";
  }
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let q = false;
  for (let i = 0; i < lines.length; i++) {
    const c = lines[i];
    if (q) {
      if (c === '"' && lines[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"' && cell.trim() === "") {
      q = true;
      cell = "";
    } else if (c === delim) {
      row.push(cell.trim());
      cell = "";
    } else if (c === "\n") {
      row.push(cell.trim());
      rows.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  row.push(cell.trim());
  rows.push(row);
  return rows.filter((r) => r.some((c) => c !== ""));
}

function renderCsv(src: string, line: string, delim?: string): string {
  const rows = parseCsv(src, delim);
  if (!rows.length) return "";
  const [head, ...body] = rows;
  const width = Math.max(...rows.map((r) => r.length));
  const numeric = Array.from({ length: width }, (_, c) =>
    body.length > 0 && body.every((r) => r[c] === undefined || r[c] === "" || !isNaN(Number(r[c].replace(/[,%$€£\s]/g, ""))))
  );
  const th = Array.from({ length: width }, (_, c) =>
    `<th data-col="${c}" class="${numeric[c] ? "num" : ""}">${escapeHtml(head[c] ?? "")}<span class="sort-ind"></span></th>`
  ).join("");
  const tr = body
    .map(
      (r) =>
        `<tr>${Array.from({ length: width }, (_, c) => `<td class="${numeric[c] ? "num" : ""}">${escapeHtml(r[c] ?? "")}</td>`).join("")}</tr>`
    )
    .join("");
  return `<div class="mm-csv" data-source-line="${line}"><table class="csv-table"><thead><tr>${th}</tr></thead><tbody>${tr}</tbody></table></div>\n`;
}

export function sortCsv(th: HTMLTableCellElement) {
  const table = th.closest("table")!;
  const col = Number(th.dataset.col);
  const dir = th.dataset.dir === "asc" ? "desc" : "asc";
  table.querySelectorAll("th").forEach((h) => {
    delete (h as HTMLElement).dataset.dir;
  });
  th.dataset.dir = dir;
  const tbody = table.tBodies[0];
  const num = th.classList.contains("num");
  const val = (tr: HTMLTableRowElement) => tr.cells[col]?.textContent ?? "";
  const rows = Array.from(tbody.rows).sort((a, b) => {
    const x = val(a);
    const y = val(b);
    const r = num
      ? Number(x.replace(/[,%$€£\s]/g, "")) - Number(y.replace(/[,%$€£\s]/g, ""))
      : x.localeCompare(y, undefined, { numeric: true, sensitivity: "base" });
    return dir === "asc" ? r : -r;
  });
  rows.forEach((r) => tbody.appendChild(r));
}

// ---------- shared ----------
function cssVar(name: string, fallback: string, el: Element = document.documentElement): string {
  const v = getComputedStyle(el).getPropertyValue(name).trim();
  return v || fallback;
}

function errorBox(el: HTMLElement, title: string, msg: string) {
  el.classList.add("has-error");
  el.innerHTML = `<div class="mm-error"><div class="mm-error-title">${escapeHtml(title)}</div><pre>${escapeHtml(msg)}</pre></div>`;
}

// ---------- mermaid ----------
let mermaidMod: any = null;
let mermaidTheme: Theme | null = null;
let mermaidSeq = 0;
let mermaidQueue: Promise<unknown> = Promise.resolve();

// Chart + diagram palette (DESIGN.md): orange, blue, green, amber, pink, teal, sand, gray.
export const PALETTE = ["#FF6A3D", "#5BA4F5", "#4CC38A", "#F5B83D", "#E879A6", "#7DD3C0", "#B8A58A", "#A09F9A"];

function mix(hex: string, base: string, t: number): string {
  const p = (h: string) => {
    const n = parseInt(h.replace("#", ""), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  };
  const [r1, g1, b1] = p(hex);
  const [r2, g2, b2] = p(base);
  const c = (x: number, y: number) => Math.round(x * t + y * (1 - t)).toString(16).padStart(2, "0");
  return `#${c(r1, r2)}${c(g1, g2)}${c(b1, b2)}`;
}

async function getMermaid(theme: Theme) {
  if (!mermaidMod) mermaidMod = (await import("mermaid")).default;
  if (mermaidTheme !== theme) {
    const dark = theme === "dark";
    const font = cssVar("--font-ui", '"Geist Variable", Inter, system-ui, sans-serif');
    const base = dark ? "#0F0F0E" : "#FFFFFF";
    const scale: Record<string, string> = {};
    for (let i = 0; i < 12; i++) {
      const c = PALETTE[i % PALETTE.length];
      scale[`cScale${i}`] = mix(c, base, dark ? 0.26 : 0.2);
      scale[`cScalePeer${i}`] = mix(c, base, dark ? 0.5 : 0.45);
      scale[`cScaleLabel${i}`] = dark ? "#EDECE9" : "#1B1A19";
    }
    const pies: Record<string, string> = {};
    PALETTE.forEach((c, i) => (pies[`pie${i + 1}`] = c));
    const git: Record<string, string> = {};
    PALETTE.forEach((c, i) => (git[`git${i}`] = c));
    mermaidMod.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      theme: "base",
      fontFamily: font,
      flowchart: { curve: "basis", htmlLabels: true, padding: 16, nodeSpacing: 42, rankSpacing: 48 },
      sequence: { actorMargin: 60, boxMargin: 10, messageFontWeight: 400 },
      themeVariables: {
        ...scale,
        ...pies,
        ...git,
        ...(dark
          ? {
              darkMode: true,
              background: "transparent",
              fontFamily: font,
              fontSize: "14px",
              primaryColor: "#1E1E1C",
              primaryTextColor: "#EDECE9",
              primaryBorderColor: "#3A3936",
              secondaryColor: "#232321",
              secondaryTextColor: "#EDECE9",
              secondaryBorderColor: "#3A3936",
              tertiaryColor: "#191918",
              tertiaryTextColor: "#A09F9A",
              tertiaryBorderColor: "#2E2D2B",
              lineColor: "#686763",
              textColor: "#EDECE9",
              mainBkg: "#1E1E1C",
              nodeBorder: "#3A3936",
              nodeTextColor: "#EDECE9",
              clusterBkg: "#161615",
              clusterBorder: "#2E2D2B",
              titleColor: "#EDECE9",
              edgeLabelBackground: "#161615",
              noteBkgColor: "#2A2018",
              noteTextColor: "#F2E3D2",
              noteBorderColor: "#5C4330",
              actorBkg: "#1E1E1C",
              actorBorder: "#3A3936",
              actorTextColor: "#EDECE9",
              actorLineColor: "#3A3936",
              signalColor: "#A09F9A",
              signalTextColor: "#EDECE9",
              labelBoxBkgColor: "#1E1E1C",
              labelBoxBorderColor: "#3A3936",
              labelTextColor: "#EDECE9",
              loopTextColor: "#A09F9A",
              activationBkgColor: "#282826",
              activationBorderColor: "#4A4946",
              sectionBkgColor: "#1A1A19",
              altSectionBkgColor: "#141413",
              sectionBkgColor2: "#1A1A19",
              taskBkgColor: "#353431",
              taskBorderColor: "#4A4946",
              taskTextColor: "#EDECE9",
              taskTextLightColor: "#EDECE9",
              taskTextDarkColor: "#EDECE9",
              taskTextOutsideColor: "#A09F9A",
              activeTaskBkgColor: "#FF6A3D",
              activeTaskBorderColor: "#FF6A3D",
              doneTaskBkgColor: "#252523",
              doneTaskBorderColor: "#353431",
              critBkgColor: "#F2555A",
              critBorderColor: "#F2555A",
              gridColor: "#252523",
              todayLineColor: "#FF6A3D",
              pieStrokeColor: "#0F0F0E",
              pieOuterStrokeColor: "#0F0F0E",
              pieTitleTextColor: "#EDECE9",
              pieSectionTextColor: "#0F0F0E",
              pieLegendTextColor: "#A09F9A",
              quadrant1Fill: "#1E1E1C",
              quadrant2Fill: "#1A1A19",
              quadrant3Fill: "#161615",
              quadrant4Fill: "#1A1A19",
            }
          : {
              darkMode: false,
              background: "transparent",
              fontFamily: font,
              fontSize: "14px",
              primaryColor: "#FFFFFF",
              primaryTextColor: "#1B1A19",
              primaryBorderColor: "#D7D5CF",
              secondaryColor: "#F4F3F0",
              secondaryTextColor: "#1B1A19",
              secondaryBorderColor: "#D7D5CF",
              tertiaryColor: "#FBFAF8",
              tertiaryTextColor: "#5E5D59",
              tertiaryBorderColor: "#E7E5E0",
              lineColor: "#9A9893",
              textColor: "#1B1A19",
              mainBkg: "#FFFFFF",
              nodeBorder: "#D7D5CF",
              nodeTextColor: "#1B1A19",
              clusterBkg: "#F4F3F0",
              clusterBorder: "#E7E5E0",
              titleColor: "#1B1A19",
              edgeLabelBackground: "#FBFAF8",
              noteBkgColor: "#FFF3E8",
              noteTextColor: "#5A3A1A",
              noteBorderColor: "#F0C9A8",
              actorBkg: "#FFFFFF",
              actorBorder: "#D7D5CF",
              actorTextColor: "#1B1A19",
              actorLineColor: "#D7D5CF",
              signalColor: "#5E5D59",
              signalTextColor: "#1B1A19",
              labelBoxBkgColor: "#FFFFFF",
              labelBoxBorderColor: "#D7D5CF",
              labelTextColor: "#1B1A19",
              loopTextColor: "#5E5D59",
              activationBkgColor: "#F4F3F0",
              activationBorderColor: "#D7D5CF",
              sectionBkgColor: "#F4F3F0",
              altSectionBkgColor: "#FBFAF8",
              sectionBkgColor2: "#F4F3F0",
              taskBkgColor: "#E2E1DC",
              taskBorderColor: "#D7D5CF",
              taskTextColor: "#1B1A19",
              taskTextLightColor: "#1B1A19",
              taskTextDarkColor: "#1B1A19",
              taskTextOutsideColor: "#5E5D59",
              activeTaskBkgColor: "#F0501F",
              activeTaskBorderColor: "#F0501F",
              doneTaskBkgColor: "#ECEBE7",
              doneTaskBorderColor: "#E2E1DC",
              critBkgColor: "#D93D42",
              critBorderColor: "#D93D42",
              gridColor: "#E7E5E0",
              todayLineColor: "#F0501F",
              pieStrokeColor: "#FFFFFF",
              pieOuterStrokeColor: "#FFFFFF",
              pieTitleTextColor: "#1B1A19",
              pieSectionTextColor: "#FFFFFF",
              pieLegendTextColor: "#5E5D59",
              quadrant1Fill: "#FFFFFF",
              quadrant2Fill: "#F4F3F0",
              quadrant3Fill: "#ECEBE7",
              quadrant4Fill: "#F4F3F0",
            }),
      },
    });
    mermaidTheme = theme;
  }
  return mermaidMod;
}

const ICON_COPY = `<svg width="14" height="14" viewBox="0 0 256 256" fill="currentColor"><path d="M216,32H88a8,8,0,0,0-8,8V80H40a8,8,0,0,0-8,8V216a8,8,0,0,0,8,8H168a8,8,0,0,0,8-8V176h40a8,8,0,0,0,8-8V40A8,8,0,0,0,216,32ZM160,208H48V96H160Zm48-48H176V88a8,8,0,0,0-8-8H96V48H208Z"/></svg>`;
const ICON_EXPAND = `<svg width="14" height="14" viewBox="0 0 256 256" fill="currentColor"><path d="M216,48V96a8,8,0,0,1-16,0V67.31l-50.34,50.35a8,8,0,0,1-11.32-11.32L188.69,56H160a8,8,0,0,1,0-16h48A8,8,0,0,1,216,48ZM106.34,138.34,56,188.69V160a8,8,0,0,0-16,0v48a8,8,0,0,0,8,8H96a8,8,0,0,0,0-16H67.31l50.35-50.34a8,8,0,0,0-11.32-11.32Z"/></svg>`;
const ICON_CLOSE = `<svg width="16" height="16" viewBox="0 0 256 256" fill="currentColor"><path d="M205.66,194.34a8,8,0,0,1-11.32,11.32L128,139.31,61.66,205.66a8,8,0,0,1-11.32-11.32L116.69,128,50.34,61.66A8,8,0,0,1,61.66,50.34L128,116.69l66.34-66.35a8,8,0,0,1,11.32,11.32L139.31,128Z"/></svg>`;

function diagramTools(): string {
  return (
    `<div class="mm-tools">` +
    `<button type="button" class="mm-tool" data-act="copy-src" title="Copy source">${ICON_COPY}</button>` +
    `<button type="button" class="mm-tool" data-act="fullscreen" title="Open fullscreen">${ICON_EXPAND}</button>` +
    `</div>`
  );
}

/** Fullscreen viewer for a rendered diagram: fit to screen, drag to pan, wheel to zoom, Esc to close. */
export function openDiagramFullscreen(block: HTMLElement) {
  const svg = block.querySelector<SVGSVGElement>(".mm-mermaid-inner > svg");
  if (!svg) return;
  const clone = svg.cloneNode(true) as SVGSVGElement;
  const vb = svg.viewBox?.baseVal;
  const box = svg.getBoundingClientRect();
  const w = vb && vb.width ? vb.width : box.width || 800;
  const h = vb && vb.height ? vb.height : box.height || 600;
  clone.removeAttribute("style");
  clone.setAttribute("width", String(w));
  clone.setAttribute("height", String(h));

  const overlay = document.createElement("div");
  overlay.className = "mm-fs";
  overlay.dataset.theme = block.closest<HTMLElement>(".md-body")?.dataset.theme ?? "";
  overlay.innerHTML = `<div class="mm-fs-stage"></div><div class="mm-fs-bar"><span class="mm-fs-hint">Drag to pan · scroll to zoom · Esc to close</span><button type="button" class="mm-fs-close" title="Close (Esc)">${ICON_CLOSE}</button></div>`;
  const stage = overlay.querySelector<HTMLElement>(".mm-fs-stage")!;
  stage.appendChild(clone);
  document.body.appendChild(overlay);

  let scale = 1;
  let tx = 0;
  let ty = 0;
  const apply = () => (clone.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`);
  const fit = () => {
    const vw = window.innerWidth * 0.9;
    const vh = window.innerHeight * 0.84;
    scale = Math.min(vw / w, vh / h, 4);
    tx = (window.innerWidth - w * scale) / 2;
    ty = (window.innerHeight - h * scale) / 2;
    apply();
  };
  clone.style.transformOrigin = "0 0";
  fit();
  requestAnimationFrame(() => overlay.classList.add("open"));

  let drag: { x: number; y: number; tx: number; ty: number } | null = null;
  stage.addEventListener("pointerdown", (e) => {
    drag = { x: e.clientX, y: e.clientY, tx, ty };
    stage.setPointerCapture(e.pointerId);
    stage.classList.add("dragging");
  });
  stage.addEventListener("pointermove", (e) => {
    if (!drag) return;
    tx = drag.tx + e.clientX - drag.x;
    ty = drag.ty + e.clientY - drag.y;
    apply();
  });
  const endDrag = () => {
    drag = null;
    stage.classList.remove("dragging");
  };
  stage.addEventListener("pointerup", endDrag);
  stage.addEventListener("pointercancel", endDrag);
  stage.addEventListener("dblclick", fit);
  overlay.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      const k = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0018));
      const ns = Math.min(Math.max(scale * k, 0.1), 12);
      const f = ns / scale;
      tx = e.clientX - (e.clientX - tx) * f;
      ty = e.clientY - (e.clientY - ty) * f;
      scale = ns;
      apply();
    },
    { passive: false }
  );
  const close = () => {
    overlay.classList.remove("open");
    window.removeEventListener("keydown", onKey, true);
    setTimeout(() => overlay.remove(), 220);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  };
  window.addEventListener("keydown", onKey, true);
  overlay.querySelector(".mm-fs-close")!.addEventListener("click", close);
}

export function renderMermaid(el: HTMLElement, theme: Theme): Promise<void> {
  // Mermaid keeps global state; serialize renders.
  const job = mermaidQueue.then(async () => {
    const src = unb64(el.dataset.src || "");
    const id = `mm-mermaid-${++mermaidSeq}`;
    try {
      const m = await getMermaid(theme);
      const { svg, bindFunctions } = await m.render(id, src);
      el.classList.remove("has-error");
      el.innerHTML = `${diagramTools()}<div class="mm-mermaid-inner">${svg}</div>`;
      bindFunctions?.(el);
    } catch (e: any) {
      errorBox(el, "Diagram error", String(e?.message ?? e).slice(0, 800));
    } finally {
      // Clean up mermaid's temporary render nodes, but never the SVG we just inserted (it shares the id).
      document.getElementById(`d${id}`)?.remove();
      const stray = document.getElementById(id);
      if (stray && !el.contains(stray)) stray.remove();
    }
  });
  mermaidQueue = job.catch(() => {});
  return job;
}

// ---------- charts ----------
let chartMod: any = null;
const charts = new WeakMap<HTMLElement, any>();


function rgba(hex: string, a: number): string {
  const h = hex.replace("#", "");
  if (!/^[0-9a-f]{3}([0-9a-f]{3})?$/i.test(h)) return hex;
  const f = h.length === 3 ? h.split("").map((c) => c + c).join("") : h;
  const n = parseInt(f, 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

interface ChartSpec {
  type?: string;
  title?: string;
  labels?: (string | number)[];
  series?: { name?: string; data: any[]; color?: string; type?: string }[];
  data?: any[];
  stacked?: boolean;
  horizontal?: boolean;
  colors?: string[];
  aspect?: number;
  min?: number;
  max?: number;
  unit?: string;
  legend?: boolean;
}

interface ChartTheme {
  text: string;
  text2: string;
  text3: string;
  grid: string;
  bg: string;
  bg2: string;
  border: string;
  font: string;
  zoom: number;
}

function chartTheme(el: HTMLElement, theme: Theme): ChartTheme {
  const dark = theme === "dark";
  const z = parseFloat(cssVar("--zoom", "1", el));
  return {
    text: cssVar("--text", dark ? "#EDECE9" : "#1B1A19", el),
    text2: cssVar("--text-2", dark ? "#A09F9A" : "#5E5D59", el),
    text3: cssVar("--text-3", dark ? "#686763" : "#9A9893", el),
    grid: cssVar("--border", dark ? "#252523" : "#E7E5E0", el),
    bg: cssVar("--bg", dark ? "#0F0F0E" : "#FBFAF8", el),
    bg2: cssVar("--bg-2", dark ? "#161615" : "#F4F3F0", el),
    border: cssVar("--border-2", dark ? "#353431" : "#D7D5CF", el),
    font: cssVar("--font-ui", '"Geist Variable", Inter, system-ui, sans-serif', el),
    zoom: isFinite(z) && z > 0 ? z : 1,
  };
}

function buildConfig(spec: ChartSpec, t: ChartTheme) {
  const rawType = String(spec.type || "bar").toLowerCase();
  const area = rawType === "area";
  const type = area ? "line" : rawType === "polar" ? "polarArea" : rawType === "column" ? "bar" : rawType;
  const palette = spec.colors?.length ? spec.colors : PALETTE;
  const series = spec.series?.length ? spec.series : spec.data ? [{ name: spec.title || "", data: spec.data }] : [];
  const radial = ["pie", "doughnut", "polarArea"].includes(type);
  const unit = spec.unit ?? "";
  const fs = (n: number) => Math.round(n * t.zoom * 10) / 10;

  const datasets = series.map((s, i) => {
    const color = s.color || palette[i % palette.length];
    let data = s.data ?? [];
    if (type === "scatter" || type === "bubble") {
      data = data.map((p: any) => (Array.isArray(p) ? { x: p[0], y: p[1], r: p[2] } : p));
    }
    const base: any = { label: s.name ?? `Series ${i + 1}`, data };
    if (s.type) base.type = s.type === "area" ? "line" : s.type;
    if (radial) {
      const cols = (spec.labels ?? data).map((_: any, j: number) => palette[j % palette.length]);
      return {
        ...base,
        backgroundColor: type === "polarArea" ? cols.map((c: string) => rgba(c, 0.55)) : cols,
        borderColor: type === "polarArea" ? cols : t.bg,
        borderWidth: type === "polarArea" ? 1.5 : 0,
        spacing: type === "doughnut" ? 2 : 0,
        hoverOffset: 6,
        borderRadius: type === "doughnut" ? 4 : 0,
      };
    }
    if (type === "bar" && !s.type) {
      return {
        ...base,
        backgroundColor: rgba(color, 0.88),
        hoverBackgroundColor: color,
        borderRadius: 6,
        borderSkipped: spec.stacked ? "start" : false,
        maxBarThickness: 44,
        categoryPercentage: 0.7,
        barPercentage: 0.86,
      };
    }
    if (type === "radar") {
      return {
        ...base,
        borderColor: color,
        backgroundColor: rgba(color, 0.14),
        pointBackgroundColor: color,
        pointBorderColor: t.bg,
        borderWidth: 2,
        pointRadius: 0,
        pointHoverRadius: 5,
      };
    }
    if (type === "scatter" || type === "bubble") {
      return { ...base, backgroundColor: rgba(color, 0.75), borderColor: color, borderWidth: 1, pointRadius: 5, pointHoverRadius: 7 };
    }
    // line / area
    const fill = area || s.type === "area";
    return {
      ...base,
      borderColor: color,
      borderWidth: 2,
      tension: 0.35,
      pointRadius: 0,
      pointHitRadius: 12,
      pointHoverRadius: 5,
      pointBackgroundColor: color,
      pointHoverBorderColor: t.bg,
      pointHoverBorderWidth: 2,
      fill: fill ? (spec.stacked && i > 0 ? "-1" : "origin") : false,
      backgroundColor: fill
        ? (c: any) => {
            const { ctx, chartArea } = c.chart;
            if (!chartArea) return rgba(color, 0.18);
            const g = ctx.createLinearGradient(0, chartArea.top, 0, chartArea.bottom);
            g.addColorStop(0, rgba(color, 0.32));
            g.addColorStop(1, rgba(color, 0));
            return g;
          }
        : rgba(color, 0.15),
    };
  });

  const showLegend = spec.legend ?? (radial || datasets.length > 1);
  const options: any = {
    responsive: true,
    maintainAspectRatio: true,
    aspectRatio: spec.aspect ?? (radial ? 1.9 : type === "radar" ? 1.5 : 2.2),
    animation: { duration: 700, easing: "easeOutQuart" },
    interaction: { mode: radial ? "nearest" : "index", intersect: radial },
    layout: { padding: { top: 4, right: 4, bottom: 0, left: 0 } },
    plugins: {
      title: spec.title
        ? { display: true, text: spec.title, align: "start", color: t.text, font: { size: fs(14), weight: "600", family: t.font }, padding: { bottom: 18 } }
        : { display: false },
      legend: {
        display: showLegend,
        position: "bottom",
        align: "start",
        labels: { usePointStyle: true, pointStyle: "circle", padding: 18, boxWidth: 7, boxHeight: 7, color: t.text2, font: { size: fs(12), family: t.font } },
      },
      tooltip: {
        backgroundColor: t.bg2,
        titleColor: t.text,
        bodyColor: t.text2,
        borderColor: t.border,
        borderWidth: 1,
        padding: 10,
        cornerRadius: 8,
        boxPadding: 5,
        usePointStyle: true,
        titleFont: { size: fs(12), weight: "600", family: t.font },
        bodyFont: { size: fs(12), family: t.font },
        caretSize: 0,
        callbacks: unit
          ? { label: (c: any) => `${c.dataset.label ? c.dataset.label + ": " : ""}${c.formattedValue}${unit}` }
          : undefined,
      },
    },
  };
  const ticks = { padding: 8, color: t.text3, font: { size: fs(11.5), family: t.font } };
  if (!radial && type !== "radar") {
    const valueAxis: any = {
      stacked: !!spec.stacked,
      beginAtZero: true,
      grid: { color: t.grid, drawTicks: false },
      border: { display: false },
      ticks: { ...ticks, maxTicksLimit: 6, callback: unit ? (v: any) => `${v}${unit}` : undefined },
    };
    if (spec.min !== undefined) valueAxis.min = spec.min;
    if (spec.max !== undefined) valueAxis.max = spec.max;
    const catAxis: any = { stacked: !!spec.stacked, grid: { display: false }, border: { display: false }, ticks };
    if (type === "scatter" || type === "bubble") {
      catAxis.type = "linear";
      catAxis.grid = { color: t.grid, drawTicks: false };
    }
    options.scales = spec.horizontal ? { x: valueAxis, y: catAxis } : { x: catAxis, y: valueAxis };
    if (spec.horizontal) options.indexAxis = "y";
  } else if (type === "radar" || type === "polarArea") {
    options.scales = {
      r: {
        grid: { color: t.grid },
        angleLines: { color: t.grid },
        ticks: { display: false, backdropColor: "transparent" },
        pointLabels: { color: t.text2, font: { size: fs(12), family: t.font } },
        beginAtZero: true,
      },
    };
  }
  if (type === "doughnut") options.cutout = "68%";
  return { type, data: { labels: spec.labels ?? [], datasets }, options };
}

export async function renderChart(el: HTMLElement, theme: Theme): Promise<void> {
  try {
    if (!chartMod) chartMod = (await import("chart.js/auto")).default;
    const Chart = chartMod;
    charts.get(el)?.destroy();
    charts.delete(el);
    const src = unb64(el.dataset.src || "");
    const t = chartTheme(el.isConnected ? el : document.documentElement as HTMLElement, theme);
    let cfg: any;
    if (el.dataset.kind === "chartjs") {
      cfg = JSON.parse(src);
    } else {
      const spec = yaml.load(src) as ChartSpec;
      if (!spec || typeof spec !== "object") throw new Error("Chart spec must be a YAML mapping (type, labels, series).");
      cfg = buildConfig(spec, t);
    }
    Chart.defaults.color = t.text2;
    Chart.defaults.borderColor = t.grid;
    Chart.defaults.font.family = t.font;
    Chart.defaults.font.size = Math.round(12 * t.zoom);
    el.classList.remove("has-error");
    el.innerHTML = `<div class="mm-chart-inner"><canvas></canvas></div>`;
    const canvas = el.querySelector("canvas")!;
    charts.set(el, new Chart(canvas, cfg));
  } catch (e: any) {
    errorBox(el, "Chart error", String(e?.message ?? e));
  }
}

export function destroyCharts(root: HTMLElement) {
  root.querySelectorAll<HTMLElement>(".mm-chart").forEach((el) => {
    charts.get(el)?.destroy();
    charts.delete(el);
  });
}
