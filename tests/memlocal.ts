// In-memory LocalStore for sync tests (a vault with folders, sync state and merge bases).
import type { LocalStore, SyncStateData } from "../src/backend/syncengine.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

export class MemLocal implements LocalStore {
  files = new Map<string, Uint8Array>();
  folders = new Set<string>();
  state: SyncStateData = { files: {} };
  bases = new Map<string, string>();
  list() { return new Map(this.files); }
  read(p: string) { return this.files.get(p) ?? null; }
  write(p: string, d: Uint8Array) { this.files.set(p, d); this.addParents(p); }
  trash(p: string) { this.files.delete(p); }
  dirs() { return [...this.folders]; }
  mkdir(d: string) { this.folders.add(d); this.addParents(`${d}/x`); }
  rmdir(d: string) {
    if ([...this.files.keys()].some((f) => f.startsWith(`${d}/`)) || [...this.folders].some((f) => f.startsWith(`${d}/`))) return false;
    this.folders.delete(d);
    return true;
  }
  addParents(p: string) {
    const parts = p.split("/");
    for (let i = 1; i < parts.length; i++) this.folders.add(parts.slice(0, i).join("/"));
  }
  async loadState() { return structuredClone(this.state); }
  async saveState(s: SyncStateData) { this.state = structuredClone(s); }
  async getBase(m: string) { return this.bases.get(m) ?? null; }
  async putBase(m: string, t: string) { this.bases.set(m, t); }
  async gcBases(keep: Set<string>) { for (const k of [...this.bases.keys()]) if (!keep.has(k)) this.bases.delete(k); }
  w(p: string, s: string) { this.write(p, enc.encode(s)); }
  r(p: string) { return dec.decode(this.files.get(p)!); }
}
