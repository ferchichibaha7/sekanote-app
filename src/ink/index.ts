// Handwriting: one InkLayer per note view, plus the dock button, shortcuts and sync hooks.

import "./ink.css";
import { api } from "../api";
import { icon } from "../ui/icons";
import { InkLayer, prefs, type InkHost } from "./layer";
import { inkPathFor } from "./model";

export type { InkLayer } from "./layer";

const layers = new Set<InkLayer>();
let wired = false;

function activeLayer(): InkLayer | null {
  for (const l of layers) if (l.host.active()) return l;
  return null;
}

function editableTarget(t: EventTarget | null) {
  const el = t as HTMLElement | null;
  return !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || !!el.closest?.(".cm-editor"));
}

function syncDockButton() {
  const btn = document.querySelector<HTMLElement>('.dock [data-dock="ink"]');
  if (!btn) return;
  const l = activeLayer();
  btn.classList.toggle("on", !!l?.drawing);
  btn.toggleAttribute("disabled", !l);
}

function injectDockButton() {
  const dock = document.querySelector<HTMLElement>(".dock");
  if (!dock || dock.querySelector('[data-dock="ink"]')) return;
  const btn = document.createElement("button");
  btn.dataset.dock = "ink";
  btn.dataset.tip = "Draw";
  btn.dataset.key = "D";
  btn.innerHTML = icon("inkPen", 16);
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    toggleDraw();
  });
  // [modes] | [draw] | [zoom…]
  const div = document.createElement("span");
  div.className = "dock-div";
  const first = dock.querySelector(".dock-seg + .dock-div");
  if (first) first.after(btn, div);
  else dock.append(btn);
  syncDockButton();
}

function wire() {
  if (wired) return;
  wired = true;
  document.addEventListener(
    "keydown",
    (e) => {
      const l = activeLayer();
      if (!l) return;
      if (l.drawing) {
        if (editableTarget(e.target)) return;
        if (l.handleKey(e)) {
          e.preventDefault();
          e.stopPropagation();
        }
        return;
      }
      if (e.key.toLowerCase() === "d" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && !editableTarget(e.target) && l.host.mode() !== "edit") {
        if (document.querySelector(".modal, .palette")) return;
        e.preventDefault();
        l.setDrawing(true);
      }
    },
    { capture: true }
  );
  document.addEventListener("ink-mode", syncDockButton);
  // Redraw on theme changes ("auto" ink follows the text colour).
  new MutationObserver(() => layers.forEach((l) => l.relayout())).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme", "style", "class"],
  });
  // Another device (sync) or app changed a sidecar: reload it.
  void api
    .onVaultChanged((paths) => {
      for (const l of layers) {
        if (!l.loadedPath) continue;
        const ink = inkPathFor(l.loadedPath);
        if (paths.some((p) => p === ink || p.endsWith("/" + ink) || p.endsWith(ink))) void l.reloadFromDisk();
      }
    })
    .catch(() => {});
  const tryInject = () => {
    injectDockButton();
    if (!document.querySelector('.dock [data-dock="ink"]')) setTimeout(tryInject, 300);
  };
  tryInject();
  window.addEventListener("beforeunload", () => layers.forEach((l) => void l.flush()));
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) layers.forEach((l) => void l.flush());
  });
}

export interface InkHandle {
  relayout(): void;
  shown(): void;
  hidden(): void;
  modeChanged(): void;
  destroy(): void;
  layer: InkLayer;
}

/** Attach a handwriting layer to a note view's reading pane. */
export function attachInk(host: InkHost): InkHandle {
  wire();
  const layer = new InkLayer(host);
  layers.add(layer);
  return {
    layer,
    relayout: () => layer.relayout(),
    shown: () => {
      layer.relayout();
      syncDockButton();
    },
    hidden: () => {
      if (layer.drawing) layer.setDrawing(false);
      void layer.flush();
      syncDockButton();
    },
    modeChanged: () => {
      if (host.mode() === "edit" && layer.drawing) layer.setDrawing(false);
      requestAnimationFrame(() => layer.relayout());
      syncDockButton();
    },
    destroy: () => {
      layers.delete(layer);
      layer.destroy();
      syncDockButton();
    },
  };
}

// ---------- commands ----------
export function toggleDraw() {
  const l = activeLayer();
  if (l) l.setDrawing(!l.drawing);
}
export function toggleInkVisible() {
  const l = activeLayer();
  if (l) l.setVisible(!prefs.visible);
  else prefs.visible = !prefs.visible;
}
export function clearInk() {
  void activeLayer()?.clearAll();
}
/** SVG of the active note's handwriting, for HTML export ("" when none). */
export function activeInkSvg(): string {
  return activeLayer()?.toSvg() ?? "";
}
export const inkVisible = () => prefs.visible;
