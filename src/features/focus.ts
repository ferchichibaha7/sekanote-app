// Focus mode (Ctrl+Shift+Enter): hides the sidebar, tabs and dock, dims all but the current
// paragraph, and shows a live word count. Typewriter scrolling keeps the caret line centred.
// Also: "Find and replace in note" for touch (opens the editor's search panel).
import { openSearchPanel } from "@codemirror/search";
import { h } from "../ui/icons";
import { activeTab, on, type Tab } from "../ui/state";
import { activeNoteView } from "../ui/tabs";
import { toast } from "../ui/toast";
import { ficon } from "./ficons";
import { activeEditorView } from "./noteio";
import { wordStats } from "./text-core";

const TW_KEY = "mymind.typewriter";
let pill: HTMLElement;
let exitBtn: HTMLElement;
let sessionStart: { path: string; words: number } | null = null;

export const isFocus = () => document.body.classList.contains("focus-mode");

function paintCount() {
  if (!isFocus()) return;
  const t = activeTab();
  if (!t || t.kind !== "note" || !t.path) {
    pill.textContent = "";
    return;
  }
  const { words, minutes } = wordStats(t.content);
  if (!sessionStart || sessionStart.path !== t.path) sessionStart = { path: t.path, words };
  const delta = words - sessionStart.words;
  pill.textContent = `${words.toLocaleString()} words · ${minutes} min${delta ? ` · ${delta > 0 ? "+" : ""}${delta} this session` : ""}`;
}

export function toggleFocus(force?: boolean) {
  const on = force ?? !isFocus();
  document.body.classList.toggle("focus-mode", on);
  if (on) {
    sessionStart = null;
    const v = activeNoteView();
    if (v && v.tab.mode === "split") v.setMode("edit");
    paintCount();
    toast("Focus mode", { detail: "Esc or Ctrl+Shift+Enter to leave" });
  }
}

export function toggleTypewriter() {
  const on = !document.body.classList.contains("typewriter");
  document.body.classList.toggle("typewriter", on);
  localStorage.setItem(TW_KEY, on ? "1" : "");
  toast(on ? "Typewriter scrolling on" : "Typewriter scrolling off");
  if (on) centerCaret();
}

/** Keep the caret line at ~45% of the editor's scroll area. */
function centerCaret() {
  if (!document.body.classList.contains("typewriter")) return;
  const view = activeEditorView();
  if (!view || !view.hasFocus) return;
  const c = view.coordsAtPos(view.state.selection.main.head);
  if (!c) return;
  let sc: HTMLElement | null = view.dom.parentElement;
  while (sc && !(sc.scrollHeight > sc.clientHeight + 4 && /(auto|scroll)/.test(getComputedStyle(sc).overflowY))) sc = sc.parentElement;
  if (!sc) sc = view.scrollDOM;
  const r = sc.getBoundingClientRect();
  const delta = c.top - (r.top + r.height * 0.45);
  if (Math.abs(delta) > 6) sc.scrollTop += delta;
}

export function findReplace() {
  const v = activeNoteView();
  if (!v) return toast("Open a note first", { kind: "warn" });
  if (v.tab.mode === "read") v.setMode("edit");
  requestAnimationFrame(() => {
    const view = activeEditorView();
    if (view) openSearchPanel(view);
  });
}

export function initFocus(main: HTMLElement) {
  pill = h(`<div class="focus-count" aria-live="polite"></div>`);
  exitBtn = h(`<button class="focus-exit icon-btn" data-tip="Leave focus mode" data-key="Esc">${ficon("unfocus", 18)}</button>`);
  exitBtn.onclick = () => toggleFocus(false);
  main.append(pill, exitBtn);
  if (localStorage.getItem(TW_KEY)) document.body.classList.add("typewriter");
  on("content", paintCount);
  on("active", (t?: Tab | null) => {
    if (isFocus() && (!t || t.kind !== "note")) toggleFocus(false);
    paintCount();
  });
  let raf = 0;
  const schedule = () => {
    if (!document.body.classList.contains("typewriter")) return;
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(centerCaret);
  };
  document.addEventListener("selectionchange", schedule);
  document.addEventListener("keyup", (e) => {
    if ((e.target as HTMLElement).closest?.(".cm-editor")) schedule();
  });
  // Esc leaves focus mode unless something else (menu, search panel, modal) uses it.
  window.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !isFocus()) return;
    if (document.querySelector(".overlay, .menu, .cm-panels .cm-search")) return;
    toggleFocus(false);
  }, true);
}
