// Empty state shown when no tab is open: greeting, inline quick-find, recent notes.
import { esc, h, icon, logo } from "./icons";
import { rank } from "./palette";
import { on, state, titleOf, timeAgo } from "./state";
import { openNote } from "./tabs";

export interface WelcomeActions {
  newNote(): void;
  daily(): void;
  quickOpen(): void;
  graph(): void;
  connect(): void;
}

function greeting(): string {
  const hr = new Date().getHours();
  if (hr < 5) return "Up late";
  if (hr < 12) return "Good morning";
  if (hr < 18) return "Good afternoon";
  return "Good evening";
}

function folderOf(p: string) {
  return p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
}

export function initWelcome(el: HTMLElement, a: WelcomeActions) {
  let query = "";
  const render = () => {
    const focused = document.activeElement === el.querySelector("input");
    el.innerHTML = "";
    const inner = h(`<div class="welcome-inner">
      <div class="w-logo">${logo(40)}</div>
      <h1 class="w-greet">${greeting()}</h1>
      <p class="w-sub">${state.index.length.toLocaleString()} ${state.index.length === 1 ? "note" : "notes"} in <b>${esc(state.vault?.name ?? "your vault")}</b></p>
      <label class="w-search">${icon("search", 17)}<input placeholder="Find or create a note…" spellcheck="false" /><kbd>Ctrl P</kbd></label>
      <div class="w-results"></div>
      <div class="w-actions">
        <button data-a="new">${icon("notePlus", 15)}New note<kbd>Ctrl N</kbd></button>
        <button data-a="daily">${icon("calendar", 15)}Today<kbd>Ctrl D</kbd></button>
        <button data-a="ai">${icon("sparkles", 15)}Connect AI</button>
      </div>
    </div>`);
    const input = inner.querySelector("input")!;
    const results = inner.querySelector<HTMLElement>(".w-results")!;
    let items: { path: string; create?: boolean }[] = [];
    let sel = 0;

    const paint = () => {
      results.innerHTML = "";
      const q = input.value.trim();
      if (!q) {
        const recent = state.recent.filter((p) => state.byPath.has(p)).slice(0, 6);
        const list = recent.length ? recent : [...state.index].sort((x, y) => y.mtime - x.mtime).slice(0, 6).map((n) => n.path);
        items = list.map((path) => ({ path }));
        if (list.length) results.appendChild(h(`<div class="w-caption">${recent.length ? "Recent" : "Latest"}</div>`));
      } else {
        const ranked = rank(
          q,
          state.index.map((n) => ({ title: n.title, sub: n.path, run: () => {} })),
          6
        );
        items = ranked.map((r) => ({ path: r.sub! }));
        if (!state.index.some((n) => n.title.toLowerCase() === q.toLowerCase())) items.push({ path: `${q}.md`, create: true });
      }
      sel = Math.min(sel, Math.max(0, items.length - 1));
      items.forEach((it, i) => {
        const m = state.byPath.get(it.path);
        const row = it.create
          ? h(`<button class="w-row create">${icon("plus", 15)}<span class="t">Create “${esc(q)}”</span><span class="d">new note</span></button>`)
          : h(`<button class="w-row"><span class="t">${esc(titleOf(it.path))}</span><span class="f">${esc(folderOf(it.path))}</span><span class="d">${m ? timeAgo(m.mtime) : ""}</span></button>`);
        row.classList.toggle("sel", q !== "" && i === sel);
        row.onclick = () => void openNote(it.path, { newTab: true, mode: it.create ? "edit" : undefined });
        row.onmousemove = () => {
          if (q && sel !== i) {
            sel = i;
            results.querySelectorAll(".w-row").forEach((r, j) => r.classList.toggle("sel", j === sel));
          }
        };
        results.appendChild(row);
      });
      if (!items.length) results.appendChild(h(`<div class="w-empty">Nothing yet — your notes will show up here.</div>`));
    };

    input.value = query;
    input.addEventListener("input", () => {
      query = input.value;
      sel = 0;
      paint();
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") sel = Math.min(items.length - 1, sel + 1);
      else if (e.key === "ArrowUp") sel = Math.max(0, sel - 1);
      else if (e.key === "Enter") {
        const it = items[sel];
        if (it) {
          query = "";
          void openNote(it.path, { newTab: true, mode: it.create ? "edit" : undefined });
        }
        return;
      } else if (e.key === "Escape") {
        input.value = query = "";
        paint();
        return;
      } else return;
      e.preventDefault();
      results.querySelectorAll(".w-row").forEach((r, j) => r.classList.toggle("sel", j === sel));
    });
    inner.querySelector<HTMLElement>('[data-a="new"]')!.onclick = a.newNote;
    inner.querySelector<HTMLElement>('[data-a="daily"]')!.onclick = a.daily;
    inner.querySelector<HTMLElement>('[data-a="ai"]')!.onclick = a.connect;
    paint();
    el.appendChild(inner);
    if (focused) input.focus();
  };
  on("index", () => !state.tabs.length && render());
  on("vault", render);
  on("tabs", () => {
    if (!state.tabs.length) render();
  });
  render();
}
