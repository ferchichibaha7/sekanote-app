// Safe read-modify-write of a note that may be open in a tab (used by tasks, capture, history).
import { api, type NoteMeta } from "../api";
import { activeNoteView, openNote, saveTab, viewOf } from "../ui/tabs";
import { emit, markOwnWrite, state } from "../ui/state";
import { EditorView } from "@codemirror/view";

function applyMeta(meta: NoteMeta) {
  state.byPath.set(meta.path, meta);
  const i = state.index.findIndex((n) => n.path === meta.path);
  if (i >= 0) state.index[i] = meta;
  else state.index.push(meta);
  emit("meta", meta);
}

/**
 * Apply `fn` to the note's current text and save it. Unsaved edits in an open tab are saved first,
 * and the tab is updated in place afterwards. `fn` returning null (or the same text) writes nothing.
 * Returns the new content, or null when nothing changed.
 */
export async function modifyNote(path: string, fn: (content: string) => string | null): Promise<string | null> {
  const tab = state.tabs.find((t) => t.kind === "note" && t.path === path);
  if (tab?.dirty) await saveTab(tab);
  const before = await api.readNote(path);
  const next = fn(before);
  if (next === null || next === before) return null;
  markOwnWrite(path);
  const meta = await api.writeNote(path, next);
  markOwnWrite(path);
  applyMeta(meta);
  if (tab && tab.loaded && tab.content === before) {
    tab.content = tab.disk = next;
    tab.dirty = false;
    viewOf(tab)?.reload();
    if (tab.id === state.activeId) emit("content", tab);
  } else if (tab && tab.loaded) {
    // Edited again meanwhile: let the normal external-change flow show the conflict banner.
    tab.disk = next;
  }
  emit("refresh-lazy");
  return next;
}

/** The CodeMirror view of the active note, if it is in edit/split mode. */
export function activeEditorView(): EditorView | null {
  const v = activeNoteView();
  const dom = v?.el.querySelector<HTMLElement>(".cm-editor");
  return dom ? EditorView.findFromDOM(dom) : null;
}

/** Open a note and bring a source line into view. */
export async function openAtLine(path: string, line: number, newTab = false) {
  await openNote(path, { newTab });
  requestAnimationFrame(() => setTimeout(() => activeNoteView()?.scrollToLine(line), 60));
}

/** Put the caret at `offset` of the active editor (after inserting a template). */
export function placeCursor(offset: number) {
  const view = activeEditorView();
  if (!view) return;
  const pos = Math.min(offset, view.state.doc.length);
  view.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
  view.focus();
}
