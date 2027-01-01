// Productivity features, wired into the shell with a few small hooks (see main.ts / ui/commands.ts):
//   tasks.ts       vault-wide Tasks view          Ctrl+Shift+T · sidebar "Tasks"
//   capture.ts     quick capture                   Ctrl+J · sidebar "Capture" · touch FAB
//   templates.ts   templates + daily navigation    Ctrl+Shift+N · Templates/ folder
//   starred.ts     starred notes in the sidebar    note menu · palette
//   history.ts     local version history           Ctrl+Alt+H · note menu
//   attachments.ts paste / drop / pick files       paste, drag & drop · palette
//   focus.ts       focus mode, typewriter, find    Ctrl+Shift+Enter · palette
import "./features.css";
import { h } from "../ui/icons";
import type { MenuEntry } from "../ui/menu";
import type { PaletteItem } from "../ui/palette";
import { activeTab, state } from "../ui/state";
import { openNote } from "../ui/tabs";
import { toast } from "../ui/toast";
import { initAttachments, pickAndInsert } from "./attachments";
import { openCapture } from "./capture";
import { ficon } from "./ficons";
import { findReplace, initFocus, isFocus, toggleFocus, toggleTypewriter } from "./focus";
import { initHistory, openHistory } from "./history";
import { initStarred, isStarred, toggleStar } from "./starred";
import { editDailyTemplate, insertTemplate, newFromTemplate, openDaily, saveAsTemplate, stepDaily } from "./templates";
import { initTaskBadge, openTasks } from "./tasks";

const requireNote = (fn: (p: string) => void) => () => {
  const p = activeTab()?.path;
  if (!p) return toast("Open a note first", { kind: "warn" });
  fn(p);
};

export function initFeatures(app: HTMLElement) {
  // Sidebar nav rows, right after "Today".
  const nav = app.querySelector<HTMLElement>(".sb-nav");
  if (nav) {
    const tasks = h(`<button data-feat="tasks">${ficon("listChecks", 16)}<span>Tasks</span><em class="nav-badge" style="display:none"></em><kbd>Ctrl ⇧ T</kbd></button>`);
    const capture = h(`<button data-feat="capture">${ficon("lightning", 16)}<span>Capture</span><kbd>Ctrl J</kbd></button>`);
    tasks.onclick = openTasks;
    capture.onclick = () => openCapture();
    const today = nav.querySelector('[data-nav="daily"]');
    nav.insertBefore(capture, today?.nextSibling ?? null);
    nav.insertBefore(tasks, capture);
    initTaskBadge(tasks.querySelector<HTMLElement>(".nav-badge")!);
  }
  const files = app.querySelector<HTMLElement>('.pane[data-pane="files"]');
  if (files) initStarred(files);
  const main = app.querySelector<HTMLElement>(".main");
  if (main) {
    initFocus(main);
    // Touch: a thumb-reachable capture button.
    const fab = h(`<button class="capture-fab" aria-label="Quick capture">${ficon("lightning", 22)}</button>`);
    fab.onclick = () => openCapture();
    main.appendChild(fab);
  }
  initHistory();
  initAttachments();
}

export function featureCommands(): PaletteItem[] {
  const p = activeTab()?.path;
  return [
    { title: "Tasks: all open tasks in the vault", icon: "task", keys: ["Ctrl", "⇧", "T"], run: openTasks },
    { title: "Quick capture", icon: "zap", keys: ["Ctrl", "J"], run: () => openCapture() },
    { title: "Quick capture: add a task to today", icon: "task", run: () => openCapture("task") },
    { title: "New note from template…", icon: "notePlus", keys: ["Ctrl", "⇧", "N"], run: () => void newFromTemplate() },
    { title: "Insert template into note…", icon: "copy", run: () => void insertTemplate() },
    { title: "Save this note as a template", icon: "copy", run: () => void saveAsTemplate() },
    { title: "Edit the daily note template", icon: "calendar", run: () => void editDailyTemplate() },
    { title: "Open yesterday's daily note", icon: "calendar", run: () => void openDaily(new Date(Date.now() - 864e5)) },
    { title: "Open tomorrow's daily note", icon: "calendar", run: () => void openDaily(new Date(Date.now() + 864e5)) },
    { title: "Previous daily note", icon: "arrowLeft", keys: ["Ctrl", "Alt", "←"], run: () => stepDaily(-1) },
    { title: "Next daily note", icon: "arrowRight", keys: ["Ctrl", "Alt", "→"], run: () => stepDaily(1) },
    { title: p && isStarred(p) ? "Unstar this note" : "Star this note", icon: "check", run: () => toggleStar() },
    { title: "Recent notes…", icon: "clock", keys: ["Ctrl", "⇧", "E"], run: recentNotes },
    { title: "Version history of this note", icon: "clock", keys: ["Ctrl", "Alt", "H"], run: requireNote((x) => void openHistory(x)) },
    { title: "Insert image or file…", icon: "image", run: pickAndInsert },
    { title: "Find and replace in note", icon: "search", keys: ["Ctrl", "F"], run: findReplace },
    { title: isFocus() ? "Leave focus mode" : "Focus mode", icon: "eye", keys: ["Ctrl", "⇧", "↵"], run: () => toggleFocus() },
    {
      title: document.body.classList.contains("typewriter") ? "Turn off typewriter scrolling" : "Typewriter scrolling (keep the caret centred)",
      icon: "text",
      run: toggleTypewriter,
    },
  ].map((c) => ({ ...c, group: "Commands" }));
}

/** Extra entries for the note "…" menu. */
export function featureNoteMenu(path: string): MenuEntry[] {
  return [
    { label: isStarred(path) ? "Unstar" : "Star", icon: "check", run: () => toggleStar(path) },
    { label: "Version history", icon: "clock", hint: "Ctrl Alt H", run: () => void openHistory(path) },
    { label: "Insert template…", icon: "copy", run: () => void insertTemplate() },
    { label: "Insert image or file…", icon: "image", run: pickAndInsert },
  ];
}

function recentNotes() {
  void import("../ui/palette").then(({ openPalette, rank }) =>
    openPalette({
      placeholder: "Recent notes…",
      mode: "Recent",
      source: (q) =>
        rank(
          q,
          state.recent
            .filter((p) => state.byPath.has(p))
            .map((p) => ({ title: state.byPath.get(p)!.title, sub: p, icon: "note", group: "Recent", run: () => void openNote(p) })),
          40
        ),
      empty: "No recent notes",
    })
  );
}

/** Global shortcuts for the features. Returns true when handled. */
export function handleFeatureKey(e: KeyboardEvent): boolean {
  const mod = e.ctrlKey || e.metaKey;
  if (!mod) return false;
  const k = e.key.toLowerCase();
  if (e.shiftKey && !e.altKey) {
    if (k === "t") return openTasks(), true;
    if (k === "n") return void newFromTemplate(), true;
    if (k === "e") return recentNotes(), true;
    if (e.key === "Enter") return toggleFocus(), true;
    return false;
  }
  if (e.altKey && !e.shiftKey) {
    if (k === "h") return requireNote((x) => void openHistory(x))(), true;
    if (e.key === "ArrowLeft") return stepDaily(-1), true;
    if (e.key === "ArrowRight") return stepDaily(1), true;
    return false;
  }
  if (!e.shiftKey && !e.altKey && k === "j") return openCapture(), true;
  return false;
}
