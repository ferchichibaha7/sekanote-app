// Shared types for the UI <-> backend contract (re-exported by src/api.ts).

export type UnlistenFn = () => void;

export interface VaultInfo { root: string; name: string; recent: string[] }
export interface NoteMeta {
  path: string; title: string; tags: string[]; links: string[];
  mtime: number; ctime: number; size: number; words: number;
  frontmatter: Record<string, unknown> | null;
}
export interface TreeNode { name: string; path: string; is_dir: boolean; kind: "dir" | "note" | "attachment"; children: TreeNode[] }
export interface SearchHit { path: string; title: string; tags: string[]; score: number; snippet: string; line: number }
export interface Backlink { path: string; title: string; snippet: string }
export interface GraphNode { id: string; title: string; tags: string[]; folder: string; degree: number; exists: boolean }
export interface GraphEdge { source: string; target: string }
export interface Graph { nodes: GraphNode[]; edges: GraphEdge[] }
export interface TagCount { tag: string; count: number }
/** A local version-history snapshot of a note (`.mymind/history/`). */
export interface HistoryEntry { id: string; ts: number; source: string; size: number }
export type SyncState = "off" | "idle" | "syncing" | "error" | "offline";
export type SyncProvider = "google";
export interface SyncStatus {
  provider: SyncProvider | null; // "google" = the user's own Google Drive
  connected: boolean;          // signed in to the provider
  account: string | null;      // account email
  has_client: boolean;         // a Google OAuth client id is configured
  state: SyncState;
  last_sync: number | null;    // ms epoch of last successful sync
  last_error: string | null;
  remote_folder: string | null; // the vault's folder name in Drive
  conflicts: string[];         // vault-relative paths of conflict copies created (most recent first)
  uploaded: number; downloaded: number; deleted: number; // counts from the last run
  skipped: string[];           // files the remote refused in the last run (too large / storage full)
}
/** One row of the vault manager. */
export interface VaultEntry {
  path: string; name: string;
  current: boolean;
  exists: boolean;             // false when the folder was moved or deleted outside the app
  notes: number;
  modified: number | null;     // newest note change, ms epoch
  synced: boolean;             // has synced with Google Drive
}

export interface Api {
  getVault(): Promise<VaultInfo>;
  openVault(path: string): Promise<VaultInfo>;
  listVaults(): Promise<VaultEntry[]>;
  /** Create an empty vault and open it. With sync on, a Drive vault of this name fills it. */
  createVault(name: string): Promise<VaultInfo>;
  /** Rename a vault (and its Drive folder). Resolves to the open vault. */
  renameVault(path: string, name: string): Promise<VaultInfo>;
  /** Desktop: take it off the list, the folder stays. Web: delete it from this browser. */
  forgetVault(path: string): Promise<void>;
  /** Names of the vaults in the connected Google Drive. */
  driveVaults(): Promise<string[]>;
  listTree(): Promise<TreeNode>;
  getIndex(): Promise<NoteMeta[]>;
  readNote(path: string): Promise<string>;
  writeNote(path: string, content: string): Promise<NoteMeta>;
  createNote(dir: string, title: string, content?: string): Promise<string>;
  createFolder(path: string): Promise<void>;
  renamePath(from: string, to: string): Promise<number>;
  deletePath(path: string): Promise<void>;
  search(query: string, limit?: number): Promise<SearchHit[]>;
  backlinks(path: string): Promise<Backlink[]>;
  graph(): Promise<Graph>;
  tags(): Promise<TagCount[]>;
  resolveLink(target: string, from?: string): Promise<string | null>;
  absPath(path: string): Promise<string>;
  dailyNote(): Promise<string>;
  conventions(): Promise<string>;
  importMarkdown(text: string, dir?: string): Promise<string[]>;
  openExternal(path: string): Promise<void>;
  mcpCommand(): Promise<[string, string]>;
  /** Desktop only: add mymind to Claude Desktop / Claude Code. One status line per app. */
  mcpInstall(): Promise<string[]>;
  syncStatus(): Promise<SyncStatus>;
  syncSetClient(clientId: string, clientSecret: string): Promise<void>;
  syncConnect(): Promise<SyncStatus>;
  syncDisconnect(): Promise<SyncStatus>;
  syncNow(): Promise<SyncStatus>;
  onSyncStatus(cb: (s: SyncStatus) => void): Promise<UnlistenFn>;
  onVaultChanged(cb: (paths: string[]) => void): Promise<UnlistenFn>;
  fileUrl(absPath: string): string;
  // Version history (local snapshots) and attachments (src/features/history.ts, attachments.ts).
  historyList(path: string): Promise<HistoryEntry[]>;
  historyRead(path: string, id: string): Promise<string>;
  /** Store a snapshot unless identical to the newest one. Returns true when a snapshot was written. */
  historySnapshot(path: string, content: string, source: string): Promise<boolean>;
  /** Save a binary file (pasted/dropped) under `dir` with a unique name; returns its vault path. */
  writeAttachment(dir: string, name: string, data: Uint8Array): Promise<string>;
}
