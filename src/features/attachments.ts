// Paste or drop images/files into a note: they are saved to `attachments/` in the vault and linked
// at the caret (or where you dropped them). "Insert image or file…" opens a picker (tablet camera too).
import { EditorView } from "@codemirror/view";
import { api } from "../api";
import { activeTab, dirname } from "../ui/state";
import { activeNoteView } from "../ui/tabs";
import { toast } from "../ui/toast";
import { activeEditorView } from "./noteio";
import { formatDate } from "./text-core";

export const ATTACH_DIR = "attachments";
const MAX_BYTES = 50 * 1024 * 1024;
const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/svg+xml": "svg", "application/pdf": "pdf" };

/** Path from a note's folder to a vault path, URL-encoded for a Markdown link. */
export function linkPath(noteDir: string, target: string): string {
  const a = noteDir ? noteDir.split("/") : [];
  const b = target.split("/");
  let i = 0;
  while (i < a.length && i < b.length - 1 && a[i] === b[i]) i++;
  return [...Array(a.length - i).fill(".."), ...b.slice(i)].map((s) => encodeURIComponent(s).replace(/%2B/g, "+")).join("/");
}

function nameFor(f: File, i: number): string {
  const generic = !f.name || /^image\.\w+$/i.test(f.name) || /^blob$/i.test(f.name);
  if (!generic) return f.name;
  const ext = EXT[f.type] ?? (f.type.split("/")[1] || "bin");
  return `Pasted image ${formatDate(new Date(), "YYYYMMDD-HHmmss")}${i ? `-${i}` : ""}.${ext}`;
}

/** Save files and return the Markdown to insert. */
async function store(files: File[], notePath: string): Promise<string> {
  const parts: string[] = [];
  for (const [i, f] of files.entries()) {
    if (f.size > MAX_BYTES) {
      toast(`“${f.name}” is too large`, { kind: "warn", detail: "Attachments are limited to 50 MB." });
      continue;
    }
    const rel = await api.writeAttachment(ATTACH_DIR, nameFor(f, i), new Uint8Array(await f.arrayBuffer()));
    const href = linkPath(dirname(notePath), rel);
    const label = rel.split("/").pop()!.replace(/\.[^.]+$/, "");
    parts.push(f.type.startsWith("image/") ? `![${label}](${href})` : `[${rel.split("/").pop()}](${href})`);
  }
  return parts.join("\n");
}

async function insertFiles(files: File[], view: EditorView | null, pos?: number) {
  const path = activeTab()?.path;
  if (!path || !files.length) return;
  try {
    const md = await store(files, path);
    if (!md) return;
    if (view) {
      const at = pos ?? view.state.selection.main.head;
      const line = view.state.doc.lineAt(at);
      // Images go on their own line.
      const before = at > line.from && line.text.trim() ? "\n" : "";
      const insert = `${before}${md}\n`;
      view.dispatch({ changes: { from: at, insert }, selection: { anchor: at + insert.length }, scrollIntoView: true, userEvent: "input.paste" });
      view.focus();
    } else {
      activeNoteView()?.insertAtCursor(`\n${md}\n`);
    }
    toast(files.length > 1 ? `Added ${files.length} attachments` : "Attachment added", { kind: "success", detail: `${ATTACH_DIR}/` });
  } catch (e) {
    toast("Could not add the file", { kind: "error", detail: String(e) });
  }
}

function filesOf(dt: DataTransfer | null): File[] {
  if (!dt) return [];
  return Array.from(dt.files ?? []).filter((f) => f.size > 0 || f.type);
}

function editorOf(t: EventTarget | null): EditorView | null {
  const dom = (t as HTMLElement | null)?.closest?.<HTMLElement>(".cm-editor");
  return dom ? EditorView.findFromDOM(dom) : null;
}

export function initAttachments() {
  // Paste: only when the clipboard holds files (screenshots); text paste is untouched.
  document.addEventListener(
    "paste",
    (e) => {
      const view = editorOf(e.target);
      if (!view) return;
      const files = filesOf(e.clipboardData);
      if (!files.length) return;
      e.preventDefault();
      e.stopPropagation();
      void insertFiles(files, view);
    },
    true
  );
  const isFileDrag = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");
  document.addEventListener(
    "dragover",
    (e) => {
      if (!isFileDrag(e) || !(e.target as HTMLElement).closest?.(".view .page, .cm-editor, .md-body")) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    },
    true
  );
  document.addEventListener(
    "drop",
    (e) => {
      if (!isFileDrag(e)) return;
      const t = e.target as HTMLElement;
      if (!t.closest?.(".view .page, .cm-editor, .md-body")) return;
      const files = filesOf(e.dataTransfer);
      if (!files.length) return;
      e.preventDefault();
      e.stopPropagation();
      const view = editorOf(t);
      const pos = view?.posAtCoords({ x: e.clientX, y: e.clientY }) ?? undefined;
      void insertFiles(files, view, pos);
    },
    true
  );
}

/** Palette / menu: pick files (on tablets this offers the camera and photo library too). */
export function pickAndInsert() {
  if (!activeTab()?.path) return toast("Open a note first", { kind: "warn" });
  const inp = document.createElement("input");
  inp.type = "file";
  inp.multiple = true;
  inp.accept = "image/*,application/pdf,.md,.txt,.csv,.json,.zip";
  inp.onchange = () => {
    const files = Array.from(inp.files ?? []);
    void insertFiles(files, activeEditorView());
  };
  inp.click();
}
