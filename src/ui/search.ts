// Search pane: live, ranked full-text search through the Rust index.
import { api, type SearchHit } from "../api";
import { esc, h, icon } from "./icons";
import { debounce, on } from "./state";
import { openNote } from "./tabs";

let input: HTMLInputElement;
let results: HTMLElement;
let meta: HTMLElement;
let hits: SearchHit[] = [];
let sel = -1;
let seq = 0;

export function initSearch(el: HTMLElement) {
  el.innerHTML = `
    <div class="search-box">
      <div class="search-input-wrap">${icon("search", 15)}<input class="input" placeholder="Search notes…" spellcheck="false" /></div>
      <div class="search-hints">
        <button data-ins="tag:">tag:</button>
        <button data-ins="path:">path:</button>
        <button data-ins='""'>"phrase"</button>
      </div>
    </div>
    <div class="search-meta"></div>
    <div class="pane-body search-results"></div>`;
  input = el.querySelector("input")!;
  results = el.querySelector(".search-results")!;
  meta = el.querySelector(".search-meta")!;
  const run = debounce(() => void doSearch(), 120);
  input.addEventListener("input", run);
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") move(1);
    else if (e.key === "ArrowUp") move(-1);
    else if (e.key === "Enter") {
      const hit = hits[Math.max(sel, 0)];
      if (hit) void openNote(hit.path, { newTab: e.ctrlKey });
    } else if (e.key === "Escape") {
      input.value = "";
      void doSearch();
    } else return;
    e.preventDefault();
  });
  el.querySelectorAll<HTMLElement>("[data-ins]").forEach((b) => {
    b.onclick = () => {
      const ins = b.dataset.ins!;
      const v = input.value;
      input.value = (v && !v.endsWith(" ") ? v + " " : v) + ins;
      input.focus();
      if (ins === '""') input.setSelectionRange(input.value.length - 1, input.value.length - 1);
      void doSearch();
    };
  });
  on("index", () => input.value.trim() && run());
  renderEmpty();
}

export function focusSearch(q?: string) {
  if (q !== undefined) input.value = q;
  input.focus();
  input.select();
  void doSearch();
}

function move(d: number) {
  if (!hits.length) return;
  sel = Math.max(0, Math.min(hits.length - 1, sel + d));
  results.querySelectorAll(".result").forEach((r, i) => {
    r.classList.toggle("sel", i === sel);
    if (i === sel) r.scrollIntoView({ block: "nearest" });
  });
}

function renderEmpty() {
  meta.textContent = "";
  results.innerHTML = `<div class="empty-state">Search titles, content and tags.</div>`;
}

function terms(q: string): string[] {
  const out: string[] = [];
  q.replace(/"([^"]+)"/g, (_, p) => {
    out.push(p);
    return " ";
  })
    .split(/\s+/)
    .forEach((w) => {
      if (w && !/^(tag:|path:|#)/i.test(w)) out.push(w);
    });
  return out.filter(Boolean);
}

export function highlightTerms(text: string, ts: string[]): string {
  let html = esc(text);
  if (!ts.length) return html;
  const re = new RegExp(`(${ts.map((t) => esc(t).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "gi");
  return html.replace(re, '<mark class="hl">$1</mark>');
}

async function doSearch() {
  const q = input.value.trim();
  const my = ++seq;
  if (!q) {
    hits = [];
    return renderEmpty();
  }
  const t0 = performance.now();
  let res: SearchHit[] = [];
  try {
    res = await api.search(q, 80);
  } catch (e) {
    meta.textContent = String(e);
    return;
  }
  if (my !== seq) return;
  hits = res;
  sel = -1;
  const ms = Math.round(performance.now() - t0);
  meta.textContent = `${res.length} result${res.length === 1 ? "" : "s"} · ${ms} ms`;
  if (!res.length) {
    results.innerHTML = `<div class="empty-state">No notes match <b>${esc(q)}</b>.</div>`;
    return;
  }
  const ts = terms(q);
  results.replaceChildren(
    ...res.map((r) => {
      const dir = r.path.includes("/") ? r.path.slice(0, r.path.lastIndexOf("/")) : "";
      const el = h(`<button class="result">
        <div class="r-title">${icon("note", 13)}<span>${highlightTerms(r.title, ts)}</span></div>
        ${dir ? `<div class="r-path">${esc(dir)}</div>` : ""}
        <div class="r-snippet">${highlightTerms(r.snippet, ts)}</div>
        ${r.tags.length ? `<div class="r-tags">${r.tags.slice(0, 6).map((t) => `<span class="chip">#${esc(t)}</span>`).join("")}</div>` : ""}
      </button>`);
      el.addEventListener("click", (e) => {
        void openNote(r.path, { newTab: e.ctrlKey || e.metaKey });
      });
      el.addEventListener("auxclick", (e) => e.button === 1 && void openNote(r.path, { newTab: true }));
      return el;
    })
  );
}
