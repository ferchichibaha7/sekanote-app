// Desktop/mobile backend: typed wrappers around the Rust commands.
import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { Api, Backlink, HistoryEntry, Graph, NoteMeta, SearchHit, SyncStatus, TagCount, TreeNode, VaultEntry, VaultInfo } from "./types.ts";

export const tauriApi: Api = {
  getVault: () => invoke<VaultInfo>("get_vault"),
  openVault: (path) => invoke<VaultInfo>("open_vault", { path }),
  listVaults: () => invoke<VaultEntry[]>("list_vaults"),
  createVault: (name) => invoke<VaultInfo>("create_vault", { name }),
  renameVault: (path, name) => invoke<VaultInfo>("rename_vault", { path, name }),
  forgetVault: (path) => invoke<void>("forget_vault", { path }),
  driveVaults: () => invoke<string[]>("drive_vaults"),
  listTree: () => invoke<TreeNode>("list_tree"),
  getIndex: () => invoke<NoteMeta[]>("get_index"),
  readNote: (path) => invoke<string>("read_note", { path }),
  writeNote: (path, content) => invoke<NoteMeta>("write_note", { path, content }),
  createNote: (dir, title, content) => invoke<string>("create_note", { dir, title, content }),
  createFolder: (path) => invoke<void>("create_folder", { path }),
  renamePath: (from, to) => invoke<number>("rename_path", { from, to }),
  deletePath: (path) => invoke<void>("delete_path", { path }),
  search: (query, limit = 50) => invoke<SearchHit[]>("search", { query, limit }),
  backlinks: (path) => invoke<Backlink[]>("backlinks", { path }),
  graph: () => invoke<Graph>("graph"),
  tags: () => invoke<TagCount[]>("tags"),
  resolveLink: (target, from) => invoke<string | null>("resolve_link", { target, from }),
  absPath: (path) => invoke<string>("abs_path", { path }),
  dailyNote: () => invoke<string>("daily_note"),
  conventions: () => invoke<string>("conventions"),
  importMarkdown: (text, dir) => invoke<string[]>("import_markdown", { text, dir }),
  openExternal: (path) => invoke<void>("open_external", { path }),
  mcpInstall: () => invoke<string[]>("mcp_install"),
  mcpCommand: async () => (await invoke<string>("mcp_command")).split("\u001f") as [string, string],
  syncStatus: () => invoke<SyncStatus>("sync_status"),
  syncSetClient: (clientId, clientSecret) => invoke<void>("sync_set_client", { clientId, clientSecret }),
  syncConnect: () => invoke<SyncStatus>("sync_connect"),
  syncDisconnect: () => invoke<SyncStatus>("sync_disconnect"),
  syncNow: () => invoke<SyncStatus>("sync_now"),
  onSyncStatus: (cb) => listen<SyncStatus>("sync-status", (e) => cb(e.payload)),
  onVaultChanged: (cb) => listen<string[]>("vault-changed", (e) => cb(e.payload)),
  fileUrl: (absPath) => convertFileSrc(absPath),
  historyList: (path) => invoke<HistoryEntry[]>("history_list", { path }),
  historyRead: (path, id) => invoke<string>("history_read", { path, id }),
  historySnapshot: (path, content, source) => invoke<boolean>("history_snapshot", { path, content, source }),
  writeAttachment: (dir, name, data) => invoke<string>("write_attachment", { dir, name, data: toBase64(data) }),
};

function toBase64(data: Uint8Array): string {
  let s = "";
  for (let i = 0; i < data.length; i += 0x8000) s += String.fromCharCode(...data.subarray(i, i + 0x8000));
  return btoa(s);
}
