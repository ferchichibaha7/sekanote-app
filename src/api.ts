// The contract between UI and backend. The desktop/mobile app talks to Rust (Tauri); in a normal
// browser the same API is served by an IndexedDB vault with Google Drive sync (src/backend/web.ts).
import type { Api } from "./backend/types.ts";
import { tauriApi } from "./backend/tauri.ts";
import { webApi } from "./backend/web.ts";

export type {
  Api, VaultInfo, VaultEntry, NoteMeta, TreeNode, SearchHit, Backlink, GraphNode, GraphEdge, Graph, TagCount,
  SyncState, SyncStatus, SyncProvider, UnlistenFn, HistoryEntry,
} from "./backend/types.ts";

/** True when running in a plain browser (no Tauri runtime). */
export const isWeb: boolean = typeof window !== "undefined" && !(window as any).__TAURI_INTERNALS__;

export const api: Api = isWeb ? webApi : tauriApi;
