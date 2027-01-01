// Command palette (Ctrl+K) and quick open (Ctrl+P).
import { openVaultManager } from "./vaults";
import {
  copyMarkdown,
  copyPath,
  dailyNote,
  deletePath,
  exportHtml,
  moveDialog,
  newFolder,
  newNote,
  refreshAll,
  reveal,
  toggleTheme,
  pickVaultFolder,
  exportVaultZip,
  pasteFromAI,
  pickFolder,
} from "./actions";
import { cycleWidth, zoomIn, zoomOut, zoomReset } from "./viewprefs";
import { openConnectAI, openSettings } from "./connect";
import { openSyncPanel, syncNow } from "./sync";
import { openPalette, rank, type PaletteItem } from "./palette";
import { activeTab, dirname, emit, state } from "./state";
import { isWeb } from "../api";
import { cycleTab, closeTab, openGraph, openNote, setActiveMode } from "./tabs";
import { startRename, collapseAll, expandAll } from "./tree";
import { clearInk, inkVisible, toggleDraw, toggleInkVisible } from "../ink";
import { toast } from "./toast";
import { featureCommands } from "../features";

export interface ShellHooks {
  toggleSidebar(): void;
  toggleRight(): void;
  showPane(p: "files" | "search" | "tags"): void;
  focusSearch(): void;
}

let shell: ShellHooks;
export function setShellHooks(s: ShellHooks) {
  shell = s;
}

function requireNote(fn: (path: string) => void) {
  return () => {
    const t = activeTab();
    if (!t?.path) return toast("Open a note first", { kind: "warn" });
    fn(t.path);
  };
}

export function commands(): PaletteItem[] {
  return [
    { title: "New note", icon: "notePlus", keys: ["Ctrl", "N"], run: () => newNote() },
    { title: "New folder", sub: "In the current note's folder · use / to nest", icon: "folderPlus", run: () => newFolder() },
    { title: "New folder at vault root", icon: "folderPlus", run: () => newFolder("") },
    { title: "Move folder to…", icon: "move", run: () => pickFolder("Move which folder?", moveDialog) },
    { title: "Rename folder…", icon: "edit", run: () => pickFolder("Rename which folder?", (f) => (shell.showPane("files"), startRename(f))) },
    { title: "Delete folder…", icon: "trash", run: () => pickFolder("Delete which folder?", (f) => deletePath(f, true)) },
    { title: "Reveal note in file tree", icon: "folderOpen", run: requireNote((p) => (shell.showPane("files"), emit("reveal", p))) },
    { title: "Open today's daily note", icon: "calendar", keys: ["Ctrl", "D"], run: dailyNote },
    { title: "Paste note from AI (clipboard)", icon: "clipboard", keys: ["Ctrl", "⇧", "V"], run: pasteFromAI },
    { title: "Zoom in", icon: "zoomIn", keys: ["Ctrl", "+"], run: zoomIn },
    { title: "Zoom out", icon: "zoomOut", keys: ["Ctrl", "−"], run: zoomOut },
    { title: "Reset zoom", icon: "text", keys: ["Ctrl", "0"], run: zoomReset },
    { title: "Cycle page width (normal / wide / full)", icon: "width", keys: ["Ctrl", "⇧", "W"], run: cycleWidth },
    { title: "Quick open note", icon: "search", keys: ["Ctrl", "P"], run: () => quickOpen() },
    { title: "Search in all notes", icon: "search", keys: ["Ctrl", "⇧", "F"], run: () => shell.focusSearch() },
    { title: "Open graph view", icon: "graph", keys: ["Ctrl", "G"], run: openGraph },
    { title: "Browse tags", icon: "hash", run: () => shell.showPane("tags") },
    { title: "Toggle read / edit mode", icon: "pencil", keys: ["Ctrl", "E"], run: () => setActiveMode("toggle") },
    { title: "Draw on note (handwriting)", icon: "inkPen", keys: ["D"], run: toggleDraw },
    { title: inkVisible() ? "Hide handwriting" : "Show handwriting", icon: inkVisible() ? "eyeSlash" : "eye", run: toggleInkVisible },
    { title: "Clear handwriting on this note", icon: "eraser", run: clearInk },
    { title: "Toggle split view", icon: "columns", keys: ["Ctrl", "\\"], run: () => setActiveMode("split") },
    { title: `Switch to ${state.theme === "dark" ? "light" : "dark"} theme`, icon: state.theme === "dark" ? "sun" : "moon", run: toggleTheme },
    { title: "Toggle left sidebar", icon: "sidebar", keys: ["Ctrl", "B"], run: () => shell.toggleSidebar() },
    { title: "Toggle outline & backlinks", icon: "panelRight", keys: ["Ctrl", "⇧", "B"], run: () => shell.toggleRight() },
    { title: "Connect AI (Claude, GPT, MCP)", icon: "sparkles", run: openConnectAI },
    { title: "Sync now", icon: "refresh", run: () => void syncNow() },
    { title: "Google Drive sync", icon: "cloud", run: openSyncPanel },
    { title: "Manage vaults: switch, create, rename", icon: "vault", run: openVaultManager },
    { title: isWeb ? "Import folder of notes…" : "Open folder as vault…", icon: "folderOpen", run: pickVaultFolder },
    ...(isWeb ? [{ title: "Export vault (.zip)", icon: "download", run: exportVaultZip }] : []),
    { title: "Export note as HTML", icon: "download", run: exportHtml },
    { title: "Copy note as Markdown", icon: "copy", run: copyMarkdown },
    { title: "Copy note path", icon: "copy", run: requireNote(copyPath) },
    { title: "Rename note", icon: "edit", keys: ["F2"], run: requireNote(startRename) },
    { title: "Move note to…", icon: "move", run: requireNote(moveDialog) },
    ...(isWeb ? [] : [{ title: "Reveal note in file manager", icon: "external", run: requireNote((p) => reveal(p)) }]),
    { title: "Delete note", icon: "trash", run: requireNote((p) => deletePath(p)) },
    { title: "Close tab", icon: "x", keys: ["Ctrl", "W"], run: () => state.activeId && closeTab(state.activeId) },
    { title: "Next tab", icon: "chevron", keys: ["Ctrl", "Tab"], run: () => cycleTab(1) },
    { title: "Collapse all folders", icon: "folder", run: collapseAll },
    { title: "Expand all folders", icon: "folderOpen", run: () => expandAll() },
    { title: "Reload vault index", icon: "refresh", run: refreshAll },
    { title: "Settings", icon: "settings", keys: ["Ctrl", ","], run: openSettings },
  ].map((c): PaletteItem => ({ ...c, group: "Commands" })).concat(featureCommands());
}

function noteItems(): PaletteItem[] {
  const recentRank = new Map(state.recent.map((p, i) => [p, i]));
  return [...state.index]
    .sort((a, b) => {
      const ra = recentRank.get(a.path) ?? 1e6;
      const rb = recentRank.get(b.path) ?? 1e6;
      return ra - rb || b.mtime - a.mtime;
    })
    .map((n) => {
      const r = recentRank.get(n.path);
      return {
        title: n.title,
        sub: n.path,
        icon: "note",
        // Small boost for recent notes so they win ties.
        score: r !== undefined ? Math.max(0, 12 - r) : 0,
        group: r !== undefined ? "Recent" : "Notes",
        run: () => void openNote(n.path, { newTab: true }),
      };
    });
}

export function commandPalette(initial = "") {
  openPalette({
    placeholder: "Type a command…",
    mode: "Commands",
    initial,
    source: (q) => {
      if (q.startsWith(">")) q = q.slice(1);
      return rank(q, commands());
    },
  });
}

export function quickOpen() {
  openPalette({
    placeholder: "Find a note…   ( > for commands )",
    mode: "Notes",
    source: (q) => {
      if (q.startsWith(">")) return rank(q.slice(1), commands());
      const items = noteItems();
      const ranked = q.trim() ? rank(q, items).map((i) => ({ ...i, group: "Notes" })) : rank("", items, 40);
      const exact = state.index.some((n) => n.title.toLowerCase() === q.trim().toLowerCase());
      if (q.trim() && !exact) {
        const name = q.trim();
        const dir = activeTab()?.path ? dirname(activeTab()!.path!) : "";
        ranked.push({
          title: `Create “${name}”`,
          sub: dir ? `in ${dir}` : "in vault root",
          icon: "plus",
          group: "Create",
          run: () => void openNote(dir ? `${dir}/${name}.md` : `${name}.md`, { newTab: true, mode: "edit" }),
        });
      }
      return ranked;
    },
    empty: "No notes",
  });
}
