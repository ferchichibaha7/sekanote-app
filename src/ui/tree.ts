// File tree: nested folders, drag to move (mouse, touch and pen), inline rename, row menus.
//
// Input model (same code path for every pointer type, so it works on the tablet and the PC):
//   mouse          press + move 5px            -> drag
//                  right-click / ⋯ button      -> row menu
//   touch / pen    long-press (~0.45s), lift   -> row menu (same as right-click)
//                  long-press, then move       -> drag (the tree stops scrolling while you drag)
//                  ⋯ button (always visible on touch screens) -> row menu
// While dragging: hovering a closed folder opens it, the tree auto-scrolls near its edges, dropping
// on a note drops into that note's folder, dropping on empty space moves to the vault root, Esc cancels.
import type { TreeNode } from "../api";
import { api, isWeb } from "../api";
import {
  allFolders,
  copyPath,
  deletePath,
  moveDialog,
  moveToFolder,
  newFolder,
  newNote,
  renameTo,
  reveal,
} from "./actions";
import { esc, h, icon } from "./icons";
import { closeMenu, showMenu, type MenuEntry } from "./menu";
import { activeTab, basename, dirname, on, savePrefs, state, stem } from "./state";
import { openNote } from "./tabs";

let host: HTMLElement;
let renaming: string | null = null;

const LONG_PRESS_MS = 450;
const TOUCH_SLOP = 9; // px a finger may wander before a long-press is abandoned (it's a scroll)
const MOUSE_SLOP = 5;
const HOVER_OPEN_MS = 650;
const EDGE = 44; // auto-scroll zone (px from the tree's top/bottom edge)

export function initTree(el: HTMLElement) {
  host = el;
  on("tree", render);
  on("index", () => state.prefs.sort === "modified" && render());
  on("active", markActive);
  on("tabs", markActive);
  on("reveal", (p) => typeof p === "string" && revealInTree(p));

  host.addEventListener("contextmenu", (e) => {
    if ((e.target as HTMLElement).closest(".tree-row")) return;
    e.preventDefault();
    showMenu(e.clientX, e.clientY, rootMenu());
  });
  host.addEventListener("pointerdown", onPointerDown);
  // Rows handle their own clicks; this catches the ⋯ / + buttons and suppresses the click after a drag.
  host.addEventListener("click", onClick, true);
  // While a touch drag (or an armed long-press) is in progress the tree must not scroll.
  host.addEventListener(
    "touchmove",
    (e) => {
      if (press?.armed || drag) e.preventDefault();
    },
    { passive: false },
  );
  // After a long-press menu or a touch drop the browser would still emit compatibility mouse events
  // and a click for this touch (closing the menu we just opened / opening the row): cancel them.
  host.addEventListener(
    "touchend",
    (e) => {
      if (eatTouchEnd) {
        eatTouchEnd = false;
        if (e.cancelable) e.preventDefault();
      }
    },
    { passive: false },
  );
}

let eatTouchEnd = false;

function rootMenu(): MenuEntry[] {
  return [
    { label: "New note", icon: "notePlus", run: () => newNote("") },
    { label: "New folder", icon: "folderPlus", run: () => newFolder("") },
    { sep: true },
    { label: "Expand all folders", icon: "folderOpen", run: expandAll },
    { label: "Collapse all folders", icon: "folder", run: collapseAll },
    ...(isWeb ? [] : [{ sep: true as const }, { label: "Reveal vault in file manager", icon: "external", run: () => reveal("", true) }]),
  ];
}

function rowMenu(n: TreeNode): MenuEntry[] {
  const isDir = n.is_dir;
  const open = state.prefs.expanded.includes(n.path);
  return [
    ...(isDir
      ? [
          { header: n.path },
          { label: "New note here", icon: "notePlus", run: () => newNote(n.path) },
          { label: "New folder inside", icon: "folderPlus", run: () => newFolder(n.path) },
          { sep: true as const },
          open
            ? { label: "Collapse", icon: "folder", run: () => toggle(n.path, false) }
            : { label: "Expand", icon: "folderOpen", run: () => toggle(n.path, true) },
          ...(n.children.some((c) => c.is_dir) ? [{ label: "Expand all inside", icon: "folderOpen", run: () => expandAll(n.path) }] : []),
          { sep: true as const },
        ]
      : n.kind === "note"
      ? [
          { label: "Open in new tab", icon: "plus", run: () => void openNote(n.path, { newTab: true }) },
          { label: "Open in edit mode", icon: "pencil", run: () => void openNote(n.path, { newTab: true, mode: "edit" as const }) },
          { label: "New note next to it", icon: "notePlus", run: () => newNote(dirname(n.path)) },
          { label: "New folder next to it", icon: "folderPlus", run: () => newFolder(dirname(n.path)) },
          { sep: true as const },
        ]
      : []),
    { label: "Rename", icon: "edit", hint: "F2", run: () => startRename(n.path) },
    { label: "Move to…", icon: "move", run: () => moveDialog(n.path) },
    ...(isWeb ? [] : [{ label: "Reveal in file manager", icon: "external", run: () => reveal(n.path, isDir) }]),
    { label: "Copy path", icon: "copy", run: () => copyPath(n.path) },
    { sep: true },
    { label: isDir ? "Delete folder" : "Delete", icon: "trash", danger: true, run: () => deletePath(n.path, isDir) },
  ];
}

// ---------------------------------------------------------------- render

// Per-render memo: sorting by mtime and the folder note counts used to re-walk whole subtrees
// for every comparison / row, which is quadratic-ish on a 2000-note vault.
let mtimeMemo = new Map<TreeNode, number>();
let countMemo = new Map<TreeNode, number>();
/** path -> node of the last render (rows look their node up through this). */
let nodes = new Map<string, TreeNode>();

function mtimeOf(n: TreeNode): number {
  if (!n.is_dir) return state.byPath.get(n.path)?.mtime ?? 0;
  const hit = mtimeMemo.get(n);
  if (hit !== undefined) return hit;
  let m = 0;
  for (const c of n.children) m = Math.max(m, mtimeOf(c));
  mtimeMemo.set(n, m);
  return m;
}

function countNotes(n: TreeNode): number {
  const hit = countMemo.get(n);
  if (hit !== undefined) return hit;
  let c = 0;
  for (const ch of n.children) c += ch.is_dir ? countNotes(ch) : ch.kind === "note" ? 1 : 0;
  countMemo.set(n, c);
  return c;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const labelOf = (n: TreeNode) => (n.kind === "note" ? stem(n.name) : n.name);

function sorted(children: TreeNode[]): TreeNode[] {
  const byName = (a: TreeNode, b: TreeNode) => collator.compare(labelOf(a), labelOf(b));
  const by = state.prefs.sort === "modified" ? (a: TreeNode, b: TreeNode) => mtimeOf(b) - mtimeOf(a) || byName(a, b) : byName;
  if (state.prefs.foldersFirst === false) return [...children].sort(by);
  const dirs = children.filter((c) => c.is_dir).sort(by);
  const files = children.filter((c) => !c.is_dir).sort(by);
  return [...dirs, ...files];
}

export function render() {
  if (!host) return;
  mtimeMemo = new Map();
  countMemo = new Map();
  nodes = new Map();
  const scroll = host.scrollTop;
  const root = state.tree;
  const wrap = h(`<div class="tree" role="tree"></div>`);
  if (!root || !root.children.length) {
    wrap.appendChild(h(`<div class="tree-empty"><div>Nothing here yet.</div><div class="faint">Press <kbd>Ctrl</kbd> <kbd>N</kbd> to write your first note.</div></div>`));
  } else {
    const expanded = new Set(state.prefs.expanded);
    const build = (list: TreeNode[], depth: number, parent: HTMLElement) => {
      for (const n of sorted(list)) {
        nodes.set(n.path, n);
        const open = n.is_dir && expanded.has(n.path);
        // Keep the row being touched/dragged: touch events stay bound to the element the finger went
        // down on, and a replaced (detached) row would stop delivering them to the tree.
        const keep = press && press.path === n.path ? press.row : null;
        parent.appendChild(keep ?? rowFor(n, depth, open));
        if (open) {
          const kids = h(`<div class="tree-children" role="group" style="--guide:${depth * 14 + 15}px"></div>`);
          if (n.children.length) build(n.children, depth + 1, kids);
          else kids.appendChild(h(`<div class="tree-empty-dir" style="padding-left:${(depth + 1) * 14 + 26}px">Empty folder</div>`));
          parent.appendChild(kids);
        }
      }
    };
    build(root.children, 0, wrap);
  }
  host.replaceChildren(wrap);
  host.scrollTop = scroll;
  markActive();
  if (drag) {
    host.querySelector(`.tree-row[data-path="${CSS.escape(drag.path)}"]`)?.classList.add("dragging");
    paintTarget();
  }
}

function rowFor(n: TreeNode, depth: number, open: boolean): HTMLElement {
  const ic = n.is_dir ? (open ? "folderOpen" : "folder") : n.kind === "note" ? "note" : /\.(png|jpe?g|gif|svg|webp)$/i.test(n.name) ? "image" : "paperclip";
  const count = n.is_dir ? countNotes(n) : 0;
  const row = h(`<div class="tree-row ${n.is_dir ? "dir" : n.kind}" role="treeitem" ${n.is_dir ? `aria-expanded="${open}"` : ""} data-path="${esc(n.path)}" style="padding-left:${depth * 14 + 8}px">
    <span class="chev ${open ? "open" : ""}">${n.is_dir ? icon("chevron", 10, "bold") : ""}</span>
    <span class="ico">${icon(ic, 15)}</span>
    <span class="label">${esc(labelOf(n))}</span>
    ${n.is_dir ? `<span class="count" title="${count} note${count === 1 ? "" : "s"}">${count || ""}</span>` : ""}
    <span class="actions">
      ${n.is_dir ? `<button class="icon-btn xs" data-act="note" title="New note in this folder" aria-label="New note in this folder">${icon("plus", 13)}</button>
      <button class="icon-btn xs hover-only" data-act="folder" title="New folder inside" aria-label="New folder inside">${icon("folderPlus", 13)}</button>` : ""}
      <button class="icon-btn xs" data-act="more" title="More actions" aria-label="More actions">${icon("more", 14, "bold")}</button>
    </span>
  </div>`);

  row.addEventListener("click", (e) => {
    if ((e.target as HTMLElement).closest("[data-act]")) return; // handled in onClick
    if (renaming === n.path) return;
    if (n.is_dir) toggle(n.path);
    else if (n.kind === "note") void openNote(n.path, { newTab: e.ctrlKey || e.metaKey });
    else void api.openExternal(n.path);
  });
  row.addEventListener("auxclick", (e) => {
    if (e.button === 1 && n.kind === "note") {
      e.preventDefault();
      void openNote(n.path, { newTab: true });
    }
  });
  row.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    e.stopPropagation();
    // On touch the long-press is ours (menu on lift, drag on move); ignore the browser's own.
    if (press && press.type !== "mouse") return;
    if (renaming === n.path) return;
    showMenu(e.clientX, e.clientY, rowMenu(n));
  });
  return row;
}

let suppressClick = false;
function onClick(e: MouseEvent) {
  if (suppressClick) {
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-act]");
  const row = btn?.closest<HTMLElement>(".tree-row");
  if (!btn || !row) return;
  e.stopPropagation();
  const n = nodes.get(row.dataset.path!);
  if (!n) return;
  const act = btn.dataset.act;
  if (act === "note") void newNote(n.path);
  else if (act === "folder") void newFolder(n.path);
  else if (act === "more") {
    const r = btn.getBoundingClientRect();
    showMenu(r.left, r.bottom + 4, rowMenu(n));
  }
}

// ---------------------------------------------------------------- pointer: long-press + drag

interface Press {
  id: number;
  type: string;
  x: number;
  y: number;
  path: string;
  row: HTMLElement;
  armed: boolean; // touch/pen: the long-press fired
  timer: number;
}
interface Drag {
  path: string;
  isDir: boolean;
  ghost: HTMLElement;
  x: number;
  y: number;
  target: string | null; // destination folder ("" = vault root), null = no valid drop here
  hoverPath: string | null;
  hoverTimer: number;
  raf: number;
}
let press: Press | null = null;
let drag: Drag | null = null;

function onPointerDown(e: PointerEvent) {
  if (press || drag) return;
  if (e.pointerType === "mouse" && e.button !== 0) return;
  const t = e.target as HTMLElement;
  const row = t.closest<HTMLElement>(".tree-row");
  if (!row || t.closest("[data-act], input")) return;
  const path = row.dataset.path!;
  if (renaming === path) return;
  press = { id: e.pointerId, type: e.pointerType, x: e.clientX, y: e.clientY, path, row, armed: false, timer: 0 };
  if (e.pointerType !== "mouse") {
    press.timer = window.setTimeout(() => {
      if (!press) return;
      press.armed = true;
      navigator.vibrate?.(12);
      press.row.classList.add("lifted");
    }, LONG_PRESS_MS);
  }
  document.addEventListener("pointermove", onPointerMove, true);
  document.addEventListener("pointerup", onPointerUp, true);
  document.addEventListener("pointercancel", onPointerCancel, true);
  document.addEventListener("keydown", onKey, true);
}

function endPress() {
  if (press) {
    clearTimeout(press.timer);
    press.row.classList.remove("lifted");
  }
  press = null;
  document.removeEventListener("pointermove", onPointerMove, true);
  document.removeEventListener("pointerup", onPointerUp, true);
  document.removeEventListener("pointercancel", onPointerCancel, true);
  document.removeEventListener("keydown", onKey, true);
}

function onPointerMove(e: PointerEvent) {
  if (!press || e.pointerId !== press.id) return;
  if (drag) {
    e.preventDefault();
    drag.x = e.clientX;
    drag.y = e.clientY;
    moveGhost();
    updateTarget();
    return;
  }
  const d = Math.hypot(e.clientX - press.x, e.clientY - press.y);
  if (press.type === "mouse") {
    if (d > MOUSE_SLOP) startDrag(e);
  } else if (press.armed) {
    if (d > TOUCH_SLOP) startDrag(e);
  } else if (d > TOUCH_SLOP) endPress(); // finger moved before the long-press: it's a scroll
}

function onPointerUp(e: PointerEvent) {
  if (!press || e.pointerId !== press.id) return;
  if (drag) {
    const { path, target } = drag;
    swallowClick();
    stopDrag();
    endPress();
    if (target !== null && target !== dirname(path)) void moveToFolder(target, path);
    return;
  }
  if (press.armed) {
    // Long-press and lift without moving: the row menu, like a right-click.
    const n = nodes.get(press.path);
    const { x, y } = press;
    swallowClick();
    endPress();
    if (n) showMenu(x, y, rowMenu(n));
    return;
  }
  endPress();
}

function onPointerCancel(e: PointerEvent) {
  if (!press || e.pointerId !== press.id) return;
  stopDrag();
  endPress();
}

function onKey(e: KeyboardEvent) {
  if (e.key !== "Escape") return;
  e.preventDefault();
  e.stopPropagation();
  swallowClick();
  stopDrag();
  endPress();
}

/** The click that follows a drop / long-press must not open the row (or close the drawer). */
function swallowClick() {
  if (press && press.type !== "mouse") eatTouchEnd = true;
  suppressClick = true;
  const stop = (e: Event) => {
    e.preventDefault();
    e.stopPropagation();
  };
  window.addEventListener("click", stop, { capture: true, once: true });
  setTimeout(() => {
    suppressClick = false;
    window.removeEventListener("click", stop, { capture: true });
  }, 350);
}

function startDrag(e: PointerEvent) {
  if (!press) return;
  const n = nodes.get(press.path);
  if (!n) return endPress();
  closeMenu();
  press.row.classList.remove("lifted");
  try {
    press.row.setPointerCapture?.(press.id);
  } catch {
    /* pointer already gone */
  }
  const ghost = h(`<div class="tree-ghost">${icon(n.is_dir ? "folder" : "note", 14)}<span>${esc(labelOf(n))}</span><span class="tg-dest"></span></div>`);
  document.body.appendChild(ghost);
  drag = { path: n.path, isDir: n.is_dir, ghost, x: e.clientX, y: e.clientY, target: null, hoverPath: null, hoverTimer: 0, raf: 0 };
  document.body.classList.add("tree-dragging");
  press.row.classList.add("dragging");
  moveGhost();
  updateTarget();
  const tick = () => {
    if (!drag) return;
    autoScroll();
    drag.raf = requestAnimationFrame(tick);
  };
  drag.raf = requestAnimationFrame(tick);
}

function stopDrag() {
  if (!drag) return;
  cancelAnimationFrame(drag.raf);
  clearTimeout(drag.hoverTimer);
  drag.ghost.remove();
  drag = null;
  document.body.classList.remove("tree-dragging");
  host.querySelectorAll(".dragging, .drop-target").forEach((x) => x.classList.remove("dragging", "drop-target"));
  host.querySelector(".tree")?.classList.remove("drop-root");
}

function moveGhost() {
  if (!drag) return;
  // Offset so a finger doesn't hide it.
  const off = press?.type === "mouse" ? 14 : 28;
  drag.ghost.style.transform = `translate3d(${drag.x + 12}px, ${drag.y - off}px, 0)`;
}

/** Work out the drop folder under the pointer. */
function updateTarget() {
  if (!drag) return;
  const el = document.elementFromPoint(drag.x, drag.y) as HTMLElement | null;
  let target: string | null = null;
  let hover: string | null = null;
  if (el && host.contains(el)) {
    const row = el.closest<HTMLElement>(".tree-row");
    if (row) {
      const p = row.dataset.path!;
      const n = nodes.get(p);
      if (n?.is_dir) {
        target = p;
        hover = p;
      } else target = dirname(p); // dropping on a note = into its folder
    } else {
      const kids = el.closest<HTMLElement>(".tree-children");
      const owner = kids?.previousElementSibling as HTMLElement | null;
      target = owner?.classList.contains("tree-row") ? owner.dataset.path! : "";
    }
  }
  // Not into itself / its own subfolders.
  if (target !== null && (target === drag.path || target.startsWith(drag.path + "/"))) target = null;
  drag.target = target;
  if (hover !== drag.hoverPath) {
    clearTimeout(drag.hoverTimer);
    drag.hoverPath = hover;
    if (hover && target === hover && !state.prefs.expanded.includes(hover)) {
      drag.hoverTimer = window.setTimeout(() => {
        if (drag && drag.hoverPath === hover) toggle(hover, true);
      }, HOVER_OPEN_MS);
    }
  }
  paintTarget();
}

function paintTarget() {
  if (!drag) return;
  host.querySelectorAll(".drop-target").forEach((x) => x.classList.remove("drop-target"));
  const t = drag.target;
  const same = t !== null && t === dirname(drag.path);
  host.querySelector(".tree")?.classList.toggle("drop-root", t === "" && !same);
  if (t && !same) host.querySelector(`.tree-row[data-path="${CSS.escape(t)}"]`)?.classList.add("drop-target");
  const dest = drag.ghost.querySelector<HTMLElement>(".tg-dest")!;
  dest.textContent = t === null ? "" : same ? "already here" : `→ ${t ? basename(t) : "vault root"}`;
  drag.ghost.classList.toggle("no-drop", t === null || same);
}

function autoScroll() {
  if (!drag) return;
  const r = host.getBoundingClientRect();
  let dy = 0;
  if (drag.y < r.top + EDGE) dy = -Math.ceil(((r.top + EDGE - drag.y) / EDGE) * 14);
  else if (drag.y > r.bottom - EDGE) dy = Math.ceil(((drag.y - (r.bottom - EDGE)) / EDGE) * 14);
  if (!dy || drag.x < r.left - 40 || drag.x > r.right + 40) return;
  const before = host.scrollTop;
  host.scrollTop += Math.max(-24, Math.min(24, dy));
  if (host.scrollTop !== before) updateTarget();
}

// ---------------------------------------------------------------- expand / collapse

export function toggle(path: string, force?: boolean) {
  const set = new Set(state.prefs.expanded);
  const open = force ?? !set.has(path);
  if (open === set.has(path)) return;
  if (open) set.add(path);
  else set.delete(path);
  state.prefs.expanded = Array.from(set);
  savePrefs();
  render();
}

export function collapseAll() {
  state.prefs.expanded = [];
  savePrefs();
  render();
}

/** Open every folder (or every folder inside `under`). */
export function expandAll(under?: string) {
  const all = allFolders().filter((f) => !under || f === under || f.startsWith(under + "/"));
  state.prefs.expanded = Array.from(new Set([...state.prefs.expanded, ...all]));
  savePrefs();
  render();
}

function markActive() {
  if (!host) return;
  const p = activeTab()?.path;
  host.querySelectorAll(".tree-row.active").forEach((r) => r.classList.remove("active"));
  if (!p) return;
  const row = host.querySelector<HTMLElement>(`.tree-row[data-path="${CSS.escape(p)}"]`);
  if (row) {
    row.classList.add("active");
    const r = row.getBoundingClientRect();
    const hr = host.getBoundingClientRect();
    if (r.top < hr.top || r.bottom > hr.bottom) row.scrollIntoView({ block: "nearest" });
  }
}

/** Expand to and highlight a path (used by breadcrumbs / reveal). "" = the vault root. */
export function revealInTree(path: string) {
  if (!host) return;
  const set = new Set(state.prefs.expanded);
  if (path) {
    let acc = "";
    for (const p of path.split("/")) {
      acc = acc ? `${acc}/${p}` : p;
      set.add(acc);
    }
  }
  state.prefs.expanded = Array.from(set);
  savePrefs();
  render();
  if (!path) {
    host.scrollTo({ top: 0, behavior: "smooth" });
    return;
  }
  const row = host.querySelector<HTMLElement>(`.tree-row[data-path="${CSS.escape(path)}"]`);
  row?.scrollIntoView({ block: "center" });
  row?.animate([{ background: "var(--accent-soft)" }, { background: "transparent" }], { duration: 1200 });
}

// ---------------------------------------------------------------- rename

export function startRename(path: string) {
  revealInTree(path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
  const row = host.querySelector<HTMLElement>(`.tree-row[data-path="${CSS.escape(path)}"]`);
  if (!row) return;
  const label = row.querySelector<HTMLElement>(".label")!;
  const isDir = row.classList.contains("dir");
  const name = basename(path);
  const shown = isDir ? name : stem(name);
  const input = h<HTMLInputElement>(`<input class="rename-input" spellcheck="false" enterkeyhint="done" />`);
  input.value = shown;
  label.replaceWith(input);
  row.classList.add("renaming");
  renaming = path;
  input.focus();
  input.select();
  let done = false;
  const finish = (commit: boolean) => {
    if (done) return;
    done = true;
    renaming = null;
    const v = input.value.trim();
    if (commit && v && v !== shown) {
      const ext = !isDir && /\.[^.]+$/.test(name) && !/\.md$/i.test(name) ? name.slice(name.lastIndexOf(".")) : "";
      void renameTo(path, v + ext, isDir);
    } else render();
  };
  input.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") finish(true);
    else if (e.key === "Escape") finish(false);
  });
  input.addEventListener("blur", () => finish(true));
  input.addEventListener("click", (e) => e.stopPropagation());
  input.addEventListener("pointerdown", (e) => e.stopPropagation());
}
