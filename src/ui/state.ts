// Central app state + tiny event bus. Everything UI-related reads from here.
import type { NoteMeta, TagCount, TreeNode, VaultInfo } from "../api";

export type Mode = "read" | "edit" | "split";
export type Theme = "dark" | "light";
export type LeftPane = "files" | "search" | "tags";
export type WidthMode = "normal" | "wide" | "full";
export type SaveStatus = "saved" | "saving" | "dirty" | "error";

export interface Tab {
  id: string;
  kind: "note" | "graph";
  path?: string;
  mode: Mode;
  /** Current editor content. */
  content: string;
  /** Content as last read from / written to disk. */
  disk: string;
  dirty: boolean;
  loaded: boolean;
  conflict: boolean;
}

export interface UiPrefs {
  sidebarWidth: number;
  sidebarCollapsed: boolean;
  rightOpen: boolean;
  rightWidth: number;
  leftPane: LeftPane;
  sort: "name" | "modified";
  /** Folders above notes in the file tree (else mixed, by the sort order). */
  foldersFirst: boolean;
  defaultMode: Mode;
  expanded: string[];
  rcollapsed: string[];
  zoom: number;
  width: WidthMode;
  propsOpen: boolean;
}

const PREFS_KEY = "mymind.ui";
const defaults: UiPrefs = {
  sidebarWidth: 248,
  sidebarCollapsed: false,
  rightOpen: false,
  rightWidth: 300,
  leftPane: "files",
  sort: "name",
  foldersFirst: true,
  defaultMode: "read",
  expanded: [],
  rcollapsed: [],
  zoom: 1,
  width: "wide",
  propsOpen: false,
};

function loadPrefs(): UiPrefs {
  try {
    const p = { ...defaults, ...JSON.parse(localStorage.getItem(PREFS_KEY) || "{}") } as UiPrefs;
    // v2 layout: the right panel is a slide-over now and starts closed.
    p.rightOpen = false;
    p.sidebarWidth = Math.max(200, Math.min(420, p.sidebarWidth));
    return p;
  } catch {
    return { ...defaults };
  }
}

export const state = {
  vault: null as VaultInfo | null,
  index: [] as NoteMeta[],
  byPath: new Map<string, NoteMeta>(),
  tree: null as TreeNode | null,
  tags: [] as TagCount[],
  tabs: [] as Tab[],
  activeId: null as string | null,
  theme: ((document.documentElement.dataset.theme as Theme) || "dark") as Theme,
  prefs: loadPrefs(),
  saveStatus: "saved" as SaveStatus,
  /** Recently opened note paths (most recent first), per vault. */
  recent: [] as string[],
  /** Paths we wrote ourselves recently -> timestamp (to ignore our own watcher echoes). */
  ownWrites: new Map<string, number>(),
  selectedTag: null as string | null,
};

export function savePrefs() {
  localStorage.setItem(PREFS_KEY, JSON.stringify(state.prefs));
}

// ---------- event bus ----------
type Handler = (data?: any) => void;
const handlers = new Map<string, Set<Handler>>();
export function on(evt: string, fn: Handler): () => void {
  if (!handlers.has(evt)) handlers.set(evt, new Set());
  handlers.get(evt)!.add(fn);
  return () => handlers.get(evt)!.delete(fn);
}
export function emit(evt: string, data?: unknown) {
  handlers.get(evt)?.forEach((fn) => {
    try {
      fn(data);
    } catch (e) {
      console.error(`[bus:${evt}]`, e);
    }
  });
}

// ---------- helpers ----------
export function activeTab(): Tab | null {
  return state.tabs.find((t) => t.id === state.activeId) ?? null;
}

export function setIndex(index: NoteMeta[]) {
  state.index = index;
  state.byPath = new Map(index.map((n) => [n.path, n]));
  emit("index");
}

export function stem(path: string): string {
  const base = path.split("/").pop() ?? path;
  return base.replace(/\.md$/i, "");
}

export function dirname(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
}

export function basename(path: string): string {
  return path.split("/").pop() ?? path;
}

export function titleOf(path: string): string {
  return state.byPath.get(path)?.title ?? stem(path);
}

/** Synchronous link resolution against the cached index (mirrors the Rust resolver). */
export function resolveLinkSync(target: string, from?: string): string | null {
  let t = target.trim().replace(/^\.\//, "").replace(/%20/g, " ");
  const hashIdx = t.search(/[#^]/);
  if (hashIdx > 0) t = t.slice(0, hashIdx);
  if (!t) return null;
  const withMd = /\.md$/i.test(t) ? t : `${t}.md`;
  if (from) {
    const dir = dirname(from);
    if (dir) {
      const parts = `${dir}/${withMd}`.split("/");
      const out: string[] = [];
      for (const p of parts) {
        if (p === "..") out.pop();
        else if (p && p !== ".") out.push(p);
      }
      const cand = out.join("/");
      if (state.byPath.has(cand)) return cand;
    }
  }
  if (state.byPath.has(withMd)) return withMd;
  const lower = withMd.toLowerCase();
  const ix = linkIndex();
  if (t.includes("/")) {
    const suffix = `/${lower}`;
    for (let i = 0; i < ix.lower.length; i++) {
      const kl = ix.lower[i];
      if (kl === lower || kl.endsWith(suffix)) return state.index[i].path;
    }
  } else {
    const hit = ix.exact.get(lower) ?? ix.byStem.get(stem(lower));
    if (hit) return hit;
  }
  const tl = t.toLowerCase();
  const byTitle = ix.byTitle.get(tl);
  // Metas get replaced in place after saves (title may change): verify title hits.
  if (!byTitle || state.byPath.get(byTitle)?.title.toLowerCase() === tl) return byTitle ?? null;
  linkIx = null;
  return linkIndex().byTitle.get(tl) ?? null;
}

// Lookup tables for resolveLinkSync, rebuilt when the index array changes. Rendering a note
// resolves every [[link]]; scanning + lowercasing the whole index per link was O(links × notes).
let linkIx: { src: NoteMeta[]; lower: string[]; exact: Map<string, string>; byStem: Map<string, string>; byTitle: Map<string, string> } | null = null;
function linkIndex() {
  if (linkIx && linkIx.src === state.index && linkIx.lower.length === state.index.length) return linkIx;
  const lower = state.index.map((n) => n.path.toLowerCase());
  const exact = new Map<string, string>();
  const byStem = new Map<string, string>();
  const byTitle = new Map<string, string>();
  state.index.forEach((n, i) => {
    const kl = lower[i];
    if (!exact.has(kl)) exact.set(kl, n.path);
    const st = stem(kl);
    const b = byStem.get(st);
    if (b === undefined || n.path.length < b.length) byStem.set(st, n.path);
    const tl = n.title.toLowerCase();
    if (!byTitle.has(tl)) byTitle.set(tl, n.path);
  });
  return (linkIx = { src: state.index, lower, exact, byStem, byTitle });
}

// ---------- recent notes & session ----------
function sessKey(suffix: string) {
  return `mymind.${suffix}:${state.vault?.root ?? ""}`;
}

export function loadRecent() {
  try {
    state.recent = JSON.parse(localStorage.getItem(sessKey("recent")) || "[]");
  } catch {
    state.recent = [];
  }
}

export function pushRecent(path: string) {
  state.recent = [path, ...state.recent.filter((p) => p !== path)].slice(0, 30);
  localStorage.setItem(sessKey("recent"), JSON.stringify(state.recent));
}

export function renameInRecent(from: string, to: string) {
  state.recent = state.recent.map((p) => (p === from ? to : p.startsWith(from + "/") ? to + p.slice(from.length) : p));
  localStorage.setItem(sessKey("recent"), JSON.stringify(state.recent));
}

export interface SessionData {
  tabs: { kind: "note" | "graph"; path?: string; mode: Mode }[];
  active: number;
}

export function saveSession() {
  const data: SessionData = {
    tabs: state.tabs.map((t) => ({ kind: t.kind, path: t.path, mode: t.mode })),
    active: state.tabs.findIndex((t) => t.id === state.activeId),
  };
  localStorage.setItem(sessKey("session"), JSON.stringify(data));
}

export function loadSession(): SessionData | null {
  try {
    return JSON.parse(localStorage.getItem(sessKey("session")) || "null");
  } catch {
    return null;
  }
}

let idCounter = 0;
export function newId(): string {
  return `t${Date.now().toString(36)}${(idCounter++).toString(36)}`;
}

export function debounce<A extends unknown[]>(fn: (...a: A) => void, ms: number) {
  let h: number | undefined;
  const d = (...a: A) => {
    clearTimeout(h);
    h = window.setTimeout(() => fn(...a), ms);
  };
  d.cancel = () => clearTimeout(h);
  return d;
}

export function timeAgo(ms: number): string {
  const s = (Date.now() - ms) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}d ago`;
  return new Date(ms).toLocaleDateString();
}

export function markOwnWrite(path: string) {
  state.ownWrites.set(path, Date.now());
}

export function isOwnWrite(path: string): boolean {
  const t = state.ownWrites.get(path);
  return t !== undefined && Date.now() - t < 1500;
}
