// User-level actions shared by the tree, palette, menus and shortcuts.
import { api, isWeb } from "../api";
import { esc } from "./icons";
import { confirmModal, promptModal } from "./modal";
import { openPalette, rank, type PaletteItem } from "./palette";
import {
  activeTab,
  basename,
  dirname,
  emit,
  loadRecent,
  loadSession,
  markOwnWrite,
  savePrefs,
  setIndex,
  state,
  stem,
  titleOf,
} from "./state";
import type { TreeNode as TreeNodeLike } from "../api";
import {
  activeNoteView,
  applyRename,
  closeTab,
  closeTabsUnder,
  openNote,
  restoreTabs,
  saveAll,
  setThemeAll,
} from "./tabs";
import { toast } from "./toast";
import { ensureDaily } from "../features/daily";
import { renameStar } from "../features/starred";

export function currentDir(): string {
  const t = activeTab();
  return t?.path ? dirname(t.path) : "";
}

function join(dir: string, name: string) {
  return dir ? `${dir}/${name}` : name;
}

// ---------- data refresh ----------
let refreshing: Promise<void> | null = null;
let again = false;
export async function refreshAll(): Promise<void> {
  if (refreshing) {
    again = true;
    return refreshing;
  }
  refreshing = (async () => {
    try {
      const [index, tree, tags] = await Promise.all([api.getIndex(), api.listTree(), api.tags()]);
      state.tree = tree;
      state.tags = tags;
      setIndex(index);
      emit("tree");
      emit("tags");
    } catch (e) {
      console.error("refresh failed", e);
    }
  })();
  await refreshing;
  refreshing = null;
  if (again) {
    again = false;
    await refreshAll();
  }
}

// ---------- create ----------
export async function newNote(dir = currentDir()) {
  const title = await promptModal("New note", {
    label: dir ? `In folder “${dir}”` : "In the vault root",
    value: "Untitled",
    ok: "Create",
  });
  if (!title) return;
  try {
    const path = await api.createNote(dir, title);
    markOwnWrite(path);
    expandTo(path);
    await refreshAll();
    await openNote(path, { newTab: true, mode: "edit" });
  } catch (e) {
    toast("Could not create note", { kind: "error", detail: String(e) });
  }
}

/**
 * Clean a user-typed folder path: `Projects / 2027/Q1` -> `Projects/2027/Q1`. Each level is
 * sanitized like a file name; `.`/`..` and hidden (dot) names are rejected. Null when nothing is left.
 */
export function cleanFolderPath(input: string): string | null {
  const parts = input
    .split(/[\\/]+/)
    .map((p) => p.trim().replace(/[:*?"<>|]/g, "-").replace(/\s+/g, " "))
    .filter((p) => p !== "");
  if (!parts.length || parts.some((p) => p.startsWith("."))) return null;
  return parts.join("/");
}

/** Create a folder (any depth: `Projects/2027/Q1` makes every missing level). Returns its path. */
export async function createFolderAt(path: string): Promise<string | null> {
  try {
    await api.createFolder(path);
    expandTo(path + "/x");
    savePrefs();
    await refreshAll();
    return path;
  } catch (e) {
    toast("Could not create folder", { kind: "error", detail: String(e) });
    return null;
  }
}

export async function newFolder(parent = currentDir()) {
  const name = await promptModal("New folder", {
    label: `${parent ? `Inside “${parent}”` : "In the vault root"}. Use / to nest, e.g. Projects/2027/Q1`,
    placeholder: "Folder name",
    ok: "Create",
  });
  if (!name) return;
  const rel = cleanFolderPath(name);
  if (!rel) return toast("Invalid folder name", { kind: "warn", detail: "Folder names can't be empty or start with a dot." });
  const path = join(parent, rel);
  const existed = allFolders().includes(path);
  const made = await createFolderAt(path);
  if (!made) return;
  emit("reveal", made);
  toast(existed ? `Folder already exists: ${made}` : `Created folder ${made}`, { kind: existed ? "info" : "success" });
}

export async function dailyNote() {
  try {
    const p = await ensureDaily(); // uses Templates/Daily.md when present
    markOwnWrite(p);
    expandTo(p);
    await refreshAll();
    await openNote(p, { newTab: true });
  } catch (e) {
    toast("Could not open daily note", { kind: "error", detail: String(e) });
  }
}

/** Expand all parent folders of a path in the tree. */
export function expandTo(path: string) {
  const parts = path.split("/");
  parts.pop();
  let acc = "";
  const set = new Set(state.prefs.expanded);
  for (const p of parts) {
    acc = acc ? `${acc}/${p}` : p;
    set.add(acc);
  }
  state.prefs.expanded = Array.from(set);
  savePrefs();
}

// ---------- rename / move / delete ----------
export async function renameTo(path: string, newName: string, isDir: boolean) {
  let name = newName.trim().replace(/[\\:*?"<>|/]/g, "-");
  if (!name) return;
  if (!isDir && !/\.md$/i.test(name) && /\.md$/i.test(path)) name += ".md";
  const to = join(dirname(path), name);
  if (to === path) return;
  await moveTo(path, to);
}

export async function moveTo(from: string, to: string) {
  if (to === from) return;
  if (to.startsWith(from + "/")) return toast("Can't move a folder into itself", { kind: "warn" });
  try {
    await saveAll();
    markOwnWrite(from);
    markOwnWrite(to);
    const n = await api.renamePath(from, to);
    // Handwriting lives next to its note (Note.ink.json) and moves with it. Open notes' ink layers
    // do this themselves; this covers notes moved from the tree without being open.
    if (/\.md$/i.test(from)) {
      const ink = (p: string) => p.replace(/\.md$/i, "") + ".ink.json";
      markOwnWrite(ink(from));
      markOwnWrite(ink(to));
      await api.renamePath(ink(from), ink(to)).catch(() => {});
    }
    applyRename(from, to);
    renameStar(from, to);
    // Keep the folder's open/closed state (and its subfolders') across the move.
    state.prefs.expanded = state.prefs.expanded.map((p) => (p === from ? to : p.startsWith(from + "/") ? to + p.slice(from.length) : p));
    expandTo(to);
    await refreshAll();
    emit("reveal", to);
    const where = dirname(to) || "the vault root";
    const what = dirname(to) === dirname(from) ? `Renamed to ${basename(to)}` : `Moved to ${where}`;
    toast(what, { kind: "success", detail: n ? `Updated links in ${n} note${n > 1 ? "s" : ""}` : undefined });
  } catch (e) {
    toast("Move failed", { kind: "error", detail: String(e) });
  }
}

export function moveToFolder(dest: string, path: string) {
  return moveTo(path, join(dest, basename(path)));
}

export function allFolders(): string[] {
  const out: string[] = [];
  const walk = (n: TreeNodeLike) => {
    for (const c of n.children) if (c.is_dir) {
      out.push(c.path);
      walk(c);
    }
  };
  if (state.tree) walk(state.tree);
  return out;
}

/** Searchable folder picker (palette). */
export function pickFolder(placeholder: string, run: (folder: string) => void) {
  const items: PaletteItem[] = allFolders().map((f) => ({ title: basename(f), sub: f, icon: "folder", run: () => run(f) }));
  openPalette({ placeholder, mode: "Folder", source: (q) => rank(q, items), empty: "No folders yet" });
}

/** Folders a path can be moved into (not its current folder, not itself or its subfolders). */
export function moveTargets(path: string): string[] {
  return ["", ...allFolders()].filter((f) => f !== dirname(path) && f !== path && !f.startsWith(path + "/"));
}

/**
 * "Move to…": searchable folder picker (palette: type to filter, arrows + Enter, or tap). Typing a
 * folder that doesn't exist offers to create it (any depth) and move there.
 */
export function moveDialog(path: string) {
  const isDir = allFolders().includes(path);
  const items: PaletteItem[] = moveTargets(path).map((f) => ({
    title: f ? basename(f) : "Vault root",
    sub: f || "/", // full path: fuzzy matching on it lets "proj/q1" find Projects/2027/Q1
    icon: f ? "folder" : "vault",
    run: () => void moveToFolder(f, path),
  }));
  openPalette({
    placeholder: `Move “${isDir ? basename(path) : stem(path)}” to folder…`,
    mode: "Move",
    source: (q) => {
      const ranked = rank(q, items);
      const clean = cleanFolderPath(q);
      const all = allFolders();
      if (clean && !all.some((f) => f.toLowerCase() === clean.toLowerCase()) && clean !== path && !clean.startsWith(path + "/")) {
        ranked.push({
          title: `New folder “${clean}”`,
          sub: "Create it (from the vault root) and move here",
          icon: "folderPlus",
          titleHtml: `New folder “${esc(clean)}”`,
          subHtml: "Create it (from the vault root) and move here",
          run: async () => {
            const made = await createFolderAt(clean);
            if (made) await moveToFolder(made, path);
          },
        });
      }
      return ranked;
    },
    empty: "No folders match",
  });
}

/** Notes (any depth) and subfolders inside a folder, from the current index/tree. */
export function folderStats(path: string): { notes: number; folders: number; files: number } {
  const prefix = path + "/";
  const notes = state.index.filter((n) => n.path.startsWith(prefix)).length;
  const folders = allFolders().filter((f) => f.startsWith(prefix)).length;
  let files = 0;
  const walk = (n: TreeNodeLike) => {
    for (const c of n.children) {
      if (c.is_dir) walk(c);
      else if (c.path.startsWith(prefix)) files++;
    }
  };
  if (state.tree) walk(state.tree);
  return { notes, folders, files };
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

export async function deletePath(path: string, isDir = false) {
  let what = "";
  if (isDir) {
    const s = folderStats(path);
    const others = s.files - s.notes;
    const parts = [plural(s.notes, "note"), ...(others > 0 ? [plural(others, "other file")] : []), ...(s.folders ? [plural(s.folders, "subfolder")] : [])];
    what = s.notes || s.folders || others ? ` and everything inside it (${parts.join(", ")})` : " (it is empty)";
  }
  const ok = await confirmModal(
    isDir ? "Delete folder?" : "Delete note?",
    `<b>${esc(isDir ? path : titleOf(path))}</b>${what} will be moved to the vault's <code>.trash</code> folder. You can restore it from there.`,
    { ok: "Move to trash", danger: true }
  );
  if (!ok) return;
  try {
    await closeTabsUnder(path);
    markOwnWrite(path);
    await api.deletePath(path);
    if (isDir) state.prefs.expanded = state.prefs.expanded.filter((p) => p !== path && !p.startsWith(path + "/"));
    await refreshAll();
    toast(`Moved to trash: ${isDir ? path : stem(path)}`, { kind: "success" });
  } catch (e) {
    toast("Delete failed", { kind: "error", detail: String(e) });
  }
}

export async function reveal(path: string, isDir = false) {
  try {
    await api.openExternal(isDir ? path || "." : dirname(path) || ".");
  } catch (e) {
    toast("Could not open file manager", { kind: "error", detail: String(e) });
  }
}

export async function copyPath(path: string) {
  try {
    const abs = await api.absPath(path);
    await navigator.clipboard.writeText(abs);
    toast("Path copied", { kind: "success", detail: abs });
  } catch (e) {
    toast("Copy failed", { kind: "error", detail: String(e) });
  }
}

// ---------- paste from AI ----------
/** Turn the clipboard (one or many AI-written notes) into vault notes. */
export async function pasteFromAI() {
  let text = "";
  try {
    const { readText } = await import("@tauri-apps/plugin-clipboard-manager");
    text = (await readText()) ?? "";
  } catch {
    try {
      text = await navigator.clipboard.readText();
    } catch {
      /* no clipboard access */
    }
  }
  if (!text.trim()) return toast("Clipboard is empty", { kind: "warn", detail: "Copy a note from Claude or ChatGPT first." });
  try {
    const paths = await api.importMarkdown(text, currentDir() || "Inbox");
    paths.forEach(markOwnWrite);
    await refreshAll();
    if (paths[0]) {
      expandTo(paths[0]);
      await openNote(paths[0], { newTab: true });
    }
    toast(paths.length === 1 ? `Imported “${titleOf(paths[0])}”` : `Imported ${paths.length} notes`, {
      kind: "success",
      detail: paths.slice(0, 3).join(", ") + (paths.length > 3 ? "…" : ""),
    });
  } catch (e) {
    toast("Could not import", { kind: "error", detail: String(e) });
  }
}

// ---------- theme ----------
let fadeTimer: number | undefined;
export function setTheme(t: "dark" | "light") {
  document.body.classList.add("theme-fade");
  clearTimeout(fadeTimer);
  fadeTimer = window.setTimeout(() => document.body.classList.remove("theme-fade"), 400);
  state.theme = t;
  document.documentElement.dataset.theme = t;
  localStorage.setItem("mymind.theme", t);
  setThemeAll(t);
  emit("theme", t);
}
export function toggleTheme() {
  setTheme(state.theme === "dark" ? "light" : "dark");
}

// ---------- vaults ----------
export async function openVaultAt(path: string) {
  try {
    await saveAll();
    for (const t of [...state.tabs]) await closeTab(t.id, true);
    state.vault = await api.openVault(path);
    loadRecent();
    await refreshAll();
    emit("vault");
    await restoreTabs(loadSession());
    toast(`Opened vault “${state.vault.name}”`, { kind: "success", detail: state.vault.root });
  } catch (e) {
    toast("Could not open vault", { kind: "error", detail: String(e) });
  }
}

export async function pickVaultFolder() {
  if (isWeb) return importFolderWeb();
  try {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const dir = await open({ directory: true, multiple: false, title: "Choose a vault folder" });
    if (typeof dir === "string" && dir) await openVaultAt(dir);
  } catch (e) {
    toast("Folder picker failed", { kind: "error", detail: String(e) });
  }
}

/** Web: copy a folder of markdown files (and images) from this computer into the vault. */
async function importFolderWeb() {
  try {
    const { webExtras } = await import("../backend/web");
    const n = await webExtras.pickAndImportFolder();
    await refreshAll();
    toast(n ? `Imported ${n} file${n === 1 ? "" : "s"}` : "Nothing to import", { kind: n ? "success" : "warn", detail: n ? undefined : "Only .md files and images are imported." });
  } catch (e) {
    if ((e as Error)?.name === "AbortError") return;
    toast("Import failed", { kind: "error", detail: String(e) });
  }
}

/** Web: download the whole vault as a .zip of markdown files. */
export async function exportVaultZip() {
  try {
    await saveAll();
    const { webExtras } = await import("../backend/web");
    await webExtras.exportZip();
  } catch (e) {
    toast("Export failed", { kind: "error", detail: String(e) });
  }
}

// ---------- export ----------
export async function copyMarkdown() {
  const t = activeTab();
  if (!t?.path) return toast("No note open", { kind: "warn" });
  await navigator.clipboard.writeText(t.content);
  toast("Markdown copied", { kind: "success" });
}

function collectCss(): string {
  let css = "";
  for (const sheet of Array.from(document.styleSheets)) {
    try {
      for (const r of Array.from(sheet.cssRules)) css += r.cssText + "\n";
    } catch {
      /* cross-origin sheet */
    }
  }
  return css;
}

export async function exportHtml() {
  const v = activeNoteView();
  if (!v) return toast("Open a note to export", { kind: "warn" });
  if (v.tab.mode === "edit") {
    v.setMode("read");
    await new Promise((r) => setTimeout(r, 400));
  }
  await v.renderPreview();
  const root = v.previewRoot();
  if (!root) return toast("Nothing to export", { kind: "warn" });
  const clone = root.cloneNode(true) as HTMLElement;
  // Canvas charts don't survive cloning: swap them for images.
  const srcCanvases = root.querySelectorAll("canvas");
  clone.querySelectorAll("canvas").forEach((c, i) => {
    const src = srcCanvases[i];
    if (!src) return;
    const img = document.createElement("img");
    try {
      img.src = src.toDataURL("image/png");
    } catch {
      return;
    }
    img.style.maxWidth = "100%";
    c.replaceWith(img);
  });
  // Handwriting layer, if any, as an SVG overlay on top of the exported note.
  try {
    const ink = (await import("../ink/index")).activeInkSvg();
    if (ink) {
      clone.style.position = "relative";
      clone.insertAdjacentHTML("beforeend", ink);
    }
  } catch {
    /* no ink */
  }
  const title = titleOf(v.tab.path!);
  const html = `<!doctype html><html data-theme="${state.theme}"><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>${collectCss()}
html,body{overflow:auto!important;height:auto!important;user-select:text}
body{background:var(--bg);color:var(--text)}
.export{max-width:820px;margin:0 auto;padding:48px 32px}
</style></head><body><div class="export">${clone.outerHTML}</div></body></html>`;
  const blob = new Blob([html], { type: "text/html" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${stem(v.tab.path!)}.html`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  toast("Exported HTML", { kind: "success", detail: a.download });
}
