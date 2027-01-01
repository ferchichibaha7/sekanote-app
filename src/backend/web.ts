// Browser backend: the vault lives in IndexedDB (fully cached in memory), synced through the
// user's own Google Drive (same layout as the desktop app).
import { zipSync, strToU8 } from "fflate";
import * as idb from "./idb.ts";
import { VaultCore, safeRel, type FileEntry } from "./vaultcore.ts";
import { sync as runSync, syncable, type LocalStore, type SyncStateData } from "./syncengine.ts";
import { AuthError, DriveRemote, OfflineError, loadGis, requestCode, requestToken, signinServer, type Token } from "./gdrive.ts";
import type { Api, SyncStatus, UnlistenFn, VaultEntry, VaultInfo } from "./types.ts";
import { historyList, historyRead, historySnapshot, writeAttachment } from "./history.ts";
import conventionsText from "../../src-tauri/seed/CONVENTIONS.md?raw";

const SEED = import.meta.glob("../../src-tauri/seed/**/*.md", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

const LS_VAULT = "mymind.web.vault";
const LS_VAULTS = "mymind.web.vaults";
const LS_CLIENT = "mymind.web.googleClientId";
const LS_TOKEN = "mymind.web.googleToken";
const LS_ACCOUNT = "mymind.web.googleAccount";
const LS_LASTSYNC = "mymind.web.lastSync";
const enc = new TextEncoder();

// ---------------------------------------------------------------- vault state
let vault: VaultCore | null = null;
let ready: Promise<VaultCore> | null = null;
let channel: BroadcastChannel | null = null;
const changeListeners = new Set<(paths: string[]) => void>();
const urlCache = new Map<string, string>();
let writeChain: Promise<unknown> = Promise.resolve();

const fkey = (name: string, path: string) => `${name}\u0000${path}`;

function persist(job: () => Promise<unknown>) {
  writeChain = writeChain.then(job).catch((e) => console.error("sekanote: storage write failed", e));
}

function emitChanged(paths: string[]) {
  if (!paths.length) return;
  for (const p of paths) {
    const u = urlCache.get(p);
    if (u) {
      URL.revokeObjectURL(u);
      urlCache.delete(p);
    }
  }
  for (const cb of changeListeners) cb(paths);
}

function vaultNames(): string[] {
  try {
    return JSON.parse(localStorage.getItem(LS_VAULTS) || "[]");
  } catch {
    return [];
  }
}

function rememberVault(name: string) {
  const list = [name, ...vaultNames().filter((n) => n !== name)];
  localStorage.setItem(LS_VAULTS, JSON.stringify(list));
  localStorage.setItem(LS_VAULT, name);
}

function seedFiles(v: VaultCore) {
  for (const [k, text] of Object.entries(SEED)) {
    const rel = k.split("/seed/")[1];
    if (!rel) continue;
    v.putFile(rel === "CONVENTIONS.md" ? "AI Vault Guide.md" : rel, enc.encode(text));
  }
  v.createFolder("Inbox");
  v.createFolder("Daily");
}

async function openVaultNamed(name: string): Promise<VaultCore> {
  name = name.replace(/[\\/:*?"<>|]/g, "-").trim() || "Notes";
  const v = new VaultCore(name, {
    onWrite: (p, e) => {
      // Tell other tabs only once the write has landed, so they read the new bytes.
      persist(() => idb.put("files", fkey(name, p), e).then(() => channel?.postMessage({ type: "write", paths: [p] })));
      if (!p.startsWith(".")) syncSoon();
    },
    onDelete: (p) => {
      persist(() => idb.del("files", fkey(name, p)).then(() => channel?.postMessage({ type: "write", paths: [p] })));
      syncSoon();
    },
    onFolder: (p, exists) => {
      if (!p.startsWith(".")) syncSoon();
      persist(() =>
        (exists ? idb.put("folders", fkey(name, p), 1) : idb.del("folders", fkey(name, p))).then(() =>
          channel?.postMessage({ type: "folder", path: p, exists })
        )
      );
    },
  });
  const files = new Map<string, FileEntry>();
  for (const [k, e] of await idb.entries<FileEntry>("files", `${name}\u0000`)) files.set(k.slice(name.length + 1), e);
  const folders = (await idb.entries<number>("folders", `${name}\u0000`)).map(([k]) => k.slice(name.length + 1));
  v.load(files, folders);
  const seededKey = `seeded:${name}`;
  if (files.size === 0 && !(await idb.get("kv", seededKey))) {
    seedFiles(v);
    await idb.put("kv", seededKey, 1);
  }
  channel?.close();
  channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(`mymind-vault-${name}`) : null;
  if (channel) {
    channel.onmessage = async (ev) => {
      if (vault !== v) return;
      if (ev.data?.type === "renamed") return location.reload(); // renamed in another tab
      if (ev.data?.type === "folder") {
        if (ev.data.exists) v.folders.add(ev.data.path);
        else v.folders.delete(ev.data.path);
        return emitChanged([ev.data.path]);
      }
      if (ev.data?.type !== "write") return;
      const paths: string[] = ev.data.paths;
      await writeChain;
      for (const p of paths) {
        const e = await idb.get<FileEntry>("files", fkey(name, p));
        // Update silently (no hooks): the other tab already persisted it.
        if (e) {
          v.files.set(p, e);
        } else {
          v.files.delete(p);
        }
      }
      v.reindex();
      emitChanged(paths);
    };
  }
  rememberVault(name);
  vault = v;
  return v;
}

function V(): Promise<VaultCore> {
  if (!ready) ready = openVaultNamed(localStorage.getItem(LS_VAULT) || "Notes");
  return ready;
}

function info(v: VaultCore): VaultInfo {
  return { root: `/${v.name}`, name: v.name, recent: vaultNames().map((n) => `/${n}`) };
}

function relFromAbs(abs: string): string {
  const name = vault?.name ?? "";
  const prefix = `/${name}/`;
  if (abs.startsWith(prefix)) return abs.slice(prefix.length);
  return abs.replace(/^\/+/, "");
}

function mimeOf(p: string): string {
  const e = p.split(".").pop()?.toLowerCase() ?? "";
  return (
    { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", svg: "image/svg+xml", webp: "image/webp", pdf: "application/pdf", md: "text/markdown", csv: "text/csv", json: "application/json", txt: "text/plain" } as Record<string, string>
  )[e] ?? "application/octet-stream";
}

// ---------------------------------------------------------------- sync
const statusListeners = new Set<(s: SyncStatus) => void>();
let status: SyncStatus = {
  provider: null,
  connected: false,
  account: null,
  has_client: false,
  state: "off",
  last_sync: null,
  last_error: null,
  remote_folder: null,
  conflicts: [],
  uploaded: 0,
  downloaded: 0,
  deleted: 0,
  skipped: [],
};
let running: Promise<SyncStatus> | null = null;
let soonTimer: ReturnType<typeof setTimeout> | null = null;
let loopStarted = false;

function clientId(): string {
  return localStorage.getItem(LS_CLIENT) || (import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined) || "";
}
function token(): Token | null {
  try {
    const t = JSON.parse(localStorage.getItem(LS_TOKEN) || "null") as Token | null;
    return t && t.expires_at > Date.now() ? t : null;
  } catch {
    return null;
  }
}
/** True on the hosted web app, where a small server keeps people signed in (a custom client can't use it). */
const signinKept = () => import.meta.env?.VITE_SIGNIN_SERVER === "1" && !localStorage.getItem(LS_CLIENT);
let renewing: Promise<boolean> | null = null;
/** Make sure there is a usable Google token, renewing it quietly when possible. Never opens a window. */
function haveToken(): Promise<boolean> {
  if (token()) return Promise.resolve(true);
  if (!signinKept() || !account()) return Promise.resolve(false);
  renewing ??= signinServer({ action: "refresh" })
    .then((t) => {
      // Signed out while this was on its way: don't bring the session back.
      if (t && account()) localStorage.setItem(LS_TOKEN, JSON.stringify(t));
      return !!t && !!account();
    })
    .catch((e) => {
      if (e instanceof AuthError) return false;
      throw e;
    })
    .finally(() => (renewing = null));
  return renewing;
}
function account(): string | null {
  return localStorage.getItem(LS_ACCOUNT);
}

function syncOn(): boolean {
  return !!account();
}

function currentStatus(): SyncStatus {
  status.has_client = !!clientId();
  status.provider = account() ? "google" : null;
  status.account = account();
  status.connected = !!status.provider;
  if (!status.connected) status.state = "off";
  const ls = Number(localStorage.getItem(LS_LASTSYNC) || 0);
  if (!status.last_sync && ls) status.last_sync = ls;
  return { ...status, conflicts: [...status.conflicts] };
}

function publish() {
  const s = currentStatus();
  for (const cb of statusListeners) cb(s);
}

function syncSoon() {
  if (!syncOn()) return;
  if (soonTimer) clearTimeout(soonTimer);
  soonTimer = setTimeout(() => void backgroundSync(), 3000);
}

async function backgroundSync() {
  // Never pop up sign-in windows from the background; just skip until the user acts.
  if (!syncOn() || document.visibilityState !== "visible") return;
  const ok = await haveToken().catch(() => null);
  if (ok === null || !syncOn()) return; // offline: try again later
  if (!ok) {
    if (status.state !== "error") {
      status.state = "error";
      status.last_error = "Google session expired. Click “Sync now” to continue.";
      publish();
    }
    return;
  }
  void runOnce();
}

function startLoop() {
  if (loopStarted) return;
  loopStarted = true;
  setInterval(backgroundSync, 30_000);
  window.addEventListener("focus", () => setTimeout(backgroundSync, 500));
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && setTimeout(backgroundSync, 500));
  window.addEventListener("online", () => setTimeout(backgroundSync, 500));
  setTimeout(backgroundSync, 1500);
}

function localStore(v: VaultCore): LocalStore {
  const key = (k: string) => `sync:${v.name}:${k}`;
  return {
    list() {
      const m = new Map<string, Uint8Array>();
      for (const [p, e] of v.files) if (syncable(p)) m.set(p, e.data);
      return m;
    },
    read: (p) => v.files.get(p)?.data ?? null,
    write: (p, d) => void v.putFile(p, d),
    trash: (p) => v.trash(p),
    dirs: () => v.folders,
    mkdir: (d) => v.createFolder(d),
    rmdir: (d) => v.removeFolderIfEmpty(d),
    loadState: async () => ((await idb.get<SyncStateData>("kv", key("state"))) ?? { files: {} }),
    saveState: (st) => idb.put("kv", key("state"), st),
    getBase: async (m) => (await idb.get<string>("kv", key(`base:${m}`))) ?? null,
    putBase: (m, t) => idb.put("kv", key(`base:${m}`), t),
    gcBases: async (keep) => {
      for (const [k] of await idb.entries("kv", key("base:"))) {
        if (!keep.has(k.slice(key("base:").length))) await idb.del("kv", k);
      }
    },
  };
}

const driveToken = () => token()?.access_token ?? null;

/** The Drive folder id a vault last synced with. */
async function linkedFolder(name: string): Promise<string | null> {
  return (await idb.get<SyncStateData>("kv", `sync:${name}:state`))?.remote || null;
}

async function driveFor(name: string): Promise<DriveRemote> {
  return new DriveRemote(driveToken, name, await linkedFolder(name));
}

const nameOf = (path: string) => path.replace(/\/+$/, "").split("/").pop() ?? "";

function newVaultName(name: string, except?: string): string {
  const n = name.trim();
  if (!n) throw new Error("Give the vault a name.");
  if (/^\.|\.$|[\\/:*?"<>|\u0000-\u001f]/.test(n)) throw new Error('A vault name can\'t start or end with a dot or contain \\ / : * ? " < > |');
  if (n.length > 100) throw new Error("That name is too long.");
  if (vaultNames().some((v) => v !== except && v.toLowerCase() === n.toLowerCase())) throw new Error(`You already have a vault called “${n}”.`);
  return n;
}

async function runOnce(): Promise<SyncStatus> {
  if (running) return running;
  running = (async () => {
    const v = await V();
    status.state = "syncing";
    publish();
    try {
      if (!(await haveToken())) throw new AuthError("Google session expired");
      const remote = await driveFor(v.name);
      const rep = await runSync(localStore(v), remote, "browser");
      await writeChain;
      status.state = "idle";
      status.last_error = null;
      status.last_sync = Date.now();
      localStorage.setItem(LS_LASTSYNC, String(status.last_sync));
      status.remote_folder = v.name;
      status.skipped = rep.skipped.slice(0, 20);
      status.uploaded = rep.uploaded;
      status.downloaded = rep.downloaded + rep.merged;
      status.deleted = rep.deleted;
      for (const c of [...rep.conflicts].reverse()) {
        status.conflicts = [c, ...status.conflicts.filter((x) => x !== c)];
      }
      status.conflicts = status.conflicts.filter((c) => v.files.has(c)).slice(0, 20);
      emitChanged(rep.changed_local);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (e instanceof OfflineError || !navigator.onLine) status.state = "offline";
      else status.state = "error";
      if (e instanceof AuthError || /session expired/i.test(msg)) {
        localStorage.removeItem(LS_TOKEN);
        status.last_error = "Google session expired. Click “Sync now” to continue.";
      } else status.last_error = msg;
    }
    publish();
    return currentStatus();
  })();
  try {
    return await running;
  } finally {
    running = null;
  }
}

/** Get a token inside a user gesture (no awaits before requestAccessToken). */
function tokenFromGesture(interactive: boolean): Promise<Token> {
  const id = clientId();
  if (!id) return Promise.reject(new Error("Add a Google client ID first"));
  const ask = () =>
    signinKept() ? requestCode(id).then((code) => signinServer({ action: "signin", code })).then((t) => t!) : requestToken(id, interactive, account());
  const go = () =>
    ask().then((t) => {
      localStorage.setItem(LS_TOKEN, JSON.stringify(t));
      return t;
    });
  return window.google?.accounts?.oauth2 ? go() : loadGis().then(go);
}

// ---------------------------------------------------------------- web-only extras
export const webExtras = {
  /** Import .md files and attachments (from a folder picker or file input) into the vault. */
  async importFiles(files: { path: string; data: Uint8Array }[], into = ""): Promise<number> {
    const v = await V();
    let n = 0;
    for (const f of files) {
      let rel: string;
      try {
        rel = safeRel(into ? `${into}/${f.path}` : f.path);
      } catch {
        continue;
      }
      if (!rel || rel.split("/").some((c) => c.startsWith("."))) continue;
      if (!/\.(md|png|jpe?g|gif|svg|webp|pdf|csv|json|txt)$/i.test(rel)) continue;
      v.putFile(rel, f.data);
      n++;
    }
    await writeChain;
    emitChanged([...v.files.keys()]);
    return n;
  },
  /** Pick a folder (File System Access API, or a webkitdirectory input) and import it. */
  async pickAndImportFolder(): Promise<number> {
    const out: { path: string; data: Uint8Array }[] = [];
    const w = window as any;
    if (typeof w.showDirectoryPicker === "function") {
      const dir = await w.showDirectoryPicker({ mode: "read" });
      const walk = async (h: any, prefix: string) => {
        for await (const [name, child] of h.entries()) {
          if (name.startsWith(".")) continue;
          if (child.kind === "directory") await walk(child, `${prefix}${name}/`);
          else out.push({ path: `${prefix}${name}`, data: new Uint8Array(await (await child.getFile()).arrayBuffer()) });
        }
      };
      await walk(dir, "");
    } else {
      const files = await new Promise<File[]>((resolve) => {
        const inp = document.createElement("input");
        inp.type = "file";
        inp.multiple = true;
        (inp as any).webkitdirectory = true;
        inp.onchange = () => resolve([...(inp.files ?? [])]);
        inp.click();
      });
      for (const f of files) {
        const rel = ((f as any).webkitRelativePath || f.name).split("/").slice(1).join("/") || f.name;
        out.push({ path: rel, data: new Uint8Array(await f.arrayBuffer()) });
      }
    }
    return webExtras.importFiles(out);
  },
  /** Add a single binary file (e.g. an image) to the vault; returns its vault path. */
  async addAttachment(file: File, dir = "attachments"): Promise<string> {
    const v = await V();
    const base = file.name.replace(/[\\/:*?"<>|]/g, "-");
    let rel = `${dir}/${base}`;
    for (let i = 1; v.exists(rel); i++) rel = `${dir}/${base.replace(/(\.[^.]*)?$/, ` ${i}$1`)}`;
    v.putFile(rel, new Uint8Array(await file.arrayBuffer()));
    await writeChain;
    return rel;
  },
  /** Download the whole vault as a .zip of markdown files and attachments. */
  async exportZip(): Promise<void> {
    const v = await V();
    const tree: Record<string, Uint8Array> = {};
    for (const [p, e] of v.files) if (!p.startsWith(".")) tree[`${v.name}/${p}`] = e.data;
    if (!Object.keys(tree).length) tree[`${v.name}/README.md`] = strToU8("Empty vault\n");
    const zip = zipSync(tree, { level: 6 });
    const url = URL.createObjectURL(new Blob([zip.slice().buffer as ArrayBuffer], { type: "application/zip" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `${v.name}.zip`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  },
};

// ---------------------------------------------------------------- API
export const webApi: Api = {
  async getVault() {
    const v = await V();
    startLoop();
    if (clientId()) void loadGis().catch(() => {});
    return info(v);
  },
  async openVault(path) {
    ready = openVaultNamed(nameOf(path) || "Notes");
    return info(await ready);
  },
  async listVaults() {
    const open = await V();
    await writeChain;
    const out: VaultEntry[] = [];
    for (const name of vaultNames()) {
      const notes = (await idb.entries<FileEntry>("files", `${name}\u0000`)).filter(([k]) => /\.md$/i.test(k) && !k.slice(name.length + 1).startsWith("."));
      out.push({
        path: `/${name}`,
        name,
        current: name === open.name,
        exists: true,
        notes: notes.length,
        modified: notes.reduce<number | null>((m, [, e]) => Math.max(m ?? 0, e.mtime), null),
        synced: !!(await linkedFolder(name)),
      });
    }
    return out;
  },
  async createVault(name) {
    const n = newVaultName(name);
    await idb.put("kv", `seeded:${n}`, 1); // starts empty, without the welcome notes
    ready = openVaultNamed(n);
    return info(await ready);
  },
  async renameVault(path, name) {
    const from = nameOf(path);
    const to = newVaultName(name, from);
    const open = await V();
    if (to === from) return info(open);
    if (running) await running.catch(() => {});
    await writeChain;
    await idb.movePrefixes([
      { store: "files", from: `${from}\u0000`, to: `${to}\u0000` },
      { store: "folders", from: `${from}\u0000`, to: `${to}\u0000` },
      { store: "kv", from: `sync:${from}:`, to: `sync:${to}:` },
    ]);
    await idb.put("kv", `seeded:${to}`, 1);
    await idb.del("kv", `seeded:${from}`);
    localStorage.setItem(LS_VAULTS, JSON.stringify(vaultNames().map((n) => (n === from ? to : n))));
    // The vault stays linked by folder id, so a failure here only leaves the old name in Drive.
    if (await haveToken().catch(() => false)) await driveFor(to).then((d) => d.renameFolder(to)).catch(() => {});
    if (open.name !== from) return info(open);
    channel?.postMessage({ type: "renamed" });
    localStorage.setItem(LS_VAULT, to);
    ready = openVaultNamed(to);
    return info(await ready);
  },
  async forgetVault(path) {
    const name = nameOf(path);
    if ((await V()).name === name) throw new Error("Open another vault first.");
    if (running) await running.catch(() => {});
    await idb.delPrefix("files", `${name}\u0000`);
    await idb.delPrefix("folders", `${name}\u0000`);
    await idb.delPrefix("kv", `sync:${name}:`);
    await idb.del("kv", `seeded:${name}`);
    localStorage.setItem(LS_VAULTS, JSON.stringify(vaultNames().filter((n) => n !== name)));
  },
  async driveVaults() {
    if (!account()) return [];
    if (!(await haveToken())) throw new Error("Google session expired. Open Sync and click “Sync now” to continue.");
    return new DriveRemote(driveToken, "").vaults();
  },
  listTree: async () => (await V()).tree(),
  getIndex: async () => (await V()).index(),
  readNote: async (p) => (await V()).read(p),
  writeNote: async (p, c) => (await V()).write(p, c),
  createNote: async (dir, title, content) => (await V()).createNote(dir, title, content ?? null),
  createFolder: async (p) => (await V()).createFolder(p),
  renamePath: async (from, to) => (await V()).rename(from, to),
  deletePath: async (p) => (await V()).trash(p),
  search: async (q, limit = 50) => (await V()).search(q, limit),
  backlinks: async (p) => (await V()).backlinks(p),
  graph: async () => (await V()).graph(),
  tags: async () => (await V()).tags(),
  resolveLink: async (t, from) => (await V()).resolve(t, from ?? null),
  absPath: async (p) => `/${(await V()).name}/${p}`,
  dailyNote: async () => (await V()).dailyNote(),
  conventions: async () => conventionsText,
  importMarkdown: async (text, dir) => (await V()).importMarkdown(text, dir ?? "Inbox"),
  async openExternal(path) {
    if (/^(https?:|mailto:)/i.test(path)) {
      window.open(path, "_blank", "noopener");
      return;
    }
    const v = await V();
    const rel = relFromAbs(path);
    if (v.files.has(rel)) window.open(webApi.fileUrl(`/${v.name}/${rel}`), "_blank", "noopener");
  },
  mcpInstall: async () => {
    throw new Error("Connecting Claude needs the desktop app.");
  },
  mcpCommand: async () => {
    throw new Error("The MCP server is only available in the desktop app");
  },
  async syncStatus() {
    if (clientId()) void loadGis().catch(() => {});
    return currentStatus();
  },
  async syncSetClient(id) {
    const v = id.trim();
    if (!/\.apps\.googleusercontent\.com$/.test(v)) throw new Error("That doesn't look like a Google OAuth client ID");
    if (v !== localStorage.getItem(LS_CLIENT)) {
      localStorage.removeItem(LS_TOKEN);
      localStorage.removeItem(LS_ACCOUNT);
    }
    localStorage.setItem(LS_CLIENT, v);
    void loadGis().catch(() => {});
    publish();
  },
  syncConnect() {
    // Called from a click: request the token before any await so the popup isn't blocked.
    const p = tokenFromGesture(true);
    return (async () => {
      await p;
      const v = await V();
      const email = await new DriveRemote(driveToken, v.name).accountEmail();
      localStorage.setItem(LS_ACCOUNT, email || "Google account");
      // Fresh sign-in starts from a clean slate (merge by content; nothing is deleted).
      await idb.del("kv", `sync:${v.name}:state`);
      status.state = "idle";
      status.last_error = null;
      publish();
      startLoop();
      return runOnce();
    })();
  },
  async syncDisconnect() {
    const t = token();
    const kept = signinKept();
    localStorage.removeItem(LS_TOKEN);
    localStorage.removeItem(LS_ACCOUNT);
    localStorage.removeItem(LS_LASTSYNC);
    try {
      if (kept) await signinServer({ action: "signout" });
      else if (t && window.google?.accounts?.oauth2) window.google.accounts.oauth2.revoke(t.access_token, () => {});
    } catch {
      /* ignore */
    }
    const v = await V();
    await idb.delPrefix("kv", `sync:${v.name}:`);
    status = { ...status, state: "off", last_sync: null, last_error: null, conflicts: [], uploaded: 0, downloaded: 0, deleted: 0, remote_folder: null };
    publish();
    return currentStatus();
  },
  syncNow() {
    if (!account()) return Promise.resolve(currentStatus());
    if (!token()) {
      // Expired: renew quietly, or else with a Google window inside this click.
      const p = signinKept() ? haveToken().then((ok) => (ok ? null : tokenFromGesture(false))) : tokenFromGesture(false);
      return p.then(() => runOnce()).catch((e) => {
        status.state = "error";
        status.last_error = e instanceof Error ? e.message : String(e);
        publish();
        return currentStatus();
      });
    }
    return runOnce();
  },
  async onSyncStatus(cb) {
    statusListeners.add(cb);
    return (() => statusListeners.delete(cb)) as UnlistenFn;
  },
  async onVaultChanged(cb) {
    changeListeners.add(cb);
    return (() => changeListeners.delete(cb)) as UnlistenFn;
  },
  fileUrl(abs) {
    const rel = relFromAbs(abs);
    const cached = urlCache.get(rel);
    if (cached) return cached;
    const e = vault?.files.get(rel);
    if (!e) return "data:,";
    const url = URL.createObjectURL(new Blob([e.data.slice().buffer as ArrayBuffer], { type: mimeOf(rel) }));
    urlCache.set(rel, url);
    return url;
  },
  historyList: async (path) => historyList(await V(), path),
  historyRead: async (path, id) => historyRead(await V(), path, id),
  historySnapshot: async (path, content, source) => historySnapshot(await V(), path, content, source),
  async writeAttachment(dir, name, data) {
    const rel = writeAttachment(await V(), dir, name, data);
    await writeChain;
    emitChanged([rel]);
    return rel;
  },
};
