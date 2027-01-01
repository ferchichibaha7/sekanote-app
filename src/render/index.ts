// mymind markdown renderer: markdown source -> rich, interactive DOM.
import MarkdownIt from "markdown-it";
import footnote from "markdown-it-footnote";
import yaml from "js-yaml";
import "./render.css";
import icNote from "@phosphor-icons/core/assets/regular/pencil-simple-line.svg?raw";
import icInfo from "@phosphor-icons/core/assets/regular/info.svg?raw";
import icTip from "@phosphor-icons/core/assets/regular/lightbulb.svg?raw";
import icSuccess from "@phosphor-icons/core/assets/regular/check-circle.svg?raw";
import icQuestion from "@phosphor-icons/core/assets/regular/question.svg?raw";
import icWarning from "@phosphor-icons/core/assets/regular/warning.svg?raw";
import icDanger from "@phosphor-icons/core/assets/regular/lightning.svg?raw";
import icExample from "@phosphor-icons/core/assets/regular/list-bullets.svg?raw";
import icQuote from "@phosphor-icons/core/assets/regular/quotes.svg?raw";
import icBug from "@phosphor-icons/core/assets/regular/bug.svg?raw";
import icCaret from "@phosphor-icons/core/assets/regular/caret-right.svg?raw";

import { api } from "../api";
import { mymindPlugins, escapeHtml, slugify, loadKatex, mayHaveMath } from "./plugins";
import { fences, loadHljs, needsHljs, renderMermaid, renderChart, sortCsv, openDiagramFullscreen, unb64, destroyCharts } from "./blocks";

export interface RenderCtx {
  notePath: string;
  vaultRoot: string;
  theme: "dark" | "light";
  resolveLink(target: string): string | null;
  onOpenNote(path: string, newTab: boolean): void;
  onOpenTag(tag: string): void;
  onToggleTask(lineIndex: number, checked: boolean): void;
}

// breaks: a single Enter is a line break, so what you see while editing is what you read.
const md = new MarkdownIt({ html: true, linkify: true, typographer: true, breaks: true });
md.use(footnote);
md.use(mymindPlugins);
md.use(fences);
// Leave link validation permissive for relative paths but block script URLs.
md.validateLink = (url: string) => !/^\s*(javascript|vbscript|data:text\/html)/i.test(url);

// ---------- frontmatter ----------
interface Split {
  fm: Record<string, unknown> | null;
  body: string; // frontmatter replaced by blank lines so line numbers stay aligned
}

function splitFrontmatter(src: string): Split {
  const s = src.replace(/^﻿/, "");
  if (!/^---\r?\n/.test(s)) return { fm: null, body: s };
  const lines = s.split("\n");
  for (let i = 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t === "---" || t === "...") {
      let fm: Record<string, unknown> | null = null;
      try {
        const v = yaml.load(lines.slice(1, i).join("\n"), { schema: yaml.CORE_SCHEMA });
        fm = v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
      } catch {
        fm = {};
      }
      return { fm, body: "\n".repeat(i + 1) + lines.slice(i + 1).join("\n") };
    }
  }
  return { fm: null, body: s };
}

// ---------- sanitizing ----------
const KATEX_STYLE = /^(height|top|vertical-align|margin-left|margin-right|border-bottom-width|padding-left|min-width|width)\s*:\s*-?[\d.]+(em|ex|px|%)?\s*$/i;
function sanitize(root: ParentNode) {
  root.querySelectorAll("script,style,iframe,object,embed,base,meta,link,form,frame,frameset").forEach((e) => e.remove());
  root.querySelectorAll("*").forEach((el) => {
    for (const a of Array.from(el.attributes)) {
      const n = a.name.toLowerCase();
      if (n.startsWith("on")) el.removeAttribute(a.name);
      else if (n === "style") {
        // Only harmless presentational properties survive (text color, highlight, alignment).
        // KaTeX positions its glyphs with inline lengths (top/height/margins): keep those (plain
        // numeric lengths only) inside .katex, or math renders with scrambled sub/superscripts.
        const inKatex = !!el.closest(".katex");
        const kept = a.value
          .split(";")
          .map((d) => d.trim())
          .filter((d) => /^(color|background-color|text-align)\s*:\s*(#[0-9a-f]{3,8}|[a-z]+|rgba?\([\d\s.,%]+\)|var\(--[a-z0-9-]+\))\s*$/i.test(d) || (inKatex && KATEX_STYLE.test(d)));
        if (kept.length) el.setAttribute("style", kept.join("; "));
        else el.removeAttribute("style");
      }
      else if (["href", "src", "xlink:href", "action", "formaction", "srcset"].includes(n) && /^\s*(javascript|vbscript|data:text\/html)/i.test(a.value)) {
        el.removeAttribute(a.name);
      }
    }
  });
}

// ---------- paths ----------
function dirname(p: string): string {
  const i = p.lastIndexOf("/");
  return i < 0 ? "" : p.slice(0, i);
}

function normalize(p: string): string {
  const out: string[] = [];
  for (const seg of p.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  return out.join("/");
}

const isExternal = (u: string) => /^[a-z][a-z0-9+.-]*:/i.test(u);

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function fileUrl(ctx: RenderCtx, rel: string): string {
  try {
    return api.fileUrl(`${ctx.vaultRoot.replace(/\/+$/, "")}/${rel}`);
  } catch {
    return rel;
  }
}

function rewriteImages(root: HTMLElement, ctx: RenderCtx) {
  const noteDir = dirname(ctx.notePath);
  root.querySelectorAll<HTMLImageElement>("img").forEach((img) => {
    const wiki = img.dataset.wikiSrc;
    const raw = wiki ?? img.getAttribute("src") ?? "";
    if (!raw || (!wiki && isExternal(raw)) || raw.startsWith("//")) {
      img.loading = "lazy";
      return;
    }
    const name = safeDecode(raw.split(/[?#]/)[0]);
    const candidates = [
      name.startsWith("/") ? normalize(name) : normalize(`${noteDir}/${name}`),
      normalize(name),
      normalize(`attachments/${name.split("/").pop()}`),
      normalize(`${noteDir}/attachments/${name.split("/").pop()}`),
    ].filter((v, i, a) => v && a.indexOf(v) === i);
    let i = 0;
    img.loading = "lazy";
    img.src = fileUrl(ctx, candidates[0]);
    img.addEventListener("error", function retry() {
      i++;
      if (i < candidates.length) img.src = fileUrl(ctx, candidates[i]);
      else {
        img.removeEventListener("error", retry);
        img.classList.add("img-missing");
        img.title = `Image not found: ${name}`;
      }
    });
  });
}

// ---------- callouts ----------
const svgIcon = (raw: string) => raw.replace("<svg ", '<svg width="1em" height="1em" aria-hidden="true" ');
const CALLOUTS: Record<string, { icon: string; cls: string }> = {
  note: { icon: svgIcon(icNote), cls: "note" },
  info: { icon: svgIcon(icInfo), cls: "info" },
  todo: { icon: svgIcon(icInfo), cls: "info" },
  tip: { icon: svgIcon(icTip), cls: "tip" },
  hint: { icon: svgIcon(icTip), cls: "tip" },
  important: { icon: svgIcon(icTip), cls: "tip" },
  success: { icon: svgIcon(icSuccess), cls: "success" },
  check: { icon: svgIcon(icSuccess), cls: "success" },
  done: { icon: svgIcon(icSuccess), cls: "success" },
  question: { icon: svgIcon(icQuestion), cls: "question" },
  help: { icon: svgIcon(icQuestion), cls: "question" },
  faq: { icon: svgIcon(icQuestion), cls: "question" },
  warning: { icon: svgIcon(icWarning), cls: "warning" },
  caution: { icon: svgIcon(icWarning), cls: "warning" },
  attention: { icon: svgIcon(icWarning), cls: "warning" },
  danger: { icon: svgIcon(icDanger), cls: "danger" },
  error: { icon: svgIcon(icDanger), cls: "danger" },
  failure: { icon: svgIcon(icDanger), cls: "danger" },
  fail: { icon: svgIcon(icDanger), cls: "danger" },
  bug: { icon: svgIcon(icBug), cls: "danger" },
  example: { icon: svgIcon(icExample), cls: "example" },
  quote: { icon: svgIcon(icQuote), cls: "quote" },
  cite: { icon: svgIcon(icQuote), cls: "quote" },
  abstract: { icon: svgIcon(icInfo), cls: "info" },
  summary: { icon: svgIcon(icInfo), cls: "info" },
  tldr: { icon: svgIcon(icInfo), cls: "info" },
};

function processCallouts(root: HTMLElement) {
  // Process deepest first so nested callouts work.
  const quotes = Array.from(root.querySelectorAll("blockquote")).reverse();
  for (const bq of quotes) {
    const p = bq.firstElementChild;
    if (!p || p.tagName !== "P") continue;
    const html = p.innerHTML;
    const m = /^\s*\[!([\w-]+)\]([+-]?)[ \t]*([^\n]*)/.exec(html);
    if (!m) continue;
    const type = m[1].toLowerCase();
    const def = CALLOUTS[type] ?? CALLOUTS.note;
    const fold = m[2];
    const title = m[3].trim() || type.charAt(0).toUpperCase() + type.slice(1);
    const restHtml = html.slice(m[0].length).replace(/^\n/, "");
    const div = document.createElement("div");
    div.className = `callout callout-${def.cls}${fold ? " foldable" : ""}${fold === "-" ? " collapsed" : ""}`;
    div.dataset.callout = type;
    const line = bq.getAttribute("data-source-line");
    if (line) div.setAttribute("data-source-line", line);
    const head = document.createElement("div");
    head.className = "callout-title";
    head.innerHTML = `<span class="callout-icon">${def.icon}</span><span class="callout-title-text">${title}</span>${fold ? `<span class="callout-fold">${svgIcon(icCaret)}</span>` : ""}`;
    const content = document.createElement("div");
    content.className = "callout-content";
    if (restHtml.trim()) {
      const np = document.createElement("p");
      np.innerHTML = restHtml;
      content.appendChild(np);
    }
    p.remove();
    while (bq.firstChild) content.appendChild(bq.firstChild);
    div.append(head);
    if (content.childNodes.length) div.append(content);
    bq.replaceWith(div);
  }
}

// ---------- interactions ----------
function scrollToHeading(root: HTMLElement, heading: string) {
  const id = slugify(heading);
  const el = root.querySelector(`#${CSS.escape(id)}`) ?? Array.from(root.querySelectorAll("h1,h2,h3,h4,h5,h6")).find((h) => h.textContent?.trim().toLowerCase() === heading.toLowerCase());
  el?.scrollIntoView({ behavior: "smooth", block: "start" });
}

function ensureMd(p: string) {
  return /\.md$/i.test(p) ? p : `${p}.md`;
}

function attachHandlers(root: HTMLElement, ctx: RenderCtx) {
  const openLink = (a: HTMLAnchorElement, newTab: boolean) => {
    if (a.classList.contains("wikilink")) {
      const target = a.dataset.target ?? "";
      const heading = a.dataset.heading;
      if (!target && heading) return scrollToHeading(root, heading);
      const path = a.dataset.path || ctx.resolveLink(target) || ensureMd(target);
      ctx.onOpenNote(path, newTab);
      return;
    }
    if (a.classList.contains("tag")) {
      ctx.onOpenTag(a.dataset.tag ?? "");
      return;
    }
    const href = a.getAttribute("href") ?? "";
    if (!href) return;
    if (href.startsWith("#")) {
      const id = safeDecode(href.slice(1));
      const el = root.querySelector(`[id="${CSS.escape(id)}"]`) ?? root.querySelector(`#${CSS.escape(slugify(id))}`);
      el?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    if (isExternal(href)) {
      api.openExternal(href).catch(() => {});
      return;
    }
    // Relative link to a note or file inside the vault.
    const [pathPart] = href.split("#");
    const decoded = safeDecode(pathPart);
    const rel = decoded.startsWith("/") ? normalize(decoded) : normalize(`${dirname(ctx.notePath)}/${decoded}`);
    if (/\.md$/i.test(rel) || !/\.[a-z0-9]{1,5}$/i.test(rel)) {
      const path = ctx.resolveLink(rel) ?? ctx.resolveLink(decoded) ?? ensureMd(rel);
      ctx.onOpenNote(path, newTab);
    } else {
      api.openExternal(rel).catch(() => {});
    }
  };

  root.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    const tool = t.closest<HTMLButtonElement>(".mm-tool");
    if (tool) {
      e.preventDefault();
      const block = tool.closest<HTMLElement>(".mm-block");
      if (!block) return;
      if (tool.dataset.act === "fullscreen") openDiagramFullscreen(block);
      else if (tool.dataset.act === "copy-src") {
        navigator.clipboard?.writeText(unb64(block.dataset.src || "")).then(() => {
          tool.classList.add("done");
          setTimeout(() => tool.classList.remove("done"), 1200);
        }, () => {});
      }
      return;
    }
    const copy = t.closest<HTMLButtonElement>(".mm-copy");
    if (copy) {
      e.preventDefault();
      const code = copy.closest(".mm-code")?.querySelector("code")?.textContent ?? "";
      navigator.clipboard?.writeText(code).then(
        () => {
          copy.textContent = "Copied";
          copy.classList.add("copied");
          setTimeout(() => {
            copy.textContent = "Copy";
            copy.classList.remove("copied");
          }, 1400);
        },
        () => {}
      );
      return;
    }
    const foldHead = t.closest(".callout.foldable > .callout-title");
    if (foldHead) {
      foldHead.parentElement!.classList.toggle("collapsed");
      return;
    }
    const th = t.closest<HTMLTableCellElement>(".csv-table th");
    if (th) {
      sortCsv(th);
      return;
    }
    if (t.closest("input.task-cb")) return; // handled by change
    const a = t.closest<HTMLAnchorElement>("a");
    if (a && root.contains(a)) {
      e.preventDefault();
      openLink(a, e.ctrlKey || e.metaKey);
    }
  });

  root.addEventListener("dblclick", (e) => {
    const block = (e.target as HTMLElement).closest<HTMLElement>(".mm-mermaid");
    if (block && block.querySelector(".mm-mermaid-inner > svg")) openDiagramFullscreen(block);
  });

  root.addEventListener("auxclick", (e) => {
    if (e.button !== 1) return;
    const a = (e.target as HTMLElement).closest<HTMLAnchorElement>("a.wikilink, a[href]");
    if (a && root.contains(a)) {
      e.preventDefault();
      openLink(a, true);
    }
  });

  root.addEventListener("change", (e) => {
    const cb = e.target as HTMLInputElement;
    if (!cb.matches("input.task-cb")) return;
    const li = cb.closest("li");
    li?.classList.toggle("done", cb.checked);
    ctx.onToggleTask(Number(cb.dataset.line), cb.checked);
  });
}

// ---------- public API ----------
const LONG_BLOCKS = 300;

/**
 * Render markdown to a detached `.md-body` element.
 * `prev` (the currently displayed root) lets live preview reuse already-rendered diagrams and
 * charts whose source didn't change, so typing never re-runs Mermaid/Chart.js for untouched blocks.
 */
export async function renderMarkdown(src: string, ctx: RenderCtx, prev?: HTMLElement | null): Promise<HTMLElement> {
  const { fm, body } = splitFrontmatter(src);
  // Heavy libraries load on first need, in parallel; a failed chunk load just leaves plain text.
  const deps: Promise<void>[] = [];
  if (mayHaveMath(body)) deps.push(loadKatex());
  if (needsHljs(body)) deps.push(loadHljs());
  if (deps.length) await Promise.allSettled(deps);
  let html: string;
  try {
    html = md.render(body, { ctx });
  } catch (e: any) {
    html = `<div class="mm-error"><div class="mm-error-title">Render error</div><pre>${escapeHtml(String(e?.message ?? e))}</pre></div>`;
  }
  const tpl = document.createElement("template");
  tpl.innerHTML = html;
  sanitize(tpl.content);

  const root = document.createElement("div");
  root.className = "md-body";
  root.dataset.theme = ctx.theme;
  root.appendChild(tpl.content);
  if (root.childElementCount > LONG_BLOCKS) root.classList.add("long"); // content-visibility (render.css)

  // The shell shows the title itself: mark a leading h1 that repeats it so it can be hidden.
  const first = root.firstElementChild;
  if (first && first.tagName === "H1") {
    const fmTitle = fm && typeof fm.title === "string" ? fm.title.trim().toLowerCase() : "";
    const text = (first.textContent ?? "").trim().toLowerCase();
    if (!fmTitle || text === fmTitle) first.classList.add("title-dup");
  }

  processCallouts(root);
  rewriteImages(root, ctx);
  root.querySelectorAll("table:not(.csv-table)").forEach((t) => {
    if (!t.parentElement?.classList.contains("table-wrap")) {
      const w = document.createElement("div");
      w.className = "table-wrap";
      t.replaceWith(w);
      w.appendChild(t);
    }
  });
  attachHandlers(root, ctx);

  if (prev && prev.dataset.theme === ctx.theme) planReuse(prev, root);
  await renderRich(root, ctx.theme);
  return root;
}

/**
 * Placeholders in a fresh render whose diagram/chart is already drawn in the displayed root.
 * The caller patches the displayed root and keeps the old element (see noteview morph).
 */
export const reusedFrom = new WeakMap<Element, HTMLElement>();
export const isRich = (el: Element) => el.classList.contains("mm-mermaid") || el.classList.contains("mm-chart");

const richKey = (el: HTMLElement) => `${el.classList.contains("mm-chart") ? "c" : "m"}:${el.dataset.kind ?? ""}:${el.dataset.src ?? ""}`;

function planReuse(prev: HTMLElement, next: HTMLElement) {
  const pool = new Map<string, HTMLElement[]>();
  prev.querySelectorAll<HTMLElement>(".mm-mermaid[data-rendered], .mm-chart[data-rendered]").forEach((el) => {
    const k = richKey(el);
    (pool.get(k) ?? pool.set(k, []).get(k)!).push(el);
  });
  if (!pool.size) return;
  next.querySelectorAll<HTMLElement>(".mm-mermaid, .mm-chart").forEach((el) => {
    const old = pool.get(richKey(el))?.shift();
    if (!old) return;
    el.dataset.rendered = "1"; // already drawn in `old`; don't render again
    reusedFrom.set(el, old);
  });
}

async function renderRich(root: HTMLElement, theme: "dark" | "light", force = false) {
  const jobs: Promise<void>[] = [];
  const mark = (el: HTMLElement) => () => {
    if (!el.classList.contains("has-error")) el.dataset.rendered = "1";
  };
  root.querySelectorAll<HTMLElement>(".mm-mermaid").forEach((el) => {
    if (force || !el.dataset.rendered) jobs.push(renderMermaid(el, theme).then(mark(el)));
  });
  root.querySelectorAll<HTMLElement>(".mm-chart").forEach((el) => {
    if (force || !el.dataset.rendered) jobs.push(renderChart(el, theme).then(mark(el)));
  });
  await Promise.allSettled(jobs);
}

export async function rerenderTheme(root: HTMLElement, theme: "dark" | "light"): Promise<void> {
  root.dataset.theme = theme;
  await renderRich(root, theme, true);
}

export { renderMermaid, renderChart, destroyCharts } from "./blocks";
export { renderTex } from "./plugins";

export function extractOutline(src: string): { level: number; text: string; line: number }[] {
  const lines = src.split("\n");
  const out: { level: number; text: string; line: number }[] = [];
  let i = 0;
  if (/^---\s*$/.test(lines[0] ?? "")) {
    for (i = 1; i < lines.length; i++) {
      if (/^(---|\.\.\.)\s*$/.test(lines[i])) {
        i++;
        break;
      }
    }
    if (i >= lines.length) i = 0;
  }
  let fence: string | null = null;
  for (; i < lines.length; i++) {
    const l = lines[i];
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(l);
    if (f) {
      if (!fence) fence = f[1][0];
      else if (f[1][0] === fence) fence = null;
      continue;
    }
    if (fence) continue;
    const m = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(l);
    if (m) {
      const text = m[2]
        .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2")
        .replace(/\[\[([^\]]+)\]\]/g, "$1")
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/[*_`~=]/g, "")
        .trim();
      out.push({ level: m[1].length, text, line: i });
    }
  }
  return out;
}
