// TypeScript port of src-tauri/src/sync/engine.rs — the same two-way sync algorithm, so the
// browser and the desktop app agree on how changes, merges, conflicts and deletions resolve.
// Empty folders travel as zero-byte `<folder>/.folder` marker entries (see engine.rs).
import SparkMD5 from "spark-md5";
import { diff3Merge } from "node-diff3";

export const SYNC_EXTS = ["md", "png", "jpg", "jpeg", "gif", "svg", "webp", "pdf", "csv", "json", "txt"];
export const FOLDER_MARKER = ".folder";
export const EMPTY_MD5 = "d41d8cd98f00b204e9800998ecf8427e";

export interface RemoteEntry { id: string; path: string; md5: string; modified: string }

export interface Remote {
  /** Stable id of the remote folder. Sync state recorded against another folder is never used to
   *  decide deletions: the pass starts fresh and merges by content instead. */
  identity?(): Promise<string>;
  list(): Promise<RemoteEntry[]>;
  download(id: string): Promise<Uint8Array>;
  upload(path: string, data: Uint8Array, existing: string | null): Promise<RemoteEntry>;
  delete(id: string): Promise<void>;
}

/** Local side of the sync: a vault plus persistent sync state. */
export interface LocalStore {
  /** All syncable files with their bytes. */
  list(): Map<string, Uint8Array>;
  read(path: string): Uint8Array | null;
  write(path: string, data: Uint8Array): void;
  trash(path: string): void;
  /** Folders that exist locally (any depth). Stores without folders only sync files. */
  dirs?(): Iterable<string>;
  mkdir?(dir: string): void;
  /** Remove a folder if nothing is left inside; true when it is gone. */
  rmdir?(dir: string): boolean;
  loadState(): Promise<SyncStateData>;
  saveState(st: SyncStateData): Promise<void>;
  getBase(md5: string): Promise<string | null>;
  putBase(md5: string, text: string): Promise<void>;
  gcBases(keep: Set<string>): Promise<void>;
}

export interface BaseEntry { md5: string; remote_id: string }
export interface SyncStateData { files: Record<string, BaseEntry>; remote?: string }

export interface Report {
  uploaded: number; downloaded: number; deleted: number; merged: number;
  conflicts: string[]; changed_local: string[];
  /** Files a remote refused for good (e.g. too large); they are retried on later passes. */
  skipped: string[];
}

/** Thrown by a Remote for a file it will never accept: that file is skipped, the pass goes on. */
export class SkipFileError extends Error {}

export function md5Hex(data: Uint8Array): string {
  const buf = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
  return SparkMD5.ArrayBuffer.hash(buf);
}

const dec = new TextDecoder("utf-8", { fatal: true });
const enc = new TextEncoder();

function isText(path: string): boolean {
  return /\.(md|txt|csv|json|svg)$/i.test(path);
}

export function syncable(rel: string): boolean {
  if (rel.split("/").some((c) => c.startsWith(".") || c === "node_modules")) return false;
  const i = rel.lastIndexOf(".");
  if (i < 0) return false;
  return SYNC_EXTS.includes(rel.slice(i + 1).toLowerCase());
}

const hiddenComponent = (c: string) => c.startsWith(".") || c === "node_modules";

/** The folder a marker path stands for (`A/B/.folder` -> `A/B`), else null. */
export function markerDir(rel: string): string | null {
  const suffix = `/${FOLDER_MARKER}`;
  if (!rel.endsWith(suffix)) return null;
  const dir = rel.slice(0, -suffix.length);
  return dir && dir.split("/").every((c) => c !== "" && !hiddenComponent(c)) ? dir : null;
}

function validRemotePath(rel: string): boolean {
  return (
    rel !== "" &&
    !rel.startsWith("/") &&
    !rel.includes("\\") &&
    rel.split("/").every((c) => c !== "" && c !== "." && c !== "..") &&
    (syncable(rel) || markerDir(rel) !== null)
  );
}

/** Leaf folders with nothing syncable inside: the ones that need a marker. */
export function emptyLeafDirs(dirs: Iterable<string>, files: Iterable<string>): string[] {
  const all = [...dirs].filter((d) => d && !d.split("/").some(hiddenComponent));
  const nonleaf = new Set<string>();
  const markParents = (p: string) => {
    let cur = p;
    for (let i = cur.lastIndexOf("/"); i > 0; i = cur.lastIndexOf("/")) {
      cur = cur.slice(0, i);
      if (nonleaf.has(cur)) break;
      nonleaf.add(cur);
    }
  };
  for (const f of files) if (syncable(f)) markParents(f);
  for (const d of all) markParents(d);
  return all.filter((d) => !nonleaf.has(d));
}

function pad(n: number) {
  return String(n).padStart(2, "0");
}

export function conflictName(rel: string, device: string): string {
  const d = new Date();
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}${pad(d.getMinutes())}`;
  const i = rel.lastIndexOf(".");
  const [stem, ext] = i >= 0 && !rel.slice(i).includes("/") ? [rel.slice(0, i), rel.slice(i)] : [rel, ""];
  return `${stem} (conflict ${device} ${stamp})${ext}`;
}

function splitLines(s: string): string[] {
  return s.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

/** Clean 3-way merge of text, or null when the edits overlap. */
export function merge3(base: string, mine: string, theirs: string): string | null {
  const regions = diff3Merge(splitLines(mine), splitLines(base), splitLines(theirs), { excludeFalseConflicts: true });
  let out = "";
  for (const r of regions) {
    if ("ok" in r && r.ok) out += r.ok.join("");
    else return null;
  }
  return out;
}

function decodeText(b: Uint8Array): string | null {
  try {
    return dec.decode(b);
  } catch {
    return null;
  }
}

export async function sync(local: LocalStore, remote: Remote, device: string): Promise<Report> {
  let st = await local.loadState();
  const identity = (await remote.identity?.()) ?? "";
  if ((st.remote ?? "") !== identity) st = { files: {}, remote: identity };
  const rep: Report = { uploaded: 0, downloaded: 0, deleted: 0, merged: 0, conflicts: [], changed_local: [], skipped: [] };
  const localFiles = new Map<string, string>();
  for (const [p, d] of local.list()) if (syncable(p)) localFiles.set(p, md5Hex(d));
  const emptyDirs = () => new Set(local.dirs ? emptyLeafDirs(local.dirs(), local.list().keys()) : []);
  for (const d of emptyDirs()) localFiles.set(`${d}/${FOLDER_MARKER}`, EMPTY_MD5);
  const markerPresent = (dir: string) => emptyDirs().has(dir);

  const remoteMap = new Map<string, RemoteEntry>();
  const dups: RemoteEntry[] = [];
  const listed = (await remote.list()).sort((a, b) => (b.modified < a.modified ? -1 : b.modified > a.modified ? 1 : 0));
  for (const e of listed) {
    if (!validRemotePath(e.path)) continue;
    const isMarker = markerDir(e.path) !== null;
    if (isMarker) e.md5 = EMPTY_MD5; // some stores report no checksum for empty files
    if (remoteMap.has(e.path)) {
      if (isMarker) await remote.delete(e.id); // same empty folder made on two devices
      else dups.push(e);
    } else remoteMap.set(e.path, e);
  }
  const upload = async (path: string, data: Uint8Array, existing: string | null) => {
    const e = await remote.upload(path, data, existing);
    return markerDir(path) !== null ? { ...e, md5: EMPTY_MD5 } : e;
  };
  // Folder markers are virtual locally: present = folder exists and is empty.
  const write = (path: string, data: Uint8Array) => {
    const d = markerDir(path);
    if (d === null) local.write(path, data);
    else local.mkdir?.(d);
  };
  const trash = (path: string) => {
    const d = markerDir(path);
    if (d === null) local.trash(path);
    else local.rmdir?.(d);
  };
  const removed: string[] = [];
  for (const d of dups) {
    const data = await remote.download(d.id);
    const name = conflictName(d.path, "other");
    local.write(name, data);
    await remote.delete(d.id);
    rep.conflicts.push(name);
    rep.changed_local.push(name);
  }

  const saveBase = async (path: string, data: Uint8Array, md5: string) => {
    if (!isText(path)) return;
    const t = decodeText(data);
    if (t !== null) await local.putBase(md5, t);
  };
  const readIfUnchanged = (path: string, md5: string): Uint8Array | null => {
    const dir = markerDir(path);
    if (dir !== null) return markerPresent(dir) ? new Uint8Array(0) : null;
    const d = local.read(path);
    return d && md5Hex(d) === md5 ? d : null;
  };
  const localMatches = (path: string, expected: string | undefined): boolean => {
    const dir = markerDir(path);
    if (dir !== null) return markerPresent(dir) === (expected !== undefined);
    const d = local.read(path);
    if (!d) return expected === undefined;
    return expected !== undefined && md5Hex(d) === expected;
  };

  const paths = [...new Set([...localFiles.keys(), ...remoteMap.keys(), ...Object.keys(st.files)])].sort();
  for (const path of paths) {
    const base = st.files[path];
    const l = localFiles.get(path);
    const r = remoteMap.get(path);
    const baseMd5 = base?.md5;
    const lc = l !== baseMd5;
    const rc = r?.md5 !== baseMd5;
    try {
      if (!lc && !rc) {
        if (base && r) base.remote_id = r.id;
      } else if (lc && !rc) {
        if (l !== undefined) {
          const data = readIfUnchanged(path, l);
          if (!data) continue;
          const e = await upload(path, data, r?.id ?? null);
          await saveBase(path, data, e.md5);
          st.files[path] = { md5: e.md5, remote_id: e.id };
          rep.uploaded++;
        } else {
          if (r) {
            await remote.delete(r.id);
            rep.deleted++;
          }
          delete st.files[path];
        }
      } else if (!lc && rc) {
        if (r) {
          const data = await remote.download(r.id);
          if (!localMatches(path, l)) continue;
          write(path, data);
          await saveBase(path, data, r.md5);
          st.files[path] = { md5: r.md5, remote_id: r.id };
          rep.downloaded++;
          rep.changed_local.push(path);
        } else {
          if (l !== undefined && localMatches(path, l)) {
            trash(path);
            rep.deleted++;
            rep.changed_local.push(path);
            removed.push(path);
          }
          delete st.files[path];
        }
      } else {
        if (l === undefined && !r) {
          delete st.files[path];
        } else if (l !== undefined && r && l === r.md5) {
          st.files[path] = { md5: r.md5, remote_id: r.id };
        } else if (l === undefined && r) {
          const data = await remote.download(r.id);
          write(path, data);
          await saveBase(path, data, r.md5);
          st.files[path] = { md5: r.md5, remote_id: r.id };
          rep.downloaded++;
          rep.changed_local.push(path);
        } else if (l !== undefined && !r) {
          const data = readIfUnchanged(path, l);
          if (!data) continue;
          const e = await upload(path, data, null);
          await saveBase(path, data, e.md5);
          st.files[path] = { md5: e.md5, remote_id: e.id };
          rep.uploaded++;
        } else if (l !== undefined && r) {
          const mine = readIfUnchanged(path, l);
          if (!mine) continue;
          const theirs = await remote.download(r.id);
          let merged: string | null = null;
          if (isText(path) && baseMd5) {
            const b = await local.getBase(baseMd5);
            const m = decodeText(mine);
            const t = decodeText(theirs);
            if (b !== null && m !== null && t !== null) merged = merge3(b, m, t);
          }
          if (merged !== null) {
            const data = enc.encode(merged);
            local.write(path, data);
            const e = await remote.upload(path, data, r.id);
            await saveBase(path, data, e.md5);
            st.files[path] = { md5: e.md5, remote_id: e.id };
            rep.merged++;
            rep.changed_local.push(path);
          } else {
            const name = conflictName(path, "other device");
            local.write(name, theirs);
            const e = await remote.upload(path, mine, r.id);
            await saveBase(path, mine, e.md5);
            st.files[path] = { md5: e.md5, remote_id: e.id };
            rep.conflicts.push(name);
            rep.changed_local.push(name);
            rep.uploaded++;
          }
        }
      }
    } catch (err) {
      if (err instanceof SkipFileError) {
        rep.skipped.push(path);
        continue;
      }
      await local.saveState(st);
      throw new Error(`syncing ${path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Prune folders emptied by deletions/moves made elsewhere, unless the folder itself is meant to
  // stay (the remote has its marker) or it was already empty here.
  if (local.rmdir) {
    for (const p of removed) {
      let cur = markerDir(p) ?? p;
      for (let i = cur.lastIndexOf("/"); i > 0; i = cur.lastIndexOf("/")) {
        cur = cur.slice(0, i);
        const marker = `${cur}/${FOLDER_MARKER}`;
        if (remoteMap.has(marker) || localFiles.has(marker)) break;
        if (!local.rmdir(cur)) break;
        rep.changed_local.push(cur);
      }
    }
  }
  rep.changed_local = rep.changed_local.map((p) => markerDir(p) ?? p);

  for (const name of rep.conflicts) {
    const data = local.read(name);
    if (data) {
      try {
        const e = await remote.upload(name, data, null);
        st.files[name] = { md5: e.md5, remote_id: e.id };
      } catch (err) {
        if (!(err instanceof SkipFileError)) throw err;
        rep.skipped.push(name);
      }
    }
  }
  await local.saveState(st);
  await local.gcBases(new Set(Object.values(st.files).map((b) => b.md5)));
  void device;
  return rep;
}

/** In-memory remote (tests, and simulating devices). */
export class MemRemote implements Remote {
  name: string;
  constructor(name = "") {
    this.name = name;
  }
  async identity() {
    return this.name;
  }
  files = new Map<string, { path: string; data: Uint8Array; v: number }>();
  next = 0;
  async list() {
    return [...this.files.entries()].map(([id, f]) => ({ id, path: f.path, md5: md5Hex(f.data), modified: String(f.v).padStart(10, "0") }));
  }
  async download(id: string) {
    const f = this.files.get(id);
    if (!f) throw new Error("no such file");
    return f.data;
  }
  async upload(path: string, data: Uint8Array, existing: string | null) {
    this.next++;
    const id = existing ?? `id${this.next}`;
    this.files.set(id, { path, data, v: this.next });
    return { id, path, md5: md5Hex(data), modified: String(this.next).padStart(10, "0") };
  }
  async delete(id: string) {
    this.files.delete(id);
  }
}
