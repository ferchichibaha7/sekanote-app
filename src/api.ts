// The contract between UI and backend. The desktop/mobile app talks to Rust (Tauri); in a normal
// browser the same API is served by an IndexedDB vault with Google Drive sync (src/backend/web.ts).
import type { Api } from "./backend/types.ts";
import { tauriApi } from "./backend/tauri.ts";
import { webApi } from "./backend/web.ts";
import { counter } from "./count.js";

export type {
  Api, VaultInfo, VaultEntry, NoteMeta, TreeNode, SearchHit, Backlink, GraphNode, GraphEdge, Graph, TagCount,
  SyncState, SyncStatus, SyncProvider, UnlistenFn, HistoryEntry,
} from "./backend/types.ts";

/** True when running in a plain browser (no Tauri runtime). */
export const isWeb: boolean = typeof window !== "undefined" && !(window as any).__TAURI_INTERNALS__;

const base: Api = isWeb ? webApi : tauriApi;

/** Where the anonymous count goes. Only sekadev's own builds set this: a copy you build yourself sends nothing. */
const COUNT_URL = (import.meta.env?.VITE_COUNT_URL as string | undefined) ?? "";
export const canCount = COUNT_URL !== "";
const system = () =>
  isWeb ? (matchMedia("(pointer: coarse)").matches ? "web-phone" : "web-computer")
  : /Android/.test(navigator.userAgent) ? "android"
  : /Windows/.test(navigator.userAgent) ? "windows" : "linux";
/** Totals such as "3 notes created". Never a title, a path or any text. See src/count.js for everything it sends. */
export const count = counter({
  url: COUNT_URL, app: "sekanote", on: canCount ? system() : "", version: import.meta.env?.VITE_APP_VERSION as string | undefined, allowed: canCount,
});

const drawn = new Set<string>();
export const api: Api = {
  ...base,
  async createNote(dir, title, content) {
    const path = await base.createNote(dir, title, content);
    if (!/^Templates(\/|$)/.test(dir)) count.did("note");
    return path;
  },
  async importMarkdown(text, dir) {
    const paths = await base.importMarkdown(text, dir);
    if (paths.length) count.did("import", paths.length);
    return paths;
  },
  async createVault(name) {
    const v = await base.createVault(name);
    count.did("vault");
    return v;
  },
  async syncConnect() {
    const s = await base.syncConnect();
    if (s.connected) count.did("drive");
    return s;
  },
  async writeNote(path, content) {
    const meta = await base.writeNote(path, content);
    // Handwriting is kept in its own file next to the note: count a page once, not every stroke.
    if (path.endsWith(".ink.json") && !drawn.has(path)) {
      drawn.add(path);
      count.did("ink");
    }
    return meta;
  },
};
