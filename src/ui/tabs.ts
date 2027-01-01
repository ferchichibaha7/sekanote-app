// Tabs: the tab bar, per-tab views, opening/closing/saving notes.
import { api } from "../api";
import { esc, h, icon } from "./icons";
import { GraphView, NoteView, setViewHooks, type View } from "./noteview";
import {
  activeTab,
  basename,
  dirname,
  emit,
  isOwnWrite,
  markOwnWrite,
  newId,
  on,
  pushRecent,
  renameInRecent,
  saveSession,
  state,
  stem,
  titleOf,
  type Mode,
  type Tab,
} from "./state";
import { toast } from "./toast";

const views = new Map<string, View>();
const timers = new Map<string, number>();
let tabsEl: HTMLElement;
let viewsEl: HTMLElement;
let welcomeEl: HTMLElement;
let dragId: string | null = null;

export interface TabsHooks {
  openTag(tag: string): void;
  revealFolder(dir: string): void;
}

export function initTabs(tabs: HTMLElement, viewsHost: HTMLElement, welcome: HTMLElement, h2: TabsHooks) {
  tabsEl = tabs;
  viewsEl = viewsHost;
  welcomeEl = welcome;
  setViewHooks({
    onChange,
    save: saveTab,
    openNote: (p, nt) => void openNote(p, { newTab: nt }),
    openTag: h2.openTag,
    revealFolder: h2.revealFolder,
    resolveConflict,
  });
  on("tabs", renderTabs);
  on("index", () => {
    // Titles may have changed.
    renderTabs();
    views.forEach((v) => v.updateHeader());
  });
  renderTabs();
}

export function viewOf(tab: Tab | null): View | undefined {
  return tab ? views.get(tab.id) : undefined;
}

export function activeNoteView(): NoteView | null {
  const v = viewOf(activeTab());
  return v instanceof NoteView ? v : null;
}

// ---------- tab bar ----------
function renderTabs() {
  const scroll = h(`<div class="tabs-scroll"></div>`);
  for (const t of state.tabs) {
    const title = t.kind === "graph" ? "Graph" : titleOf(t.path!);
    const el = h(`<div data-id="${t.id}" class="tab ${t.id === state.activeId ? "active" : ""} ${t.dirty ? "dirty" : ""} ${t.kind}" draggable="true" title="${esc(
      t.path ?? "Graph view"
    )}">
      ${t.kind === "graph" ? `<span class="t-ico">${icon("graph", 13)}</span>` : ""}
      <span class="t-title">${esc(title)}</span>
      <button class="t-close" title="Close (Ctrl+W)"><span class="dot"></span><span class="x">${icon("x", 12, "bold")}</span></button>
    </div>`);
    el.addEventListener("mousedown", (e) => {
      if (e.button === 1) {
        e.preventDefault();
        void closeTab(t.id);
      }
    });
    el.addEventListener("click", (e) => {
      if ((e.target as HTMLElement).closest(".t-close")) void closeTab(t.id);
      else activate(t.id);
    });
    el.addEventListener("dragstart", (e) => {
      dragId = t.id;
      e.dataTransfer!.effectAllowed = "move";
      e.dataTransfer!.setData("text/x-mymind-tab", t.id);
    });
    el.addEventListener("dragover", (e) => {
      if (!dragId) return;
      e.preventDefault();
      el.classList.add("drag-over");
    });
    el.addEventListener("dragleave", () => el.classList.remove("drag-over"));
    el.addEventListener("drop", (e) => {
      el.classList.remove("drag-over");
      if (!dragId || dragId === t.id) return;
      e.preventDefault();
      const from = state.tabs.findIndex((x) => x.id === dragId);
      const [moved] = state.tabs.splice(from, 1);
      const to = state.tabs.findIndex((x) => x.id === t.id);
      state.tabs.splice(to, 0, moved);
      dragId = null;
      emit("tabs");
      saveSession();
    });
    el.addEventListener("dragend", () => (dragId = null));
    scroll.appendChild(el);
  }
  const old = tabsEl.querySelector(".tabs-scroll");
  const sl = old?.scrollLeft ?? 0;
  if (old) old.replaceWith(scroll);
  else tabsEl.prepend(scroll);
  scroll.scrollLeft = sl;
  scroll.querySelector(".tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  welcomeEl.style.display = state.tabs.length ? "none" : "";
  document.body.classList.toggle("no-tabs", !state.tabs.length);
  const at = activeTab();
  document.body.dataset.active = at ? at.kind : "none";
  updateTitle();
}

function updateTitle() {
  const t = activeTab();
  const name = t ? (t.kind === "graph" ? "Graph" : titleOf(t.path!)) : state.vault?.name ?? "";
  document.title = name ? `${name} · sekanote` : "sekanote";
  import("@tauri-apps/api/window")
    .then((m) => m.getCurrentWindow().setTitle(document.title))
    .catch(() => {});
}

// ---------- open / activate / close ----------
export function activate(id: string) {
  if (state.activeId === id && views.get(id)?.el.classList.contains("active")) return;
  state.activeId = id;
  views.forEach((v, vid) => (vid === id ? v.show() : v.hide()));
  const t = activeTab();
  if (t?.kind === "note" && t.path) pushRecent(t.path);
  emit("tabs");
  emit("active", t);
  saveSession();
}

function mountView(tab: Tab): View {
  const v = tab.kind === "graph" ? new GraphView(tab) : new NoteView(tab);
  views.set(tab.id, v);
  viewsEl.appendChild(v.el);
  return v;
}

export interface OpenOpts {
  newTab?: boolean;
  mode?: Mode;
  /** Don't steal focus/activation (used for session restore). */
  background?: boolean;
}

export async function openNote(path: string, opts: OpenOpts = {}): Promise<Tab | null> {
  if (!path) return null;
  const existing = state.tabs.find((t) => t.path === path);
  if (existing) {
    if (opts.mode && existing.mode !== opts.mode) (views.get(existing.id) as NoteView).setMode(opts.mode);
    if (!opts.background) activate(existing.id);
    return existing;
  }

  // Unknown note (e.g. a [[ghost link]]): offer to create it.
  if (!state.byPath.has(path) && /\.md$/i.test(path)) {
    let exists = true;
    try {
      await api.readNote(path);
    } catch {
      exists = false;
    }
    if (!exists) {
      try {
        const dir = dirname(path);
        const created = await api.createNote(dir, stem(path));
        markOwnWrite(created);
        toast(`Created “${stem(path)}”`, { kind: "success", detail: created });
        path = created;
        opts = { ...opts, mode: opts.mode ?? "edit" };
        emit("refresh");
      } catch (e) {
        toast("Could not create note", { kind: "error", detail: String(e) });
        return null;
      }
    }
  }

  const cur = activeTab();
  let tab: Tab;
  const mode = opts.mode ?? state.prefs.defaultMode;
  if (!opts.newTab && !opts.background && cur && cur.kind === "note") {
    // Replace the active tab (like a browser), saving it first.
    await saveTab(cur);
    views.get(cur.id)?.destroy();
    views.delete(cur.id);
    tab = cur;
    Object.assign(tab, { id: newId(), path, mode, content: "", disk: "", dirty: false, loaded: false, conflict: false });
  } else {
    tab = { id: newId(), kind: "note", path, mode, content: "", disk: "", dirty: false, loaded: false, conflict: false };
    const idx = cur ? state.tabs.indexOf(cur) + 1 : state.tabs.length;
    state.tabs.splice(idx, 0, tab);
  }
  const view = mountView(tab) as NoteView;
  if (!opts.background) activate(tab.id);
  else emit("tabs");
  try {
    const content = await api.readNote(path);
    tab.content = tab.disk = content;
    tab.loaded = true;
    view.loaded();
    if (state.activeId === tab.id) {
      view.show();
      emit("active", tab);
      if (tab.mode !== "read") requestAnimationFrame(() => view.focusEditor());
    }
  } catch (e) {
    toast(`Could not open ${basename(path)}`, { kind: "error", detail: String(e) });
    await closeTab(tab.id, true);
    return null;
  }
  saveSession();
  return tab;
}

export function openGraph() {
  const g = state.tabs.find((t) => t.kind === "graph");
  if (g) return activate(g.id);
  const tab: Tab = { id: newId(), kind: "graph", mode: "read", content: "", disk: "", dirty: false, loaded: true, conflict: false };
  state.tabs.push(tab);
  mountView(tab);
  activate(tab.id);
}

export async function closeTab(id: string, skipSave = false) {
  const idx = state.tabs.findIndex((t) => t.id === id);
  if (idx < 0) return;
  const tab = state.tabs[idx];
  if (!skipSave) await saveTab(tab);
  clearTimeout(timers.get(id));
  views.get(id)?.destroy();
  views.delete(id);
  state.tabs.splice(idx, 1);
  if (state.activeId === id) {
    const next = state.tabs[idx] ?? state.tabs[idx - 1];
    state.activeId = null;
    if (next) activate(next.id);
    else {
      emit("tabs");
      emit("active", null);
    }
  } else emit("tabs");
  saveSession();
}

export function cycleTab(dir: 1 | -1) {
  if (state.tabs.length < 2) return;
  const i = state.tabs.findIndex((t) => t.id === state.activeId);
  const n = state.tabs[(i + dir + state.tabs.length) % state.tabs.length];
  activate(n.id);
}

export function setActiveMode(mode: Mode | "toggle") {
  const v = activeNoteView();
  if (!v) return;
  const m = mode === "toggle" ? (v.tab.mode === "read" ? "edit" : "read") : v.tab.mode === mode && mode === "split" ? "edit" : mode;
  v.setMode(m);
  saveSession();
}

// ---------- editing & saving ----------
function setStatus(s: typeof state.saveStatus) {
  state.saveStatus = s;
  emit("save");
}

// Typing path: keep it O(1). Only flag dirty, (re)arm the idle autosave and a lazy outline refresh.
const contentEmitters = new Map<string, number>();
function setDirtyClass(tab: Tab) {
  document.querySelectorAll<HTMLElement>(`.tab[data-id="${tab.id}"]`).forEach((el) => el.classList.toggle("dirty", tab.dirty));
}

function onChange(tab: Tab, doc: string) {
  tab.content = doc;
  const wasDirty = tab.dirty;
  tab.dirty = doc !== tab.disk;
  if (wasDirty !== tab.dirty) setDirtyClass(tab);
  if (tab.dirty) {
    if (state.saveStatus !== "dirty") setStatus("dirty");
    clearTimeout(timers.get(tab.id));
    // Save after a real pause in typing, never mid-burst.
    timers.set(tab.id, window.setTimeout(() => idle(() => void saveTab(tab)), 1000));
  }
  if (tab.id === state.activeId) {
    clearTimeout(contentEmitters.get(tab.id));
    contentEmitters.set(tab.id, window.setTimeout(() => idle(() => emit("content", tab)), 450));
  }
}

function idle(fn: () => void) {
  const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
  if (ric) ric(fn, { timeout: 400 });
  else setTimeout(fn, 0);
}

export async function saveTab(tab: Tab | null) {
  if (!tab || tab.kind !== "note" || !tab.loaded || !tab.dirty || !tab.path) return;
  clearTimeout(timers.get(tab.id));
  const snapshot = tab.content;
  const path = tab.path;
  setStatus("saving");
  try {
    markOwnWrite(path);
    const meta = await api.writeNote(path, snapshot);
    markOwnWrite(path);
    tab.disk = snapshot;
    tab.dirty = tab.content !== snapshot;
    const prev = state.byPath.get(meta.path);
    state.byPath.set(meta.path, meta);
    const i = state.index.findIndex((n) => n.path === meta.path);
    if (i >= 0) state.index[i] = meta;
    else state.index.push(meta);
    setDirtyClass(tab);
    emit("meta", meta);
    setStatus(tab.dirty ? "dirty" : "saved");
    // Title/tags/links changed: refresh the sidebar lazily (our own write is ignored by the watcher hook).
    const sig = (m?: typeof meta) => (m ? `${m.title}\u0001${m.tags.join(",")}\u0001${m.links.join(",")}` : "");
    if (sig(prev) !== sig(meta)) {
      idle(() => {
        (views.get(tab.id) as NoteView | undefined)?.updateHeader();
        emit("refresh-lazy");
      });
    }
  } catch (e) {
    setStatus("error");
    toast("Save failed", { kind: "error", detail: String(e) });
  }
}

export async function saveAll() {
  await Promise.all(state.tabs.map((t) => saveTab(t)));
}

function resolveConflict(tab: Tab, keepMine: boolean) {
  const v = views.get(tab.id) as NoteView | undefined;
  v?.setConflict(false);
  if (keepMine) {
    tab.dirty = true;
    void saveTab(tab);
  } else {
    void api.readNote(tab.path!).then((c) => {
      tab.content = tab.disk = c;
      tab.dirty = false;
      v?.reload();
      emit("tabs");
    });
  }
}

// ---------- reacting to disk changes ----------
export async function handleDiskChanges(paths: string[]) {
  const external: string[] = [];
  for (const p of paths) {
    if (!/\.md$/i.test(p)) continue;
    if (isOwnWrite(p)) continue;
    external.push(p);
  }
  for (const tab of [...state.tabs]) {
    if (tab.kind !== "note" || !tab.path || !external.includes(tab.path)) continue;
    let content: string;
    try {
      content = await api.readNote(tab.path);
    } catch {
      toast(`“${titleOf(tab.path)}” was deleted or moved`, { kind: "warn" });
      await closeTab(tab.id, true);
      continue;
    }
    if (content === tab.disk || content === tab.content) {
      tab.disk = content;
      tab.dirty = tab.content !== content;
      continue;
    }
    const v = views.get(tab.id) as NoteView;
    if (tab.dirty) {
      v.setConflict(true);
    } else {
      tab.content = tab.disk = content;
      v.reload();
      if (tab.id === state.activeId) emit("content", tab);
    }
  }
  const real = external.filter((p) => state.byPath.has(p));
  if (real.length === 1) {
    const p = real[0];
    toast(`Updated on disk: ${titleOf(p)}`, { detail: p, action: { label: "Open", run: () => void openNote(p, { newTab: true }) } });
  } else if (real.length > 1) {
    toast(`${real.length} notes updated on disk`, { detail: real.slice(0, 3).map(stem).join(", ") + (real.length > 3 ? "…" : "") });
  }
  // Graph tabs refresh.
  state.tabs.filter((t) => t.kind === "graph").forEach((t) => views.get(t.id)?.reload());
}

/** Update open tabs after a rename/move of `from` -> `to` (file or folder). */
export function applyRename(from: string, to: string) {
  for (const t of state.tabs) {
    if (!t.path) continue;
    if (t.path === from) t.path = to;
    else if (t.path.startsWith(from + "/")) t.path = to + t.path.slice(from.length);
    else continue;
    markOwnWrite(t.path);
    views.get(t.id)?.updateHeader();
  }
  renameInRecent(from, to);
  emit("tabs");
  saveSession();
}

export async function closeTabsUnder(path: string) {
  for (const t of [...state.tabs]) {
    if (t.path && (t.path === path || t.path.startsWith(path + "/"))) await closeTab(t.id, true);
  }
}

export function setThemeAll(t: "dark" | "light") {
  views.forEach((v) => v.setTheme(t));
}

export function refreshGraphs() {
  state.tabs.filter((t) => t.kind === "graph").forEach((t) => views.get(t.id)?.reload());
}

/** Restore last session's tabs. */
export async function restoreTabs(saved: { tabs: { kind: "note" | "graph"; path?: string; mode: Mode }[]; active: number } | null) {
  if (!saved?.tabs?.length) return;
  for (const t of saved.tabs) {
    if (t.kind === "graph") {
      const tab: Tab = { id: newId(), kind: "graph", mode: "read", content: "", disk: "", dirty: false, loaded: true, conflict: false };
      state.tabs.push(tab);
      mountView(tab);
    } else if (t.path && state.byPath.has(t.path)) {
      await openNote(t.path, { newTab: true, mode: t.mode, background: true });
    }
  }
  const target = state.tabs[Math.min(Math.max(saved.active, 0), state.tabs.length - 1)];
  if (target) activate(target.id);
}
