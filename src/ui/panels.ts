// Right panel: outline, backlinks, properties of the active note.
import { api, type Backlink } from "../api";
import { extractOutline } from "../render/index";
import { esc, h, icon } from "./icons";
import { activeTab, debounce, on, savePrefs, state, timeAgo } from "./state";
import { activeNoteView, openNote } from "./tabs";
import { selectTag } from "./tags";

let host: HTMLElement;
let outlineBody: HTMLElement;
let blBody: HTMLElement;
let propsBody: HTMLElement;
let blSeq = 0;

function section(id: string, title: string, ic: string): [HTMLElement, HTMLElement, HTMLElement] {
  const collapsed = state.prefs.rcollapsed.includes(id);
  const s = h(`<div class="rsection ${collapsed ? "collapsed" : ""}">
    <button class="rsection-head"><span>${title}</span><span class="n" style="display:none"></span><span class="chev">${icon("chevronDown", 11, "bold")}</span></button>
    <div class="rsection-body"></div>
  </div>`);
  s.querySelector<HTMLElement>(".rsection-head")!.onclick = () => {
    s.classList.toggle("collapsed");
    const set = new Set(state.prefs.rcollapsed);
    s.classList.contains("collapsed") ? set.add(id) : set.delete(id);
    state.prefs.rcollapsed = Array.from(set);
    savePrefs();
  };
  return [s, s.querySelector(".rsection-body")!, s.querySelector(".n")!];
}

let outlineN: HTMLElement;
let blN: HTMLElement;

export function initPanels(el: HTMLElement) {
  host = el;
  const [a, ab, an] = section("outline", "Outline", "list");
  const [b, bb, bn] = section("backlinks", "Backlinks", "link");
  outlineBody = ab;
  blBody = bb;
  propsBody = document.createElement("div");
  outlineN = an;
  blN = bn;
  const top = h(`<div class="rpanel-head"><span>On this page</span><button class="icon-btn sm" data-close title="Close (Esc)">${icon("x", 14)}</button></div>`);
  top.querySelector<HTMLElement>("[data-close]")!.onclick = () => document.dispatchEvent(new CustomEvent("mymind:right", { detail: false }));
  host.append(top, a, b);
  const refreshOutline = debounce(renderOutline, 300);
  on("active", () => {
    renderOutline();
    void renderBacklinks();
    renderProps();
  });
  on("content", refreshOutline);
  on("meta", renderProps);
  on("index", () => {
    void renderBacklinks();
    renderProps();
  });
  renderOutline();
  renderProps();
}

function setCount(el: HTMLElement, n: number | null) {
  el.style.display = n ? "" : "none";
  el.textContent = String(n ?? "");
}

function renderOutline() {
  const t = activeTab();
  if (!t || t.kind !== "note" || !t.loaded) {
    setCount(outlineN, null);
    outlineBody.innerHTML = `<div class="none">No headings</div>`;
    return;
  }
  const items = extractOutline(t.content);
  setCount(outlineN, items.length);
  if (!items.length) {
    outlineBody.innerHTML = `<div class="none">No headings</div>`;
    return;
  }
  const min = Math.min(...items.map((i) => i.level));
  outlineBody.replaceChildren(
    ...items.map((it) => {
      const b = h(`<button class="outline-item lvl-${it.level - min}" style="padding-left:${(it.level - min) * 12 + 10}px">${esc(it.text)}</button>`);
      b.onclick = () => activeNoteView()?.scrollToLine(it.line);
      return b;
    })
  );
}

async function renderBacklinks() {
  const t = activeTab();
  const my = ++blSeq;
  if (!t?.path) {
    setCount(blN, null);
    blBody.innerHTML = `<div class="none">No note open</div>`;
    return;
  }
  let bl: Backlink[] = [];
  try {
    bl = await api.backlinks(t.path);
  } catch {
    /* ignore */
  }
  if (my !== blSeq) return;
  setCount(blN, bl.length);
  if (!bl.length) {
    blBody.innerHTML = `<div class="none">No other notes link here yet.</div>`;
    return;
  }
  blBody.replaceChildren(
    ...bl.map((b) => {
      const el = h(`<button class="bl-item"><div class="t">${esc(b.title)}</div><div class="s">${esc(b.snippet)}</div></button>`);
      el.onclick = (e) => void openNote(b.path, { newTab: e.ctrlKey });
      return el;
    })
  );
}

function fmt(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (Array.isArray(v)) return v.map(fmt).join(", ");
  if (typeof v === "object") return esc(JSON.stringify(v));
  const s = String(v);
  if (/^https?:\/\//.test(s)) return `<a href="#" data-ext="${esc(s)}">${esc(s)}</a>`;
  return esc(s);
}

function renderProps() {
  const t = activeTab();
  const m = t?.path ? state.byPath.get(t.path) : undefined;
  if (!m) {
    propsBody.innerHTML = `<div class="none">—</div>`;
    return;
  }
  const fm = (m.frontmatter ?? {}) as Record<string, unknown>;
  const rows: string[] = [];
  if (m.tags.length) rows.push(`<div class="k">tags</div><div class="v">${m.tags.map((x) => `<span class="chip" data-tag="${esc(x)}">#${esc(x)}</span>`).join("")}</div>`);
  for (const [k, v] of Object.entries(fm)) {
    if (k === "tags" || k === "tag" || k === "title") continue;
    rows.push(`<div class="k">${esc(k)}</div><div class="v">${fmt(v)}</div>`);
  }
  rows.push(`<div class="k">modified</div><div class="v">${timeAgo(m.mtime)}</div>`);
  if (m.ctime) rows.push(`<div class="k">created</div><div class="v">${new Date(m.ctime).toLocaleString()}</div>`);
  rows.push(`<div class="k">words</div><div class="v">${m.words.toLocaleString()}</div>`);
  rows.push(`<div class="k">links</div><div class="v">${m.links.length}</div>`);
  rows.push(`<div class="k">path</div><div class="v faint selectable">${esc(m.path)}</div>`);
  propsBody.innerHTML = `<div class="props">${rows.join("")}</div>`;
  propsBody.querySelectorAll<HTMLElement>("[data-tag]").forEach((c) => (c.onclick = () => {
    selectTag(c.dataset.tag!);
    document.dispatchEvent(new CustomEvent("mymind:pane", { detail: "tags" }));
  }));
  propsBody.querySelectorAll<HTMLElement>("[data-ext]").forEach((a) => (a.onclick = (e) => {
    e.preventDefault();
    void api.openExternal(a.dataset.ext!);
  }));
}
