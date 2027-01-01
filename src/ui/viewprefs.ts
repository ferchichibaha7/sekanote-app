// Content zoom and width (applied as CSS variables on <html>, persisted in prefs).
import { emit, savePrefs, state, type WidthMode } from "./state";
import { toast } from "./toast";

export const ZOOM_MIN = 0.7;
export const ZOOM_MAX = 1.7;
const WIDTHS: Record<WidthMode, string> = { normal: "760px", wide: "1080px", full: "100vw" };
export const WIDTH_LABEL: Record<WidthMode, string> = { normal: "Normal width", wide: "Wide", full: "Full width" };

export function applyViewPrefs() {
  const root = document.documentElement;
  root.style.setProperty("--zoom", String(state.prefs.zoom));
  root.style.setProperty("--content-width", WIDTHS[state.prefs.width] ?? WIDTHS.wide);
  root.dataset.width = state.prefs.width;
  emit("viewprefs");
}

export function setZoom(z: number) {
  const v = Math.round(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z)) * 10) / 10;
  if (v === state.prefs.zoom) return;
  state.prefs.zoom = v;
  savePrefs();
  applyViewPrefs();
}
export const zoomIn = () => setZoom(state.prefs.zoom + 0.1);
export const zoomOut = () => setZoom(state.prefs.zoom - 0.1);
export const zoomReset = () => setZoom(1);

export function cycleWidth() {
  const order: WidthMode[] = ["normal", "wide", "full"];
  state.prefs.width = order[(order.indexOf(state.prefs.width) + 1) % order.length];
  savePrefs();
  applyViewPrefs();
  toast(WIDTH_LABEL[state.prefs.width], { ms: 1200 });
}
